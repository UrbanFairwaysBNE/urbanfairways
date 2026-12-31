import { describe, expect, test } from "bun:test";
import { checkAdminCaller, requireAdminCaller, type CallerCheckDeps } from "./admin-caller";

const SERVICE = "test-service-value";
const cors = { "Access-Control-Allow-Origin": "*" };

function fakes(over: Partial<CallerCheckDeps> = {}) {
  const calls: string[] = [];
  const deps: CallerCheckDeps = {
    serviceKey: SERVICE,
    getUserId: async (token) => {
      calls.push("getUserId");
      if (token === "admin-token") return "admin-id";
      if (token === "customer-token") return "customer-id";
      return null;
    },
    isAdmin: async (id) => {
      calls.push("isAdmin");
      return id === "admin-id";
    },
    ...over,
  };
  return { deps, calls };
}

const request = (headers: Record<string, string> = {}) =>
  new Request("http://localhost/fn", { method: "POST", headers, body: "{}" });

describe("admin caller check", () => {
  test("no token is refused with 401 and nothing is looked up", async () => {
    const { deps, calls } = fakes();
    const res = await requireAdminCaller(request(), cors, deps);
    expect(res?.status).toBe(401);
    expect(await res?.json()).toEqual({ success: false, error: "Not authorised" });
    expect(res?.headers.get("Access-Control-Allow-Origin")).toBe("*");
    expect(calls).toEqual([]);
  });

  test("an invalid token is refused with 401 and the role is never checked", async () => {
    const { deps, calls } = fakes();
    const res = await requireAdminCaller(request({ authorization: "Bearer nonsense" }), cors, deps);
    expect(res?.status).toBe(401);
    expect(calls).toEqual(["getUserId"]);
  });

  test("a signed-in customer is refused with 403", async () => {
    const { deps } = fakes();
    const res = await requireAdminCaller(request({ authorization: "Bearer customer-token" }), cors, deps);
    expect(res?.status).toBe(403);
    expect(await res?.json()).toEqual({ success: false, error: "Not authorised" });
    expect(res?.headers.get("Access-Control-Allow-Origin")).toBe("*");
  });

  test("an admin is let through", async () => {
    const { deps } = fakes();
    expect(await requireAdminCaller(request({ authorization: "Bearer admin-token" }), cors, deps)).toBeNull();
  });

  test("the service key is let through as bearer or apikey, without any lookup", async () => {
    const { deps, calls } = fakes();
    expect(await requireAdminCaller(request({ authorization: `Bearer ${SERVICE}` }), cors, deps)).toBeNull();
    expect(await requireAdminCaller(request({ apikey: SERVICE }), cors, deps)).toBeNull();
    expect(calls).toEqual([]);
  });

  test("a blank service key never matches a blank header", async () => {
    const { deps } = fakes({ serviceKey: "" });
    expect(await checkAdminCaller(request({ apikey: "" }), deps)).toBe("unauthenticated");
    expect(await checkAdminCaller(request({ authorization: "Bearer " }), deps)).toBe("unauthenticated");
  });

  test("an error while checking the sign-in refuses with 401", async () => {
    const { deps } = fakes({ getUserId: async () => { throw new Error("down"); } });
    const res = await requireAdminCaller(request({ authorization: "Bearer admin-token" }), cors, deps);
    expect(res?.status).toBe(401);
  });

  test("an error while checking the role refuses with 403, even for an admin", async () => {
    const { deps } = fakes({ isAdmin: async () => { throw new Error("down"); } });
    const res = await requireAdminCaller(request({ authorization: "Bearer admin-token" }), cors, deps);
    expect(res?.status).toBe(403);
  });

  test("a role answer that is not exactly true is refused", async () => {
    const { deps } = fakes({ isAdmin: (async () => "yes") as unknown as CallerCheckDeps["isAdmin"] });
    expect(await checkAdminCaller(request({ authorization: "Bearer admin-token" }), deps)).toBe("forbidden");
  });
});
