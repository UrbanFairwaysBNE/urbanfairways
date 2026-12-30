// Pure rules for send-push-notification. No Deno or npm imports, so they can be unit tested.

export type Audience =
  | { ok: true; everyone: true }
  | { ok: true; everyone: false; userIds: string[] }
  | { ok: false; error: string };

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** An alert to everyone must be asked for explicitly; an empty user_ids never means everyone. */
export function resolveAudience(input: { audience?: unknown; user_ids?: unknown }): Audience {
  const hasAudience = input.audience !== undefined && input.audience !== null;
  const hasUserIds = input.user_ids !== undefined && input.user_ids !== null;

  if (hasAudience && hasUserIds) {
    return { ok: false, error: 'Give either audience: "everyone" or user_ids, not both' };
  }
  if (!hasAudience && !hasUserIds) {
    return { ok: false, error: 'Give either audience: "everyone" or a non-empty user_ids array' };
  }
  if (hasAudience) {
    if (input.audience !== "everyone") {
      return { ok: false, error: 'audience must be "everyone"' };
    }
    return { ok: true, everyone: true };
  }
  if (!Array.isArray(input.user_ids) || input.user_ids.length === 0) {
    return { ok: false, error: "user_ids must be a non-empty array of user ids" };
  }
  if (!input.user_ids.every((id) => typeof id === "string" && UUID_RE.test(id))) {
    return { ok: false, error: "user_ids must contain only valid user ids" };
  }
  return { ok: true, everyone: false, userIds: [...new Set(input.user_ids as string[])] };
}

/** Names of the settings that are missing or blank. */
export function missingSettings(values: Record<string, string | undefined | null>): string[] {
  return Object.entries(values)
    .filter(([, value]) => !value || value.trim().length === 0)
    .map(([name]) => name);
}

/** Strips surrounding quotes/spaces, literal \n sequences and the PEM header/footer, leaving base64 only. */
export function cleanPem(raw: string): string {
  return raw
    .trim()
    .replace(/^["']+|["']+$/g, "")
    .replace(/\\r/g, "")
    .replace(/\\n/g, "\n")
    .replace(/-----(BEGIN|END)[A-Z ]*-----/g, "")
    .replace(/["'\s]/g, "");
}

/** Apple's reason from its JSON answer, e.g. {"reason":"BadDeviceToken"}. */
export function parseApnsReason(status: number, text: string): string {
  try {
    const parsed = JSON.parse(text);
    if (parsed && typeof parsed.reason === "string" && parsed.reason) return parsed.reason;
  } catch {
    // not JSON
  }
  return `HTTP ${status}`;
}

/** Google's error code from its JSON answer, e.g. UNREGISTERED. */
export function parseFcmReason(status: number, text: string): string {
  try {
    const err = JSON.parse(text)?.error;
    const details = Array.isArray(err?.details) ? err.details : [];
    for (const detail of details) {
      if (typeof detail?.errorCode === "string" && detail.errorCode) return detail.errorCode;
    }
    if (typeof err?.status === "string" && err.status) return err.status;
  } catch {
    // not JSON
  }
  return `HTTP ${status}`;
}

export interface SendResult {
  sent: boolean;
  /** true only when the saved token is dead and should be deleted */
  remove: boolean;
  reason?: string;
}

/**
 * Result for one iPhone. `production` and `sandbox` are Apple's reasons, null when that
 * server accepted the alert. Sandbox is only tried after production says BadDeviceToken.
 */
export function apnsOutcome(production: string | null, sandbox?: string | null): SendResult {
  if (production === null) return { sent: true, remove: false };
  if (production !== "BadDeviceToken") {
    return { sent: false, remove: production === "Unregistered", reason: production };
  }
  if (sandbox === undefined) return { sent: false, remove: false, reason: production };
  if (sandbox === null) return { sent: true, remove: false };
  return {
    sent: false,
    remove: sandbox === "BadDeviceToken" || sandbox === "Unregistered",
    reason: sandbox,
  };
}

export function fcmOutcome(reason: string | null): SendResult {
  if (reason === null) return { sent: true, remove: false };
  return { sent: false, remove: reason === "UNREGISTERED", reason };
}

const APNS_BUNDLE_PROBLEMS = ["DeviceTokenNotForTopic", "BadTopic", "TopicDisallowed", "MissingTopic"];
const APNS_KEY_PROBLEMS = ["InvalidProviderToken", "ExpiredProviderToken", "MissingProviderToken"];

export function describeApnsReason(reason: string): string {
  if (reason === "Unregistered" || reason === "BadDeviceToken") {
    return `The phone no longer has the app or its notifications (Apple: ${reason})`;
  }
  if (APNS_BUNDLE_PROBLEMS.includes(reason)) {
    return `APNS_BUNDLE_ID does not match the iPhone app (Apple: ${reason})`;
  }
  if (APNS_KEY_PROBLEMS.includes(reason)) {
    return `Apple rejected the key: check APNS_KEY_ID, APNS_TEAM_ID and APNS_PRIVATE_KEY (Apple: ${reason})`;
  }
  return `Apple: ${reason}`;
}

export function describeFcmReason(reason: string): string {
  if (reason === "UNREGISTERED") {
    return "The phone no longer has the app or its notifications (Google: UNREGISTERED)";
  }
  return `Google: ${reason}`;
}

export interface Failure {
  platform: string;
  reason: string;
  count: number;
}

export function summarise(
  results: { platform: string; sent: boolean; reason?: string }[],
  cleaned: number,
) {
  const total = results.length;
  const sent = results.filter((r) => r.sent).length;
  const grouped = new Map<string, Failure>();
  for (const r of results) {
    if (r.sent) continue;
    const reason = r.reason || "Unknown error";
    const key = `${r.platform}|${reason}`;
    const existing = grouped.get(key);
    if (existing) existing.count++;
    else grouped.set(key, { platform: r.platform, reason, count: 1 });
  }
  return {
    success: !(total > 0 && sent === 0),
    total,
    sent,
    failed: total - sent,
    cleaned,
    failures: [...grouped.values()],
  };
}
