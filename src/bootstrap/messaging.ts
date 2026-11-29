import { InboxConsumer } from "../messaging/application/inbox-consumer";
import { emitDiagnostic, type MessagingDiagnostics } from "../messaging/application/messaging-diagnostics";
import { OutboxPublisher } from "../messaging/application/outbox-publisher";
import { WagerConsumer } from "../messaging/application/wager-consumer";
import { connectLocalSqs, type openLocalSqs } from "../messaging/infrastructure/sqs/local-sqs";
import type { OperationalObserver } from "../shared/application/operational-observer";
import { createPostgresPersistence } from "./postgres";

type Role = "sqs-consumer" | "outbox-publisher";
type Options = Readonly<{
  runtimeUrl?: string;
  sqsEndpoint: string;
  slots?: number;
  graceMs?: number;
  diagnostics?: MessagingDiagnostics;
}>;

type Worker = {
  stop(): Promise<boolean>;
  waitForIdle(): Promise<void>;
};

export function createMessagingWorker(
  role: Role, persistence: Awaited<ReturnType<typeof createPostgresPersistence>>,
  broker: ReturnType<typeof openLocalSqs>, options: Pick<Options, "slots" | "graceMs" | "diagnostics"> &
    { observer?: OperationalObserver },
) {
  const { unitOfWork, financialEngine } = persistence;
  return role === "sqs-consumer"
    ? new WagerConsumer(broker.inbound, new InboxConsumer(unitOfWork, financialEngine, options.diagnostics, options.observer), options)
    : new OutboxPublisher(unitOfWork, broker.outbound, options);
}

export function stopOnSigterm(worker: Worker, release: () => Promise<void>) {
  let shutdown: Promise<void> | undefined;
  const stop = () => shutdown ??= (async () => {
    try {
      if (!await worker.stop()) await worker.waitForIdle();
      await release();
    } finally {
      process.off("SIGTERM", handle);
    }
  })();
  // Keep a second SIGTERM from interrupting the first drain.
  const handle = () => { void stop().catch(() => { process.exitCode = 1; }); };
  process.on("SIGTERM", handle);
  return stop;
}

export async function startMessagingRole(role: Role, options: Options) {
  const broker = await connectLocalSqs(options.sqsEndpoint);
  const persistence = await createPostgresPersistence(options.runtimeUrl).catch(error => {
    broker.close();
    throw error;
  });
  try {
    const { unitOfWork } = persistence;
    const worker = createMessagingWorker(role, persistence, broker, options);
    let draining = false;
    let sampling: ReturnType<typeof setInterval> | undefined;
    let sample: Promise<void> | undefined;
    const stop = stopOnSigterm({
      stop() {
        draining = true;
        clearInterval(sampling);
        return worker.stop();
      },
      waitForIdle: () => worker.waitForIdle(),
    }, async () => {
      await sample;
      broker.close();
      await persistence.close();
    });
    const ready = async () => {
      if (draining) return false;
      const deadline = performance.now() + 5_000;
      try {
        await Promise.all([
          unitOfWork.run(repositories => repositories.databaseNow(), { remaining: () => deadline - performance.now() }),
          broker.verifyTopology(),
        ]);
        return !draining;
      } catch {
        return false;
      }
    };
    if (!await ready()) {
      await stop();
      throw new Error("Messaging dependencies are unavailable");
    }
    const observe = () => {
      if (draining || sample) return;
      sample = (worker instanceof OutboxPublisher ? worker.sampleBacklog()
        : broker.dlqDepth().catch(() => null).then(value =>
          emitDiagnostic(options.diagnostics, { role: "consumer", outcome: "dlq-depth", value })))
        .finally(() => { sample = undefined; });
    };
    if (draining) throw new Error("Messaging stopped during startup");
    observe();
    sampling = setInterval(observe, 10_000);
    worker.start();
    return { ready, stop };
  } catch (error) {
    broker.close();
    await persistence.close();
    throw error;
  }
}
