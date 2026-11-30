import { setTimeout as sleep } from "node:timers/promises";
import { trace, type InboxConsumer } from "./inbox-consumer";
import { observe, type OperationalObserver, type ProcessingOutcome, type TraceIds } from "../../shared/application/operational-observer";
import { emitDiagnostic, type MessagingDiagnostic, type MessagingDiagnostics } from "./messaging-diagnostics";
import { drainWithin, retryDelay, workerGrace, workerSlots } from "./messaging-runtime";
import type { QueueDelivery, WagerQueue } from "./sqs-transport";
import { decodeWagerDelivery, walletMessageGroup } from "./wager-delivery";

export type WagerConsumerOptions = Readonly<{
  slots?: number; graceMs?: number; diagnostics?: MessagingDiagnostics; observer?: OperationalObserver;
}>;

export class WagerConsumer {
  private readonly stopping = new AbortController();
  private readonly receiveCancellation = new AbortController();
  private readonly slots: number;
  private readonly grace: number;
  private workers?: Promise<void>;

  constructor(
    private readonly queue: WagerQueue,
    private readonly inbox: Pick<InboxConsumer, "consume">,
    private readonly options: WagerConsumerOptions = {},
  ) {
    this.slots = workerSlots(options.slots);
    this.grace = workerGrace(options.graceMs);
  }

  start(): void {
    if (this.stopping.signal.aborted) throw new Error("Messaging consumer is stopped");
    this.workers ??= Promise.all(Array.from({ length: this.slots }, () => this.runSlot())).then(() => {});
  }

  async stop(): Promise<boolean> {
    this.stopping.abort();
    // Leave an already-issued poll time to deliver its receipt. If a response
    // arrives during drain, the slot can safely release unstarted work.
    const drained = await drainWithin(this.waitForIdle(), this.grace);
    if (!drained) this.receiveCancellation.abort();
    return drained;
  }

  waitForIdle(): Promise<void> {
    return this.workers ?? Promise.resolve();
  }

  private async runSlot(): Promise<void> {
    const signal = this.stopping.signal;
    while (!signal.aborted) {
      let delivery: QueueDelivery | undefined;
      try {
        delivery = await this.queue.receive(this.receiveCancellation.signal);
      } catch {
        if (signal.aborted) return;
        this.report("receive-failed");
        await sleep(1_000, undefined, { signal }).catch(() => {});
        continue;
      }
      if (delivery) {
        if (signal.aborted) {
          await this.change(delivery, 0, AbortSignal.timeout(5_000));
          return;
        }
        const started = performance.now();
        const outcome = await this.handle(delivery);
        observe(this.options.observer, { event: "duration", component: "delivery", outcome,
          seconds: (performance.now() - started) / 1000 });
      } else if (!signal.aborted) {
        // Some brokers complete a long poll early.
        await sleep(250, undefined, { signal }).catch(() => {});
      }
    }
  }

  private async handle(delivery: QueueDelivery): Promise<ProcessingOutcome> {
    const deadline = performance.now() + 30_000;
    const operation = AbortSignal.timeout(30_000);
    let decoded;
    try {
      decoded = decodeWagerDelivery(delivery.body);
    } catch {
      this.report("invalid", undefined, delivery.receiveCount);
      observe(this.options.observer, { event: "poison", classification: "invalid_envelope" });
      this.observeRedelivery(delivery.receiveCount);
      await this.change(delivery, 1, operation);
      return "permanent";
    }

    const ids = trace(decoded);
    this.observeRedelivery(delivery.receiveCount, ids);
    const report = (outcome: Parameters<WagerConsumer["report"]>[0]) => this.report(outcome, ids, delivery.receiveCount);
    if (delivery.groupId !== walletMessageGroup(decoded.command.walletId)) report("group-mismatch");
    const leaseLost = new AbortController();
    let heartbeat: Promise<void> | undefined;
    const timer = setTimeout(() => {
      heartbeat = this.change(delivery, 60, AbortSignal.any([operation, AbortSignal.timeout(5_000)]))
        .then(ok => { if (!ok) leaseLost.abort(); });
    }, 20_000);
    let outcome: Awaited<ReturnType<InboxConsumer["consume"]>> = "RETRY";
    try {
      outcome = await this.inbox.consume(decoded, deadline, AbortSignal.any([leaseLost.signal, this.stopping.signal]));
    } catch {
      report("transaction-unknown");
    } finally {
      clearTimeout(timer);
      await heartbeat;
    }

    if (leaseLost.signal.aborted || operation.aborted) return "unknown";
    if (outcome === "ACK") {
      try {
        await this.queue.acknowledge(delivery.receipt, operation);
        report("ack");
        return "confirmed";
      } catch {
        report("ack-unknown");
        return "unknown";
      }
    }
    if (outcome === "DLQ" || outcome === "CONFLICT") {
      report("dlq-eligible");
      if (!this.stopping.signal.aborted) await this.change(delivery, 1, operation);
      return "permanent";
    }
    report("retry");
    if (!this.stopping.signal.aborted) await this.change(delivery, retryDelay(delivery.receiveCount, 120), operation);
    return "retryable";
  }

  private async change(delivery: QueueDelivery, seconds: number, signal: AbortSignal): Promise<boolean> {
    try {
      await this.queue.changeVisibility(delivery.receipt, seconds, signal);
      return true;
    } catch {
      this.report("visibility-failed");
      return false;
    }
  }

  private observeRedelivery(attempt: number, ids?: TraceIds): void {
    if (attempt > 1) observe(this.options.observer, {
      ...ids, event: "retry", component: "delivery", reason: "redelivery", attempt,
    });
  }

  private report(outcome: Exclude<Extract<MessagingDiagnostic, { role: "consumer" }>["outcome"], "dlq-depth">,
    ids?: TraceIds, attempt?: number): void {
    emitDiagnostic(this.options.diagnostics, { role: "consumer", outcome,
      ...(this.options.observer && { ...ids, attempt }) });
  }
}
