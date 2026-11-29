import assert from "node:assert/strict";
import type { Client } from "pg";
import { createPostgresPersistence } from "../../../src/bootstrap/postgres";
import { DiagnosedPermanentFailure } from "../../../src/financial/application/operation-recovery";
import { InboxConsumer } from "../../../src/messaging/application/inbox-consumer";
import { decodeWagerDelivery } from "../../../src/messaging/application/wager-delivery";
import { command, envelope, fixtureWallet, inboxFacts, TestProcesses, until, walletFacts, zero, afterWin, type Broker } from "./support";

export async function lockTimeoutAndFailure(db: Client, broker: Broker) {
  const wallet = "c8-wallet";
  await fixtureWallet(db, wallet);
  const message = envelope(command(wallet));
  const body = JSON.stringify(message);

  const eventDepth = (await broker.attrs(broker.events)).ApproximateNumberOfMessages;
  let rollbacks = 0;
  const persistence = await createPostgresPersistence(undefined, async (verb, finish) => {
    await finish();
    if (verb === "ROLLBACK") rollbacks++;
  });
  try {
    const consumer = new InboxConsumer(persistence.unitOfWork, persistence.financialEngine);
    const attempt = (worker: InboxConsumer, bytes: string) =>
      worker.consume(decodeWagerDelivery(bytes), performance.now() + 30_000, new AbortController().signal);
    await db.query("BEGIN");
    try {
      await db.query("SELECT id FROM jungle.wallets WHERE id=$1 FOR NO KEY UPDATE", [wallet]);
      const started = performance.now();
      assert.equal(await attempt(consumer, body), "RETRY");
      assert.equal(rollbacks, 3);
      assert.ok(performance.now() - started < 10_500);
    } finally { await db.query("ROLLBACK"); }
    assert.deepEqual(await walletFacts(db, wallet), zero);
    assert.equal(await inboxFacts(db, message.messageId), undefined);

    let injected = false;
    const diagnosed = new InboxConsumer(persistence.unitOfWork, {
      async runInUnitOfWork(wager, repositories, mode) {
        if (!injected) {
          injected = true;
          await persistence.financialEngine.runInUnitOfWork(wager, repositories);
          throw new DiagnosedPermanentFailure("Controlled diagnosis in a rollback-confirmed transaction");
        }
        return persistence.financialEngine.runInUnitOfWork(wager, repositories, mode);
      },
    });
    assert.equal(await attempt(diagnosed, body), "DLQ");
    assert.equal(rollbacks, 4);
    const saved = await inboxFacts(db, message.messageId);
    assert.equal(saved.outcome_code, "PERMANENT_PROCESSING_FAILURE");
    assert.equal((await db.query("SELECT status FROM jungle.wager_transactions WHERE id=$1", [saved.transaction_id])).rows[0].status,
      "FAILED");
    assert.equal(await attempt(consumer, body), "DLQ");
    const nextMessage = envelope(message.data);
    assert.equal(await attempt(consumer, JSON.stringify(nextMessage)), "DLQ");
    assert.equal((await inboxFacts(db, nextMessage.messageId)).transaction_id, saved.transaction_id);
    assert.deepEqual(await walletFacts(db, wallet), { ...zero, wagers: 1 });
    assert.equal((await broker.attrs(broker.events)).ApproximateNumberOfMessages, eventDepth);
  } finally { await persistence.close(); }
}

export async function ackFailure(db: Client, broker: Broker, processes: TestProcesses) {
  const wallet = "ack-loss-wallet";
  await fixtureWallet(db, wallet);
  const worker = processes.spawn("consumer-ack-loss");
  await processes.seen(worker, "ready");
  const message = envelope(command(wallet), "owned-ack-loss-delivery");
  const body = JSON.stringify(message);
  await broker.send(body, wallet);
  await processes.seen(worker, "delete-not-sent");
  await processes.seen(worker, "ack-unknown");
  const saved = await inboxFacts(db, message.messageId);
  assert.deepEqual(await walletFacts(db, wallet), afterWin);
  assert.equal(saved.disposition, "ACK");
  assert.ok(!worker.messages.includes("ack"));
  await processes.seen(worker, "ack-loss-redelivery", 95_000);
  await processes.seen(worker, "duplicate");
  await processes.seen(worker, "ack");
  assert.deepEqual(await inboxFacts(db, message.messageId), saved);
  assert.deepEqual(await walletFacts(db, wallet), afterWin);
  await processes.terminate(worker, "SIGTERM");
}

async function docker(args: string[]) {
  const child = Bun.spawn(["docker", ...args], { stdout: "pipe", stderr: "ignore" });
  const [output, status] = await Promise.all([new Response(child.stdout).text(), child.exited]);
  assert.equal(status, 0, "Owned Docker command failed");
  return output.trim();
}

export async function databaseOutage(db: Client, broker: Broker, processes: TestProcesses) {
  const id = process.env.JUNGLE_MESSAGING_POSTGRES_ID ?? "";
  assert.match(id, /^[a-f0-9]{64}$/);
  const owner = process.env.JUNGLE_MESSAGING_DISPOSABLE;
  const inspected = await docker(["inspect", "--format",
    '{{index .Config.Labels "com.docker.compose.project"}} {{index .Config.Labels "com.docker.compose.service"}}', id]);
  assert.equal(inspected, owner + " postgres");

  const wallet = "database-outage-wallet";
  await fixtureWallet(db, wallet);
  const worker = processes.spawn("consumer");
  await processes.seen(worker, "ready");
  const message = envelope(command(wallet));
  const body = JSON.stringify(message);
  console.log("Controlled PostgreSQL outage via pause", id.slice(0, 12));
  await docker(["pause", id]);
  try {
    await broker.send(body, wallet);
    await processes.seen(worker, "retry", 20_000);
    assert.ok(!worker.messages.includes("ack") && !worker.messages.includes("dlq-eligible"));
  } finally { await docker(["unpause", id]); }
  assert.equal(await docker(["inspect", "--format", "{{.State.Paused}}", id]), "false");
  await processes.seen(worker, "ack", 22_000);
  assert.deepEqual(await walletFacts(db, wallet), afterWin);
  assert.equal((await inboxFacts(db, message.messageId)).disposition, "ACK");
  await processes.terminate(worker, "SIGTERM");
}
