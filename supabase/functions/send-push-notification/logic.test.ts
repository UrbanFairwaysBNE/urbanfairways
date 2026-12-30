import { describe, expect, test } from "bun:test";
import { apnsOutcome, cleanPem, fcmOutcome, missingSettings, parseApnsReason, parseFcmReason, resolveAudience, summarise } from "./logic";

const ID = "3f0c1e9a-1b2c-4d5e-8f90-123456789abc";

describe("who an alert goes to", () => {
  test("everyone must be asked for explicitly", () => {
    expect(resolveAudience({ audience: "everyone" })).toEqual({ ok: true, everyone: true });
  });
  test("neither audience nor user_ids is refused", () => {
    expect(resolveAudience({}).ok).toBe(false);
  });
  test("both audience and user_ids is refused", () => {
    expect(resolveAudience({ audience: "everyone", user_ids: [ID] }).ok).toBe(false);
  });
  test("an empty user_ids never means everyone", () => {
    expect(resolveAudience({ user_ids: [] }).ok).toBe(false);
  });
  test("a list of ids targets only those ids", () => {
    expect(resolveAudience({ user_ids: [ID, ID] })).toEqual({ ok: true, everyone: false, userIds: [ID] });
  });
  test("other audiences and non-id values are refused", () => {
    expect(resolveAudience({ audience: "all" }).ok).toBe(false);
    expect(resolveAudience({ user_ids: ["not-an-id"] }).ok).toBe(false);
    expect(resolveAudience({ user_ids: ID }).ok).toBe(false);
  });
});

describe("when a saved phone is deleted", () => {
  test("Apple Unregistered deletes", () => {
    expect(apnsOutcome("Unregistered")).toEqual({ sent: false, remove: true, reason: "Unregistered" });
  });
  test("BadDeviceToken from both servers deletes", () => {
    expect(apnsOutcome("BadDeviceToken", "BadDeviceToken").remove).toBe(true);
  });
  test("BadDeviceToken on production but accepted by sandbox is sent and kept", () => {
    expect(apnsOutcome("BadDeviceToken", null)).toEqual({ sent: true, remove: false });
  });
  test("setup problems never delete", () => {
    for (const reason of ["DeviceTokenNotForTopic", "InvalidProviderToken", "BadTopic", "TopicDisallowed"]) {
      expect(apnsOutcome(reason).remove).toBe(false);
      expect(apnsOutcome("BadDeviceToken", reason).remove).toBe(false);
    }
  });
  test("Google UNREGISTERED deletes, other Google errors do not", () => {
    expect(fcmOutcome("UNREGISTERED").remove).toBe(true);
    expect(fcmOutcome("INVALID_ARGUMENT").remove).toBe(false);
    expect(fcmOutcome("SENDER_ID_MISMATCH").remove).toBe(false);
  });
});

describe("reading answers and settings", () => {
  test("Apple's reason comes from its JSON", () => {
    expect(parseApnsReason(400, '{"reason":"BadDeviceToken"}')).toBe("BadDeviceToken");
    expect(parseApnsReason(500, "oops")).toBe("HTTP 500");
  });
  test("Google's error code comes from its JSON", () => {
    expect(parseFcmReason(404, JSON.stringify({ error: { status: "NOT_FOUND", details: [{ errorCode: "UNREGISTERED" }] } }))).toBe("UNREGISTERED");
    expect(parseFcmReason(400, JSON.stringify({ error: { status: "INVALID_ARGUMENT" } }))).toBe("INVALID_ARGUMENT");
  });
  test("blank settings are named", () => {
    expect(missingSettings({ APNS_KEY_ID: "abc", APNS_TEAM_ID: "  ", APNS_BUNDLE_ID: undefined })).toEqual(["APNS_TEAM_ID", "APNS_BUNDLE_ID"]);
  });
  test("key text with literal \\n, quotes and spaces is cleaned", () => {
    const b = "-----BEGIN PRIVATE" + " KEY-----";
    const e = "-----END PRIVATE" + " KEY-----";
    expect(cleanPem(`  "${b}\\nQUJD\\nREVG\\n${e}\\n"  `)).toBe("QUJDREVG");
    expect(cleanPem(`${b}\nQUJD\nREVG\n${e}\n`)).toBe("QUJDREVG");
  });
});

describe("the answer", () => {
  test("no phones is a success with total 0", () => {
    expect(summarise([], 0)).toEqual({ success: true, total: 0, sent: 0, failed: 0, cleaned: 0, failures: [] });
  });
  test("success is false only when nothing was sent", () => {
    expect(summarise([{ platform: "ios", sent: false, reason: "x" }], 0).success).toBe(false);
    const mixed = summarise(
      [
        { platform: "ios", sent: false, reason: "x" },
        { platform: "ios", sent: false, reason: "x" },
        { platform: "android", sent: true },
      ],
      1,
    );
    expect(mixed).toEqual({ success: true, total: 3, sent: 1, failed: 2, cleaned: 1, failures: [{ platform: "ios", reason: "x", count: 2 }] });
  });
});
