import { setTimeout as sleep } from "node:timers/promises";
import { FinancialTransactionError } from "../../financial/application/operation-recovery";
import { isBusinessId } from "../../financial/application/wager-command";
import { observe, type OperationalObserver, type ProcessingOutcome, type TraceIds } from "../../shared/application/operational-observer";
import { emitDiagnostic, type MessagingDiagnostic, type MessagingDiagnostics } from "./messaging-diagnostics";
import { drainWithin, retryDelay, workerGrace, workerSlots } from "./messaging-runtime";
import type { OutboxClaim, OutboxDeliveryRepository, OutboxUnitOfWork } from "./outbox-persistence";
import type { EventQueue } from "./sqs-transport";

export type PublisherOptions = Readonly<{
  slots?: number; graceMs?: number; diagnostics?: MessagingDiagnostics; observer?: OperationalObserver;
}>;

export class OutboxPublisher {
  private readonly stopping = new AbortController();
  private readonly tasks = new Set<Promise<void>>();
  private readonly slots: number;
  private readonly grace: number;
  private loop?: Promise<void>;

  constructor(
    private readonly storage: OutboxUnitOfWork,
    private readonly queue: EventQueue,
    private readonly options: PublisherOptions = {},
  ) {
    this.slots = workerSlots(options.slots);
    this.grace = workerGrace(options.graceMs);
  }

  start(): void {
    if (this.stopping.signal.aborted) throw new Error("Outbox publisher is stopped");
    this.loop ??= this.run();
  }

  stop(): Promise<boolean> {
    this.stopping.abort();
    return drainWithin(this.waitForIdle(), this.grace);
  }

  waitForIdle(): Promise<void> {
    return this.loop ?? Promise.resolve();
  }

  async sampleBacklog(): Promise<void> {
    const value = await this.transaction(repo => repo.backlog()).catch(() => null);
    emitDiagnostic(this.options.diagnostics, { role: "publisher", outcome: "backlog", value });
  }

  private async run(): Promise<void> {
    const signal = this.stopping.signal;
    while (!signal.aborted) {
      const free = this.slots - this.tasks.size;
      if (free > 0) {
        try {
          const exhausted = await this.transaction(repo => repo.sweepExhausted(free));
          for (let i = 0; i < exhausted; i++) this.report("exhausted");
          if (!signal.aborted) {
            const started = performance.now();
            const claims = await this.claim(free);
            for (const claim of claims) {
              if (signal.aborted) break;
              let unknownAt: number | undefined;
              const markUnknown = () => { unknownAt ??= performance.now(); };
              const task = this.publish(claim, markUnknown).catch(() => {
                markUnknown();
                this.report("poll-failed");
                return "unknown" as const;
              }).then(outcome => observe(this.options.observer, {
                event: "duration", component: "outbox", outcome, seconds: ((unknownAt ?? performance.now()) - started) / 1000,
              })).finally(() => this.tasks.delete(task));
              this.tasks.add(task);
            }
          }
        } catch {
          this.report("poll-failed");
        }
      }
      if (!signal.aborted) await sleep(1_000, undefined, { signal }).catch(() => {});
    }
    await Promise.all(this.tasks);
  }

  private async claim(limit: number): Promise<readonly OutboxClaim[]> {
    let candidates: readonly OutboxClaim[] = [];
    try {
      return await this.transaction(async repo => candidates = await repo.claim(limit));
    } catch (error) {
      if (error instanceof FinancialTransactionError && error.kind === "commit-unknown") {
        this.report("claim-unknown");
        // Every candidate is rechecked in a fresh UoW, including after an uncertain claim COMMIT.
        return candidates;
      }
      throw error;
    }
  }

  private async publish(claim: OutboxClaim, markUnknown: () => void): Promise<ProcessingOutcome> {
    const event = await this.transaction(repo => repo.verify(claim));
    const ids = { eventId: claim.id, correlationId: event?.correlationId };
    const report = (outcome: Parameters<OutboxPublisher["report"]>[0]) => this.report(outcome, ids, claim.attempts);
    if (!event) { report("stale"); return "permanent"; }
    report("claimed");
    if (this.stopping.signal.aborted) return "retryable";
    if (claim.attempts > 1) observe(this.options.observer, {
      ...ids, event: "retry", component: "outbox", reason: claim.retryReason ?? "lease_expired", attempt: claim.attempts,
    });

    try {
      await this.queue.send(event);
    } catch {
      markUnknown();
      report("send-unknown");
      if (!this.stopping.signal.aborted) await this.reschedule(claim, report);
      return "unknown";
    }

    try {
      const marked = await this.transaction(repo => repo.markPublished(claim));
      report(marked ? "published" : "stale");
      return marked ? "confirmed" : "permanent";
    } catch {
      markUnknown();
      report("mark-unknown");
      try {
        const status = await this.transaction(repo => repo.publicationStatus(claim));
        if (status === "published") report("published");
        else if (status === "stale") report("stale");
        else report(await this.transaction(repo => repo.markPublished(claim)) ? "published" : "stale");
      } catch {
        report("mark-unknown");
      }
      return "unknown";
    }
  }

  private async reschedule(claim: OutboxClaim, report: (outcome: "stale" | "exhausted" | "retry" | "send-unknown") => void): Promise<void> {
    try {
      if (await this.transaction(repo => repo.publicationStatus(claim)) !== "owned") { report("stale"); return; }
      const seconds = retryDelay(claim.attempts, 300);
      const changed = await this.transaction(repo => repo.reschedule(claim, seconds, this.stopping.signal));
      if (changed === undefined) return;
      report(changed ? (claim.attempts === 8 ? "exhausted" : "retry") : "stale");
    } catch {
      report("send-unknown");
    }
  }

  private transaction<T>(work: (repository: OutboxDeliveryRepository) => Promise<T>): Promise<T> {
    return this.storage.run(({ deliveries }) => work(deliveries), budget());
  }

  private report(outcome: Exclude<Extract<MessagingDiagnostic, { role: "publisher" }>["outcome"], "backlog">,
    ids?: TraceIds, attempt?: number): void {
    emitDiagnostic(this.options.diagnostics, { role: "publisher", outcome,
      ...(this.options.observer && { ...ids, attempt }) });
    if (outcome === "stale") observe(this.options.observer, { ...ids, event: "lease_rejected", component: "outbox" });
  }
}

function budget() {
  const deadline = performance.now() + 5_000;
  return { remaining: () => deadline - performance.now() };
}

// Called explicitly by an authorized internal caller. The publisher never rearms.
export function rearmOutbox(storage: OutboxUnitOfWork, id: string, actor: string, reason: string): Promise<boolean> {
  if (!isBusinessId(id) || !isBusinessId(actor) || !reason.trim() || /[\u0000\uD800-\uDFFF]/u.test(reason)) {
    throw new RangeError("Invalid outbox rearm request");
  }
  return storage.run(({ deliveries }) => deliveries.rearm(id, actor, reason), budget());
}
