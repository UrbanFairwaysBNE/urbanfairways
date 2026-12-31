// A refused caller must never reach the body, Stripe, the database or email
// in delete-customer, cancel-membership, send-bulk-email or complete-account-deletion. Everything outside
// the functions is a fake: nothing here talks to a real service.
import { afterAll, beforeAll, beforeEach, describe, expect, mock, test } from "bun:test";

type Handler = (req: Request) => Promise<Response>;

const SERVICE = "test-service-value";
const touched: string[] = [];
const handlers: Handler[] = [];

const fakeClient = () => ({
  auth: {
    getUser: async (token: string) => {
      touched.push("check:getUser");
      if (token === "broken-token") throw new Error("auth down");
      const id = token === "customer-token" ? "customer-id" : null;
      return { data: { user: id ? { id } : null }, error: id ? null : { message: "invalid" } };
    },
    admin: new Proxy({}, { get: (_t, p) => () => { touched.push(`database:auth.admin.${String(p)}`); throw new Error("reached"); } }),
  },
  rpc: async (name: string) => {
    if (name === "has_role") {
      touched.push("check:has_role");
      return { data: false, error: null };
    }
    touched.push(`database:rpc.${name}`);
    throw new Error("reached");
  },
  from: (table: string) => {
    touched.push(`database:${table}`);
    throw new Error("reached");
  },
});

const supabaseModule = () => ({ createClient: () => fakeClient() });
class FakeStripe {
  constructor() {
    touched.push("stripe");
  }
}
class FakeResend {
  emails = { send: async () => { touched.push("email"); throw new Error("reached"); } };
}

mock.module("https://deno.land/std@0.190.0/http/server.ts", () => ({ serve: (h: Handler) => { handlers.push(h); } }));
mock.module("https://esm.sh/@supabase/supabase-js@2", supabaseModule);
mock.module("https://esm.sh/@supabase/supabase-js@2.57.2", supabaseModule);
mock.module("npm:@supabase/supabase-js@2.57.2", supabaseModule);
mock.module("npm:@supabase/supabase-js@2", supabaseModule);
mock.module("https://esm.sh/stripe@18.5.0", () => ({ default: FakeStripe }));
mock.module("npm:stripe@18.5.0", () => ({ default: FakeStripe }));
mock.module("npm:@supabase/supabase-js@2/cors", () => ({
  corsHeaders: { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type" },
}));
mock.module("npm:resend@2.0.0", () => ({ Resend: FakeResend }));

const env: Record<string, string> = {
  SUPABASE_URL: "http://backend.invalid",
  SUPABASE_SERVICE_ROLE_KEY: SERVICE,
  SUPABASE_ANON_KEY: "test-public-value",
  STRIPE_SECRET_KEY: "test-payments-value",
  RESEND_API_KEY: "test-email-value",
};
const realFetch = globalThis.fetch;
const realDeno = (globalThis as any).Deno;
(globalThis as any).Deno = {
  env: { get: (k: string) => env[k] },
  serve: (h: Handler) => { handlers.push(h); },
};
(globalThis as any).fetch = async () => {
  touched.push("network");
  throw new Error("reached");
};

const FUNCTIONS = ["delete-customer", "cancel-membership", "send-bulk-email", "complete-account-deletion"];
const functions: Record<string, Handler> = {};

beforeAll(async () => {
  for (const name of FUNCTIONS) {
    const before = handlers.length;
    await import(`../${name}/index.ts`);
    expect(handlers.length).toBe(before + 1);
    functions[name] = handlers[before];
  }
});

beforeEach(() => {
  touched.length = 0;
});

// Other test files share this process: give them back the real globals.
afterAll(() => {
  globalThis.fetch = realFetch;
  if (realDeno === undefined) delete (globalThis as any).Deno;
  else (globalThis as any).Deno = realDeno;
});

const post = (headers: Record<string, string>) =>
  new Request("http://localhost/fn", {
    method: "POST",
    headers: { "Content-Type": "application/json", ...headers },
    body: JSON.stringify({
      user_id: "00000000-0000-0000-0000-000000000000",
      to: "nobody@example.invalid",
      subject: "s",
      html: "h",
      request_id: "00000000-0000-4000-8000-000000000000",
      action: "complete",
      confirm: "DELETE",
    }),
  });

const beyondTheCheck = () => touched.filter((t) => !t.startsWith("check:"));

for (const name of FUNCTIONS) {
  describe(`${name} refuses callers before doing anything`, () => {
    test("signed out: 401, nothing touched at all", async () => {
      const req = post({});
      const res = await functions[name](req);
      expect(res.status).toBe(401);
      expect(await res.json()).toEqual({ success: false, error: "Not authorised" });
      expect(res.headers.get("Access-Control-Allow-Origin")).toBe("*");
      expect(req.bodyUsed).toBe(false);
      expect(touched).toEqual([]);
    });

    test("invalid sign-in: 401, body, Stripe, database and email untouched", async () => {
      const req = post({ Authorization: "Bearer not-a-session" });
      const res = await functions[name](req);
      expect(res.status).toBe(401);
      expect(req.bodyUsed).toBe(false);
      expect(touched).toEqual(["check:getUser"]);
    });

    test("signed-in customer: 403, body, Stripe, database and email untouched", async () => {
      const req = post({ Authorization: "Bearer customer-token" });
      const res = await functions[name](req);
      expect(res.status).toBe(403);
      expect(await res.json()).toEqual({ success: false, error: "Not authorised" });
      expect(req.bodyUsed).toBe(false);
      expect(touched).toEqual(["check:getUser", "check:has_role"]);
      expect(beyondTheCheck()).toEqual([]);
    });

    test("an error during the check refuses, nothing else touched", async () => {
      const req = post({ Authorization: "Bearer broken-token" });
      const res = await functions[name](req);
      expect(res.status).toBe(401);
      expect(req.bodyUsed).toBe(false);
      expect(beyondTheCheck()).toEqual([]);
    });

    test("the fakes do notice a caller that gets past the check", async () => {
      const req = post({ Authorization: `Bearer ${SERVICE}` });
      await functions[name](req);
      expect(req.bodyUsed || beyondTheCheck().length > 0).toBe(true);
    });

    test("OPTIONS is still answered without a sign-in", async () => {
      const res = await functions[name](new Request("http://localhost/fn", { method: "OPTIONS" }));
      expect(res.status).toBe(200);
      expect(touched).toEqual([]);
    });
  });
}
