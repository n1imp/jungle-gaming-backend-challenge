import assert from "node:assert/strict";
import type { Client } from "pg";
import { startFinancialHttp } from "../../../src/bootstrap/http";
import { createPostgresPersistence } from "../../../src/bootstrap/postgres";
import { InboxConsumer } from "../../../src/messaging/application/inbox-consumer";
import { decodeWagerDelivery } from "../../../src/messaging/application/wager-delivery";
import { digest } from "./broker";
import {
  afterWin, command, envelope, fixtureWallet, inboxFacts, TestProcesses, until, walletFacts, zero, type Broker,
} from "./support";

export async function naturalRedelivery(db: Client, broker: Broker) {
  const wallet = "tech-d01-wallet";
  await fixtureWallet(db, wallet);
  const message = envelope(command(wallet, "tech-d01-command"), "tech-d01-message");
  const body = JSON.stringify(message);
  const { MessageId } = await broker.send(body, wallet);
  const first = await until(() => broker.read(broker.source), 5_000, "first source receipt");
  assert.ok(first.ReceiptHandle);
  assert.ok(first.Body === body);
  assert.ok(first.MessageId === MessageId && MessageId !== message.messageId);
  assert.equal(first.Attributes?.ApproximateReceiveCount, "1");
  const firstAt = performance.now();
  const persistence = await createPostgresPersistence();
  try {
    const consumer = new InboxConsumer(persistence.unitOfWork, persistence.financialEngine);
    const apply = (bytes: string) => consumer.consume(decodeWagerDelivery(bytes), performance.now() + 30_000, new AbortController().signal);
    assert.equal(await apply(body), "ACK");
    const committed = await inboxFacts(db, message.messageId);
    assert.equal(committed.disposition, "ACK");
    assert.equal(committed.payload_hash, digest(body));
    assert.deepEqual(await walletFacts(db, wallet), afterWin);

    await Bun.sleep(Math.max(0, 20_000 - (performance.now() - firstAt)));
    const extension = await broker.extend(broker.source, first.ReceiptHandle, 60);
    assert.equal(extension.$metadata.httpStatusCode, 200);
    const extendedAt = performance.now();
    const wallAt = Date.now();
    console.log("TECH-D01 extension accepted, ms from receipt", Math.round(extendedAt - firstAt));

    await Bun.sleep(Math.max(0, 62_000 - (performance.now() - firstAt)));
    const hidden = await broker.attrs(broker.source);
    assert.equal(hidden.ApproximateNumberOfMessagesNotVisible, "1");
    assert.ok(await broker.read(broker.source) === undefined, "source message still hidden past original deadline");
    console.log("TECH-D01 still hidden, ms from receipt", Math.round(performance.now() - firstAt));

    await Bun.sleep(Math.max(0, 62_000 - (performance.now() - extendedAt)));
    let next;
    let polls = 0;
    while (!next && performance.now() - extendedAt < 120_000) {
      const counts = await broker.attrs(broker.source);
      polls++;
      if (polls === 1 || polls % 10 === 0 || counts.ApproximateNumberOfMessages === "1") {
        console.log(JSON.stringify({
          gate: "TECH-D01", poll: polls, available: counts.ApproximateNumberOfMessages,
          inFlight: counts.ApproximateNumberOfMessagesNotVisible,
          elapsedMs: Math.round(performance.now() - extendedAt), wallMs: Date.now() - wallAt,
        }));
      }
      next = await broker.read(broker.source, 5);
      if (!next) await Bun.sleep(1_000);
    }
    assert.ok(next, "source natural expiry after extension not observed");
    assert.equal(next.Attributes?.ApproximateReceiveCount, "2");
    assert.ok(next.ReceiptHandle && next.ReceiptHandle !== first.ReceiptHandle, "new receipt");
    assert.ok(next.Body === body && next.MessageId === MessageId, "same body and broker MessageId");
    assert.equal(await apply(next.Body!), "ACK");
    assert.deepEqual(await walletFacts(db, wallet), afterWin);
    assert.deepEqual(await inboxFacts(db, message.messageId), committed);
    await broker.remove(broker.source, next);
    console.log(JSON.stringify({
      gate: "TECH-D01", queue: "wager-transactions.fifo", extension: 60,
      redeliveryMs: Math.round(performance.now() - extendedAt), wallMs: Date.now() - wallAt,
      identicalBody: true, changedReceipt: true, receiveCount: 2, duplicateEffects: 0,
    }));
  } finally { await persistence.close(); }
}

export async function rollbackAndUncertainty(db: Client, broker: Broker) {
  const wallet = "rollback-inbox-wallet";
  await fixtureWallet(db, wallet);
  const message = envelope(command(wallet, "rollback-inbox-command"));
  const body = JSON.stringify(message);
  await broker.send(body, wallet);
  const received = await until(() => broker.read(broker.source), 5_000, "rollback fixture delivery");
  assert.ok(received.Body === body);

  let interrupted = false;
  const stopStarting = new AbortController();
  const rolledBack = await createPostgresPersistence(undefined, async (verb, finish, pid) => {
    if (verb === "COMMIT" && !interrupted) {
      interrupted = true;
      assert.deepEqual(await walletFacts(db, wallet), zero);
      assert.equal(await inboxFacts(db, message.messageId), undefined);
      stopStarting.abort();
      // Terminate this context only. The server never receives COMMIT.
      const { rows } = await db.query("SELECT pg_terminate_backend($1) AS terminated", [pid]);
      assert.equal(rows[0].terminated, true);
      throw new Error("Controlled backend termination before COMMIT");
    }
    await finish();
  });
  try {
    const result = await new InboxConsumer(rolledBack.unitOfWork, rolledBack.financialEngine)
      .consume(decodeWagerDelivery(body), performance.now() + 30_000, stopStarting.signal);
    assert.equal(result, "RETRY");
    assert.equal(interrupted, true);
    assert.equal(await inboxFacts(db, message.messageId), undefined);
    assert.deepEqual(await walletFacts(db, wallet), zero);
  } finally { await rolledBack.close(); }

  let lostCommitAck = false;
  const uncertain = await createPostgresPersistence(undefined, async (verb, finish) => {
    await finish();
    if (verb === "COMMIT" && !lostCommitAck) {
      lostCommitAck = true;
      throw new Error("Controlled loss after real COMMIT");
    }
  });
  try {
    const result = await new InboxConsumer(uncertain.unitOfWork, uncertain.financialEngine)
      .consume(decodeWagerDelivery(body), performance.now() + 30_000, new AbortController().signal);
    assert.equal(lostCommitAck, true);
    assert.equal(result, "ACK");
    assert.deepEqual(await walletFacts(db, wallet), afterWin);
    assert.equal((await inboxFacts(db, message.messageId)).payload_hash, digest(body));
    await broker.remove(broker.source, received);
  } finally { await uncertain.close(); }
}

export async function ownedConsumers(db: Client, broker: Broker, processes: TestProcesses) {
  const firstWallet = "consumer-crash-wallet";
  const otherWallet = "parallel-consumer-wallet";
  await fixtureWallet(db, firstWallet);
  await fixtureWallet(db, otherWallet);
  await db.query(`UPDATE jungle.outbox_messages SET next_attempt_at=
    date_trunc('milliseconds', clock_timestamp()) + interval '1 day' WHERE published_at IS NULL`);
  const crashed = processes.spawn("consumer-crash");
  const publisher = processes.spawn("publisher");
  const parallel = processes.spawn("consumer-paused");
  const third = processes.spawn("consumer-paused");
  await Promise.all([
    processes.seen(crashed, "ready", 15_000),
    processes.seen(publisher, "ready", 15_000),
    processes.seen(parallel, "before-receive", 15_000),
    processes.seen(third, "before-receive", 15_000),
  ]);
  const first = envelope(command(firstWallet), "owned-crash-delivery");
  await broker.send(JSON.stringify(first), firstWallet);
  await processes.seen(crashed, "before-commit");
  assert.deepEqual(await walletFacts(db, firstWallet), zero);
  assert.equal(await inboxFacts(db, first.messageId), undefined);
  await Bun.sleep(1_100);
  assert.ok(!publisher.messages.includes("claimed"));
  assert.equal((await broker.attrs(broker.events)).ApproximateNumberOfMessages, "0");

  parallel.child.send("before-receive");
  third.child.send("before-receive");
  const other = envelope(command(otherWallet));
  const bytes = JSON.stringify(other);
  await broker.send(bytes, otherWallet);
  // Deliberately bypass FIFO dedup at the producer for the concurrent inbox test.
  await broker.send(bytes, otherWallet, "another-group", digest(bytes + "different-dedup"));
  await until(() => parallel.messages.includes("ack") || third.messages.includes("ack"), 6_000, "independent wallet progress");
  await until(() => parallel.messages.includes("duplicate") || third.messages.includes("duplicate"), 6_000, "same inbox on two groups");
  assert.deepEqual(await walletFacts(db, otherWallet), afterWin);

  crashed.child.send("before-commit");
  await processes.seen(crashed, "before-delete");
  assert.deepEqual(await walletFacts(db, firstWallet), afterWin);
  const saved = await inboxFacts(db, first.messageId);
  assert.equal(saved.disposition, "ACK");
  await until(async () => (await db.query(`SELECT count(*)::int AS published FROM jungle.outbox_messages
    WHERE published_at IS NOT NULL AND payload->'data'->>'transactionId'=$1`, [saved.transaction_id])).rows[0].published === 2,
  8_000, "publisher observes committed financial outbox only");
  await processes.terminate(publisher, "SIGTERM");
  while (true) {
    const event = await broker.read(broker.events);
    if (!event) break;
    await broker.remove(broker.events, event);
  }
  await processes.terminate(crashed, "SIGKILL");
  await Promise.all([processes.terminate(parallel, "SIGTERM"), processes.terminate(third, "SIGTERM")]);

  const restarted = processes.spawn("consumer-redelivery");
  await processes.seen(restarted, "ready");
  await processes.seen(restarted, "crash-delivery-received", 95_000);
  await processes.seen(restarted, "duplicate");
  await processes.seen(restarted, "ack", 6_000);
  assert.deepEqual(await inboxFacts(db, first.messageId), saved);
  assert.deepEqual(await walletFacts(db, firstWallet), afterWin);
  await processes.terminate(restarted, "SIGTERM");

  const shutdown = processes.spawn("consumer-shutdown");
  await processes.seen(shutdown, "ready");
  const another = envelope(command(firstWallet));
  await broker.send(JSON.stringify(another), firstWallet);
  await processes.seen(shutdown, "before-delete");
  const stopping = processes.terminate(shutdown, "SIGTERM");
  await Bun.sleep(350);
  assert.equal(shutdown.child.exitCode, null);
  shutdown.child.send("before-delete");
  await stopping;
  assert.equal((await inboxFacts(db, another.messageId)).disposition, "ACK");
  assert.ok(shutdown.messages.includes("ack"));
}

export async function crossTransport(db: Client, broker: Broker, processes: TestProcesses) {
  const http = await startFinancialHttp({ diagnostics: { add() {}, log() {} } });
  const post = async (wager: ReturnType<typeof command>) => {
    const { idempotencyKey, ...data } = wager;
    const response = await fetch(`http://127.0.0.1:${http.port}/wagering/transactions`, {
      method: "POST", headers: { "Content-Type": "application/json", "Idempotency-Key": idempotencyKey },
      body: JSON.stringify(data), signal: AbortSignal.timeout(12_000),
    });
    return { status: response.status, body: await response.json() as Record<string, unknown> };
  };
  try {
    const wallet = "cross-transport-wallet";
    await db.query(`UPDATE jungle.outbox_messages SET next_attempt_at=
      date_trunc('milliseconds', clock_timestamp()) + interval '1 day' WHERE published_at IS NULL`);
    await fixtureWallet(db, wallet);
    const worker = processes.spawn("consumer");
    await processes.seen(worker, "ready");
    const fromSqs = command(wallet, "sqs-first");
    const fromHttp = command(wallet, "http-first");
    const enqueue = async (data: ReturnType<typeof command>) => {
      const message = envelope(data);
      await broker.send(JSON.stringify(message), wallet);
      return { message, saved: await until(() => inboxFacts(db, message.messageId), 6_000, "inbox completion") };
    };

    const fromSqsInbox = await enqueue(fromSqs);
    const sqsEventsBeforeReplay = (await db.query(
      "SELECT id, payload FROM jungle.outbox_messages WHERE payload->'data'->>'transactionId'=$1 ORDER BY id",
      [fromSqsInbox.saved.transaction_id])).rows;
    assert.equal(sqsEventsBeforeReplay.length, 2);
    const fromSqsHttp = await post(fromSqs);
    assert.ok(fromSqsHttp.status >= 200 && fromSqsHttp.status < 300);
    assert.equal(fromSqsHttp.body.transactionId, fromSqsInbox.saved.transaction_id);
    assert.equal((await enqueue(fromSqs)).saved.transaction_id, fromSqsInbox.saved.transaction_id);
    assert.deepEqual((await db.query(
      "SELECT id, payload FROM jungle.outbox_messages WHERE payload->'data'->>'transactionId'=$1 ORDER BY id",
      [fromSqsInbox.saved.transaction_id])).rows, sqsEventsBeforeReplay);
    const fromHttpResponse = await post(fromHttp);
    const fromHttpInbox = await enqueue(fromHttp);
    assert.equal(fromHttpInbox.saved.transaction_id, fromHttpResponse.body.transactionId);
    assert.equal((await enqueue({ ...fromHttp, money: { amount: "2.00", currency: "BRL" } })).saved.outcome_code, "IDEMPOTENCY_CONFLICT");
    assert.deepEqual(await walletFacts(db, wallet), {
      balance: "200", version: "3", wagers: 2, ledger: 2, ledger_balance: "200", events: 4,
    });

    const pendingCommand = command(wallet, "pending-refund", { kind: "REFUND", referenceExternalTransactionId: "future-bet" });
    const pending = await enqueue(pendingCommand);
    assert.equal(pending.saved.outcome_code, "PENDING_REFERENCE");
    assert.equal((await post(pendingCommand)).status, 202);
    const future = command(wallet, "future-bet", { kind: "BET" });
    assert.equal((await enqueue(future)).saved.outcome_code, "PROCESSED");
    const pendingRollback = command(wallet, "pending-rollback", { kind: "ROLLBACK", referenceExternalTransactionId: "future-win" });
    const rollback = await enqueue(pendingRollback);
    assert.equal(rollback.saved.outcome_code, "PENDING_REFERENCE");
    assert.equal((await enqueue(command(wallet, "future-win"))).saved.outcome_code, "PROCESSED");

    const reference = processes.spawn("reference");
    await processes.seen(reference, "ready");
    await until(() => reference.messages.filter(value => value === "processed").length === 2, 12_000,
      "reference scheduler terminalizes both pending jobs");
    await processes.terminate(reference, "SIGTERM");

    const get = await fetch(`http://127.0.0.1:${http.port}/wagering/transactions/${pending.saved.transaction_id}`,
      { signal: AbortSignal.timeout(5_000) });
    assert.equal(get.status, 200);
    assert.equal((await get.json() as { status: string }).status, "PROCESSED");
    assert.equal((await post(pendingCommand)).status, 202);
    assert.equal((await enqueue(pendingCommand)).saved.outcome_code, "PENDING_REFERENCE");
    assert.equal((await post(pendingRollback)).status, 202);
    assert.equal((await enqueue(pendingRollback)).saved.outcome_code, "PENDING_REFERENCE");
    assert.deepEqual(await walletFacts(db, wallet), {
      balance: "200", version: "7", wagers: 6, ledger: 6, ledger_balance: "200", events: 14,
    });
    assert.deepEqual((await db.query(`SELECT w.status, w.initial_result->>'status' AS initial,
      j.completed_at IS NOT NULL AS completed FROM jungle.wager_transactions w
      JOIN jungle.pending_reference_jobs j ON j.transaction_id=w.id WHERE w.id=$1 OR w.id=$2`,
    [pending.saved.transaction_id, rollback.saved.transaction_id])).rows, [
      { status: "PROCESSED", initial: "PENDING_REFERENCE", completed: true },
      { status: "PROCESSED", initial: "PENDING_REFERENCE", completed: true },
    ]);

    // Check SQS causation independently against the input application IDs.
    for (const item of [fromSqsInbox, pending, rollback]) {
      const { rows } = await db.query(`SELECT event_type, payload FROM jungle.outbox_messages
        WHERE payload->'data'->>'transactionId'=$1 ORDER BY event_type`, [item.saved.transaction_id]);
      assert.ok(rows.length >= 2);
      const correlation = rows[0].payload.correlationId;
      assert.match(correlation, /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$/);
      for (const row of rows) {
        assert.equal(row.payload.causationId, item.message.messageId);
        assert.equal(row.payload.correlationId, correlation);
      }
    }

    const previous = new Map<string, unknown>((await db.query(`SELECT id, payload FROM jungle.outbox_messages
      WHERE coalesce(payload->'data'->>'walletId', payload->'data'->>'requestedWalletId')=$1`,
    [wallet])).rows.map(row => [row.id, row.payload]));
    assert.equal(previous.size, 14);
    const publisher = processes.spawn("publisher");
    await processes.seen(publisher, "ready");
    while (previous.size) {
      const receipt = await until(() => broker.read(broker.events), 12_000, "cross-transport event");
      assert.ok(receipt.Body);
      const event = JSON.parse(receipt.Body) as { eventId: string };
      assert.deepEqual(event, previous.get(event.eventId));
      assert.equal(receipt.Attributes?.MessageGroupId, "wallet:" + digest(wallet));
      assert.equal(receipt.Attributes?.MessageDeduplicationId, digest(event.eventId));
      assert.ok(previous.delete(event.eventId));
      await broker.remove(broker.events, receipt);
    }
    await until(async () => (await db.query(`SELECT count(*)::int AS n FROM jungle.outbox_messages
      WHERE coalesce(payload->'data'->>'walletId', payload->'data'->>'requestedWalletId')=$1 AND published_at IS NOT NULL`,
    [wallet])).rows[0].n === 14, 5_000, "all observed events durably marked");
    assert.ok(await broker.read(broker.events) === undefined);
    await processes.terminate(publisher, "SIGTERM");
    console.log("Cross-transport ledger reconciled and 14 distinct events observed");

    const raw = JSON.stringify(fromSqsInbox.message);
    const reordered = JSON.stringify({ type: fromSqsInbox.message.type, messageId: fromSqsInbox.message.messageId,
      occurredAt: fromSqsInbox.message.occurredAt, data: fromSqsInbox.message.data });
    assert.notEqual(digest(raw), digest(reordered));
    const invalid = raw.replace('"kind":"WIN"', '"kind":"OPENING"').replace(fromSqsInbox.message.messageId, "invalid-kind-message");
    const duplicate = raw.replace('"amount":', '"amount":"0.01","amount":')
      .replace(fromSqsInbox.message.messageId, "invalid-duplicate-message");
    const malformed = raw + " {}";
    const unknown = raw.replace('"messageId":', '"wrong":true,"messageId":')
      .replace(fromSqsInbox.message.messageId, "invalid-unknown-message");
    const poison = [reordered, invalid, duplicate, malformed, unknown];
    for (const [i, body] of poison.entries()) await broker.send(body, wallet, "poison-" + i);
    const delivered = new Set<number>();
    for (let i = 0; i < poison.length; i++) {
      const received = await until(() => broker.read(broker.dlq, 3), 75_000, "native FIFO DLQ after maxReceiveCount");
      const index = poison.findIndex(body => received.Body === body);
      assert.ok(index >= 0 && !delivered.has(index), "DLQ poison bytes");
      delivered.add(index);
      await broker.remove(broker.dlq, received);
    }
    assert.ok(worker.messages.includes("transport-conflict"));
    assert.ok(worker.messages.includes("group-mismatch"));
    assert.equal(worker.messages.filter(value => value === "invalid").length, 20);
    assert.deepEqual(await inboxFacts(db, fromSqsInbox.message.messageId), fromSqsInbox.saved);
    for (const id of ["invalid-kind-message", "invalid-duplicate-message", "invalid-unknown-message"]) {
      assert.equal(await inboxFacts(db, id), undefined);
    }
    await processes.terminate(worker, "SIGTERM");

  } finally {
    await http.stop();
  }
}
