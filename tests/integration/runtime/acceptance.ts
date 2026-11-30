import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { createPostgresPersistence } from "../../../src/bootstrap/postgres";
import { digest } from "../messaging/broker";
import {
  actors, allActors, Actor, assertRuntimeEnvironment, brokerOracle, client, command, counter, eventually,
  findLockRetrySnapshot, latestMetrics, query, setDependency,
} from "./support";

assertRuntimeEnvironment();

const correlationId = "imp7-correlation";
const playerId = "imp7-player";
const providerId = "imp7-provider";
const endpoint = process.env.JUNGLE_SQS_ENDPOINT!;
const root = await mkdtemp("/tmp/jungle-imp007-actors-");
const broker = await brokerOracle(endpoint);
let origin: string;
let walletId: string;
let api: Actor;
let consumer: Actor;
let reference: Actor;
let publisher: Actor;

function wager(id: string, kind: "BET" | "REFUND" = "BET", referenceExternalTransactionId?: string) {
  return {
    externalTransactionId: id, idempotencyKey: "key-" + id, providerId, walletId, playerId,
    roundId: "imp7-round", gameId: "imp7-game", kind, money: { amount: "10.00", currency: "BRL" },
    ...(referenceExternalTransactionId && { referenceExternalTransactionId }),
  };
}

function body(messageId: string, data: ReturnType<typeof wager>) {
  return JSON.stringify({ messageId, type: "WagerTransactionRequested", occurredAt: new Date().toISOString(), data });
}

function request(path: string, init: RequestInit = {}) {
  return fetch(origin + path, { ...init, signal: AbortSignal.timeout(12_000),
    headers: { "x-correlation-id": correlationId, ...init.headers } });
}

function submit(input: ReturnType<typeof wager>, requestCorrelationId = correlationId) {
  const { idempotencyKey, ...command } = input;
  return request("/wagering/transactions", { method: "POST",
    headers: { "content-type": "application/json", "idempotency-key": idempotencyKey, "x-correlation-id": requestCorrelationId },
    body: JSON.stringify(command) });
}

async function health(path: string, expected: 200 | 503) {
  const response = await request("/health/" + path);
  if (response.status !== expected) return false;
  assert.equal(response.headers.get("x-correlation-id"), correlationId);
  assert.deepEqual(await response.json(), expected === 200 ? { status: "ok", correlationId } :
    { status: "unavailable", code: "INFRASTRUCTURE_UNAVAILABLE", correlationId });
  return true;
}

async function persisted(external: string, status: string) {
  const [row] = await query("SELECT id, status FROM jungle.wager_transactions WHERE external_transaction_id = $1", [external]);
  return row?.status === status && row.id as string;
}

async function oracleLedger(expected: bigint, entries: number) {
  const rows = await query(`SELECT l.direction, l.amount_minor, l.balance_before_minor, l.balance_after_minor, l.wallet_version
    FROM jungle.wallet_ledger_entries l WHERE wallet_id = $1 ORDER BY wallet_version`, [walletId]);
  let total = 0n;
  for (const [index, row] of rows.entries()) {
    assert.equal(BigInt(row.balance_before_minor), total);
    total += BigInt(row.amount_minor) * (row.direction === "CREDIT" ? 1n : -1n);
    assert.equal(BigInt(row.balance_after_minor), total);
    assert.equal(Number(row.wallet_version), index + 1);
  }
  assert.equal(rows.length, entries);
  assert.equal(total, expected);
  const [wallet] = await query("SELECT balance_minor FROM jungle.wallets WHERE id = $1", [walletId]);
  assert.equal(BigInt(wallet.balance_minor), total);
}

async function barrier(role: "sqs-consumer" | "outbox-publisher", mode: "consumer" | "publisher") {
  const directory = join(root, mode);
  await mkdir(directory);
  const roleProcess = new Actor(role, {
    JUNGLE_RUNTIME_FIXTURE_BARRIER: directory, JUNGLE_RUNTIME_FIXTURE_MODE: mode,
  }, true);
  return {
    roleProcess,
    arrived: () => eventually(mode + " controlled commit barrier", () => existsSync(join(directory, "arrived"))),
    release: () => Bun.write(join(directory, "release"), "release"),
  };
}

async function metrics(actor: Actor, check: (snapshot: ReturnType<typeof latestMetrics>) => boolean) {
  return actor.wait("metrics snapshot", line => line.event === "metrics_snapshot" && check(line), 0, 30_000);
}

function phaseEvidence(phase: string, actor: Actor, since: number, { index, line }: {
  index: number; line: ReturnType<typeof latestMetrics>;
}, gauge?: "database" | "broker") {
  console.log("A02 observation", JSON.stringify({
    phase, at: performance.now(), role: actor.role, pid: actor.pid, processSeries: line.processSeries,
    since, index, ...(gauge ? {
      gauge, availability: line.gauges[gauge] === null ? "unavailable" : "available",
      depth: gauge === "broker" ? line.gauges.broker?.dlq_messages_visible : undefined,
    } : { state: line.state }),
  }));
}

try {
  for (const [args, errorCode] of [
    [["api", "reference-worker"], "INVALID_ROLE"],
    [["api"], "INVALID_DATABASE_URL"],
  ] as const) {
    const child = Bun.spawn([process.execPath, "src/main.ts", ...args], {
      env: { ...process.env, JUNGLE_DB_RUNTIME_URL: "invalid-private-fixture" }, stderr: "pipe", stdout: "pipe",
    });
    const [error, output, status] = await Promise.all([new Response(child.stderr).text(),
      new Response(child.stdout).text(), child.exited]);
    assert.equal(status, 64);
    assert.equal(output, "");
    assert.deepEqual(JSON.parse(error), { event: "configuration_error", code: errorCode });
  }
  api = new Actor("api");
  consumer = new Actor("sqs-consumer");
  reference = new Actor("reference-worker");
  publisher = new Actor("outbox-publisher");
  const [apiReady, , , publisherReady] = await Promise.all([
    api.state("ready"), consumer.state("ready"), reference.state("ready"), publisher.state("ready"),
  ]);
  origin = "http://127.0.0.1:" + apiReady.port;
  assert.equal(new Set([...actors].map(actor => actor.pid)).size, 4);
  const connections = await eventually("four independent PostgreSQL sessions", async () => {
    const rows = await query("SELECT pid FROM pg_stat_activity WHERE usename = current_user AND pid <> pg_backend_pid()");
    return rows.length >= 4 && rows.length;
  });
  const replica = new Actor("sqs-consumer", { JUNGLE_OBSERVE_SHARED: "0" });
  await replica.state("ready");
  const replicaSample = await metrics(replica, () => true);
  assert.deepEqual(replicaSample.gauges, {});
  await replica.close();
  console.log("A01 ready roles, independent sessions", [...actors].map(actor => [actor.role, actor.pid]), connections);
  assert.ok(await health("live", 200));
  assert.ok(await health("ready", 200));
  const invalidCorrelation = await fetch(origin + "/health/ready", { headers: { "x-correlation-id": "" } });
  assert.equal(invalidCorrelation.status, 400);
  assert.equal((await invalidCorrelation.json()).error.code, "INVALID_CORRELATION_ID");
  const responseWithDuplicate = await command(["curl", "-sS", "-w", "\n%{http_code}", "-H", "X-Correlation-Id: a",
    "-H", "X-Correlation-Id: b", origin + "/health/ready"]);
  const [duplicateBody, duplicateStatus] = responseWithDuplicate.split("\n");
  const duplicateError = JSON.parse(duplicateBody).error;
  assert.equal(duplicateStatus, "400");
  assert.equal(duplicateError.code, "INVALID_CORRELATION_ID");
  assert.equal(duplicateError.retryable, false);
  assert.match(duplicateError.correlationId, /^[0-9a-f-]{36}$/);

  const opening = await request("/wallets", {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ playerId, initialBalance: { amount: "100.00", currency: "BRL" } }),
  });
  assert.equal(opening.status, 201);
  walletId = (await opening.json()).id;
  assert.equal(typeof walletId, "string");
  const refund = wager("late-refund", "REFUND", "late-bet");
  const refundMessage = body("refund-delivery", refund);
  await broker.send(refundMessage, walletId);
  const pendingId = await eventually("durable pending refund", () => persisted("late-refund", "PENDING_REFERENCE"));
  await oracleLedger(10_000n, 1);
  await reference.wait("durable reference recheck", line => line.event === "retry" && line.component === "reference" &&
    line.reason === "reference_recheck" && line.transactionId === pendingId);
  const bet = wager("late-bet");
  const placed = await submit(bet);
  assert.equal(placed.status, 200);
  const betId = (await placed.json()).transactionId;
  const replay = await submit(bet);
  assert.equal((await replay.json()).idempotentReplay, true);
  await broker.send(refundMessage, walletId, undefined, digest("new broker dedup id for identical delivery"));
  await consumer.wait("durable duplicate", line => line.event === "duplicate" && line.messageId === "refund-delivery");
  const differingBytes = " " + refundMessage;
  await broker.send(differingBytes, walletId, undefined, digest("transport conflict stimulus"));
  await consumer.wait("transport conflict", line => line.event === "poison" && line.classification === "inbox_hash_mismatch");
  await broker.send(body("cross-transport", bet), walletId);
  await consumer.wait("SQS replay", line => line.event === "replay" && line.transactionId === betId);
  await eventually("refund terminalized", () => persisted("late-refund", "PROCESSED"));
  assert.equal((await query("SELECT count(*) AS n FROM jungle.inbox_messages WHERE message_id = 'refund-delivery'"))[0].n, "1");
  const [job] = await query("SELECT completed_at, blocked_at FROM jungle.pending_reference_jobs WHERE transaction_id = $1", [pendingId]);
  assert.ok(job.completed_at);
  assert.equal(job.blocked_at, null);
  await oracleLedger(10_000n, 3);
  assert.equal((await submit({ ...bet, money: { amount: "11.00", currency: "BRL" } })).status, 409);
  assert.equal((await submit({ ...bet, idempotencyKey: "occupied-with-different-key" })).status, 409);
  assert.equal((await submit({ ...refund, idempotencyKey: bet.idempotencyKey })).status, 409);
  assert.equal((await submit({ ...bet, idempotencyKey: "" })).status, 400);
  const apiCounters = await metrics(api, snapshot => counter(snapshot, "idempotency_conflicts_total") === 3n);
  assert.equal(counter(apiCounters, "idempotent_replays_total", { transport: "HTTP" }), 1n);
  for (const conflict of ["key_hash_mismatch", "external_identity_occupied", "crossed_key_identity"]) {
    assert.equal(counter(apiCounters, "idempotency_conflicts_total", { conflict }), 1n);
  }

  const lock = client();
  const lockRetryCorrelationId = "imp7-lock-retry";
  let observedResponseAt: number;
  await lock.connect();
  try {
    await lock.query("BEGIN");
    await lock.query("SELECT id FROM jungle.wallets WHERE id = $1 FOR NO KEY UPDATE", [walletId]);
    const operation = submit(wager("lock-retry"), lockRetryCorrelationId);
    await api.wait("classified lock timeout", line => line.event === "lock_conflict" && line.sqlstate_class === "55P03");
    await lock.query("COMMIT");
    const response = await operation;
    assert.equal(response.status, 200);
    await response.arrayBuffer();
    observedResponseAt = api.logs.length;
  } finally {
    await lock.end();
  }
  const repaired = await eventually("api lock retry metrics snapshot",
    () => findLockRetrySnapshot(api.logs, observedResponseAt, lockRetryCorrelationId), 30_000);
  assert.equal(counter(repaired, "lock_conflicts_total"), 1n);
  assert.equal(counter(repaired, "retries_total", { component: "sql", reason: "55P03" }), 1n);

  const poison = '{"body":"raw-poison-privacy-fixture"}';
  await broker.send(poison, walletId, undefined, digest("malformed fixture"));
  await consumer.wait("invalid envelope", line => line.event === "poison" && line.classification === "invalid_envelope");
  await eventually("actual native DLQ", async () => Number((await broker.attrs(broker.dlq)).ApproximateNumberOfMessages) > 0, 35_000);
  const brokerSnapshot = await metrics(consumer, snapshot => Number(snapshot.gauges.broker?.dlq_messages_visible) > 0);
  assert.ok(counter(brokerSnapshot, "poison_messages_total") >= 2n);
  assert.ok(counter(brokerSnapshot, "retries_total", { component: "delivery", reason: "redelivery" }) > 0n);
  assert.equal(counter(brokerSnapshot, "duplicate_messages_total"), 1n);
  assert.equal(counter(brokerSnapshot, "wager_transitions_total", { status: "PENDING_REFERENCE" }), 1n);
  const referenceMetrics = await metrics(reference, snapshot => counter(snapshot, "wager_transitions_total", { status: "PROCESSED" }) === 1n);
  assert.equal(counter(referenceMetrics, "wager_transitions_total"), 1n);

  await eventually("outbox marked", async () => (await query("SELECT count(*) AS n FROM jungle.outbox_messages WHERE published_at IS NULL"))[0].n === "0");
  const outgoing = new Set<string>();
  for (;;) {
    const message = await broker.read(broker.events);
    if (!message) break;
    const event = JSON.parse(message.Body!);
    outgoing.add(event.eventId);
    await broker.remove(broker.events, message);
  }
  const published = await query("SELECT id FROM jungle.outbox_messages WHERE published_at IS NOT NULL");
  assert.deepEqual(outgoing, new Set(published.map(row => row.id)));

  const initialConsumerSeries = latestMetrics(consumer).processSeries;
  await consumer.close();
  const gated = await barrier("sqs-consumer", "consumer");
  consumer = gated.roleProcess;
  await consumer.state("ready");
  await broker.send(body("shutdown-delivery", wager("shutdown-bet")), walletId);
  await gated.arrived();
  assert.equal((await query("SELECT id FROM jungle.wager_transactions WHERE external_transaction_id = 'shutdown-bet'")).length, 0);
  assert.equal((await query("SELECT message_id FROM jungle.inbox_messages WHERE message_id = 'shutdown-delivery'")).length, 0);
  assert.equal((await query("SELECT id FROM jungle.outbox_messages WHERE published_at IS NULL")).length, 0);
  assert.equal(await broker.read(broker.events), undefined);
  assert.equal(Number((await broker.attrs(broker.source)).ApproximateNumberOfMessagesNotVisible), 1);
  consumer.signal();
  await consumer.state("draining");
  await gated.release();
  await consumer.close();
  await eventually("confirmed durable wager after consumer drain", () => persisted("shutdown-bet", "PROCESSED"));
  assert.equal((await query("SELECT disposition FROM jungle.inbox_messages WHERE message_id = 'shutdown-delivery'"))[0].disposition, "ACK");
  assert.equal(counter(latestMetrics(consumer), "commit_outcomes_unknown_total", { component: "sql" }), 1n);
  assert.equal(counter(latestMetrics(consumer), "wager_transitions_total"), 0n);
  assert.notEqual(latestMetrics(consumer).processSeries, initialConsumerSeries);
  assert.ok(latestMetrics(consumer).histograms.some((row: Record<string, any>) =>
    row.labels.component === "sql" && row.labels.outcome === "unknown" && row.count === "1"));
  const replacement = new Actor("sqs-consumer");
  consumer = replacement;
  const replacementReady = await replacement.state("ready");
  await oracleLedger(8_000n, 5);
  assert.equal((await query("SELECT count(*) AS n FROM jungle.wager_transactions WHERE status = 'FAILED'"))[0].n, "0");
  console.log("A03/A04/A05/A07 staged consumer commit, no precommit effect, drain, uncertainty and independent durable oracle verified");

  const pg = publisher.phaseObservations(publisherReady);
  const sqs = consumer.phaseObservations(replacementReady);
  const beforePgStop = consumer.logs.length;
  await setDependency("postgres", "stop");
  const pgOutage = publisher.logs.length;
  assert.ok(await eventually("readiness while only PostgreSQL is down", () => health("ready", 503)));
  assert.ok(await health("live", 200));
  const pgUnavailable = await eventually("PostgreSQL outage gauge",
    () => pg.snapshot(pgOutage, snapshot => snapshot.gauges.database === null), 30_000);
  phaseEvidence("postgres-outage", publisher, pgOutage, pgUnavailable, "database");
  const beforePgRestart = consumer.logs.length;
  await setDependency("postgres", "start");
  assert.ok(await eventually("PostgreSQL recovery", () => health("ready", 200), 20_000));
  const pgRecovery = publisher.logs.length;
  const consumerPgRecovery = consumer.logs.length;
  const pgAvailable = await eventually("PostgreSQL recovery gauge",
    () => pg.snapshot(pgRecovery, snapshot => !!snapshot.gauges.database), 30_000);
  phaseEvidence("postgres-recovered", publisher, pgRecovery, pgAvailable, "database");
  const dependencies = Promise.all([query("SELECT 1 AS reachable"), broker.attrs(broker.dlq)]);
  const consumerReady = await eventually("consumer ready after PostgreSQL recovery", async () => {
    const [rows, attributes] = await dependencies;
    assert.equal(rows[0].reachable, 1);
    assert.match(attributes.ApproximateNumberOfMessages ?? "", /^\d+$/);
    return sqs.postgresReady(beforePgStop, beforePgRestart, consumerPgRecovery);
  });
  phaseEvidence("consumer-ready-before-sqs-stop", consumer, beforePgStop, consumerReady.ready);
  phaseEvidence("consumer-sampled-after-postgres-recovery", consumer, consumerPgRecovery, consumerReady.snapshot, "broker");

  const beforeSqs = consumer.logs.length;
  await setDependency("localstack", "stop");
  const sqsOutage = consumer.logs.length;
  assert.ok(await eventually("readiness while only SQS is down", () => health("ready", 503)));
  assert.ok(await health("live", 200));
  const sqsUnavailable = await eventually("consumer state unavailable after SQS stop",
    () => sqs.transition(beforeSqs, "ready", "unavailable"));
  phaseEvidence("sqs-unavailable", consumer, beforeSqs, sqsUnavailable);
  const sqsOutageGauge = Math.max(sqsOutage, sqsUnavailable.index + 1);
  const sqsNull = await eventually("SQS outage gauge",
    () => sqs.snapshot(sqsOutageGauge, snapshot => snapshot.gauges.broker === null), 30_000);
  phaseEvidence("sqs-outage", consumer, sqsOutageGauge, sqsNull, "broker");
  const outageWager = await submit(wager("sqs-outage"));
  assert.equal(outageWager.status, 200);
  const publisherOutage = publisher.logs.length;
  await publisher.wait("send outcome during broker outage", line => line.event === "publisher" && line.outcome === "send-unknown",
    publisherOutage);
  const starting = new Actor("api");
  const listener = await starting.wait("listener address", line => line.event === "runtime_state" && line.state === "starting" && line.port);
  const startupHealth = await fetch("http://127.0.0.1:" + listener.port + "/health/ready");
  assert.equal(startupHealth.status, 503);
  await starting.close();
  const beforeSqsRestart = consumer.logs.length;
  await setDependency("localstack", "start");
  await eventually("local SQS service", async () => {
    const response = await fetch(endpoint + "/_localstack/health", { signal: AbortSignal.timeout(2_000) }).catch(() => undefined);
    return response?.ok && (await response.json()).services.sqs === "running";
  }, 25_000);
  await command(["bash", "scripts/local-runtime.sh", "provision"]);
  assert.ok(await eventually("SQS recovery", () => health("ready", 200), 20_000));
  const sqsReady = await eventually("consumer state ready after SQS restart",
    () => sqs.transition(beforeSqsRestart, "unavailable", "ready"));
  phaseEvidence("sqs-ready", consumer, beforeSqsRestart, sqsReady);
  const sqsRecovery = sqsReady.index + 1;
  const sqsAvailable = await eventually("SQS recovery gauge",
    () => sqs.snapshot(sqsRecovery, snapshot => snapshot.gauges.broker?.dlq_messages_visible === 0 ||
      snapshot.gauges.broker?.dlq_messages_visible > 0), 30_000);
  phaseEvidence("sqs-recovered", consumer, sqsRecovery, sqsAvailable, "broker");
  await metrics(publisher, snapshot => counter(snapshot, "retries_total", { component: "outbox", reason: "send_unconfirmed" }) >= 1n);
  console.log("A02 independent PostgreSQL and SQS loss/return and startup liveness/readiness verified");

  const drainLock = client();
  await drainLock.connect();
  try {
    await drainLock.query("BEGIN");
    await drainLock.query("SELECT id FROM jungle.wallets WHERE id = $1 FOR NO KEY UPDATE", [walletId]);
    const active = submit(wager("http-drain"));
    await eventually("observable PostgreSQL wait during HTTP request", async () => (await query(
      "SELECT pid FROM pg_stat_activity WHERE usename = current_user AND wait_event_type = 'Lock' AND query LIKE '%wallets%'")).length, 1_500);
    api.signal();
    await api.state("draining");
    assert.ok(await health("ready", 503));
    assert.ok(await health("live", 200));
    assert.equal((await submit(wager("after-drain"))).status, 503);
    await drainLock.query("COMMIT");
    assert.equal((await active).status, 200);
    await api.close();
  } finally {
    await drainLock.end();
  }
  api = new Actor("api");
  origin = "http://127.0.0.1:" + (await api.state("ready")).port;
  await oracleLedger(6_000n, 7);
  assert.equal((await query("SELECT id FROM jungle.wager_transactions WHERE external_transaction_id = 'after-drain'")).length, 0);

  const normalReconciliation = await request("/wallets/" + walletId + "/reconciliation", { method: "POST" });
  assert.equal((await normalReconciliation.json()).consistent, true);
  await query("UPDATE jungle.wallets SET balance_minor = balance_minor + 1 WHERE id = $1", [walletId]);
  const mismatch = await request("/wallets/" + walletId + "/reconciliation", { method: "POST" });
  assert.equal((await mismatch.json()).consistent, false);
  const [unchangedMismatch] = await query("SELECT balance_minor FROM jungle.wallets WHERE id = $1", [walletId]);
  assert.equal(unchangedMismatch.balance_minor, "6001");
  const mismatchMetrics = await metrics(api, snapshot => counter(snapshot, "reconciliation_mismatches_total") === 1n);
  assert.equal(counter(mismatchMetrics, "reconciliation_mismatches_total"), 1n);

  await reference.close();
  await eventually("drained prior outbox after broker recovery", async () =>
    (await query("SELECT count(*) AS n FROM jungle.outbox_messages WHERE published_at IS NULL"))[0].n === "0");
  await publisher.close();
  const fixture = await createPostgresPersistence(process.env.JUNGLE_DB_RUNTIME_URL, undefined, { pendingReferenceTtlMs: 50 });
  try {
    await fixture.financialEngine.execute(wager("gauge-expired", "REFUND", "missing-gauge-1"));
    await fixture.financialEngine.execute(wager("gauge-blocked", "REFUND", "missing-gauge-2"));
  } finally {
    await fixture.close();
  }
  const [expired] = await query("SELECT id FROM jungle.wager_transactions WHERE external_transaction_id = 'gauge-expired'");
  const [blocked] = await query("SELECT id FROM jungle.wager_transactions WHERE external_transaction_id = 'gauge-blocked'");
  await query(`UPDATE jungle.pending_reference_jobs SET next_attempt_at = date_trunc('milliseconds', clock_timestamp()) + interval '2 minutes'
    WHERE transaction_id = $1`, [expired.id]);
  await query(`UPDATE jungle.pending_reference_jobs SET blocked_at = date_trunc('milliseconds', clock_timestamp()),
    last_error_code = 'REFERENCE_STATE_MISMATCH' WHERE transaction_id = $1`, [blocked.id]);
  const [exhausted] = await query("SELECT id FROM jungle.outbox_messages WHERE aggregate_id = $1 AND published_at IS NULL", [blocked.id]);
  await query(`UPDATE jungle.outbox_messages SET attempts = 8, total_claims = 8,
    exhausted_at = date_trunc('milliseconds', clock_timestamp()), last_error_code = 'SEND_UNCONFIRMED' WHERE id = $1`, [exhausted.id]);
  // One observer publishes the still-active event. Its claim COMMIT is paused
  // after acknowledgement, so an independent connection can advance the fence.
  const stale = await barrier("outbox-publisher", "publisher");
  publisher = stale.roleProcess;
  await stale.arrived();
  const [changed] = await query(`UPDATE jungle.outbox_messages SET lease_token = gen_random_uuid()::text
    WHERE lease_token IS NOT NULL AND published_at IS NULL RETURNING id, lease_token`);
  assert.ok(changed?.id);
  await stale.release();
  await publisher.wait("stale fenced publisher", line => line.event === "lease_rejected" && line.eventId === changed.id);
  const staleMetrics = await metrics(publisher, snapshot => counter(snapshot, "stale_lease_rejections_total", { component: "outbox" }) === 1n &&
    snapshot.gauges.database?.reference_jobs_overdue === "1" && snapshot.gauges.database?.outbox_exhausted_messages === "1");
  assert.ok(staleMetrics.signals.includes("reference_blocked"));
  const [independent] = await query(`SELECT
    (SELECT count(*) FROM jungle.pending_reference_jobs WHERE completed_at IS NULL AND blocked_at IS NULL
      AND expires_at <= clock_timestamp() AND next_attempt_at > clock_timestamp()) AS overdue_future,
    (SELECT count(*) FROM jungle.outbox_messages WHERE published_at IS NULL AND exhausted_at IS NOT NULL) AS exhausted,
    (SELECT EXTRACT(EPOCH FROM clock_timestamp() - min(pending_since))::float8 FROM jungle.pending_reference_jobs
      WHERE completed_at IS NULL AND blocked_at IS NULL) AS reference_age,
    (SELECT EXTRACT(EPOCH FROM clock_timestamp() - min(enqueued_at))::float8 FROM jungle.outbox_messages
      WHERE published_at IS NULL) AS outbox_age`);
  assert.equal(independent.overdue_future, staleMetrics.gauges.database.reference_jobs_overdue);
  assert.equal(independent.exhausted, staleMetrics.gauges.database.outbox_exhausted_messages);
  assert.ok(Math.abs(independent.reference_age - staleMetrics.gauges.database.reference_jobs_oldest_pending_age_seconds) < 5);
  assert.ok(Math.abs(independent.outbox_age - staleMetrics.gauges.database.outbox_oldest_unpublished_age_seconds) < 5);
  const [durableFence] = await query("SELECT lease_token, published_at FROM jungle.outbox_messages WHERE id = $1", [changed.id]);
  assert.deepEqual(durableFence, { lease_token: changed.lease_token, published_at: null });
  console.log("A05/A06 exact C2, SQL retries, mismatch, poison, uncertainty, fenced update and independent shared-gauge oracles verified");

  for (const actor of [...actors]) actor.signal();
  await Promise.all([...actors].map(actor => actor.close()));
  for (const actor of allActors) {
    assert.equal(actor.raw.length, actor.logs.length, actor.role + " line format");
    for (const row of actor.logs) {
      assert.equal(row.role, actor.role);
      assert.match(row.processSeries, /^[0-9a-f-]{36}$/);
    }
    const output = actor.raw.join("\n");
    assert.doesNotMatch(output, /raw-poison-privacy-fixture|postgresql:\/\/|receiptHandle|receipt_handle|"amount"|stack.*Error/);
    assert.ok(!output.includes(process.env.JUNGLE_DB_RUNTIME_PASSWORD!));
    for (const histogram of latestMetrics(actor)?.histograms ?? []) {
      assert.ok(Number.isFinite(histogram.sum) && histogram.sum >= 0);
      let prior = 0n;
      for (const bucket of histogram.buckets) {
        const count = BigInt(bucket.count);
        assert.ok(count >= prior && count <= BigInt(histogram.count));
        prior = count;
      }
    }
  }
  console.log("A01–A07 local runtime acceptance completed");
} finally {
  broker.close();
  const remaining = [...actors];
  remaining.forEach(actor => actor.signal());
  const cleanup = await Promise.allSettled(remaining.map(actor => actor.close()));
  await rm(root, { recursive: true, force: true });
  assert.ok(cleanup.every(result => result.status === "fulfilled"), "owned actor cleanup");
}
