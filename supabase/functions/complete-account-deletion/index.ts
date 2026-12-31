import { corsHeaders } from "npm:@supabase/supabase-js@2/cors";
import { requireAdminCaller } from "../_shared/admin-caller.ts";
import { createAccountDeletionServices } from "../_shared/account-deletion-services.ts";
import { type CompleteDeps, type DeletionRequest, handleComplete } from "./logic.ts";

// An admin completes a customer's account deletion request.
// IMPORTANT: never log or return a password, a token or card details, and never log an email, name or phone.

const REQUEST_COLUMNS = "id, user_id, requested_at, due_at, status, email_sent_at";
const OPEN = ["requested", "completing"];
const MAX_LISTED = 200;

const json = (payload: unknown, status = 200) =>
  new Response(JSON.stringify(payload), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });

  // Admins only, checked before the body is read or anything else is touched.
  const refused = await requireAdminCaller(req, corsHeaders);
  if (refused) return refused;

  if (req.method !== "POST") return json({ success: false, error: "Method not allowed" }, 405);

  const log = (step: string, details?: Record<string, unknown>) =>
    console.log(`[complete-account-deletion] ${step}${details ? ` ${JSON.stringify(details)}` : ""}`);

  try {
    const services = createAccountDeletionServices();
    const { admin } = services;
    await services.prepare();

    // Who is completing it, for the record. A service-key caller has no user.
    let adminId: string | null = null;
    const token = (req.headers.get("Authorization") ?? "").replace(/^Bearer\s+/i, "").trim();
    if (token && token !== Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")) {
      const { data } = await admin.auth.getUser(token);
      adminId = data?.user?.id ?? null;
    }

    const deps: CompleteDeps = {
      ...services.deps,
      nowLocal: () => services.deps.nowLocal(),
      log,
      now: () => new Date(),
      getContact: services.getContact,

      async getRequest(requestId) {
        const { data, error } = await admin
          .from("account_deletion_requests")
          .select(REQUEST_COLUMNS)
          .eq("id", requestId)
          .maybeSingle();
        if (error) throw new Error("request read failed");
        return (data as DeletionRequest | null) ?? null;
      },

      async listOpenRequests() {
        const { data, error } = await admin
          .from("account_deletion_requests")
          .select(REQUEST_COLUMNS)
          .in("status", OPEN)
          .order("requested_at", { ascending: true })
          .order("id", { ascending: true })
          .range(0, MAX_LISTED - 1);
        if (error) throw new Error("request read failed");
        return (data ?? []) as DeletionRequest[];
      },

      async getLogin(userId) {
        const { data, error } = await admin.auth.admin.getUserById(userId);
        if (error) {
          const e = error as { status?: number; code?: string };
          if (e.status === 404 || e.code === "user_not_found") return null;
          throw new Error("login lookup failed");
        }
        if (!data?.user) return null;
        return { id: data.user.id, email: data.user.email ?? null };
      },

      async claim(requestId, nowIso, staleBeforeIso) {
        // One conditional update, so two admins at once can't both get it.
        const { data, error } = await admin
          .from("account_deletion_requests")
          .update({ status: "completing", claimed_at: nowIso })
          .eq("id", requestId)
          .or(
            `status.eq.requested,and(status.eq.completing,claimed_at.is.null),and(status.eq.completing,claimed_at.lt."${staleBeforeIso}")`,
          )
          .select("id");
        if (error) throw new Error("request claim failed");
        return (data ?? []).length === 1;
      },

      async release(requestId, status) {
        const { error } = await admin
          .from("account_deletion_requests")
          .update({ status, claimed_at: null })
          .eq("id", requestId)
          .eq("status", "completing");
        if (error) throw new Error("request release failed");
      },

      async markCompleted(requestId, completedBy, atIso) {
        const { error } = await admin
          .from("account_deletion_requests")
          .update({ status: "completed", completed_at: atIso, completed_by: completedBy, claimed_at: null })
          .eq("id", requestId);
        if (error) throw new Error("request update failed");
      },
    };

    const body = await req.json().catch(() => ({}));
    const result = await handleComplete({ body, adminId }, deps);
    return json(result.body, result.status);
  } catch (error) {
    log("unexpected_error", { kind: error instanceof Error ? error.name : "Error" });
    return json({ success: false, code: "unexpected", error: "Something went wrong. Nothing was confirmed. Please try again." }, 500);
  }
});
