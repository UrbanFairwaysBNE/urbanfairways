// Club COMBO is distinct from tour HCP and SGT-wide COMBO. Missing is not zero.
export function comboStartingHandicap(value: unknown): number | null {
  if (value === null || value === undefined || (typeof value === "string" && value.trim() === "")) return null;
  if (typeof value !== "string" && typeof value !== "number") return null;
  const handicap = Number(value);
  return Number.isFinite(handicap) && handicap >= -36 && handicap <= 36 ? handicap : null;
}

export function startingHandicapFields(value: unknown, globalCombo?: unknown) {
  const handicap = comboStartingHandicap(value) ?? comboStartingHandicap(globalCombo);
  return handicap === null ? null : { custom_hcp: handicap, onboarding_hcp: handicap };
}