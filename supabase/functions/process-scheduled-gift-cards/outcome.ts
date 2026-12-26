// Decides what to do with a claimed scheduled gift card from issue-gift-card's reply.
// issue-gift-card owns the final status ("redeemed" or "pending") and sent_at.

export interface IssueResult {
  to?: string;
  email_id?: string;
  skipped?: string;
  error?: string;
}

export interface IssueReply {
  autoApplied?: boolean;
  results?: IssueResult[];
}

export type ScheduledOutcome =
  | { kind: "sent" }
  // Nothing went out and no credit was applied: safe to hand back for the next run.
  | { kind: "retry"; errors: string[] }
  // Something already reached a person (an email or the credit): retrying would duplicate it.
  | { kind: "partial"; errors: string[] };

export function scheduledOutcome(reply: IssueReply | null | undefined): ScheduledOutcome {
  const results = reply?.results ?? [];
  const errors = results
    .filter((r) => r.error)
    .map((r) => `${r.to ?? "email"}: ${r.error}`);
  if (errors.length === 0) return { kind: "sent" };
  const delivered = results.some((r) => !r.error && r.email_id);
  if (!delivered && !reply?.autoApplied) return { kind: "retry", errors };
  return { kind: "partial", errors };
}
