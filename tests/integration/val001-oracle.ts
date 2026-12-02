import assert from "node:assert/strict";
import type { Client } from "pg";

/** Call on an idle, independently connected observer after the scenario settles. */
export async function inspectWallet(db: Client, id: string, observe?: (snapshot: Client) => Promise<void>) {
  await db.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
  try {
    const { rows: [wallet] } = await db.query<{ balance: string; version: string }>(
      "SELECT balance_minor::text AS balance, version::text FROM jungle.wallets WHERE id=$1", [id]);
    assert.ok(wallet, "Expected persisted wallet");
    const { rows } = await db.query<{
      id: string; kind: string; origin: string; status: string; provider_id: string | null;
      external_transaction_id: string | null; idempotency_key: string | null; wager_amount: string;
      amount: string | null; direction: string | null; before: string; after: string; version: string;
    }>(`
      SELECT w.id, w.kind, w.origin, w.status, w.provider_id, w.external_transaction_id, w.idempotency_key,
        w.amount_minor::text AS wager_amount, l.amount_minor::text AS amount, l.direction,
        l.balance_before_minor::text AS before, l.balance_after_minor::text AS after, l.wallet_version::text AS version
      FROM jungle.wager_transactions w LEFT JOIN jungle.wallet_ledger_entries l ON l.transaction_id=w.id
      WHERE w.requested_wallet_id=$1 ORDER BY l.wallet_version NULLS LAST, w.id
    `, [id]);
    const { rows: [ledger] } = await db.query<{ count: string; total: string }>(`
      SELECT count(*)::text AS count,
        coalesce(sum(CASE direction WHEN 'CREDIT' THEN amount_minor ELSE -amount_minor END),0)::text AS total
      FROM jungle.wallet_ledger_entries WHERE wallet_id=$1
    `, [id]);

    let balance = 0n;
    let version = 1n;
    const transactionIds = new Set<string>();
    const externalIds = new Set<string>();
    const keys = new Set<string>();
    const effects = [];
    for (const row of rows) {
      assert.ok(!transactionIds.has(row.id), "Duplicate ledger effect");
      transactionIds.add(row.id);
      if (row.origin === "EXTERNAL") {
        const external = JSON.stringify([row.provider_id, row.external_transaction_id]);
        const key = JSON.stringify([row.provider_id, row.idempotency_key]);
        assert.ok(!externalIds.has(external) && !keys.has(key), "Duplicate business identity");
        externalIds.add(external);
        keys.add(key);
      }
      const moves = row.status === "PROCESSED" && row.kind !== "LOSS";
      assert.equal(row.amount !== null, moves, "Unexpected or missing ledger effect");
      if (row.amount === null) continue;
      const amount = BigInt(row.amount);
      assert.ok(amount > 0n);
      assert.equal(amount, BigInt(row.wager_amount));
      assert.equal(BigInt(row.before), balance);
      if (row.kind === "OPENING") {
        assert.equal(effects.length, 0);
        assert.equal(row.origin, "INTERNAL_OPENING");
      } else {
        version++;
      }
      assert.equal(BigInt(row.version), version);
      assert.ok(row.direction === "CREDIT" || row.direction === "DEBIT");
      if (["OPENING", "WIN", "REFUND"].includes(row.kind)) assert.equal(row.direction, "CREDIT");
      if (row.kind === "BET") assert.equal(row.direction, "DEBIT");
      balance += row.direction === "CREDIT" ? amount : -amount;
      assert.ok(balance >= 0n);
      assert.equal(BigInt(row.after), balance);
      effects.push({ kind: row.kind, direction: row.direction, amount, version });
    }
    assert.equal(BigInt(ledger.count), BigInt(effects.length));
    assert.equal(BigInt(ledger.total), balance);
    assert.equal(BigInt(wallet.version), version);
    const stored = BigInt(wallet.balance);
    assert.ok(stored >= 0n);
    await observe?.(db);
    await db.query("COMMIT");
    return { stored, calculated: balance, consistent: stored === balance, version, effects, transactions: rows.length };
  } catch (error) {
    await db.query("ROLLBACK");
    throw error;
  }
}
