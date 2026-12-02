import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
import { createPostgresPersistence, type PostgresApplicationOptions } from "../../src/bootstrap/postgres";
import { REFERENCE_WORKER, createApplicationContext } from "../../src/bootstrap/application-context";
import { integrationEvent } from "../../src/financial/application/integration-events";
import { validateWagerCommand } from "../../src/financial/application/wager-command";
import type { ReferenceJob, ReferenceRepositories, ReferenceUpdate } from "../../src/messaging/application/reference-persistence";
import { ReferenceWorker, type ReferenceDiagnostic } from "../../src/messaging/application/reference-worker";
import type { TransactionBoundary } from "../../src/shared/infrastructure/persistence/postgres-database";
import { OpenWallet } from "../../src/financial/application/open-wallet";
import { amount, insertWallet, newClient, sqlViolation, waitForLock } from "./fixtures";
import { inspectWallet } from "./val001-oracle";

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

function observedWorker(
  persistence: Persistence,
  change: (repos: ReferenceRepositories) => ReferenceRepositories = repos => repos,
  previousToken?: string,
) {
  const claims: Array<{
    id: string; at: number; leaseUntil: number | null; tokenMatches: boolean; replacesPrevious: boolean | undefined;
  }> = [];
  const locks: Array<{
    id: string; at: number; leaseUntil: number | null; status: string | undefined; tokenMatches: boolean;
  }> = [];
  const fences: Array<{ id: string; action: ReferenceUpdate["action"]; applied: boolean; tokenMatches: boolean }> = [];
  let ownToken: string | undefined;
  const worker = injected(persistence, repos => {
    let lockedJob: ReferenceJob | undefined;
    let lockedStatus: string | undefined;
    return change({
      ...repos,
      wagers: { ...repos.wagers, async lockAndRead(id) {
        const wager = await repos.wagers.lockAndRead(id);
        lockedStatus = wager?.transaction.status;
        return wager;
      } },
      jobs: {
        ...repos.jobs,
        async claim(token) {
          const job = await repos.jobs.claim(token);
          ownToken = token;
          if (job) claims.push({
            id: job.transactionId, leaseUntil: job.leaseUntil, at: await repos.databaseNow(),
            tokenMatches: job.leaseToken === token, replacesPrevious: previousToken === undefined ? undefined : token !== previousToken,
          });
          return job;
        },
        async lockAndRead(id) {
          lockedJob = await repos.jobs.lockAndRead(id);
          return lockedJob;
        },
        async update(claim, update) {
          const applied = await repos.jobs.update(claim, update);
          fences.push({ id: claim.transactionId, action: update.action, applied, tokenMatches: claim.token === ownToken });
          return applied;
        },
      },
      async databaseNow() {
        const at = await repos.databaseNow();
        if (lockedJob) locks.push({
          id: lockedJob.transactionId, at, leaseUntil: lockedJob.leaseUntil, status: lockedStatus,
          tokenMatches: lockedJob.leaseToken === ownToken,
        });
        return at;
      },
    });
  });
  return { worker, claims, locks, fences };
}

function expectActiveSample(sample: { id: string; at: number; leaseUntil: number | null; tokenMatches: boolean }, id: string) {
  expect(sample).toMatchObject({ id, tokenMatches: true });
  expect(sample.leaseUntil).toBeGreaterThan(sample.at);
}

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
  await openExpiryWallet(wallet);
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
  const expired = await assertExpiry(worker, wallet, "rw-expired-absent", "REFERENCE_NOT_FOUND", 1000n, 3n);
  await assertLateBet(worker, wallet, "other-provider", "rw-expired-absent", expired);
  const lateTerminal = await oracle("rw-expired-absent");
  expect(lateTerminal).toMatchObject({
    status: expired.terminal.status, failure_code: expired.terminal.failure_code,
    terminal_result: expired.terminal.terminal_result, movements: 0,
  });
  expect(lateTerminal.completed_at).toEqual(expired.terminal.completed_at);
  await historic(wallet, "rw-expired-pending", "ROLLBACK", "nested-target", now - 1000);
  const expiredPending = await assertExpiry(worker, wallet, "rw-expired-pending",
    "REFERENCE_NOT_PROCESSED_TIMEOUT", 900n, 4n);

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

  expect(await submit(command(wallet, "nonexistent-bet", "BET"))).toMatchObject({ status: "PROCESSED" });
  await due(waitingTarget.transactionId);
  expect(await worker.runOnce()).toBe("processed");
  expect(await oracle(waitingTarget.transactionId)).toMatchObject({ status: "PROCESSED", movements: 1 });
  await assertNotRevived(worker, wallet, "rw-expired-pending", expiredPending, [
    { kind: "BET", direction: "DEBIT", amount: 100n, version: 5n },
    { kind: "WIN", direction: "CREDIT", amount: 100n, version: 6n },
  ], 900n);
});

async function openExpiryWallet(wallet: string) {
  let sequence = 0;
  const opening = new OpenWallet(db.unitOfWork, () => sequence++ === 0 ? wallet : `${wallet}-opening-${sequence}`);
  await opening.execute({ playerId: wallet, initialBalance: amount("10.00") });
}

function logExpiryEvidence(evidence: object) {
  console.log("VAL-001 C7 " + JSON.stringify(evidence, (_key, value) =>
    typeof value === "bigint" ? value.toString() : value));
}

async function assertExpiry(
  worker: ReferenceWorker, wallet: string, id: string,
  failureCode: "REFERENCE_NOT_FOUND" | "REFERENCE_NOT_PROCESSED_TIMEOUT", balance: bigint, version: bigint,
) {
  const pendingResult = await oracle(id);
  expect(pendingResult).toMatchObject({
    status: "PENDING_REFERENCE", failure_code: null, terminal_result: null, completed_at: null, movements: 0,
  });
  const pendingEvents = await events(id, wallet);
  expect(pendingEvents).toMatchObject([{
    event_type: "WagerTransactionPendingReference", valid_group: true, valid_dedup: true,
    payload: { data: { transactionId: id, status: "PENDING_REFERENCE" } },
  }]);
  const expiry = +(await readJob(id)).expires_at;
  expect(await dbNow()).toBeGreaterThanOrEqual(expiry);
  const before = await inspectWallet(observer, wallet);
  const outcome = await worker.runOnce();
  const after = await inspectWallet(observer, wallet);
  expect(outcome).toBe("rejected");
  expect(before).toMatchObject({ consistent: true, stored: balance, calculated: balance, version });
  expect(before.effects).toHaveLength(Number(version));
  expect(before.effects[0]).toEqual({ kind: "OPENING", direction: "CREDIT", amount: 1000n, version: 1n });
  expect(after).toEqual(before);

  const terminal = await oracle(id);
  expect(terminal).toMatchObject({
    status: "REJECTED", failure_code: failureCode, reference_transaction_id: null,
    terminal_result: { snapshotVersion: 1, transactionId: id, status: "REJECTED", result: "BUSINESS_REJECTION", failureCode },
    initial_result: pendingResult.initial_result, processed_at: null,
    blocked_at: null, lease_token: null, attempts: "1", movements: 0,
  });
  // Bun replaces fields matched by expect.any in toMatchObject with the matcher itself.
  expect(terminal.completed_at).toBeInstanceOf(Date);
  const completedAt = Date.prototype.getTime.call(terminal.completed_at);
  expect(Number.isFinite(completedAt)).toBe(true);
  expect(completedAt).toBeGreaterThanOrEqual(expiry);
  const outbox = await events(id, wallet);
  expect(outbox).toHaveLength(2);
  expect(outbox[0]).toEqual(pendingEvents[0]);
  expect(outbox[1]).toMatchObject({
    event_type: "WagerTransactionRejected", valid_group: true, valid_dedup: true,
    payload: { data: { transactionId: id, status: "REJECTED", failureCode } },
  });
  logExpiryEvidence({
    id, before, after, ledgerCount: after.effects.length, outcome, expiry, completedAt: terminal.completed_at,
    status: terminal.status, terminalResult: terminal.terminal_result, movements: terminal.movements,
    events: outbox.map(row => row.event_type), attempts: terminal.attempts,
  });
  return { terminal, outbox, after };
}

async function assertNotRevived(
  worker: ReferenceWorker, wallet: string, id: string, expired: Awaited<ReturnType<typeof assertExpiry>>,
  lateEffects: typeof expired.after.effects, lateBalance: bigint,
) {
  expect(await worker.runOnce()).toBe("idle");
  const { balance, version, ...terminal } = await oracle(id);
  expect({ ...terminal, balance: expired.terminal.balance, version: expired.terminal.version }).toEqual(expired.terminal);
  expect(await events(id, wallet)).toEqual(expired.outbox);
  const afterLateReference = await inspectWallet(observer, wallet);
  expect(afterLateReference).toMatchObject({
    consistent: true, stored: lateBalance, calculated: lateBalance,
    version: expired.after.version + BigInt(lateEffects.length),
    effects: [...expired.after.effects, ...lateEffects],
  });
  expect(afterLateReference.effects).toHaveLength(expired.after.effects.length + lateEffects.length);
  expect(balance).toBe(lateBalance.toString());
  expect(version).toBe(afterLateReference.version.toString());
  logExpiryEvidence({
    id, afterLateReference, lateEffects, status: terminal.status, terminalResult: terminal.terminal_result,
    movements: terminal.movements, completedAt: terminal.completed_at, attempts: terminal.attempts,
    events: expired.outbox.map(row => row.event_type),
  });
}

async function assertLateBet(
  worker: ReferenceWorker, wallet: string, reference: string, id: string, expired: Awaited<ReturnType<typeof assertExpiry>>,
) {
  expect(await submit(command(wallet, reference, "BET"))).toMatchObject({ status: "PROCESSED" });
  await assertNotRevived(worker, wallet, id, expired, [
    { kind: "BET", direction: "DEBIT", amount: 100n, version: expired.after.version + 1n },
  ], expired.after.stored - 100n);
}

test("VAL-001 C7 REFUND absent reference expiry reconciles wallet", async () => {
  const wallet = "val-c7-refund";
  const id = "val-c7-expired-refund";
  const reference = "val-c7-late-bet";
  await openExpiryWallet(wallet);
  await historic(wallet, id, "REFUND", reference, await dbNow() - 1000);
  const worker = new ReferenceWorker(db.unitOfWork);
  const expired = await assertExpiry(worker, wallet, id, "REFERENCE_NOT_FOUND", 1000n, 1n);
  await assertLateBet(worker, wallet, reference, id, expired);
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
  await withClaimQueue(transactionId, async assertOnlyDue => {
    const ready = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    const first = observedWorker(await instance(), repos => ({
      ...repos, wallets: { ...repos.wallets, async lockAndRead(id) {
        // The paused actor has entered continuation but holds no wallet/job lock.
        ready.resolve();
        await resume.promise;
        return repos.wallets.lockAndRead(id);
      } },
    }));
    await assertOnlyDue();
    const underway = first.worker.runOnce();
    try {
      await ready.promise;
      const held = await readJob(transactionId);
      expectActiveSample(first.claims[0], transactionId);
      expect(first.claims[0].leaseUntil).toBe(+held.lease_until);
      await expireLease(transactionId);
      expect(+(await readJob(transactionId)).lease_until).toBeLessThanOrEqual(await dbNow());
      await assertOnlyDue();
      const claimant = await instance();
      const replacement = await claimant.unitOfWork.run(({ jobs: repo }) => repo.claim("replacement"));
      expect(replacement?.transactionId).toBe(transactionId);
      const replacementEvidence = {
        id: replacement?.transactionId, activeAt: await dbNow(), leaseUntil: replacement?.leaseUntil,
        tokenMatches: replacement?.leaseToken === "replacement", changedToken: replacement?.leaseToken !== held.lease_token,
      };
      expect(replacementEvidence).toMatchObject({ id: transactionId, tokenMatches: true, changedToken: true });
      expect(replacementEvidence.leaseUntil).toBeGreaterThan(replacementEvidence.activeAt);
      console.log("Takeover claim", replacementEvidence);
    } finally {
      resume.resolve();
      await underway;
    }
    console.log("Stale owner observed after takeover", { claims: first.claims, locks: first.locks, fences: first.fences });
    expect(await underway).toBe("stale");
    expect(first.claims).toHaveLength(1);
    expect(first.locks).toEqual([expect.objectContaining({ id: transactionId, status: "PENDING_REFERENCE", tokenMatches: false })]);
    expect(first.locks[0].leaseUntil).toBeGreaterThan(first.locks[0].at);
    expect(first.fences).toEqual([]);
    expect(await oracle(transactionId)).toMatchObject({ status: "PENDING_REFERENCE", lease_token: "replacement", movements: 0 });
    await expireLease(transactionId);
    await assertOnlyDue();
    expect(await new ReferenceWorker((await instance()).unitOfWork).runOnce()).toBe("processed");
    expect(await oracle(transactionId)).toMatchObject({ status: "PROCESSED", movements: 1, attempts: "3" });
  });
});

test("IMP4 expires the lease between financial writes and the actual fence, so PostgreSQL rolls them all back", async () => {
  const wallet = "rw-fence";
  await insertWallet(observer, wallet, "1000");
  const { transactionId } = await pending(command(wallet, "fence", "WIN", "target"));
  await submit(command(wallet, "target", "BET"));
  await withClaimQueue(transactionId, async assertOnlyDue => {
    const before = await oracle(transactionId);
    let fenceClock: { leaseUntil: number; at: number } | undefined;
    const attempt = observedWorker(await instance(), repos => ({
      ...repos,
      wallets: { ...repos.wallets, async lockAndRead(id) {
        // Alter only the mutable lease before any financial lock has been taken.
        await observer.query(`
          UPDATE jungle.pending_reference_jobs SET lease_until=date_trunc('milliseconds',clock_timestamp()) + interval '1 second'
          WHERE transaction_id=$1
        `, [transactionId]);
        return repos.wallets.lockAndRead(id);
      } },
      jobs: { ...repos.jobs, async update(claim, update) {
        expect((await oracle(transactionId)).status).toBe("PENDING_REFERENCE");
        const lease = +(await readJob(transactionId)).lease_until;
        const until = performance.now() + 2500;
        while (await dbNow() < lease) {
          if (performance.now() > until) throw new Error("DB lease did not expire");
          await Bun.sleep(10);
        }
        fenceClock = { leaseUntil: lease, at: await dbNow() };
        const applied = await repos.jobs.update(claim, update);
        expect(applied).toBe(false);
        return applied;
      } },
    }));
    await assertOnlyDue();
    const result = await attempt.worker.runOnce();
    console.log("Expired lease at fence", { claims: attempt.claims, locks: attempt.locks, clock: fenceClock, fences: attempt.fences });
    expect(result).toBe("stale");
    expect(attempt.locks).toHaveLength(1);
    expect(attempt.locks[0].status).toBe("PENDING_REFERENCE");
    expectActiveSample(attempt.locks[0], transactionId);
    expect(fenceClock).toBeDefined();
    expect(fenceClock!.leaseUntil).toBeLessThanOrEqual(fenceClock!.at);
    expect(attempt.fences).toEqual([{ id: transactionId, action: "complete", applied: false, tokenMatches: true }]);
    const rolledBack = await oracle(transactionId);
    expect(rolledBack).toEqual({ ...before, attempts: "1", lease_token: expect.any(String) });
    expect(await events(transactionId, wallet)).toHaveLength(1);
    await assertOnlyDue();
    expect(await new ReferenceWorker((await instance()).unitOfWork).runOnce()).toBe("processed");
    expect(await oracle(transactionId)).toMatchObject({ attempts: "2", movements: 1, balance: "1000" });
  });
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
    await withClaimQueue(id, async assertOnlyDue => {
      const unchanged = await oracle(id);
      const initialEvents = await events(id, wallet);
      let confirmedRollbacks = 0;
      const source = await instance({}, async (verb, finish) => {
        await finish();
        if (verb === "ROLLBACK") confirmedRollbacks++;
      });
      let injectedFailures = 0;
      let outboxes = 0;
      const fail = async () => {
        expect(await oracle(id)).toMatchObject({ status: "PENDING_REFERENCE", balance: "900", movements: 0 });
        expect(await events(id, wallet)).toEqual(initialEvents);
        injectedFailures++;
        throw new Error("controlled stage failure");
      };
      const first = observedWorker(source, repos => ({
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
      await assertOnlyDue();
      const initialOutcome = await first.worker.runOnce();
      const beforeRestart = await oracle(id);
      expect(initialOutcome).toBe("recoverable");
      expect(confirmedRollbacks).toBe(1);
      expect(first.claims).toHaveLength(1);
      expectActiveSample(first.claims[0], id);
      expect(first.locks).toHaveLength(1);
      expect(first.locks[0].status).toBe("PENDING_REFERENCE");
      expectActiveSample(first.locks[0], id);
      expect(first.fences).toEqual(stage === "fence" ? [{ id, action: "complete", applied: true, tokenMatches: true }] : []);
      expect(injectedFailures).toBe(1);
      expect(beforeRestart).toEqual({ ...unchanged, attempts: "1", lease_token: expect.any(String) });
      await source.close();
      await expireLease(id);
      const expiredJob = await readJob(id);
      expect(expiredJob.lease_until).toBeInstanceOf(Date);
      expect(expiredJob.lease_token === beforeRestart.lease_token).toBe(true);
      const expired = { at: await dbNow(), until: +expiredJob.lease_until };
      expect(expired.until).toBeLessThanOrEqual(expired.at);
      const resumed = observedWorker(await instance(), undefined, beforeRestart.lease_token);
      await assertOnlyDue();
      const result = await resumed.worker.runOnce();
      if (stage === "status" || result !== "processed") {
        console.log("Restart evidence", JSON.stringify({
          stage, initialOutcome, confirmedRollbacks, expired, result,
          initial: { claims: first.claims, locks: first.locks, fences: first.fences },
          restart: { claims: resumed.claims, locks: resumed.locks, fences: resumed.fences },
        }));
      }
      expect(resumed.claims).toHaveLength(1);
      expectActiveSample(resumed.claims[0], id);
      expect(resumed.claims[0].replacesPrevious).toBe(true);
      expect(resumed.locks).toHaveLength(1);
      expect(resumed.locks[0].status).toBe("PENDING_REFERENCE");
      expectActiveSample(resumed.locks[0], id);
      expect(resumed.fences).toEqual([{ id, action: "complete", applied: true, tokenMatches: true }]);
      expect(result).toBe("processed");
      expect(await oracle(id)).toMatchObject({ status: "PROCESSED", balance: "1000", movements: 1, attempts: "2", lease_token: null });
      expect(await events(id, wallet)).toHaveLength(3);
      expect(await db.financialEngine.execute(request)).toEqual({ outcome: "accepted", snapshot: initial, idempotentReplay: true });
    });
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

// Exclude unrelated rows from SKIP LOCKED without altering their schedules.
// The working session locks only its own candidate and there is no scheduler.
async function withClaimQueue<T>(id: string, work: (assertOnlyDue: () => Promise<void>) => Promise<T>): Promise<T> {
  const isolation = newClient();
  await isolation.connect();
  try {
    await isolation.query("BEGIN");
    await isolation.query(`
      SELECT transaction_id FROM jungle.pending_reference_jobs
      WHERE transaction_id<>$1 AND completed_at IS NULL AND blocked_at IS NULL FOR UPDATE NOWAIT
    `, [id]);
    const assertOnlyDue = async () => {
      const { rows } = await observer.query(`
        SELECT transaction_id FROM jungle.pending_reference_jobs
        WHERE completed_at IS NULL AND blocked_at IS NULL AND attempts < 9223372036854775807
          AND next_attempt_at <= date_trunc('milliseconds',statement_timestamp())
          AND (lease_until IS NULL OR lease_until <= date_trunc('milliseconds',statement_timestamp()))
        FOR UPDATE SKIP LOCKED
      `);
      expect(rows).toEqual([{ transaction_id: id }]);
    };
    return await work(assertOnlyDue);
  } finally {
    await isolation.query("ROLLBACK");
    await isolation.end();
  }
}

async function recordTerminalFixture(
  input: ReturnType<typeof command> & { kind: "WIN" | "REFUND" | "ROLLBACK" }, id: string, targetId: string,
  direction: "DEBIT" | "CREDIT", before: string, after: string,
) {
  const wallet = input.walletId;
  const money = (amount: string) => ({ amount, currency: "BRL" });
  const balanceBefore = money(before);
  const balanceAfter = money(after);
  const at = new Date(await dbNow());
  const signed = direction === "DEBIT" ? -100 : 100;
  await observer.query("BEGIN");
  try {
    const { rows: [effect] } = await observer.query(`
      UPDATE jungle.wallets SET balance_minor=balance_minor+$2, version=version+1, updated_at=$3
      WHERE id=$1 RETURNING version, balance_minor
    `, [wallet, signed, at]);
    const version = Number(effect.version);
    await observer.query(`
      UPDATE jungle.wager_transactions SET status='PROCESSED', processed_at=$2, reference_transaction_id=$3,
        terminal_result=$4 WHERE id=$1 AND status='PENDING_REFERENCE'
    `, [id, at, targetId, { snapshotVersion: 1, transactionId: id, status: "PROCESSED", result: "SUCCESS", balance: balanceAfter }]);
    await observer.query(`
      INSERT INTO jungle.wallet_ledger_entries
        (id, wallet_id, transaction_id, currency, direction, amount_minor, balance_before_minor, balance_after_minor,
         wallet_version, created_at)
      VALUES ($1, $2, $3, 'BRL', $4, 100, $5::numeric-$6::numeric, $5, $7, $8)
    `, [wallet + "-wrong-ledger", wallet, id, direction, effect.balance_minor, signed, version, at]);
    const envelopes = [
      integrationEvent("WagerTransactionProcessed", {
        origin: "EXTERNAL", status: "PROCESSED", transactionId: id, walletId: wallet, playerId: wallet,
        providerId: input.providerId, externalTransactionId: input.externalTransactionId, kind: input.kind,
        money: input.money, roundId: input.roundId, gameId: input.gameId,
        referenceExternalTransactionId: input.referenceExternalTransactionId,
      }, { ...trace, eventId: wallet + "-wrong-processed", aggregateId: wallet }, +at),
      integrationEvent("WalletBalanceChanged", {
        transactionId: id, direction, money: input.money, walletId: wallet, walletVersion: version, balanceBefore, balanceAfter,
      }, { ...trace, eventId: wallet + "-wrong-balance", aggregateId: wallet }, +at),
    ];
    for (const event of envelopes) {
      await observer.query(`
        INSERT INTO jungle.outbox_messages (id, event_type, aggregate_id, payload, occurred_at, destination, message_group_id, dedup_id)
        VALUES ($1, $2, $3, $4, $5, 'wager-events.fifo', 'wallet:'||encode(sha256(convert_to($3,'UTF8')),'hex'),
                encode(sha256(convert_to($1,'UTF8')),'hex'))
      `, [event.eventId, event.eventType, wallet, event, at]);
    }
    await observer.query(`
      UPDATE jungle.pending_reference_jobs SET completed_at=$2, lease_token=NULL, lease_until=NULL
      WHERE transaction_id=$1
    `, [id, at]);
    await observer.query("COMMIT");
  } catch (error) {
    await observer.query("ROLLBACK");
    throw error;
  }
}

test.each([
  ["direction", "WIN", "BET", "DEBIT", "9.00", "8.00"],
  ["direction", "REFUND", "BET", "DEBIT", "9.00", "8.00"],
  ["direction", "ROLLBACK", "WIN", "CREDIT", "11.00", "12.00"],
  ["direction", "ROLLBACK", "BET", "DEBIT", "9.00", "8.00"],
  ["identity", "WIN", "BET", "CREDIT", "9.00", "10.00"],
  ["amount", "REFUND", "BET", "CREDIT", "8.00", "9.00"],
] as const)("IMP4-R2 F01 rejects wrong %s for %s of %s on terminal observation",
  async (mismatch, kind, targetKind, direction, before, after) => {
    const wallet = `rw-r2-${mismatch}-${kind}-${targetKind}`;
    await insertWallet(observer, wallet, "1000");
    const input = { ...command(wallet, "waiting", kind, "target"), kind };
    const { transactionId: id } = await pending(input);
    const target = await submit(command(wallet, "target", targetKind, undefined, mismatch === "amount" ? "2.00" : "1.00"));
    const linkedId = mismatch === "identity"
      ? (await submit(command(wallet, "unrelated", "LOSS"))).transactionId : target.transactionId;
    let durable: Awaited<ReturnType<typeof oracle>> | undefined;
    let durableEvents: Awaited<ReturnType<typeof events>> | undefined;
    const diagnostics: ReferenceDiagnostic[] = [];
    const persistence = await instance({}, async (verb, finish) => {
      await finish();
      if (verb !== "COMMIT" || durable) return;
      await recordTerminalFixture(input, id, linkedId, direction, before, after);
      durable = await oracle(id);
      durableEvents = await events(id, wallet);
    });
    const result = await withClaimQueue(id, async assertOnlyDue => {
      await assertOnlyDue();
      return new ReferenceWorker(persistence.unitOfWork, event => diagnostics.push(event)).runOnce();
    });
    if (!durable || !durableEvents) throw new Error("Terminal fixture did not commit");
    expect(durable).toMatchObject({
      status: "PROCESSED", direction, movements: 1, amount: "100", completed_at: expect.any(Date),
      terminal_result: { balance: { amount: after, currency: "BRL" } },
    });
    expect(durableEvents).toHaveLength(3);
    expect(durableEvents.find(event => event.event_type === "WalletBalanceChanged")?.payload.data).toMatchObject({
      direction, balanceBefore: { amount: before }, balanceAfter: { amount: after },
    });
    expect(result).toBe("recoverable");
    expect(diagnostics).toContainEqual({ outcome: "integrity", phase: "continuation", code: "REFERENCE_EFFECT_MISMATCH" });
    expect(diagnostics.some(event => event.outcome === "observed-terminal")).toBe(false);
    expect(await oracle(id)).toEqual(durable);
    expect(await events(id, wallet)).toEqual(durableEvents);
  },
);

test.each([
  ["WIN", "BET", "CREDIT", "1000", "1100"],
  ["REFUND", "BET", "CREDIT", "1000", "900"],
  ["ROLLBACK", "WIN", "DEBIT", "1000", "1100"],
  ["ROLLBACK", "BET", "CREDIT", "1000", "1100"],
  ["ROLLBACK", "REFUND", "DEBIT", "900", "1000"],
] as const)("IMP4-R2 F01 observes delayed %s of %s after a lost COMMIT response and later wallet movement",
  async (kind, targetKind, direction, terminalBalance, currentBalance) => {
    const wallet = `rw-r2-delayed-${kind}-${targetKind}`;
    await insertWallet(observer, wallet, "1000");
    const input = command(wallet, "waiting", kind, "target");
    const initial = await pending(input);
    const id = initial.transactionId;
    if (targetKind === "REFUND") await submit(command(wallet, "bet", "BET"));
    await submit(command(wallet, "target", targetKind, targetKind === "REFUND" ? "bet" : undefined));
    let commits = 0;
    let durable: Awaited<ReturnType<typeof oracle>> | undefined;
    let durableEvents: Awaited<ReturnType<typeof events>> | undefined;
    const diagnostics: ReferenceDiagnostic[] = [];
    const persistence = await instance({}, async (verb, finish) => {
      await finish();
      if (verb !== "COMMIT" || ++commits !== 2) return;
      expect(await oracle(id)).toMatchObject({ balance: terminalBalance, status: "PROCESSED", direction, movements: 1 });
      // A later valid rollback of the refund changes both balance and reversal facts.
      const subsequent = kind === "REFUND" ? command(wallet, "later", "ROLLBACK", "waiting") : command(wallet, "later", "WIN");
      expect(await submit(subsequent)).toMatchObject({ status: "PROCESSED" });
      durable = await oracle(id);
      durableEvents = await events(id, wallet);
      throw new Error("controlled lost terminal acknowledgment");
    });
    const result = await withClaimQueue(id, async assertOnlyDue => {
      await assertOnlyDue();
      return new ReferenceWorker(persistence.unitOfWork, event => diagnostics.push(event)).runOnce();
    });
    expect(result).toBe("observed-terminal");
    expect(diagnostics).toContainEqual({ outcome: "uncertain", phase: "continuation", boundary: "commit" });
    if (!durable || !durableEvents) throw new Error("Delayed observation fixture did not commit");
    expect(durable).toMatchObject({
      status: "PROCESSED", balance: currentBalance, movements: 1, direction, initial_result: initial,
      completed_at: expect.any(Date), blocked_at: null, lease_token: null,
    });
    expect(durableEvents).toHaveLength(3);
    expect(await oracle(id)).toEqual(durable);
    expect(await events(id, wallet)).toEqual(durableEvents);
  },
);

test.each([
  ["WIN", "BET", 10000n],
  ["REFUND", "BET", 10000n],
  ["ROLLBACK", "BET", 10000n],
  ["ROLLBACK", "WIN", 10000n],
  ["ROLLBACK", "REFUND", 9900n],
] as const)("VAL-001 %s of %s uses the persisted target instant at the strict deadline", async (kind, targetKind, finalBalance) => {
  for (const [relation, delta] of [["before", 1], ["equal", 0], ["after", -1]] as const) {
    const wallet = `val-ref-${kind}-${targetKind}-${relation}`;
    let sequence = 0;
    const opening = new OpenWallet(db.unitOfWork, () => sequence++ === 0 ? wallet : `${wallet}-${sequence}`);
    await opening.execute({ playerId: wallet, initialBalance: amount("100.00") });
    if (targetKind === "REFUND") await submit(command(wallet, "bet", "BET"));
    const targetInput = command(wallet, "target", targetKind, targetKind === "REFUND" ? "bet" : undefined);
    const target = await submit(targetInput);
    const processedAt = (await db.reads.getWager(target.transactionId))?.transaction.processedAt;
    if (processedAt === undefined) throw new Error("Expected persisted target instant");
    const expiry = processedAt + delta;
    const initialWallet = await inspectWallet(observer, wallet);
    const continuation = wallet + "-pending";
    await historic(wallet, continuation, kind, "target", expiry);
    expect(await dbNow()).toBeGreaterThan(expiry);
    const worker = new ReferenceWorker(db.unitOfWork);
    const resolves = relation === "before";
    expect(await worker.runOnce()).toBe(resolves ? "processed" : "rejected");
    expect(+(await readJob(continuation)).expires_at).toBe(expiry);
    const terminal = await oracle(continuation);
    expect(terminal).toMatchObject({
      status: resolves ? "PROCESSED" : "REJECTED",
      failure_code: resolves ? null : "REFERENCE_NOT_PROCESSED_TIMEOUT",
      movements: resolves ? 1 : 0,
      completed_at: expect.any(Date),
    });
    const durable = await inspectWallet(observer, wallet);
    expect(durable).toMatchObject({
      consistent: true, stored: resolves ? finalBalance : initialWallet.stored,
      version: initialWallet.version + (resolves ? 1n : 0n), transactions: initialWallet.transactions + 1,
    });
    if (!resolves) expect(durable.effects).toEqual(initialWallet.effects);
    expect((await submit(targetInput)).transactionId).toBe(target.transactionId);
    await worker.runOnce();
    expect(await oracle(continuation)).toEqual(terminal);
    expect(await inspectWallet(observer, wallet)).toEqual(durable);
  }
}, 30_000);
