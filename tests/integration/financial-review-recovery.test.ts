import { afterAll, beforeAll, expect, test } from "bun:test";
import { createPostgresPersistence } from "../../src/bootstrap/postgres";
import { FinancialEngine } from "../../src/financial/application/financial-engine";
import type { WagerRepositories } from "../../src/financial/application/persistence";
import { validateWagerCommand } from "../../src/financial/application/wager-command";
import { insertWallet, newClient } from "./fixtures";

const observer = newClient();
beforeAll(() => observer.connect());
afterAll(() => observer.end());

function bet(wallet: string) {
  return {
    walletId: wallet, playerId: wallet, providerId: "review-provider", idempotencyKey: wallet,
    externalTransactionId: wallet, kind: "BET", roundId: "round", gameId: "game",
    money: { amount: "1.00", currency: "BRL" },
  };
}

async function effects(wallet: string) {
  const { rows: [row] } = await observer.query(`
    SELECT (SELECT balance_minor FROM jungle.wallets WHERE id=$1) AS balance,
      ARRAY(SELECT status FROM jungle.wager_transactions WHERE requested_wallet_id=$1 ORDER BY id) AS statuses,
      (SELECT count(*)::int FROM jungle.wallet_ledger_entries WHERE wallet_id=$1) AS ledger,
      (SELECT count(*)::int FROM jungle.outbox_messages
        WHERE coalesce(payload->'data'->>'walletId', payload->'data'->>'requestedWalletId')=$1) AS events,
      (SELECT count(*)::int FROM jungle.pending_reference_jobs j JOIN jungle.wager_transactions w ON j.transaction_id=w.id
        WHERE w.requested_wallet_id=$1) AS jobs
  `, [wallet]);
  return row;
}

const untouched = { balance: "1000", statuses: [], ledger: 0, events: 0, jobs: 0 };
const processed = { balance: "900", statuses: ["PROCESSED"], ledger: 1, events: 2, jobs: 0 };

test.each([
  ["recovers with a fresh ID", false],
  ["exhausts all three reservations", true],
] as const)("C4 primary-ID collision with an unrelated wager %s", async (_, exhaust) => {
  const wallet = exhaust ? "review-collision-exhausted" : "review-collision-retried";
  const donor = `${wallet}-donor`;
  await insertWallet(observer, wallet, "1000");
  await insertWallet(observer, donor, "1000");
  const finishes: string[] = [];
  const contexts = new Set<WagerRepositories>();
  const reservations: unknown[] = [];
  const locks: string[] = [];
  const db = await createPostgresPersistence(undefined, async (verb, finish) => {
    await finish();
    finishes.push(verb);
    if (verb === "ROLLBACK") expect(await effects(wallet)).toEqual(untouched);
  });

  try {
    const unrelated = await db.financialEngine.execute(bet(donor));
    if (unrelated.outcome !== "accepted") throw new Error("Expected unrelated wager fixture");
    const collisionId = unrelated.snapshot.transactionId;
    finishes.length = 0;
    let generated = 0;
    const engine = new FinancialEngine({
      run: (work, budget) => db.unitOfWork.run(repos => {
        contexts.add(repos);
        return work({
          ...repos,
          wagers: { ...repos.wagers, reserveExternal: transaction => {
            reservations.push(transaction.origin);
            return repos.wagers.reserveExternal(transaction);
          } },
          wallets: { ...repos.wallets, lockAndRead: id => {
            locks.push(id);
            return repos.wallets.lockAndRead(id);
          } },
        });
      }, budget),
    }, () => {
      generated++;
      return exhaust || generated === 1 ? collisionId : `${wallet}-fresh-${generated}`;
    });
    const input = bet(wallet);
    const command = validateWagerCommand(input);
    if (exhaust) {
      await expect(engine.execute(input)).rejects.toMatchObject({ code: "INFRASTRUCTURE_UNAVAILABLE", retryable: true });
      expect(finishes).toEqual(["ROLLBACK", "ROLLBACK", "ROLLBACK"]);
      expect(locks).toEqual([]);
      expect(await effects(wallet)).toEqual(untouched);
    } else {
      const result = await engine.execute(input);
      expect(result).toMatchObject({ outcome: "accepted", idempotentReplay: false, snapshot: {
        transactionId: `${wallet}-fresh-2`, status: "PROCESSED", balance: { amount: "9.00", currency: "BRL" },
      } });
      expect(finishes).toEqual(["ROLLBACK", "COMMIT"]);
      expect(locks).toEqual([wallet]);
      expect(await effects(wallet)).toEqual(processed);
    }
    expect(contexts.size).toBe(exhaust ? 3 : 2);
    expect(reservations).toHaveLength(contexts.size);
    for (const reservation of reservations) {
      expect(reservation).toMatchObject({ providerId: command.providerId, idempotencyKey: command.idempotencyKey,
        externalTransactionId: command.externalTransactionId, payloadHash: command.payloadHash });
    }
    expect(await effects(donor)).toEqual(processed);
    expect(await db.financialEngine.execute(bet(donor))).toEqual({ ...unrelated, idempotentReplay: true });
  } finally {
    await db.close();
  }
});

test("unresolved COMMIT returns unavailability when a later UoW fails before reservation", async () => {
  const wallet = "review-unresolved-commit";
  const input = bet(wallet);
  await insertWallet(observer, wallet, "1000");
  const cutOff = Promise.withResolvers<void>();
  const written = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const lostCommit = new Error("controlled interruption at first COMMIT boundary before send");
  const beforeReserve = new Error("controlled failure in a later UoW before reservation");
  let commits = 0;
  let laterRollbacks = 0;
  const db = await createPostgresPersistence(undefined, async (verb, finish) => {
    if (verb === "COMMIT" && ++commits === 1) {
      cutOff.resolve();
      throw lostCommit;
    }
    await finish();
    if (verb === "ROLLBACK") laterRollbacks++;
  });
  const other = await createPostgresPersistence();
  const winner = other.unitOfWork.run(async repos => {
    await cutOff.promise;
    const outcome = await other.financialEngine.runInUnitOfWork(validateWagerCommand(input), repos);
    written.resolve();
    await release.promise;
    return outcome;
  });
  void winner.catch(written.reject);
  let runs = 0;
  const engine = new FinancialEngine({
    async run(work, budget) {
      runs++;
      if (runs === 2) {
        await written.promise;
        expect(await effects(wallet)).toEqual(untouched);
        const read = await db.unitOfWork.run(work, budget);
        expect(read).toBeUndefined();
        release.resolve();
        await winner;
        return read;
      }
      if (runs === 3) return db.unitOfWork.run(async () => {
        expect(await effects(wallet)).toEqual(processed);
        throw beforeReserve;
      }, budget);
      return db.unitOfWork.run(work, budget);
    },
  });

  try {
    await expect(engine.execute(input)).rejects.toMatchObject({
      code: "INFRASTRUCTURE_UNAVAILABLE", retryable: true, cause: { errors: [
        { kind: "commit-unknown", cause: { cause: lostCommit } }, { kind: "rolled-back", cause: beforeReserve },
      ] },
    });
    expect(runs).toBe(3);
    expect(laterRollbacks).toBe(1);
    expect(await effects(wallet)).toEqual(processed);
    const accepted = await winner;
    if (accepted.outcome !== "accepted") throw new Error("Expected competing acceptance");
    expect(await other.financialEngine.execute(input)).toEqual({ ...accepted, idempotentReplay: true });
    expect(await effects(wallet)).toEqual(processed);
  } finally {
    cutOff.resolve();
    release.resolve();
    await Promise.allSettled([winner]);
    await other.close();
    await db.close();
  }
}, 12_000);
