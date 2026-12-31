import { describe, expect, test } from "bun:test";
import { bookingEndLocal, countUpcoming, type Deps, handleRequest, type StripePort } from "./logic";

const ME = "11111111-1111-4111-8111-111111111111";
const OTHER = "22222222-2222-4222-8222-222222222222";
const LOGIN_EMAIL = "login@example.test";
const PROFILE_EMAIL = "edited-profile@example.test";
const NOW = "2026-12-31 12:00:00";

interface FakeSub { id: string; status: string; metadataUserId?: string | null }

function fakeStripe(customers: Record<string, FakeSub[]>, opts: { pageSize?: number; cancelDoesNothing?: string[]; failOn?: string; saved?: Record<string, { email: string | null }> } = {}) {
  const pageSize = opts.pageSize ?? 2;
  const calls: string[] = [];
  const emails: string[] = [];
  const deleted: string[] = [];
  const cancelled: string[] = [];
  const page = <T extends { id: string }>(all: T[], after?: string) => {
    const start = after ? all.findIndex((x) => x.id === after) + 1 : 0;
    return { items: all.slice(start, start + pageSize), hasMore: start + pageSize < all.length };
  };
  const boom = (name: string) => {
    calls.push(name);
    if (opts.failOn === name) throw new Error("stripe down");
  };
  const port: StripePort = {
    async listCustomers(email, after) {
      boom("listCustomers");
      emails.push(email);
      // Customers in opts.saved are under another email (or none), so the email search never finds them.
      const live = Object.keys(customers).filter((id) => !deleted.includes(id) && !opts.saved?.[id]).map((id) => ({ id }));
      const p = page(live, after);
      return { ids: p.items.map((c) => c.id), hasMore: p.hasMore };
    },
    async listSubscriptions(customerId, after) {
      boom("listSubscriptions");
      return page(customers[customerId] ?? [], after);
    },
    async getCustomer(id) {
      boom("getCustomer");
      if (!(id in customers) || deleted.includes(id)) return { exists: false, email: null };
      return { exists: true, email: opts.saved?.[id] ? opts.saved[id].email : LOGIN_EMAIL };
    },
    async cancelSubscription(id) {
      boom("cancelSubscription");
      cancelled.push(id);
      if (opts.cancelDoesNothing?.includes(id)) return;
      for (const subs of Object.values(customers)) for (const s of subs) if (s.id === id) s.status = "canceled";
    },
    async deleteCustomer(id) {
      boom("deleteCustomer");
      deleted.push(id);
    },
  };
  return { port, calls, emails, deleted, cancelled, customers };
}

function setup(over: Partial<Deps> & { admin?: boolean; password?: string; bookings?: { booking_date: string; start_time: string; end_time: string }[] } = {}) {
  const seen = {
    ids: [] as string[],
    passwordEmails: [] as string[],
    customerEmails: [] as string[],
    adminNotes: 0,
    helpNotes: [] as string[],
    order: [] as string[],
    logs: [] as string[],
    tierReset: 0,
    revoked: [] as string[],
  };
  const state = { dataDeleted: false, loginDeleted: false, paid: true };
  const track = (name: string, id?: string) => {
    seen.order.push(name);
    if (id) seen.ids.push(id);
  };
  const deps: Deps = {
    getCaller: async (token) => (token === "good" && !state.loginDeleted ? { id: ME, email: LOGIN_EMAIL } : null),
    isAdmin: async (id) => (track("isAdmin", id), !!over.admin),
    verifyPassword: async (email, password) => (seen.passwordEmails.push(email), password === (over.password ?? "hunter2-right")),
    loadSummary: async (id) => (track("loadSummary", id), { membershipName: state.paid ? "Birdie" : null, creditBalance: 0, prepaidHours: 0, ownsCompany: false }),
    listOpenBookings: async (id) => (track("listOpenBookings", id), over.bookings ?? []),
    nowLocal: () => NOW,
    // An ended subscription, so the default "Birdie" member's payments are accounted for.
    stripe: fakeStripe({ cus_0: [{ id: "sub_0", status: "canceled" }] }).port,
    listSavedStripeCustomerIds: async (id) => (track("listSavedStripeCustomerIds", id), []),
    countProfilesForStripeCustomer: async () => 1,
    supportEmail: async () => "support@venue.test",
    sendAdminHelpNote: async (id) => void seen.helpNotes.push(id),
    setDefaultTier: async (id) => (track("setDefaultTier", id), (state.paid = false), void seen.tierReset++),
    listLiveDoorCodeIds: async (id) => (track("listLiveDoorCodeIds", id), ["code-1"]),
    revokeDoorCode: async (id) => void seen.revoked.push(id),
    listCsvPaths: async (id) => (track("listCsvPaths", id), state.dataDeleted ? [] : [`${ME}/a.csv`]),
    deleteAccountData: async (id) => (track("deleteAccountData", id), void (state.dataDeleted = true)),
    removeFiles: async (id) => track("removeFiles", id),
    deleteLogin: async (id) => (track("deleteLogin", id), void (state.loginDeleted = true)),
    sendCustomerEmail: async (email) => void seen.customerEmails.push(email),
    sendAdminNote: async () => void seen.adminNotes++,
    log: (step, details) => void seen.logs.push(`${step} ${JSON.stringify(details ?? {})}`),
    ...over,
  };
  return { deps, seen, state };
}

const del = (extra: Record<string, unknown> = {}) => ({
  token: "good",
  body: { action: "delete", confirm: "DELETE", password: "hunter2-right", ...extra },
});

const nothingChanged = (seen: ReturnType<typeof setup>["seen"]) => {
  for (const step of ["setDefaultTier", "deleteAccountData", "removeFiles", "deleteLogin"]) {
    expect(seen.order).not.toContain(step);
  }
  expect(seen.revoked).toEqual([]);
  expect(seen.customerEmails).toEqual([]);
};

describe("who can delete", () => {
  test("not signed in is refused", async () => {
    const { deps, seen } = setup();
    expect((await handleRequest({ token: null, body: { action: "delete" } }, deps)).status).toBe(401);
    expect((await handleRequest({ token: "bad", body: { action: "preview" } }, deps)).status).toBe(401);
    expect(seen.order).toEqual([]);
  });

  test("someone else's user_id or email in the body is ignored", async () => {
    const { deps, seen } = setup();
    const res = await handleRequest(del({ user_id: OTHER, userId: OTHER, email: "victim@example.test" }), deps);
    expect(res.status).toBe(200);
    expect(new Set(seen.ids)).toEqual(new Set([ME]));
    expect(seen.customerEmails).toEqual([LOGIN_EMAIL]);
  });

  test("admins are refused, for preview and delete", async () => {
    const { deps, seen } = setup({ admin: true });
    const res = await handleRequest(del(), deps);
    expect(res.status).toBe(403);
    expect(res.body.error).toBe("Admin accounts can't be deleted here");
    expect((await handleRequest({ token: "good", body: { action: "preview" } }, deps)).status).toBe(403);
    nothingChanged(seen);
  });
});

describe("what must be true before anything changes", () => {
  test("preview changes nothing and reports what applies", async () => {
    const { deps, seen } = setup({
      loadSummary: async () => ({ membershipName: "Eagle", creditBalance: 40, prepaidHours: 2.5, ownsCompany: true }),
      bookings: [{ booking_date: "2027-01-02", start_time: "09:00:00", end_time: "10:00:00" }],
    });
    const res = await handleRequest({ token: "good", body: { action: "preview" } }, deps);
    expect(res.body).toEqual({
      success: true,
      membership_name: "Eagle",
      has_league_account: false,
      upcoming_bookings: 1,
      credit_balance: 40,
      prepaid_hours: 2.5,
      owns_company_account: true,
    });
    nothingChanged(seen);
  });

  test("wrong password changes nothing", async () => {
    const stripe = fakeStripe({ cus_1: [{ id: "sub_1", status: "active" }] });
    const { deps, seen } = setup({ stripe: stripe.port });
    const res = await handleRequest(del({ password: "wrong" }), deps);
    expect(res.status).toBe(400);
    expect(res.body.code).toBe("wrong_password");
    expect(stripe.calls).toEqual([]);
    nothingChanged(seen);
  });

  test("wrong confirm word changes nothing", async () => {
    const stripe = fakeStripe({ cus_1: [{ id: "sub_1", status: "active" }] });
    const { deps, seen } = setup({ stripe: stripe.port });
    for (const confirm of ["delete", "DELETE ", "", undefined, true]) {
      const res = await handleRequest(del({ confirm }), deps);
      expect(res.body.code).toBe("confirm_required");
    }
    expect(seen.passwordEmails).toEqual([]);
    expect(stripe.calls).toEqual([]);
    nothingChanged(seen);
  });

  test("an upcoming booking blocks, a finished one does not", async () => {
    const stripe = fakeStripe({ cus_1: [{ id: "sub_1", status: "active" }] });
    const { deps, seen } = setup({
      stripe: stripe.port,
      bookings: [
        { booking_date: "2026-12-31", start_time: "10:00:00", end_time: "11:00:00" }, // ended
        { booking_date: "2026-12-31", start_time: "11:30:00", end_time: "12:30:00" }, // live now
      ],
    });
    const res = await handleRequest(del(), deps);
    expect(res.status).toBe(409);
    expect(res.body.code).toBe("upcoming_bookings");
    expect(res.body.upcoming_bookings).toBe(1);
    expect(stripe.calls).toEqual([]);
    nothingChanged(seen);
  });

  test("a booking ends at its end time in venue time", () => {
    const b = { booking_date: "2026-12-31", start_time: "11:00", end_time: "12:00" };
    expect(countUpcoming([b], "2026-12-31 11:59:59")).toBe(1);
    expect(countUpcoming([b], "2026-12-31 12:00:00")).toBe(0);
    expect(bookingEndLocal({ booking_date: "2026-12-31", start_time: "23:00:00", end_time: "00:30:00" })).toBe("2027-01-01 00:30:00");
  });
});

describe("Stripe goes first", () => {
  test("a missing Stripe key deletes nothing", async () => {
    const { deps, seen } = setup({ stripe: null });
    const res = await handleRequest(del(), deps);
    expect(res.status).toBe(503);
    expect(String(res.body.error)).toContain("not deleted");
    nothingChanged(seen);
  });

  test("a Stripe error at any step deletes nothing in our database", async () => {
    for (const failOn of ["listCustomers", "listSubscriptions", "cancelSubscription", "deleteCustomer"]) {
      const stripe = fakeStripe({ cus_1: [{ id: "sub_1", status: "active" }] }, { failOn });
      const { deps, seen } = setup({ stripe: stripe.port });
      const res = await handleRequest(del(), deps);
      expect(res.status).toBe(502);
      expect(String(res.body.error)).toContain("not deleted");
      for (const step of ["deleteAccountData", "removeFiles", "deleteLogin"]) expect(seen.order).not.toContain(step);
      expect(seen.revoked).toEqual([]);
      expect(seen.customerEmails).toEqual([]);
    }
  });

  test("every customer and every page of subscriptions is cancelled, whatever its state", async () => {
    const stripe = fakeStripe(
      {
        cus_1: [
          { id: "sub_a", status: "active" },
          { id: "sub_b", status: "past_due" },
          { id: "sub_c", status: "trialing" },
          { id: "sub_d", status: "canceled" },
          { id: "sub_e", status: "paused" },
        ],
        cus_2: [{ id: "sub_f", status: "unpaid" }, { id: "sub_g", status: "incomplete_expired" }, { id: "sub_h", status: "incomplete" }],
        cus_3: [],
      },
      { pageSize: 2 },
    );
    const { deps, seen } = setup({ stripe: stripe.port });
    const res = await handleRequest(del(), deps);
    expect(res.status).toBe(200);
    expect(stripe.calls.filter((c) => c === "cancelSubscription").length).toBe(6);
    const statuses = Object.values(stripe.customers).flat().map((s) => s.status);
    expect(statuses.every((s) => s === "canceled" || s === "incomplete_expired")).toBe(true);
    expect(stripe.deleted).toEqual(["cus_1", "cus_2", "cus_3"]);
    expect(seen.tierReset).toBe(1);
    // Stripe is finished before our data is touched, and the login goes last.
    expect(seen.order.indexOf("setDefaultTier")).toBeLessThan(seen.order.indexOf("deleteAccountData"));
    expect(seen.order.slice(-4)).toEqual(["listCsvPaths", "deleteAccountData", "removeFiles", "deleteLogin"]);
    expect(seen.revoked).toEqual(["code-1"]);
  });

  test("a subscription still live after cancelling stops the deletion", async () => {
    const stripe = fakeStripe(
      { cus_1: [{ id: "sub_a", status: "active" }, { id: "sub_b", status: "active" }, { id: "sub_c", status: "past_due" }] },
      { cancelDoesNothing: ["sub_c"] },
    );
    const { deps, seen } = setup({ stripe: stripe.port });
    const res = await handleRequest(del(), deps);
    expect(res.status).toBe(502);
    expect(stripe.deleted).toEqual([]);
    nothingChanged(seen);
  });

  test("the login email is used even when the profile email differs", async () => {
    const stripe = fakeStripe({ cus_1: [{ id: "sub_a", status: "active" }] });
    const { deps, seen } = setup({
      stripe: stripe.port,
      // A profile the customer edited. Nothing in the flow may read its email.
      loadSummary: async () =>
        ({ membershipName: null, creditBalance: 0, prepaidHours: 0, ownsCompany: false, email: PROFILE_EMAIL }) as never,
    });
    expect((await handleRequest(del({ email: PROFILE_EMAIL }), deps)).status).toBe(200);
    expect(new Set(stripe.emails)).toEqual(new Set([LOGIN_EMAIL]));
    expect(seen.passwordEmails).toEqual([LOGIN_EMAIL]);
    expect(seen.customerEmails).toEqual([LOGIN_EMAIL]);
  });
});

describe("finishing the job", () => {
  test("a failure after Stripe is reported honestly, and a retry finishes", async () => {
    const stripe = fakeStripe({ cus_1: [{ id: "sub_a", status: "active" }] });
    let filesBroken = true;
    const { deps, seen, state } = setup({ stripe: stripe.port });
    deps.removeFiles = async () => {
      seen.order.push("removeFiles");
      if (filesBroken) throw new Error("storage down");
    };

    const first = await handleRequest(del(), deps);
    expect(first.status).toBe(500);
    expect(first.body.success).toBe(false);
    expect(first.body.step).toBe("account_data");
    expect(String(first.body.error)).toContain("not been fully deleted");
    expect(state.loginDeleted).toBe(false);
    expect(seen.customerEmails).toEqual([]);

    filesBroken = false;
    const second = await handleRequest(del(), deps);
    expect(second.status).toBe(200);
    expect(state.loginDeleted).toBe(true);
    expect(stripe.calls.filter((c) => c === "cancelSubscription").length).toBe(1);
    expect(stripe.deleted).toEqual(["cus_1"]);
    expect(seen.customerEmails).toEqual([LOGIN_EMAIL]);

    // Once the login is gone there is nobody left to sign in as.
    expect((await handleRequest(del(), deps)).status).toBe(401);
  });

  test("a door code that cannot be removed stops before the data is deleted", async () => {
    const { deps, seen, state } = setup({
      revokeDoorCode: async () => {
        throw new Error("lock offline");
      },
    });
    const res = await handleRequest(del(), deps);
    expect(res.status).toBe(500);
    expect(res.body.step).toBe("door_codes");
    expect(seen.order).not.toContain("deleteAccountData");
    expect(state.loginDeleted).toBe(false);
  });

  test("an email failure still succeeds", async () => {
    const { deps, state } = setup({
      loadSummary: async () => ({ membershipName: null, creditBalance: 25, prepaidHours: 0, ownsCompany: false }),
      sendCustomerEmail: async () => {
        throw new Error("email down");
      },
      sendAdminNote: async () => {
        throw new Error("email down");
      },
    });
    const res = await handleRequest(del(), deps);
    expect(res).toEqual({ status: 200, body: { success: true } });
    expect(state.loginDeleted).toBe(true);
  });

  test("the venue is told about unused credit or hours only when there are some", async () => {
    const none = setup();
    await handleRequest(del(), none.deps);
    expect(none.seen.adminNotes).toBe(0);

    const some = setup({
      loadSummary: async () => ({ membershipName: null, creditBalance: 0, prepaidHours: 3, ownsCompany: false }),
    });
    await handleRequest(del(), some.deps);
    expect(some.seen.adminNotes).toBe(1);
  });

  test("nothing personal is logged", async () => {
    const stripe = fakeStripe({ cus_1: [{ id: "sub_a", status: "active" }] });
    const { deps, seen } = setup({ stripe: stripe.port });
    await handleRequest(del(), deps);
    const logged = seen.logs.join("\n");
    expect(logged).not.toContain(LOGIN_EMAIL);
    expect(logged).not.toContain("hunter2-right");
    expect(logged).not.toContain("good");
  });
});

describe("no billing left running", () => {
  const member = (over: Record<string, unknown> = {}) => async () => ({
    membershipName: "Birdie", creditBalance: 0, prepaidHours: 0, ownsCompany: false, ...over,
  });

  test("a saved Stripe customer under another email has this user's subscription ended, and is not deleted", async () => {
    const stripe = fakeStripe(
      {
        cus_login: [{ id: "sub_login", status: "active" }],
        cus_old: [
          { id: "sub_mine", status: "active", metadataUserId: ME },
          { id: "sub_paused", status: "paused" },
        ],
      },
      { saved: { cus_old: { email: "an-older-address@example.test" } } },
    );
    const { deps, seen } = setup({
      stripe: stripe.port,
      listSavedStripeCustomerIds: async () => ["cus_old", "cus_old", "cus_login", "cus_gone"],
      countProfilesForStripeCustomer: async () => 1,
    });
    const res = await handleRequest(del(), deps);
    expect(res.status).toBe(200);
    expect(stripe.cancelled.sort()).toEqual(["sub_login", "sub_mine", "sub_paused"]);
    expect(stripe.customers.cus_old.every((x) => x.status === "canceled")).toBe(true);
    // Only the customer under the login's own email is deleted; cus_gone was skipped.
    expect(stripe.deleted).toEqual(["cus_login"]);
    expect(seen.tierReset).toBe(1);
    expect(seen.order).toContain("deleteLogin");
  });

  test("a saved customer with no email in Stripe is treated as theirs", async () => {
    const stripe = fakeStripe({ cus_blank: [{ id: "sub_x", status: "past_due" }] }, { saved: { cus_blank: { email: null } } });
    const { deps } = setup({ stripe: stripe.port, listSavedStripeCustomerIds: async () => ["cus_blank"], countProfilesForStripeCustomer: async () => 2 });
    expect((await handleRequest(del(), deps)).status).toBe(200);
    expect(stripe.cancelled).toEqual(["sub_x"]);
    expect(stripe.deleted).toEqual(["cus_blank"]);
  });

  test("a saved customer shared by two profiles stops, with nothing changed", async () => {
    const stripe = fakeStripe(
      { cus_shared: [{ id: "sub_unknown", status: "active" }] },
      { saved: { cus_shared: { email: "someone-else@example.test" } } },
    );
    const { deps, seen } = setup({
      stripe: stripe.port,
      listSavedStripeCustomerIds: async () => ["cus_shared"],
      countProfilesForStripeCustomer: async () => 2,
    });
    const res = await handleRequest(del(), deps);
    expect(res.status).toBe(409);
    expect(res.body.code).toBe("billing_unclear");
    expect(String(res.body.error)).toContain("not deleted");
    expect(String(res.body.error)).toContain("support@venue.test");
    expect(stripe.cancelled).toEqual([]);
    expect(stripe.deleted).toEqual([]);
    expect(seen.helpNotes).toEqual([ME]);
    nothingChanged(seen);
  });

  test("on a shared customer, another profile's subscription is left alone and this user's is ended", async () => {
    const stripe = fakeStripe(
      { cus_shared: [{ id: "sub_theirs", status: "active", metadataUserId: OTHER }, { id: "sub_mine", status: "active", metadataUserId: ME }] },
      { saved: { cus_shared: { email: "someone-else@example.test" } } },
    );
    const { deps } = setup({
      stripe: stripe.port,
      listSavedStripeCustomerIds: async () => ["cus_shared"],
      countProfilesForStripeCustomer: async () => 2,
    });
    expect((await handleRequest(del(), deps)).status).toBe(200);
    expect(stripe.cancelled).toEqual(["sub_mine"]);
    expect(stripe.customers.cus_shared[0].status).toBe("active");
    expect(stripe.deleted).toEqual([]);
  });

  test("a paid member with no subscription found stops with nothing changed", async () => {
    const stripe = fakeStripe({ cus_login: [] });
    const { deps, seen } = setup({ stripe: stripe.port, loadSummary: member() });
    const res = await handleRequest(del(), deps);
    expect(res.status).toBe(409);
    expect(res.body.code).toBe("billing_unconfirmed");
    expect(res.body.error).toBe(
      "We couldn't find the payments for your membership, so your account was not deleted. Please email support@venue.test and we'll finish it for you.",
    );
    expect(stripe.cancelled).toEqual([]);
    expect(stripe.deleted).toEqual([]);
    expect(seen.helpNotes).toEqual([ME]);
    expect(seen.adminNotes).toBe(0);
    nothingChanged(seen);
    // Logged without personal details.
    const logged = seen.logs.join("\n");
    expect(logged).toContain("billing_unconfirmed");
    for (const secret of [LOGIN_EMAIL, "hunter2-right", ME]) expect(logged).not.toContain(secret);
  });

  test("the note to the venue failing does not change the answer", async () => {
    const { deps, seen } = setup({
      stripe: fakeStripe({}).port,
      loadSummary: member(),
      sendAdminHelpNote: async () => { throw new Error("email down"); },
    });
    const res = await handleRequest(del(), deps);
    expect(res.body.code).toBe("billing_unconfirmed");
    nothingChanged(seen);
  });

  test("a custom_billing member with no subscription found continues", async () => {
    const stripe = fakeStripe({});
    const { deps, seen } = setup({ stripe: stripe.port, loadSummary: member({ customBilling: true }) });
    expect((await handleRequest(del(), deps)).status).toBe(200);
    expect(seen.helpNotes).toEqual([]);
    expect(seen.order).toContain("deleteLogin");
  });

  test("someone not on a paid tier with no subscription found continues", async () => {
    const { deps, seen } = setup({ stripe: fakeStripe({}).port, loadSummary: member({ membershipName: null }) });
    expect((await handleRequest(del(), deps)).status).toBe(200);
    expect(seen.helpNotes).toEqual([]);
  });

  test("a retry after a confirmed cancel still works", async () => {
    const stripe = fakeStripe({ cus_login: [{ id: "sub_a", status: "active" }] });
    let paid = true;
    let failData = true;
    const { deps, seen, state } = setup({ stripe: stripe.port });
    deps.loadSummary = async () => ({ membershipName: paid ? "Birdie" : null, creditBalance: 0, prepaidHours: 0, ownsCompany: false });
    deps.setDefaultTier = async () => { paid = false; seen.tierReset++; };
    // The Stripe customer saved in our payment records is deleted by the first attempt.
    deps.listSavedStripeCustomerIds = async () => ["cus_login"];
    deps.deleteAccountData = async () => {
      if (failData) throw new Error("db down");
      state.dataDeleted = true;
    };
    const first = await handleRequest(del(), deps);
    expect(first.status).toBe(500);
    expect(stripe.cancelled).toEqual(["sub_a"]);
    expect(stripe.deleted).toEqual(["cus_login"]);
    expect(paid).toBe(false);

    failData = false;
    const second = await handleRequest(del(), deps);
    expect(second.status).toBe(200);
    expect(second.body.success).toBe(true);
    expect(stripe.cancelled).toEqual(["sub_a"]);
    expect(seen.helpNotes).toEqual([]);
    expect(state.loginDeleted).toBe(true);
  });

  test("a retry works even if the tier could not be reset after the cancel", async () => {
    const stripe = fakeStripe({ cus_login: [{ id: "sub_a", status: "active" }] });
    let failTier = true;
    const { deps, state } = setup({ stripe: stripe.port, loadSummary: member() });
    deps.setDefaultTier = async () => { if (failTier) throw new Error("db down"); };
    expect((await handleRequest(del(), deps)).status).toBe(502);
    failTier = false;
    // Still on the paid tier, but the ended subscription is found, so it goes through.
    expect((await handleRequest(del(), deps)).status).toBe(200);
    expect(state.loginDeleted).toBe(true);
  });

  test("a retry works when the subscription had already ended before the first attempt", async () => {
    // Nothing to cancel, but the first attempt deletes the Stripe customer, so the retry finds no subscription.
    const stripe = fakeStripe({ cus_login: [{ id: "sub_old", status: "canceled" }] });
    let failData = true;
    const { deps, seen, state } = setup({ stripe: stripe.port });
    deps.deleteAccountData = async () => {
      if (failData) throw new Error("db down");
      state.dataDeleted = true;
    };
    expect((await handleRequest(del(), deps)).status).toBe(500);
    expect(stripe.cancelled).toEqual([]);
    expect(stripe.deleted).toEqual(["cus_login"]);
    expect(seen.tierReset).toBe(1);
    failData = false;
    expect((await handleRequest(del(), deps)).status).toBe(200);
    expect(seen.helpNotes).toEqual([]);
    expect(state.loginDeleted).toBe(true);
  });

  test("preview says whether there is a linked league account", async () => {
    const withLeague = setup({ loadSummary: member({ hasLeagueAccount: true }) });
    const yes = await handleRequest({ token: "good", body: { action: "preview" } }, withLeague.deps);
    expect(yes.body.has_league_account).toBe(true);
    const without = setup({ loadSummary: member() });
    const no = await handleRequest({ token: "good", body: { action: "preview" } }, without.deps);
    expect(no.body.has_league_account).toBe(false);
  });
});
