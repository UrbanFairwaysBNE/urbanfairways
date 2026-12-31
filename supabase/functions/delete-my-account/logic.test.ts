import { describe, expect, test } from "bun:test";
import { bookingEndLocal, countUpcoming, type Deps, handleRequest, type StripePort } from "./logic";

const ME = "11111111-1111-4111-8111-111111111111";
const OTHER = "22222222-2222-4222-8222-222222222222";
const LOGIN_EMAIL = "login@example.test";
const PROFILE_EMAIL = "edited-profile@example.test";
const NOW = "2026-12-31 12:00:00";

interface FakeSub { id: string; status: string }

function fakeStripe(customers: Record<string, FakeSub[]>, opts: { pageSize?: number; cancelDoesNothing?: string[]; failOn?: string } = {}) {
  const pageSize = opts.pageSize ?? 2;
  const calls: string[] = [];
  const emails: string[] = [];
  const deleted: string[] = [];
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
      const live = Object.keys(customers).filter((id) => !deleted.includes(id)).map((id) => ({ id }));
      const p = page(live, after);
      return { ids: p.items.map((c) => c.id), hasMore: p.hasMore };
    },
    async listSubscriptions(customerId, after) {
      boom("listSubscriptions");
      return page(customers[customerId] ?? [], after);
    },
    async cancelSubscription(id) {
      boom("cancelSubscription");
      if (opts.cancelDoesNothing?.includes(id)) return;
      for (const subs of Object.values(customers)) for (const s of subs) if (s.id === id) s.status = "canceled";
    },
    async deleteCustomer(id) {
      boom("deleteCustomer");
      deleted.push(id);
    },
  };
  return { port, calls, emails, deleted, customers };
}

function setup(over: Partial<Deps> & { admin?: boolean; password?: string; bookings?: { booking_date: string; start_time: string; end_time: string }[] } = {}) {
  const seen = {
    ids: [] as string[],
    passwordEmails: [] as string[],
    customerEmails: [] as string[],
    adminNotes: 0,
    order: [] as string[],
    logs: [] as string[],
    tierReset: 0,
    revoked: [] as string[],
  };
  const state = { dataDeleted: false, loginDeleted: false };
  const track = (name: string, id?: string) => {
    seen.order.push(name);
    if (id) seen.ids.push(id);
  };
  const deps: Deps = {
    getCaller: async (token) => (token === "good" && !state.loginDeleted ? { id: ME, email: LOGIN_EMAIL } : null),
    isAdmin: async (id) => (track("isAdmin", id), !!over.admin),
    verifyPassword: async (email, password) => (seen.passwordEmails.push(email), password === (over.password ?? "hunter2-right")),
    loadSummary: async (id) => (track("loadSummary", id), { membershipName: "Birdie", creditBalance: 0, prepaidHours: 0, ownsCompany: false }),
    listOpenBookings: async (id) => (track("listOpenBookings", id), over.bookings ?? []),
    nowLocal: () => NOW,
    stripe: fakeStripe({}).port,
    setDefaultTier: async (id) => (track("setDefaultTier", id), void seen.tierReset++),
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
