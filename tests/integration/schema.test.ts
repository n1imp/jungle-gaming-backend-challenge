import { afterAll, beforeAll, expect, test } from "bun:test";
import type { Client } from "pg";
import { createPostgresPersistence } from "../../src/bootstrap/postgres";
import type { ResultSnapshot } from "../../src/financial/application/persistence";
import { wagerFromRecord, type WagerRecord } from "../../src/financial/infrastructure/persistence/wager-record";
import { amount, external, hash, insertWallet, newClient, pending, sqlViolation, success, timestamp } from "./fixtures";

const db = newClient();
const owner = newClient("migration");
let persistence: Awaited<ReturnType<typeof createPostgresPersistence>>;
beforeAll(async () => {
  await db.connect();
  await owner.connect();
  persistence = await createPostgresPersistence();
});
afterAll(async () => {
  await persistence?.close();
  await db.end();
  await owner.end();
});

const tables = ["inbox_messages", "outbox_messages", "outbox_rearm_audit", "pending_reference_jobs",
  "wager_transactions", "wallet_ledger_entries", "wallets"];
const history = tables.filter((table) => table !== "wallets");

function insertWager(client: Client, id: string, walletId: string, override: Partial<WagerRecord> = {}) {
  const fields = {
    id, requested_wallet_id: walletId, requested_player_id: walletId, resolved_wallet_id: null,
    currency: "BRL", amount_minor: "1", origin: "EXTERNAL", kind: "WIN", status: "PENDING",
    provider_id: "schema-provider", external_transaction_id: id, round_id: "round", game_id: "game",
    reference_external_transaction_id: null, idempotency_key: id, payload_hash: hash, hash_version: 1,
    initial_result: null, terminal_result: null, reference_transaction_id: null, failure_code: null,
    created_at: timestamp, processed_at: null, ...override,
  };
  const columns = Object.keys(fields);
  return client.query(`INSERT INTO jungle.wager_transactions (${columns.join(",")})
    VALUES (${columns.map((_, index) => `$${index + 1}`).join(",")})`, Object.values(fields));
}

test("migration owner and least-privilege runtime, schema types, named indexes and no cascade", async () => {
  const { rows: [session] } = await db.query(`
    SELECT current_user AS role, current_setting('server_version_num') AS server,
      current_setting('server_encoding') AS encoding,
      has_schema_privilege(current_user, 'jungle', 'CREATE') AS create_schema_objects,
      has_table_privilege(current_user, 'jungle.schema_migrations', 'SELECT') AS read_migration_history,
      has_column_privilege(current_user, 'jungle.wallets', 'balance_minor', 'UPDATE') AS update_balance,
      has_column_privilege(current_user, 'jungle.wallets', 'player_id', 'UPDATE') AS update_owner
  `);
  expect(session).toEqual({
    role: "jungle_runtime", server: "160014", encoding: "UTF8", create_schema_objects: false,
    read_migration_history: false, update_balance: true, update_owner: false,
  });
  const { rows: schema } = await owner.query(`
    SELECT tablename, tableowner FROM pg_tables WHERE schemaname = 'jungle'
      AND tablename <> 'schema_migrations' ORDER BY tablename COLLATE "C"
  `);
  expect(schema).toEqual(tables.map((tablename) => ({ tablename, tableowner: "jungle_migrator" })));
  const { rows: money } = await owner.query(`
    SELECT table_name, column_name, data_type, numeric_precision, numeric_scale
    FROM information_schema.columns
    WHERE table_schema = 'jungle' AND column_name LIKE '%_minor' ORDER BY table_name, column_name
  `);
  expect(money.length).toBe(5);
  for (const column of money) {
    expect(column).toMatchObject({ data_type: "numeric", numeric_precision: null, numeric_scale: null });
  }
  const { rows: fks } = await db.query(`
    SELECT conname, confupdtype, confdeltype, confmatchtype FROM pg_constraint c
    JOIN pg_namespace n ON n.oid = c.connamespace WHERE n.nspname = 'jungle' AND c.contype = 'f'
  `);
  expect(fks.length).toBe(6);
  for (const fk of fks) expect(fk).toMatchObject({ confupdtype: "a", confdeltype: "a", confmatchtype: "s" });
  const { rows: indexes } = await db.query(`
    SELECT indexname, indexdef FROM pg_indexes WHERE schemaname = 'jungle'
  `);
  for (const name of ["uq_external_provider_transaction", "uq_external_provider_idempotency_key",
    "uq_processed_reversal_reference_kind", "uq_internal_opening_wallet", "uq_ledger_wallet_version",
    "ix_wager_reference", "ix_outbox_due", "ix_reference_job_due"]) {
    expect(indexes.some((row) => row.indexname === name)).toBe(true);
  }
  for (const row of indexes) expect(row.indexdef).not.toContain("now()");
  for (const table of history) {
    for (const verb of ["DELETE FROM", "TRUNCATE"]) await sqlViolation(db.query(`${verb} jungle.${table}`), "42501");
  }
  await sqlViolation(db.query("CREATE TABLE jungle.unauthorized (id int)"), "42501");
});

test("actual money boundaries, currencies, case-sensitive Unicode and UTF-8/key sizes", async () => {
  for (const [index, bad] of ["-1", "0.1", "100000000000000000000", "NaN", "Infinity", "-Infinity"].entries()) {
    await sqlViolation(insertWallet(db, `bad-money-${index}`, bad), "23514", "ck_wallet_balance_minor");
  }
  await sqlViolation(insertWallet(db, "bad-money-null", null), "23502");
  await sqlViolation(db.query(`
    INSERT INTO jungle.wallets (id, player_id, currency, balance_minor, version, created_at, updated_at)
    VALUES ('microsecond-wallet', 'microsecond-wallet', 'BRL', 0, 1, '2023-11-14T22:13:20.123456Z', $1)
  `, [timestamp]), "23514", "ck_wallet_timestamps");
  await sqlViolation(insertWallet(db, "bad-version", "0", "BRL", "bad-version", "9007199254740992"),
    "23514", "ck_wallet_version_safe");
  await sqlViolation(insertWallet(db, "bad-id", "0", "BRL", "é".repeat(64) + "a"), "23514", "ck_wallet_ids");
  await sqlViolation(insertWallet(db, "", "0", "BRL", "bad-id-empty"), "23514", "ck_wallet_ids");
  const samples = [
    { id: "case-A", amount: "0.00", cents: "0", currency: "BRL" },
    { id: "case-a", amount: "0.01", cents: "1.000", currency: "BRL" },
    { id: "Å", amount: "90071992547409.93", cents: "9007199254740993", currency: "USD" },
    { id: "Å", amount: "999999999999999999.99", cents: "99999999999999999999", currency: "EUR" },
    { id: "é".repeat(64), amount: "0.00", cents: "0", currency: "JPY" },
  ];
  for (const sample of samples) await insertWallet(db, sample.id, sample.cents, sample.currency);
  await insertWallet(db, "same-player-usd", "0", "USD", "case-A");
  await insertWallet(db, "max-wallet-version", "0", "BRL", "max-wallet-version", "9007199254740991");
  expect((await persistence.reads.getWallet("max-wallet-version"))?.version).toBe(Number.MAX_SAFE_INTEGER);
  for (const { id, amount, currency } of samples) {
    const snapshot = await persistence.unitOfWork.run(async ({ wallets }) => (await wallets.lockAndRead(id))?.toSnapshot());
    expect(snapshot).toMatchObject({ id, playerId: id, createdAt: timestamp.getTime(), version: 1, balance: { amount, currency } });
  }

  const tx = external("key-limit", "case-a", { provider: "é".repeat(64), key: "k".repeat(128), externalId: "é".repeat(64) });
  await persistence.unitOfWork.run(async ({ wagers }) => {
    expect(await wagers.reserveExternal(tx)).toEqual({ inserted: true });
    tx.reject("WALLET_NOT_FOUND", timestamp.getTime());
    const snapshot = { snapshotVersion: 1, transactionId: tx.id, status: "REJECTED",
      result: "BUSINESS_REJECTION", failureCode: "WALLET_NOT_FOUND" } as const;
    await wagers.update(tx, "PENDING", { resolvedWalletId: null, initialResult: snapshot, terminalResult: snapshot });
  });
  const projected = await persistence.reads.getProviderWager("é".repeat(64), "é".repeat(64));
  expect(projected?.hashVersion).toBe(1);
  expect(projected?.resolvedWalletId).toBeNull();
  expect(projected?.transaction.toSnapshot()).toEqual(tx.toSnapshot());
  expect(projected?.initialResult).toEqual(projected?.terminalResult);
  expect(Object.isFrozen(projected?.initialResult)).toBe(true);
  for (const badKey of ["x".repeat(129), "é", "", ":key"]) {
    await sqlViolation(insertWager(db, "invalid-key", "case-a", { idempotency_key: badKey }), "23514", "ck_wager_origin_identity");
  }
});

test("wager checks reject SQL/JSON nulls, invalid hashes, identities, composite FK mismatches and duplicate reversals", async () => {
  await insertWallet(db, "schema-wallet");
  await insertWallet(db, "schema-other");
  const processed = (id: string, walletId = "schema-wallet"): Partial<WagerRecord> => ({
    status: "PROCESSED", resolved_wallet_id: walletId, processed_at: timestamp,
    initial_result: success(id), terminal_result: success(id),
  });
  const vectors: [Partial<WagerRecord>, string][] = [
    [{ hash_version: null }, "ck_wager_origin_identity"],
    [{ hash_version: 2 }, "ck_wager_origin_identity"],
    [{ payload_hash: null }, "ck_wager_origin_identity"],
    [{ payload_hash: "A".repeat(64) }, "ck_wager_origin_identity"],
    [{ provider_id: null }, "ck_wager_origin_identity"],
    [{ kind: "REFUND" }, "ck_wager_references"],
    [{ kind: "BET", reference_external_transaction_id: "ref" }, "ck_wager_references"],
    [{ status: "REJECTED", failure_code: null,
      initial_result: { ...success("invalid-wager"), status: "REJECTED", result: "BUSINESS_REJECTION" },
      terminal_result: { ...success("invalid-wager"), status: "REJECTED", result: "BUSINESS_REJECTION" } }, "ck_wager_status"],
    [{ status: "FAILED", failure_code: "WALLET_NOT_FOUND",
      initial_result: { ...success("invalid-wager"), status: "FAILED", result: "PERMANENT_FAILURE", failureCode: "WALLET_NOT_FOUND" },
      terminal_result: { ...success("invalid-wager"), status: "FAILED", result: "PERMANENT_FAILURE", failureCode: "WALLET_NOT_FOUND" } }, "ck_wager_status"],
    [{ ...processed("invalid-wager"), initial_result: "null", terminal_result: "null" }, "ck_wager_snapshots"],
    [{ ...processed("invalid-wager"), initial_result: null, terminal_result: null }, "ck_wager_snapshots"],
    [{ ...processed("invalid-wager"), initial_result: {}, terminal_result: {} }, "ck_wager_snapshots"],
    [{ ...processed("invalid-wager"), initial_result: { ...success("invalid-wager"), snapshotVersion: 2 },
      terminal_result: { ...success("invalid-wager"), snapshotVersion: 2 } }, "ck_wager_snapshots"],
    [{ ...processed("invalid-wager"), initial_result: { ...success("invalid-wager"), balance: { amount: 0.01, currency: "BRL" } },
      terminal_result: { ...success("invalid-wager"), balance: { amount: 0.01, currency: "BRL" } } }, "ck_wager_snapshots"],
  ];
  for (const [override, constraint] of vectors) {
    await sqlViolation(insertWager(db, "invalid-wager", "schema-wallet", override), "23514", constraint);
  }
  await sqlViolation(insertWager(db, "wrong-player", "schema-wallet", {
    ...processed("wrong-player"), requested_player_id: "schema-other",
  }), "23503", "fk_wager_resolved_wallet_player_currency");

  await insertWager(db, "schema-ref", "schema-wallet", processed("schema-ref"));
  await sqlViolation(insertWager(db, "same-key", "schema-wallet", {
    ...processed("same-key"), idempotency_key: "schema-ref",
  }), "23505", "uq_external_provider_idempotency_key");
  await sqlViolation(insertWager(db, "same-external", "schema-wallet", {
    ...processed("same-external"), external_transaction_id: "schema-ref",
  }), "23505", "uq_external_provider_transaction");

  const refund = { kind: "REFUND", reference_external_transaction_id: "schema-ref", reference_transaction_id: "schema-ref" } as const;
  await insertWager(db, "schema-refund", "schema-wallet", { ...processed("schema-refund"), ...refund });
  await sqlViolation(insertWager(db, "second-refund", "schema-wallet", { ...processed("second-refund"), ...refund }),
    "23505", "uq_processed_reversal_reference_kind");
  const insertLedger = (wallet: string, after: string) => db.query(`
    INSERT INTO jungle.wallet_ledger_entries
      (id, wallet_id, transaction_id, currency, direction, amount_minor, balance_before_minor, balance_after_minor, wallet_version, created_at)
    VALUES ('schema-entry', $1, 'schema-ref', 'BRL', 'CREDIT', '1', '0', $2, '1', $3)
  `, [wallet, after, timestamp]);
  await sqlViolation(insertLedger("schema-wallet", "2"), "23514", "ck_ledger_balance_equation");
  await sqlViolation(insertLedger("schema-other", "1"), "23503", "fk_ledger_wager_wallet_currency");
  await insertLedger("schema-wallet", "1");

  const { rows: [record] } = await db.query<WagerRecord>("SELECT * FROM jungle.wager_transactions WHERE id = 'schema-ref'");
  expect(wagerFromRecord(record).terminalResult).toEqual(success("schema-ref"));
  for (const corrupted of [
    { ...record, amount_minor: "1.50" }, { ...record, amount_minor: "NaN" }, { ...record, hash_version: null },
    { ...record, terminal_result: { ...success("schema-ref"), balance: { amount: "0.0", currency: "BRL" } } },
    { ...record, terminal_result: { ...success("wrong-id") } },
  ]) expect(() => wagerFromRecord(corrupted)).toThrow();
  expect((await db.query("SELECT id FROM jungle.wallet_ledger_entries WHERE id = 'schema-entry'")).rowCount).toBe(1);
});

test("runtime triggers protect first-written snapshots, terminal state, inbox, enqueue and job deadline", async () => {
  await insertWallet(db, "history-wallet");
  const wager = external("history-pending", "history-wallet", { kind: "REFUND", reference: "history-reference" });
  const inboxIdentity = { consumerName: "wager-transaction-requested-v1", messageId: "history-msg" };
  const open = await persistence.openWallet.execute({ playerId: "history-open", initialBalance: amount("0.01") });
  const { rows: [{ id: eventId }] } = await db.query(
    "SELECT id FROM jungle.outbox_messages WHERE aggregate_id = $1 ORDER BY id", [open.id],
  );

  await persistence.unitOfWork.run(async ({ inbox, wagers, pendingReferences }) => {
    expect(await inbox.reserve(inboxIdentity, hash)).toEqual({ inserted: true });
    expect(await wagers.reserveExternal(wager)).toEqual({ inserted: true });
    wager.markPendingReference();
    await wagers.update(wager, "PENDING", { resolvedWalletId: "history-wallet", initialResult: pending(wager.id), terminalResult: null });
    await pendingReferences.create(wager.id);
    await inbox.complete(inboxIdentity, { disposition: "ACK", outcomeCode: "PENDING_REFERENCE" }, wager.id);
  });
  await sqlViolation(db.query("UPDATE jungle.wager_transactions SET origin = 'INTERNAL_OPENING' WHERE id = $1", [wager.id]), "42501");
  await sqlViolation(owner.query("UPDATE jungle.wager_transactions SET amount_minor = 2 WHERE id = $1", [wager.id]),
    "23514", "trg_wager_history");
  await sqlViolation(db.query("UPDATE jungle.wager_transactions SET resolved_wallet_id = NULL WHERE id = $1", [wager.id]),
    "23514", "trg_wager_history");
  await sqlViolation(db.query("UPDATE jungle.wager_transactions SET initial_result = '{}' WHERE id = $1", [wager.id]),
    "23514", "trg_wager_history");
  await sqlViolation(db.query("UPDATE jungle.wager_transactions SET status = 'PENDING' WHERE id = $1", [wager.id]),
    "23514", "trg_wager_history");
  await sqlViolation(db.query("UPDATE jungle.inbox_messages SET outcome_code = 'PROCESSED' WHERE message_id = 'history-msg'"),
    "23514", "trg_inbox_history");
  await sqlViolation(owner.query("UPDATE jungle.outbox_messages SET payload = '{}' WHERE id = $1", [eventId]),
    "23514", "trg_outbox_history");
  await sqlViolation(db.query("UPDATE jungle.outbox_messages SET lease_token = 'token' WHERE id = $1", [eventId]),
    "23514", "ck_outbox_lease");
  await sqlViolation(owner.query("UPDATE jungle.pending_reference_jobs SET expires_at = expires_at + interval '1 sec' WHERE transaction_id = $1", [wager.id]),
    "23514", "trg_job_history");
  await sqlViolation(db.query("UPDATE jungle.pending_reference_jobs SET completed_at = $1, blocked_at = $1 WHERE transaction_id = $2",
    [timestamp, wager.id]), "23514", "ck_job_terminal");

  await db.query(`UPDATE jungle.outbox_messages SET attempts = 1, total_claims = 1, lease_token = 'token', lease_until = $1
    WHERE id = $2`, [timestamp, eventId]);
  await db.query(`UPDATE jungle.outbox_messages SET published_at = $1, lease_token = NULL, lease_until = NULL
    WHERE id = $2`, [timestamp, eventId]);
  await sqlViolation(db.query("UPDATE jungle.outbox_messages SET published_at = NULL WHERE id = $1", [eventId]),
    "23514", "trg_outbox_history");

  const rejected = { snapshotVersion: 1, transactionId: wager.id, status: "REJECTED",
    result: "BUSINESS_REJECTION", failureCode: "REFERENCE_NOT_FOUND" } as const;
  wager.reject("REFERENCE_NOT_FOUND", timestamp.getTime());
  await persistence.unitOfWork.run(async ({ wagers }) => {
    await wagers.update(wager, "PENDING_REFERENCE", { resolvedWalletId: "history-wallet",
      initialResult: pending(wager.id), terminalResult: rejected });
  });
  await sqlViolation(db.query("UPDATE jungle.wager_transactions SET failure_code = 'SELF_REFERENCE' WHERE id = $1", [wager.id]),
    "23514", "trg_wager_history");
  expect((await persistence.reads.getWager(wager.id))?.initialResult).toEqual(pending(wager.id));
  expect((await persistence.reads.getWager(wager.id))?.terminalResult).toEqual(rejected);
  const { rows: [inbox] } = await db.query("SELECT disposition, outcome_code FROM jungle.inbox_messages WHERE message_id = 'history-msg'");
  expect(inbox).toEqual({ disposition: "ACK", outcome_code: "PENDING_REFERENCE" });
  const { rows: [state] } = await db.query("SELECT published_at, attempts, total_claims FROM jungle.outbox_messages WHERE id = $1", [eventId]);
  expect(state).toEqual({ published_at: timestamp, attempts: "1", total_claims: "1" });
  await db.query("UPDATE jungle.pending_reference_jobs SET attempts = 9223372036854775807 WHERE transaction_id = $1", [wager.id]);
  expect(await persistence.unitOfWork.run(({ pendingReferences }) => pendingReferences.find(wager.id)))
    .toMatchObject({ attempts: 9223372036854775807n, completedAt: null });
  await sqlViolation(db.query("UPDATE jungle.pending_reference_jobs SET attempts = attempts + 1 WHERE transaction_id = $1", [wager.id]),
    "22003");
  await db.query("UPDATE jungle.pending_reference_jobs SET completed_at = $1 WHERE transaction_id = $2", [timestamp, wager.id]);
  await sqlViolation(db.query("UPDATE jungle.pending_reference_jobs SET completed_at = NULL WHERE transaction_id = $1", [wager.id]),
    "23514", "trg_job_history");
});

test("ledger and audit protect UPDATE, DELETE and TRUNCATE even if table-owner privileges allow the commands", async () => {
  const opened = await persistence.openWallet.execute({ playerId: "audit-open-player", initialBalance: amount("0.01") });
  const { rows: [{ id: eventId }] } = await db.query(
    "SELECT id FROM jungle.outbox_messages WHERE aggregate_id = $1 ORDER BY id LIMIT 1", [opened.id],
  );
  // Exercise the physical audit record independently of a future administrative rearm use case.
  await db.query(`
    INSERT INTO jungle.outbox_rearm_audit (event_id, actor_id, reason, previous_generation, new_generation)
    VALUES ($1, 'audit-actor', 'disposable fixture', 0, 1)
  `, [eventId]);
  await sqlViolation(db.query(`UPDATE jungle.wallet_ledger_entries SET balance_after_minor = 0 WHERE wallet_id = $1`, [opened.id]), "42501");
  await sqlViolation(db.query("UPDATE jungle.outbox_rearm_audit SET reason = 'rewritten' WHERE event_id = $1", [eventId]), "42501");
  for (const [table, column, value, trigger] of [
    ["wallet_ledger_entries", "direction", "DEBIT", "trg_ledger_append_only"],
    ["outbox_rearm_audit", "reason", "rewritten", "trg_rearm_append_only"],
  ]) {
    await sqlViolation(owner.query(`UPDATE jungle.${table} SET ${column} = $1`, [value]), "23514", trigger);
    await sqlViolation(owner.query(`DELETE FROM jungle.${table}`), "23514", trigger);
    await sqlViolation(owner.query(`TRUNCATE jungle.${table}`), "23514", trigger);
  }
  const { rows: [audit] } = await db.query(
    "SELECT actor_id, reason, previous_generation, new_generation FROM jungle.outbox_rearm_audit WHERE event_id = $1", [eventId],
  );
  expect(audit).toEqual({ actor_id: "audit-actor", reason: "disposable fixture", previous_generation: "0", new_generation: "1" });
  expect((await db.query("SELECT direction FROM jungle.wallet_ledger_entries WHERE wallet_id = $1", [opened.id])).rows).toEqual([{ direction: "CREDIT" }]);
});

const walletRejectionCodes = ["WALLET_NOT_FOUND", "WALLET_PLAYER_MISMATCH", "WALLET_CURRENCY_MISMATCH"] as const;
const observedBalance = { amount: "1.23", currency: "BRL" };

function walletRejection(id: string, failureCode: typeof walletRejectionCodes[number]) {
  return { snapshotVersion: 1, transactionId: id, status: "REJECTED", result: "BUSINESS_REJECTION", failureCode } as const;
}

function failedResult(id: string) {
  return {
    snapshotVersion: 1, transactionId: id, status: "FAILED",
    result: "PERMANENT_FAILURE", failureCode: "PERMANENT_PROCESSING_FAILURE",
  } as const;
}

async function readWagerRecord(id: string): Promise<WagerRecord> {
  const { rows: [record] } = await db.query<WagerRecord>("SELECT * FROM jungle.wager_transactions WHERE id = $1", [id]);
  return record;
}

function acceptWager(id: string, resolvedWalletId: string | null, terminal: ResultSnapshot, initial = terminal) {
  return db.query(`
    UPDATE jungle.wager_transactions
    SET status = $2, failure_code = $3, resolved_wallet_id = $4, initial_result = $5, terminal_result = $6
    WHERE id = $1
  `, [id, terminal.status, "failureCode" in terminal ? terminal.failureCode : null, resolvedWalletId, initial, terminal]);
}

async function expectNoWagerEffects(walletId: string) {
  const { rows: [effects] } = await owner.query(`
    SELECT balance_minor, version,
      (SELECT count(*) FROM jungle.wallet_ledger_entries WHERE wallet_id = $1) AS ledger_count,
      (SELECT count(*) FROM jungle.outbox_messages WHERE aggregate_id = $1) AS outbox_count
    FROM jungle.wallets WHERE id = $1
  `, [walletId]);
  expect(effects).toEqual({ balance_minor: "999", version: "1", ledger_count: "0", outbox_count: "0" });
}

test("F01-R1 runtime rejects wallet rejection INSERTs and UPDATEs with a resolved link or a balance", async () => {
  const walletId = "wallet-rejection-sql";
  await insertWallet(db, walletId, "999");

  for (const failureCode of walletRejectionCodes) {
    const insertId = `insert-${failureCode}`;
    const updateId = `update-${failureCode}`;
    await insertWager(db, updateId, walletId);
    const reserved = await readWagerRecord(updateId);
    for (const [resolvedWalletId, balance, constraint] of [
      [walletId, undefined, "ck_wager_status"],
      [walletId, observedBalance, "ck_wager_status"],
      [null, observedBalance, "ck_wager_snapshots"],
    ] as const) {
      const insertion = { ...walletRejection(insertId, failureCode), ...(balance && { balance }) };
      await sqlViolation(insertWager(db, insertId, walletId, {
        status: "REJECTED", failure_code: failureCode, resolved_wallet_id: resolvedWalletId,
        initial_result: insertion, terminal_result: insertion,
      }), "23514", constraint);
      expect(await readWagerRecord(insertId)).toBeUndefined();

      const update = { ...walletRejection(updateId, failureCode), ...(balance && { balance }) };
      await sqlViolation(acceptWager(updateId, resolvedWalletId, update), "23514", constraint);
      expect(await readWagerRecord(updateId)).toEqual(reserved);
    }

    const requestedWallet = failureCode === "WALLET_NOT_FOUND" ? "wallet-rejection-absent" : walletId;
    const legitimate = walletRejection(insertId, failureCode);
    await insertWager(db, insertId, requestedWallet, {
      requested_player_id: failureCode === "WALLET_PLAYER_MISMATCH" ? "different-player" : walletId,
      currency: failureCode === "WALLET_CURRENCY_MISMATCH" ? "USD" : "BRL",
      status: "REJECTED", failure_code: failureCode, initial_result: legitimate, terminal_result: legitimate,
    });
    expect(await persistence.reads.getWager(insertId)).toMatchObject({
      resolvedWalletId: null, initialResult: legitimate, terminalResult: legitimate,
    });
  }
  await expectNoWagerEffects(walletId);
});

test("F01-R1 mapper accepts wallet rejections without resolution and rejects corrupted records read from PostgreSQL", async () => {
  for (const failureCode of walletRejectionCodes) {
    const id = `mapped-${failureCode}`;
    const snapshot = walletRejection(id, failureCode);
    await insertWager(db, id, "wallet-rejection-mapper", {
      status: "REJECTED", failure_code: failureCode, initial_result: snapshot, terminal_result: snapshot,
    });
    const record = await readWagerRecord(id);
    expect(wagerFromRecord(record)).toMatchObject({ resolvedWalletId: null, initialResult: snapshot, terminalResult: snapshot });
    const withBalance = { ...snapshot, balance: observedBalance };
    for (const corrupted of [
      { ...record, resolved_wallet_id: record.requested_wallet_id },
      { ...record, resolved_wallet_id: record.requested_wallet_id, initial_result: withBalance, terminal_result: withBalance },
      { ...record, initial_result: withBalance, terminal_result: withBalance },
      { ...record, initial_result: { ...pending(id), balance: observedBalance } },
    ]) {
      expect(() => wagerFromRecord(corrupted)).toThrow(RangeError);
    }
  }
});

test("F02-R1 runtime and read mapper preserve optional FAILED balances and pending acceptance history", async () => {
  const walletId = "failed-with-history";
  await insertWallet(db, walletId, "999");
  const firstId = "failed-first-acceptance";
  const first = { ...failedResult(firstId), balance: observedBalance };
  await insertWager(db, firstId, walletId, {
    resolved_wallet_id: walletId, status: "FAILED", failure_code: first.failureCode,
    initial_result: first, terminal_result: first,
  });
  expect(await persistence.reads.getWager(firstId)).toMatchObject({ resolvedWalletId: walletId, initialResult: first, terminalResult: first });

  for (const resolvedWalletId of [null, walletId]) {
    const id = resolvedWalletId === null ? "failed-unresolved" : "failed-resolved-no-balance";
    const snapshot = failedResult(id);
    await insertWager(db, id, walletId);
    await acceptWager(id, resolvedWalletId, snapshot);
    const wager = await persistence.reads.getWager(id);
    expect(wager?.resolvedWalletId).toBe(resolvedWalletId);
    expect(wager?.initialResult).toEqual(snapshot);
    expect(wager?.terminalResult).toEqual(snapshot);
  }

  const pendingId = "failed-after-pending-reference";
  const initial = { ...pending(pendingId), balance: { amount: "0.00", currency: "BRL" } };
  const terminal = { ...failedResult(pendingId), balance: observedBalance };
  await insertWager(db, pendingId, walletId, {
    status: "PENDING_REFERENCE", resolved_wallet_id: walletId,
    reference_external_transaction_id: "failed-missing-reference", initial_result: initial,
  });
  const reserved = await readWagerRecord(pendingId);
  await sqlViolation(acceptWager(pendingId, walletId, terminal, terminal), "23514", "trg_wager_history");
  expect(await readWagerRecord(pendingId)).toEqual(reserved);
  await acceptWager(pendingId, walletId, terminal, initial);
  expect((await readWagerRecord(pendingId)).initial_result).toEqual(reserved.initial_result);
  const wager = await persistence.reads.getWager(pendingId);
  expect(wager?.initialResult).toEqual(initial);
  expect(wager?.terminalResult).toEqual(terminal);
  await expectNoWagerEffects(walletId);
});

test("F02-R1 runtime rejects unverified or mismatched FAILED snapshots and preserves the reserved record", async () => {
  const walletId = "failed-snapshot-guard-wallet";
  await insertWallet(db, walletId, "999");
  const id = "failed-snapshot-guard";
  const withoutBalance = failedResult(id);
  const snapshot = { ...withoutBalance, balance: observedBalance };
  await insertWager(db, id, walletId);
  const reserved = await readWagerRecord(id);
  await sqlViolation(acceptWager(id, null, snapshot), "23514", "ck_wager_snapshots");
  expect(await readWagerRecord(id)).toEqual(reserved);
  await sqlViolation(acceptWager(id, walletId, snapshot, withoutBalance), "23514", "trg_wager_history");
  expect(await readWagerRecord(id)).toEqual(reserved);
  const otherBalance = { ...snapshot, balance: { ...observedBalance, amount: "1.24" } };
  await sqlViolation(acceptWager(id, walletId, snapshot, otherBalance), "23514", "trg_wager_history");
  expect(await readWagerRecord(id)).toEqual(reserved);

  const mismatchId = "failed-incompatible-link";
  const mismatch = { ...failedResult(mismatchId), balance: observedBalance };
  for (const identity of [
    { requested_player_id: "different-player" },
    { currency: "USD" },
  ]) {
    const balance = { ...observedBalance, currency: identity.currency ?? "BRL" };
    const result = { ...mismatch, balance };
    await sqlViolation(insertWager(db, mismatchId, walletId, {
      ...identity, resolved_wallet_id: walletId, status: "FAILED", failure_code: result.failureCode,
      initial_result: result, terminal_result: result,
    }), "23503", "fk_wager_resolved_wallet_player_currency");
    expect(await readWagerRecord(mismatchId)).toBeUndefined();
  }
  await expectNoWagerEffects(walletId);
});

test("F02-R1 mapper rejects corrupted FAILED balances and compares both first-acceptance snapshots", async () => {
  const walletId = "failed-mapper-wallet";
  await insertWallet(db, walletId, "999");
  const id = "failed-for-mapper";
  const withoutBalance = failedResult(id);
  await insertWager(db, id, walletId, {
    resolved_wallet_id: walletId, status: "FAILED", failure_code: withoutBalance.failureCode,
    initial_result: withoutBalance, terminal_result: withoutBalance,
  });
  const record = await readWagerRecord(id);
  const snapshot = { ...withoutBalance, balance: observedBalance };
  expect(() => wagerFromRecord({ ...record, terminal_result: snapshot })).toThrow("First terminal acceptance has differing snapshots");
  expect(() => wagerFromRecord({
    ...record, initial_result: snapshot, terminal_result: { ...snapshot, balance: { ...observedBalance, amount: "1.24" } },
  })).toThrow("First terminal acceptance has differing snapshots");
  for (const [resolvedWalletId, balance] of [
    [null, observedBalance],
    [walletId, null],
    [walletId, { ...observedBalance, currency: "USD" }],
  ] as const) {
    const corrupted = { ...withoutBalance, balance };
    expect(() => wagerFromRecord({
      ...record, resolved_wallet_id: resolvedWalletId, initial_result: corrupted, terminal_result: corrupted,
    })).toThrow(RangeError);
  }
});
