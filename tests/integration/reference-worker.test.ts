import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
import { createPostgresPersistence, type PostgresApplicationOptions } from "../../src/bootstrap/postgres";
import { REFERENCE_WORKER, createApplicationContext } from "../../src/bootstrap/application-context";
import { integrationEvent } from "../../src/financial/application/integration-events";
import { validateWagerCommand } from "../../src/financial/application/wager-command";
import type { ReferenceRepositories } from "../../src/messaging/application/reference-persistence";
import { ReferenceWorker, type ReferenceDiagnostic } from "../../src/messaging/application/reference-worker";
import type { TransactionBoundary } from "../../src/shared/infrastructure/persistence/postgres-database";
import { insertWallet, newClient, sqlViolation, waitForLock } from "./fixtures";

type Persistence = Awaited<ReturnType<typeof createPostgresPersistence>>;
type Kind = "BET" | "WIN" | "LOSS" | "REFUND" | "ROLLBACK";
const observer = newClient();
const trace = { correlationId: "reference-correlation", causationId: "application-message-id" };
const resources: Persistence[] = [];
const jobs = new Set<string>();
let db: Persistence;

async function instance(options: PostgresApplicationOptions = {}, boundary?: TransactionBoundary) {
  const persistence = await createPostgresPersistence(undefined, boundary, options);
  resources.push(persistence);
  return persistence;
}

beforeAll(async () => {
  await observer.connect();
  db = await instance();
});
afterEach(async () => {
  // Keep unrelated active jobs available on disk without competing with the next specimen.
  await observer.query(`
    UPDATE jungle.pending_reference_jobs SET next_attempt_at='2099-01-01Z'
    WHERE transaction_id = ANY($1) AND completed_at IS NULL AND blocked_at IS NULL
  `, [[...jobs]]);
  jobs.clear();
});
afterAll(async () => {
  await Promise.all(resources.map(persistence => persistence.close()));
  await observer.end();
});

function command(wallet: string, id: string, kind: Kind, ref?: string, value = "1.00") {
  return {
    walletId: wallet, playerId: wallet, providerId: "provider-" + wallet, externalTransactionId: id,
    idempotencyKey: id, kind, money: { amount: value, currency: "BRL" }, roundId: "round", gameId: "game",
    ...(ref === undefined ? {} : { referenceExternalTransactionId: ref }),
  };
}

async function submit(input: ReturnType<typeof command>, persistence = db) {
  const result = await persistence.financialEngine.execute(input, trace);
  if (result.outcome !== "accepted") throw new Error("Expected accepted fixture");
  return result.snapshot;
}

async function dbNow(): Promise<number> {
  return +(await observer.query("SELECT date_trunc('milliseconds',clock_timestamp()) AS n")).rows[0].n;
}
async function due(id: string, ts = "2000-01-01Z") {
  await observer.query("UPDATE jungle.pending_reference_jobs SET next_attempt_at=$2 WHERE transaction_id=$1", [id, ts]);
}

async function pending(input: ReturnType<typeof command>, persistence = db, makeDue = true) {
  const snapshot = await submit(input, persistence);
  expect(snapshot.status).toBe("PENDING_REFERENCE");
  jobs.add(snapshot.transactionId);
  if (makeDue) await due(snapshot.transactionId);
  return snapshot;
}

async function historic(
  wallet: string, id: string, kind: "WIN" | "LOSS" | "REFUND" | "ROLLBACK", target: string, expires: number,
  options: { event?: "missing" | "duplicate"; dueAt?: number; pendingSince?: number; attempts?: string } = {},
) {
  const input = command(wallet, id, kind, target);
  const initial = { snapshotVersion: 1, transactionId: id, status: "PENDING_REFERENCE", result: "ACCEPTED" };
  const began = options.pendingSince ?? expires - 60_000;
  await observer.query(`
    INSERT INTO jungle.wager_transactions
      (id, origin, requested_player_id, requested_wallet_id, resolved_wallet_id, currency, kind, amount_minor, status,
       provider_id, external_transaction_id, idempotency_key, payload_hash, hash_version, game_id, round_id,
       reference_external_transaction_id, created_at, initial_result)
    VALUES ($1, 'EXTERNAL', $2, $2, $2, 'BRL', $3, 100, 'PENDING_REFERENCE',
       $4, $1, $1, $5, 1, 'game', 'round', $6, $7, $8)
  `, [id, wallet, kind, input.providerId, validateWagerCommand(input).payloadHash, target, new Date(began), initial]);
  await observer.query(`
    INSERT INTO jungle.pending_reference_jobs (transaction_id, pending_since, expires_at, created_at, next_attempt_at, attempts)
    VALUES ($1, $2, $3, $4, $5, $6)
  `, [id, new Date(began), new Date(expires), new Date(began + 1), new Date(options.dueAt ?? 946684800000), options.attempts ?? "0"]);
  jobs.add(id);
  if (options.event === "missing") return;
  await db.unitOfWork.run(async ({ outbox }) => {
    for (const suffix of options.event === "duplicate" ? ["a", "b"] : ["a"]) {
      await outbox.enqueue(integrationEvent("WagerTransactionPendingReference", {
        transactionId: id, playerId: wallet, providerId: input.providerId, externalTransactionId: id,
        roundId: "round", gameId: "game", origin: "EXTERNAL", kind, status: "PENDING_REFERENCE",
        requestedWalletId: wallet, money: input.money, referenceExternalTransactionId: target,
      }, { eventId: `${id}-pending-${suffix}`, aggregateId: id, ...trace }, began), wallet);
    }
  });
}

async function readJob(id: string) {
  const { rows: [row] } = await observer.query("SELECT * FROM jungle.pending_reference_jobs WHERE transaction_id=$1", [id]);
  return row;
}

async function oracle(id: string) {
  const { rows: [row] } = await observer.query(`
    SELECT w.status, w.failure_code, w.initial_result, w.terminal_result, w.processed_at,
           w.reference_transaction_id, w.payload_hash, w.idempotency_key, w.external_transaction_id,
           j.completed_at, j.blocked_at, j.lease_token, j.attempts,
           wallet.balance_minor::text AS balance, wallet.version::text AS version,
           (SELECT count(*)::int FROM jungle.wallet_ledger_entries WHERE transaction_id=w.id) AS movements,
           (SELECT direction FROM jungle.wallet_ledger_entries WHERE transaction_id=w.id) AS direction,
           (SELECT amount_minor::text FROM jungle.wallet_ledger_entries WHERE transaction_id=w.id) AS amount,
           (SELECT created_at FROM jungle.wallet_ledger_entries WHERE transaction_id=w.id) AS effect_at
    FROM jungle.wager_transactions w JOIN jungle.wallets wallet ON wallet.id=w.requested_wallet_id
      JOIN jungle.pending_reference_jobs j ON j.transaction_id=w.id
    WHERE w.id=$1
  `, [id]);
  return row;
}

async function events(id: string, wallet: string) {
  return (await observer.query(`
    SELECT id,event_type,occurred_at,payload,aggregate_id,
      dedup_id=encode(sha256(convert_to(id,'UTF8')),'hex') AS valid_dedup,
      message_group_id='wallet:' || encode(sha256(convert_to($2,'UTF8')),'hex') AS valid_group,
      published_at
    FROM jungle.outbox_messages WHERE payload #>> '{data,transactionId}'=$1 ORDER BY event_type
  `, [id, wallet])).rows;
}

const injected = (persistence: Persistence, change: (repos: ReferenceRepositories) => ReferenceRepositories) =>
  new ReferenceWorker({ run: (work, budget) => persistence.unitOfWork.run(repos => work(change(repos)), budget) });

test("IMP4 real claim skips held due rows, uses due index, excludes blocked/completed/future/overdue-not-due and keeps bigint exact", async () => {
  const wallet = "rw-claim";
  await insertWallet(observer, wallet, "1000");
  const now = await dbNow();
  await historic(wallet, "rw-claim-first", "WIN", "missing", now + 60_000, { dueAt: 946684800000 });
  await historic(wallet, "rw-claim-second", "LOSS", "missing", now - 1_000, {
    dueAt: 946684800001, attempts: "9007199254740992",
  });
  for (const [suffix, expiry, next, attempts] of [
    ["future", now + 10_000, now + 60_000, "0"],
    ["overdue", now - 10_000, now + 60_000, "0"],
    ["blocked", now - 10_000, 946684799996, "0"],
    ["completed", now - 10_000, 946684799997, "0"],
    ["max", now - 10_000, 946684799998, "9223372036854775807"],
  ] as const) {
    await historic(wallet, "rw-claim-" + suffix, "WIN", "missing", expiry, { dueAt: next, attempts });
  }
  await observer.query("UPDATE jungle.pending_reference_jobs SET blocked_at=clock_timestamp()::timestamptz(3), last_error_code='TEST_BLOCK' WHERE transaction_id='rw-claim-blocked'");
  await observer.query("UPDATE jungle.pending_reference_jobs SET completed_at=date_trunc('milliseconds',clock_timestamp()) WHERE transaction_id='rw-claim-completed'");
  const first = await readJob("rw-claim-first");
  const second = await readJob("rw-claim-second");
  const locker = newClient();
  await locker.connect();
  const alternate = await instance();
  let claimSql = "";
  try {
    await locker.query("BEGIN");
    await locker.query("SELECT transaction_id FROM jungle.pending_reference_jobs WHERE transaction_id=$1 FOR UPDATE", [first.transaction_id]);
    const obtained = await alternate.unitOfWork.run(async ({ jobs: repo }) => {
      const claim = await repo.claim("claim-second-token");
      const { rows } = await observer.query<{ query: string }>(`
        SELECT query FROM pg_stat_activity WHERE state='idle in transaction'
          AND query LIKE '%candidate AS%' AND pid<>pg_backend_pid()
      `);
      expect(rows).toHaveLength(1);
      claimSql = rows[0].query;
      const explain = await observer.query("EXPLAIN (COSTS OFF) " + claimSql, ["claim-second-token"]);
      const plan = explain.rows.map(row => row["QUERY PLAN"]).join("\n");
      expect(plan).toContain("ix_reference_job_due");
      expect(plan).toContain("Index Cond: (next_attempt_at <=");
      console.log(plan);
      return claim;
    });
    expect(obtained).toMatchObject({ transactionId: second.transaction_id, attempts: 9007199254740993n, leaseToken: "claim-second-token" });
    const stored = await readJob(second.transaction_id);
    expect([stored.created_at, stored.pending_since, stored.expires_at]).toEqual([second.created_at, second.pending_since, second.expires_at]);
    expect(+(stored.lease_until) - await dbNow()).toBeWithin(50_000, 60_001);
  } finally {
    await locker.query("ROLLBACK");
    await locker.end();
  }

  const claims = await Promise.all([db, alternate].map((actor, i) => actor.unitOfWork.run(({ jobs: repo }) =>
    repo.claim("claim-owner-" + i))));
  expect(claims.filter(claim => claim?.transactionId === first.transaction_id)).toHaveLength(1);
  const original = await readJob(first.transaction_id);
  expect(original.attempts).toBe("1");
  await observer.query(
    "UPDATE jungle.pending_reference_jobs SET lease_until=date_trunc('milliseconds',clock_timestamp()) WHERE transaction_id=$1",
    [first.transaction_id],
  );
  const reclaimed = await alternate.unitOfWork.run(({ jobs: repo }) => repo.claim("fresh-reclaim"));
  expect(reclaimed).toMatchObject({ transactionId: first.transaction_id, attempts: 2n, leaseToken: "fresh-reclaim" });
  expect(await readJob("rw-claim-overdue")).toMatchObject({ attempts: "0", lease_token: null });
  expect(await readJob("rw-claim-max")).toMatchObject({ attempts: "9223372036854775807", lease_token: null });
  const rewriteDeadline = "UPDATE jungle.pending_reference_jobs SET expires_at=expires_at + interval '1 second' WHERE transaction_id=$1";
  await sqlViolation(observer.query(rewriteDeadline, [first.transaction_id]), "42501");
  const owner = newClient("migration");
  await owner.connect();
  try {
    await sqlViolation(owner.query(rewriteDeadline, [first.transaction_id]), "23514", "trg_job_history");
  } finally {
    await owner.end();
  }

  const worker = new ReferenceWorker(db.unitOfWork);
  const backlog = await worker.backlog();
  const { rows: [truth] } = await observer.query(`
    SELECT count(*) FILTER (WHERE completed_at IS NULL AND blocked_at IS NULL AND expires_at <= CURRENT_TIMESTAMP)::text AS overdue,
      count(*) FILTER (WHERE completed_at IS NULL AND blocked_at IS NULL AND next_attempt_at <= CURRENT_TIMESTAMP)::text AS due,
      count(*) FILTER (WHERE blocked_at IS NOT NULL)::text AS blocked,
      floor(EXTRACT(EPOCH FROM CURRENT_TIMESTAMP - min(pending_since) FILTER (WHERE completed_at IS NULL AND blocked_at IS NULL)) * 1000)
        ::text AS age
    FROM jungle.pending_reference_jobs
  `);
  expect(backlog).toMatchObject({ status: "available", values: {
    overdue: BigInt(truth.overdue), due: BigInt(truth.due), blocked: BigInt(truth.blocked),
  } });
  if (backlog.status !== "available") throw new Error("Expected backlog");
  expect(Math.abs(backlog.values.oldestPendingAgeMs - Number(truth.age))).toBeLessThan(500);

  // Freeze only this copy of the executed statement's clock input to a fixture
  // so exact equality does not depend on network/CPU scheduling of one ms.
  const boundary = 978307200000;
  const edgeId = "rw-claim-equality";
  await historic(wallet, edgeId, "WIN", "missing", boundary, { dueAt: boundary, attempts: "1" });
  await observer.query(
    "UPDATE jungle.pending_reference_jobs SET lease_token='old-equality', lease_until=$2 WHERE transaction_id=$1",
    [edgeId, new Date(boundary)],
  );
  const fixedClockSql = claimSql.replace("date_trunc('milliseconds', clock_timestamp()) AS at", "$2::timestamptz AS at");
  expect(fixedClockSql).not.toBe(claimSql);
  expect((await observer.query(fixedClockSql, ["equal-claim", new Date(boundary - 1)])).rowCount).toBe(0);
  const edge = await observer.query(fixedClockSql, ["equal-claim", new Date(boundary)]);
  expect(edge.rows).toMatchObject([{ transaction_id: edgeId, attempts: "2", lease_token: "equal-claim" }]);
  expect(+edge.rows[0].lease_until).toBe(boundary + 60_000);
  await due(edgeId, "2099-01-01Z");
});

test.each([
  ["WIN", "BET", "1000", "4", "CREDIT"],
  ["LOSS", "BET", "900", "3", null],
  ["REFUND", "BET", "1000", "4", "CREDIT"],
  ["ROLLBACK", "WIN", "1000", "4", "DEBIT"],
] as const)("IMP4 continues original %s exactly once with immutable acceptance, v1 events and DB instants", async (kind, targetKind, balance, version, direction) => {
  const wallet = "rw-kind-" + kind;
  await insertWallet(observer, wallet, "1000", "BRL", wallet, "2");
  const input = command(wallet, "waiting", kind, "arrival");
  const initial = await pending(input);
  const openingEvidence = await oracle(initial.transactionId);
  const pendingEvidence = await events(initial.transactionId, wallet);
  const targetStart = await dbNow();
  const target = await submit(command(wallet, "arrival", targetKind));
  const targetEnd = await dbNow();
  const { rows: [targetRow] } = await observer.query(`
    SELECT w.processed_at,e.occurred_at FROM jungle.wager_transactions w
      JOIN jungle.outbox_messages e ON e.payload #>> '{data,transactionId}'=w.id
      AND e.event_type='WagerTransactionProcessed' WHERE w.id=$1
  `, [target.transactionId]);
  expect(+targetRow.processed_at).toBeWithin(targetStart, targetEnd + 1);
  expect(targetRow.occurred_at).toEqual(targetRow.processed_at);
  const actor = await instance({ referenceWorker: {} });
  expect(await actor.references!.worker.runOnce()).toBe("processed");
  const actual = await oracle(initial.transactionId);
  expect(actual).toMatchObject({
    status: "PROCESSED", balance, version, movements: direction === null ? 0 : 1, direction,
    amount: direction === null ? null : "100", reference_transaction_id: target.transactionId,
    initial_result: initial, terminal_result: { status: "PROCESSED", transactionId: initial.transactionId },
    payload_hash: openingEvidence.payload_hash, idempotency_key: input.idempotencyKey, external_transaction_id: input.externalTransactionId,
    completed_at: expect.any(Date), blocked_at: null, lease_token: null, attempts: "1",
  });
  if (direction !== null) expect(actual.effect_at).toEqual(actual.processed_at);
  const finalEvents = await events(initial.transactionId, wallet);
  expect(finalEvents.map(row => row.event_type)).toEqual([
    "WagerTransactionPendingReference", "WagerTransactionProcessed", ...(direction ? ["WalletBalanceChanged"] : []),
  ]);
  expect(finalEvents.find(row => row.event_type === "WagerTransactionPendingReference")).toEqual(pendingEvidence[0]);
  for (const event of finalEvents) {
    expect(event).toMatchObject({ valid_group: true, valid_dedup: true, published_at: null,
      payload: { ...trace, eventId: event.id, version: 1, occurredAt: event.occurred_at.toISOString() } });
    if (event.event_type !== "WagerTransactionPendingReference") expect(event.occurred_at).toEqual(actual.processed_at);
  }
  await actor.close();
  const restarted = await instance({ referenceWorker: {} });
  await restarted.references!.worker.runOnce();
  expect(await restarted.financialEngine.execute(input, { correlationId: "redelivery" })).toEqual({
    outcome: "accepted", snapshot: initial, idempotentReplay: true,
  });
  expect((await restarted.reads.getWager(initial.transactionId))?.transaction.status).toBe("PROCESSED");
  expect(await oracle(initial.transactionId)).toEqual(actual);
  expect(await events(initial.transactionId, wallet)).toEqual(finalEvents);
});

test("IMP4 DB-clock M7 handles strict target timestamp boundaries after delayed observation", async () => {
  const wallet = "rw-boundaries";
  await insertWallet(observer, wallet, "1000");
  const target = await submit(command(wallet, "expiry-target", "BET"));
  const processedAt = (await db.reads.getWager(target.transactionId))?.transaction.processedAt;
  if (processedAt === undefined) throw new Error("Expected persisted target clock");
  const diagnostics: ReferenceDiagnostic[] = [];
  const worker = new ReferenceWorker(db.unitOfWork, event => diagnostics.push(event));
  for (const [label, expiry, result, code] of [
    ["before", processedAt + 1, "processed", null],
    ["equal", processedAt, "rejected", "REFERENCE_NOT_PROCESSED_TIMEOUT"],
    ["after", processedAt - 1, "rejected", "REFERENCE_NOT_PROCESSED_TIMEOUT"],
  ] as const) {
    expect(await dbNow()).toBeGreaterThan(expiry);
    const id = "rw-boundary-" + label;
    await historic(wallet, id, "LOSS", "expiry-target", expiry);
    expect(await worker.runOnce()).toBe(result);
    expect(await oracle(id)).toMatchObject({ failure_code: code, movements: 0, completed_at: expect.any(Date) });
    expect(+(await readJob(id)).expires_at).toBe(expiry);
  }
  expect(diagnostics.filter(event => event.outcome === "overdue")).toHaveLength(3);
});

test("IMP4 bounded application TTL, scope and terminal-invalid precedence, and nonterminal recheck vs expiry", async () => {
  const wallet = "rw-ttl";
  const other = "rw-ttl-other";
  await insertWallet(observer, wallet, "1000");
  await insertWallet(observer, other, "1000");
  const configured = await instance({ pendingReferenceTtlMs: 30_000 });
  const waitingTarget = await pending(command(wallet, "nested-target", "WIN", "nonexistent-bet"), configured, false);
  await due(waitingTarget.transactionId, "2099-01-01Z");
  const { expires_at, pending_since } = await readJob(waitingTarget.transactionId);
  expect(+expires_at - +pending_since).toBe(30_000);
  expect((await events(waitingTarget.transactionId, wallet))[0].occurred_at).toEqual(pending_since);
  await expect(createPostgresPersistence(undefined, undefined, { pendingReferenceTtlMs: 0 })).rejects.toThrow("TTL");
  await expect(createPostgresPersistence(undefined, undefined, { pendingReferenceTtlMs: 2 ** 31 })).rejects.toThrow("TTL");

  await submit(command(wallet, "wrong-kind", "WIN"));
  await submit({ ...command(other, "wrong-scope", "BET"), providerId: "provider-" + wallet });
  await submit({ ...command(wallet, "other-provider", "BET"), providerId: "distinct-provider" });
  await submit(command(wallet, "invalid-target", "BET", undefined, "500.00"));
  const now = await dbNow();
  const worker = new ReferenceWorker(db.unitOfWork);
  const table = [
    ["wrong-kind", "WIN", "REFERENCE_KIND_MISMATCH"],
    ["wrong-scope", "WIN", "REFERENCE_SCOPE_MISMATCH"],
    ["invalid-target", "WIN", "REFERENCE_TERMINAL_INVALID"],
  ] as const;
  for (const [ref, kind, code] of table) {
    for (const [boundary, expiry] of [["unexpired", now + 120_000], ["expired", now - 120_000]] as const) {
      const id = `rw-precedence-${ref}-${boundary}`;
      await historic(wallet, id, kind, ref, expiry);
      expect(await worker.runOnce()).toBe("rejected");
      expect(await oracle(id)).toMatchObject({ failure_code: code, movements: 0 });
    }
  }
  await historic(wallet, "rw-expired-absent", "WIN", "other-provider", now - 1000);
  expect(await worker.runOnce()).toBe("rejected");
  expect(await oracle("rw-expired-absent")).toMatchObject({ failure_code: "REFERENCE_NOT_FOUND", movements: 0 });
  const expired = await oracle("rw-expired-absent");
  await submit(command(wallet, "other-provider", "BET"));
  expect(await oracle("rw-expired-absent")).toMatchObject({
    status: expired.status, failure_code: expired.failure_code, terminal_result: expired.terminal_result,
    completed_at: expired.completed_at, movements: 0,
  });
  await historic(wallet, "rw-expired-pending", "ROLLBACK", "nested-target", now - 1000);
  expect(await worker.runOnce()).toBe("rejected");
  expect(await oracle("rw-expired-pending")).toMatchObject({ failure_code: "REFERENCE_NOT_PROCESSED_TIMEOUT", movements: 0 });

  for (const [kind, ref] of [["ROLLBACK", "nested-target"], ["WIN", "not-here"]] as const) {
    const id = "rw-recheck-" + kind;
    const expiry = await dbNow() + 30_000;
    await historic(wallet, id, kind, ref, expiry, { attempts: "99" });
    expect(await worker.runOnce()).toBe("recheck");
    const record = await readJob(id);
    expect(record).toMatchObject({ lease_token: null, attempts: "100", last_error_code: "REFERENCE_RECHECK" });
    expect(+record.next_attempt_at).toBe(expiry);
    expect(+record.expires_at).toBe(expiry);
    expect(await oracle(id)).toMatchObject({ status: "PENDING_REFERENCE", movements: 0, terminal_result: null });
    expect(await events(id, wallet)).toHaveLength(1);
  }
});

test("IMP4 competing REFUND and ROLLBACK workers serialize while an independent wallet and ingress progress", async () => {
  const wallet = "rw-competing";
  const independent = "rw-independent";
  await insertWallet(observer, wallet, "1000");
  await insertWallet(observer, independent, "1000");
  const a = await pending(command(wallet, "pending-refund", "REFUND", "shared"));
  const b = await pending(command(wallet, "pending-rollback", "ROLLBACK", "shared"));
  const c = await pending(command(independent, "independent-win", "WIN", "different"));
  // Each actor has independent connections. Make the shared jobs claim first.
  await due(a.transactionId, "1999-01-01Z");
  await due(b.transactionId, "1999-01-02Z");
  const shared = await submit(command(wallet, "shared", "BET"));
  await submit(command(independent, "different", "BET"));
  const [first, second, third] = await Promise.all([instance(), instance(), instance()]);
  const blocker = newClient();
  await blocker.connect();
  await blocker.query("BEGIN");
  await blocker.query("SELECT id FROM jungle.wallets WHERE id=$1 FOR NO KEY UPDATE", [wallet]);
  const p1 = new ReferenceWorker(first.unitOfWork).runOnce();
  const p2 = new ReferenceWorker(second.unitOfWork).runOnce();
  try {
    await waitForLock(observer, "for no key update");
    // Both claim UoWs may finish while their wallet does not. The third wallet
    // remains independently writable by both the engine and worker.
    const until = performance.now() + 1500;
    while ((await readJob(a.transactionId)).lease_token === null || (await readJob(b.transactionId)).lease_token === null) {
      if (performance.now() >= until) throw new Error("Did not observe both committed claims");
      await Bun.sleep(5);
    }
    expect(await submit(command(independent, "concurrent-ingress", "BET"))).toMatchObject({ status: "PROCESSED" });
    expect(await new ReferenceWorker(third.unitOfWork).runOnce()).toBe("processed");
    expect(await oracle(c.transactionId)).toMatchObject({ balance: "900", movements: 1 });
    await observer.query("BEGIN");
    try {
      await observer.query("SELECT transaction_id FROM jungle.pending_reference_jobs WHERE transaction_id=$1 FOR UPDATE NOWAIT",
        [a.transactionId]);
      await observer.query("SELECT id FROM jungle.wager_transactions WHERE id=$1 FOR UPDATE NOWAIT", [a.transactionId]);
    } finally {
      await observer.query("ROLLBACK");
    }
  } finally {
    await blocker.query("COMMIT");
    await blocker.end();
    await Promise.allSettled([p1, p2]);
  }
  expect((await Promise.all([p1, p2])).sort()).toEqual(["processed", "rejected"]);
  const rows = await Promise.all([oracle(a.transactionId), oracle(b.transactionId)]);
  expect(rows.reduce((sum, row) => sum + row.movements, 0)).toBe(1);
  expect(rows.map(row => row.balance)).toEqual(["1000", "1000"]);
  expect(rows.find(row => row.status === "REJECTED")?.failure_code).toBe("BET_ALREADY_COMPENSATED");
  expect(rows.find(row => row.status === "PROCESSED")?.reference_transaction_id).toBe(shared.transactionId);
});

test("IMP4 worker rejects an insufficient WIN reversal without moving money or reviving a terminal wager", async () => {
  const wallet = "rw-insufficient";
  await insertWallet(observer, wallet, "0");
  const initial = await pending(command(wallet, "insufficient-rollback", "ROLLBACK", "credit"));
  await submit(command(wallet, "credit", "WIN"));
  await submit(command(wallet, "spent", "BET"));
  const worker = new ReferenceWorker(db.unitOfWork);
  expect(await worker.runOnce()).toBe("rejected");
  expect(await oracle(initial.transactionId)).toMatchObject({
    failure_code: "REVERSAL_INSUFFICIENT_FUNDS", balance: "0", movements: 0, version: "3",
  });
  expect((await events(initial.transactionId, wallet)).map(row => row.event_type)).toEqual([
    "WagerTransactionPendingReference", "WagerTransactionRejected",
  ]);
});

test.each(["missing", "duplicate"] as const)("IMP4 %s pending event gets a guarded integrity block and no FAILED or fabricated trace", async event => {
  const wallet = "rw-event-" + event;
  const id = wallet + "-wait";
  await insertWallet(observer, wallet, "1000");
  await historic(wallet, id, "WIN", "expected", await dbNow() + 60_000, { event });
  await submit(command(wallet, "expected", "BET"));
  const diagnostics: ReferenceDiagnostic[] = [];
  const worker = new ReferenceWorker(db.unitOfWork, data => diagnostics.push(data));
  expect(await worker.runOnce()).toBe("blocked");
  expect(await oracle(id)).toMatchObject({
    status: "PENDING_REFERENCE", terminal_result: null, movements: 0, balance: "900", blocked_at: expect.any(Date),
  });
  expect(await readJob(id)).toMatchObject({ last_error_code: "REFERENCE_EVENT_MISMATCH", lease_token: null, completed_at: null });
  expect(await events(id, wallet)).toHaveLength(event === "missing" ? 0 : 2);
  expect(diagnostics).toEqual([
    { outcome: "claimed", phase: "claim" },
    { outcome: "integrity", phase: "continuation", code: "REFERENCE_EVENT_MISMATCH" },
    { outcome: "blocked", phase: "continuation" },
  ]);
});

async function expireLease(id: string) {
  await observer.query(`
    UPDATE jungle.pending_reference_jobs SET lease_until=date_trunc('milliseconds',clock_timestamp()) - interval '1 second'
    WHERE transaction_id=$1 AND lease_token IS NOT NULL
  `, [id]);
}

test("IMP4 stale claim loses to takeover before the wallet lock and a later lease can recover", async () => {
  const wallet = "rw-takeover";
  await insertWallet(observer, wallet, "1000");
  const { transactionId } = await pending(command(wallet, "takeover", "WIN", "arrived"));
  await submit(command(wallet, "arrived", "BET"));
  const ready = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  const first = injected(await instance(), repos => ({
    ...repos, wallets: { ...repos.wallets, async lockAndRead(id) {
      // The paused actor has entered continuation but holds no wallet/job lock.
      ready.resolve();
      await resume.promise;
      return repos.wallets.lockAndRead(id);
    } },
  }));
  const underway = first.runOnce();
  try {
    await ready.promise;
    await expireLease(transactionId);
    const claimant = await instance();
    const replacement = await claimant.unitOfWork.run(({ jobs: repo }) => repo.claim("replacement"));
    expect(replacement?.transactionId).toBe(transactionId);
  } finally {
    resume.resolve();
    await underway;
  }
  expect(await underway).toBe("stale");
  expect(await oracle(transactionId)).toMatchObject({ status: "PENDING_REFERENCE", lease_token: "replacement", movements: 0 });
  await expireLease(transactionId);
  expect(await new ReferenceWorker((await instance()).unitOfWork).runOnce()).toBe("processed");
  expect(await oracle(transactionId)).toMatchObject({ status: "PROCESSED", movements: 1, attempts: "3" });
});

test("IMP4 expires the lease between financial writes and the actual fence, so PostgreSQL rolls them all back", async () => {
  const wallet = "rw-fence";
  await insertWallet(observer, wallet, "1000");
  const { transactionId } = await pending(command(wallet, "fence", "WIN", "target"));
  await submit(command(wallet, "target", "BET"));
  const before = await oracle(transactionId);
  const gate = Promise.withResolvers<void>();
  const worker = injected(await instance(), repos => ({
    ...repos,
    wallets: { ...repos.wallets, async lockAndRead(id) {
      // Alter only the mutable lease before any financial lock has been taken.
      await observer.query(`
        UPDATE jungle.pending_reference_jobs SET lease_until=date_trunc('milliseconds',clock_timestamp()) + interval '1 second'
        WHERE transaction_id=$1
      `, [transactionId]);
      gate.resolve();
      return repos.wallets.lockAndRead(id);
    } },
    jobs: { ...repos.jobs, async update(claim, update) {
      await gate.promise;
      expect((await oracle(transactionId)).status).toBe("PENDING_REFERENCE");
      const lease = +(await readJob(transactionId)).lease_until;
      const until = performance.now() + 2500;
      while (await dbNow() < lease) {
        if (performance.now() > until) throw new Error("DB lease did not expire");
        await Bun.sleep(10);
      }
      const applied = await repos.jobs.update(claim, update);
      expect(applied).toBe(false);
      return applied;
    } },
  }));
  expect(await worker.runOnce()).toBe("stale");
  const rolledBack = await oracle(transactionId);
  expect(rolledBack).toEqual({ ...before, attempts: "1", lease_token: expect.any(String) });
  expect(await events(transactionId, wallet)).toHaveLength(1);
  expect(await new ReferenceWorker((await instance()).unitOfWork).runOnce()).toBe("processed");
  expect(await oracle(transactionId)).toMatchObject({ attempts: "2", movements: 1, balance: "1000" });
});

test.each(["status", "wallet", "ledger", "outbox-first", "outbox-second", "fence"] as const)(
  "IMP4 fault after %s leaves zero partial effects and a reopened worker commits once",
  async stage => {
    const wallet = "rw-fault-" + stage;
    await insertWallet(observer, wallet, "1000");
    const request = command(wallet, "waiting", "WIN", "target");
    const initial = await pending(request);
    const id = initial.transactionId;
    await submit(command(wallet, "target", "BET"));
    const unchanged = await oracle(id);
    const initialEvents = await events(id, wallet);
    const source = await instance();
    let injectedFailures = 0;
    let outboxes = 0;
    const fail = async () => {
      expect(await oracle(id)).toMatchObject({ status: "PENDING_REFERENCE", balance: "900", movements: 0 });
      expect(await events(id, wallet)).toEqual(initialEvents);
      injectedFailures++;
      throw new Error("controlled stage failure");
    };
    const worker = injected(source, repos => ({
      ...repos,
      wagers: { ...repos.wagers, async update(...args) {
        await repos.wagers.update(...args);
        if (stage === "status") await fail();
      } },
      wallets: { ...repos.wallets, async update(...args) {
        await repos.wallets.update(...args);
        if (stage === "wallet") await fail();
      } },
      ledger: { ...repos.ledger, async append(...args) {
        await repos.ledger.append(...args);
        if (stage === "ledger") await fail();
      } },
      outbox: { ...repos.outbox, async enqueue(...args) {
        await repos.outbox.enqueue(...args);
        outboxes++;
        if ((stage === "outbox-first" && outboxes === 1) || (stage === "outbox-second" && outboxes === 2)) await fail();
      } },
      jobs: { ...repos.jobs, async update(...args) {
        const count = await repos.jobs.update(...args);
        if (stage === "fence") {
          expect(count).toBe(true);
          await fail();
        }
        return count;
      } },
    }));
    expect(await worker.runOnce()).toBe("recoverable");
    expect(injectedFailures).toBe(1);
    expect(await oracle(id)).toEqual({ ...unchanged, attempts: "1", lease_token: expect.any(String) });
    await source.close();
    await expireLease(id);
    let reclaimedId: string | undefined;
    const restart = injected(await instance(), repos => ({
      ...repos, jobs: { ...repos.jobs, async claim(token) {
        const claimed = await repos.jobs.claim(token);
        reclaimedId = claimed?.transactionId;
        return claimed;
      } },
    }));
    const result = await restart.runOnce();
    if (result !== "processed") {
      const job = await readJob(id);
      console.log("Restart claim diagnostic", {
        expectedJob: reclaimedId === id, result, attempts: job.attempts, lease: job.lease_until, now: new Date(await dbNow()),
      });
    }
    expect(reclaimedId).toBe(id);
    expect(result).toBe("processed");
    expect(await oracle(id)).toMatchObject({ status: "PROCESSED", balance: "1000", movements: 1, attempts: "2", lease_token: null });
    expect(await events(id, wallet)).toHaveLength(3);
    expect(await db.financialEngine.execute(request)).toEqual({ outcome: "accepted", snapshot: initial, idempotentReplay: true });
  },
);

test.each([
  ["claim-before", 1, false, "recoverable", "uncertain-claim"],
  ["claim-after", 1, true, "processed", "uncertain-claim"],
  ["financial-before", 2, false, "processed", "uncertain"],
  ["financial-after", 2, true, "observed-terminal", "uncertain"],
] as const)("IMP4 %s COMMIT acknowledgment boundary preserves durable attribution and effects",
  async (label, ordinal, send, expected, uncertainty) => {
    const wallet = "rw-ack-" + label;
    await insertWallet(observer, wallet, "1000");
    const request = command(wallet, "waiting", "WIN", "target");
    const initial = await pending(request);
    const id = initial.transactionId;
    await submit(command(wallet, "target", "BET"));
    const diagnosed: ReferenceDiagnostic[] = [];
    let commits = 0;
    let boundaryObserved = false;
    const persistence = await instance({ referenceWorker: { diagnostics: event => diagnosed.push(event) } }, async (verb, finish) => {
      if (verb !== "COMMIT" || ++commits !== ordinal) return finish();
      expect(await oracle(id)).toMatchObject({ status: "PENDING_REFERENCE", movements: 0 });
      if (send) {
        await finish();
        expect(await oracle(id)).toMatchObject(ordinal === 1
          ? { status: "PENDING_REFERENCE", lease_token: expect.any(String), attempts: "1", movements: 0 }
          : { status: "PROCESSED", lease_token: null, completed_at: expect.any(Date), movements: 1 });
      }
      boundaryObserved = true;
      throw new Error("controlled lost acknowledgment");
    });
    expect(await persistence.references!.worker.runOnce()).toBe(expected);
    expect(boundaryObserved).toBe(true);
    expect(diagnosed.some(event => event.outcome === uncertainty)).toBe(true);
    if (label === "financial-after") {
      expect(diagnosed.some(event => event.outcome === "processed")).toBe(false);
      expect(diagnosed).toContainEqual({ outcome: "observed-terminal", phase: "continuation" });
    }
    if (label === "claim-before") {
      expect(await oracle(id)).toMatchObject({ status: "PENDING_REFERENCE", movements: 0, attempts: "0", lease_token: null });
      expect(await new ReferenceWorker((await instance()).unitOfWork).runOnce()).toBe("processed");
    }
    expect(await oracle(id)).toMatchObject({
      status: "PROCESSED", movements: 1, balance: "1000", attempts: "1", lease_token: null, blocked_at: null,
    });
    expect(await events(id, wallet)).toHaveLength(3);
    expect(await db.financialEngine.execute(request)).toEqual({ outcome: "accepted", snapshot: initial, idempotentReplay: true });
  });

test("IMP4 unconfirmed ROLLBACK never blocks an integrity anomaly and leaves the next owner able to diagnose", async () => {
  const wallet = "rw-rollback-unknown";
  const id = "rw-unknown-event";
  await insertWallet(observer, wallet, "1000");
  await historic(wallet, id, "WIN", "target", await dbNow() + 60_000, { event: "missing" });
  await submit(command(wallet, "target", "BET"));
  const diagnostics: ReferenceDiagnostic[] = [];
  let rollbacks = 0;
  const worker = (await instance({ referenceWorker: { diagnostics: event => diagnostics.push(event) } }, async (verb, finish) => {
    await finish();
    if (verb === "ROLLBACK" && ++rollbacks === 1) throw new Error("controlled rollback acknowledgment loss");
  })).references!.worker;
  expect(await worker.runOnce()).toBe("recoverable");
  expect(rollbacks).toBe(2);
  expect(diagnostics).toContainEqual({ outcome: "uncertain", phase: "continuation", boundary: "rollback" });
  expect(await oracle(id)).toMatchObject({ status: "PENDING_REFERENCE", movements: 0, blocked_at: null, completed_at: null });
  await expireLease(id);
  expect(await new ReferenceWorker(db.unitOfWork).runOnce()).toBe("blocked");
});

test("IMP4 three real lock timeouts exhaust one claim and schedule DB-clock post-TTL backoff", async () => {
  const wallet = "rw-retry";
  const id = "rw-overdue-lock";
  await insertWallet(observer, wallet, "1000");
  await historic(wallet, id, "WIN", "target", await dbNow() - 60_000);
  const blocker = newClient();
  await blocker.connect();
  await blocker.query("BEGIN");
  await blocker.query("SELECT id FROM jungle.wallets WHERE id=$1 FOR NO KEY UPDATE", [wallet]);
  const diagnostics: ReferenceDiagnostic[] = [];
  let rollbacks = 0;
  let releasedAt = 0;
  const persistence = await instance({ referenceWorker: { diagnostics: event => diagnostics.push(event) } }, async (verb, finish) => {
    await finish();
    if (verb === "ROLLBACK" && ++rollbacks === 3) {
      releasedAt = await dbNow();
      await blocker.query("ROLLBACK");
    }
  });
  try {
    expect(await persistence.references!.worker.runOnce()).toBe("recoverable");
    expect(rollbacks).toBe(3);
    expect(diagnostics.filter(event => event.outcome === "retry")).toEqual([
      { outcome: "retry", phase: "continuation", attempt: 1, code: "55P03" },
      { outcome: "retry", phase: "continuation", attempt: 2, code: "55P03" },
    ]);
    const job = await readJob(id);
    expect(job).toMatchObject({
      attempts: "1", lease_token: null, blocked_at: null, completed_at: null, last_error_code: "REFERENCE_INFRASTRUCTURE",
    });
    expect(+job.next_attempt_at).toBeWithin(releasedAt + 2_000, releasedAt + 2_500);
    await persistence.references!.worker.runOnce();
    expect((await readJob(id)).attempts).toBe("1");
    expect(await oracle(id)).toMatchObject({ status: "PENDING_REFERENCE", movements: 0 });
  } finally {
    if (rollbacks < 3) await blocker.query("ROLLBACK");
    await blocker.end();
  }
}, 15_000);

test("IMP4 opt-in Nest lifecycle drains and releases a committed claim with no effect", async () => {
  const plain = await createApplicationContext({ postgres: {} });
  try { expect(() => plain.get(REFERENCE_WORKER)).toThrow(); } finally { await plain.close(); }
  const wallet = "rw-drain";
  await insertWallet(observer, wallet, "1000");
  const initial = await pending(command(wallet, "waiting", "WIN", "target"));
  const id = initial.transactionId;
  const claimSent = Promise.withResolvers<void>();
  const acknowledgeClaim = Promise.withResolvers<void>();
  let hold = true;
  const persistence = await instance({ referenceWorker: { slots: 1, pollMs: 10 } }, async (verb, finish) => {
    await finish();
    if (verb === "COMMIT" && hold) {
      hold = false;
      claimSent.resolve();
      await acknowledgeClaim.promise;
    }
  });
  const { scheduler } = persistence.references!;
  expect((await readJob(id)).attempts).toBe("0");
  scheduler.start();
  try {
    await claimSent.promise;
    const stopping = scheduler.stop();
    acknowledgeClaim.resolve();
    expect(await stopping).toBe(true);
  } finally {
    acknowledgeClaim.resolve();
    await scheduler.stop();
  }
  expect(await oracle(id)).toMatchObject({ status: "PENDING_REFERENCE", movements: 0, attempts: "1", lease_token: null });
  await persistence.close();

  await submit(command(wallet, "target", "BET"));
  const terminal = Promise.withResolvers<void>();
  const context = await createApplicationContext({ postgres: { referenceWorker: {
    slots: 1, pollMs: 10, diagnostics: event => { if (event.outcome === "processed") terminal.resolve(); },
  } } });
  try {
    const { scheduler: later } = context.get<NonNullable<Persistence["references"]>>(REFERENCE_WORKER);
    expect((await readJob(id)).attempts).toBe("1");
    later.start();
    await terminal.promise;
  } finally {
    await context.close();
  }
  expect(await oracle(id)).toMatchObject({ status: "PROCESSED", movements: 1, attempts: "2", lease_token: null });
});

test("IMP4 terminal wager with incomplete job is an integrity diagnostic without a new financial outcome", async () => {
  const wallet = "rw-inconsistent";
  const id = "rw-legacy-terminal";
  await insertWallet(observer, wallet, "1000");
  await historic(wallet, id, "WIN", "target", await dbNow() - 30_000);
  await observer.query(`
    UPDATE jungle.wager_transactions
    SET status='REJECTED',failure_code='REFERENCE_NOT_FOUND',terminal_result=$2 WHERE id=$1
  `, [id, {
    snapshotVersion: 1, transactionId: id, status: "REJECTED", result: "BUSINESS_REJECTION", failureCode: "REFERENCE_NOT_FOUND",
  }]);
  const diagnostics: ReferenceDiagnostic[] = [];
  expect(await new ReferenceWorker(db.unitOfWork, data => diagnostics.push(data)).runOnce()).toBe("recoverable");
  expect(diagnostics).toContainEqual({ outcome: "integrity", phase: "continuation", code: "REFERENCE_STATE_MISMATCH" });
  expect(await oracle(id)).toMatchObject({
    status: "REJECTED", failure_code: "REFERENCE_NOT_FOUND", movements: 0, blocked_at: null, completed_at: null,
  });
  expect(await events(id, wallet)).toHaveLength(1);
});

test("IMP4 stops an expired owner at the locked read before evaluating the reference", async () => {
  const wallet = "rw-expired-owner";
  await insertWallet(observer, wallet, "1000");
  const { transactionId } = await pending(command(wallet, "expiring", "WIN", "target"));
  await submit(command(wallet, "target", "BET"));
  let reads = 0;
  const worker = injected(await instance(), repos => ({
    ...repos,
    wallets: { ...repos.wallets, async lockAndRead(id) {
      await expireLease(transactionId);
      return repos.wallets.lockAndRead(id);
    } },
    wagers: { ...repos.wagers, async findByProviderReference(...args) {
      reads++;
      return repos.wagers.findByProviderReference(...args);
    } },
  }));
  expect(await worker.runOnce()).toBe("expired");
  expect(reads).toBe(0);
  expect(await oracle(transactionId)).toMatchObject({ status: "PENDING_REFERENCE", movements: 0 });
  expect(await new ReferenceWorker(db.unitOfWork).runOnce()).toBe("processed");
});

test("IMP4 acquisition and retries share the original monotonic budget", async () => {
  const wallet = "rw-budget";
  const id = "rw-budget-pending";
  await insertWallet(observer, wallet, "1000");
  await historic(wallet, id, "WIN", "target", await dbNow() + 60_000);
  const blocker = newClient();
  await blocker.connect();
  await blocker.query("BEGIN");
  await blocker.query("SELECT id FROM jungle.wallets WHERE id=$1 FOR NO KEY UPDATE", [wallet]);
  let gap = 0;
  let entries = 0;
  const diagnostics: ReferenceDiagnostic[] = [];
  const persistence = await instance();
  const worker = new ReferenceWorker({
    run(work, budget) {
      entries++;
      return persistence.unitOfWork.run(work, budget);
    },
  }, event => diagnostics.push(event), {
    now: () => performance.now() + gap,
    random: () => 0.5,
    async sleep() { gap += 10_000; },
  });
  try {
    expect(await worker.runOnce()).toBe("recoverable");
    expect(entries).toBe(2);
    expect(diagnostics).toContainEqual({ outcome: "retry", phase: "continuation", attempt: 1, code: "55P03" });
    expect(await oracle(id)).toMatchObject({
      status: "PENDING_REFERENCE", attempts: "1", lease_token: expect.any(String), movements: 0, blocked_at: null,
    });
  } finally {
    await blocker.query("ROLLBACK");
    await blocker.end();
  }
});

test("IMP4 continuation owns the wallet before waiting on its wager and leaves the job unlocked", async () => {
  const wallet = "rw-wager-lock";
  await insertWallet(observer, wallet, "1000");
  const { transactionId } = await pending(command(wallet, "waiting", "WIN", "target"));
  await submit(command(wallet, "target", "BET"));
  const blocker = newClient();
  await blocker.connect();
  await blocker.query("BEGIN");
  await blocker.query("SELECT id FROM jungle.wager_transactions WHERE id=$1 FOR NO KEY UPDATE", [transactionId]);
  const working = new ReferenceWorker((await instance()).unitOfWork).runOnce();
  try {
    await waitForLock(observer, 'from "jungle"."wager_transactions"');
    await sqlViolation(observer.query("SELECT id FROM jungle.wallets WHERE id=$1 FOR NO KEY UPDATE NOWAIT", [wallet]), "55P03");
    const job = await observer.query(
      "SELECT transaction_id FROM jungle.pending_reference_jobs WHERE transaction_id=$1 FOR UPDATE NOWAIT", [transactionId],
    );
    expect(job.rows).toEqual([{ transaction_id: transactionId }]);
  } finally {
    await blocker.query("COMMIT");
    await blocker.end();
    await working;
  }
  expect(await working).toBe("processed");
});
