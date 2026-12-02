import { Client } from "pg";
import { disposableEnvironment, provisionBroker } from "./broker";
import { crossTransport, naturalRedelivery, ownedConsumers, rollbackAndUncertainty } from "./consumer-checks";
import { exhaustionAndRearm, ownedPublishers, uncertainClaim, uncertainSendAndMark } from "./publisher-checks";
import { ackFailure, databaseOutage, lockTimeoutAndFailure } from "./recovery-checks";
import { heartbeatR2, uncertaintyR2 } from "./review-r2-checks";
import { TestProcesses } from "./support";

const valPhases = ["VAL-CONSUMERS", "VAL-DEDUP-WINDOW"];
const selected = new Set(process.argv.slice(2));
if (valPhases.some(id => selected.has(id)) && selected.size !== 1) {
  throw new Error("Run each VAL phase in its own disposable project");
}

const { endpoint, runtimeUrl } = disposableEnvironment();
const db = new Client({ connectionString: runtimeUrl, statement_timeout: 5_000 });
await db.connect();
let failed = false;
const available = new Set(["TECH-D01", "INBOX", "CONSUMERS", "C8", "ACK-FAILURE", "OUTAGE", "CROSS",
  "PUBLISHERS", "REARM", "CLAIM", "SEND-MARK", "R2-RECOVERY", "R2-HEARTBEAT", ...valPhases]);
if ([...selected].some(id => !available.has(id))) {
  await db.end();
  throw new Error("Unknown messaging acceptance phase");
}

async function samplePhase(id: string, point: "before" | "after", broker: Awaited<ReturnType<typeof provisionBroker>>) {
  const monotonicMs = Math.round(performance.now());
  const wallMs = Date.now();
  try {
    const [{ rows: [clock] }, attributes, response] = await Promise.all([
      db.query<{ epoch_ms: string }>("SELECT (extract(epoch FROM clock_timestamp()) * 1000)::bigint::text AS epoch_ms"),
      broker.attrs(broker.source),
      fetch(`${endpoint}/_aws/sqs/messages/us-east-1/000000000000/wager-transactions.fifo?ShowInvisible=1`,
        { signal: AbortSignal.timeout(5000) }),
    ]);
    if (!response.ok) throw new Error("broker diagnostic unavailable");
    const xml = await response.text();
    const receiveCounts = [...xml.matchAll(/<Name>ApproximateReceiveCount<\/Name>\s*<Value>([0-9]+)<\/Value>/g)]
      .map(match => Number(match[1]));
    console.log(JSON.stringify({
      diagnostic: "phase", phase: id, point, monotonicMs, wallMs, postgresMs: clock.epoch_ms,
      brokerVisible: attributes.ApproximateNumberOfMessages ?? null,
      brokerInFlight: attributes.ApproximateNumberOfMessagesNotVisible ?? null,
      receiveCounts,
    }));
  } catch {
    console.log(JSON.stringify({ diagnostic: "phase", phase: id, point, monotonicMs, wallMs, status: "unavailable" }));
  }
}

async function run(id: string, name: string, check: (processes: TestProcesses) => Promise<void>,
  broker: Awaited<ReturnType<typeof provisionBroker>>) {
  if (selected.size && !selected.has(id)) return;
  const processes = new TestProcesses();
  const started = performance.now();
  try {
    await samplePhase(id, "before", broker);
    await check(processes);
    console.log("PASS", id, name, Math.round(performance.now() - started), "ms");
  } catch (error) {
    failed = true;
    const trace = error instanceof Error ? error.stack?.split("\n").filter(line => /^\s*at /.test(line)).slice(0, 4) : [];
    const message = error instanceof Error && /^Timed out: |^source natural expiry/.test(error.message)
      ? error.message : error instanceof Error ? error.name : "UnknownFailure";
    console.error("FAIL", id, name, message, ...(trace ?? []));
  } finally {
    await processes.close();
    await samplePhase(id, "after", broker);
  }
}

try {
  const broker = await provisionBroker(endpoint);
  try {
    await run("R2-RECOVERY", "F02-R1 uncertainty and rollback classification", () => uncertaintyR2(db, broker), broker);
    await run("R2-HEARTBEAT", "F03-R1 consumer heartbeat and visibility failure", () => heartbeatR2(db, broker), broker);
    await run("TECH-D01", "IMP6-A01/A03 natural source FIFO redelivery and independent SQL", () => naturalRedelivery(db, broker), broker);
    await run("INBOX", "IMP6-A02/A03 backend termination, uncertain COMMIT and atomicity", () => rollbackAndUncertainty(db, broker), broker);
    await run("CONSUMERS", "IMP6-A02/A06 concurrent inbox, owned crash and SIGTERM", workers => ownedConsumers(db, broker, workers), broker);
    await run("C8", "IMP6-A02/A03 three lock timeouts and explicitly diagnosed replay", () => lockTimeoutAndFailure(db, broker), broker);
    await run("ACK-FAILURE", "IMP6-A03 actual redelivery after injected pre-delete failure", workers => ackFailure(db, broker, workers), broker);
    await run("OUTAGE", "IMP6-A03 owned PostgreSQL outage and recovery", workers => databaseOutage(db, broker, workers), broker);
    await run("CROSS", "IMP6-A01/A03/A06/A07 HTTP replay, pending release, native DLQ", workers => crossTransport(db, broker, workers), broker);
    await run("PUBLISHERS", "IMP6-A04/A05/A06 separate publishers, crash and lease takeover", workers => ownedPublishers(db, broker, workers), broker);
    await run("REARM", "IMP6-A04/A05 fencing, exhaustion, audited rearm and lost mark response", workers => exhaustionAndRearm(db, broker, workers), broker);
    await run("CLAIM", "IMP6-A04 uncertain claim recovery", () => uncertainClaim(db, broker), broker);
    await run("SEND-MARK", "IMP6-A04 uncertain send, immutable bytes and fenced mark retry", () => uncertainSendAndMark(db, broker), broker);
    if (selected.has("VAL-CONSUMERS")) {
      const { valConsumers } = await import("./val001-checks");
      await run("VAL-CONSUMERS", "VAL-001 three overlapping consumers and shared financial identity",
        workers => valConsumers(db, broker, workers), broker);
    }
    if (selected.has("VAL-DEDUP-WINDOW")) {
      const { valDedupWindow } = await import("./val001-checks");
      await run("VAL-DEDUP-WINDOW", "VAL-001 native source and events deduplication window", () => valDedupWindow(db, broker), broker);
    }
  } finally { broker.close(); }
} finally { await db.end(); }
if (failed) process.exitCode = 1;
