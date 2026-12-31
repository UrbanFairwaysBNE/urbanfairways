import { describe, expect, test } from "bun:test";
import { type CentreEmail, type DeletionRequest, handleRequest, type RequestDeps } from "./logic";

const ME = "11111111-1111-4111-8111-111111111111";
const OTHER = "22222222-2222-4222-8222-222222222222";
const LOGIN_EMAIL = "login@example.test";
const START = new Date("2026-12-31T02:00:00.000Z");

function setup(over: Partial<RequestDeps> & { admin?: boolean; contact?: { name: string | null; phone: string | null } } = {}) {
  const rows: (DeletionRequest & { withdrawn_at?: string })[] = [];
  const seen = { ids: [] as string[], emails: [] as CentreEmail[], logs: [] as string[] };
  const clock = { now: START };
  const note = (id: string) => void seen.ids.push(id);
  const open = (userId: string) => rows.find((r) => r.user_id === userId && (r.status === "requested" || r.status === "completing")) ?? null;
  const deps: RequestDeps = {
    getCaller: async (token) => (token === "good" ? { id: ME, email: LOGIN_EMAIL } : null),
    isAdmin: async (id) => (note(id), !!over.admin),
    loadSummary: async (id) => (note(id), { membershipName: "Birdie", creditBalance: 40, prepaidHours: 2.5, ownsCompany: false, hasLeagueAccount: true }),
    listOpenBookings: async (id) => (note(id), [{ booking_date: "2027-01-02", start_time: "09:00:00", end_time: "10:00:00" }]),
    nowLocal: () => "2026-12-31 12:00:00",
    now: () => clock.now,
    getOpenRequest: async (id) => (note(id), open(id)),
    countRequestsSince: async (id, since) => (note(id), rows.filter((r) => r.user_id === id && r.requested_at >= since).length),
    createRequest: async (id, requested_at, due_at) => {
      note(id);
      if (open(id)) return null;
      const row: DeletionRequest = { id: `req-${rows.length + 1}`, user_id: id, requested_at, due_at, status: "requested", email_sent_at: null };
      rows.push(row);
      return { ...row };
    },
    markEmailSent: async (requestId, at) => {
      const row = rows.find((r) => r.id === requestId);
      if (row) row.email_sent_at = at;
    },
    withdrawRequest: async (id, at) => {
      note(id);
      const row = rows.find((r) => r.user_id === id && r.status === "requested");
      if (!row) return null;
      row.status = "withdrawn";
      row.withdrawn_at = at;
      return { ...row };
    },
    getContact: async (id) => (note(id), over.contact ?? { name: "Pat Example", phone: "0400 000 000" }),
    formatVenue: (iso) => `venue(${iso})`,
    adminCustomersUrl: async () => "https://venue.test/admin/customers",
    sendCentreEmail: async (mail) => void seen.emails.push(mail),
    log: (step, details) => void seen.logs.push(`${step} ${JSON.stringify(details ?? {})}`),
    ...over,
  };
  return { deps, seen, rows, clock };
}

const call = (action: string, extra: Record<string, unknown> = {}) => ({ token: "good", body: { action, ...extra } });

describe("who can ask", () => {
  test("not signed in is refused", async () => {
    const { deps, rows, seen } = setup();
    expect((await handleRequest({ token: null, body: { action: "request" } }, deps)).status).toBe(401);
    expect((await handleRequest({ token: "bad", body: { action: "request" } }, deps)).status).toBe(401);
    expect(rows).toEqual([]);
    expect(seen.emails).toEqual([]);
  });

  test("admins are refused for every action", async () => {
    const { deps, rows } = setup({ admin: true });
    for (const action of ["status", "request", "withdraw"]) {
      expect((await handleRequest(call(action), deps)).status).toBe(403);
    }
    expect(rows).toEqual([]);
  });

  test("a user id or email in the body is ignored", async () => {
    const { deps, rows, seen } = setup();
    for (const action of ["status", "request", "withdraw"]) {
      await handleRequest(call(action, { user_id: OTHER, userId: OTHER, email: "victim@example.test" }), deps);
    }
    expect(new Set(seen.ids)).toEqual(new Set([ME]));
    expect(rows.every((r) => r.user_id === ME)).toBe(true);
  });
});

describe("a customer can never delete an account here", () => {
  test("the old delete action deletes nothing and creates nothing", async () => {
    const { deps, rows, seen } = setup();
    for (const body of [
      { action: "delete", confirm: "DELETE", password: "anything" },
      { action: "preview" },
      { action: "complete", confirm: "DELETE" },
      {},
    ]) {
      const res = await handleRequest({ token: "good", body }, deps);
      expect(res.status).toBe(400);
      expect(res.body.code).toBe("bad_action");
    }
    expect(rows).toEqual([]);
    expect(seen.emails).toEqual([]);
    // The request function has no way to delete: none of the deletion steps exist on it.
    for (const step of ["deleteLogin", "deleteAccountData", "removeFiles", "stripe", "setDefaultTier", "revokeDoorCode", "verifyPassword"]) {
      expect(step in deps).toBe(false);
    }
  });
});

describe("status", () => {
  test("reports what applies, the league flag and no request, and changes nothing", async () => {
    const { deps, rows, seen } = setup();
    const res = await handleRequest(call("status"), deps);
    expect(res.body).toEqual({
      success: true,
      membership_name: "Birdie",
      upcoming_bookings: 1,
      credit_balance: 40,
      prepaid_hours: 2.5,
      owns_company_account: false,
      has_league_account: true,
      request: null,
    });
    expect(rows).toEqual([]);
    expect(seen.emails).toEqual([]);
  });

  test("the league flag is false without a linked league account", async () => {
    const { deps } = setup({
      loadSummary: async () => ({ membershipName: null, creditBalance: 0, prepaidHours: 0, ownsCompany: false }),
    });
    expect((await handleRequest(call("status"), deps)).body.has_league_account).toBe(false);
  });

  test("shows the open request", async () => {
    const { deps } = setup();
    await handleRequest(call("request"), deps);
    const res = await handleRequest(call("status"), deps);
    expect(res.body.request).toEqual({
      requested_at: "2026-12-31T02:00:00.000Z",
      due_at: "2027-01-07T02:00:00.000Z",
      status: "requested",
    });
  });
});

describe("request", () => {
  test("creates one request due in 7 days and sends the centre one email", async () => {
    const { deps, rows, seen } = setup();
    const res = await handleRequest(call("request"), deps);
    expect(res.status).toBe(200);
    expect(res.body.already_open).toBe(false);
    expect(rows.length).toBe(1);
    expect(rows[0]).toMatchObject({ user_id: ME, status: "requested", requested_at: "2026-12-31T02:00:00.000Z", due_at: "2027-01-07T02:00:00.000Z" });
    expect(rows[0].email_sent_at).not.toBeNull();
    expect(seen.emails.length).toBe(1);
    const mail = seen.emails[0];
    expect(mail.replyTo).toBe(LOGIN_EMAIL);
    expect(mail.button?.url).toBe("https://venue.test/admin/customers");
    for (const part of ["Pat Example", LOGIN_EMAIL, "0400 000 000", "venue(2026-12-31T02:00:00.000Z)", "venue(2027-01-07T02:00:00.000Z)", "Birdie", "$40.00", "2.5"]) {
      expect(mail.html).toContain(part);
    }
    // The subject carries no personal details.
    expect(mail.subject).toBe("Account deletion request");
  });

  test("a second request returns the first and sends no second email", async () => {
    const { deps, rows, seen } = setup();
    const first = await handleRequest(call("request"), deps);
    const second = await handleRequest(call("request"), deps);
    expect(second.status).toBe(200);
    expect(second.body.already_open).toBe(true);
    expect(second.body.request).toEqual(first.body.request);
    expect(rows.length).toBe(1);
    expect(seen.emails.length).toBe(1);
  });

  test("two requests in the same moment make one request and one email", async () => {
    const { deps, rows, seen } = setup();
    // Both pass the "is one open?" check before either is saved.
    deps.getOpenRequest = (() => {
      let first = 2;
      return async (id: string) => (first-- > 0 ? null : rows.find((r) => r.user_id === id && r.status === "requested") ?? null);
    })();
    const [a, b] = await Promise.all([handleRequest(call("request"), deps), handleRequest(call("request"), deps)]);
    expect([a.status, b.status]).toEqual([200, 200]);
    expect(rows.length).toBe(1);
    expect(seen.emails.length).toBe(1);
  });

  test("an email failure keeps the request, with email_sent_at left empty", async () => {
    const { deps, rows, seen } = setup({ sendCentreEmail: async () => { throw new Error("mail down"); } });
    const res = await handleRequest(call("request"), deps);
    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(rows.length).toBe(1);
    expect(rows[0].status).toBe("requested");
    expect(rows[0].email_sent_at).toBeNull();
    const logged = seen.logs.join("\n");
    expect(logged).toContain("request_email_failed");
    for (const personal of [LOGIN_EMAIL, "Pat Example", "0400 000 000", ME]) expect(logged).not.toContain(personal);
  });

  test("customer text is escaped in the email", async () => {
    const { deps, seen } = setup({ contact: { name: `<script>alert("x")</script> & Co`, phone: `<b>04'00</b>` } });
    await handleRequest(call("request"), deps);
    const html = seen.emails[0].html;
    expect(html).not.toContain("<script>");
    expect(html).not.toContain("<b>04");
    expect(html).toContain("&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt; &amp; Co");
    expect(html).toContain("&lt;b&gt;04&#39;00&lt;/b&gt;");
  });

  test("at most 3 requests in 24 hours", async () => {
    const { deps, rows, seen, clock } = setup();
    for (let i = 0; i < 3; i++) {
      expect((await handleRequest(call("request"), deps)).status).toBe(200);
      expect((await handleRequest(call("withdraw"), deps)).status).toBe(200);
    }
    const fourth = await handleRequest(call("request"), deps);
    expect(fourth.status).toBe(429);
    expect(fourth.body.code).toBe("too_many_requests");
    expect(rows.length).toBe(3);
    expect(seen.emails.length).toBe(6); // 3 requests + 3 withdrawals

    // A day later it is allowed again.
    clock.now = new Date(START.getTime() + 24 * 3600 * 1000 + 1000);
    expect((await handleRequest(call("request"), deps)).status).toBe(200);
  });
});

describe("withdraw", () => {
  test("withdraws an open request and tells the centre once", async () => {
    const { deps, rows, seen } = setup();
    await handleRequest(call("request"), deps);
    const res = await handleRequest(call("withdraw"), deps);
    expect(res.status).toBe(200);
    expect(rows[0].status).toBe("withdrawn");
    expect(rows[0].withdrawn_at).toBe("2026-12-31T02:00:00.000Z");
    expect(seen.emails.length).toBe(2);
    expect(seen.emails[1].subject).toBe("Account deletion request withdrawn");
    expect((await handleRequest(call("status"), deps)).body.request).toBeNull();
  });

  test("is refused while an admin is completing it", async () => {
    const { deps, rows, seen } = setup();
    await handleRequest(call("request"), deps);
    rows[0].status = "completing";
    const res = await handleRequest(call("withdraw"), deps);
    expect(res.status).toBe(409);
    expect(res.body.code).toBe("completing");
    expect(rows[0].status).toBe("completing");
    expect(seen.emails.length).toBe(1);
  });

  test("with nothing open there is nothing to withdraw, and no email", async () => {
    const { deps, seen } = setup();
    expect((await handleRequest(call("withdraw"), deps)).status).toBe(404);
    expect(seen.emails).toEqual([]);
  });

  test("an email failure still withdraws", async () => {
    const { deps, rows } = setup();
    await handleRequest(call("request"), deps);
    deps.sendCentreEmail = async () => { throw new Error("mail down"); };
    expect((await handleRequest(call("withdraw"), deps)).status).toBe(200);
    expect(rows[0].status).toBe("withdrawn");
  });
});
