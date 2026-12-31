import { corsHeaders } from "npm:@supabase/supabase-js@2/cors";
import { createAccountDeletionServices } from "../_shared/account-deletion-services.ts";
import { getTenant } from "../_shared/tenant.ts";
import { type DeletionRequest, handleRequest, type RequestDeps } from "./logic.ts";

// The customer's account deletion REQUEST. It can never delete an account:
// an admin completes the request through complete-account-deletion.
// IMPORTANT: never log or return an email, a name, a phone, a token or card details.

const REQUEST_COLUMNS = "id, user_id, requested_at, due_at, status, email_sent_at";
const OPEN = ["requested", "completing"];

const json = (payload: unknown, status = 200) =>
  new Response(JSON.stringify(payload), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });
  if (req.method !== "POST") return json({ success: false, error: "Method not allowed" }, 405);

  const services = createAccountDeletionServices();
  const { admin, deps: shared } = services;
  const log = (step: string, details?: Record<string, unknown>) =>
    console.log(`[delete-my-account] ${step}${details ? ` ${JSON.stringify(details)}` : ""}`);

  try {
    const token = (req.headers.get("Authorization") ?? "").replace(/^Bearer\s+/i, "").trim() || null;
    // Signed-out callers are turned away before anything else is loaded.
    if (!token) return json({ success: false, code: "not_signed_in", error: "Please sign in again." }, 401);

    const { formatVenue } = await services.prepare();

    const deps: RequestDeps = {
      async getCaller(t) {
        const { data, error } = await admin.auth.getUser(t);
        if (error || !data?.user) return null;
        return { id: data.user.id, email: data.user.email ?? null };
      },
      isAdmin: shared.isAdmin,
      loadSummary: shared.loadSummary,
      listOpenBookings: shared.listOpenBookings,
      nowLocal: () => shared.nowLocal(),
      now: () => new Date(),

      async getOpenRequest(userId) {
        const { data, error } = await admin
          .from("account_deletion_requests")
          .select(REQUEST_COLUMNS)
          .eq("user_id", userId)
          .in("status", OPEN)
          .maybeSingle();
        if (error) throw new Error("request read failed");
        return (data as DeletionRequest | null) ?? null;
      },

      async countRequestsSince(userId, sinceIso) {
        const { count, error } = await admin
          .from("account_deletion_requests")
          .select("id", { count: "exact", head: true })
          .eq("user_id", userId)
          .gte("requested_at", sinceIso);
        if (error) throw new Error("request count failed");
        return count ?? 0;
      },

      async createRequest(userId, requestedAtIso, dueAtIso) {
        const { data, error } = await admin
          .from("account_deletion_requests")
          .insert({ user_id: userId, requested_at: requestedAtIso, due_at: dueAtIso, status: "requested" })
          .select(REQUEST_COLUMNS)
          .single();
        // 23505: the one-open-request-per-user index. Someone opened one in the same moment.
        if (error?.code === "23505") return null;
        if (error) throw new Error("request save failed");
        return data as DeletionRequest;
      },

      async markEmailSent(requestId, atIso) {
        const { error } = await admin
          .from("account_deletion_requests")
          .update({ email_sent_at: atIso })
          .eq("id", requestId);
        if (error) throw new Error("request update failed");
      },

      async withdrawRequest(userId, atIso) {
        // One conditional update: only a row that is still 'requested' can be withdrawn.
        const { data, error } = await admin
          .from("account_deletion_requests")
          .update({ status: "withdrawn", withdrawn_at: atIso })
          .eq("user_id", userId)
          .eq("status", "requested")
          .select(REQUEST_COLUMNS);
        if (error) throw new Error("request update failed");
        return ((data ?? [])[0] as DeletionRequest | undefined) ?? null;
      },

      getContact: services.getContact,
      formatVenue,
      adminCustomersUrl: services.adminCustomersUrl,

      async sendCentreEmail(mail) {
        const tenant = await getTenant();
        if (!tenant.support_email) throw new Error("no support address");
        await services.sendEmail({ to: tenant.support_email, ...mail });
      },

      log,
    };

    const body = await req.json().catch(() => ({}));
    const result = await handleRequest({ token, body }, deps);
    return json(result.body, result.status);
  } catch (error) {
    log("unexpected_error", { kind: error instanceof Error ? error.name : "Error" });
    return json({ success: false, code: "unexpected", error: "Something went wrong. Please try again." }, 500);
  }
});
