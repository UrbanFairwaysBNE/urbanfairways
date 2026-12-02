import { describe, expect, test } from "bun:test";
import { startingHandicapFields } from "./combo-handicap";

describe("imported SGT starting handicaps", () => {
  test("SGT-wide COMBO supplies the starting value when club COMBO is blank", () => {
    expect(startingHandicapFields("", "8")).toEqual({ custom_hcp: 8, onboarding_hcp: 8 });
    expect(startingHandicapFields("", "0")).toEqual({ custom_hcp: 0, onboarding_hcp: 0 });
  });
  test("COMBO becomes both Custom and the retained starting handicap", () => {
    expect(startingHandicapFields("8.4")).toEqual({ custom_hcp: 8.4, onboarding_hcp: 8.4 });
  });
  test("a genuine zero COMBO is retained", () => {
    expect(startingHandicapFields(0)).toEqual({ custom_hcp: 0, onboarding_hcp: 0 });
  });
  test("missing COMBO never fabricates a zero handicap", () => {
    for (const value of [null, undefined, "", "N/A"]) expect(startingHandicapFields(value)).toBeNull();
  });
});