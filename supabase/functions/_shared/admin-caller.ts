// Shared caller check for admin-only edge functions.
// Same rule as isTrustedCaller in door-code-manager: the service role key as
// bearer or apikey, or a bearer token whose user has the admin role (has_role).
// Call it right after the OPTIONS reply, before reading the body or touching
// Stripe, the database or email. Never logs a token, key, id or email.

export type CallerVerdict = "trusted" | "unauthenticated" | "forbidden";

export interface CallerCheckDeps {
  /** The service role key; a blank value never matches. */
  serviceKey: string;
  /** Resolves the signed-in user's id for a bearer token, or null when it is not a valid sign-in. */
  getUserId: (token: string) => Promise<string | null>;
  /** True only when the user has the admin role. Throws when the check cannot be made. */
  isAdmin: (userId: string) => Promise<boolean>;
}

export async function checkAdminCaller(req: Request, deps: CallerCheckDeps): Promise<CallerVerdict> {
  let signedIn = false;
  try {
    const bearer = (req.headers.get("authorization") ?? "").replace(/^Bearer\s+/i, "").trim();
    const apikey = (req.headers.get("apikey") ?? "").trim();
    if (deps.serviceKey && (bearer === deps.serviceKey || apikey === deps.serviceKey)) return "trusted";
    if (!bearer) return "unauthenticated";

    const userId = await deps.getUserId(bearer);
    if (!userId) return "unauthenticated";
    signedIn = true;

    return (await deps.isAdmin(userId)) === true ? "trusted" : "forbidden";
  } catch (_err) {
    // If the check itself errors, refuse.
    console.error(`[admin-caller] caller check errored during ${signedIn ? "role" : "sign-in"} check; refusing`);
    return signedIn ? "forbidden" : "unauthenticated";
  }
}

async function defaultDeps(): Promise<CallerCheckDeps> {
  const url = Deno.env.get("SUPABASE_URL") ?? "";
  const serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";
  // deno-lint-ignore no-explicit-any
  let client: any = null;
  const getClient = async () => {
    if (!client) {
      const { createClient } = await import("npm:@supabase/supabase-js@2");
      client = createClient(url, serviceKey, { auth: { persistSession: false, autoRefreshToken: false } });
    }
    return client;
  };
  return {
    serviceKey,
    getUserId: async (token) => {
      const { data } = await (await getClient()).auth.getUser(token);
      return data?.user?.id ?? null;
    },
    isAdmin: async (userId) => {
      const { data, error } = await (await getClient()).rpc("has_role", { _user_id: userId, _role: "admin" });
      if (error) throw new Error("role check failed");
      return data === true;
    },
  };
}

/**
 * Returns null when the caller may proceed, otherwise the refusal to send back:
 * 401 when there is no valid sign-in, 403 when signed in but not an admin.
 */
export async function requireAdminCaller(
  req: Request,
  corsHeaders: Record<string, string>,
  deps?: CallerCheckDeps,
): Promise<Response | null> {
  let verdict: CallerVerdict;
  try {
    verdict = await checkAdminCaller(req, deps ?? (await defaultDeps()));
  } catch (_err) {
    console.error("[admin-caller] caller check could not start; refusing");
    verdict = "unauthenticated";
  }
  if (verdict === "trusted") return null;
  return new Response(JSON.stringify({ success: false, error: "Not authorised" }), {
    status: verdict === "forbidden" ? 403 : 401,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });
}
