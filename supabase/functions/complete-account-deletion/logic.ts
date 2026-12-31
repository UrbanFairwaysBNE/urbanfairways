// An admin completes a customer's account deletion request. The account comes
// only from the request row, never from the body. The caller has already been
// confirmed as an admin (requireAdminCaller) before this runs.
//
// IMPORTANT: never log an email, a name, a phone, a token or card details.

import {
  CONFIRM_WORD,
  countUpcoming,
  deleteAccount,
  type DeletionDeps,
  type DeletionTarget,
} from "../_shared/account-deletion.ts";

/** A claim older than this is treated as abandoned (the run crashed), so it can be retried. */
export const STALE_CLAIM_MS = 5 * 60 * 1000;

export interface DeletionRequest {
  id: string;
  user_id: string;
  requested_at: string;
  due_at: string;
  status: "requested" | "completing" | "completed" | "withdrawn";
  email_sent_at: string | null;
}

export interface CompleteDeps extends DeletionDeps {
  getRequest(requestId: string): Promise<DeletionRequest | null>;
  /** Requests with status requested or completing, oldest first. */
  listOpenRequests(): Promise<DeletionRequest[]>;
  /** The login for this user id, or null when it no longer exists. Throws when it can't be looked up. */
  getLogin(userId: string): Promise<DeletionTarget | null>;
  getContact(userId: string): Promise<{ name: string | null; phone: string | null }>;
  /**
   * One conditional update: 'requested' (or an unclaimed or stale 'completing')
   * becomes 'completing' and claimed. False when someone else holds it.
   */
  claim(requestId: string, nowIso: string, staleBeforeIso: string): Promise<boolean>;
  /** Gives the claim back, as 'requested' (nothing changed) or 'completing' (finish with a retry). */
  release(requestId: string, status: "requested" | "completing"): Promise<void>;
  markCompleted(requestId: string, adminId: string | null, atIso: string): Promise<void>;
  now(): Date;
}

export interface Result {
  status: number;
  body: Record<string, unknown>;
}

const fail = (status: number, code: string, error: string, extra: Record<string, unknown> = {}): Result => ({
  status,
  body: { success: false, code, error, ...extra },
});

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

async function describe(request: DeletionRequest, deps: CompleteDeps) {
  const login = await deps.getLogin(request.user_id);
  const base = {
    id: request.id,
    requested_at: request.requested_at,
    due_at: request.due_at,
    status: request.status,
    email_sent: !!request.email_sent_at,
    login_exists: !!login,
  };
  if (!login) {
    return { ...base, name: null, email: null, membership_name: null, upcoming_bookings: 0, credit_balance: 0, prepaid_hours: 0 };
  }
  const summary = await deps.loadSummary(login.id);
  const contact = await deps.getContact(login.id);
  return {
    ...base,
    name: contact.name,
    email: login.email,
    membership_name: summary.membershipName,
    upcoming_bookings: countUpcoming(await deps.listOpenBookings(login.id), deps.nowLocal()),
    credit_balance: summary.creditBalance,
    prepaid_hours: summary.prepaidHours,
  };
}

export async function handleComplete(
  input: { body: unknown; adminId: string | null },
  deps: CompleteDeps,
): Promise<Result> {
  const body = (input.body && typeof input.body === "object" ? input.body : {}) as Record<string, unknown>;
  const action = body.action;

  if (action === "list") {
    const requests = [];
    for (const request of await deps.listOpenRequests()) requests.push(await describe(request, deps));
    return { status: 200, body: { success: true, requests } };
  }

  if (action !== "preview" && action !== "complete") return fail(400, "bad_action", "Unknown action.");

  // The account comes only from the request row. A user id in the body is never read.
  const requestId = typeof body.request_id === "string" ? body.request_id : "";
  if (!UUID.test(requestId)) return fail(400, "bad_request_id", "That deletion request wasn't found.");
  const request = await deps.getRequest(requestId);
  if (!request) return fail(404, "not_found", "That deletion request wasn't found.");

  if (action === "preview") {
    return { status: 200, body: { success: true, request: await describe(request, deps) } };
  }

  if (body.confirm !== CONFIRM_WORD) {
    return fail(400, "confirm_required", `Type ${CONFIRM_WORD} to confirm. Nothing was changed.`);
  }
  if (request.status === "completed") return fail(409, "already_completed", "This deletion request has already been completed.");
  if (request.status === "withdrawn") {
    return fail(409, "withdrawn", "The customer withdrew this deletion request, so the account was not deleted.");
  }

  // Claim it, so it can't run twice at once or be withdrawn midway.
  const now = deps.now();
  const claimed = await deps.claim(request.id, now.toISOString(), new Date(now.getTime() - STALE_CLAIM_MS).toISOString());
  if (!claimed) {
    return fail(409, "in_progress", "This deletion is already being completed, or the customer has just withdrawn it. Refresh and check again in a moment.");
  }

  // From here the claim must always be given back or finished.
  let giveBack: "requested" | "completing" = request.status === "completing" ? "completing" : "requested";
  let started = false;
  try {
    const login = await deps.getLogin(request.user_id);
    if (!login) {
      // Removed another way: nothing left to delete, and nobody to email.
      await deps.markCompleted(request.id, input.adminId, deps.now().toISOString());
      deps.log("completed_login_already_gone");
      return {
        status: 200,
        body: {
          success: true,
          login_gone: true,
          request_status: "completed",
          message: "This customer's login had already been removed another way, so the request was marked completed. No email was sent.",
        },
      };
    }

    started = true;
    const outcome = await deleteAccount(login, deps);
    if (outcome.ok) {
      await deps.markCompleted(request.id, input.adminId, deps.now().toISOString());
      deps.log("request_completed");
      return { status: 200, body: { success: true, login_gone: false, request_status: "completed" } };
    }

    // Stopped after billing was ended: stay 'completing' so a retry finishes it.
    if (outcome.changed) giveBack = "completing";
    await deps.release(request.id, giveBack);
    return fail(outcome.status, outcome.code, outcome.error, { ...(outcome.extra ?? {}), request_status: giveBack });
  } catch (error) {
    // Once the deletion itself has started it's unknown how far it got: keep it
    // from being withdrawn, and let an admin retry. Before that, nothing changed.
    deps.log("complete_unexpected_error", { kind: error instanceof Error ? error.name : "Error" });
    const back = started ? "completing" : giveBack;
    try {
      await deps.release(request.id, back);
    } catch (_releaseError) {
      deps.log("release_failed");
    }
    return fail(500, "unexpected", "Something went wrong while completing this deletion. Press Complete deletion again to check and finish it.", {
      request_status: back,
    });
  }
}
