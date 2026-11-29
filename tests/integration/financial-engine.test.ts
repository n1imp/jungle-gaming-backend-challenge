import { afterAll, beforeAll, expect, test } from "bun:test";
import { createPostgresPersistence } from "../../src/bootstrap/postgres";
import { insertWallet, newClient, waitForLock } from "./fixtures";
import { validateWagerCommand } from "../../src/financial/application/wager-command";

const observer = newClient();
let persistence: Awaited<ReturnType<typeof createPostgresPersistence>>;

beforeAll(async () => {
  await observer.connect();
  persistence = await createPostgresPersistence();
});
afterAll(async () => {
  await persistence?.close();
  await observer.end();
});

const money = (amount: string) => ({ amount, currency: "BRL" });
const input = (walletId: string, externalTransactionId: string, overrides = {}) => ({
  walletId, playerId: walletId, providerId: "engine-provider", externalTransactionId,
  idempotencyKey: externalTransactionId, kind: "BET", roundId: "r", gameId: "game", money: money("25.00"),
  ...overrides,
});
const submit = (wallet: string, id: string, options = {}) => persistence.financialEngine.execute(input(wallet, id, options));

async function state(wallet: string) {
  const { rows: [result] } = await observer.query(`
    SELECT balance_minor, version, (SELECT count(*)::int FROM jungle.wallet_ledger_entries WHERE wallet_id=$1) AS ledger
    FROM jungle.wallets WHERE id=$1
  `, [wallet]);
  return result;
}

test("persists distinct wager outcomes and replays original snapshots after changing balance", async () => {
  await insertWallet(observer, "engine-main", "10000");
  const first = await submit("engine-main", "main-bet");
  expect(first).toMatchObject({ outcome: "accepted", idempotentReplay: false, snapshot: { status: "PROCESSED", balance: money("75.00") } });
  const rejected = await submit("engine-main", "main-poor", { money: money("80.00") });
  expect(rejected).toMatchObject({ snapshot: { status: "REJECTED", failureCode: "INSUFFICIENT_FUNDS", balance: money("75.00") } });
  expect(await submit("engine-main", "main-loss", { kind: "LOSS", money: money("0.00") })).toMatchObject({
    snapshot: { status: "PROCESSED", balance: money("75.00") },
  });
  expect(await submit("engine-main", "main-win", { kind: "WIN", referenceExternalTransactionId: "main-bet" }))
    .toMatchObject({ snapshot: { status: "PROCESSED", balance: money("100.00") } });
  if (first.outcome !== "accepted" || rejected.outcome !== "accepted") throw new Error("Expected accepted wagers");
  expect(await submit("engine-main", "main-bet")).toEqual({ ...first, idempotentReplay: true });
  expect(await submit("engine-main", "main-poor", { money: money("80.00") })).toEqual({ ...rejected, idempotentReplay: true });
  expect(await state("engine-main")).toEqual({ balance_minor: "10000", version: "3", ledger: 2 });
  const { rows } = await observer.query(`
    SELECT w.external_transaction_id, direction, l.amount_minor, balance_before_minor, balance_after_minor, wallet_version
    FROM jungle.wallet_ledger_entries l JOIN jungle.wager_transactions w ON w.id=l.transaction_id
    WHERE l.wallet_id='engine-main' ORDER BY wallet_version
  `);
  expect(rows).toEqual([
    { external_transaction_id: "main-bet", direction: "DEBIT", amount_minor: "2500", balance_before_minor: "10000", balance_after_minor: "7500", wallet_version: "2" },
    { external_transaction_id: "main-win", direction: "CREDIT", amount_minor: "2500", balance_before_minor: "7500", balance_after_minor: "10000", wallet_version: "3" },
  ]);
});

test("arbitrates both provider identities without aliases", async () => {
  await insertWallet(observer, "engine-identity", "10000");
  const first = await submit("engine-identity", "identity-1");
  if (first.outcome !== "accepted") throw new Error("Expected accepted wager");
  await submit("engine-identity", "identity-2", { kind: "LOSS" });
  expect(await submit("engine-identity", "identity-1", { money: money("26.00") }))
    .toEqual({ outcome: "conflict", code: "IDEMPOTENCY_CONFLICT" });
  expect(await submit("engine-identity", "identity-2", { idempotencyKey: "identity-1" }))
    .toEqual({ outcome: "conflict", code: "IDEMPOTENCY_CONFLICT" });
  expect(await submit("engine-identity", "identity-1", { idempotencyKey: "unused-alias" }))
    .toEqual({ outcome: "conflict", code: "EXTERNAL_TRANSACTION_CONFLICT" });
  expect(await submit("engine-identity", "identity-1")).toEqual({ ...first, idempotentReplay: true });
  expect(await submit("engine-identity", "identity-1", { providerId: "Engine-provider" }))
    .toMatchObject({ outcome: "accepted", idempotentReplay: false });
  expect(await state("engine-identity")).toEqual({ balance_minor: "5000", version: "3", ledger: 2 });
  const { rows: [count] } = await observer.query(
    "SELECT count(*)::int AS n FROM jungle.wager_transactions WHERE requested_wallet_id='engine-identity'",
  );
  expect(count.n).toBe(3);
});

test("preserves wallet resolution precedence and null linkage without exposing a balance", async () => {
  await insertWallet(observer, "engine-usd", "4000", "USD");
  for (const [wallet, id, playerId, code] of [
    ["engine-missing", "resolution-missing", "different", "WALLET_NOT_FOUND"],
    ["engine-usd", "resolution-player", "different", "WALLET_PLAYER_MISMATCH"],
    ["engine-usd", "resolution-currency", "engine-usd", "WALLET_CURRENCY_MISMATCH"],
  ] as const) {
    const { rows } = await observer.query("SELECT 1 FROM jungle.wager_transactions WHERE external_transaction_id=$1", [id]);
    expect(rows).toEqual([]);
    const outcome = await submit(wallet, id, { playerId });
    const { rows: [wager] } = await observer.query(`
      SELECT id, resolved_wallet_id, initial_result, terminal_result FROM jungle.wager_transactions
      WHERE external_transaction_id=$1
    `, [id]);
    const expected = { snapshotVersion: 1, transactionId: wager.id, status: "REJECTED", result: "BUSINESS_REJECTION", failureCode: code } as const;
    expect(wager.resolved_wallet_id).toBeNull();
    expect(wager.initial_result).toEqual(expected);
    expect(wager.terminal_result).toEqual(expected);
    expect(outcome).toEqual({ outcome: "accepted", idempotentReplay: false, snapshot: expected });
  }
});

test("makes no reservation for invalid input and preserves a valid retry of its identities", async () => {
  await insertWallet(observer, "engine-invalid", "5000");
  await expect(submit("engine-invalid", "invalid-then-valid", { extra: "unknown" })).rejects.toMatchObject({ code: "INVALID_PAYLOAD" });
  const { rows } = await observer.query(
    "SELECT id FROM jungle.wager_transactions WHERE requested_wallet_id='engine-invalid'",
  );
  expect(rows).toEqual([]);
  expect(await submit("engine-invalid", "invalid-then-valid")).toMatchObject({ outcome: "accepted", idempotentReplay: false });
});

test("commits one effect under 50 identical deliveries across three persistence instances", async () => {
  const wallet = "engine-duplicate-race";
  await insertWallet(observer, wallet, "10000");
  const second = await createPostgresPersistence();
  const third = await createPostgresPersistence();
  const instances = [persistence, second, third];
  try {
    const results = await Promise.all(Array.from({ length: 50 }, (_, index) =>
      instances[index % 3].financialEngine.execute(input(wallet, "race-50"))));
    const first = results.find(result => result.outcome === "accepted" && !result.idempotentReplay);
    if (first?.outcome !== "accepted") throw new Error("Missing committed acceptance");
    expect(results.filter(result => result.outcome === "accepted" && !result.idempotentReplay)).toHaveLength(1);
    for (const result of results) {
      expect(result).toMatchObject({ outcome: "accepted", snapshot: first.snapshot });
    }
    expect(await state(wallet)).toEqual({ balance_minor: "7500", version: "2", ledger: 1 });
    const { rows: [counts] } = await observer.query(`
      SELECT (SELECT count(*)::int FROM jungle.wager_transactions WHERE requested_wallet_id=$1 AND status='PROCESSED') AS processed,
        (SELECT count(*)::int FROM jungle.wager_transactions WHERE requested_wallet_id=$1 AND status='PENDING') AS incomplete,
        (SELECT count(*)::int FROM jungle.outbox_messages WHERE aggregate_id=$1) AS events
    `, [wallet]);
    expect(counts).toEqual({ processed: 1, incomplete: 0, events: 2 });
  } finally {
    await second.close();
    await third.close();
  }
}, 15000);

test("same-wallet debit serialization allows an independent wallet to progress", async () => {
  const wallet = "engine-competing";
  const other = "engine-independent";
  await insertWallet(observer, wallet, "10000");
  await insertWallet(observer, other, "10000");
  const blocker = newClient();
  await blocker.connect();
  await blocker.query("BEGIN");
  await blocker.query("SELECT id FROM jungle.wallets WHERE id=$1 FOR NO KEY UPDATE", [wallet]);
  const actors = [
    submit(wallet, "competing-1", { money: money("80.00") }),
    submit(wallet, "competing-2", { money: money("80.00") }),
  ];
  const pair = Promise.all(actors);
  void pair.catch(() => {});
  try {
    await waitForLock(observer, "for no key update");
    expect(await submit(other, "independent-1")).toMatchObject({ snapshot: { status: "PROCESSED", balance: money("75.00") } });
    expect(await state(wallet)).toEqual({ balance_minor: "10000", version: "1", ledger: 0 });
    await blocker.query("COMMIT");
    const outcomes = await pair;
    expect(outcomes.map(result => result.outcome === "accepted" && result.snapshot.status).sort()).toEqual(["PROCESSED", "REJECTED"]);
    expect(outcomes).toContainEqual(expect.objectContaining({
      snapshot: expect.objectContaining({ status: "REJECTED", failureCode: "INSUFFICIENT_FUNDS" }),
    }));
    expect(await state(wallet)).toEqual({ balance_minor: "2000", version: "2", ledger: 1 });
  } finally {
    await blocker.query("ROLLBACK");
    await pair.catch(() => {});
    await blocker.end();
  }
});

test("a waiter wins after the first reservation rolls back in its caller-owned unit of work", async () => {
  const wallet = "engine-waiter";
  await insertWallet(observer, wallet, "10000");
  const command = input(wallet, "waiter-1");
  const ready = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const first = persistence.unitOfWork.run(async repositories => {
    await persistence.financialEngine.runInUnitOfWork(validateWagerCommand(command), repositories);
    ready.resolve();
    await release.promise;
    throw new Error("controlled winner rollback");
  });
  void first.catch(ready.reject);
  await ready.promise;
  const second = persistence.financialEngine.execute(command);
  void second.catch(() => {});
  try {
    await waitForLock(observer, 'insert into "jungle"."wager_transactions"');
    expect(await state(wallet)).toEqual({ balance_minor: "10000", version: "1", ledger: 0 });
    release.resolve();
    await expect(first).rejects.toThrow("controlled winner rollback");
    expect(await second).toMatchObject({ outcome: "accepted", idempotentReplay: false });
    expect(await state(wallet)).toEqual({ balance_minor: "7500", version: "2", ledger: 1 });
  } finally {
    release.resolve();
    await Promise.allSettled([first, second]);
  }
});

test("replay and identity conflicts finish while the requested wallet is locked", async () => {
  const wallet = "engine-no-replay-lock";
  await insertWallet(observer, wallet, "10000");
  await submit(wallet, "no-lock-origin");
  const blocker = newClient();
  await blocker.connect();
  await blocker.query("BEGIN");
  await blocker.query("SELECT id FROM jungle.wallets WHERE id=$1 FOR NO KEY UPDATE", [wallet]);
  const controller = new AbortController();
  const alarm = setTimeout(() => controller.abort(new Error("unexpected wallet wait")), 1500);
  try {
    const responses = await Promise.all([
      persistence.financialEngine.execute(input(wallet, "no-lock-origin"), undefined, controller.signal),
      persistence.financialEngine.execute(input(wallet, "no-lock-origin", { money: money("30.00") }), undefined, controller.signal),
      persistence.financialEngine.execute(input(wallet, "no-lock-origin", { idempotencyKey: "different" }), undefined, controller.signal),
    ]);
    expect(responses[0]).toMatchObject({ outcome: "accepted", idempotentReplay: true });
    expect(responses[1]).toEqual({ outcome: "conflict", code: "IDEMPOTENCY_CONFLICT" });
    expect(responses[2]).toEqual({ outcome: "conflict", code: "EXTERNAL_TRANSACTION_CONFLICT" });
  } finally {
    clearTimeout(alarm);
    await blocker.query("ROLLBACK");
    await blocker.end();
  }
});

test("rejects overflow and treats a version beyond the safe range as integrity failure", async () => {
  await insertWallet(observer, "engine-max-balance", "99999999999999999999");
  await insertWallet(observer, "engine-max-version", "100", "BRL", "engine-max-version", "9007199254740991");
  expect(await submit("engine-max-balance", "max-balance-win", { kind: "WIN" })).toMatchObject({
    snapshot: { status: "REJECTED", failureCode: "BALANCE_LIMIT_EXCEEDED", balance: money("999999999999999999.99") },
  });
  await expect(submit("engine-max-version", "max-version-win", { kind: "WIN" })).rejects.toBeInstanceOf(RangeError);
  expect(await state("engine-max-balance")).toEqual({ balance_minor: "99999999999999999999", version: "1", ledger: 0 });
  expect(await state("engine-max-version")).toEqual({ balance_minor: "100", version: "9007199254740991", ledger: 0 });
  const { rows } = await observer.query("SELECT id FROM jungle.wager_transactions WHERE external_transaction_id='max-version-win'");
  expect(rows).toEqual([]);
});

test("enqueues one pending reference and immutable DB-clock deadline, then replays its initial snapshot", async () => {
  const wallet = "engine-pending";
  const referenceExternalTransactionId = "pending-target";
  await insertWallet(observer, wallet, "10000");
  await submit(wallet, referenceExternalTransactionId, { providerId: "unrelated-provider" });
  const pendingInput = input(wallet, "pending-refund", { kind: "REFUND", referenceExternalTransactionId });
  const original = await persistence.financialEngine.execute(pendingInput, { correlationId: "pending-correlation", causationId: "application-message" });
  if (original.outcome !== "accepted") throw new Error("Expected pending snapshot");
  expect(original.snapshot).toMatchObject({ status: "PENDING_REFERENCE", result: "ACCEPTED", balance: money("75.00") });
  const query = `
    SELECT w.resolved_wallet_id, w.reference_transaction_id, w.initial_result, w.terminal_result,
      j.pending_since, j.expires_at, j.next_attempt_at, extract(epoch from (j.expires_at - j.pending_since))::int AS ttl,
      j.pending_since = j.created_at AND j.pending_since <= clock_timestamp() AS recorded
    FROM jungle.wager_transactions w JOIN jungle.pending_reference_jobs j ON j.transaction_id=w.id
    WHERE w.id=$1
  `;
  const id = original.snapshot.transactionId;
  const { rows: [first] } = await observer.query(query, [id]);
  expect(first).toMatchObject({
    resolved_wallet_id: wallet, reference_transaction_id: null, initial_result: original.snapshot, terminal_result: null,
    ttl: 900, recorded: true, next_attempt_at: first.pending_since,
  });
  expect(await state(wallet)).toEqual({ balance_minor: "7500", version: "2", ledger: 1 });
  const { rows: [event] } = await observer.query(`
    SELECT id, payload, event_type, aggregate_id, destination, message_group_id, dedup_id,
      occurred_at, dedup_id=encode(sha256(convert_to(id, 'UTF8')), 'hex') AS correct_dedup,
      message_group_id='wallet:' || encode(sha256(convert_to($1, 'UTF8')), 'hex') AS correct_group
    FROM jungle.outbox_messages WHERE payload->'data'->>'transactionId'=$2
  `, [wallet, id]);
  expect(event).toMatchObject({ event_type: "WagerTransactionPendingReference", aggregate_id: id, destination: "wager-events.fifo",
    correct_dedup: true, correct_group: true });
  expect(event.payload).toEqual({
    eventId: event.id, eventType: "WagerTransactionPendingReference", aggregateId: id,
    correlationId: "pending-correlation", causationId: "application-message", version: 1, occurredAt: event.occurred_at.toISOString(),
    data: { transactionId: id, origin: "EXTERNAL", status: "PENDING_REFERENCE", kind: "REFUND",
      providerId: "engine-provider", externalTransactionId: "pending-refund", referenceExternalTransactionId,
      playerId: wallet, requestedWalletId: wallet, roundId: "r", gameId: "game", money: money("25.00") },
  });

  const win = await submit(wallet, "pending-win", { kind: "WIN", referenceExternalTransactionId: "not-arrived" });
  expect(win).toMatchObject({ snapshot: { status: "PENDING_REFERENCE" } });
  expect(await submit(wallet, "pending-loss", { kind: "LOSS", referenceExternalTransactionId: "not-arrived", money: money("0.00") }))
    .toMatchObject({ snapshot: { status: "PENDING_REFERENCE" } });
  expect(await submit(wallet, "pending-rollback-win", { kind: "ROLLBACK", referenceExternalTransactionId: "pending-win" }))
    .toMatchObject({ snapshot: { status: "PENDING_REFERENCE" } });
  expect(await persistence.financialEngine.execute(pendingInput)).toEqual({ ...original, idempotentReplay: true });
  expect((await observer.query(query, [id])).rows).toEqual([first]);

  await submit(wallet, "pending-other-win", { kind: "WIN" });
  const terminal = {
    snapshotVersion: 1, transactionId: id, status: "REJECTED", result: "BUSINESS_REJECTION",
    failureCode: "REFERENCE_NOT_FOUND", balance: money("100.00"),
  };
  // Model a later terminal status through the existing schema, without implementing a worker.
  await observer.query(`
    UPDATE jungle.wager_transactions SET status='REJECTED', failure_code='REFERENCE_NOT_FOUND', terminal_result=$2 WHERE id=$1
  `, [id, terminal]);
  expect(await persistence.financialEngine.execute(pendingInput)).toEqual({ ...original, idempotentReplay: true });
  expect(await persistence.reads.getWager(id)).toMatchObject({ initialResult: original.snapshot, terminalResult: terminal });
  expect((await observer.query(query, [id])).rows).toEqual([{ ...first, terminal_result: terminal }]);
  expect((await observer.query("SELECT id FROM jungle.outbox_messages WHERE aggregate_id=$1", [id])).rows).toEqual([{ id: event.id }]);
});

function reversal(kind: "REFUND" | "ROLLBACK", referenceExternalTransactionId: string, amount = "25.00") {
  return { kind, referenceExternalTransactionId, money: money(amount) };
}

async function movements(wallet: string) {
  const { rows } = await observer.query(`
    SELECT w.external_transaction_id AS identity, l.direction, l.amount_minor, l.balance_before_minor,
      l.balance_after_minor, l.wallet_version
    FROM jungle.wallet_ledger_entries l JOIN jungle.wager_transactions w ON w.id=l.transaction_id
    WHERE l.wallet_id=$1 ORDER BY l.wallet_version
  `, [wallet]);
  return rows;
}

test("applies the complete BR-05 sequence once and leaves the original transactions unchanged", async () => {
  const wallet = "engine-br05";
  await insertWallet(observer, wallet, "10000");
  const original = await submit(wallet, "sequence-bet");
  expect(original).toMatchObject({ snapshot: { status: "PROCESSED", balance: money("75.00") } });
  expect(await submit(wallet, "sequence-refund", { ...reversal("REFUND", "sequence-bet"), gameId: "another-game" }))
    .toMatchObject({ snapshot: { status: "PROCESSED", balance: money("100.00") } });
  expect(await submit(wallet, "sequence-blocked-direct", reversal("ROLLBACK", "sequence-bet"))).toMatchObject({
    snapshot: { status: "REJECTED", failureCode: "BET_ALREADY_COMPENSATED" },
  });
  expect(await submit(wallet, "sequence-rb-refund", reversal("ROLLBACK", "sequence-refund")))
    .toMatchObject({ snapshot: { status: "PROCESSED", balance: money("75.00") } });
  expect(await submit(wallet, "sequence-rb-bet", reversal("ROLLBACK", "sequence-bet")))
    .toMatchObject({ snapshot: { status: "PROCESSED", balance: money("100.00") } });
  expect(await submit(wallet, "sequence-amount", reversal("ROLLBACK", "sequence-bet", "24.00")))
    .toMatchObject({ snapshot: { status: "REJECTED", failureCode: "REVERSAL_AMOUNT_MISMATCH" } });
  expect(await submit(wallet, "sequence-refund-again", reversal("REFUND", "sequence-bet")))
    .toMatchObject({ snapshot: { status: "REJECTED", failureCode: "REVERSAL_ALREADY_APPLIED" } });
  expect(await submit(wallet, "sequence-bet")).toMatchObject({ idempotentReplay: true, snapshot: { balance: money("75.00") } });
  expect(await movements(wallet)).toEqual([
    { identity: "sequence-bet", direction: "DEBIT", amount_minor: "2500", balance_before_minor: "10000", balance_after_minor: "7500", wallet_version: "2" },
    { identity: "sequence-refund", direction: "CREDIT", amount_minor: "2500", balance_before_minor: "7500", balance_after_minor: "10000", wallet_version: "3" },
    { identity: "sequence-rb-refund", direction: "DEBIT", amount_minor: "2500", balance_before_minor: "10000", balance_after_minor: "7500", wallet_version: "4" },
    { identity: "sequence-rb-bet", direction: "CREDIT", amount_minor: "2500", balance_before_minor: "7500", balance_after_minor: "10000", wallet_version: "5" },
  ]);
  expect(await state(wallet)).toEqual({ balance_minor: "10000", version: "5", ledger: 4 });
});

test("enforces reference precedence and inverts actual WIN credit only when reversal funds exist", async () => {
  const wallet = "engine-ref-scope";
  await insertWallet(observer, wallet, "500");
  expect(await submit(wallet, "ref-self", reversal("REFUND", "ref-self"))).toMatchObject({ snapshot: { failureCode: "SELF_REFERENCE" } });
  await submit(wallet, "ref-win", { kind: "WIN" });
  expect(await submit(wallet, "ref-kind", { ...reversal("REFUND", "ref-win"), roundId: "wrong" }))
    .toMatchObject({ snapshot: { failureCode: "REFERENCE_KIND_MISMATCH" } });
  expect(await submit(wallet, "ref-scope", { ...reversal("ROLLBACK", "ref-win"), roundId: "wrong", money: money("1.00") }))
    .toMatchObject({ snapshot: { failureCode: "REFERENCE_SCOPE_MISMATCH" } });
  expect(await submit(wallet, "ref-win-rb", reversal("ROLLBACK", "ref-win")))
    .toMatchObject({ snapshot: { status: "PROCESSED", balance: money("5.00") } });

  await submit(wallet, "ref-win-spend", { kind: "WIN" });
  await submit(wallet, "ref-bet-spend", { money: money("30.00") });
  expect(await submit(wallet, "ref-rb-insufficient", reversal("ROLLBACK", "ref-win-spend")))
    .toMatchObject({ snapshot: { failureCode: "REVERSAL_INSUFFICIENT_FUNDS", balance: money("0.00") } });
  await submit(wallet, "ref-rejected-bet");
  expect(await submit(wallet, "ref-terminal-invalid", reversal("REFUND", "ref-rejected-bet", "1.00")))
    .toMatchObject({ snapshot: { failureCode: "REFERENCE_TERMINAL_INVALID" } });
  expect((await movements(wallet)).map(row => [row.identity, row.direction, row.balance_after_minor])).toEqual([
    ["ref-win", "CREDIT", "3000"], ["ref-win-rb", "DEBIT", "500"], ["ref-win-spend", "CREDIT", "3000"],
    ["ref-bet-spend", "DEBIT", "0"],
  ]);
});

test.each([false, true])("treats a missing or inconsistent original ledger as integrity failure (%s)", async (hasWrongEntry) => {
  const wallet = hasWrongEntry ? "engine-wrong-original" : "engine-missing-original";
  await insertWallet(observer, wallet, "1000");
  const id = wallet + "-historical";
  const request = input(wallet, id, { kind: "WIN", money: money("1.00") });
  const { payloadHash } = validateWagerCommand(request);
  await observer.query(`
    INSERT INTO jungle.wager_transactions
      (id, origin, requested_player_id, requested_wallet_id, resolved_wallet_id, currency, kind, amount_minor, status,
       provider_id, external_transaction_id, idempotency_key, payload_hash, hash_version, game_id, round_id,
       created_at, processed_at, initial_result, terminal_result)
    VALUES ($1, 'EXTERNAL', $2, $2, $2, 'BRL', 'WIN', 100, 'PROCESSED',
       $3, $1, $1, $4, 1, 'game', 'r', '2026-11-28 10:00:00Z', '2026-11-28 10:00:00Z', $5, $5)
  `, [id, wallet, request.providerId, payloadHash, { snapshotVersion: 1, transactionId: id, status: "PROCESSED", result: "SUCCESS" }]);
  if (hasWrongEntry) {
    await observer.query(`
      INSERT INTO jungle.wallet_ledger_entries
        (id, wallet_id, transaction_id, currency, direction, amount_minor, balance_before_minor, balance_after_minor, wallet_version, created_at)
      VALUES ($1, $2, $1, 'BRL', 'DEBIT', 100, 1100, 1000, 1, '2026-11-28 10:00:00Z')
    `, [id, wallet]);
  }
  const before = await state(wallet);
  await expect(submit(wallet, wallet + "-rollback", reversal("ROLLBACK", id, "1.00")))
    .rejects.toThrow("Missing or inconsistent original ledger movement");
  expect(await state(wallet)).toEqual(before);
  expect((await observer.query("SELECT status FROM jungle.wager_transactions WHERE requested_wallet_id=$1", [wallet])).rows)
    .toEqual([{ status: "PROCESSED" }]);
});

async function concurrentlyAtWallet<T>(wallet: string, commands: readonly (() => Promise<T>)[]): Promise<T[]> {
  const blocker = newClient();
  await blocker.connect();
  await blocker.query("BEGIN");
  await blocker.query("SELECT id FROM jungle.wallets WHERE id=$1 FOR NO KEY UPDATE", [wallet]);
  const completion = Promise.all(commands.map(command => command()));
  void completion.catch(() => {});
  try {
    const deadline = performance.now() + 1500;
    let pids: number[] = [];
    while (performance.now() < deadline) {
      const { rows } = await observer.query<{ pid: number }>(`
        SELECT pid FROM pg_stat_activity WHERE datname=current_database() AND usename=current_user AND state='active'
          AND wait_event_type='Lock' AND cardinality(pg_blocking_pids(pid)) > 0
          AND lower(query) LIKE '%for no key update%'
      `);
      pids = rows.map(({ pid }) => pid);
      if (pids.length === commands.length) break;
      await Bun.sleep(10);
    }
    expect(new Set(pids).size).toBe(commands.length);
    console.log(`Observed ${pids.length} separate PostgreSQL wallet-lock waiters`);
    await blocker.query("COMMIT");
    return await completion;
  } finally {
    await blocker.query("ROLLBACK");
    await completion.catch(() => {});
    await blocker.end();
  }
}

function outcomeCode(result: Awaited<ReturnType<typeof submit>>): string {
  if (result.outcome !== "accepted") return result.code;
  const { snapshot } = result;
  return "failureCode" in snapshot ? snapshot.failureCode : snapshot.status;
}

test.each(["ROLLBACK", "REFUND"] as const)("concurrent REFUND versus %s allows only one successful compensation", async (kind) => {
  const wallet = "engine-race-" + kind;
  const target = wallet + "-bet";
  await insertWallet(observer, wallet, "10000");
  await submit(wallet, target);
  const results = await concurrentlyAtWallet(wallet, [
    () => submit(wallet, wallet + "-one", reversal("REFUND", target)),
    () => submit(wallet, wallet + "-two", reversal(kind, target)),
  ]);
  expect(results.map(outcomeCode).sort()).toEqual([
    kind === "REFUND" ? "REVERSAL_ALREADY_APPLIED" : "BET_ALREADY_COMPENSATED", "PROCESSED",
  ].sort());
  expect((await movements(wallet)).map(row => [row.direction, row.amount_minor, row.balance_after_minor, row.wallet_version]))
    .toEqual([["DEBIT", "2500", "7500", "2"], ["CREDIT", "2500", "10000", "3"]]);
  expect(await state(wallet)).toEqual({ balance_minor: "10000", version: "3", ledger: 2 });
});

test("three concurrent reversal commands yield an enumerated legal serial ledger", async () => {
  const wallet = "engine-triple";
  await insertWallet(observer, wallet, "10000");
  await submit(wallet, "triple-bet");
  const outcomes = await concurrentlyAtWallet(wallet, [
    () => submit(wallet, "triple-refund", reversal("REFUND", "triple-bet")),
    () => submit(wallet, "triple-undo-refund", reversal("ROLLBACK", "triple-refund")),
    () => submit(wallet, "triple-direct", reversal("ROLLBACK", "triple-bet")),
  ]);
  const codes = outcomes.map(outcomeCode).join("/");
  const legal: Record<string, string[][]> = {
    "PROCESSED/PROCESSED/PROCESSED": [
      ["triple-refund", "CREDIT", "10000"], ["triple-undo-refund", "DEBIT", "7500"], ["triple-direct", "CREDIT", "10000"],
    ],
    "PROCESSED/PROCESSED/BET_ALREADY_COMPENSATED": [["triple-refund", "CREDIT", "10000"], ["triple-undo-refund", "DEBIT", "7500"]],
    "PROCESSED/PENDING_REFERENCE/BET_ALREADY_COMPENSATED": [["triple-refund", "CREDIT", "10000"]],
    "BET_ALREADY_COMPENSATED/PENDING_REFERENCE/PROCESSED": [["triple-direct", "CREDIT", "10000"]],
    "BET_ALREADY_COMPENSATED/REFERENCE_TERMINAL_INVALID/PROCESSED": [["triple-direct", "CREDIT", "10000"]],
  };
  expect(Object.hasOwn(legal, codes)).toBeTrue();
  const rows = await movements(wallet);
  expect(rows.map(row => [row.identity, row.direction, row.balance_after_minor]))
    .toEqual([["triple-bet", "DEBIT", "7500"], ...legal[codes]]);
  const last = rows.at(-1);
  expect(await state(wallet)).toEqual({ balance_minor: last.balance_after_minor, version: last.wallet_version, ledger: rows.length });
});

test("concurrent contenders classify changed hash, external-only and crossed identities after the winner commits", async () => {
  const wallet = "engine-arbitrate-wait";
  const otherWallet = "engine-arbitrate-other";
  await insertWallet(observer, wallet, "10000");
  await insertWallet(observer, otherWallet, "10000");
  await submit(wallet, "arbitrate-crossed-row", { kind: "LOSS" });
  const request = input(wallet, "arbitrate-winner");
  const written = Promise.withResolvers<void>();
  const commit = Promise.withResolvers<void>();
  const winner = persistence.unitOfWork.run(async repos => {
    const result = await persistence.financialEngine.runInUnitOfWork(validateWagerCommand(request), repos);
    written.resolve();
    await commit.promise;
    return result;
  });
  void winner.catch(written.reject);
  await written.promise;
  const contenders = Promise.all([
    submit(wallet, "arbitrate-winner", { money: money("26.00") }),
    submit(wallet, "arbitrate-winner", { idempotencyKey: "arbitrate-unused-key" }),
    submit(wallet, "arbitrate-winner", { idempotencyKey: "arbitrate-crossed-row" }),
  ]);
  void contenders.catch(() => {});
  try {
    await waitForLock(observer, 'insert into "jungle"."wager_transactions"');
    expect(await submit(otherWallet, "arbitrate-winner", { providerId: "arbitrate-independent-provider" }))
      .toMatchObject({ outcome: "accepted", idempotentReplay: false });
    expect(await state(otherWallet)).toEqual({ balance_minor: "7500", version: "2", ledger: 1 });
    commit.resolve();
    await expect(winner).resolves.toMatchObject({ outcome: "accepted", idempotentReplay: false });
    expect(await contenders).toEqual([
      { outcome: "conflict", code: "IDEMPOTENCY_CONFLICT" },
      { outcome: "conflict", code: "EXTERNAL_TRANSACTION_CONFLICT" },
      { outcome: "conflict", code: "IDEMPOTENCY_CONFLICT" },
    ]);
    expect(await state(wallet)).toEqual({ balance_minor: "7500", version: "2", ledger: 1 });
  } finally {
    commit.resolve();
    await Promise.allSettled([winner, contenders]);
  }
});

test("outbox contains exact H processed, rejected and balance payloads with SQL-verified routing", async () => {
  const wallet = "engine-event-wallet";
  await insertWallet(observer, wallet, "10000");
  const loss = await persistence.financialEngine.execute(
    input(wallet, "event-loss", { kind: "LOSS", money: money("0.50") }), { correlationId: "event-corr" },
  );
  const bet = await persistence.financialEngine.execute(input(wallet, "event-bet"), { correlationId: "event-corr" });
  const rejected = await persistence.financialEngine.execute(
    input("engine-event-missing", "event-rejected"), { correlationId: "event-corr" },
  );
  if (loss.outcome !== "accepted" || bet.outcome !== "accepted" || rejected.outcome !== "accepted") {
    throw new Error("Expected accepted snapshots");
  }
  const lossId = loss.snapshot.transactionId;
  const betId = bet.snapshot.transactionId;
  const rejectedId = rejected.snapshot.transactionId;
  const { rows } = await observer.query(`
    SELECT id, event_type, aggregate_id, payload, occurred_at,
      destination='wager-events.fifo' AND dedup_id=encode(sha256(convert_to(id, 'UTF8')), 'hex')
        AND message_group_id='wallet:' || encode(sha256(convert_to(CASE WHEN aggregate_id=$3 THEN $4 ELSE $5 END, 'UTF8')), 'hex') AS routing
    FROM jungle.outbox_messages WHERE payload->'data'->>'transactionId' IN ($1, $2, $3)
  `, [lossId, betId, rejectedId, "engine-event-missing", wallet]);
  expect(rows).toHaveLength(4);
  const expected: Record<string, { aggregateId: string; data: Record<string, unknown> }> = {
    [lossId + "WagerTransactionProcessed"]: { aggregateId: wallet, data: {
      transactionId: lossId, origin: "EXTERNAL", status: "PROCESSED", kind: "LOSS", playerId: wallet, walletId: wallet,
      money: money("0.50"), providerId: "engine-provider", externalTransactionId: "event-loss", roundId: "r", gameId: "game",
    } },
    [betId + "WagerTransactionProcessed"]: { aggregateId: wallet, data: {
      transactionId: betId, origin: "EXTERNAL", status: "PROCESSED", kind: "BET", playerId: wallet, walletId: wallet,
      money: money("25.00"), providerId: "engine-provider", externalTransactionId: "event-bet", roundId: "r", gameId: "game",
    } },
    [betId + "WalletBalanceChanged"]: { aggregateId: wallet, data: {
      walletId: wallet, transactionId: betId, direction: "DEBIT", money: money("25.00"),
      balanceBefore: money("100.00"), balanceAfter: money("75.00"), walletVersion: 2,
    } },
    [rejectedId + "WagerTransactionRejected"]: { aggregateId: rejectedId, data: {
      transactionId: rejectedId, origin: "EXTERNAL", status: "REJECTED", kind: "BET", failureCode: "WALLET_NOT_FOUND",
      playerId: "engine-event-missing", requestedWalletId: "engine-event-missing", providerId: "engine-provider",
      externalTransactionId: "event-rejected", roundId: "r", gameId: "game",
    } },
  };
  for (const row of rows) {
    const transactionId = row.payload.data.transactionId;
    const values = expected[transactionId + row.event_type];
    expect(values).toBeDefined();
    expect(row.routing).toBeTrue();
    expect(row.aggregate_id).toBe(values.aggregateId);
    expect(row.payload).toEqual({
      ...values, eventId: row.id, eventType: row.event_type, correlationId: "event-corr",
      causationId: transactionId, occurredAt: row.occurred_at.toISOString(), version: 1,
    });
  }
});

test("Nest opt-in PostgreSQL exposes the transport-neutral engine", async () => {
  const { createApplicationContext } = await import("../../src/bootstrap/application-context");
  const { FinancialEngine } = await import("../../src/financial/application/financial-engine");
  const context = await createApplicationContext({ postgres: {} });
  try {
    const wallet = "engine-bootstrap-wallet";
    await insertWallet(observer, wallet, "10000");
    expect(await context.get(FinancialEngine).execute(input(wallet, "engine-bootstrap-wager")))
      .toMatchObject({ snapshot: { status: "PROCESSED", balance: money("75.00") } });
    expect(await state(wallet)).toEqual({ balance_minor: "7500", version: "2", ledger: 1 });
  } finally {
    await context.close();
  }
});
