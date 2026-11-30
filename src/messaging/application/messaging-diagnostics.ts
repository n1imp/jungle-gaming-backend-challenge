import type { TraceIds } from "../../shared/application/operational-observer";

export type MessagingDiagnostic = (TraceIds & { attempt?: number }) & (
  | { role: "consumer"; outcome: "ack" | "ack-unknown" | "retry" | "dlq-eligible" | "invalid" |
      "duplicate" | "transport-conflict" | "inbox-anomaly" | "group-mismatch" |
      "receive-failed" | "visibility-failed" | "transaction-unknown" }
  | { role: "publisher"; outcome: "claimed" | "published" | "retry" | "stale" | "exhausted" |
      "claim-unknown" | "send-unknown" | "mark-unknown" | "poll-failed" }
  | { role: "publisher"; outcome: "backlog"; value: OutboxBacklog | null }
  | { role: "consumer"; outcome: "dlq-depth"; value: number | null });

export type OutboxBacklog = Readonly<{ due: string; exhausted: string; oldestUnpublishedAgeMs: number }>;
export type MessagingDiagnostics = (event: MessagingDiagnostic) => void;

export function emitDiagnostic(diagnostics: MessagingDiagnostics | undefined, event: MessagingDiagnostic): void {
  try { diagnostics?.(event); } catch { /* An observer cannot change delivery. */ }
}
