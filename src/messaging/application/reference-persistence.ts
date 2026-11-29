import type { OperationBudget } from "../../financial/application/operation-recovery";
import type { FinancialRepositories } from "../../financial/application/persistence";

export type ReferenceJob = Readonly<{
  transactionId: string;
  pendingSince: number;
  expiresAt: number;
  attempts: bigint;
  leaseToken: string | null;
  leaseUntil: number | null;
  completedAt: number | null;
  blockedAt: number | null;
  retryReason?: "reference_recheck" | "reference_infrastructure" | "lease_expired";
}>;

export type ReferenceClaim = Readonly<{ transactionId: string; token: string }>;
export type ReferenceIntegrityCode = "REFERENCE_STATE_MISMATCH" | "REFERENCE_EVENT_MISMATCH" | "REFERENCE_EFFECT_MISMATCH";
export type ReferenceUpdate =
  | Readonly<{ action: "complete" }>
  | Readonly<{ action: "block"; code: ReferenceIntegrityCode }>
  | Readonly<{ action: "reschedule"; dueAt: number; code: "REFERENCE_RECHECK" | "REFERENCE_INFRASTRUCTURE" }>
  | Readonly<{ action: "release" }>;

export type ReferenceBacklog = Readonly<{ overdue: bigint; due: bigint; blocked: bigint; oldestPendingAgeMs: number }>;
export type ReferenceEvent = Readonly<{
  id: string;
  type: string;
  aggregateId: string;
  payload: unknown;
  occurredAt: number;
}>;

export interface ReferenceJobs {
  claim(token: string): Promise<ReferenceJob | undefined>;
  confirmClaim(claim: ReferenceClaim): Promise<ReferenceJob | undefined>;
  lockAndRead(transactionId: string): Promise<ReferenceJob | undefined>;
  update(claim: ReferenceClaim, update: ReferenceUpdate): Promise<boolean>;
  backlog(): Promise<ReferenceBacklog>;
}

export interface ReferenceRepositories extends FinancialRepositories {
  readonly jobs: ReferenceJobs;
  readonly outbox: FinancialRepositories["outbox"] & {
    referenceEvents(transactionId: string): Promise<readonly ReferenceEvent[]>;
  };
  databaseNow(): Promise<number>;
}

export interface ReferenceUnitOfWork {
  run<T>(work: (repositories: ReferenceRepositories) => Promise<T>, budget: OperationBudget): Promise<T>;
}
