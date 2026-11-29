import { afterAll, beforeAll, expect, test } from "bun:test";
import { MikroORM } from "@mikro-orm/postgresql";
import { createPostgresPersistence } from "../../src/bootstrap/postgres";
import { walletRepository } from "../../src/financial/infrastructure/persistence/financial-repositories";
import { walletEntity } from "../../src/financial/infrastructure/persistence/wallet-record";
import { PostgresDatabase } from "../../src/shared/infrastructure/persistence/postgres-database";
import { databaseUrl } from "../../src/shared/infrastructure/persistence/database-config";
import { Wallet } from "../../src/financial/domain/wallet";
import { amount, external, hash, insertWallet, instant, newClient, pending, rejection, waitForLock } from "./fixtures";

const observer = newClient();
const writer = newClient();
let persistence: Awaited<ReturnType<typeof createPostgresPersistence>>;
beforeAll(async () => {
  await observer.connect();
  await writer.connect();
  persistence = await createPostgresPersistence();
});
afterAll(async () => {
  await persistence?.close();
  await observer.end();
  await writer.end();
});

test("same-wallet lock waits and refreshes a stale identity map; another wallet and KEY SHARE progress", async () => {
  await insertWallet(writer, "lock-wallet", "10");
  await insertWallet(writer, "other-lock-wallet", "30");
  const orm = await MikroORM.init({ clientUrl: databaseUrl("runtime"), entities: [walletEntity], allowGlobalContext: false });
  const database = new PostgresDatabase(orm);
  await writer.query("BEGIN");
  let waiting: Promise<Wallet | undefined> | undefined;
  try {
    await writer.query("SELECT id FROM jungle.wallets WHERE id = 'lock-wallet' FOR NO KEY UPDATE");
    waiting = database.transaction("write", async (em, sql) => {
      // Prime a stale ORM entity to prove the supported lock path uses refresh:true.
      const stale = await em.findOneOrFail(walletEntity, { id: "lock-wallet" });
      expect(stale.balance_minor).toBe("10");
      const { rows: [settings] } = await sql.raw("SELECT current_setting('transaction_isolation') AS isolation");
      expect(settings.isolation).toBe("read committed");
      return walletRepository(em, sql).lockAndRead("lock-wallet");
    });
    void waiting.catch(() => {});
    await waitForLock(observer, "for no key update");

    const other = await persistence.unitOfWork.run(({ wallets }) => wallets.lockAndRead("other-lock-wallet"));
    expect(other?.balance.toString()).toBe("0.30");
    await observer.query("BEGIN");
    try {
      await observer.query("SET LOCAL lock_timeout = '500ms'");
      const { rowCount } = await observer.query("SELECT id FROM jungle.wallets WHERE id = 'lock-wallet' FOR KEY SHARE");
      expect(rowCount).toBe(1);
    } finally {
      await observer.query("ROLLBACK");
    }

    await writer.query("UPDATE jungle.wallets SET balance_minor = 19, version = 2 WHERE id = 'lock-wallet'");
    await writer.query("COMMIT");
    const refreshed = await waiting;
    expect(refreshed?.toSnapshot()).toMatchObject({ balance: { amount: "0.19", currency: "BRL" }, version: 2 });

    const settings = await database.transaction("snapshot", async (_, sql) => {
      const { rows } = await sql.raw(`
        SELECT current_setting('transaction_isolation') AS isolation, current_setting('transaction_read_only') AS read_only
      `);
      return rows[0];
    });
    expect(settings).toEqual({ isolation: "repeatable read", read_only: "on" });
  } finally {
    await writer.query("ROLLBACK");
    await waiting?.catch(() => {});
    await orm.close();
  }
});

test("new statement resolves conflict after competing commit and reads both provider identities", async () => {
  const winner = external("race-winner", "race-wallet", { key: "race-k", externalId: "race-e" });
  const contender = external("race-loser", "race-wallet", { key: "race-k", externalId: "race-e" });
  const ready = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const competing = persistence.unitOfWork.run(async ({ wagers }) => {
    expect(await wagers.reserveExternal(winner)).toEqual({ inserted: true });
    winner.reject("WALLET_NOT_FOUND", instant);
    await wagers.update(winner, "PENDING", { resolvedWalletId: null, initialResult: rejection(winner.id), terminalResult: rejection(winner.id) });
    ready.resolve();
    await release.promise;
  });
  let waiting: ReturnType<typeof persistence.unitOfWork.run> | undefined;
  try {
    await Promise.race([ready.promise, competing]);
    const reservation = persistence.unitOfWork.run(({ wagers }) => wagers.reserveExternal(contender));
    waiting = reservation;
    void reservation.catch(() => {});
    await waitForLock(observer, 'insert into "jungle"."wager_transactions"');
    expect((await observer.query("SELECT id FROM jungle.wager_transactions WHERE id = 'race-winner'")).rowCount).toBe(0);
    release.resolve();
    await competing;
    const outcome = await reservation;
    expect(outcome.inserted).toBe(false);
    if (outcome.inserted) throw new Error("Expected identity conflict");
    expect([outcome.byKey?.transaction.id, outcome.byExternalId?.transaction.id]).toEqual([winner.id, winner.id]);
    expect(outcome.byKey?.initialResult).toEqual(rejection(winner.id));

    const second = external("race-second", "race-wallet", { key: "race-k2", externalId: "race-e2" });
    await persistence.unitOfWork.run(async ({ wagers }) => {
      expect(await wagers.reserveExternal(second)).toEqual({ inserted: true });
      second.reject("WALLET_NOT_FOUND", instant);
      await wagers.update(second, "PENDING", { resolvedWalletId: null, initialResult: rejection(second.id), terminalResult: rejection(second.id) });
    });
    const crossed = external("race-crossed", "race-wallet", { key: "race-k", externalId: "race-e2" });
    const crossedResult = await persistence.unitOfWork.run(({ wagers }) => wagers.reserveExternal(crossed));
    if (crossedResult.inserted) throw new Error("Expected crossed identities");
    expect([crossedResult.byKey?.transaction.id, crossedResult.byExternalId?.transaction.id]).toEqual([winner.id, second.id]);
  } finally {
    release.resolve();
    await competing.catch(() => {});
    await waiting?.catch(() => {});
  }
});

test("rejects commits with incomplete reservations and rolls back completed inbox/outbox/job work together", async () => {
  const identity = { consumerName: "wager-transaction-requested-v1", messageId: "uow-inbox" };
  const wager = external("uow-wager", "uow-wallet", { kind: "REFUND", reference: "uow-ref" });
  await expect(persistence.unitOfWork.run(async ({ wagers }) => {
    expect(await wagers.reserveExternal(wager)).toEqual({ inserted: true });
  })).rejects.toThrow("incomplete wager reservation");

  await expect(persistence.unitOfWork.run(async ({ inbox }) => {
    expect(await inbox.reserve(identity, hash)).toEqual({ inserted: true });
  })).rejects.toThrow("incomplete inbox reservation");

  await insertWallet(writer, "uow-wallet");
  const eventId = "uow-event";
  await expect(persistence.unitOfWork.run(async ({ inbox, wagers, pendingReferences, outbox }) => {
    await inbox.reserve(identity, hash);
    await wagers.reserveExternal(wager);
    wager.markPendingReference();
    await wagers.update(wager, "PENDING", { resolvedWalletId: "uow-wallet", initialResult: pending(wager.id), terminalResult: null });
    await pendingReferences.create(wager.id);
    await outbox.enqueue({
      eventId, eventType: "WagerTransactionPendingReference", aggregateId: "uow-wallet",
      correlationId: "uow-correlation", occurredAt: new Date(instant).toISOString(), version: 1,
      data: { transactionId: wager.id, status: "PENDING_REFERENCE" },
    }, "uow-wallet");
    await inbox.complete(identity, { disposition: "ACK", outcomeCode: "PENDING_REFERENCE" }, wager.id);
    const job = await pendingReferences.find(wager.id);
    expect(job).toMatchObject({ transactionId: wager.id, attempts: 0n, leaseToken: null });
    expect(job!.expiresAt - job!.pendingSince).toBe(900_000);
    expect(await outbox.find(eventId)).toMatchObject({ attempts: 0, retryGeneration: 0n, totalClaims: 0n });
    expect(await inbox.find(identity)).toMatchObject({ disposition: "ACK", hashVersion: 1 });
    throw new Error("representative rollback");
  })).rejects.toThrow("representative rollback");

  const { rows: [counts] } = await observer.query(`
    SELECT
      (SELECT count(*) FROM jungle.wager_transactions WHERE id = 'uow-wager') AS wagers,
      (SELECT count(*) FROM jungle.inbox_messages WHERE message_id = 'uow-inbox') AS inbox,
      (SELECT count(*) FROM jungle.outbox_messages WHERE id = 'uow-event') AS outbox,
      (SELECT count(*) FROM jungle.pending_reference_jobs WHERE transaction_id = 'uow-wager') AS jobs
  `);
  expect(counts).toEqual({ wagers: "0", inbox: "0", outbox: "0", jobs: "0" });
});

test("a swallowed database statement error cannot turn an aborted transaction into a confirmed result", async () => {
  await insertWallet(writer, "uow-existing");
  const { wallet } = Wallet.open({ id: "uow-duplicate", playerId: "uow-existing", initialBalance: amount("0.00"), createdAt: instant });
  await expect(persistence.unitOfWork.run(async ({ wallets }) => {
    try {
      await wallets.insert(wallet);
    } catch (error) {
      expect(error).toMatchObject({ code: "WALLET_ALREADY_EXISTS" });
    }
    return "must not commit";
  })).rejects.toMatchObject({ code: "25P02" });
  expect((await observer.query("SELECT id FROM jungle.wallets WHERE player_id = 'uow-existing'")).rows).toEqual([{ id: "uow-existing" }]);
});
