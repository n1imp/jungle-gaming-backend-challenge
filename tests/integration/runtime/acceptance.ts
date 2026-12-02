import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { createPostgresPersistence } from "../../../src/bootstrap/postgres";
import { validateWagerCommand } from "../../../src/financial/application/wager-command";
import { digest } from "../messaging/broker";
import { inspectWallet } from "../val001-oracle";
import {
  actors, allActors, Actor as OwnedActor, assertOutboxDurations, assertRuntimeEnvironment, assertStableBrokerDepth, brokerOracle, client,
  closeActors, diagnosticFailure, finishAcceptance, command, counter, counterDelta, durationDelta, eventually, findLockRetrySnapshot, latestMetrics, outboxTimings,
  diagnoseFocusedWait, focusedOutboxState, focusedOutboxTrace, query, setDependency,
  type AcceptanceStep, type OutboxTraceEntry, type RestartDelivery,
} from "./support";

let step: AcceptanceStep = "runtime-acceptance";
function checkpoint(next: AcceptanceStep): void {
  step = next;
  console.log("runtime diagnostic checkpoint", next);
}

class Actor extends OwnedActor {
  override async close(expected = 0): Promise<void> {
    try {
      await super.close(expected);
    } catch (reason) {
      // Observe the already-owned subprocess without modifying its wait, signal or ownership rules.
      const role = /^(api|sqs-consumer|reference-worker|outbox-publisher)$/.test(this.role) ? this.role : "unknown";
      const detail = reason instanceof assert.AssertionError ? {
        [this.role + " stderr"]: "stderr-nonempty",
        [this.role + " process exit"]: "unexpected-exit",
        [this.role + " interrupted process must exit"]: "interrupted-exit-timeout",
        [this.role + " restart signal"]: "unexpected-restart-signal",
      }[reason.message.split("\n", 1)[0]] ?? "assertion" : "close-rejected";
      const failure = this.closeDiagnostic(detail, reason);
      if (detail === "stderr-nonempty" && reason instanceof assert.AssertionError && typeof reason.actual === "string") {
        for (const line of reason.actual.split("\n")) {
          const prefix = `actor fixture diagnostic: pid=${this.pid} `;
          if (line.startsWith(prefix) &&
              /^(configuration|outbox-observation|receive|hold-ack|redelivery-ack|before-work|commit-barrier|runtime): (timeout|assertion|error|rejection)( code=(ERR_ASSERTION|ECONNREFUSED|ETIMEDOUT|55P03|57014))?( frame=tests\/integration\/runtime\/(acceptance|actor|support)\.ts:[0-9]{1,6})?$/.test(line.slice(prefix.length))) {
            console.error(line);
          }
          if (line.startsWith(`actor fixture cleanup: mode=outbox-timing pid=${this.pid} reason=`) &&
              /reason=(transaction-restore|send-restore|log-restore|flush-restore|duration-restore|journal-write)$/.test(line)) {
            const step = line.slice(line.lastIndexOf("=") + 1);
            console.error(`actor fixture cleanup: role=${role} pid=${this.pid} reason=${step}`);
          }
        }
      }
      console.error(failure.message);
      throw failure;
    }
  }
}

assertRuntimeEnvironment();

const correlationId = "imp7-correlation";
const playerId = "imp7-player";
const providerId = "imp7-provider";
const endpoint = process.env.JUNGLE_SQS_ENDPOINT!;
const root = await mkdtemp("/tmp/jungle-imp007-actors-");
const outboxTraceDir = join(root, "outbox-timing");
const outboxTraceFile = Bun.file(join(outboxTraceDir, "outbox-trace.json"));
let outboxTraceReported = false;
let focusedTimeout = false;
const broker = await brokerOracle(endpoint);
let origin: string;
let walletId: string;
let api: Actor;
let consumer: Actor;
let reference: Actor;
let publisher: Actor;

function wager(id: string, kind: "BET" | "REFUND" | "WIN" = "BET", referenceExternalTransactionId?: string) {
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
    timings: () => Bun.file(join(directory, "timings.json")).json() as Promise<{ lowerMs: number; upperMs: number }>,
  };
}

async function metrics(actor: Actor, check: (snapshot: ReturnType<typeof latestMetrics>) => boolean, since = 0) {
  return actor.wait("metrics snapshot", line => line.event === "metrics_snapshot" && check(line), since, 30_000);
}

async function brokerDepth() {
  const { ApproximateNumberOfMessages: depth } = await broker.attrs(broker.dlq);
  assert.match(depth ?? "", /^\d+$/);
  return Number(depth);
}

async function stableBrokerGauge(phase: string, actor: Actor, ready: ReturnType<typeof latestMetrics>, since = 0) {
  const before = await brokerDepth();
  const start = Math.max(since, actor.logs.length);
  const observations = actor.phaseObservations(ready);
  const snapshot = await eventually(phase + " fresh broker gauge", () => observations.snapshot(start, () => true), 30_000);
  const after = await brokerDepth();
  assertStableBrokerDepth(snapshot.line, before, after);
  phaseEvidence(phase, actor, start, snapshot, "broker");
  console.log("A06 independent DLQ depth", JSON.stringify({ phase, before, after, snapshotIndex: snapshot.index }));
  return snapshot.line;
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

async function finalRestartScenario() {
  checkpoint("restart-entry");
  const db = client();
  await db.connect();
  try {
    // The legacy runtime leaves an intentional mismatch in its own disposable fixture.
    const mismatch = await inspectWallet(db, walletId);
    assert.equal(mismatch.consistent, false);
    assert.equal(mismatch.stored, 6_001n);
    assert.equal(mismatch.calculated, 6_000n);
    assert.equal((await query("SELECT balance_minor FROM jungle.wallets WHERE id = $1", [walletId]))[0].balance_minor, "6001");
  } finally {
    await db.end();
  }

  checkpoint("restart-readiness");
  const directory = join(root, "val001-restart");
  await mkdir(directory);
  const beforeWork = { JUNGLE_RUNTIME_FIXTURE_BARRIER: directory, JUNGLE_RUNTIME_FIXTURE_MODE: "val001-before-work" };
  const before = {
    api: new Actor("api"),
    reference: new Actor("reference-worker", beforeWork, true),
    publisher: new Actor("outbox-publisher", beforeWork, true),
  };
  const [apiReady, referenceReady, publisherReady] = await Promise.all(Object.values(before).map(actor => actor.state("ready")));
  origin = "http://127.0.0.1:" + apiReady.port;
  assert.ok(await health("ready", 200));
  await Promise.all([before.reference, before.publisher].map(actor => {
    const marker = Bun.file(join(directory, actor.role));
    return eventually(actor.role + " ready before first claim", async () =>
      await marker.exists() && (await marker.text()) === String(actor.pid));
  }));

  const dlqBefore = await brokerDepth();
  assert.equal((await broker.attrs(broker.source)).VisibilityTimeout, "60");
  // The legacy fixture intentionally leaves SQL debt. Only its known event identities may share this broker observation.
  const legacyEvents = new Map((await query("SELECT id, payload FROM jungle.outbox_messages"))
    .map(row => [row.id as string, row.payload as unknown]));
  const player = "val001-restart-player";
  const opened = await request("/wallets", {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ playerId: player, initialBalance: { amount: "100.00", currency: "BRL" } }),
  });
  assert.equal(opened.status, 201);
  const { id } = await opened.json() as { id: string };
  assert.equal(typeof id, "string");
  const bet = { ...wager("val001-restart-bet"), walletId: id, playerId: player };
  const win = { ...wager("val001-restart-win", "WIN", bet.externalTransactionId), walletId: id, playerId: player,
    money: { amount: "15.00", currency: "BRL" } };
  const initialResponse = await submit(win);
  assert.equal(initialResponse.status, 202);
  const initial = await initialResponse.json();
  const pendingId: string = initial.transactionId;
  assert.equal(typeof pendingId, "string");
  assert.deepEqual(initial, { transactionId: pendingId, status: "PENDING_REFERENCE",
    balance: { amount: "100.00", currency: "BRL" }, idempotentReplay: false });

  const winMessage = "val001-restart-win-delivery";
  const betMessage = "val001-restart-bet-delivery";
  const winBody = body(winMessage, win);
  const betBody = body(betMessage, bet);
  const bodyHash = digest(winBody);
  const fixture = { JUNGLE_RUNTIME_FIXTURE_BARRIER: directory, JUNGLE_VAL001_BODY_HASH: bodyHash };
  const heldConsumer = new Actor("sqs-consumer", { ...fixture, JUNGLE_RUNTIME_FIXTURE_MODE: "val001-before-ack" }, true);
  const running = [before.api, heldConsumer, before.reference, before.publisher];
  const ready = [apiReady, await heldConsumer.state("ready"), referenceReady, publisherReady];
  assert.equal(new Set(running.map(actor => actor.pid)).size, 4);
  checkpoint("held-receive");
  const interruptDeadline = performance.now() + 25_000;
  const sentWin = await broker.send(winBody, id);
  assert.ok(sentWin.MessageId);
  function readDelivery(filename: string, actor: Actor, count: number) {
    return eventually(filename + " delivery evidence", async () => {
      const marker = Bun.file(join(directory, filename));
      if (!await marker.exists()) return;
      const row = await marker.json() as RestartDelivery;
      assert.ok(row.pid === actor.pid && row.queue === broker.source && row.messageId === sentWin.MessageId
        && row.bodyHash === bodyHash && /^[a-f0-9]{64}$/.test(row.receiptHash) && row.count === count,
      "Restart delivery identity, receipt and receive count must match");
      return row;
    });
  }
  const held = await readDelivery("before-ack", heldConsumer, 1);
  heldConsumer.observeHeldDelivery();
  const sentBet = await broker.send(betBody, id);
  assert.ok(sentBet.MessageId && sentWin.MessageId !== sentBet.MessageId);

  checkpoint("durable-checks");
  const inboxSql = `SELECT consumer_name, message_id, payload_hash, disposition, outcome_code, transaction_id,
      received_at::text, processed_at::text FROM jungle.inbox_messages
    WHERE message_id = ANY($1::text[]) OR transaction_id = ANY($2::text[]) ORDER BY message_id`;
  const jobSql = `SELECT j.transaction_id, j.pending_since::text, j.expires_at::text, j.attempts::text,
      j.completed_at, j.blocked_at, j.lease_token, j.lease_until
    FROM jungle.pending_reference_jobs j JOIN jungle.wager_transactions w ON w.id = j.transaction_id
    WHERE w.requested_wallet_id = $1`;
  const outboxSql = `SELECT id, event_type, payload, dedup_id, published_at, exhausted_at, lease_token, lease_until
    FROM jungle.outbox_messages WHERE aggregate_id = $1 OR payload #>> '{data,transactionId}' IN (
      SELECT id FROM jungle.wager_transactions WHERE requested_wallet_id = $1) ORDER BY id`;
  const inboxParams = [[winMessage, betMessage], [pendingId]];
  const [savedInbox, jobs, pendingOutbox, wagers] = await Promise.all([
    query(inboxSql, inboxParams), query(jobSql, [id]), query(outboxSql, [id]),
    query("SELECT kind, status, initial_result FROM jungle.wager_transactions WHERE requested_wallet_id = $1 ORDER BY kind", [id]),
  ]);
  assert.equal(savedInbox.length, 1);
  assert.equal(savedInbox[0].message_id, winMessage);
  assert.equal(savedInbox[0].transaction_id, pendingId);
  assert.equal(savedInbox[0].payload_hash, digest(winBody));
  assert.equal(savedInbox[0].disposition, "ACK");
  assert.equal(savedInbox[0].outcome_code, "PENDING_REFERENCE");
  assert.equal(jobs.length, 1);
  const [job] = jobs;
  assert.equal(job.transaction_id, pendingId);
  assert.ok(job.pending_since && job.expires_at);
  assert.equal(job.completed_at, null);
  assert.equal(job.blocked_at, null);
  assert.equal(job.attempts, "0");
  assert.equal(pendingOutbox.length, 3);
  assert.ok(pendingOutbox.every(row => row.published_at === null && row.lease_token === null));
  assert.deepEqual(wagers.map(row => [row.kind, row.status]), [["OPENING", "PROCESSED"], ["WIN", "PENDING_REFERENCE"]]);
  await eventually("source receipt still in flight at restart", async () =>
    (await broker.attrs(broker.source)).ApproximateNumberOfMessagesNotVisible === "1", 5_000);
  // The marker is only published from the irreversible hold path. Recheck it and the owned process at the kill.
  checkpoint("restart-interrupt");
  const active = await readDelivery("before-ack", heldConsumer, 1);
  assert.ok(active.receiptHash === held.receiptHash && performance.now() < interruptDeadline,
    "The original before-ACK barrier must still be held within its parent deadline");
  heldConsumer.interruptForRestart(active);
  for (const actor of running) actor.signal();
  await closeActors(running, "restart-interrupt");

  checkpoint("replacement-readiness");
  const replacements = running.map(actor => actor === heldConsumer
    ? new Actor(actor.role, { ...fixture, JUNGLE_RUNTIME_FIXTURE_MODE: "val001-redelivery" }, true)
    : new Actor(actor.role));
  const restartedConsumer = replacements[1];
  const restarted = await Promise.all(replacements.map(actor => actor.state("ready")));
  assert.equal(new Set(replacements.map(actor => actor.pid)).size, 4);
  restarted.forEach((line, index) => assert.notEqual(line.processSeries, ready[index].processSeries));
  origin = "http://127.0.0.1:" + restarted[0].port;
  assert.ok(await health("ready", 200));
  checkpoint("native-redelivery");
  await restartedConsumer.wait("native redelivery ACK for the committed inbox row", line =>
    line.event === "consumer" && line.outcome === "ack" && line.messageId === winMessage && line.attempt === 2, 0, 90_000);
  const redelivery = await readDelivery("redelivery-ack", restartedConsumer, 2);
  assert.ok(redelivery.receiptHash !== held.receiptHash, "Native redelivery must have a new receipt");
  assert.ok(restartedConsumer.logs.some(line => line.event === "duplicate" && line.messageId === winMessage));
  await restartedConsumer.wait("acknowledged the original queued BET", line =>
    line.event === "consumer" && line.outcome === "ack" && line.messageId === betMessage && line.attempt === 1);
  await eventually("pending WIN completed by the restarted worker", async () =>
    (await query(jobSql, [id]))[0]?.completed_at, 30_000);

  checkpoint("reconciliation");
  const replay = await submit(win);
  assert.equal(replay.status, 202);
  assert.deepEqual(await replay.json(), { ...initial, idempotentReplay: true });
  const get = await request("/wagering/transactions/" + pendingId);
  assert.equal(get.status, 200);
  const terminal = await get.json();
  assert.equal(terminal.transactionId, pendingId);
  assert.equal(terminal.status, "PROCESSED");
  assert.deepEqual(terminal.balance, { amount: "105.00", currency: "BRL" });
  const external = await request(`/providers/${win.providerId}/wagering/transactions/${win.externalTransactionId}`);
  assert.equal(external.status, 200);
  assert.deepEqual(await external.json(), terminal);

  const events = new Map<string, unknown>();
  let legacyDeliveries = 0;
  function isLegacyEvent(event: { eventId: string }) {
    if (!legacyEvents.has(event.eventId)) return false;
    assert.deepEqual(event, legacyEvents.get(event.eventId));
    legacyDeliveries++;
    return true;
  }
  const queueEmpty = (attributes: Awaited<ReturnType<typeof broker.attrs>>) =>
    (["ApproximateNumberOfMessages", "ApproximateNumberOfMessagesNotVisible", "ApproximateNumberOfMessagesDelayed"] as const)
      .every(key => attributes[key] === "0");
  await eventually("expected restart events delivered and scoped outbox published", async () => {
    const message = await broker.read(broker.events);
    if (message) {
      const event = JSON.parse(message.Body!);
      await broker.remove(broker.events, message);
      if (!isLegacyEvent(event)) {
        assert.ok(!events.has(event.eventId), "Duplicate broker event in restart fixture");
        events.set(event.eventId, event);
      }
      return false;
    }
    const outbox = await query(outboxSql, [id]);
    assert.ok(events.size <= 7, "Unexpected broker event count in restart fixture");
    return events.size === 7 && outbox.length === 7 && outbox.every(row => row.published_at);
  }, 30_000);

  async function reconcile() {
    const observer = client();
    await observer.connect();
    let durable: unknown;
    try {
      const wallet = await inspectWallet(observer, id, async snapshot => {
        const finalWagers = (await snapshot.query(`SELECT id, kind, status, provider_id, external_transaction_id,
          idempotency_key, initial_result, terminal_result, reference_transaction_id FROM jungle.wager_transactions
          WHERE requested_wallet_id = $1 ORDER BY kind`, [id])).rows;
        assert.deepEqual(finalWagers.map(row => [row.kind, row.status]), [
          ["BET", "PROCESSED"], ["OPENING", "PROCESSED"], ["WIN", "PROCESSED"],
        ]);
        const [finalBet, opening, finalWin] = finalWagers;
        for (const [row, input] of [[finalBet, bet], [finalWin, win]] as const) {
          assert.equal(row.provider_id, input.providerId);
          assert.equal(row.external_transaction_id, input.externalTransactionId);
          assert.equal(row.idempotency_key, input.idempotencyKey);
        }
        assert.equal(finalWin.id, pendingId);
        assert.equal(finalWin.reference_transaction_id, finalBet.id);
        assert.deepEqual(finalWin.initial_result, wagers[1].initial_result);
        assert.deepEqual(finalWin.terminal_result.balance, terminal.balance);

        const persistedInbox = (await snapshot.query(inboxSql, [[winMessage, betMessage], [pendingId, finalBet.id]])).rows;
        assert.equal(persistedInbox.length, 2);
        const [betInbox, winInbox] = persistedInbox;
        assert.deepEqual(winInbox, savedInbox[0]);
        assert.equal(winInbox.consumer_name, "wager-transaction-requested-v1");
        assert.deepEqual([betInbox.consumer_name, betInbox.message_id, betInbox.payload_hash, betInbox.disposition,
          betInbox.outcome_code, betInbox.transaction_id],
        [winInbox.consumer_name, betMessage, digest(betBody), "ACK", "PROCESSED", finalBet.id]);
        assert.ok(betInbox.processed_at && winInbox.processed_at);

        const completedJobs = (await snapshot.query(jobSql, [id])).rows;
        assert.equal(completedJobs.length, 1);
        const [completed] = completedJobs;
        assert.equal(completed.transaction_id, pendingId);
        assert.equal(completed.pending_since, job.pending_since);
        assert.equal(completed.expires_at, job.expires_at);
        assert.ok(completed.completed_at && BigInt(completed.attempts) > 0n);
        assert.deepEqual([completed.blocked_at, completed.lease_token, completed.lease_until], [null, null, null]);

        const published = (await snapshot.query(outboxSql, [id])).rows;
        assert.equal(published.length, 7);
        const processed = ["WagerTransactionProcessed", "WalletBalanceChanged"];
        for (const [transaction, types] of [[opening, processed], [finalBet, processed],
          [finalWin, [...processed, "WagerTransactionPendingReference"]]] as const) {
          assert.deepEqual(published.filter(row => row.payload.data.transactionId === transaction.id)
            .map(row => row.event_type).sort(), [...types].sort());
        }
        for (const row of published) {
          assert.ok(row.published_at);
          assert.deepEqual([row.exhausted_at, row.lease_token, row.lease_until], [null, null, null]);
          assert.equal(row.dedup_id, digest(row.id));
          assert.deepEqual(row.payload, events.get(row.id));
        }
        for (const row of pendingOutbox) assert.deepEqual(published.find(event => event.id === row.id)?.payload, row.payload);
        durable = { finalWagers, persistedInbox, completedJobs, published };
      });
      assert.deepEqual(wallet, { stored: 10_500n, calculated: 10_500n, consistent: true, version: 3n, transactions: 3,
        effects: [{ kind: "OPENING", direction: "CREDIT", amount: 10_000n, version: 1n },
          { kind: "BET", direction: "DEBIT", amount: 1_000n, version: 2n },
          { kind: "WIN", direction: "CREDIT", amount: 1_500n, version: 3n }] });
      assert.ok(durable);
      return { wallet, durable };
    } finally {
      await observer.end();
    }
  }
  checkpoint("restart-close");
  const beforeStop = await reconcile();
  for (const actor of replacements) actor.signal();
  await closeActors(replacements, "restart-close");

  // Direct deliveries are definitive. Approximate counts corroborate the bounded receive window.
  let postStopSamples = 0;
  for (let sample = 0; postStopSamples < 3 && sample < 12; sample++) {
    const [sourceMessage, eventMessage] = await Promise.all([broker.read(broker.source, 2), broker.read(broker.events, 2)]);
    if (eventMessage) {
      await broker.remove(broker.events, eventMessage);
      const event = JSON.parse(eventMessage.Body!);
      if (!isLegacyEvent(event)) {
        assert.fail(events.has(event.eventId) ? "Duplicate scoped broker event after role shutdown" :
          "Unexpected broker event after role shutdown");
      }
    }
    assert.ok(!sourceMessage, "Unexpected source broker delivery after role shutdown");
    const [source, outgoing] = await Promise.all([broker.attrs(broker.source), broker.attrs(broker.events)]);
    postStopSamples = !eventMessage && queueEmpty(source) && queueEmpty(outgoing) ? postStopSamples + 1 : 0;
  }
  assert.equal(postStopSamples, 3, "No stable post-stop sample of visible, in-flight and delayed queue depth");
  assert.equal(await brokerDepth(), dlqBefore);
  assert.deepEqual(await reconcile(), beforeStop, "Scoped durable reconciliation changed across role shutdown");
  console.log("VAL-001 E3/E6", JSON.stringify({ previous: running.map((actor, index) => ({
    role: actor.role, pid: actor.pid, series: ready[index].processSeries,
  })), restarted: replacements.map((actor, index) => ({
    role: actor.role, pid: actor.pid, series: restarted[index].processSeries,
  })), restartDelivery: { messageId: winMessage, countBefore: held.count, countAfter: redelivery.count,
    signal: "SIGKILL", newReceipt: true }, postStopSamples, legacyDeliveries,
  inbox: 2, outbox: events.size, referenceJobs: 1, walletVersion: 3, mismatchDetected: true }));
}

async function recoveryExamples() {
  const running = [new Actor("api"), new Actor("sqs-consumer"), new Actor("reference-worker"), new Actor("outbox-publisher")];
  const [listener] = await Promise.all(running.map(actor => actor.state("ready")));
  assert.equal(new Set(running.map(actor => actor.pid)).size, 4);
  origin = "http://127.0.0.1:" + listener.port;
  const read = async (path: string, status: number, init?: RequestInit) => {
    const response = await fetch(origin + path, { ...init, signal: AbortSignal.timeout(12_000) });
    assert.equal(response.status, status, path);
    return response.json();
  };
  for (const path of ["/health/live", "/health/ready"]) {
    const response = await read(path, 200);
    assert.deepEqual(response, { status: "ok", correlationId: response.correlationId });
    assert.match(response.correlationId, /^[0-9a-f-]{36}$/);
  }
  const money = (amount: string) => ({ amount, currency: "BRL" });
  const post = (path: string, status: number, body: unknown, key?: string) => read(path, status, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...(key && { "Idempotency-Key": key }) },
    body: JSON.stringify(body),
  });
  const opened = await post("/wallets", 201, { playerId: "player-1", initialBalance: money("100.00") });
  const id: string = opened.id;
  assert.ok(typeof id === "string" && id.length > 0);
  assert.deepEqual(opened, { id, playerId: "player-1", balance: money("100.00"), version: 1 });
  const bet = {
    providerId: "provider-a", externalTransactionId: "bet-1", playerId: "player-1", walletId: id,
    roundId: "round-1", gameId: "game-1", kind: "BET", money: money("25.00"),
  };
  const betPath = "/wagering/transactions";
  const first = await post(betPath, 200, bet, "provider-a:bet-1");
  assert.ok(typeof first.transactionId === "string" && first.transactionId.length > 0);
  assert.deepEqual(first, {
    transactionId: first.transactionId, status: "PROCESSED", balance: money("75.00"), idempotentReplay: false,
  });
  const walletPath = "/wallets/" + encodeURIComponent(id);
  const providerPath = "/providers/provider-a/wagering/transactions/";
  const envelope = {
    messageId: "msg-2", type: "WagerTransactionRequested", occurredAt: "2026-11-30T00:00:00.000Z",
    data: {
      providerId: "provider-a", externalTransactionId: "bet-2", idempotencyKey: "provider-a:bet-2",
      playerId: "player-1", walletId: id, roundId: "round-1", gameId: "game-1", kind: "BET", money: money("10.00"),
    },
  };
  const sourceBody = JSON.stringify(envelope);
  const group = "wallet:" + digest(id);
  const sent = await broker.send(sourceBody, id, group, digest(sourceBody));
  assert.ok(sent.MessageId && sent.SequenceNumber);
  const inboxRows = await eventually("documented SQS BET durable ACK", async () => {
    const rows = await query(`SELECT message_id, disposition, outcome_code, transaction_id, payload_hash, hash_version
      FROM jungle.inbox_messages WHERE message_id=$1`, [envelope.messageId]);
    return rows.length > 0 ? rows : undefined;
  });
  assert.equal(inboxRows.length, 1);
  const [inbox] = inboxRows;
  assert.deepEqual(inbox, {
    message_id: envelope.messageId, disposition: "ACK", outcome_code: "PROCESSED",
    transaction_id: inbox.transaction_id, payload_hash: digest(sourceBody), hash_version: 1,
  });
  assert.ok(inbox.transaction_id && inbox.transaction_id !== first.transactionId);

  assert.deepEqual(await post(betPath, 200, bet, "provider-a:bet-1"), { ...first, idempotentReplay: true });
  assert.deepEqual(await read(walletPath, 200), { id, playerId: "player-1", balance: money("65.00"), version: 3 });
  const ledger = await read(walletPath + "/ledger?limit=50", 200);
  assert.equal(ledger.walletId, id);
  assert.equal(ledger.highWaterVersion, 3);
  assert.equal(ledger.nextCursor, null);
  assert.deepEqual(ledger.entries.map((row: { walletVersion: number; direction: string; money: unknown }) =>
    [row.walletVersion, row.direction, row.money]), [[3, "DEBIT", money("10.00")], [2, "DEBIT", money("25.00")],
    [1, "CREDIT", money("100.00")]]);
  const firstRead = await read(betPath + "/" + encodeURIComponent(first.transactionId), 200);
  assert.equal(firstRead.transactionId, first.transactionId);
  assert.equal(firstRead.status, "PROCESSED");
  assert.deepEqual(firstRead.balance, money("75.00"));
  assert.deepEqual(await read(providerPath + "bet-1", 200), firstRead);
  const secondRead = await read(providerPath + "bet-2", 200);
  assert.equal(secondRead.transactionId, inbox.transaction_id);
  assert.equal(secondRead.status, "PROCESSED");
  assert.deepEqual(secondRead.balance, money("65.00"));
  assert.deepEqual(await read(walletPath + "/reconciliation", 200, { method: "POST" }), {
    walletId: id, storedBalance: money("65.00"), calculatedBalance: money("65.00"), difference: money("0.00"),
    consistent: true, checkedEntries: 3,
  });

  await eventually("all six example outbox events published", async () =>
    (await query("SELECT count(*) AS n FROM jungle.outbox_messages WHERE published_at IS NOT NULL"))[0].n === "6", 15_000);
  const observer = client();
  await observer.connect();
  async function snapshot() {
    const durable: Record<string, unknown> = {};
    const wallet = await inspectWallet(observer, id, async db => {
      for (const [name, sql] of Object.entries({
        wagers: "SELECT id, provider_id, external_transaction_id, status FROM jungle.wager_transactions ORDER BY id",
        inbox: "SELECT message_id, payload_hash, disposition, transaction_id FROM jungle.inbox_messages ORDER BY message_id",
        outbox: "SELECT id, aggregate_id, event_type, payload, destination, dedup_id, published_at FROM jungle.outbox_messages ORDER BY id",
        jobs: "SELECT transaction_id FROM jungle.pending_reference_jobs ORDER BY transaction_id",
      })) durable[name] = (await db.query(sql)).rows;
    });
    return { wallet, durable };
  }
  try {
    const before = await snapshot();
    assert.deepEqual(before.wallet, { stored: 6_500n, calculated: 6_500n, consistent: true, version: 3n, transactions: 3,
      effects: [{ kind: "OPENING", direction: "CREDIT", amount: 10_000n, version: 1n },
        { kind: "BET", direction: "DEBIT", amount: 2_500n, version: 2n },
        { kind: "BET", direction: "DEBIT", amount: 1_000n, version: 3n }] });
    assert.deepEqual(Object.fromEntries(Object.entries(before.durable).map(([table, rows]) =>
      [table, (rows as unknown[]).length])), { wagers: 3, inbox: 1, outbox: 6, jobs: 0 });
    assert.equal(await brokerDepth(), 0);
    const source = await eventually("valid control leaves source FIFO empty", async () => {
      const attrs = await broker.attrs(broker.source);
      const empty = attrs.ApproximateNumberOfMessages === "0" && attrs.ApproximateNumberOfMessagesNotVisible === "0" &&
        attrs.ApproximateNumberOfMessagesDelayed === "0";
      return empty ? attrs : undefined;
    });
    assert.equal(source.VisibilityTimeout, "60");
    assert.equal(source.ContentBasedDeduplication, "false");
    assert.equal(Number(JSON.parse(source.RedrivePolicy!).maxReceiveCount), 5);
    // Keep the valid BET fields and change only the provider within the command.
    // The fresh transport identity permits direct matching of the native DLQ body.
    const invalid = { ...envelope, messageId: "invalid-provider-message",
      data: { ...envelope.data, providerId: "provider/a" } };
    const invalidBody = JSON.stringify(invalid);
    const receipt = await broker.send(invalidBody, id, group, digest(invalidBody));
    assert.ok(receipt.MessageId && receipt.SequenceNumber);
    const dead = await eventually("invalid provider reaches native DLQ", () => broker.read(broker.dlq, 2), 35_000);
    assert.ok(dead.Body === invalidBody, "Unexpected DLQ body for invalid provider");
    await broker.remove(broker.dlq, dead);
    running.forEach(actor => actor.signal());
    await Promise.all(running.map(actor => actor.close()));
    const poison = running[1].logs.filter(line => line.event === "poison");
    assert.equal(poison.length, 5);
    assert.ok(poison.every(line => line.classification === "invalid_envelope"));
    for (const queue of [broker.source, broker.dlq]) {
      assert.equal(await broker.read(queue, 2), undefined);
      const facts = await broker.attrs(queue);
      assert.equal(facts.ApproximateNumberOfMessages, "0");
      assert.equal(facts.ApproximateNumberOfMessagesNotVisible, "0");
      assert.equal(facts.ApproximateNumberOfMessagesDelayed, "0");
    }
    assert.deepEqual(await snapshot(), before, "Invalid provider changed durable state");
    console.log("VAL-001 RECOVERY-EXAMPLES", JSON.stringify({
      httpRoutes: 9, bet1Minor: 7_500, bet2Minor: 6_500, checkedEntries: 3, replay: true,
      sourceBodySha256: digest(sourceBody), invalidBodySha256: digest(invalidBody), poisonAttempts: poison.length,
      nativeDlq: true, durableStateUnchanged: true, shutdown: running.map(actor => ({ role: actor.role, pid: actor.pid })),
    }));
  } finally {
    await observer.end();
  }
}

async function legacyRuntimeAcceptance() {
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
  await mkdir(outboxTraceDir);
  publisher = new Actor("outbox-publisher", {
    JUNGLE_RUNTIME_FIXTURE_BARRIER: outboxTraceDir, JUNGLE_RUNTIME_FIXTURE_MODE: "outbox-timing",
  }, true);
  publisher.observeFocusedMetrics();
  const [apiReady, initialConsumerReady, , publisherReady] = await Promise.all([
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
  const [initialApi, initialConsumer, initialReference, initialPublisher] = await Promise.all([
    metrics(api, () => true),
    stableBrokerGauge("dlq-empty", consumer, initialConsumerReady),
    metrics(reference, () => true),
    metrics(publisher, () => true),
  ]);
  assert.equal(initialConsumer.gauges.broker.dlq_messages_visible, 0);
  assert.deepEqual(initialPublisher.gauges.database, {
    outbox_oldest_unpublished_age_seconds: 0, outbox_exhausted_messages: "0", outboxDue: "0",
    reference_jobs_overdue: "0", reference_jobs_oldest_pending_age_seconds: 0, referenceBlocked: "0",
  });
  assert.equal(initialConsumer.gauges.database, undefined);
  assert.equal(initialPublisher.gauges.broker, undefined);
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
  const [job] = await query("SELECT completed_at, blocked_at, attempts FROM jungle.pending_reference_jobs WHERE transaction_id = $1", [pendingId]);
  assert.ok(job.completed_at);
  assert.equal(job.blocked_at, null);
  await oracleLedger(10_000n, 3);
  assert.equal((await submit({ ...bet, money: { amount: "11.00", currency: "BRL" } })).status, 409);
  assert.equal((await submit({ ...bet, idempotencyKey: "occupied-with-different-key" })).status, 409);
  assert.equal((await submit({ ...refund, idempotencyKey: bet.idempotencyKey })).status, 409);
  assert.equal((await submit({ ...bet, idempotencyKey: "" })).status, 400);
  const apiCounters = await metrics(api, () => true, api.logs.length);
  assert.equal(counterDelta(initialApi, apiCounters, "idempotency_conflicts_total"), 3n);
  assert.equal(counterDelta(initialApi, apiCounters, "idempotent_replays_total"), 1n);
  assert.equal(counterDelta(initialApi, apiCounters, "idempotent_replays_total", { transport: "HTTP" }), 1n);
  assert.equal(counterDelta(initialApi, apiCounters, "wager_transitions_total"), 2n);
  for (const origin of ["INTERNAL_OPENING", "EXTERNAL"]) {
    assert.equal(counterDelta(initialApi, apiCounters, "wager_transitions_total", { status: "PROCESSED", origin }), 1n);
  }
  for (const conflict of ["key_hash_mismatch", "external_identity_occupied", "crossed_key_identity"]) {
    assert.equal(counterDelta(initialApi, apiCounters, "idempotency_conflicts_total", { conflict, transport: "HTTP" }), 1n);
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
  assert.equal(counterDelta(apiCounters, repaired, "lock_conflicts_total", { sqlstate_class: "55P03" }), 1n);
  assert.equal(counterDelta(apiCounters, repaired, "retries_total"), 1n);

  const poison = '{"body":"raw-poison-privacy-fixture"}';
  await broker.send(poison, walletId, undefined, digest("malformed fixture"));
  await consumer.wait("invalid envelope", line => line.event === "poison" && line.classification === "invalid_envelope");
  const sourceAttributes = await broker.attrs(broker.source);
  const maxReceives = JSON.parse(sourceAttributes.RedrivePolicy!).maxReceiveCount;
  assert.equal(maxReceives, 5);
  await eventually("both poison fixtures reached native DLQ", async () => await brokerDepth() === 2, 35_000);
  const sourceAfterPoison = await broker.attrs(broker.source);
  assert.equal(sourceAfterPoison.ApproximateNumberOfMessages, "0");
  assert.equal(sourceAfterPoison.ApproximateNumberOfMessagesNotVisible, "0");
  const brokerSnapshot = await stableBrokerGauge("dlq-positive", consumer, initialConsumerReady);
  assert.equal(brokerSnapshot.gauges.broker.dlq_messages_visible, 2);
  assert.equal(counterDelta(initialConsumer, brokerSnapshot, "poison_messages_total"), BigInt(2 * maxReceives));
  for (const classification of ["invalid_envelope", "inbox_hash_mismatch"]) {
    assert.equal(counterDelta(initialConsumer, brokerSnapshot, "poison_messages_total", { classification }), BigInt(maxReceives));
  }
  assert.equal(counterDelta(initialConsumer, brokerSnapshot, "retries_total", { component: "delivery", reason: "redelivery" }),
    BigInt(2 * (maxReceives - 1)));
  assert.equal(counterDelta(initialConsumer, brokerSnapshot, "duplicate_messages_total", { classification: "duplicate" }), 1n);
  assert.equal(counterDelta(initialConsumer, brokerSnapshot, "idempotent_replays_total", { transport: "SQS" }), 1n);
  assert.equal(counterDelta(initialConsumer, brokerSnapshot, "wager_transitions_total"), 1n);
  assert.equal(counterDelta(initialConsumer, brokerSnapshot, "wager_transitions_total", { status: "PENDING_REFERENCE", origin: "EXTERNAL" }), 1n);
  const inboxRows = await query("SELECT message_id, payload_hash, disposition FROM jungle.inbox_messages ORDER BY message_id");
  assert.deepEqual(inboxRows.map(row => row.message_id), ["cross-transport", "refund-delivery"]);
  assert.equal(inboxRows[1].payload_hash, digest(refundMessage));
  assert.notEqual(inboxRows[1].payload_hash, digest(differingBytes));
  assert.equal(inboxRows[1].disposition, "ACK");
  for (const outcome of ["invalid", "dlq-eligible"]) {
    const receipts = consumer.logs.filter(row => row.event === "consumer" && row.outcome === outcome);
    assert.deepEqual(receipts.map(row => row.attempt), [1, 2, 3, 4, 5]);
    for (const receipt of receipts) {
      assert.equal(receipt.messageId, outcome === "invalid" ? undefined : "refund-delivery");
      assert.equal(receipt.walletId, outcome === "invalid" ? undefined : walletId);
    }
  }
  const referenceMetrics = await metrics(reference, snapshot => counter(snapshot, "wager_transitions_total", { status: "PROCESSED" }) === 1n);
  assert.equal(counter(referenceMetrics, "wager_transitions_total"), 1n);
  assert.equal(counterDelta(initialReference, referenceMetrics, "wager_transitions_total", { status: "PROCESSED", origin: "EXTERNAL" }), 1n);
  assert.equal(counterDelta(initialReference, referenceMetrics, "retries_total", { component: "reference", reason: "reference_recheck" }),
    BigInt(job.attempts) - 1n);
  console.log("A05 exact classified delivery counters", JSON.stringify({ poisonEach: maxReceives,
    deliveryRetries: 2 * (maxReceives - 1), duplicates: 1, sqsReplays: 1, referenceClaims: job.attempts }));

  await eventually("outbox marked", async () => (await query("SELECT count(*) AS n FROM jungle.outbox_messages WHERE published_at IS NULL"))[0].n === "0");
  const outgoing = new Set<string>();
  for (;;) {
    const message = await broker.read(broker.events);
    if (!message) break;
    const event = JSON.parse(message.Body!);
    assert.ok(!outgoing.has(event.eventId), "event published twice in the fixture");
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
  const gatedBefore = await metrics(consumer, () => true);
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
  const gatedAfter = latestMetrics(consumer);
  assert.equal(counterDelta(gatedBefore, gatedAfter, "commit_outcomes_unknown_total", { component: "sql" }), 1n);
  const unknown = durationDelta(gatedBefore, gatedAfter, "sql", "unknown");
  const timing = await gated.timings();
  assert.equal(unknown.count, 1n);
  assert.ok(unknown.sum * 1000 >= timing.lowerMs && unknown.sum * 1000 <= timing.upperMs);
  assert.equal(durationDelta(gatedBefore, gatedAfter, "delivery", "confirmed").count, 1n);
  assert.equal((await broker.attrs(broker.source)).ApproximateNumberOfMessagesNotVisible, "0");
  assert.equal(await brokerDepth(), 2);
  console.log("A05 SQL uncertainty duration", JSON.stringify({ count: String(unknown.count), sum: unknown.sum,
    buckets: unknown.buckets.map(String), ...timing }));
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

  step = "outbox-backlog-before-sqs-stop";
  const backlogBoundary = publisher.logs.length;
  await diagnoseFocusedWait(step, () => eventually("published backlog clear before sole SQS outage stimulus", async () =>
    (await query("SELECT count(*) AS n FROM jungle.outbox_messages WHERE published_at IS NULL"))[0].n === "0"), async () => {
    focusedTimeout = true;
    return { publisher: publisher.focusedPublisherState(backlogBoundary), outbox: await focusedOutboxState() };
  });
  step = "publisher-metrics-before-sqs-stop";
  const metricsBoundary = publisher.logs.length;
  const beforeOutagePublisher = await diagnoseFocusedWait(step, () => metrics(publisher, () => true, publisher.logs.length), async () => {
    focusedTimeout = true;
    return { publisher: publisher.focusedPublisherState(metricsBoundary) };
  });
  step = "runtime-acceptance";
  const beforeSqs = consumer.logs.length;
  await setDependency("localstack", "stop");
  const sqsOutage = consumer.logs.length;
  assert.ok(await eventually("readiness while only SQS is down", () => health("ready", 503)));
  assert.ok(await health("live", 200));
  await assert.rejects(broker.attrs(broker.dlq));
  const sqsUnavailable = await eventually("consumer state unavailable after SQS stop",
    () => sqs.transition(beforeSqs, "ready", "unavailable"));
  phaseEvidence("sqs-unavailable", consumer, beforeSqs, sqsUnavailable);
  const sqsOutageGauge = Math.max(sqsOutage, sqsUnavailable.index + 1);
  const sqsNull = await eventually("SQS outage gauge",
    () => sqs.snapshot(sqsOutageGauge, snapshot => snapshot.gauges.broker === null), 30_000);
  phaseEvidence("sqs-outage", consumer, sqsOutageGauge, sqsNull, "broker");
  const publisherOutage = publisher.logs.length;
  const outageWager = await submit(wager("sqs-outage"));
  assert.equal(outageWager.status, 200);
  const outageId = (await outageWager.json()).transactionId;
  const affectedOutbox = () => query(`SELECT id, attempts, total_claims, retry_generation, published_at FROM jungle.outbox_messages
    WHERE aggregate_id = $1 OR payload #>> '{data,transactionId}' = $1 ORDER BY id`, [outageId]);
  const pendingOutageEvents = await affectedOutbox();
  assert.equal(pendingOutageEvents.length, 2);
  assert.ok(pendingOutageEvents.every(row => row.published_at === null));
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
  await stableBrokerGauge("dlq-recovered", consumer, replacementReady, sqsRecovery);
  const durableOutage = await eventually("each outage outbox event marked", async () => {
    const rows = await affectedOutbox();
    return rows.every(row => row.published_at) && rows;
  }, 30_000);
  assert.ok(durableOutage);
  assert.deepEqual(durableOutage.map(row => row.id), pendingOutageEvents.map(row => row.id));
  assert.ok(durableOutage.every(row => row.attempts === row.total_claims && row.retry_generation === "0"));
  const outboxAdditionalClaims = durableOutage.reduce((sum, row) => sum + BigInt(row.total_claims) - 1n, 0n);
  assert.ok(outboxAdditionalClaims > 0n);
  const afterOutagePublisher = await metrics(publisher, () => true, publisher.logs.length);
  assert.equal(counterDelta(beforeOutagePublisher, afterOutagePublisher, "retries_total", { component: "outbox" }), outboxAdditionalClaims);
  assert.equal(counterDelta(beforeOutagePublisher, afterOutagePublisher, "retries_total",
    { component: "outbox", reason: "send_unconfirmed" }), outboxAdditionalClaims);
  const unknownOutbox = durationDelta(beforeOutagePublisher, afterOutagePublisher, "outbox", "unknown");
  const confirmedOutbox = durationDelta(beforeOutagePublisher, afterOutagePublisher, "outbox", "confirmed");
  assert.equal(unknownOutbox.count, outboxAdditionalClaims);
  assert.equal(confirmedOutbox.count, BigInt(durableOutage.length));
  assert.ok(outboxAdditionalClaims >= 2n, "the outage must exercise multiple unknown durations");
  console.log("A05 outbox outage and recovery", JSON.stringify({ attempts: durableOutage.map(row => row.attempts),
    unknown: { count: String(unknownOutbox.count), sum: unknownOutbox.sum, buckets: unknownOutbox.buckets.map(String) },
    confirmed: { count: String(confirmedOutbox.count), sum: confirmedOutbox.sum, buckets: confirmedOutbox.buckets.map(String) } }));
  console.log("A02 independent PostgreSQL and SQS loss/return and startup liveness/readiness verified");

  const drainBefore = await metrics(api, () => true, api.logs.length);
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
    assert.equal(counterDelta(drainBefore, latestMetrics(api), "lock_conflicts_total"), 0n);
    assert.equal(counterDelta(drainBefore, latestMetrics(api), "retries_total", { component: "sql" }), 0n);
    assert.equal(counterDelta(drainBefore, latestMetrics(api), "wager_transitions_total", { status: "PROCESSED" }), 1n);
  } finally {
    await drainLock.end();
  }
  api = new Actor("api");
  origin = "http://127.0.0.1:" + (await api.state("ready")).port;
  await oracleLedger(6_000n, 7);
  assert.equal((await query("SELECT id FROM jungle.wager_transactions WHERE external_transaction_id = 'after-drain'")).length, 0);

  const normalReconciliation = await request("/wallets/" + walletId + "/reconciliation", { method: "POST" });
  assert.equal((await normalReconciliation.json()).consistent, true);
  const reconciliationBefore = await metrics(api, () => true, api.logs.length);
  assert.equal(counter(reconciliationBefore, "reconciliation_mismatches_total"), 0n);
  const rejected = await submit({ ...wager("counter-rejected"), playerId: "imp7-different-player" });
  assert.equal(rejected.status, 422);
  const rejectedId = (await rejected.json()).transaction.transactionId;
  assert.equal(await persisted("counter-rejected", "REJECTED"), rejectedId);
  await oracleLedger(6_000n, 7);
  const rejectionMetrics = await metrics(api, () => true, api.logs.length);
  assert.equal(counterDelta(reconciliationBefore, rejectionMetrics, "wager_transitions_total"), 1n);
  assert.equal(counterDelta(reconciliationBefore, rejectionMetrics, "wager_transitions_total", { status: "REJECTED", origin: "EXTERNAL" }), 1n);
  await query("UPDATE jungle.wallets SET balance_minor = balance_minor + 1 WHERE id = $1", [walletId]);
  const mismatch = await request("/wallets/" + walletId + "/reconciliation", { method: "POST" });
  assert.equal((await mismatch.json()).consistent, false);
  const [unchangedMismatch] = await query("SELECT balance_minor FROM jungle.wallets WHERE id = $1", [walletId]);
  assert.equal(unchangedMismatch.balance_minor, "6001");
  const mismatchMetrics = await metrics(api, () => true, api.logs.length);
  assert.equal(counterDelta(reconciliationBefore, mismatchMetrics, "reconciliation_mismatches_total", { outcome: "mismatch" }), 1n);

  await reference.close();
  await eventually("drained prior outbox after broker recovery", async () =>
    (await query("SELECT count(*) AS n FROM jungle.outbox_messages WHERE published_at IS NULL"))[0].n === "0");
  await publisher.close();
  const journal: { pid: number; failed: boolean; snapshots: number[]; trace: OutboxTraceEntry[] } = await outboxTraceFile.json();
  console.log("A05 outbox source journal", JSON.stringify(journal));
  outboxTraceReported = true;
  assert.equal(journal.pid, publisher.pid);
  assert.equal(journal.failed, false);
  const publisherSnapshots = publisher.logs.filter(line => line.event === "metrics_snapshot");
  assert.equal(journal.snapshots.length, publisherSnapshots.length, "trace and stdout snapshot order");
  assert.ok(publisherSnapshots.every(line => line.processSeries === publisherReady.processSeries));
  const from = publisherSnapshots.indexOf(beforeOutagePublisher);
  const to = publisherSnapshots.indexOf(afterOutagePublisher);
  assert.ok(from >= 0 && to > from);
  const expectedAttempts = durableOutage.flatMap(row => {
    const attempts = Number(row.total_claims);
    assert.ok(Number.isSafeInteger(attempts) && attempts >= 1 && attempts <= 8);
    return Array.from({ length: attempts }, (_, index) => ({ id: row.id as string, attempt: index + 1,
      outcome: index + 1 === attempts ? "confirmed" as const : "unknown" as const }));
  });
  const sourceRange = [journal.snapshots[from], journal.snapshots[to]] as const;
  const outboxSeries = (snapshot: ReturnType<typeof latestMetrics>) =>
    snapshot.histograms.filter((row: { labels: { component: string } }) => row.labels.component === "outbox");
  console.log("A05 outbox source phase", JSON.stringify({ processSeries: publisherReady.processSeries, from, to,
    sourceRange, expectedAttempts, before: outboxSeries(beforeOutagePublisher), after: outboxSeries(afterOutagePublisher) }));
  const source = outboxTimings(journal.trace, { role: publisher.role, processSeries: publisherReady.processSeries }, ...sourceRange);
  const verified = assertOutboxDurations(beforeOutagePublisher, afterOutagePublisher, expectedAttempts, source);
  console.log("A05 independent outbox duration oracle", JSON.stringify(verified,
    (_, value: unknown) => typeof value === "bigint" ? value.toString() : value));
  const fixture = await createPostgresPersistence(process.env.JUNGLE_DB_RUNTIME_URL, undefined, { pendingReferenceTtlMs: 50 });
  let distinctJobId: string;
  try {
    await fixture.financialEngine.execute(wager("gauge-expired", "REFUND", "missing-gauge-1"));
    await fixture.financialEngine.execute(wager("gauge-blocked", "REFUND", "missing-gauge-2"));
    // The other jobs use normal creation. Construct one independent disposable job with a distinct creation time.
    const input = validateWagerCommand(wager("gauge-due-not-overdue", "REFUND", "missing-gauge-3"), { correlationId });
    const fixtureJob = await fixture.unitOfWork.run(async repositories => {
      const pendingSince = await repositories.databaseNow() - 60_000;
      const outcome = await fixture.financialEngine.runInUnitOfWork(input, {
        ...repositories, pendingReferences: { ...repositories.pendingReferences, create: async () => pendingSince },
      });
      assert.ok(outcome.outcome !== "conflict" && outcome.snapshot.status === "PENDING_REFERENCE");
      return { id: outcome.snapshot.transactionId, pendingSince };
    });
    distinctJobId = fixtureJob.id;
    await query(`INSERT INTO jungle.pending_reference_jobs (transaction_id, pending_since, expires_at, created_at, next_attempt_at)
      SELECT $1, to_timestamp($2::double precision / 1000), stamp + interval '2 minutes', stamp, stamp
      FROM (SELECT date_trunc('milliseconds', clock_timestamp()) AS stamp) AS origin`, [distinctJobId, fixtureJob.pendingSince]);
    await query(`UPDATE jungle.outbox_messages SET next_attempt_at = date_trunc('milliseconds', clock_timestamp()) + interval '2 minutes'
      WHERE aggregate_id = $1`, [distinctJobId]);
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
  assert.equal(counter(staleMetrics, "stale_lease_rejections_total"), 1n);
  assert.notEqual(staleMetrics.processSeries, afterOutagePublisher.processSeries);
  assert.ok(staleMetrics.signals.includes("reference_blocked"));
  const [independent] = await query(`SELECT
    (SELECT count(*) FROM jungle.pending_reference_jobs WHERE completed_at IS NULL AND blocked_at IS NULL
      AND expires_at <= clock_timestamp() AND next_attempt_at > clock_timestamp()) AS overdue_future,
    (SELECT count(*) FROM jungle.outbox_messages WHERE published_at IS NULL AND exhausted_at IS NOT NULL) AS exhausted,
    (SELECT count(*) FROM jungle.pending_reference_jobs WHERE completed_at IS NULL AND blocked_at IS NOT NULL) AS blocked,
    (SELECT count(*) FROM jungle.pending_reference_jobs WHERE transaction_id = $1 AND completed_at IS NULL AND blocked_at IS NULL
      AND next_attempt_at <= clock_timestamp() AND expires_at > clock_timestamp() AND pending_since < created_at) AS due_not_overdue,
    (SELECT EXTRACT(EPOCH FROM clock_timestamp() - min(pending_since))::float8 FROM jungle.pending_reference_jobs
      WHERE completed_at IS NULL AND blocked_at IS NULL) AS reference_age,
    (SELECT EXTRACT(EPOCH FROM clock_timestamp() - min(created_at))::float8 FROM jungle.pending_reference_jobs
      WHERE completed_at IS NULL AND blocked_at IS NULL) AS reference_creation_age,
    (SELECT EXTRACT(EPOCH FROM clock_timestamp() - min(enqueued_at))::float8 FROM jungle.outbox_messages
      WHERE published_at IS NULL) AS outbox_age`, [distinctJobId]);
  assert.equal(independent.overdue_future, staleMetrics.gauges.database.reference_jobs_overdue);
  assert.equal(independent.exhausted, staleMetrics.gauges.database.outbox_exhausted_messages);
  assert.equal(independent.blocked, staleMetrics.gauges.database.referenceBlocked);
  assert.equal(independent.due_not_overdue, "1");
  assert.ok(Math.abs(independent.reference_age - staleMetrics.gauges.database.reference_jobs_oldest_pending_age_seconds) < 5);
  assert.ok(staleMetrics.gauges.database.reference_jobs_oldest_pending_age_seconds > independent.reference_creation_age + 30);
  assert.ok(Math.abs(independent.outbox_age - staleMetrics.gauges.database.outbox_oldest_unpublished_age_seconds) < 5);
  const [durableFence] = await query("SELECT lease_token, published_at FROM jungle.outbox_messages WHERE id = $1", [changed.id]);
  assert.deepEqual(durableFence, { lease_token: changed.lease_token, published_at: null });
  for (;;) {
    const message = await broker.read(broker.events);
    if (!message) break;
    const { eventId } = JSON.parse(message.Body!);
    assert.notEqual(eventId, changed.id, "stale publisher leaked its event to the broker");
    await broker.remove(broker.events, message);
  }
  console.log("A05/A06 exact C2, SQL retries, mismatch, poison, uncertainty, fenced update and independent shared-gauge oracles verified");

  checkpoint("legacy-close");
  for (const actor of [...actors]) actor.signal();
  await closeActors([...actors], "legacy-close");
  if (process.env.JUNGLE_VAL001_FINAL_RUNTIME === "1") await finalRestartScenario();
}

await finishAcceptance(async () => {
  const examples = process.env.JUNGLE_VAL001_RECOVERY_EXAMPLES;
  if (examples === undefined) await legacyRuntimeAcceptance();
  else {
    assert.equal(examples, "1");
    assert.equal(process.env.JUNGLE_VAL001_FINAL_RUNTIME, undefined);
    await recoveryExamples();
  }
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
  if (examples === undefined) console.log("A01–A07 local runtime acceptance completed");
  else console.log("VAL-001 RECOVERY-EXAMPLES completed");
}, async () => {
  checkpoint("final-cleanup");
  const failures: Error[] = [];
  async function attempt(step: AcceptanceStep, effect: () => unknown) {
    try { await effect(); } catch (reason) { failures.push(diagnosticFailure(step, reason)); }
  }
  const remaining = [...actors];
  await attempt("broker-close", () => broker.close());
  await Promise.all(remaining.map(actor => attempt("actor-signal", () => actor.signal())));
  const cleanup = await Promise.allSettled(remaining.map(actor => actor.close()));
  for (const result of cleanup) if (result.status === "rejected") {
    failures.push(diagnosticFailure("final-cleanup", result.reason));
  }
  await attempt("outbox-journal", async () => {
    if (!outboxTraceReported && await outboxTraceFile.exists()) {
      const journal = await outboxTraceFile.json() as { pid: number; failed: boolean; snapshots: unknown[]; trace: OutboxTraceEntry[] };
      console.log("A05 outbox source journal summary", JSON.stringify({
        pid: Number.isSafeInteger(journal.pid) ? journal.pid : null, failed: journal.failed === true,
        snapshots: journal.snapshots.length, entries: journal.trace.length,
      }));
      if (focusedTimeout) {
        try {
          console.log("runtime focused publisher trace", JSON.stringify(focusedOutboxTrace(journal.trace)));
        } catch { /* The existing summary remains available if the trace cannot be projected. */ }
      }
    }
  });
  await attempt("actor-directory-removal", () => rm(root, { recursive: true, force: true }));
  return failures;
}, () => step);
