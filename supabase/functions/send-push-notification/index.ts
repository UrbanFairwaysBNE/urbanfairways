import { createClient } from "npm:@supabase/supabase-js@2";
import { corsHeaders } from "npm:@supabase/supabase-js@2/cors";
import {
  apnsOutcome,
  cleanPem,
  describeApnsReason,
  describeFcmReason,
  fcmOutcome,
  missingSettings,
  parseApnsReason,
  parseFcmReason,
  resolveAudience,
  summarise,
  type SendResult,
} from "./logic.ts";

// IMPORTANT: never log or return a phone token (or a URL holding one), a key or an access token.

const PAGE_SIZE = 1000;
const SEND_BATCH = 20;
const ID_CHUNK = 100;
const DELETE_CHUNK = 50;

const json = (payload: unknown, status = 200) =>
  new Response(JSON.stringify(payload), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });

const base64url = (data: string) =>
  btoa(data).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

const errorName = (error: unknown) => (error instanceof Error ? error.name : "Error");

// ---------- Apple (APNs) ----------

interface ApnsSetup {
  jwt: string;
  bundleId: string;
}

async function generateAPNsJWT(keyId: string, teamId: string, privateKeyPem: string): Promise<string> {
  const header = { alg: "ES256", kid: keyId };
  const payload = { iss: teamId, iat: Math.floor(Date.now() / 1000) };
  const unsignedToken = `${base64url(JSON.stringify(header))}.${base64url(JSON.stringify(payload))}`;

  const binaryDer = Uint8Array.from(atob(cleanPem(privateKeyPem)), (c) => c.charCodeAt(0));
  const key = await crypto.subtle.importKey(
    "pkcs8",
    binaryDer,
    { name: "ECDSA", namedCurve: "P-256" },
    false,
    ["sign"],
  );
  const signature = await crypto.subtle.sign(
    { name: "ECDSA", hash: "SHA-256" },
    key,
    new TextEncoder().encode(unsignedToken),
  );
  return `${unsignedToken}.${base64url(String.fromCharCode(...new Uint8Array(signature)))}`;
}

/** Builds Apple's token once. Returns a plain reason instead when iPhone alerts cannot be sent. */
async function prepareApns(): Promise<{ setup: ApnsSetup } | { reason: string }> {
  const values = {
    APNS_KEY_ID: Deno.env.get("APNS_KEY_ID")?.trim(),
    APNS_TEAM_ID: Deno.env.get("APNS_TEAM_ID")?.trim(),
    APNS_PRIVATE_KEY: Deno.env.get("APNS_PRIVATE_KEY"),
    APNS_BUNDLE_ID: Deno.env.get("APNS_BUNDLE_ID")?.trim(),
  };
  const missing = missingSettings(values);
  if (missing.length > 0) {
    return { reason: `iPhone alerts are not set up: missing ${missing.join(", ")}` };
  }
  try {
    const jwt = await generateAPNsJWT(values.APNS_KEY_ID!, values.APNS_TEAM_ID!, values.APNS_PRIVATE_KEY!);
    return { setup: { jwt, bundleId: values.APNS_BUNDLE_ID! } };
  } catch (error) {
    console.error(`[PUSH] Could not read APNS_PRIVATE_KEY (${errorName(error)})`);
    return { reason: "iPhone alerts are not set up: APNS_PRIVATE_KEY could not be read (it must be the .p8 key text)" };
  }
}

/** Returns null when Apple accepted the alert, otherwise Apple's reason. */
async function sendApns(
  token: string,
  title: string,
  body: string,
  setup: ApnsSetup,
  useSandbox: boolean,
): Promise<string | null> {
  const host = useSandbox ? "api.sandbox.push.apple.com" : "api.push.apple.com";
  let response: Response;
  try {
    response = await fetch(`https://${host}/3/device/${token}`, {
      method: "POST",
      headers: {
        authorization: `bearer ${setup.jwt}`,
        "apns-topic": setup.bundleId,
        "apns-push-type": "alert",
        "apns-priority": "10",
        "apns-expiration": String(Math.floor(Date.now() / 1000) + 24 * 60 * 60),
        "content-type": "application/json",
      },
      body: JSON.stringify({
        aps: { alert: { title, body }, sound: "default", badge: 1 },
      }),
    });
  } catch (error) {
    // The error text can hold the request URL (and so the token): log its name only.
    console.error(`[PUSH] Could not reach Apple (${errorName(error)})`);
    return "Could not reach Apple";
  }
  const text = await response.text();
  if (response.ok) return null;
  return parseApnsReason(response.status, text);
}

// ---------- Google (FCM v1) ----------

interface ServiceAccount {
  project_id: string;
  private_key: string;
  client_email: string;
  token_uri: string;
}

function prepareFcm(): { account: ServiceAccount } | { reason: string } {
  const raw = Deno.env.get("FIREBASE_SERVICE_ACCOUNT_JSON");
  if (!raw || raw.trim().length === 0) {
    return { reason: "Android alerts are not set up: missing FIREBASE_SERVICE_ACCOUNT_JSON" };
  }
  try {
    const parsed = JSON.parse(raw);
    if (
      !parsed || typeof parsed.project_id !== "string" || typeof parsed.private_key !== "string" ||
      typeof parsed.client_email !== "string"
    ) {
      return { reason: "Android alerts are not set up: FIREBASE_SERVICE_ACCOUNT_JSON is not a service account file" };
    }
    return {
      account: {
        project_id: parsed.project_id,
        private_key: parsed.private_key,
        client_email: parsed.client_email,
        token_uri: typeof parsed.token_uri === "string" && parsed.token_uri
          ? parsed.token_uri
          : "https://oauth2.googleapis.com/token",
      },
    };
  } catch (error) {
    console.error(`[PUSH] Could not read FIREBASE_SERVICE_ACCOUNT_JSON (${errorName(error)})`);
    return { reason: "Android alerts are not set up: FIREBASE_SERVICE_ACCOUNT_JSON could not be read" };
  }
}

let fcmAccessTokenCache: { token: string; expiresAt: number } | null = null;

async function getFCMAccessToken(account: ServiceAccount): Promise<string> {
  // Reuse the access token until 5 minutes before expiry
  if (fcmAccessTokenCache && Date.now() < fcmAccessTokenCache.expiresAt - 5 * 60 * 1000) {
    return fcmAccessTokenCache.token;
  }

  const now = Math.floor(Date.now() / 1000);
  const header = { alg: "RS256", typ: "JWT" };
  const payload = {
    iss: account.client_email,
    sub: account.client_email,
    scope: "https://www.googleapis.com/auth/firebase.messaging",
    aud: account.token_uri,
    iat: now,
    exp: now + 3600,
  };
  const unsignedToken = `${base64url(JSON.stringify(header))}.${base64url(JSON.stringify(payload))}`;

  let signed: string;
  try {
    const binaryDer = Uint8Array.from(atob(cleanPem(account.private_key)), (c) => c.charCodeAt(0));
    const key = await crypto.subtle.importKey(
      "pkcs8",
      binaryDer,
      { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
      false,
      ["sign"],
    );
    const signature = await crypto.subtle.sign(
      "RSASSA-PKCS1-v1_5",
      key,
      new TextEncoder().encode(unsignedToken),
    );
    signed = `${unsignedToken}.${base64url(String.fromCharCode(...new Uint8Array(signature)))}`;
  } catch {
    throw new Error("Android alerts are not set up: the key in FIREBASE_SERVICE_ACCOUNT_JSON could not be read");
  }

  let tokenResponse: Response;
  try {
    tokenResponse = await fetch(account.token_uri, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
        assertion: signed,
      }),
    });
  } catch {
    throw new Error("Could not reach Google to sign in");
  }

  const text = await tokenResponse.text();
  let data: Record<string, unknown> = {};
  try {
    data = JSON.parse(text);
  } catch {
    // not JSON
  }
  if (!tokenResponse.ok || typeof data.access_token !== "string") {
    const code = typeof data.error === "string" ? data.error : `HTTP ${tokenResponse.status}`;
    throw new Error(`Google rejected FIREBASE_SERVICE_ACCOUNT_JSON (${code})`);
  }

  const expiresIn = typeof data.expires_in === "number" ? data.expires_in : 3600;
  fcmAccessTokenCache = { token: data.access_token, expiresAt: Date.now() + expiresIn * 1000 };
  return data.access_token;
}

/** Returns null when Google accepted the alert, otherwise Google's error code. */
async function sendFcm(
  token: string,
  title: string,
  body: string,
  account: ServiceAccount,
  accessToken: string,
): Promise<string | null> {
  let response: Response;
  try {
    response = await fetch(
      `https://fcm.googleapis.com/v1/projects/${account.project_id}/messages:send`,
      {
        method: "POST",
        headers: {
          authorization: `Bearer ${accessToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          message: {
            token,
            notification: { title, body },
            android: { notification: { sound: "default", channel_id: "default" } },
          },
        }),
      },
    );
  } catch (error) {
    console.error(`[PUSH] Could not reach Google (${errorName(error)})`);
    return "Could not reach Google";
  }
  const text = await response.text();
  if (response.ok) return null;
  return parseFcmReason(response.status, text);
}

// ---------- Handler ----------

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") {
    return new Response("ok", { headers: corsHeaders });
  }

  try {
    const supabase = createClient(
      Deno.env.get("SUPABASE_URL") ?? "",
      Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "",
    );

    // 1. Only admins can send. This runs before any phone token is read.
    const authHeader = req.headers.get("Authorization");
    if (!authHeader || !/^Bearer\s+\S/i.test(authHeader)) {
      return json({ error: "Unauthorized" }, 401);
    }
    const bearer = authHeader.replace(/^Bearer\s+/i, "").trim();
    const { data: userData, error: userError } = await supabase.auth.getUser(bearer);
    if (userError || !userData?.user) {
      return json({ error: "Unauthorized" }, 401);
    }
    const { data: isAdmin, error: roleError } = await supabase.rpc("has_role", {
      _user_id: userData.user.id,
      _role: "admin",
    });
    if (roleError) {
      console.error("[PUSH] Role check failed:", roleError.message);
      return json({ error: "Could not check permissions" }, 500);
    }
    if (!isAdmin) {
      return json({ error: "Forbidden" }, 403);
    }

    // 2. Validate the request.
    let input: Record<string, unknown>;
    try {
      const parsed = await req.json();
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("not an object");
      input = parsed;
    } catch {
      return json({ error: "Request body must be JSON" }, 400);
    }

    const title = typeof input.title === "string" ? input.title.trim() : "";
    const body = typeof input.body === "string" ? input.body.trim() : "";
    if (!title || !body) {
      return json({ error: "Title and body are required" }, 400);
    }

    const audience = resolveAudience(input);
    if (!audience.ok) {
      return json({ error: audience.error }, 400);
    }

    // 3. Read the saved phones in stable pages of 1,000.
    const phones = new Map<string, string>(); // token -> platform (one alert per phone)
    const idGroups: (string[] | null)[] = [];
    if (audience.everyone) {
      idGroups.push(null);
    } else {
      for (let i = 0; i < audience.userIds.length; i += ID_CHUNK) {
        idGroups.push(audience.userIds.slice(i, i + ID_CHUNK));
      }
    }

    for (const ids of idGroups) {
      let from = 0;
      while (true) {
        let query = supabase.from("push_tokens").select("token, platform");
        if (ids) query = query.in("user_id", ids);
        const { data: page, error: pageError } = await query
          .order("id", { ascending: true })
          .range(from, from + PAGE_SIZE - 1);
        if (pageError) {
          console.error("[PUSH] Could not read saved phones:", pageError.message);
          return json({ error: "Could not read the saved phones" }, 500);
        }
        if (!page || page.length === 0) break;
        for (const row of page) {
          if (row.token && !phones.has(row.token)) phones.set(row.token, row.platform ?? "ios");
        }
        from += page.length;
      }
    }

    console.log(
      `[PUSH] "${title}" to ${audience.everyone ? "everyone" : `${audience.userIds.length} user(s)`}: ${phones.size} phone(s)`,
    );

    if (phones.size === 0) {
      return json(summarise([], 0));
    }

    // 4. Prepare each provider once. A problem with one never stops the other.
    const list = [...phones.entries()].map(([token, platform]) => ({ token, platform }));
    const hasAndroid = list.some((p) => p.platform === "android");
    const hasApple = list.some((p) => p.platform !== "android");

    const apns = hasApple ? await prepareApns() : null;
    const fcm = hasAndroid ? prepareFcm() : null;
    let fcmAccessToken: Promise<string> | null = null;

    const sendOne = async (phone: { token: string; platform: string }): Promise<SendResult> => {
      if (phone.platform === "android") {
        if (!fcm || "reason" in fcm) {
          return { sent: false, remove: false, reason: fcm?.reason ?? "Android alerts are not set up" };
        }
        let accessToken: string;
        try {
          // One sign-in per run, shared by every Android phone.
          fcmAccessToken ??= getFCMAccessToken(fcm.account);
          accessToken = await fcmAccessToken;
        } catch (error) {
          return {
            sent: false,
            remove: false,
            reason: error instanceof Error ? error.message : "Could not sign in to Google",
          };
        }
        const outcome = fcmOutcome(await sendFcm(phone.token, title, body, fcm.account, accessToken));
        return outcome.reason ? { ...outcome, reason: describeFcmReason(outcome.reason) } : outcome;
      }

      if (!apns || "reason" in apns) {
        return { sent: false, remove: false, reason: apns?.reason ?? "iPhone alerts are not set up" };
      }
      // Production first; a development build's token answers BadDeviceToken there, so try sandbox.
      const production = await sendApns(phone.token, title, body, apns.setup, false);
      const outcome = production === "BadDeviceToken"
        ? apnsOutcome(production, await sendApns(phone.token, title, body, apns.setup, true))
        : apnsOutcome(production);
      return outcome.reason ? { ...outcome, reason: describeApnsReason(outcome.reason) } : outcome;
    };

    // 5. Send in small parallel batches; each phone has its own try/catch.
    const results: { platform: string; sent: boolean; reason?: string }[] = [];
    const deadTokens: string[] = [];

    for (let i = 0; i < list.length; i += SEND_BATCH) {
      const batch = list.slice(i, i + SEND_BATCH);
      const outcomes = await Promise.all(
        batch.map(async (phone): Promise<SendResult> => {
          try {
            return await sendOne(phone);
          } catch (error) {
            console.error(`[PUSH] Unexpected ${phone.platform} send error (${errorName(error)})`);
            return { sent: false, remove: false, reason: "Unexpected error while sending" };
          }
        }),
      );
      outcomes.forEach((outcome, index) => {
        const phone = batch[index];
        results.push({
          platform: phone.platform === "android" ? "android" : "ios",
          sent: outcome.sent,
          reason: outcome.reason,
        });
        if (outcome.remove) deadTokens.push(phone.token);
      });
    }

    // 6. Remove only phones Apple or Google say are gone.
    let cleaned = 0;
    for (let i = 0; i < deadTokens.length; i += DELETE_CHUNK) {
      const chunk = deadTokens.slice(i, i + DELETE_CHUNK);
      const { error: deleteError } = await supabase.from("push_tokens").delete().in("token", chunk);
      if (deleteError) {
        console.error("[PUSH] Could not remove dead phones:", deleteError.message);
      } else {
        cleaned += chunk.length;
      }
    }

    const summary = summarise(results, cleaned);
    console.log(
      `[PUSH] total ${summary.total}, sent ${summary.sent}, failed ${summary.failed}, cleaned ${summary.cleaned}`,
      JSON.stringify(summary.failures),
    );
    return json(summary);
  } catch (error) {
    console.error(`[PUSH] Unexpected error (${errorName(error)})`);
    return json({ error: "Unexpected error while sending alerts" }, 500);
  }
});
