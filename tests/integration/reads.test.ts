import { afterAll, beforeAll, expect, test } from "bun:test";
import type { Client } from "pg";
import { createPostgresPersistence } from "../../src/bootstrap/postgres";
import { createApplicationContext, FINANCIAL_READS } from "../../src/bootstrap/application-context";
import { OpenWallet } from "../../src/financial/application/open-wallet";
import type { FinancialReads } from "../../src/financial/application/persistence";
import { WalletLedgerEntry } from "../../src/financial/domain/wallet-ledger-entry";
import { amount, external, insertWallet, instant, newClient, success, timestamp, waitForLock } from "./fixtures";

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

async function credit(id: string, walletId: string, value: string, occurredAt = instant) {
  const transaction = external(id, walletId, { money: amount(value) });
  await persistence.unitOfWork.run(async ({ wallets, wagers, ledger }) => {
    expect(await wagers.reserveExternal(transaction)).toEqual({ inserted: true });
    const wallet = await wallets.lockAndRead(walletId);
    if (!wallet) throw new Error("Missing fixture wallet");
    const effect = wallet.credit(transaction.money, occurredAt);
    transaction.markProcessed(undefined, occurredAt);
    const result = success(transaction.id, effect.balanceAfter.toJSON());
    await wagers.update(transaction, "PENDING", { resolvedWalletId: walletId, initialResult: result, terminalResult: result });
    await wallets.update(wallet);
    await ledger.append(WalletLedgerEntry.create(`entry-${id}`, id, effect));
    expect((await ledger.findByTransactionId(id))?.walletVersion).toBe(wallet.version);
  });
}

async function rawCredit(db: Client, id: string, walletId: string, cents: string, version: string) {
  const result = success(id);
  await db.query(`
    INSERT INTO jungle.wager_transactions
      (id, requested_wallet_id, requested_player_id, resolved_wallet_id, currency, amount_minor, origin, kind,
       status, provider_id, external_transaction_id, idempotency_key, payload_hash, hash_version, round_id, game_id,
       created_at, processed_at, initial_result, terminal_result)
    VALUES ($1, $2, $2, $2, 'BRL', $3, 'EXTERNAL', 'WIN', 'PROCESSED', 'read-oracle', $1, $1, repeat('a', 64), 1,
      'round', 'game', $4, $4, $5, $5)
  `, [id, walletId, cents, timestamp, result]);
  await db.query(`
    INSERT INTO jungle.wallet_ledger_entries
      (id, wallet_id, transaction_id, currency, direction, amount_minor, balance_before_minor, balance_after_minor, wallet_version, created_at)
    VALUES ($1, $2, $1, 'BRL', 'CREDIT', $3, 0, $3, $4, $5)
  `, [id, walletId, cents, version, timestamp]);
}

async function oracle(walletId: string) {
  const { rows: [row] } = await db.query(`
    SELECT w.balance_minor AS stored, COUNT(e.id) AS entries,
      COALESCE(SUM(CASE WHEN e.direction = 'CREDIT' THEN e.amount_minor ELSE -e.amount_minor END), 0) AS calculated
    FROM jungle.wallets w LEFT JOIN jungle.wallet_ledger_entries e ON e.wallet_id = w.id AND e.currency = w.currency
    WHERE w.id = $1 GROUP BY w.balance_minor
  `, [walletId]);
  return row;
}

test("Nest's opt-in PostgreSQL wiring opens and reads wallets, matching the separate SQL oracle", async () => {
  const app = await createApplicationContext({ postgres: {} });
  try {
    const open = app.get(OpenWallet);
    const reads = app.get<FinancialReads>(FINANCIAL_READS);
    for (const [value, cents, entries] of [["0.00", "0", "0"], ["123.45", "12345", "1"]]) {
      const wallet = await open.execute({ playerId: `read-nest-${cents}`, initialBalance: amount(value) });
      const result = await reads.reconcile(wallet.id);
      expect(await oracle(wallet.id)).toEqual({ stored: cents, entries, calculated: cents });
      expect(result).toEqual({
        walletId: wallet.id, storedBalance: { amount: value, currency: "BRL" }, calculatedBalance: { amount: value, currency: "BRL" },
        difference: { amount: "0.00", currency: "BRL" }, consistent: true, checkedEntries: Number(entries),
      });
    }
    expect(await reads.reconcile("read-absent")).toBeUndefined();
  } finally {
    await app.close();
  }
});

test("keyset is DESC by version with a stable high-water, independent of timestamps", async () => {
  const wallet = "read-page";
  await insertWallet(db, wallet);
  await credit("read-credit-a", wallet, "0.01", instant + 100);
  await credit("read-credit-b", wallet, "0.02", instant - 100);
  const first = await persistence.reads.listLedger(wallet, 1);
  expect(first?.entries.map((entry) => entry.walletVersion)).toEqual([3]);
  expect(first?.nextCursor).toEqual({ walletId: wallet, highWater: 3, lastVersion: 3 });
  await credit("read-credit-c", wallet, "0.03");
  const second = await persistence.reads.listLedger(wallet, 1, first!.nextCursor!);
  expect(second?.entries.map((entry) => entry.walletVersion)).toEqual([2]);
  expect(second?.nextCursor).toBeNull();
  expect((await persistence.reads.listLedger(wallet))?.entries.map((entry) => entry.walletVersion)).toEqual([4, 3, 2]);
  for (const limit of [0, 101, 1.5, NaN]) await expect(persistence.reads.listLedger(wallet, limit)).rejects.toThrow("limit");
  await expect(persistence.reads.listLedger("other", 1, first!.nextCursor!)).rejects.toThrow("cursor");
  expect(await oracle(wallet)).toEqual({ stored: "6", calculated: "6", entries: "3" });

  await db.query("SET enable_seqscan = off");
  try {
    const { rows } = await db.query(`EXPLAIN (COSTS OFF)
      SELECT * FROM jungle.wallet_ledger_entries
      WHERE wallet_id = $1 AND wallet_version <= 3 AND wallet_version < 3 ORDER BY wallet_version DESC LIMIT 2`, [wallet]);
    const plan = rows.map((row) => row["QUERY PLAN"]).join("\n");
    expect(plan).toContain("Index Scan Backward using uq_ledger_wallet_version");
    console.log(plan);
  } finally {
    await db.query("RESET enable_seqscan");
  }
});

test("reconciles +/- and wide divergence without updating data", async () => {
  const variants = [
    { id: "read-plus", stored: "8", entries: ["3"], calculated: "3", difference: "0.05" },
    { id: "read-minus", stored: "1", entries: ["3"], calculated: "3", difference: "-0.02" },
    { id: "read-wide", stored: "0", entries: ["99999999999999999999", "1"],
      calculated: "100000000000000000000", difference: "-1000000000000000000.00" },
  ];
  for (const { id, stored, entries, calculated, difference } of variants) {
    await insertWallet(db, id, stored);
    for (const [index, cents] of entries.entries()) await rawCredit(db, `${id}-${index}`, id, cents, String(index + 1));
    const initial = await oracle(id);
    expect(initial).toEqual({ stored, calculated, entries: String(entries.length) });
    const result = await persistence.reads.reconcile(id);
    expect(result?.consistent).toBe(false);
    expect(result?.difference).toEqual({ amount: difference, currency: "BRL" });
    expect(result?.checkedEntries).toBe(entries.length);
    expect(await oracle(id)).toEqual(initial);
  }
});

test("reconciliation holds one snapshot while an independent writer commits between wallet and ledger reads", async () => {
  const wallet = "read-snapshot";
  await insertWallet(db, wallet);
  await owner.query("BEGIN");
  let reading: ReturnType<typeof persistence.reads.reconcile> | undefined;
  try {
    await owner.query("LOCK TABLE jungle.wallet_ledger_entries IN ACCESS EXCLUSIVE MODE");
    reading = persistence.reads.reconcile(wallet);
    void reading.catch(() => {});
    await waitForLock(db, "sum(case direction");
    await rawCredit(owner, "read-committed-credit", wallet, "15", "2");
    await owner.query("UPDATE jungle.wallets SET balance_minor = 15, version = 2 WHERE id = $1", [wallet]);
    await owner.query("COMMIT");
    expect(await reading).toMatchObject({
      consistent: true, checkedEntries: 0, storedBalance: { amount: "0.00" }, calculatedBalance: { amount: "0.00" },
    });
    expect(await oracle(wallet)).toEqual({ stored: "15", calculated: "15", entries: "1" });
    expect(await persistence.reads.reconcile(wallet)).toMatchObject({
      consistent: true, checkedEntries: 1, storedBalance: { amount: "0.15" }, calculatedBalance: { amount: "0.15" },
    });
  } finally {
    await owner.query("ROLLBACK");
    await reading?.catch(() => {});
  }
});
