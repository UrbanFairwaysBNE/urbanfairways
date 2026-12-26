import { createClient } from "npm:@supabase/supabase-js@2";
import { corsHeaders } from "npm:@supabase/supabase-js@2/cors";
import { authenticateCronRequest } from "../_shared/cron-auth.ts";
import { scheduledOutcome } from "./outcome.ts";

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });

function brisbaneToday(): string {
  const now = new Date();
  const bris = new Date(now.getTime() + 10 * 60 * 60 * 1000);
  return bris.toISOString().slice(0, 10);
}

Deno.serve(async (req: Request): Promise<Response> => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });

  const supabaseUrl = Deno.env.get("SUPABASE_URL")!;
  const serviceRoleKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
  const supabase = createClient(supabaseUrl, serviceRoleKey);

  // Same callers as sgt-sync: the managed schedule, the service-role key, or an admin.
  const authHeader = req.headers.get("Authorization");
  const token = authHeader?.startsWith("Bearer ") ? authHeader.slice(7) : null;
  let authorized = authenticateCronRequest(req) === null;
  if (!authorized && token && token === serviceRoleKey) authorized = true;
  if (!authorized && token) {
    const { data: { user } } = await supabase.auth.getUser(token);
    if (user) {
      const { data: isAdmin } = await supabase.rpc("has_role", { _user_id: user.id, _role: "admin" });
      if (isAdmin === true) authorized = true;
    }
  }
  if (!authorized) {
    console.error("[scheduled-gift-cards] Unauthorized call rejected");
    return json({ error: "Unauthorized" }, 401);
  }

  const today = brisbaneToday();
  console.log(`[scheduled-gift-cards] Processing for Brisbane date: ${today}`);

  const { data: due, error } = await supabase
    .from("gift_cards")
    .select("id")
    .eq("status", "scheduled")
    .not("paid_at", "is", null)
    .lte("scheduled_for", today);

  if (error) {
    console.error("[scheduled-gift-cards] Query error:", error);
    return json({ error: error.message }, 500);
  }

  console.log(`[scheduled-gift-cards] ${due?.length || 0} gift cards due`);
  const results: Record<string, unknown>[] = [];

  for (const gc of due || []) {
    // Claim the card: only one run can move it out of "scheduled", so overlapping
    // runs cannot both send it. Mirrors the immediate-send path in stripe-webhook.
    const { data: claimed, error: claimErr } = await supabase
      .from("gift_cards")
      .update({ status: "pending" })
      .eq("id", gc.id)
      .eq("status", "scheduled")
      .select("id");
    if (claimErr) {
      console.error(`[scheduled-gift-cards] Claim failed for ${gc.id}:`, claimErr);
      results.push({ id: gc.id, error: claimErr.message });
      continue;
    }
    if (!claimed?.length) {
      results.push({ id: gc.id, skipped: "claimed_by_another_run" });
      continue;
    }

    try {
      const { data: reply, error: sendErr } = await supabase.functions.invoke("issue-gift-card", {
        body: { gift_card_id: gc.id },
      });
      if (sendErr) {
        // Outcome unknown (an email may already have gone out), so never resend automatically.
        console.error(`[scheduled-gift-cards] issue-gift-card failed for ${gc.id}, needs a manual check:`, sendErr);
        results.push({ id: gc.id, error: sendErr.message, needs_manual_check: true });
        continue;
      }

      // issue-gift-card owns the final status and sent_at; nothing is overwritten here.
      const outcome = scheduledOutcome(reply);
      if (outcome.kind === "sent") {
        results.push({ id: gc.id, sent: true, autoApplied: !!reply?.autoApplied, emails: reply?.results });
      } else if (outcome.kind === "retry") {
        await supabase
          .from("gift_cards")
          .update({ status: "scheduled" })
          .eq("id", gc.id)
          .eq("status", "pending")
          .is("sent_at", null);
        console.error(`[scheduled-gift-cards] No email accepted for ${gc.id}, will retry next run:`, outcome.errors);
        results.push({ id: gc.id, sent: false, retry: true, errors: outcome.errors, emails: reply?.results });
      } else {
        console.error(`[scheduled-gift-cards] Partly delivered ${gc.id}, not marked sent, needs a manual check:`, outcome.errors);
        results.push({ id: gc.id, sent: false, needs_manual_check: true, errors: outcome.errors, emails: reply?.results });
      }
    } catch (e) {
      console.error(`[scheduled-gift-cards] Error for ${gc.id}, needs a manual check:`, e);
      results.push({ id: gc.id, error: (e as Error).message, needs_manual_check: true });
    }
  }

  return json({ success: true, date: today, processed: results });
});
