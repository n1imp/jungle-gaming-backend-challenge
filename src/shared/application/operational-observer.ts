export type RuntimeRole = "api" | "sqs-consumer" | "reference-worker" | "outbox-publisher";
export type TraceIds = Readonly<Partial<Record<
  "correlationId" | "messageId" | "transactionId" | "walletId" | "providerId" | "eventId", string
>>>;
export type SqlState = "40P01" | "40001" | "55P03";
export type Component = "sql" | "delivery" | "outbox" | "reference";
export type ProcessingOutcome = "confirmed" | "rollback" | "unknown" | "retryable" | "permanent";
export type RetryReason = SqlState | "commit_unknown" | "reservation_unresolved" | "diagnosed_permanent" |
  "incomplete_inbox" | "redelivery" | "send_unconfirmed" | "lease_expired" | "reference_recheck" |
  "reference_infrastructure";
export type IdentityConflictClass = "key_hash_mismatch" | "external_identity_occupied" | "crossed_key_identity";
type LeaseComponent = "outbox" | "reference";
type Transport = "HTTP" | "SQS";

export type OperationalEvent = TraceIds & (
  | { event: "wager_transition"; status: "PENDING_REFERENCE" | "PROCESSED" | "REJECTED" | "FAILED";
      origin: "EXTERNAL" | "INTERNAL_OPENING" }
  | { event: "duplicate"; classification: "duplicate" }
  | { event: "replay"; transport: Transport }
  | { event: "identity_conflict"; transport: Transport; conflict: IdentityConflictClass }
  | { event: "retry"; component: Component; reason: RetryReason; attempt?: number | string }
  | { event: "lock_conflict"; sqlstate_class: SqlState }
  | { event: "duration"; component: Component; outcome: ProcessingOutcome; seconds: number }
  | { event: "reconciliation"; outcome: "consistent" | "mismatch" }
  | { event: "lease_rejected"; component: LeaseComponent }
  | { event: "commit_unknown"; component: "sql" | LeaseComponent }
  | { event: "poison"; classification: "invalid_envelope" | "inbox_hash_mismatch" }
);

export type OperationalObserver = (event: OperationalEvent) => void;

export function observe(observer: OperationalObserver | undefined, event: OperationalEvent): void {
  try { observer?.(event); } catch { /* Observation cannot change business or disposition. */ }
}

export function lockConflict(cause: unknown): SqlState | undefined {
  const code = typeof cause === "object" && cause !== null && "code" in cause ? cause.code : undefined;
  if (code === "40P01" || code === "40001" || code === "55P03") return code;
}
