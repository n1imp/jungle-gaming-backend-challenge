import { startMessagingRole, stopOnSigterm } from "../../../src/bootstrap/messaging";
import { createPostgresPersistence } from "../../../src/bootstrap/postgres";
import { InboxConsumer } from "../../../src/messaging/application/inbox-consumer";
import type { MessagingDiagnostic } from "../../../src/messaging/application/messaging-diagnostics";
import { OutboxPublisher } from "../../../src/messaging/application/outbox-publisher";
import { WagerConsumer } from "../../../src/messaging/application/wager-consumer";
import { connectLocalSqs } from "../../../src/messaging/infrastructure/sqs/local-sqs";
import type { TransactionBoundary } from "../../../src/shared/infrastructure/persistence/postgres-database";
import { disposableEnvironment } from "./broker";

const mode = process.argv[2];
const { endpoint, runtimeUrl } = disposableEnvironment();
const report = (event: string) => process.send?.(event);
const diagnostics = ({ outcome }: MessagingDiagnostic) => report(outcome);
const options = { runtimeUrl, sqsEndpoint: endpoint, slots: 1, diagnostics };
const pauses = new Map<string, () => void>();
process.on("message", value => {
  if (typeof value === "string") pauses.get(value)?.();
});

function pause(point: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      pauses.delete(point);
      reject(new Error("Controlled barrier expired"));
    }, 40_000);
    pauses.set(point, () => {
      clearTimeout(timer);
      pauses.delete(point);
      resolve();
    });
    report(point);
  });
}

async function run() {
  if (mode === "consumer" || mode === "publisher") {
    await startMessagingRole(mode === "consumer" ? "sqs-consumer" : "outbox-publisher", options);
    report("ready");
    return;
  }
  if (mode === "reference") {
    const persistence = await createPostgresPersistence(runtimeUrl, undefined, {
      referenceWorker: { slots: 1, diagnostics: event => report(event.outcome) },
    });
    if (!persistence.references) throw new Error("Missing test reference worker");
    const { scheduler } = persistence.references;
    stopOnSigterm(scheduler, async () => {
      await persistence.close();
      process.disconnect?.();
    });
    scheduler.start();
    report("ready");
    return;
  }
  if (!["consumer-paused", "consumer-crash", "consumer-redelivery", "consumer-shutdown", "consumer-ack-loss", "consumer-val-overlap", "publisher-crash", "publisher-claim-crash", "publisher-mark-loss"].includes(mode)) {
    throw new Error("Unknown test worker");
  }
  let commits = 0;
  const boundary: TransactionBoundary = async (verb, finish, backendPid) => {
    if (verb === "COMMIT") {
      commits++;
      if (commits === 1 && mode === "consumer-crash") await pause("before-commit");
      if (commits === 1 && mode === "consumer-val-overlap") {
        report(`val-backend:${backendPid}`);
        await pause("val-before-commit");
      }
    }
    await finish();
    // Publisher transactions: sweep, claim, verify, mark.
    if (verb === "COMMIT" && commits === 4 && mode === "publisher-mark-loss") {
      report("mark-commit-observed");
      throw new Error("Injected loss after mark COMMIT");
    }
  };
  const broker = await connectLocalSqs(endpoint);
  const persistence = await createPostgresPersistence(runtimeUrl, boundary);
  let first = true;
  const { unitOfWork, financialEngine } = persistence;
  const inbox = new InboxConsumer(unitOfWork, financialEngine, diagnostics);
  const worker = mode.startsWith("consumer")
    ? new WagerConsumer({
      ...broker.inbound,
      async receive(signal) {
        const delivery = await broker.inbound.receive(signal);
        if (delivery && delivery.receiveCount >= 2) {
          if (mode === "consumer-redelivery" && delivery.body.includes('"messageId":"owned-crash-delivery"')) {
            report("crash-delivery-received");
          }
          if (mode === "consumer-ack-loss" && delivery.body.includes('"messageId":"owned-ack-loss-delivery"')) {
            report("ack-loss-redelivery");
          }
        }
        return delivery;
      },
      async acknowledge(receipt, signal) {
        if (first) {
          first = false;
          if (mode === "consumer-ack-loss") {
            report("delete-not-sent");
            throw new Error("Injected interruption before DeleteMessage");
          }
          if (mode === "consumer-crash" || mode === "consumer-shutdown") await pause("before-delete");
        }
        await broker.inbound.acknowledge(receipt, signal);
      },
    }, inbox, options)
    : new OutboxPublisher(unitOfWork, {
      async send(event) {
        if (mode === "publisher-claim-crash") await pause("before-send");
        await broker.outbound.send(event);
        report("send-confirmed");
        if (first && mode === "publisher-crash") {
          first = false;
          await pause("after-send");
        }
      },
    }, options);
  stopOnSigterm(worker, async () => {
    broker.close();
    await persistence.close();
    process.disconnect?.();
  });
  if (mode === "consumer-paused") {
    await unitOfWork.run(repositories => repositories.databaseNow());
    await pause("before-receive");
  }
  worker.start();
  report("ready");
}

try {
  await run();
  // The IPC listener must not retain normally stopped worker processes.
  process.channel?.unref();
} catch {
  report("startup-failed");
  process.disconnect?.();
  process.exitCode = 1;
}
