import { Client } from "pg";
import { disposableEnvironment, provisionBroker } from "./broker";
import { crossTransport, naturalRedelivery, ownedConsumers, rollbackAndUncertainty } from "./consumer-checks";
import { exhaustionAndRearm, ownedPublishers, uncertainClaim, uncertainSendAndMark } from "./publisher-checks";
import { ackFailure, databaseOutage, lockTimeoutAndFailure } from "./recovery-checks";
import { heartbeatR2, uncertaintyR2 } from "./review-r2-checks";
import { TestProcesses } from "./support";

const { endpoint, runtimeUrl } = disposableEnvironment();
const db = new Client({ connectionString: runtimeUrl, statement_timeout: 5_000 });
await db.connect();
let failed = false;
const selected = new Set(process.argv.slice(2));
const available = new Set(["TECH-D01", "INBOX", "CONSUMERS", "C8", "ACK-FAILURE", "OUTAGE", "CROSS",
  "PUBLISHERS", "REARM", "CLAIM", "SEND-MARK", "R2-RECOVERY", "R2-HEARTBEAT"]);
if ([...selected].some(id => !available.has(id))) {
  await db.end();
  throw new Error("Unknown messaging acceptance phase");
}

async function run(id: string, name: string, check: (processes: TestProcesses) => Promise<void>) {
  if (selected.size && !selected.has(id)) return;
  const processes = new TestProcesses();
  const started = performance.now();
  try {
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
  }
}

try {
  const broker = await provisionBroker(endpoint);
  try {
    await run("R2-RECOVERY", "F02-R1 uncertainty and rollback classification", () => uncertaintyR2(db, broker));
    await run("R2-HEARTBEAT", "F03-R1 consumer heartbeat and visibility failure", () => heartbeatR2(db, broker));
    await run("TECH-D01", "IMP6-A01/A03 natural source FIFO redelivery and independent SQL", () => naturalRedelivery(db, broker));
    await run("INBOX", "IMP6-A02/A03 backend termination, uncertain COMMIT and atomicity", () => rollbackAndUncertainty(db, broker));
    await run("CONSUMERS", "IMP6-A02/A06 concurrent inbox, owned crash and SIGTERM", workers => ownedConsumers(db, broker, workers));
    await run("C8", "IMP6-A02/A03 three lock timeouts and explicitly diagnosed replay", () => lockTimeoutAndFailure(db, broker));
    await run("ACK-FAILURE", "IMP6-A03 actual redelivery after injected pre-delete failure", workers => ackFailure(db, broker, workers));
    await run("OUTAGE", "IMP6-A03 owned PostgreSQL outage and recovery", workers => databaseOutage(db, broker, workers));
    await run("CROSS", "IMP6-A01/A03/A06/A07 HTTP replay, pending release, native DLQ", workers => crossTransport(db, broker, workers));
    await run("PUBLISHERS", "IMP6-A04/A05/A06 separate publishers, crash and lease takeover", workers => ownedPublishers(db, broker, workers));
    await run("REARM", "IMP6-A04/A05 fencing, exhaustion, audited rearm and lost mark response", workers => exhaustionAndRearm(db, broker, workers));
    await run("CLAIM", "IMP6-A04 uncertain claim recovery", () => uncertainClaim(db, broker));
    await run("SEND-MARK", "IMP6-A04 uncertain send, immutable bytes and fenced mark retry", () => uncertainSendAndMark(db, broker));
  } finally { broker.close(); }
} finally { await db.end(); }
if (failed) process.exitCode = 1;
