// Deleting a customer's account: the shared steps, with every outside service
// injected so the whole flow can be tested with fakes. Used by
// complete-account-deletion (an admin completes a customer's request).
//
// IMPORTANT: never log an email, a name, a password, a token or card details.
// Log lines carry step names and counts only. The messages returned here are
// shown to the admin on screen.

export const CONFIRM_WORD = "DELETE";

/** A subscription in one of these states can no longer charge the customer. */
export const ENDED_SUBSCRIPTION_STATUSES = ["canceled", "incomplete_expired"];

const MAX_PAGES = 200;

export interface DeletionTarget {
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

export interface DeletionDeps {
  isAdmin(userId: string): Promise<boolean>;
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

export type DeletionOutcome =
  | { ok: true }
  | {
      ok: false;
      status: number;
      code: string;
      error: string;
      /** False when it stopped before anything at all was changed. */
      changed: boolean;
      extra?: Record<string, unknown>;
    };

export const errorKind = (error: unknown) => (error instanceof Error ? error.name : "Error");

/** For customer-written text placed in an email's HTML. */
export const escapeHtml = (value: unknown) =>
  String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");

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
  loginEmail: string | null;
  savedCustomerIds: string[];
  countProfiles(customerId: string): Promise<number>;
}

/**
 * Finds every subscription that could still bill this person. Read-only.
 * Customers come from the login's email, plus every Stripe customer saved
 * against the user in membership_payments.
 */
export async function planStripeBilling(stripe: StripePort, input: BillingInput): Promise<BillingPlan> {
  const login = (input.loginEmail ?? "").trim().toLowerCase();
  const ownCustomerIds = login ? await allCustomerIds(stripe, input.loginEmail as string) : [];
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

const NOTHING_CHANGED = "Nothing was changed and the account was not deleted.";

/**
 * Deletes one customer account: refuses admins, stops for upcoming bookings,
 * ends and confirms Stripe billing first, then default tier, Stripe customers,
 * door codes, data, files and the login, then the emails.
 * Every step is safe to repeat, so a retry after a partial failure finishes the job.
 */
export async function deleteAccount(target: DeletionTarget, deps: DeletionDeps): Promise<DeletionOutcome> {
  const userId = target.id;
  let changed = false;
  const stop = (status: number, code: string, error: string, extra?: Record<string, unknown>): DeletionOutcome => ({
    ok: false,
    status,
    code,
    error,
    changed,
    extra,
  });

  // Staff with the admin role are refused.
  if (await deps.isAdmin(userId)) {
    return stop(403, "admin_refused", `This is an admin account, so it can't be deleted here. ${NOTHING_CHANGED}`);
  }

  // Upcoming bookings stop it, so the normal refund rules apply.
  const upcoming = countUpcoming(await deps.listOpenBookings(userId), deps.nowLocal());
  if (upcoming > 0) {
    return stop(
      409,
      "upcoming_bookings",
      `This customer has ${upcoming} upcoming booking${upcoming === 1 ? "" : "s"}. ${upcoming === 1 ? "It needs" : "They need"} to be used or cancelled before the account can be deleted. ${NOTHING_CHANGED}`,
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

  // Stripe first. Anything unconfirmed stops here with our database untouched.
  if (!deps.stripe) {
    deps.log("stripe_key_missing");
    return stop(503, "billing_unavailable", `The payment system isn't connected (the Stripe key is missing), so payments couldn't be checked. ${NOTHING_CHANGED}`);
  }
  // From the first call that changes something in Stripe, a stop is no longer "nothing changed".
  const base = deps.stripe;
  const stripe: StripePort = {
    listCustomers: (email, after) => base.listCustomers(email, after),
    listSubscriptions: (id, after) => base.listSubscriptions(id, after),
    getCustomer: (id) => base.getCustomer(id),
    cancelSubscription: (id) => {
      changed = true;
      return base.cancelSubscription(id);
    },
    deleteCustomer: (id) => {
      changed = true;
      return base.deleteCustomer(id);
    },
  };

  // Finding the billing reads only. Nothing is cancelled until it is all accounted for.
  let plan: BillingPlan;
  try {
    plan = await planStripeBilling(stripe, {
      userId,
      loginEmail: target.email,
      savedCustomerIds: await deps.listSavedStripeCustomerIds(userId),
      countProfiles: deps.countProfilesForStripeCustomer,
    });
  } catch (error) {
    if (error instanceof BillingUnclear) {
      deps.log("billing_unclear");
      return stop(
        409,
        "billing_unclear",
        `A live Stripe subscription on a customer record saved for this account may belong to someone else, so we couldn't tell whether to end it. ${NOTHING_CHANGED} Check it in Stripe, end it there if it is this customer's, then try again.`,
      );
    }
    deps.log("stripe_failed", { kind: errorKind(error) });
    return stop(502, "billing_failed", `Stripe couldn't be reached to check this customer's payments. ${NOTHING_CHANGED} Please try again.`);
  }
  // A paid membership with no subscription anywhere, live or ended: stop before changing anything.
  if (summary.membershipName && !summary.customBilling && plan.found === 0) {
    deps.log("billing_unconfirmed");
    return stop(
      409,
      "billing_unconfirmed",
      `This customer is on the ${summary.membershipName} membership, but no Stripe subscription was found for them, live or ended. ${NOTHING_CHANGED} Check their payments in Stripe, end the membership there, then move them to the default tier and try again.`,
    );
  }

  try {
    const cancelled = await endStripeBilling(stripe, plan, userId);
    deps.log("stripe_subscriptions_ended", {
      customers: plan.ownCustomerIds.length + plan.otherCustomerIds.length,
      cancelled,
    });
    // Once billing is confirmed ended, the tier goes back to the default so a retry is safe,
    // including when the subscription had already ended and its Stripe customer is deleted below.
    if (cancelled > 0 || (summary.membershipName && !summary.customBilling)) {
      changed = true;
      await deps.setDefaultTier(userId);
    }
    for (const customerId of plan.ownCustomerIds) await stripe.deleteCustomer(customerId);
    deps.log("stripe_customers_deleted", { customers: plan.ownCustomerIds.length });
  } catch (error) {
    deps.log("stripe_failed", { kind: errorKind(error) });
    return stop(
      502,
      "billing_failed",
      changed
        ? "Stripe didn't confirm that this customer's payments were stopped. Some may already have been ended. The account was not deleted. Press Complete deletion again to finish."
        : `Stripe didn't confirm that this customer's payments were stopped. ${NOTHING_CHANGED} Please try again.`,
    );
  }

  // Door codes, data, files, then the login. Every step is safe to repeat.
  const steps: [string, string, () => Promise<void>][] = [
    ["door_codes", "removing their door codes", async () => {
      for (const id of await deps.listLiveDoorCodeIds(userId)) {
        changed = true;
        await deps.revokeDoorCode(id);
      }
    }],
    ["account_data", "deleting their data and files", async () => {
      const csvPaths = await deps.listCsvPaths(userId);
      changed = true;
      await deps.deleteAccountData(userId);
      await deps.removeFiles(userId, csvPaths);
    }],
    ["login", "removing their login", async () => {
      changed = true;
      await deps.deleteLogin(userId);
    }],
  ];
  for (const [step, label, run] of steps) {
    try {
      await run();
      deps.log(`${step}_done`);
    } catch (error) {
      deps.log(`${step}_failed`, { kind: errorKind(error) });
      return stop(
        500,
        "partial_failure",
        changed
          ? `Payments have been stopped, but the deletion didn't finish (it stopped while ${label}). The account has not been fully deleted yet. Press Complete deletion again to finish.`
          : `The deletion couldn't start (it stopped while ${label}). ${NOTHING_CHANGED} Please try again.`,
        { step },
      );
    }
  }

  // Emails never undo or fail the deletion.
  if (target.email) {
    try {
      await deps.sendCustomerEmail(target.email, notice);
    } catch (error) {
      deps.log("customer_email_failed", { kind: errorKind(error) });
    }
  }
  if (notice.creditBalance > 0 || notice.prepaidHours > 0) {
    try {
      await deps.sendAdminNote(notice);
    } catch (error) {
      deps.log("admin_note_failed", { kind: errorKind(error) });
    }
  }

  return { ok: true };
}
