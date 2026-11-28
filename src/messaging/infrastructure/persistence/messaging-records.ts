import {
  instantFromDatabase, operationalCounter, safeCounter,
} from "../../../shared/infrastructure/persistence/postgres-values";

export type InboxIdentity = Readonly<{ consumerName: string; messageId: string }>;
export type InboxOutcome = Readonly<{
  disposition: "ACK";
  outcomeCode: "PROCESSED" | "PENDING_REFERENCE" | "REJECTED" | "IDEMPOTENCY_CONFLICT" | "EXTERNAL_TRANSACTION_CONFLICT";
}> | Readonly<{ disposition: "DLQ"; outcomeCode: "PERMANENT_PROCESSING_FAILURE" }>;

export interface InboxRecord {
  consumer_name: string;
  message_id: string;
  payload_hash: string;
  hash_version: number;
  received_at: Date | string;
  disposition: InboxOutcome["disposition"] | null;
  processed_at: Date | string | null;
  outcome_code: InboxOutcome["outcomeCode"] | null;
  transaction_id: string | null;
}

export function inboxFromRecord(row: InboxRecord) {
  if (row.hash_version !== 1 || !/^[a-f0-9]{64}(?![\s\S])/.test(row.payload_hash)) {
    throw new RangeError("Invalid persisted inbox hash/version");
  }
  return Object.freeze({
    consumerName: row.consumer_name, messageId: row.message_id, payloadHash: row.payload_hash, hashVersion: 1 as const,
    receivedAt: instantFromDatabase(row.received_at), disposition: row.disposition, outcomeCode: row.outcome_code,
    transactionId: row.transaction_id, processedAt: nullableInstant(row.processed_at),
  });
}

export interface OutboxRecord {
  id: string;
  aggregate_id: string;
  event_type: string;
  payload: unknown;
  occurred_at: Date | string;
  destination: string;
  message_group_id: string;
  dedup_id: string;
  enqueued_at: Date | string;
  attempts: string;
  retry_generation: string;
  total_claims: string;
  next_attempt_at: Date | string;
  lease_token: string | null;
  lease_until: Date | string | null;
  published_at: Date | string | null;
  exhausted_at: Date | string | null;
  last_error_code: string | null;
}

export interface PendingReferenceRecord {
  transaction_id: string;
  pending_since: Date | string;
  expires_at: Date | string;
  created_at: Date | string;
  attempts: string;
  next_attempt_at: Date | string;
  lease_token: string | null;
  lease_until: Date | string | null;
  completed_at: Date | string | null;
  blocked_at: Date | string | null;
  last_error_code: string | null;
}

function nullableInstant(value: Date | string | null): number | null {
  return value === null ? null : instantFromDatabase(value);
}

export function outboxFromRecord(row: OutboxRecord) {
  const attempts = safeCounter(row.attempts);
  const totalClaims = operationalCounter(row.total_claims);
  if (attempts > 8 || totalClaims < BigInt(attempts)) throw new RangeError("Invalid outbox counters");
  return Object.freeze({
    id: row.id, aggregateId: row.aggregate_id, eventType: row.event_type, payload: row.payload,
    occurredAt: instantFromDatabase(row.occurred_at), destination: row.destination,
    messageGroupId: row.message_group_id, dedupId: row.dedup_id, enqueuedAt: instantFromDatabase(row.enqueued_at),
    attempts, retryGeneration: operationalCounter(row.retry_generation), totalClaims,
    nextAttemptAt: instantFromDatabase(row.next_attempt_at), leaseToken: row.lease_token,
    leaseUntil: nullableInstant(row.lease_until), publishedAt: nullableInstant(row.published_at),
    exhaustedAt: nullableInstant(row.exhausted_at), lastErrorCode: row.last_error_code,
  });
}

export function pendingReferenceFromRecord(row: PendingReferenceRecord) {
  return Object.freeze({
    transactionId: row.transaction_id, pendingSince: instantFromDatabase(row.pending_since),
    expiresAt: instantFromDatabase(row.expires_at), createdAt: instantFromDatabase(row.created_at),
    attempts: operationalCounter(row.attempts), nextAttemptAt: instantFromDatabase(row.next_attempt_at),
    leaseToken: row.lease_token, leaseUntil: nullableInstant(row.lease_until),
    completedAt: nullableInstant(row.completed_at), blockedAt: nullableInstant(row.blocked_at),
    lastErrorCode: row.last_error_code,
  });
}
