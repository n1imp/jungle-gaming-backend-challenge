import type { OperationBudget } from "../../financial/application/operation-recovery";
import type { OutboxBacklog } from "./messaging-diagnostics";
import type { OutboundMessage } from "./sqs-transport";

export type OutboxClaim = Readonly<{ id: string; token: string; generation: bigint; attempts: number;
  retryReason?: "send_unconfirmed" | "lease_expired" }>;

export interface OutboxDeliveryRepository {
  claim(limit: number): Promise<readonly OutboxClaim[]>;
  verify(claim: OutboxClaim): Promise<OutboundMessage | undefined>;
  publicationStatus(claim: OutboxClaim): Promise<"published" | "owned" | "stale">;
  markPublished(claim: OutboxClaim): Promise<boolean>;
  reschedule(claim: OutboxClaim, seconds: number, stopping?: AbortSignal): Promise<boolean | undefined>;
  sweepExhausted(limit: number): Promise<number>;
  backlog(): Promise<OutboxBacklog>;
  rearm(id: string, actor: string, reason: string): Promise<boolean>;
}

export interface OutboxUnitOfWork {
  run<T>(work: (repositories: { deliveries: OutboxDeliveryRepository }) => Promise<T>, budget: OperationBudget): Promise<T>;
}
