import { setTimeout as sleep } from "node:timers/promises";
import { observeWagerClassification, type FinancialEngine } from "../../financial/application/financial-engine";
import { lockConflict, observe, type OperationalObserver, type RetryReason } from "../../shared/application/operational-observer";
import {
  DiagnosedPermanentFailure, FinancialTransactionError, UnresolvedWagerReservation, type OperationBudget,
} from "../../financial/application/operation-recovery";
import { IncompleteInbox, type InboxEntry, type InboxOutcome, type InboxUnitOfWork } from "./inbox-persistence";
import { emitDiagnostic, type MessagingDiagnostic, type MessagingDiagnostics } from "./messaging-diagnostics";
import { wagerConsumerName, type WagerDelivery } from "./wager-delivery";

type Disposition = "ACK" | "DLQ" | "RETRY" | "CONFLICT";

class ExistingInbox extends Error {
  constructor(readonly entry: InboxEntry) { super("Inbox reservation already exists"); }
}

export class InboxConsumer {
  constructor(
    private readonly unitOfWork: InboxUnitOfWork,
    private readonly financialEngine: Pick<FinancialEngine, "runInUnitOfWork">,
    private readonly diagnostics?: MessagingDiagnostics,
    private readonly observer?: OperationalObserver,
  ) {}

  async consume(delivery: WagerDelivery, deadline: number, stopStarting: AbortSignal): Promise<Disposition> {
    const identity = { consumerName: wagerConsumerName, messageId: delivery.messageId };
    const end = Math.min(deadline, performance.now() + 10_000);
    const budget: OperationBudget = { remaining: () => end - performance.now() };
    let recover = false;
    let unresolved = false;
    let recordFailure = false;
    let retry: RetryReason | undefined;

    for (let attempt = 1; attempt <= 3 && budget.remaining() > 0; attempt++) {
      if (stopStarting.aborted && !recover) break;
      try {
        if (recover) {
          const entry = await this.unitOfWork.run(({ inbox }) => inbox.find(identity), budget);
          recover = false;
          if (entry) return this.inspect(entry, delivery);
          // Absence is inconclusive. The next attempt must arbitrate both identities.
          continue;
        }

        if (retry) observe(this.observer, { event: "retry", component: "sql", reason: retry, attempt, ...trace(delivery) });
        const { disposition, result } = await this.unitOfWork.run(async repositories => {
          const reservation = await repositories.inbox.reserve(identity, delivery.transportHash);
          if (!reservation.inserted) throw new ExistingInbox(reservation.existing);
          const result = await this.financialEngine.runInUnitOfWork(delivery.command, repositories,
            recordFailure ? "record-failure" : undefined);
          const outcome: InboxOutcome = result.outcome === "conflict"
            ? { disposition: "ACK", outcomeCode: result.code }
            : result.snapshot.status === "FAILED" ? { disposition: "DLQ", outcomeCode: result.snapshot.failureCode }
            : { disposition: "ACK", outcomeCode: result.snapshot.status };
          await repositories.inbox.complete(identity, outcome,
            result.outcome === "conflict" ? null : result.snapshot.transactionId);
          return { disposition: outcome.disposition, result };
        }, budget);
        observeWagerClassification(this.observer, result, "SQS", trace(delivery));
        return disposition;
      } catch (error) {
        if (recover) {
          // Failed lookup cannot authorize a new reservation.
          break;
        }
        if (!(error instanceof FinancialTransactionError) ||
            error.kind === "commit-unknown" || error.kind === "rollback-unknown") {
          this.report("transaction-unknown");
          unresolved = recover = true;
          retry = "commit_unknown";
          recordFailure = false;
          continue;
        }
        if (error.kind === "deadline") break;
        if (error.cause instanceof ExistingInbox) return this.inspect(error.cause.entry, delivery);
        if (error.cause instanceof IncompleteInbox) this.report("inbox-anomaly");
        if (error.cause instanceof DiagnosedPermanentFailure && !unresolved && !recordFailure) {
          recordFailure = true;
          retry = "diagnosed_permanent";
        } else {
          const cause = error.cause;
          retry = cause instanceof IncompleteInbox ? "incomplete_inbox" :
            cause instanceof UnresolvedWagerReservation ? "reservation_unresolved" : lockConflict(cause);
          if (!retry) {
            this.report("transaction-unknown");
            break;
          }
        }
        if (attempt < 3 && budget.remaining() > 100 && !stopStarting.aborted) {
          await sleep(Math.floor(Math.random() * (attempt === 1 ? 50 : 100)));
        }
      }
    }
    return "RETRY";
  }

  private inspect(entry: InboxEntry, delivery: WagerDelivery): Disposition {
    if (entry.messageId !== delivery.messageId || entry.consumerName !== wagerConsumerName ||
        entry.processedAt === null || entry.outcomeCode === null ||
        (entry.disposition !== "ACK" && entry.disposition !== "DLQ")) {
      this.report("inbox-anomaly");
      return "RETRY";
    }
    if (entry.payloadHash !== delivery.transportHash || entry.hashVersion !== delivery.hashVersion) {
      this.report("transport-conflict", delivery);
      observe(this.observer, { event: "poison", classification: "inbox_hash_mismatch", ...trace(delivery) });
      return "CONFLICT";
    }
    this.report("duplicate", delivery);
    observe(this.observer, { event: "duplicate", classification: "duplicate", ...trace(delivery) });
    return entry.disposition;
  }

  private report(outcome: Exclude<Extract<MessagingDiagnostic, { role: "consumer" }>["outcome"], "dlq-depth">,
    delivery?: WagerDelivery): void {
    emitDiagnostic(this.diagnostics, { ...(this.observer && delivery && trace(delivery)), role: "consumer", outcome });
  }
}

export function trace({ messageId, command }: WagerDelivery) {
  return { messageId, correlationId: command.correlationId, walletId: command.walletId, providerId: command.providerId };
}
