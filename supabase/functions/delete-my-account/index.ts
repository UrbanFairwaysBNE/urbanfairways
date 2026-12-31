import { createClient } from "npm:@supabase/supabase-js@2";
import { corsHeaders } from "npm:@supabase/supabase-js@2/cors";
import Stripe from "npm:stripe@18.5.0";
import { Resend } from "npm:resend@2.0.0";
import { renderBrandedEmail } from "../_shared/email-wrapper.ts";
import { getTenant } from "../_shared/tenant.ts";
import { defaultTier, findTier, loadTiers } from "../_shared/tiers.ts";
import { type DeletionNotice, type Deps, handleRequest, type StripePort } from "./logic.ts";

// IMPORTANT: never log or return an email, a name, a password, a token or card details.

const PAGE = 1000;
const REMOVE_CHUNK = 100;
const OWN_FOLDER_BUCKETS = ["range-session-csv", "gspro-user-settings", "clubhouse-images"];

const json = (payload: unknown, status = 200) =>
  new Response(JSON.stringify(payload), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });

const money = (n: number) => `$${n.toFixed(2)}`;
const hours = (n: number) => String(Number(n.toFixed(2)));

function stripePort(key: string): StripePort {
  const stripe = new Stripe(key, { apiVersion: "2025-08-27.basil" });
  return {
    async listCustomers(email, startingAfter) {
      const res = await stripe.customers.list({ email, limit: 100, starting_after: startingAfter });
      return { ids: res.data.map((c) => c.id), hasMore: res.has_more };
    },
    async listSubscriptions(customerId, startingAfter) {
      const res = await stripe.subscriptions.list({
        customer: customerId,
        status: "all",
        limit: 100,
        starting_after: startingAfter,
      });
      return {
        items: res.data.map((s) => ({ id: s.id, status: s.status, metadataUserId: s.metadata?.user_id || null })),
        hasMore: res.has_more,
      };
    },
    async getCustomer(id) {
      try {
        const customer = await stripe.customers.retrieve(id);
        if ((customer as { deleted?: boolean }).deleted) return { exists: false, email: null };
        return { exists: true, email: (customer as { email?: string | null }).email ?? null };
      } catch (error) {
        const e = error as { code?: string; statusCode?: number };
        if (e?.code === "resource_missing" || e?.statusCode === 404) return { exists: false, email: null };
        throw error;
      }
    },
    async cancelSubscription(id) {
      await stripe.subscriptions.cancel(id, { invoice_now: false, prorate: false });
    },
    async deleteCustomer(id) {
      await stripe.customers.del(id);
    },
  };
}

function customerEmailBody(notice: DeletionNotice, venue: string, supportEmail: string) {
  const unused: string[] = [];
  if (notice.language === "zh") {
    if (notice.creditBalance > 0) unused.push(`${money(notice.creditBalance)} 余额`);
    if (notice.prepaidHours > 0) unused.push(`${hours(notice.prepaidHours)} 小时预付时长`);
    return {
      subject: `您的 ${venue} 账户已删除`,
      heading: "账户已删除",
      html: `
        <p>您的 ${venue} 账户已删除。</p>
        <p>您的会员资格（如有）已终止，不会再向您收取任何费用。</p>
        <p>由于法律和财务要求，我们必须保留付款和预订记录，但其中不再包含您的姓名。</p>
        ${unused.length ? `<p>删除时您的账户中还有未使用的 ${unused.join("和 ")}。如需咨询，请直接回复此邮件或联系 ${supportEmail}。</p>` : ""}
      `,
    };
  }
  if (notice.creditBalance > 0) unused.push(`${money(notice.creditBalance)} of credit`);
  if (notice.prepaidHours > 0) unused.push(`${hours(notice.prepaidHours)} prepaid hours`);
  return {
    subject: `Your ${venue} account has been deleted`,
    heading: "Account deleted",
    html: `
      <p>Your ${venue} account has been deleted.</p>
      <p>Any membership has ended and no more payments will be taken.</p>
      <p>We keep payment and booking records without your name, because the business is required to keep them.</p>
      ${unused.length ? `<p>Your account had ${unused.join(" and ")} unused when it was deleted. If you'd like to ask about this, reply to this email or contact ${supportEmail}.</p>` : ""}
    `,
  };
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });
  if (req.method !== "POST") return json({ success: false, error: "Method not allowed" }, 405);

  const supabaseUrl = Deno.env.get("SUPABASE_URL")!;
  const serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
  const anonKey = Deno.env.get("SUPABASE_ANON_KEY")!;
  const admin = createClient(supabaseUrl, serviceKey, {
    auth: { persistSession: false, autoRefreshToken: false },
  });

  const log = (step: string, details?: Record<string, unknown>) =>
    console.log(`[delete-my-account] ${step}${details ? ` ${JSON.stringify(details)}` : ""}`);

  const sendEmail = async (to: string, subject: string, heading: string, html: string) => {
    const resendKey = Deno.env.get("RESEND_API_KEY");
    if (!resendKey) throw new Error("email not set up");
    const tenant = await getTenant();
    const wrapped = await renderBrandedEmail(admin, heading, html, undefined, tenant);
    // The Resend SDK returns an error object rather than throwing.
    const { error } = await new Resend(resendKey).emails.send({
      from: `${tenant.venue_name} <${tenant.sender_email}>`,
      to: [to],
      reply_to: tenant.support_email,
      subject,
      html: wrapped,
    });
    if (error) throw new Error("email refused");
  };

  const ownBookingIds = async (userId: string) => {
    const ids: string[] = [];
    for (let from = 0; ; from += PAGE) {
      const { data, error } = await admin
        .from("bookings")
        .select("id")
        .eq("user_id", userId)
        .order("id")
        .range(from, from + PAGE - 1);
      if (error) throw new Error("bookings read failed");
      ids.push(...(data ?? []).map((r) => r.id as string));
      if (!data || data.length < PAGE) return ids;
    }
  };

  const stripeKey = Deno.env.get("STRIPE_SECRET_KEY")?.trim();

  const deps: Deps = {
    async getCaller(token) {
      const { data, error } = await admin.auth.getUser(token);
      if (error || !data?.user) return null;
      return { id: data.user.id, email: data.user.email ?? null };
    },

    async isAdmin(userId) {
      const { data, error } = await admin.rpc("has_role", { _user_id: userId, _role: "admin" });
      if (error) throw new Error("role check failed");
      return data === true;
    },

    async verifyPassword(loginEmail, password) {
      const anon = createClient(supabaseUrl, anonKey, {
        auth: { persistSession: false, autoRefreshToken: false },
      });
      const { data, error } = await anon.auth.signInWithPassword({ email: loginEmail, password });
      if (error) {
        if ((error.status ?? 400) >= 500 || error.status === 429) throw new Error("password check unavailable");
        return false;
      }
      return !!data?.user;
    },

    async loadSummary(userId) {
      const { data: profile, error } = await admin
        .from("profiles")
        .select("membership_tier, deposit_balance, preferred_language, custom_billing, sgt_user_id")
        .eq("user_id", userId)
        .maybeSingle();
      if (error) throw new Error("profile read failed");

      const tiers = await loadTiers(admin);
      const tier = findTier(tiers, profile?.membership_tier);
      const walkIn = defaultTier(tiers);
      const isPaid = !!tier && !tier.is_default && tier.tier !== walkIn?.tier;

      // The customer's own unexpired prepaid hours (not a company wallet they only share).
      let prepaidHours = 0;
      const { data: lots, error: lotsError } = await admin
        .from("pack_lots")
        .select("hours_remaining, expires_at")
        .eq("user_id", userId)
        .eq("status", "active")
        .gt("hours_remaining", 0);
      if (lotsError) throw new Error("packs read failed");
      const now = Date.now();
      for (const lot of lots ?? []) {
        if (!lot.expires_at || new Date(lot.expires_at).getTime() > now) prepaidHours += Number(lot.hours_remaining);
      }

      const { count, error: corpError } = await admin
        .from("corporate_accounts")
        .select("id", { count: "exact", head: true })
        .eq("owner_user_id", userId)
        .eq("is_active", true);
      if (corpError) throw new Error("company read failed");

      return {
        membershipName: isPaid ? tier!.display_name || tier!.tier : null,
        creditBalance: Math.max(0, Number(profile?.deposit_balance ?? 0)),
        prepaidHours,
        ownsCompany: (count ?? 0) > 0,
        customBilling: profile?.custom_billing === true,
        hasLeagueAccount: profile?.sgt_user_id != null,
        language: profile?.preferred_language === "zh" ? "zh" : "en",
      };
    },

    async listOpenBookings(userId) {
      const yesterday = new Date(Date.now() - 48 * 3600 * 1000).toISOString().slice(0, 10);
      const { data, error } = await admin
        .from("bookings")
        .select("booking_date, start_time, end_time")
        .or(`user_id.eq.${userId},client_user_id.eq.${userId}`)
        .in("status", ["confirmed", "pending"])
        .gte("booking_date", yesterday)
        .order("booking_date")
        .range(0, PAGE - 1);
      if (error) throw new Error("bookings read failed");
      return (data ?? []) as { booking_date: string; start_time: string; end_time: string }[];
    },

    nowLocal: () => "",

    stripe: stripeKey ? stripePort(stripeKey) : null,

    async listSavedStripeCustomerIds(userId) {
      const ids = new Set<string>();
      for (let from = 0; ; from += PAGE) {
        const { data, error } = await admin
          .from("membership_payments")
          .select("stripe_customer_id")
          .eq("user_id", userId)
          .not("stripe_customer_id", "is", null)
          .order("id")
          .range(from, from + PAGE - 1);
        if (error) throw new Error("payments read failed");
        for (const row of data ?? []) if (row.stripe_customer_id) ids.add(row.stripe_customer_id as string);
        if (!data || data.length < PAGE) return [...ids];
      }
    },

    async countProfilesForStripeCustomer(customerId) {
      const users = new Set<string>();
      for (let from = 0; ; from += PAGE) {
        const { data, error } = await admin
          .from("membership_payments")
          .select("user_id")
          .eq("stripe_customer_id", customerId)
          .order("id")
          .range(from, from + PAGE - 1);
        if (error) throw new Error("payments read failed");
        for (const row of data ?? []) if (row.user_id) users.add(row.user_id as string);
        if (!data || data.length < PAGE) return users.size;
      }
    },

    async supportEmail() {
      return (await getTenant()).support_email;
    },

    async sendAdminHelpNote(userId) {
      const tenant = await getTenant();
      if (!tenant.admin_alert_email) return;
      await sendEmail(
        tenant.admin_alert_email,
        "A member's account deletion needs a hand",
        "Account deletion needs a hand",
        `<p>A member asked to delete their account, but their membership payments could not be confirmed, so nothing was changed and the account was not deleted.</p>
         <p>User id: ${userId}</p>
         <p>Please check their membership billing, end it if needed, and finish the deletion for them.</p>`,
      );
    },

    async setDefaultTier(userId) {
      const walkIn = defaultTier(await loadTiers(admin));
      if (!walkIn) throw new Error("no default tier");
      const { error } = await admin.from("profiles").update({ membership_tier: walkIn.tier }).eq("user_id", userId);
      if (error) throw new Error("tier update failed");
    },

    async listLiveDoorCodeIds(userId) {
      const { data, error } = await admin
        .from("door_codes")
        .select("id, user_id, booking_id")
        .or("status.in.(active,scheduled),and(status.eq.revoked,last_error.not.is.null)")
        .or(`user_id.eq.${userId},booking_id.not.is.null`)
        .range(0, PAGE - 1);
      if (error) throw new Error("door codes read failed");
      const rows = data ?? [];
      const withBooking = rows.filter((r) => r.user_id !== userId && r.booking_id);
      const mine = new Set(withBooking.length ? await ownBookingIds(userId) : []);
      return rows.filter((r) => r.user_id === userId || mine.has(r.booking_id)).map((r) => r.id as string);
    },

    async revokeDoorCode(doorCodeId) {
      const res = await fetch(`${supabaseUrl}/functions/v1/door-code-manager`, {
        method: "POST",
        headers: { Authorization: `Bearer ${serviceKey}`, apikey: serviceKey, "Content-Type": "application/json" },
        body: JSON.stringify({ action: "revoke", door_code_id: doorCodeId, reason: "account deleted" }),
      });
      await res.text();
      if (!res.ok) throw new Error("door code revoke failed");
      const { data, error } = await admin
        .from("door_codes")
        .select("status, last_error")
        .eq("id", doorCodeId)
        .maybeSingle();
      if (error) throw new Error("door code read failed");
      if (data && (data.status !== "revoked" || data.last_error)) throw new Error("door code still on a lock");
    },

    async listCsvPaths(userId) {
      const paths: string[] = [];
      for (let from = 0; ; from += PAGE) {
        const { data, error } = await admin
          .from("range_sessions")
          .select("csv_path")
          .eq("user_id", userId)
          .not("csv_path", "is", null)
          .order("id")
          .range(from, from + PAGE - 1);
        if (error) throw new Error("practice sessions read failed");
        paths.push(...(data ?? []).map((r) => r.csv_path as string));
        if (!data || data.length < PAGE) return paths;
      }
    },

    async deleteAccountData(userId) {
      const { error } = await admin.rpc("delete_customer_account_data", { _user_id: userId });
      if (error) throw new Error("account data delete failed");
    },

    async removeFiles(userId, csvPaths) {
      const remove = async (bucket: string, paths: string[]) => {
        for (let i = 0; i < paths.length; i += REMOVE_CHUNK) {
          const { error } = await admin.storage.from(bucket).remove(paths.slice(i, i + REMOVE_CHUNK));
          if (error) throw new Error("file delete failed");
        }
      };
      await remove("range-session-csv", csvPaths);
      // Then everything under the customer's own folder only.
      for (const bucket of OWN_FOLDER_BUCKETS) {
        const folders = [userId];
        while (folders.length) {
          const folder = folders.pop()!;
          for (let guard = 0; guard < 500; guard++) {
            const { data, error } = await admin.storage.from(bucket).list(folder, { limit: PAGE });
            if (error) throw new Error("file list failed");
            const entries = data ?? [];
            const files = entries.filter((e) => e.id).map((e) => `${folder}/${e.name}`);
            for (const sub of entries.filter((e) => !e.id)) folders.push(`${folder}/${sub.name}`);
            if (files.length === 0) break;
            await remove(bucket, files);
          }
        }
      }
    },

    async deleteLogin(userId) {
      const { error } = await admin.auth.admin.deleteUser(userId);
      if (error) throw new Error("login delete failed");
    },

    async sendCustomerEmail(loginEmail, notice) {
      const tenant = await getTenant();
      const mail = customerEmailBody(notice, tenant.venue_name, tenant.support_email);
      await sendEmail(loginEmail, mail.subject, mail.heading, mail.html);
    },

    async sendAdminNote(notice) {
      const tenant = await getTenant();
      if (!tenant.admin_alert_email) return;
      await sendEmail(
        tenant.admin_alert_email,
        "A customer deleted their account with unused credit or hours",
        "Account deleted with unused value",
        `<p>A customer deleted their own account. At the time it held:</p>
         <ul>
           <li>Unused credit: ${money(notice.creditBalance)}</li>
           <li>Unused prepaid hours: ${hours(notice.prepaidHours)}</li>
         </ul>
         <p>The customer was told they can reply to their confirmation email to ask about these.</p>`,
      );
    },

    log,
  };

  try {
    const tenant = await getTenant();
    // Venue-local "YYYY-MM-DD HH:MM:SS" (sv-SE formats exactly this way).
    deps.nowLocal = () =>
      new Intl.DateTimeFormat("sv-SE", {
        timeZone: tenant.timezone || "Australia/Brisbane",
        dateStyle: "short",
        timeStyle: "medium",
      }).format(new Date());

    const token = (req.headers.get("Authorization") ?? "").replace(/^Bearer\s+/i, "").trim() || null;
    const body = await req.json().catch(() => ({}));
    const result = await handleRequest({ token, body }, deps);
    return json(result.body, result.status);
  } catch (error) {
    log("unexpected_error", { kind: error instanceof Error ? error.name : "Error" });
    return json(
      { success: false, code: "unexpected", error: "Something went wrong. Your account was not deleted. Please try again." },
      500,
    );
  }
});
