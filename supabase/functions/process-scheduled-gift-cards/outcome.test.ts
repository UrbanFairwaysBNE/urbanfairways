import { describe, expect, test } from "bun:test";
import { scheduledOutcome } from "./outcome";

describe("scheduled gift card outcome", () => {
  test("both emails accepted counts as sent", () => {
    expect(scheduledOutcome({ autoApplied: false, results: [
      { to: "recipient", email_id: "a" }, { to: "sender_printable", email_id: "b" },
    ] })).toEqual({ kind: "sent" });
  });
  test("every email failing with no credit applied is retried", () => {
    expect(scheduledOutcome({ autoApplied: false, results: [
      { to: "recipient", error: "boom" }, { to: "sender_printable", error: "boom" },
    ] }).kind).toBe("retry");
  });
  test("one email already delivered is never retried", () => {
    expect(scheduledOutcome({ autoApplied: false, results: [
      { to: "recipient", email_id: "a" }, { to: "sender_printable", error: "boom" },
    ] }).kind).toBe("partial");
  });
  test("applied credit is never retried even when the email failed", () => {
    expect(scheduledOutcome({ autoApplied: true, results: [
      { to: "recipient", error: "boom" },
    ] }).kind).toBe("partial");
  });
});
