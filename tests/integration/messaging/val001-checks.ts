import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Database } from "bun:sqlite";
import type { Client } from "pg";
import type { Message } from "@aws-sdk/client-sqs";
import { createPostgresPersistence } from "../../../src/bootstrap/postgres";
import { InboxConsumer } from "../../../src/messaging/application/inbox-consumer";
import { decodeWagerDelivery } from "../../../src/messaging/application/wager-delivery";
import { inspectWallet } from "../val001-oracle";
import { digest } from "./broker";
import { command, envelope, fixtureWallet, inboxFacts, until, type Broker, type TestProcesses } from "./support";

type Worker = ReturnType<TestProcesses["spawn"]>;
const credited = {
  stored: 100n, calculated: 100n, consistent: true, version: 2n, transactions: 1,
  effects: [{ kind: "WIN", direction: "CREDIT", amount: 100n, version: 2n }],
};

async function assertDrained(broker: Broker) {
  for (const url of [broker.source, broker.dlq]) {
    assert.equal(await broker.read(url, 2), undefined);
    const facts = await broker.attrs(url);
    assert.equal(facts.ApproximateNumberOfMessages, "0");
    assert.equal(facts.ApproximateNumberOfMessagesNotVisible, "0");
  }
}

async function heldBackend(processes: TestProcesses, worker: Worker) {
  await processes.seen(worker, "val-before-commit");
  const pid = worker.messages.find(message => /^val-backend:[1-9][0-9]*$/.test(message));
  assert.ok(pid, "Expected PostgreSQL PID reported through transaction boundary");
  return Number(pid.slice("val-backend:".length));
}

export async function valConsumers(db: Client, broker: Broker, processes: TestProcesses) {
  const wallets = ["val-process-a", "val-process-b", "val-process-c"];
  for (const wallet of wallets) await fixtureWallet(db, wallet);
  const deliveries = wallets.map(wallet => envelope(command(wallet)));
  const workers = wallets.map(() => processes.spawn("consumer-val-overlap"));
  await Promise.all(workers.map(worker => processes.seen(worker, "ready", 15_000)));
  for (const delivery of deliveries) await broker.send(JSON.stringify(delivery), delivery.data.walletId);
  const pids = await Promise.all(workers.map(worker => heldBackend(processes, worker)));
  assert.equal(new Set(workers.map(worker => worker.child.pid)).size, 3);
  assert.equal(new Set(pids).size, 3);
  const { rows } = await db.query<{ pid: number; state: string; open: boolean }>(`
    SELECT pid, state, xact_start IS NOT NULL AS open FROM pg_stat_activity WHERE pid=ANY($1::int[])
  `, [pids]);
  assert.equal(rows.length, 3);
  assert.ok(rows.every(row => row.state === "idle in transaction" && row.open));
  console.log("VAL-001 three overlapping active transactions", JSON.stringify(
    workers.map((worker, index) => ({ actor: worker.child.pid, backend: pids[index] }))));
  for (const delivery of deliveries) assert.equal(await inboxFacts(db, delivery.messageId), undefined);
  for (const worker of workers) worker.child.send("val-before-commit");
  await Promise.all(workers.map(worker => processes.seen(worker, "ack")));
  await Promise.all(workers.map(worker => processes.terminate(worker, "SIGTERM")));
  for (const delivery of deliveries) {
    assert.equal((await inboxFacts(db, delivery.messageId)).disposition, "ACK");
    assert.deepEqual(await inspectWallet(db, delivery.data.walletId), credited);
  }

  const sharedWallet = "val-process-shared";
  await fixtureWallet(db, sharedWallet);
  const input = command(sharedWallet);
  const first = envelope(input);
  const repeated = envelope(input); // Distinct transport identities; the financial identity stays identical.
  const firstWorker = processes.spawn("consumer-val-overlap");
  await processes.seen(firstWorker, "ready", 15_000);
  await broker.send(JSON.stringify(first), sharedWallet);
  const firstPid = await heldBackend(processes, firstWorker);
  const nextWorker = processes.spawn("consumer");
  await processes.seen(nextWorker, "ready", 15_000);
  // Send on a different FIFO group to exercise the database rather than broker serialization.
  // Only the second worker can receive while the first is held.
  await broker.send(JSON.stringify(repeated), sharedWallet, "val-distinct:" + digest(sharedWallet));
  const waiter = await until(async () => (await db.query<{ pid: number }>(`
    SELECT pid FROM pg_stat_activity WHERE $1=ANY(pg_blocking_pids(pid))
      AND wait_event_type='Lock' AND lower(query) LIKE '%insert into "jungle"."wager_transactions"%'
  `, [firstPid])).rows[0], 1800, "same financial identity waits across FIFO groups");
  console.log("VAL-001 shared identity wait", firstWorker.child.pid, firstPid, nextWorker.child.pid, waiter.pid);
  firstWorker.child.send("val-before-commit");
  await Promise.all([processes.seen(firstWorker, "ack"), processes.seen(nextWorker, "ack")]);
  await Promise.all([processes.terminate(firstWorker, "SIGTERM"), processes.terminate(nextWorker, "SIGTERM")]);
  const a = await inboxFacts(db, first.messageId);
  const b = await inboxFacts(db, repeated.messageId);
  assert.equal(a.disposition, "ACK");
  assert.equal(b.disposition, "ACK");
  assert.equal(a.outcome_code, "PROCESSED");
  assert.equal(b.outcome_code, "PROCESSED");
  assert.ok(a.transaction_id);
  assert.equal(a.transaction_id, b.transaction_id);
  assert.deepEqual(await inspectWallet(db, sharedWallet), credited);
  await assertDrained(broker);
}

function probeEventStore(file: string) {
  const db = new Database(file);
  db.exec("CREATE TABLE IF NOT EXISTS seen (consumer TEXT, id TEXT, body TEXT, PRIMARY KEY(consumer,id))");
  db.exec("CREATE TABLE IF NOT EXISTS effects (id TEXT PRIMARY KEY)");
  return {
    apply(body: string) {
      return db.transaction(() => {
        const { eventId } = JSON.parse(body) as { eventId: string };
        assert.ok(eventId);
        const seen = db.query<{ body: string }, [string, string]>(
          "SELECT body FROM seen WHERE consumer=? AND id=?").get("val001", eventId);
        if (seen) {
          assert.ok(seen.body === body, "Event body changed across deliveries");
          return false;
        }
        db.query("INSERT INTO seen VALUES (?,?,?)").run("val001", eventId, body);
        db.query("INSERT INTO effects VALUES (?)").run(eventId);
        return true;
      })();
    },
    count: () => db.query<{ n: number }, []>("SELECT count(*) AS n FROM effects").get()?.n,
    close: () => db.close(),
  };
}

export async function valDedupWindow(db: Client, broker: Broker) {
  const persistence = await createPostgresPersistence();
  try {
    const wallet = "val-window-wallet";
    await fixtureWallet(db, wallet);
    const input = envelope(command(wallet));
    const sourceBody = JSON.stringify(input);
    const group = "wallet:" + digest(wallet);
    const inbox = new InboxConsumer(persistence.unitOfWork, persistence.financialEngine);
    const consume = async (message: Message) => {
      assert.ok(message.Body);
      assert.equal(await inbox.consume(decodeWagerDelivery(message.Body), performance.now() + 10_000,
        AbortSignal.timeout(10_000)), "ACK");
      await broker.remove(broker.source, message);
    };

    async function send(url: string, body: string, dedup: string, step: string) {
      const before = performance.now();
      const result = await broker.sendTo(url, body, group, dedup);
      const accepted = performance.now();
      assert.ok(result.MessageId && result.SequenceNumber);
      console.log(JSON.stringify({ phase: "VAL-DEDUP-WINDOW", step, queue: url === broker.source ? "source" : "events",
        before, accepted, dedup, bodySha256: digest(body), messageSha256: digest(result.MessageId) }));
      return { before, accepted, id: result.MessageId };
    }

    async function receive(url: string, body: string, dedup: string, expected: string, differentFrom?: Message) {
      const entry = await until(() => broker.read(url, 2), 9000, "VAL-001 actual broker delivery");
      assert.ok(entry.Body === body, "Broker body differs from original immutable bytes");
      assert.equal(entry.Attributes?.MessageGroupId, group);
      assert.equal(entry.Attributes?.MessageDeduplicationId, dedup);
      assert.equal(entry.Attributes?.ApproximateReceiveCount, "1");
      assert.equal(entry.MessageId, expected);
      assert.ok(entry.ReceiptHandle);
      if (differentFrom) {
        assert.notEqual(entry.MessageId, differentFrom.MessageId);
        assert.notEqual(entry.ReceiptHandle, differentFrom.ReceiptHandle);
      }
      console.log(JSON.stringify({ phase: "VAL-DEDUP-WINDOW", receive: performance.now(), dedup,
        count: entry.Attributes.ApproximateReceiveCount, messageSha256: digest(expected) }));
      return entry;
    }

    const sourceId = digest(sourceBody);
    const source = await send(broker.source, sourceBody, sourceId, "original");
    const firstSource = await receive(broker.source, sourceBody, sourceId, source.id);
    await consume(firstSource);
    const saved = await inboxFacts(db, input.messageId);
    assert.equal(saved.disposition, "ACK");
    assert.equal(saved.payload_hash, sourceId);
    assert.equal(saved.outcome_code, "PROCESSED");
    const transactionId: unknown = saved.transaction_id;
    assert.ok(typeof transactionId === "string" && transactionId.length > 0);
    assert.notEqual(transactionId, wallet);
    const processedType = "WagerTransactionProcessed";
    const readOutbox = async () => (await db.query<{
      id: string; aggregate_id: string; event_type: string; processed: boolean; destination: string;
      dedup_id: string; message_group_id: string;
      payload: {
        eventId: string; eventType: string; aggregateId: string; causationId: string;
        correlationId: string; version: number; data: Record<string, unknown>;
      };
    }>(`
      SELECT id, aggregate_id, event_type, event_type=$2 AS processed, payload, destination, dedup_id, message_group_id
      FROM jungle.outbox_messages
      WHERE payload #>> '{data,transactionId}'=$1 OR aggregate_id=$3 OR payload->>'causationId'=$4
      ORDER BY event_type, id
    `, [transactionId, processedType, wallet, input.messageId])).rows;
    const outbox = await readOutbox();
    assert.deepEqual(outbox.map(row => row.event_type), [processedType, "WalletBalanceChanged"]);
    assert.equal(new Set(outbox.map(row => row.id)).size, 2);
    for (const row of outbox) {
      assert.ok(row.id);
      assert.equal(row.aggregate_id, wallet);
      assert.equal(row.payload.aggregateId, wallet);
      assert.equal(row.payload.data.walletId, wallet);
      assert.equal(row.payload.data.transactionId, transactionId);
      assert.equal(row.payload.eventType, row.event_type);
      assert.equal(row.payload.eventId, row.id);
      assert.equal(row.payload.causationId, input.messageId);
      assert.match(row.payload.correlationId, /^[0-9a-f-]{36}$/);
      assert.equal(row.payload.version, 1);
      assert.equal(row.destination, "wager-events.fifo");
      assert.equal(row.dedup_id, digest(row.id));
      assert.equal(row.message_group_id, group);
    }
    const [event, ...duplicates] = outbox.filter(row => row.processed);
    assert.ok(event && duplicates.length === 0, "Expected exactly one processed event");
    const { idempotencyKey: _key, ...expectedData } = input.data;
    assert.deepEqual(event.payload.data, { ...expectedData, transactionId, origin: "EXTERNAL", status: "PROCESSED" });
    const eventBody = JSON.stringify(event.payload);
    const eventId = digest(event.id);
    const eventSend = await send(broker.events, eventBody, eventId, "original");
    const firstEvent = await receive(broker.events, eventBody, eventId, eventSend.id);
    const path = await mkdtemp(join(tmpdir(), "jungle-val001-downstream-"));
    try {
      const file = join(path, "dedup.sqlite");
      const downstream = probeEventStore(file);
      try {
        assert.equal(downstream.apply(firstEvent.Body!), true);
        assert.equal(downstream.count(), 1);
      } finally { downstream.close(); }
      await broker.remove(broker.events, firstEvent);

      const within = await Promise.all([
        send(broker.source, sourceBody, sourceId, "within-window"),
        send(broker.events, eventBody, eventId, "within-window"),
      ]);
      const originals = [source, eventSend];
      for (const [index, attempt] of within.entries()) {
        assert.ok(attempt.accepted - originals[index].before < 300_000);
      }
      for (let observation = 0; observation < 3; observation++) {
        const reads = await Promise.all([broker.read(broker.source, 2), broker.read(broker.events, 2)]);
        assert.ok(reads.every(entry => entry === undefined), "Unexpected broker delivery within dedup window");
      }
      const after = Math.max(source.accepted, eventSend.accepted) + 300_001;
      while (performance.now() < after) await Bun.sleep(Math.ceil(after - performance.now()));
      const [sourceAgain, eventAgain] = await Promise.all([
        send(broker.source, sourceBody, sourceId, "beyond-window"),
        send(broker.events, eventBody, eventId, "beyond-window"),
      ]);
      assert.ok(sourceAgain.before - source.accepted > 300_000);
      assert.ok(eventAgain.before - eventSend.accepted > 300_000);
      const repeatedSource = await receive(broker.source, sourceBody, sourceId, sourceAgain.id, firstSource);
      const repeatedEvent = await receive(broker.events, eventBody, eventId, eventAgain.id, firstEvent);
      await consume(repeatedSource);
      assert.deepEqual(await inboxFacts(db, input.messageId), saved);
      assert.deepEqual(await readOutbox(), outbox, "Source replay changed outbox identities, routing or event bytes");
      assert.deepEqual(await inspectWallet(db, wallet), credited);
      const reopened = probeEventStore(file);
      try {
        assert.equal(reopened.apply(repeatedEvent.Body!), false);
        assert.equal(reopened.count(), 1);
      } finally { reopened.close(); }
      await broker.remove(broker.events, repeatedEvent);
      assert.equal(await broker.read(broker.events, 2), undefined);
      await assertDrained(broker);
    } finally { await rm(path, { recursive: true, force: true }); }
  } finally { await persistence.close(); }
}
