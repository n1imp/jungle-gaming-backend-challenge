import { afterAll, beforeAll, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { Client } from "pg";
import { createPostgresPersistence } from "../../src/bootstrap/postgres";
import { OpenWallet } from "../../src/financial/application/open-wallet";
import { Money } from "../../src/financial/domain/money";
import { databaseUrl } from "../../src/shared/infrastructure/persistence/database-config";

const observer = new Client({ connectionString: databaseUrl("runtime") });
let persistence: Awaited<ReturnType<typeof createPostgresPersistence>>;

beforeAll(async () => {
  await observer.connect();
  persistence = await createPostgresPersistence(databaseUrl("runtime"));
});
afterAll(async () => {
  await persistence?.close();
  await observer.end();
});

const instant = 1700000000123;
async function openingRows(walletId: string) {
  const { rows } = await observer.query(`
    SELECT
      (SELECT count(*)::int FROM jungle.wallets WHERE id = $1) AS wallets,
      (SELECT count(*)::int FROM jungle.wager_transactions WHERE requested_wallet_id = $1) AS wagers,
      (SELECT count(*)::int FROM jungle.wallet_ledger_entries WHERE wallet_id = $1) AS ledger,
      (SELECT count(*)::int FROM jungle.outbox_messages WHERE aggregate_id = $1) AS outbox
  `, [walletId]);
  return rows[0];
}

test("zero has no effects; positive opening commits only final OPENING, ledger and the two H v1 events", async () => {
  const ids = ["open-zero", "open-positive", "open-wager", "open-entry", "open-event1", "open-event2"];
  const open = new OpenWallet(persistence.unitOfWork, () => ids.shift()!, () => instant);
  const zero = await open.execute({
    playerId: "open-player-zero", initialBalance: Money.zero("BRL"), correlationId: "open-cor",
  });
  expect(zero).toMatchObject({ id: "open-zero", version: 1, balance: { amount: "0.00", currency: "BRL" } });
  expect(await openingRows("open-zero")).toEqual({ wallets: 1, wagers: 0, ledger: 0, outbox: 0 });

  const money = { amount: "90071992547409.93", currency: "BRL" };
  const positive = await open.execute({
    playerId: "open-player", initialBalance: Money.from(money), correlationId: "open-cor",
  });
  expect(positive).toMatchObject({ id: "open-positive", version: 1, balance: money });
  expect(await openingRows(positive.id)).toEqual({ wallets: 1, wagers: 1, ledger: 1, outbox: 2 });
  const { rows: [wager] } = await observer.query(`
    SELECT status, origin, kind, amount_minor, provider_id, external_transaction_id, round_id,
      game_id, idempotency_key, payload_hash, hash_version, initial_result, terminal_result
    FROM jungle.wager_transactions WHERE id = 'open-wager'
  `);
  expect(wager).toEqual({
    status: "PROCESSED", origin: "INTERNAL_OPENING", kind: "OPENING", amount_minor: "9007199254740993",
    provider_id: null, external_transaction_id: null, round_id: null, game_id: null, idempotency_key: null,
    payload_hash: null, hash_version: null, initial_result: null, terminal_result: null,
  });
  const { rows: [ledger] } = await observer.query(`
    SELECT direction, balance_before_minor, balance_after_minor, wallet_version
    FROM jungle.wallet_ledger_entries WHERE transaction_id = 'open-wager'
  `);
  expect(ledger).toEqual({
    direction: "CREDIT", balance_before_minor: "0", balance_after_minor: "9007199254740993", wallet_version: "1",
  });

  const { rows } = await observer.query(`
    SELECT id, event_type, destination, message_group_id, dedup_id, payload
    FROM jungle.outbox_messages WHERE aggregate_id = $1 ORDER BY id
  `, [positive.id]);
  const sha = (value: string) => createHash("sha256").update(value).digest("hex");
  const common = { aggregateId: positive.id, correlationId: "open-cor", causationId: "open-wager",
    occurredAt: "2023-11-14T22:13:20.123Z", version: 1 };
  expect(rows).toEqual([
    { id: "open-event1", event_type: "WagerTransactionProcessed", destination: "wager-events.fifo",
      message_group_id: `wallet:${sha(positive.id)}`, dedup_id: sha("open-event1"),
      payload: { ...common, eventId: "open-event1", eventType: "WagerTransactionProcessed", data: {
        transactionId: "open-wager", origin: "INTERNAL_OPENING", status: "PROCESSED", kind: "OPENING",
        playerId: "open-player", walletId: positive.id, money,
      } } },
    { id: "open-event2", event_type: "WalletBalanceChanged", destination: "wager-events.fifo",
      message_group_id: `wallet:${sha(positive.id)}`, dedup_id: sha("open-event2"),
      payload: { ...common, eventId: "open-event2", eventType: "WalletBalanceChanged", data: {
        walletId: positive.id, transactionId: "open-wager", direction: "CREDIT", money,
        balanceBefore: { amount: "0.00", currency: "BRL" }, balanceAfter: money, walletVersion: 1,
      } } },
  ]);
  const duplicate = new OpenWallet(persistence.unitOfWork, () => "open-duplicate", () => instant);
  await expect(duplicate.execute({
    playerId: positive.playerId, initialBalance: Money.from(money), correlationId: "open-cor",
  })).rejects.toMatchObject({ code: "WALLET_ALREADY_EXISTS" });
  expect(await openingRows("open-duplicate")).toEqual({ wallets: 0, wagers: 0, ledger: 0, outbox: 0 });
  expect(await openingRows(positive.id)).toEqual({ wallets: 1, wagers: 1, ledger: 1, outbox: 2 });
});

test("an independent observer sees none of the four writes before commit or after rollback", async () => {
  const ids = ["open-rollback", "open-rollback-wager", "open-rollback-entry", "open-rollback-e1", "open-rollback-e2"];
  const operation = new OpenWallet({
    run: (work) => persistence.unitOfWork.run(async (repositories) => {
      await work(repositories);
      expect(await openingRows("open-rollback")).toEqual({ wallets: 0, wagers: 0, ledger: 0, outbox: 0 });
      throw new Error("injected failure after writes");
    }),
  }, () => ids.shift()!, () => instant);
  await expect(operation.execute({
    playerId: "open-rollback-player", initialBalance: Money.from({ amount: "1.00", currency: "BRL" }),
    correlationId: "open-rollback-cor",
  })).rejects.toThrow("injected failure after writes");
  expect(await openingRows("open-rollback")).toEqual({ wallets: 0, wagers: 0, ledger: 0, outbox: 0 });
});
