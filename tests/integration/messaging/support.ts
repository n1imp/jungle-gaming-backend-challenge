import assert from "node:assert/strict";
import type { Client } from "pg";
import { randomUUID } from "node:crypto";
import type { provisionBroker } from "./broker";

export type Broker = Awaited<ReturnType<typeof provisionBroker>>;
type WorkerMode = "consumer" | "consumer-paused" | "consumer-crash" | "consumer-redelivery" | "consumer-shutdown" | "consumer-ack-loss"
  | "consumer-val-overlap" | "reference" | "publisher" | "publisher-crash" | "publisher-claim-crash" | "publisher-mark-loss";

export class TestProcesses {
  private readonly owned = new Set<ReturnType<TestProcesses["spawn"]>>();

  spawn(mode: WorkerMode) {
    const messages: string[] = [];
    const child = Bun.spawn([process.execPath, new URL("worker.ts", import.meta.url).pathname, mode], {
      stdin: "ignore", stdout: "ignore", stderr: "ignore",
      env: {
        PATH: process.env.PATH,
        JUNGLE_MESSAGING_DISPOSABLE: process.env.JUNGLE_MESSAGING_DISPOSABLE,
        JUNGLE_SQS_TEST_ENDPOINT: process.env.JUNGLE_SQS_TEST_ENDPOINT,
        JUNGLE_DB_RUNTIME_URL: process.env.JUNGLE_DB_RUNTIME_URL,
      },
      ipc(value) { if (typeof value === "string") messages.push(value); },
    });
    console.log("Owned worker", mode, child.pid);
    const result = { child, messages, mode };
    this.owned.add(result);
    return result;
  }

  async seen(worker: ReturnType<TestProcesses["spawn"]>, name: string, timeout = 6_000) {
    await until(() => {
      if (worker.messages.includes(name)) return true;
      if (worker.child.exitCode !== null || worker.messages.includes("startup-failed")) {
        throw new Error(`Worker ${worker.mode} exited before ${name}, signals: ${worker.messages.join(",")}`);
      }
      return false;
    }, timeout, `${worker.mode}: ${name}; observed=${worker.messages.join(",")}`);
  }

  async terminate(worker: ReturnType<TestProcesses["spawn"]>, signal: "SIGTERM" | "SIGKILL") {
    worker.child.kill(signal);
    const code = await deadline(worker.child.exited, 47_000, `${worker.mode} exit`);
    assert.equal(code, signal === "SIGTERM" ? 0 : 137);
    this.owned.delete(worker);
    console.log("Owned worker exit", worker.mode, worker.child.pid, signal, code);
  }

  async close() {
    await Promise.all([...this.owned].map(async ({ child, mode }) => {
      if (child.exitCode === null) child.kill("SIGKILL");
      await deadline(child.exited, 5_000, `${mode} cleanup`);
      console.log("Owned worker cleanup", mode, child.pid);
    }));
    this.owned.clear();
  }
}

export async function deadline<T>(operation: Promise<T>, ms: number, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      operation,
      new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(`Timed out: ${label}`)), ms); }),
    ]);
  } finally { clearTimeout(timer); }
}

export async function until<T>(observe: () => T | Promise<T>, ms: number, label: string): Promise<NonNullable<T>> {
  const end = performance.now() + ms;
  do {
    const value = await observe();
    if (value) return value;
    await Bun.sleep(150);
  } while (performance.now() < end);
  throw new Error(`Timed out: ${label}`);
}

export function command(walletId: string, externalTransactionId = randomUUID().toString(), changes = {}) {
  return {
    providerId: "imp6-provider", externalTransactionId, idempotencyKey: externalTransactionId, playerId: walletId,
    walletId, roundId: "imp6-round", gameId: "imp6-game", kind: "WIN", money: { amount: "1.00", currency: "BRL" },
    ...changes,
  };
}

export function envelope(data: ReturnType<typeof command>, messageId = randomUUID().toString()) {
  return { messageId, type: "WagerTransactionRequested", occurredAt: "2026-11-29T12:30:00.000Z", data };
}

export async function fixtureWallet(db: Client, id: string) {
  await db.query(`INSERT INTO jungle.wallets (id, player_id, currency, balance_minor, version, created_at, updated_at)
    VALUES ($1, $1, 'BRL', 0, 1, date_trunc('milliseconds', clock_timestamp()), date_trunc('milliseconds', clock_timestamp()))`, [id]);
}

export async function walletFacts(db: Client, id: string) {
  const { rows: [facts] } = await db.query(`
    SELECT balance_minor::text AS balance, version::text AS version,
      (SELECT count(*)::int FROM jungle.wager_transactions WHERE requested_wallet_id=$1) AS wagers,
      (SELECT count(*)::int FROM jungle.wallet_ledger_entries WHERE wallet_id=$1) AS ledger,
      (SELECT coalesce(sum(balance_after_minor - balance_before_minor),0)::text FROM jungle.wallet_ledger_entries WHERE wallet_id=$1) AS ledger_balance,
      (SELECT count(*)::int FROM jungle.outbox_messages WHERE
        coalesce(payload->'data'->>'walletId', payload->'data'->>'requestedWalletId')=$1) AS events
    FROM jungle.wallets WHERE id=$1`, [id]);
  return facts;
}

export async function inboxFacts(db: Client, id: string) {
  return (await db.query(
    `SELECT disposition, outcome_code, payload_hash, hash_version, transaction_id FROM jungle.inbox_messages
     WHERE consumer_name='wager-transaction-requested-v1' AND message_id=$1`, [id])).rows[0];
}

export const afterWin = { balance: "100", version: "2", wagers: 1, ledger: 1, ledger_balance: "100", events: 2 };
export const zero = { balance: "0", version: "1", wagers: 0, ledger: 0, ledger_balance: "0", events: 0 };
