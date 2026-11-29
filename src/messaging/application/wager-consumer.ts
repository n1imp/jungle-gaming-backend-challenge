import { setTimeout as sleep } from "node:timers/promises";
import type { InboxConsumer } from "./inbox-consumer";
import { emitDiagnostic, type MessagingDiagnostic, type MessagingDiagnostics } from "./messaging-diagnostics";
import { drainWithin, retryDelay, workerGrace, workerSlots } from "./messaging-runtime";
import type { QueueDelivery, WagerQueue } from "./sqs-transport";
import { decodeWagerDelivery, walletMessageGroup } from "./wager-delivery";

export type WagerConsumerOptions = Readonly<{ slots?: number; graceMs?: number; diagnostics?: MessagingDiagnostics }>;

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
        await this.handle(delivery);
      } else if (!signal.aborted) {
        // Some brokers complete a long poll early.
        await sleep(250, undefined, { signal }).catch(() => {});
      }
    }
  }

  private async handle(delivery: QueueDelivery): Promise<void> {
    const deadline = performance.now() + 30_000;
    const operation = AbortSignal.timeout(30_000);
    let decoded;
    try {
      decoded = decodeWagerDelivery(delivery.body);
    } catch {
      this.report("invalid");
      await this.change(delivery, 1, operation);
      return;
    }

    if (delivery.groupId !== walletMessageGroup(decoded.command.walletId)) this.report("group-mismatch");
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
      this.report("transaction-unknown");
    } finally {
      clearTimeout(timer);
      await heartbeat;
    }

    if (leaseLost.signal.aborted || operation.aborted) return;
    if (outcome === "ACK") {
      try {
        await this.queue.acknowledge(delivery.receipt, operation);
        this.report("ack");
      } catch {
        this.report("ack-unknown");
      }
      return;
    }
    if (outcome === "DLQ" || outcome === "CONFLICT") {
      this.report("dlq-eligible");
      if (!this.stopping.signal.aborted) await this.change(delivery, 1, operation);
      return;
    }
    this.report("retry");
    if (!this.stopping.signal.aborted) await this.change(delivery, retryDelay(delivery.receiveCount, 120), operation);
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

  private report(outcome: Exclude<Extract<MessagingDiagnostic, { role: "consumer" }>["outcome"], "dlq-depth">): void {
    emitDiagnostic(this.options.diagnostics, { role: "consumer", outcome });
  }
}
