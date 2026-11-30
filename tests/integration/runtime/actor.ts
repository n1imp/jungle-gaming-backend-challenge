import { DeleteMessageCommand, SendMessageCommand, SQSClient } from "@aws-sdk/client-sqs";
import { existsSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { runRuntime } from "../../../src/bootstrap/runtime";
import { readRuntimeConfig } from "../../../src/bootstrap/runtime-config";
import { OutboxPublisher } from "../../../src/messaging/application/outbox-publisher";
import { ReferenceScheduler } from "../../../src/messaging/application/reference-scheduler";
import { OperationalTelemetry } from "../../../src/shared/infrastructure/observability/operational-telemetry";
import { PostgresDatabase } from "../../../src/shared/infrastructure/persistence/postgres-database";
import type { OutboxTraceEntry } from "./support";

const dir = process.env.JUNGLE_RUNTIME_FIXTURE_BARRIER;
const mode = process.env.JUNGLE_RUNTIME_FIXTURE_MODE;
const project = process.env.JUNGLE_RUNTIME_PROJECT;
if (!dir || !/^\/tmp\/jungle-imp007-actors-[^/]+\//.test(dir) ||
    !/^jungle-imp-007-[a-f0-9]{16}$/.test(project ?? "") ||
    (mode !== "consumer" && mode !== "publisher" && mode !== "outbox-timing" &&
      mode !== "val001-before-ack" && mode !== "val001-before-work")) {
  throw new Error("Expected a disposable runtime fixture");
}

async function traceOutbox(directory: string) {
  const config = readRuntimeConfig(process.argv.slice(2), process.env);
  if (config.role !== "outbox-publisher" || config.slots !== 1) throw new Error("Expected one publisher slot");

  const trace: OutboxTraceEntry[] = [];
  const snapshots: number[] = [];
  let failed = false;
  const record = (entry: OutboxTraceEntry) => {
    if (trace.length < 10_000) trace.push(entry);
    else failed = true;
  };
  // Attach a side observer and return the exact original promise to the caller.
  // Trace failures are checked by acceptance after the process has drained.
  function side<T>(promise: Promise<T>, read: (at: number, value: T | undefined) => void) {
    const capture = (value: T | undefined) => {
      try { read(performance.now(), value); } catch { failed = true; }
    };
    void promise.then(capture, () => capture(undefined));
  }

  const database = PostgresDatabase.prototype;
  const transaction = database.transaction;
  database.transaction = new Proxy(transaction, { apply(original, receiver, args) {
    if (args[0] !== "write") return Reflect.apply(original, receiver, args);
    const started = trace.length;
    record({ kind: "write_start", at: performance.now() });
    const pending: Promise<unknown> = Reflect.apply(original, receiver, args);
    side(pending, (at, value) => {
      const result = Array.isArray(value) ? { kind: "claim" as const,
        claims: value.map(({ id, attempts }) => {
          if (typeof id !== "string" || !/^[a-z0-9-]{1,64}$/i.test(id) || !Number.isSafeInteger(attempts)) {
            throw new Error("Invalid claim identity");
          }
          return { id, attempt: attempts as number };
        }),
      } : { kind: typeof value === "number" ? "sweep" as const : value === true ? "marked" as const : "other" as const };
      record({ kind: "write_end", at, started, result });
    });
    return pending;
  } });

  const sdk = SQSClient.prototype;
  const ownSend = Object.getOwnPropertyDescriptor(sdk, "send");
  sdk.send = new Proxy(sdk.send, { apply(original, receiver, args) {
    const pending = Reflect.apply(original, receiver, args);
    const [command] = args;
    if (command instanceof SendMessageCommand) {
      const dedupId = command.input.MessageDeduplicationId;
      if (typeof dedupId !== "string" || !/^[a-f0-9]{64}$/.test(dedupId)) failed = true;
      else side(pending as Promise<{ MessageId?: string }>, (at, result) => {
        record({ kind: "send", at, dedupId, acknowledged: !!result?.MessageId });
      });
    }
    return pending;
  } });

  const telemetry = OperationalTelemetry.prototype;
  const log = telemetry.log;
  telemetry.log = function (event) {
    if (event.event === "publisher" && (event.outcome === "send-unknown" || event.outcome === "published")) {
      const { eventId, attempt, outcome } = event;
      if (typeof eventId !== "string" || !/^[a-z0-9-]{1,64}$/i.test(eventId) || typeof attempt !== "number") failed = true;
      else record({ kind: "disposition", at: performance.now(), id: eventId, attempt, outcome });
    }
    log.call(this, event);
  };
  const flush = telemetry.flush;
  telemetry.flush = function () {
    // Match the stdout sink's synchronous backpressure guard in runRuntime.
    if (!process.stdout.writableNeedDrain) snapshots.push(trace.length);
    flush.call(this);
  };
  // This tap records the raw input before aggregation, never the histogram.
  const duration = Object.getOwnPropertyDescriptor(telemetry, "duration");
  if (typeof duration?.value !== "function") throw new Error("Missing raw duration tap");
  Object.defineProperty(telemetry, "duration", { ...duration, value: function (
    labels: { component: string; outcome: string }, seconds: number,
  ) {
    if (labels.component === "outbox") record({ kind: "duration", at: performance.now(),
      component: labels.component, outcome: labels.outcome, seconds });
    return duration.value.call(this, labels, seconds);
  } });

  try {
    await runRuntime(config);
  } finally {
    database.transaction = transaction;
    if (ownSend) Object.defineProperty(sdk, "send", ownSend);
    else Reflect.deleteProperty(sdk, "send");
    telemetry.log = log;
    telemetry.flush = flush;
    Object.defineProperty(telemetry, "duration", duration);
    await Bun.write(resolve(directory, "outbox-trace.json"), JSON.stringify({ pid: process.pid, failed, snapshots, trace }));
  }
}

if (mode === "outbox-timing") await traceOutbox(dir);
else if (mode === "val001-before-ack") await stopBeforeAcknowledgement(dir);
else if (mode === "val001-before-work") await stopBeforeWork(dir);
else await runBarrier(dir, mode);

async function stopBeforeWork(directory: string) {
  const config = readRuntimeConfig(process.argv.slice(2), process.env);
  if (config.role !== "reference-worker" && config.role !== "outbox-publisher") throw new Error("Expected a durable worker");
  const worker = config.role === "reference-worker" ? ReferenceScheduler.prototype : OutboxPublisher.prototype;
  const start = worker.start;
  // Let the real role reach readiness, then stop before the first claim.
  // Its replacement uses the regular worker start and recovers from durable storage.
  worker.start = () => writeFileSync(resolve(directory, config.role), String(process.pid));
  try {
    await runRuntime(config);
  } finally {
    worker.start = start;
  }
}

async function stopBeforeAcknowledgement(directory: string) {
  const config = readRuntimeConfig(process.argv.slice(2), process.env);
  if (config.role !== "sqs-consumer" || config.slots !== 1) throw new Error("Expected one consumer slot");
  const sdk = SQSClient.prototype;
  const ownSend = Object.getOwnPropertyDescriptor(sdk, "send");
  sdk.send = new Proxy(sdk.send, { apply(original, receiver, args) {
    if (!(args[0] instanceof DeleteMessageCommand)) return Reflect.apply(original, receiver, args);
    // The production consumer calls DeleteMessage only after the inbox and wager COMMIT.
    // Leave the receipt with SQS for its normal visibility expiry when this actor dies.
    return (async () => {
      await Bun.write(resolve(directory, "before-ack"), String(process.pid));
      await Bun.sleep(10_000);
      throw new Error("VAL-001 consumer was not interrupted at the acknowledgement barrier");
    })();
  } });
  try {
    await runRuntime(config);
  } finally {
    if (ownSend) Object.defineProperty(sdk, "send", ownSend);
    else Reflect.deleteProperty(sdk, "send");
  }
}

async function runBarrier(dir: string, mode: "consumer" | "publisher") {
  let commits = 0;
  let arrivedAt: number | undefined;
  let failedAt: number | undefined;
  await runRuntime(readRuntimeConfig(process.argv.slice(2), process.env), async (verb, finish) => {
    if (verb !== "COMMIT" || ++commits !== (mode === "consumer" ? 1 : 2)) {
      await finish();
      return;
    }
    if (mode === "publisher") await finish();
    arrivedAt = performance.now();
    await Bun.write(resolve(dir, "arrived"), "arrived");
    const deadline = performance.now() + 5_000;
    while (!existsSync(resolve(dir, "release"))) {
      if (performance.now() >= deadline) throw new Error("Controlled barrier expired");
      await Bun.sleep(15);
    }
    if (mode === "consumer") {
      await finish();
      failedAt = performance.now();
      throw new Error("Controlled consumer commit acknowledgment loss");
    }
  });
  if (arrivedAt !== undefined && failedAt !== undefined) {
    await Bun.write(resolve(dir, "timings.json"), JSON.stringify({ lowerMs: failedAt - arrivedAt, upperMs: performance.now() }));
  }
}
