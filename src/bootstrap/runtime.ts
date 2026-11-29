import { setTimeout as sleep } from "node:timers/promises";
import type { HttpOperations } from "../financial/infrastructure/http/financial-http";
import type { MessagingDiagnostic } from "../messaging/application/messaging-diagnostics";
import { openLocalSqs } from "../messaging/infrastructure/sqs/local-sqs";
import { OperationalTelemetry } from "../shared/infrastructure/observability/operational-telemetry";
import type { TransactionBoundary } from "../shared/infrastructure/persistence/postgres-database";
import { createApplicationContext, POSTGRES_PERSISTENCE } from "./application-context";
import { startFinancialHttp } from "./http";
import { createMessagingWorker } from "./messaging";
import type { createPostgresPersistence, PostgresApplicationOptions } from "./postgres";
import type { RuntimeConfig } from "./runtime-config";

type Persistence = Awaited<ReturnType<typeof createPostgresPersistence>>;
type Broker = ReturnType<typeof openLocalSqs>;
type Worker = { start(): void; stop(): Promise<boolean>; waitForIdle(): Promise<void> };

function readiness(draining: AbortSignal, probeDatabase: () => Promise<void>, probeBroker: () => Promise<void>) {
  let inFlight: Promise<boolean> | undefined;
  return () => {
    if (draining.aborted) return Promise.resolve(false);
    return inFlight ??= Promise.allSettled([probeDatabase(), probeBroker()])
      .then(results => !draining.aborted && results.every(result => result.status === "fulfilled"))
      .finally(() => { inFlight = undefined; });
  };
}

function workTracker() {
  const active = new Set<Promise<unknown>>();
  return {
    track<T>(work: Promise<T>): Promise<T> {
      active.add(work);
      return work.finally(() => { active.delete(work); });
    },
    async idle() { await Promise.allSettled(active); },
  };
}

function logMessaging(telemetry: OperationalTelemetry, data: MessagingDiagnostic): void {
  if (data.outcome === "dlq-depth" || data.outcome === "backlog") return;
  const { role, ...event } = data;
  telemetry.log(role === "consumer" ? { ...event, event: "consumer", outcome: data.outcome } :
    { ...event, event: "publisher", outcome: data.outcome });
}

function sharedSampler(config: RuntimeConfig, telemetry: OperationalTelemetry, persistence: Persistence, broker: Broker) {
  if (!config.observeShared) return undefined;
  if (config.role === "sqs-consumer") return async () => {
    const depth = await broker.dlqDepth().catch(() => null);
    telemetry.shared("broker", depth === null ? null : { dlq_messages_visible: depth });
  };
  return async () => {
    const backlog = await persistence.backlog().catch(() => null);
    telemetry.shared("database", backlog && {
      outbox_oldest_unpublished_age_seconds: backlog.outbox.oldestUnpublishedAgeMs / 1000,
      outbox_exhausted_messages: backlog.outbox.exhausted,
      outboxDue: backlog.outbox.due,
      reference_jobs_overdue: backlog.reference.overdue.toString(),
      reference_jobs_oldest_pending_age_seconds: backlog.reference.oldestPendingAgeMs / 1000,
      referenceBlocked: backlog.reference.blocked.toString(),
    });
  };
}

export async function runRuntime(config: RuntimeConfig, boundary?: TransactionBoundary): Promise<void> {
  const telemetry = new OperationalTelemetry(config.role, line => {
    if (!process.stdout.writableNeedDrain) process.stdout.write(line + "\n");
  });
  const ignoreOutputError = () => {};
  process.stdout.on("error", ignoreOutputError);
  const shutdown = new AbortController();
  const { signal } = shutdown;
  let finishShutdown!: () => void;
  const interrupted = new Promise<void>(resolve => { finishShutdown = resolve; });
  let grace: ReturnType<typeof setTimeout> | undefined;
  let close: (() => Promise<void>) | undefined;
  let stopping: Promise<unknown> | undefined;
  let startWork: (() => void) | undefined;
  let stopWork: (() => Promise<unknown>) | undefined;
  let monitor: Promise<void> | undefined;
  let broker: Broker | undefined;
  let port: number | undefined;
  const state = (value: Parameters<OperationalTelemetry["log"]>[0] & { event: "runtime_state" }) =>
    telemetry.log(value);
  const terminate = () => {
    if (signal.aborted) return;
    shutdown.abort();
    state({ event: "runtime_state", state: "draining", port });
    grace = setTimeout(() => {
      state({ event: "runtime_state", state: "grace_expired", port });
      telemetry.flush();
      // In-flight I/O is still unconfirmed. Process termination leaves receipt
      // visibility and fenced leases to expire; there is no forced disposition.
      process.exit(1);
    }, config.graceMs);
    stopping = stopWork?.();
    finishShutdown();
  };
  process.on("SIGTERM", terminate);
  process.on("SIGINT", terminate);

  try {
    state({ event: "runtime_state", state: "starting" });
    broker = openLocalSqs(config.sqsEndpoint);
    const localBroker = broker;
    const runtime: PostgresApplicationOptions["runtime"] = {
      observer: telemetry.observe, component: config.role === "outbox-publisher" ? "outbox"
        : config.role === "reference-worker" ? "reference" : "sql",
    };
    let ready: () => Promise<boolean>;
    let sample: (() => Promise<void>) | undefined;
    if (config.role === "api") {
      const tracker = workTracker();
      const api = await startFinancialHttp({
        runtimeUrl: config.runtimeUrl, port: config.port, runtime, transactionBoundary: boundary,
        diagnostics: { log() {}, add() {} },
        operations(probe): HttpOperations {
          return {
            ready: readiness(signal, probe, localBroker.verifyTopology),
            draining: () => signal.aborted, track: tracker.track, observer: telemetry.observe,
            log: (outcome, correlationId) => telemetry.log({ event: "http_request", outcome, correlationId }),
          };
        },
      });
      port = api.port;
      state({ event: "runtime_state", state: "starting", port });
      ready = api.ready!;
      close = api.stop;
      stopWork = tracker.idle;
    } else {
      const context = await createApplicationContext({ postgres: {
        runtimeUrl: config.runtimeUrl, runtime, transactionBoundary: boundary,
        ...(config.role === "reference-worker" && { referenceWorker: {
          slots: config.slots, graceMs: config.graceMs,
          diagnostics: event => telemetry.log({ ...event, event: "reference" }),
        } }),
      } });
      close = () => context.close();
      const persistence = context.get<Persistence>(POSTGRES_PERSISTENCE);
      const worker: Worker = config.role === "reference-worker" ? persistence.references!.scheduler :
        createMessagingWorker(config.role, persistence, localBroker, {
          slots: config.slots, graceMs: config.graceMs,
          diagnostics: data => logMessaging(telemetry, data), observer: telemetry.observe,
        });
      ready = readiness(signal, persistence.probe, localBroker.verifyTopology);
      sample = sharedSampler(config, telemetry, persistence, localBroker);
      startWork = () => worker.start();
      stopWork = async () => {
        if (!await worker.stop()) await worker.waitForIdle();
      };
    }
    if (!signal.aborted) {
      monitor = (async () => {
        let previous: boolean | undefined;
        while (!signal.aborted) {
          const available = await ready();
          if (signal.aborted) break;
          if (available !== previous) {
            state({ event: "runtime_state", state: available ? "ready" : "unavailable", port });
            previous = available;
          }
          if (available && startWork) {
            startWork();
            startWork = undefined;
          }
          await sample?.();
          if (!signal.aborted) telemetry.flush();
          await sleep(2_000, undefined, { signal }).catch(() => {});
        }
      })();
      await Promise.race([interrupted, monitor]);
    } else {
      stopping ??= stopWork();
    }
    await Promise.allSettled([stopping, monitor]);
    await close?.();
    close = undefined;
    broker.close();
    broker = undefined;
    state({ event: "runtime_state", state: "stopped", port });
    telemetry.flush();
  } catch {
    state({ event: "runtime_state", state: "startup_failed", port });
    process.exitCode = 1;
    shutdown.abort();
    await Promise.allSettled([stopping ?? stopWork?.(), monitor]);
    await close?.().catch(() => {});
  } finally {
    broker?.close();
    clearTimeout(grace);
    process.off("SIGTERM", terminate);
    process.off("SIGINT", terminate);
    process.stdout.off("error", ignoreOutputError);
  }
}
