import type { OperationBudget } from "../../financial/application/operation-recovery";
import type { WagerRepositories } from "../../financial/application/persistence";

export type InboxIdentity = Readonly<{ consumerName: string; messageId: string }>;
export type InboxOutcome = Readonly<{
  disposition: "ACK";
  outcomeCode: "PROCESSED" | "PENDING_REFERENCE" | "REJECTED" | "IDEMPOTENCY_CONFLICT" | "EXTERNAL_TRANSACTION_CONFLICT";
}> | Readonly<{ disposition: "DLQ"; outcomeCode: "PERMANENT_PROCESSING_FAILURE" }>;

export type InboxEntry = InboxIdentity & Readonly<{
  payloadHash: string;
  hashVersion: number;
  disposition: InboxOutcome["disposition"] | null;
  processedAt: number | null;
  outcomeCode: InboxOutcome["outcomeCode"] | null;
}>;

export class IncompleteInbox extends Error {}

export interface InboxRepository {
  reserve(identity: InboxIdentity, payloadHash: string): Promise<
    { inserted: true } | { inserted: false; existing: InboxEntry }>;
  complete(identity: InboxIdentity, outcome: InboxOutcome, transactionId: string | null): Promise<void>;
  find(identity: InboxIdentity): Promise<InboxEntry | undefined>;
}

export interface InboxUnitOfWork {
  run<T>(work: (repositories: WagerRepositories & { inbox: InboxRepository }) => Promise<T>, budget: OperationBudget): Promise<T>;
}
