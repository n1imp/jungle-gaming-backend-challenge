import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Database } from "bun:sqlite";
import type { Client } from "pg";
import { createPostgresPersistence } from "../../../src/bootstrap/postgres";
import { OutboxPublisher, rearmOutbox } from "../../../src/messaging/application/outbox-publisher";
import { connectLocalSqs } from "../../../src/messaging/infrastructure/sqs/local-sqs";
import { digest, disposableEnvironment } from "./broker";
import { command, fixtureWallet, TestProcesses, until, type Broker } from "./support";

async function outboxFacts(db: Client, id: string) {
  return (await db.query(`SELECT id, attempts::int, retry_generation::text, total_claims::text,
    published_at IS NOT NULL AS published, exhausted_at IS NOT NULL AS exhausted,
    lease_until > clock_timestamp() AS leased, last_error_code, destination, dedup_id, message_group_id, payload
    FROM jungle.outbox_messages WHERE id=$1`, [id])).rows[0];
}

async function ensurePublisherWallet(db: Client) {
  if (!(await db.query("SELECT 1 FROM jungle.wallets WHERE id=$1", ["publisher-wallet"])).rowCount) {
    await fixtureWallet(db, "publisher-wallet");
  }
}

async function queueEvent(db: Client, id: string) {
  const persistence = await createPostgresPersistence();
  try {
    const outcome = await persistence.financialEngine.execute(command("publisher-wallet", id, { kind: "LOSS", money: {
      amount: "0.00", currency: "BRL",
    } }));
    assert.equal(outcome.outcome, "accepted");
    assert.equal(outcome.snapshot.status, "PROCESSED");
    const { rows } = await db.query("SELECT id FROM jungle.outbox_messages WHERE payload->'data'->>'transactionId'=$1",
      [outcome.snapshot.transactionId]);
    assert.equal(rows.length, 1);
    return rows[0].id as string;
  } finally { await persistence.close(); }
}

async function eventFromBroker(broker: Broker, id: string, persisted: Awaited<ReturnType<typeof outboxFacts>>) {
  const message = await until(() => broker.read(broker.events), 9_000, "event FIFO receipt");
  assert.ok(message.Body);
  const decoded = JSON.parse(message.Body);
  assert.equal(decoded.eventId, id);
  assert.equal(decoded.version, 1);
  assert.deepEqual(Object.keys(decoded).sort(),
    ["aggregateId", "causationId", "correlationId", "data", "eventId", "eventType", "occurredAt", "version"]);
  assert.deepEqual(decoded, persisted.payload);
  assert.equal(message.Attributes?.MessageGroupId, "wallet:" + digest("publisher-wallet"));
  assert.equal(message.Attributes?.MessageDeduplicationId, digest(id));
  await broker.remove(broker.events, message);
  return message.Body;
}

export async function ownedPublishers(db: Client, broker: Broker, processes: TestProcesses) {
  await ensurePublisherWallet(db);
  // Leave earlier acceptance events intact and keep this scenario's broker oracle isolated.
  await db.query(`UPDATE jungle.outbox_messages SET next_attempt_at=
    date_trunc('milliseconds', clock_timestamp()) + interval '1 day' WHERE published_at IS NULL`);
  const unsent = await queueEvent(db, "publisher-pre-send-crash");
  const claimedThenKilled = processes.spawn("publisher-claim-crash");
  await processes.seen(claimedThenKilled, "ready");
  await processes.seen(claimedThenKilled, "before-send");
  const beforeSend = await outboxFacts(db, unsent);
  assert.equal(beforeSend.attempts, 1);
  assert.equal(beforeSend.leased, true);
  assert.ok(await broker.read(broker.events) === undefined);
  await processes.terminate(claimedThenKilled, "SIGKILL");
  await db.query(`UPDATE jungle.outbox_messages SET lease_until=
    date_trunc('milliseconds', clock_timestamp()) - interval '1 millisecond' WHERE id=$1`, [unsent]);
  const recovered = processes.spawn("publisher");
  await processes.seen(recovered, "ready");
  await processes.seen(recovered, "published", 9_000);
  const afterTakeover = await outboxFacts(db, unsent);
  assert.equal(afterTakeover.attempts, 2);
  await eventFromBroker(broker, unsent, afterTakeover);
  await processes.terminate(recovered, "SIGTERM");

  const one = await queueEvent(db, "publisher-crash-event");
  const first = processes.spawn("publisher-crash");
  await processes.seen(first, "ready");
  await processes.seen(first, "after-send");
  const claimed = await outboxFacts(db, one);
  assert.equal(claimed.published, false);
  assert.equal(claimed.leased, true);
  assert.equal(claimed.attempts, 1);
  assert.equal(claimed.total_claims, "1");
  const wire = await eventFromBroker(broker, one, claimed);
  // The app is paused inside send, so a row lock here would expose network inside its DB UoW.
  await db.query("BEGIN");
  try { await db.query("SELECT id FROM jungle.outbox_messages WHERE id=$1 FOR UPDATE NOWAIT", [one]); }
  finally { await db.query("ROLLBACK"); }

  const another = await queueEvent(db, "publisher-parallel-event");
  const second = processes.spawn("publisher");
  await processes.seen(second, "ready");
  await processes.seen(second, "published", 9_000);
  await eventFromBroker(broker, another, await outboxFacts(db, another));
  assert.equal((await outboxFacts(db, one)).published, false);
  await processes.terminate(first, "SIGKILL");

  // Move only the disposable row's lease across the expiry boundary.
  await db.query(`UPDATE jungle.outbox_messages SET lease_until=
    date_trunc('milliseconds', clock_timestamp()) - interval '1 millisecond' WHERE id=$1`, [one]);
  const restarted = processes.spawn("publisher");
  await processes.seen(restarted, "ready");
  await until(async () => (await outboxFacts(db, one)).published, 10_000, "expired claim takeover");
  const marked = await outboxFacts(db, one);
  assert.equal(marked.attempts, 2);
  assert.equal(marked.total_claims, "2");
  assert.equal(marked.leased, null);
  assert.deepEqual(marked.payload, JSON.parse(wire));

  const path = mkdtempSync(join(tmpdir(), "jungle-imp-006-downstream-"));
  const file = join(path, "dedup.sqlite");
  let downstream = new Database(file);
  try {
    downstream.exec("CREATE TABLE seen (consumer TEXT, id TEXT, body TEXT, PRIMARY KEY(consumer,id))");
    downstream.exec("CREATE TABLE effects (id TEXT PRIMARY KEY)");
    const apply = (body: string) => downstream.transaction(() => {
      const { eventId } = JSON.parse(body) as { eventId: string };
      const row = downstream.query<{ body: string }, [string, string]>(
        "SELECT body FROM seen WHERE consumer=? AND id=?").get("probe", eventId);
      if (row) { assert.ok(row.body === body, "event payload is immutable"); return false; }
      downstream.query("INSERT INTO seen VALUES (?,?,?)").run("probe", eventId, body);
      downstream.query("INSERT INTO effects VALUES (?)").run(eventId);
      return true;
    })();
    assert.equal(apply(wire), true);
    downstream.close();
    downstream = new Database(file);
    assert.equal(apply(wire), false);
    assert.equal(downstream.query<{ count: number }, []>("SELECT count(*) AS count FROM effects").get()?.count, 1);
    console.log("Downstream durable replay fixture passed across reopen, five-minute broker window NOT_RUN");
  } finally { downstream.close(); rmSync(path, { recursive: true, force: true }); }
  await processes.terminate(restarted, "SIGTERM");
  await processes.terminate(second, "SIGTERM");
}

export async function exhaustionAndRearm(db: Client, broker: Broker, processes: TestProcesses) {
  await ensurePublisherWallet(db);
  const id = await queueEvent(db, "exhaustion-event");
  const persistence = await createPostgresPersistence();
  const expire = () => db.query(`UPDATE jungle.outbox_messages SET lease_until=
    date_trunc('milliseconds', clock_timestamp()) - interval '1 millisecond' WHERE id=$1`, [id]);
  const claimOne = async () => {
    const claims = await persistence.unitOfWork.run(repos => repos.deliveries.claim(1));
    assert.equal(claims.length, 1);
    assert.equal(claims[0].id, id);
    return claims[0];
  };

  try {
    const before = await outboxFacts(db, id);
    const stale = await claimOne();
    await db.query(`UPDATE jungle.outbox_messages SET lease_until=
      date_trunc('milliseconds', clock_timestamp()) + interval '1100 milliseconds' WHERE id=$1`, [id]);
    await db.query("BEGIN");
    let lateMark: Promise<boolean> | undefined;
    try {
      await db.query("SELECT id FROM jungle.outbox_messages WHERE id=$1 FOR UPDATE", [id]);
      lateMark = persistence.unitOfWork.run(repos => repos.deliveries.markPublished(stale));
      await until(async () => (await db.query(`SELECT count(*)::int AS waiting FROM pg_stat_activity
        WHERE pid <> pg_backend_pid() AND wait_event_type='Lock' AND cardinality(pg_blocking_pids(pid)) > 0`)).rows[0].waiting > 0,
      900, "fenced mark waiting for row lock");
      await Bun.sleep(1_200);
    } finally { await db.query("ROLLBACK"); }
    assert.equal(await lateMark, false);
    await expire();
    for (let i = 2; i <= 8; i++) {
      const claim = await claimOne();
      assert.equal(claim.attempts, i);
      assert.equal(await persistence.unitOfWork.run(repos => repos.deliveries.markPublished(stale)), false);
      if (i < 8) {
        assert.equal(await persistence.unitOfWork.run(repos => repos.deliveries.reschedule(claim, 3)), true);
        assert.equal((await persistence.unitOfWork.run(repos => repos.deliveries.claim(1))).length, 0);
        await db.query(`UPDATE jungle.outbox_messages SET next_attempt_at=
          date_trunc('milliseconds', clock_timestamp()) WHERE id=$1`, [id]);
      }
    }
    assert.equal(await persistence.unitOfWork.run(repos => repos.deliveries.sweepExhausted(4)), 0);
    await expire();
    assert.equal(await persistence.unitOfWork.run(repos => repos.deliveries.sweepExhausted(4)), 1);
    assert.equal((await persistence.unitOfWork.run(repos => repos.deliveries.claim(1))).length, 0);
    assert.equal((await outboxFacts(db, id)).total_claims, "8");
    assert.equal((await outboxFacts(db, id)).exhausted, true);

    const audit = () => db.query(`SELECT actor_id, reason, previous_generation::text, new_generation::text
      FROM jungle.outbox_rearm_audit WHERE event_id=$1`, [id]);
    assert.throws(() => rearmOutbox(persistence.unitOfWork, id, " ", "fixture"));
    assert.throws(() => rearmOutbox(persistence.unitOfWork, id, "test-actor", " "));
    await assert.rejects(persistence.unitOfWork.run(async repos => {
      assert.equal(await repos.deliveries.rearm(id, "test-actor", "rolled back"), true);
      throw new Error("Controlled rearm rollback");
    }));
    assert.equal((await audit()).rowCount, 0);
    assert.equal((await outboxFacts(db, id)).exhausted, true);

    const independent = await createPostgresPersistence();
    try {
      const results = await Promise.all([
        rearmOutbox(persistence.unitOfWork, id, "test-actor", "confirmed fixture"),
        rearmOutbox(independent.unitOfWork, id, "test-actor", "confirmed fixture"),
      ]);
      assert.deepEqual(results.sort(), [false, true]);
    } finally { await independent.close(); }
    const rearmed = await outboxFacts(db, id);
    assert.equal(rearmed.attempts, 0);
    assert.equal(rearmed.retry_generation, "1");
    assert.equal(rearmed.total_claims, "8");
    assert.equal(rearmed.exhausted, false);
    for (const key of ["id", "payload", "dedup_id", "message_group_id", "destination"]) assert.deepEqual(rearmed[key], before[key]);
    assert.deepEqual((await audit()).rows, [{
      actor_id: "test-actor", reason: "confirmed fixture", previous_generation: "0", new_generation: "1",
    }]);
    await assert.rejects(db.query("UPDATE jungle.outbox_rearm_audit SET reason='mutated' WHERE event_id=$1", [id]));
    assert.equal(await persistence.unitOfWork.run(repos => repos.deliveries.markPublished(stale)), false);

    const worker = processes.spawn("publisher-mark-loss");
    await processes.seen(worker, "ready");
    await processes.seen(worker, "mark-commit-observed");
    await processes.seen(worker, "mark-unknown");
    const published = await outboxFacts(db, id);
    assert.equal(published.published, true);
    assert.equal(published.attempts, 1);
    assert.equal(published.total_claims, "9");
    await eventFromBroker(broker, id, published);
    assert.equal(worker.messages.filter(value => value === "send-confirmed").length, 1);
    assert.equal(await rearmOutbox(persistence.unitOfWork, id, "test-actor", "published negative"), false);
    assert.equal((await audit()).rowCount, 1);
    await processes.terminate(worker, "SIGTERM");
  } finally { await persistence.close(); }
}

export async function uncertainClaim(db: Client, broker: Broker) {
  await ensurePublisherWallet(db);
  const id = await queueEvent(db, "uncertain-claim");
  const { endpoint } = disposableEnvironment();
  const connection = await connectLocalSqs(endpoint);
  let commits = 0;
  const persistence = await createPostgresPersistence(undefined, async (verb, finish) => {
    await finish();
    if (verb === "COMMIT" && ++commits === 2) throw new Error("Controlled loss after claim COMMIT");
  });
  const observed: string[] = [];
  const worker = new OutboxPublisher(persistence.unitOfWork, connection.outbound,
    { slots: 1, diagnostics: event => observed.push(event.outcome) });
  try {
    worker.start();
    await until(() => observed.includes("published"), 10_000, "publish after exact claim confirmation");
    assert.ok(observed.includes("claim-unknown"));
    const facts = await outboxFacts(db, id);
    assert.equal(facts.attempts, 1);
    assert.equal(facts.published, true);
    await eventFromBroker(broker, id, facts);
  } finally {
    await worker.stop();
    await worker.waitForIdle();
    connection.close();
    await persistence.close();
  }
}

export async function uncertainSendAndMark(db: Client, broker: Broker) {
  await ensurePublisherWallet(db);
  const id = await queueEvent(db, "uncertain-send-mark");
  const { endpoint } = disposableEnvironment();
  const connection = await connectLocalSqs(endpoint);
  let markFailure = false;
  let attempts = 0;
  let wire: string | undefined;
  const observed: string[] = [];
  const persistence = await createPostgresPersistence(undefined, async (verb, finish) => {
    if (verb === "COMMIT" && attempts === 2 && !markFailure) {
      markFailure = true;
      throw new Error("Controlled interruption before mark COMMIT");
    }
    await finish();
  });
  const worker = new OutboxPublisher(persistence.unitOfWork, {
    async send(event) {
      if (wire !== undefined) assert.ok(wire === event.body, "publication retries preserve exact bytes");
      wire = event.body;
      await connection.outbound.send(event);
      if (++attempts === 1) throw new Error("Controlled response loss after real broker send");
    },
  }, { slots: 1, diagnostics: event => observed.push(event.outcome) });
  try {
    worker.start();
    await until(() => observed.includes("retry"), 9_000, "reschedule unconfirmed broker send");
    assert.equal((await outboxFacts(db, id)).published, false);
    assert.equal((await outboxFacts(db, id)).last_error_code, "SEND_UNCONFIRMED");
    await until(() => observed.includes("published"), 15_000, "retry fenced mark without a third network send");
    assert.ok(observed.includes("send-unknown") && observed.includes("mark-unknown"));
    const marked = await outboxFacts(db, id);
    assert.equal(marked.published, true);
    assert.equal(marked.attempts, 2);
    assert.equal(attempts, 2);
    const first = await eventFromBroker(broker, id, marked);
    assert.ok(first === wire);
    assert.ok(await broker.read(broker.events) === undefined, "FIFO dedup during its window");
  } finally {
    await worker.stop();
    await worker.waitForIdle();
    connection.close();
    await persistence.close();
  }
}
