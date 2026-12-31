// The customer's side of account deletion: ask for it, see the request, or
// withdraw it. A customer can NOT delete an account here; an admin completes
// the request through complete-account-deletion.
//
// IMPORTANT: never log an email, a name, a phone, a token or card details.

import { type AccountSummary, countUpcoming, errorKind, escapeHtml, type OpenBooking } from "../_shared/account-deletion.ts";

export const MAX_REQUESTS_PER_DAY = 3;
export const DAYS_TO_COMPLETE = 7;

export interface Caller {
  id: string;
  /** The LOGIN's email. The editable profile email is never used. */
  email: string | null;
}

export interface DeletionRequest {
  id: string;
  user_id: string;
  requested_at: string;
  due_at: string;
  status: "requested" | "completing" | "completed" | "withdrawn";
  email_sent_at: string | null;
}

export interface CentreEmail {
  subject: string;
  heading: string;
  html: string;
  replyTo: string | null;
  button?: { text: string; url: string };
}

export interface RequestDeps {
  getCaller(token: string): Promise<Caller | null>;
  isAdmin(userId: string): Promise<boolean>;
  loadSummary(userId: string): Promise<AccountSummary>;
  listOpenBookings(userId: string): Promise<OpenBooking[]>;
  /** Venue-local "YYYY-MM-DD HH:MM:SS". */
  nowLocal(): string;
  now(): Date;
  /** The user's request with status requested or completing, if any. */
  getOpenRequest(userId: string): Promise<DeletionRequest | null>;
  countRequestsSince(userId: string, sinceIso: string): Promise<number>;
  /** null when another open request already exists for this user. */
  createRequest(userId: string, requestedAtIso: string, dueAtIso: string): Promise<DeletionRequest | null>;
  markEmailSent(requestId: string, atIso: string): Promise<void>;
  /** Moves the user's 'requested' row to 'withdrawn' in one conditional update; null when there was none. */
  withdrawRequest(userId: string, atIso: string): Promise<DeletionRequest | null>;
  getContact(userId: string): Promise<{ name: string | null; phone: string | null }>;
  /** Venue-time date and time, for the centre's email. */
  formatVenue(iso: string): string;
  adminCustomersUrl(): Promise<string>;
  /** Sends to the tenant's support_email. Must throw when the mail service refuses it. */
  sendCentreEmail(mail: CentreEmail): Promise<void>;
  log(step: string, details?: Record<string, number | string | boolean>): void;
}

export interface Result {
  status: number;
  body: Record<string, unknown>;
}

const fail = (status: number, code: string, error: string): Result => ({
  status,
  body: { success: false, code, error },
});

const publicRequest = (r: DeletionRequest | null) =>
  r ? { requested_at: r.requested_at, due_at: r.due_at, status: r.status } : null;

const money = (n: number) => `$${n.toFixed(2)}`;
const hours = (n: number) => String(Number(n.toFixed(2)));

export interface RequestEmailDetails {
  name: string | null;
  loginEmail: string | null;
  phone: string | null;
  requestedAt: string;
  dueAt: string;
  membershipName: string | null;
  upcomingBookings: number;
  creditBalance: number;
  prepaidHours: number;
  adminUrl: string;
}

/** The email to the centre. Every piece of customer text is escaped. */
export function requestEmail(d: RequestEmailDetails): CentreEmail {
  const row = (label: string, value: string) =>
    `<tr><td style="padding:4px 12px 4px 0;vertical-align:top;"><strong>${label}</strong></td><td style="padding:4px 0;">${value}</td></tr>`;
  return {
    subject: "Account deletion request",
    heading: "Account deletion request",
    replyTo: d.loginEmail,
    button: { text: "Open Customers", url: d.adminUrl },
    html: `
      <p>A customer has asked for their account to be deleted. Please complete it from the Customers page by the due date.</p>
      <table style="border-collapse:collapse;">
        ${row("Name", escapeHtml(d.name || "Not given"))}
        ${row("Login email", escapeHtml(d.loginEmail || "None"))}
        ${row("Phone", escapeHtml(d.phone || "Not given"))}
        ${row("Asked on", escapeHtml(d.requestedAt))}
        ${row("Due by", escapeHtml(d.dueAt))}
        ${row("Membership", escapeHtml(d.membershipName || "None"))}
        ${row("Upcoming bookings", String(d.upcomingBookings))}
        ${row("Unused credit", money(d.creditBalance))}
        ${row("Unused prepaid hours", hours(d.prepaidHours))}
      </table>
      <p>The membership and its payments carry on until you complete the deletion. Upcoming bookings must be used or cancelled first.</p>
    `,
  };
}

export function withdrawnEmail(d: { name: string | null; loginEmail: string | null; adminUrl: string }): CentreEmail {
  return {
    subject: "Account deletion request withdrawn",
    heading: "Deletion request withdrawn",
    replyTo: d.loginEmail,
    html: `<p>${escapeHtml(d.name || "A customer")} (${escapeHtml(d.loginEmail || "no login email")}) has withdrawn their account deletion request. There is nothing to do.</p>`,
  };
}

export async function handleRequest(
  input: { token: string | null; body: unknown },
  deps: RequestDeps,
): Promise<Result> {
  // The account is always the signed-in caller. Nothing in the body can change that.
  const caller = input.token ? await deps.getCaller(input.token) : null;
  if (!caller) return fail(401, "not_signed_in", "Please sign in again.");
  const userId = caller.id;

  // Staff with the admin role are refused.
  if (await deps.isAdmin(userId)) {
    return fail(403, "admin_refused", "Admin accounts can't be deleted here");
  }

  const body = (input.body && typeof input.body === "object" ? input.body : {}) as Record<string, unknown>;
  const action = body.action;

  const overview = async () => {
    const summary = await deps.loadSummary(userId);
    const upcoming = countUpcoming(await deps.listOpenBookings(userId), deps.nowLocal());
    return { summary, upcoming };
  };

  // Changes nothing.
  if (action === "status") {
    const { summary, upcoming } = await overview();
    return {
      status: 200,
      body: {
        success: true,
        membership_name: summary.membershipName,
        upcoming_bookings: upcoming,
        credit_balance: summary.creditBalance,
        prepaid_hours: summary.prepaidHours,
        owns_company_account: summary.ownsCompany,
        has_league_account: summary.hasLeagueAccount === true,
        request: publicRequest(await deps.getOpenRequest(userId)),
      },
    };
  }

  if (action === "request") {
    // Already open: return it, and send no second email.
    const open = await deps.getOpenRequest(userId);
    if (open) return { status: 200, body: { success: true, already_open: true, request: publicRequest(open) } };

    const now = deps.now();
    const since = new Date(now.getTime() - 24 * 3600 * 1000).toISOString();
    if ((await deps.countRequestsSince(userId, since)) >= MAX_REQUESTS_PER_DAY) {
      return fail(429, "too_many_requests", "You've asked a few times today. Please try again tomorrow, or contact us.");
    }

    const requestedAt = now.toISOString();
    const dueAt = new Date(now.getTime() + DAYS_TO_COMPLETE * 24 * 3600 * 1000).toISOString();
    const created = await deps.createRequest(userId, requestedAt, dueAt);
    if (!created) {
      // Someone (another tab) opened one in the same moment.
      const other = await deps.getOpenRequest(userId);
      if (other) return { status: 200, body: { success: true, already_open: true, request: publicRequest(other) } };
      return fail(500, "request_failed", "We couldn't save your request. Please try again.");
    }
    deps.log("request_created");

    // The email never loses or fails the request.
    try {
      const { summary, upcoming } = await overview();
      const contact = await deps.getContact(userId);
      await deps.sendCentreEmail(
        requestEmail({
          name: contact.name,
          loginEmail: caller.email,
          phone: contact.phone,
          requestedAt: deps.formatVenue(created.requested_at),
          dueAt: deps.formatVenue(created.due_at),
          membershipName: summary.membershipName,
          upcomingBookings: upcoming,
          creditBalance: summary.creditBalance,
          prepaidHours: summary.prepaidHours,
          adminUrl: await deps.adminCustomersUrl(),
        }),
      );
      await deps.markEmailSent(created.id, deps.now().toISOString());
    } catch (error) {
      deps.log("request_email_failed", { kind: errorKind(error) });
    }
    return { status: 200, body: { success: true, already_open: false, request: publicRequest(created) } };
  }

  if (action === "withdraw") {
    const withdrawn = await deps.withdrawRequest(userId, deps.now().toISOString());
    if (!withdrawn) {
      const open = await deps.getOpenRequest(userId);
      if (open?.status === "completing") {
        return fail(409, "completing", "We've already started deleting your account, so the request can't be withdrawn. Please contact us.");
      }
      return fail(404, "no_request", "There is no deletion request to withdraw.");
    }
    deps.log("request_withdrawn");
    try {
      const contact = await deps.getContact(userId);
      await deps.sendCentreEmail(
        withdrawnEmail({ name: contact.name, loginEmail: caller.email, adminUrl: await deps.adminCustomersUrl() }),
      );
    } catch (error) {
      deps.log("withdrawn_email_failed", { kind: errorKind(error) });
    }
    return { status: 200, body: { success: true, request: null } };
  }

  // Anything else, including the old "delete" action, does nothing.
  return fail(400, "bad_action", "Unknown action.");
}
