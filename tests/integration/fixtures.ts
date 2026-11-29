import { expect } from "bun:test";
import { Client } from "pg";
import { databaseUrl } from "../../src/shared/infrastructure/persistence/database-config";
import { Money } from "../../src/financial/domain/money";
import { WagerTransaction } from "../../src/financial/domain/wager-transaction";
import type { ResultSnapshot } from "../../src/financial/application/persistence";

export const hash = "a".repeat(64);
export const instant = 1700000000123;
export const timestamp = new Date(instant);
export const amount = (value: string) => Money.from({ amount: value, currency: "BRL" });

export const newClient = (role: "runtime" | "migration" = "runtime") =>
  new Client({ connectionString: databaseUrl(role), statement_timeout: 5000 });

export async function insertWallet(db: Client, id: string, balance: string | null = "0", currency = "BRL", playerId = id, version = "1") {
  await db.query(`
    INSERT INTO jungle.wallets (id, player_id, currency, balance_minor, version, created_at, updated_at)
    VALUES ($1, $2, $3, $4, $5, $6, $6)
  `, [id, playerId, currency, balance, version, timestamp]);
}

export const success = (id: string, balance?: ReturnType<Money["toJSON"]>): ResultSnapshot => ({
  snapshotVersion: 1, transactionId: id, status: "PROCESSED", result: "SUCCESS", ...(balance ? { balance } : {}),
});
export const pending = (id: string): ResultSnapshot => ({
  snapshotVersion: 1, transactionId: id, status: "PENDING_REFERENCE", result: "ACCEPTED",
});
export const rejection = (id: string): ResultSnapshot => ({
  snapshotVersion: 1, transactionId: id, status: "REJECTED", result: "BUSINESS_REJECTION", failureCode: "WALLET_NOT_FOUND",
});

export function external(id: string, walletId: string, options?: {
  playerId?: string; key?: string; externalId?: string; provider?: string; money?: Money;
  kind?: "WIN" | "LOSS" | "REFUND"; reference?: string;
}) {
  return WagerTransaction.create({
    id, walletId, playerId: options?.playerId ?? walletId, createdAt: instant, kind: options?.kind ?? "WIN",
    money: options?.money ?? amount("0.01"),
    origin: { type: "EXTERNAL", providerId: options?.provider ?? "provider", externalTransactionId: options?.externalId ?? id,
      roundId: "round", gameId: "game", idempotencyKey: options?.key ?? id, payloadHash: hash,
      ...(options?.reference ? { referenceExternalTransactionId: options.reference } : {}),
    },
  });
}

export async function sqlViolation(promise: Promise<unknown>, code: string, constraint?: string) {
  await expect(promise).rejects.toMatchObject(constraint ? { code, constraint } : { code });
  console.log(`SQLSTATE ${code}${constraint ? ` ${constraint}` : ""}`);
}

export async function waitForLock(db: Client, fragment: string) {
  const deadline = performance.now() + 2500;
  while (performance.now() < deadline) {
    const { rows } = await db.query<{ pid: number; wait_event: string }>(`
      SELECT pid, wait_event FROM pg_stat_activity
      WHERE pid <> pg_backend_pid() AND usename = current_user AND state = 'active' AND wait_event_type = 'Lock'
        AND lower(query) LIKE $1 AND cardinality(pg_blocking_pids(pid)) > 0
    `, [`%${fragment}%`]);
    if (rows.length) {
      console.log(`PostgreSQL lock wait observed on ${fragment} (${rows[0].wait_event})`);
      return rows[0];
    }
    await Bun.sleep(10);
  }
  throw new Error(`No PostgreSQL lock wait observed for ${fragment}`);
}
