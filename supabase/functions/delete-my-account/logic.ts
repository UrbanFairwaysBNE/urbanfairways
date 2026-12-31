// Customer self-service account deletion: the decisions, with every outside
// service injected so the whole flow can be tested with fakes.
//
// IMPORTANT: never log or return an email, a name, a password, a token or card
// details. Log lines carry step names and counts only.

export const CONFIRM_WORD = "DELETE";

/** A subscription in one of these states can no longer charge the customer. */
export const ENDED_SUBSCRIPTION_STATUSES = ["canceled", "incomplete_expired"];

const MAX_PAGES = 200;

export interface Caller {
  id: string;
  /** The LOGIN's email. The editable profile email is never used. */
  email: string | null;
}

export interface AccountSummary {
  membershipName: string | null;
  creditBalance: number;
  prepaidHours: number;
  ownsCompany: boolean;
  /** The membership is billed outside Stripe subscriptions (custom_billing). */
  customBilling?: boolean;
  /** The profile has a linked SGT account. */
  hasLeagueAccount?: boolean;
  language?: "en" | "zh";
}

export interface OpenBooking {
  booking_date: string; // YYYY-MM-DD
  start_time: string; // HH:MM[:SS]
  end_time: string; // HH:MM[:SS]
}

export interface StripeSub {
  id: string;
  status: string;
  /** The account id our checkout stored on the subscription, when there is one. */
  metadataUserId?: string | null;
}

export interface StripePort {
  listCustomers(email: string, startingAfter?: string): Promise<{ ids: string[]; hasMore: boolean }>;
  listSubscriptions(
    customerId: string,
    startingAfter?: string,
  ): Promise<{ items: StripeSub[]; hasMore: boolean }>;
  /** exists is false when Stripe says the customer is already deleted or doesn't exist. */
  getCustomer(id: string): Promise<{ exists: boolean; email: string | null }>;
  /** Cancels immediately, with no refund and no proration charge. */
  cancelSubscription(id: string): Promise<void>;
  deleteCustomer(id: string): Promise<void>;
}

export interface DeletionNotice {
  membershipName: string | null;
  creditBalance: number;
  prepaidHours: number;
  language: "en" | "zh";
}

export interface Deps {
  getCaller(token: string): Promise<Caller | null>;
  isAdmin(userId: string): Promise<boolean>;
  verifyPassword(loginEmail: string, password: string): Promise<boolean>;
  loadSummary(userId: string): Promise<AccountSummary>;
  /** Confirmed or pending bookings (as booker or lesson client) from yesterday on. */
  listOpenBookings(userId: string): Promise<OpenBooking[]>;
  /** Venue-local "YYYY-MM-DD HH:MM:SS". */
  nowLocal(): string;
  /** null when the Stripe key is missing. */
  stripe: StripePort | null;
  /** Every distinct stripe_customer_id saved for this user in membership_payments. */
  listSavedStripeCustomerIds(userId: string): Promise<string[]>;
  /** How many different profiles have this stripe_customer_id in membership_payments. */
  countProfilesForStripeCustomer(customerId: string): Promise<number>;
  supportEmail(): Promise<string>;
  /** A note to the venue that a member's deletion needs a hand. Carries the user id only. */
  sendAdminHelpNote(userId: string): Promise<void>;
  setDefaultTier(userId: string): Promise<void>;
  listLiveDoorCodeIds(userId: string): Promise<string[]>;
  /** Must throw unless the code is confirmed removed from the locks. */
  revokeDoorCode(doorCodeId: string): Promise<void>;
  listCsvPaths(userId: string): Promise<string[]>;
  deleteAccountData(userId: string): Promise<void>;
  removeFiles(userId: string, csvPaths: string[]): Promise<void>;
  deleteLogin(userId: string): Promise<void>;
  sendCustomerEmail(loginEmail: string, notice: DeletionNotice): Promise<void>;
  sendAdminNote(notice: DeletionNotice): Promise<void>;
  log(step: string, details?: Record<string, number | string | boolean>): void;
}

export interface Result {
  status: number;
  body: Record<string, unknown>;
}

const fail = (status: number, code: string, error: string, extra: Record<string, unknown> = {}): Result => ({
  status,
  body: { success: false, code, error, ...extra },
});

const errorKind = (error: unknown) => (error instanceof Error ? error.name : "Error");

const normaliseTime = (t: string) => (t.length === 5 ? `${t}:00` : t.slice(0, 8));

/** Venue-local end of a booking as "YYYY-MM-DD HH:MM:SS" (an end at or before the start is the next day). */
export function bookingEndLocal(b: OpenBooking): string {
  const start = normaliseTime(b.start_time);
  const end = normaliseTime(b.end_time);
  let date = b.booking_date;
  if (end <= start) {
    const [y, m, d] = date.split("-").map(Number);
    date = new Date(Date.UTC(y, m - 1, d + 1)).toISOString().slice(0, 10);
  }
  return `${date} ${end}`;
}

/** Bookings that have not ended yet, venue time. */
export function countUpcoming(bookings: OpenBooking[], nowLocal: string): number {
  return bookings.filter((b) => bookingEndLocal(b) > nowLocal).length;
}

async function allCustomerIds(stripe: StripePort, email: string): Promise<string[]> {
  const ids: string[] = [];
  let after: string | undefined;
  for (let page = 0; page < MAX_PAGES; page++) {
    const res = await stripe.listCustomers(email, after);
    ids.push(...res.ids);
    if (!res.hasMore || res.ids.length === 0) return ids;
    after = res.ids[res.ids.length - 1];
  }
  throw new Error("Too many Stripe customers to confirm");
}

async function allSubscriptions(stripe: StripePort, customerId: string) {
  const items: StripeSub[] = [];
  let after: string | undefined;
  for (let page = 0; page < MAX_PAGES; page++) {
    const res = await stripe.listSubscriptions(customerId, after);
    items.push(...res.items);
    if (!res.hasMore || res.items.length === 0) return items;
    after = res.items[res.items.length - 1].id;
  }
  throw new Error("Too many Stripe subscriptions to confirm");
}

const isLive = (status: string) => !ENDED_SUBSCRIPTION_STATUSES.includes(status);

/** Thrown when it can't be told whose a live subscription is. Nothing has been changed. */
export class BillingUnclear extends Error {
  constructor() {
    super("A subscription's owner can't be told");
    this.name = "BillingUnclear";
  }
}

export interface BillingPlan {
  /** Customers that are this person's: checked in full and deleted afterwards. */
  ownCustomerIds: string[];
  /** Saved customers under another email: only this user's subscriptions are ended; the customer stays. */
  otherCustomerIds: string[];
  /** This user's subscriptions on those other customers. */
  mineOnOther: string[];
  /** Live subscriptions to cancel. */
  toCancel: string[];
  /** Every subscription of this user's that was found, live or ended. */
  found: number;
}

export interface BillingInput {
  userId: string;
  loginEmail: string;
  savedCustomerIds: string[];
  countProfiles(customerId: string): Promise<number>;
}

/**
 * Finds every subscription that could still bill this person. Read-only.
 * Customers come from the login's email, plus every Stripe customer saved
 * against the user in membership_payments.
 */
export async function planStripeBilling(stripe: StripePort, input: BillingInput): Promise<BillingPlan> {
  const login = input.loginEmail.trim().toLowerCase();
  const ownCustomerIds = await allCustomerIds(stripe, input.loginEmail);
  const otherCustomerIds: string[] = [];

  for (const id of [...new Set(input.savedCustomerIds)]) {
    if (!id || ownCustomerIds.includes(id)) continue;
    const customer = await stripe.getCustomer(id);
    if (!customer.exists) continue; // already deleted, or never existed
    const email = (customer.email ?? "").trim().toLowerCase();
    if (!email || email === login) ownCustomerIds.push(id);
    else otherCustomerIds.push(id);
  }

  const plan: BillingPlan = { ownCustomerIds, otherCustomerIds, mineOnOther: [], toCancel: [], found: 0 };

  for (const customerId of ownCustomerIds) {
    for (const sub of await allSubscriptions(stripe, customerId)) {
      plan.found++;
      if (isLive(sub.status)) plan.toCancel.push(sub.id);
    }
  }

  // A saved customer under another email: only subscriptions that belong to this user.
  for (const customerId of otherCustomerIds) {
    const subs = await allSubscriptions(stripe, customerId);
    if (subs.length === 0) continue;
    const onlyProfile = (await input.countProfiles(customerId)) === 1;
    for (const sub of subs) {
      const owner = sub.metadataUserId || null;
      const mine = owner === input.userId || (!owner && onlyProfile);
      const someoneElses = !!owner && owner !== input.userId && !onlyProfile;
      if (mine) {
        plan.found++;
        plan.mineOnOther.push(sub.id);
        if (isLive(sub.status)) plan.toCancel.push(sub.id);
      } else if (!someoneElses && isLive(sub.status)) {
        throw new BillingUnclear();
      }
    }
  }
  return plan;
}

/** Cancels what the plan found, then lists again: nothing of this user's may still be live. */
export async function endStripeBilling(stripe: StripePort, plan: BillingPlan, userId: string): Promise<number> {
  for (const id of plan.toCancel) await stripe.cancelSubscription(id);
  for (const customerId of plan.ownCustomerIds) {
    const stillLive = (await allSubscriptions(stripe, customerId)).filter((s) => isLive(s.status));
    if (stillLive.length > 0) throw new Error("A subscription is still live after cancelling");
  }
  for (const customerId of plan.otherCustomerIds) {
    const stillLive = (await allSubscriptions(stripe, customerId)).filter(
      (s) => isLive(s.status) && (plan.mineOnOther.includes(s.id) || s.metadataUserId === userId),
    );
    if (stillLive.length > 0) throw new Error("A subscription is still live after cancelling");
  }
  return plan.toCancel.length;
}

const NOT_DELETED = "Your account was not deleted.";

export async function handleRequest(
  input: { token: string | null; body: unknown },
  deps: Deps,
): Promise<Result> {
  // 1. The account is always the signed-in caller. Nothing in the body can change that.
  const caller = input.token ? await deps.getCaller(input.token) : null;
  if (!caller) return fail(401, "not_signed_in", "Please sign in again.");
  const userId = caller.id;

  // 2. Staff with the admin role are refused.
  if (await deps.isAdmin(userId)) {
    return fail(403, "admin_refused", "Admin accounts can't be deleted here");
  }

  const body = (input.body && typeof input.body === "object" ? input.body : {}) as Record<string, unknown>;
  const action = body.action;

  // 3. Preview changes nothing.
  if (action === "preview") {
    const summary = await deps.loadSummary(userId);
    const upcoming = countUpcoming(await deps.listOpenBookings(userId), deps.nowLocal());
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
      },
    };
  }

  if (action !== "delete") return fail(400, "bad_action", "Unknown action.");

  // 4. Confirm word and password.
  if (body.confirm !== CONFIRM_WORD) {
    return fail(400, "confirm_required", `Type ${CONFIRM_WORD} to confirm. ${NOT_DELETED}`);
  }
  const password = typeof body.password === "string" ? body.password : "";
  if (!password || !caller.email) {
    return fail(400, "wrong_password", `That password isn't right. ${NOT_DELETED}`);
  }
  if (!(await deps.verifyPassword(caller.email, password))) {
    return fail(400, "wrong_password", `That password isn't right. ${NOT_DELETED}`);
  }

  // 5. Upcoming bookings stop it, so the normal refund rules apply.
  const upcoming = countUpcoming(await deps.listOpenBookings(userId), deps.nowLocal());
  if (upcoming > 0) {
    return fail(
      409,
      "upcoming_bookings",
      `You have ${upcoming} upcoming booking${upcoming === 1 ? "" : "s"}. Cancel ${upcoming === 1 ? "it" : "them"} in My Bookings first. ${NOT_DELETED}`,
      { upcoming_bookings: upcoming },
    );
  }

  const summary = await deps.loadSummary(userId);
  const notice: DeletionNotice = {
    membershipName: summary.membershipName,
    creditBalance: summary.creditBalance,
    prepaidHours: summary.prepaidHours,
    language: summary.language === "zh" ? "zh" : "en",
  };

  // 6. Stripe first. Anything unconfirmed stops here with our database untouched.
  if (!deps.stripe) {
    deps.log("stripe_key_missing");
    return fail(503, "billing_unavailable", `We couldn't reach our payment system, so nothing was changed. ${NOT_DELETED} Please try again later.`);
  }
  // Finding the billing reads only. Nothing is cancelled until it is all accounted for.
  const needsAHand = async (code: string, logStep: string, message: (supportEmail: string) => string) => {
    deps.log(logStep);
    try {
      await deps.sendAdminHelpNote(userId);
    } catch (error) {
      deps.log("admin_help_note_failed", { kind: errorKind(error) });
    }
    return fail(409, code, message(await deps.supportEmail()));
  };
  let plan: BillingPlan;
  try {
    plan = await planStripeBilling(deps.stripe, {
      userId,
      loginEmail: caller.email,
      savedCustomerIds: await deps.listSavedStripeCustomerIds(userId),
      countProfiles: deps.countProfilesForStripeCustomer,
    });
  } catch (error) {
    if (error instanceof BillingUnclear) {
      return needsAHand(
        "billing_unclear",
        "billing_unclear",
        (email) => `We couldn't tell which payments are yours, so your account was not deleted. Please email ${email} and we'll finish it for you.`,
      );
    }
    deps.log("stripe_failed", { kind: errorKind(error) });
    return fail(502, "billing_failed", `We couldn't confirm your payments were stopped. ${NOT_DELETED} Please try again, or contact us.`);
  }
  // A paid membership with no subscription anywhere, live or ended: stop before changing anything.
  if (summary.membershipName && !summary.customBilling && plan.found === 0) {
    return needsAHand(
      "billing_unconfirmed",
      "billing_unconfirmed",
      (email) => `We couldn't find the payments for your membership, so your account was not deleted. Please email ${email} and we'll finish it for you.`,
    );
  }

  let customerIds: string[];
  try {
    const cancelled = await endStripeBilling(deps.stripe, plan, userId);
    const ended = { cancelled };
    customerIds = plan.ownCustomerIds;
    deps.log("stripe_subscriptions_ended", {
      customers: customerIds.length + plan.otherCustomerIds.length,
      cancelled: ended.cancelled,
    });
    // Once billing is confirmed ended, the tier goes back to the default so a retry is safe,
    // including when the subscription had already ended and its Stripe customer is deleted below.
    if (ended.cancelled > 0 || (summary.membershipName && !summary.customBilling)) await deps.setDefaultTier(userId);
    for (const customerId of customerIds) await deps.stripe.deleteCustomer(customerId);
    deps.log("stripe_customers_deleted", { customers: customerIds.length });
  } catch (error) {
    deps.log("stripe_failed", { kind: errorKind(error) });
    return fail(502, "billing_failed", `We couldn't confirm your payments were stopped. ${NOT_DELETED} Please try again, or contact us.`);
  }

  // 7 and 8. Door codes, data, files, then the login. Every step is safe to repeat.
  const steps: [string, () => Promise<void>][] = [
    ["door_codes", async () => {
      for (const id of await deps.listLiveDoorCodeIds(userId)) await deps.revokeDoorCode(id);
    }],
    ["account_data", async () => {
      const csvPaths = await deps.listCsvPaths(userId);
      await deps.deleteAccountData(userId);
      await deps.removeFiles(userId, csvPaths);
    }],
    ["login", () => deps.deleteLogin(userId)],
  ];
  for (const [step, run] of steps) {
    try {
      await run();
      deps.log(`${step}_done`);
    } catch (error) {
      deps.log(`${step}_failed`, { kind: errorKind(error) });
      return fail(
        500,
        "partial_failure",
        "Your payments have been stopped, but we couldn't finish deleting your account. Your account has not been fully deleted yet. Please try again.",
        { step },
      );
    }
  }

  // 9. Emails never undo or fail the deletion.
  try {
    await deps.sendCustomerEmail(caller.email, notice);
  } catch (error) {
    deps.log("customer_email_failed", { kind: errorKind(error) });
  }
  if (notice.creditBalance > 0 || notice.prepaidHours > 0) {
    try {
      await deps.sendAdminNote(notice);
    } catch (error) {
      deps.log("admin_note_failed", { kind: errorKind(error) });
    }
  }

  return { status: 200, body: { success: true } };
}
