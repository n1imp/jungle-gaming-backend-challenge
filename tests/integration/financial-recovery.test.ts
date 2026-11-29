import { afterAll, beforeAll, expect, test } from "bun:test";
import { MikroORM } from "@mikro-orm/postgresql";
import { createPostgresPersistence } from "../../src/bootstrap/postgres";
import { FinancialEngine } from "../../src/financial/application/financial-engine";
import { DiagnosedPermanentFailure, FinancialTransactionError } from "../../src/financial/application/operation-recovery";
import { OpenWallet } from "../../src/financial/application/open-wallet";
import { validateWagerCommand } from "../../src/financial/application/wager-command";
import type { WagerRepositories } from "../../src/financial/application/persistence";
import { PostgresDatabase, TransactionDeadlineExceeded, type TransactionBoundary } from "../../src/shared/infrastructure/persistence/postgres-database";
import { databaseUrl } from "../../src/shared/infrastructure/persistence/database-config";
import { walletEntity } from "../../src/financial/infrastructure/persistence/wallet-record";
import { amount, insertWallet, newClient, waitForLock } from "./fixtures";

const observer = newClient();
beforeAll(() => observer.connect());
afterAll(() => observer.end());

const command = (walletId: string, overrides = {}) => ({
  walletId, playerId: walletId, providerId: "recovery-provider", externalTransactionId: walletId,
  idempotencyKey: walletId, kind: "BET", roundId: "round", gameId: "game",
  money: { amount: "1.00", currency: "BRL" }, ...overrides,
});

async function effects(walletId: string) {
  const { rows: [facts] } = await observer.query(`
    SELECT
      (SELECT balance_minor FROM jungle.wallets WHERE id=$1) AS balance,
      (SELECT count(*)::int FROM jungle.wager_transactions WHERE requested_wallet_id=$1) AS wagers,
      (SELECT count(*)::int FROM jungle.wallet_ledger_entries WHERE wallet_id=$1) AS ledger,
      (SELECT count(*)::int FROM jungle.outbox_messages WHERE coalesce(payload->'data'->>'walletId', payload->'data'->>'requestedWalletId')=$1) AS events,
      (SELECT count(*)::int FROM jungle.pending_reference_jobs j JOIN jungle.wager_transactions w ON w.id=j.transaction_id
        WHERE w.requested_wallet_id=$1) AS jobs
  `, [walletId]);
  return facts;
}

test("lost COMMIT acknowledgment confirms exact durable wager from a fresh context", async () => {
  const wallet = "recovery-lost-ack";
  await insertWallet(observer, wallet, "1000");
  const connections: number[] = [];
  const boundary: TransactionBoundary = async (verb, finish, pid) => {
    await finish();
    if (verb === "COMMIT") {
      connections.push(pid);
      if (connections.length === 1) {
        expect(await effects(wallet)).toEqual({ balance: "900", wagers: 1, ledger: 1, events: 2, jobs: 0 });
        throw new Error("controlled loss of COMMIT acknowledgment");
      }
    }
  };
  const db = await createPostgresPersistence(undefined, boundary);
  try {
    expect(await db.financialEngine.execute(command(wallet))).toMatchObject({
      outcome: "accepted", idempotentReplay: true, snapshot: { status: "PROCESSED", balance: { amount: "9.00", currency: "BRL" } },
    });
    expect(connections).toHaveLength(2);
    expect(connections[1]).not.toBe(connections[0]);
    const { rows } = await observer.query("SELECT pid FROM pg_stat_activity WHERE pid=$1", [connections[0]]);
    expect(rows).toEqual([]);
    expect(await effects(wallet)).toEqual({ balance: "900", wagers: 1, ledger: 1, events: 2, jobs: 0 });
  } finally {
    await db.close();
  }
});

test("pre-send COMMIT interruption arbitrates the same identities within the original budget", async () => {
  const wallet = "recovery-pre-send";
  await insertWallet(observer, wallet, "1000");
  let commits = 0;
  const db = await createPostgresPersistence(undefined, async (verb, finish) => {
    if (verb === "COMMIT" && ++commits === 1) {
      expect(await effects(wallet)).toEqual({ balance: "1000", wagers: 0, ledger: 0, events: 0, jobs: 0 });
      throw new Error("controlled interruption before COMMIT send");
    }
    await finish();
  });
  try {
    expect(await db.financialEngine.execute(command(wallet))).toMatchObject({ outcome: "accepted", idempotentReplay: false });
    expect(commits).toBe(3); // Uncertain attempt, fresh lookup, protected reservation.
    expect(await effects(wallet)).toEqual({ balance: "900", wagers: 1, ledger: 1, events: 2, jobs: 0 });
  } finally {
    await db.close();
  }
});

test("OpenWallet confirms its own committed ID after losing the response and preserves duplicate conflict", async () => {
  let commits = 0;
  const db = await createPostgresPersistence(undefined, async (verb, finish) => {
    await finish();
    if (verb === "COMMIT" && ++commits === 1) throw new Error("controlled opening acknowledgment loss");
  });
  try {
    const input = { playerId: "recovery-open-player", initialBalance: amount("5.25") };
    const opened = await db.openWallet.execute(input);
    expect(opened).toMatchObject({ playerId: input.playerId, balance: { amount: "5.25", currency: "BRL" }, version: 1 });
    expect(commits).toBe(2);
    expect(await effects(opened.id)).toEqual({ balance: "525", wagers: 1, ledger: 1, events: 2, jobs: 0 });
    await expect(db.openWallet.execute(input)).rejects.toMatchObject({ code: "WALLET_ALREADY_EXISTS" });
    expect(await effects(opened.id)).toEqual({ balance: "525", wagers: 1, ledger: 1, events: 2, jobs: 0 });
  } finally {
    await db.close();
  }
});

test("diagnosed permanent failure records FAILED only in a protected transaction after confirmed rollback", async () => {
  const wallet = "recovery-permanent";
  await insertWallet(observer, wallet, "1000");
  const db = await createPostgresPersistence();
  try {
    let attempt = 0;
    const engine = new FinancialEngine({
      run: (work, budget) => db.unitOfWork.run(async repos => {
        const outcome = await work(repos);
        if (++attempt === 1) {
          expect(await effects(wallet)).toEqual({ balance: "1000", wagers: 0, ledger: 0, events: 0, jobs: 0 });
          throw new DiagnosedPermanentFailure("controlled positive diagnosis");
        }
        return outcome;
      }, budget),
    });
    const result = await engine.execute(command(wallet));
    if (result.outcome !== "accepted") throw new Error("Expected a durable snapshot");
    expect(result.snapshot).toMatchObject({ status: "FAILED", failureCode: "PERMANENT_PROCESSING_FAILURE" });
    expect(attempt).toBe(2);
    const { rows: [stored] } = await observer.query(`
      SELECT status, initial_result, terminal_result, resolved_wallet_id FROM jungle.wager_transactions
      WHERE requested_wallet_id=$1
    `, [wallet]);
    expect(stored).toEqual({
      status: "FAILED", initial_result: result.snapshot, terminal_result: result.snapshot, resolved_wallet_id: wallet,
    });
    expect(await db.financialEngine.execute(command(wallet))).toEqual({ ...result, idempotentReplay: true });
    expect(await effects(wallet)).toEqual({ balance: "1000", wagers: 1, ledger: 0, events: 0, jobs: 0 });
    await db.financialEngine.execute(command(wallet, { kind: "WIN", idempotencyKey: "new-credit", externalTransactionId: "new-credit" }));
    expect(await effects(wallet)).toEqual({ balance: "1100", wagers: 2, ledger: 1, events: 2, jobs: 0 });
    expect(await db.financialEngine.execute(command(wallet))).toEqual({ ...result, idempotentReplay: true });
  } finally {
    await db.close();
  }
});

test("a real lock timeout rolls back and retries the same command with fresh state", async () => {
  const wallet = "recovery-lock-timeout";
  await insertWallet(observer, wallet, "1000");
  const blocker = newClient();
  await blocker.connect();
  const rolledBack = Promise.withResolvers<number>();
  const db = await createPostgresPersistence(undefined, async (verb, finish, pid) => {
    await finish();
    if (verb === "ROLLBACK") rolledBack.resolve(pid);
  });
  await blocker.query("BEGIN");
  await blocker.query("SELECT id FROM jungle.wallets WHERE id=$1 FOR NO KEY UPDATE", [wallet]);
  const sqlStates: string[] = [];
  const engine = new FinancialEngine({
    async run(work, budget) {
      try {
        return await db.unitOfWork.run(work, budget);
      } catch (error) {
        if (error instanceof FinancialTransactionError && error.kind === "rolled-back") {
          const { cause } = error;
          if (typeof cause === "object" && cause !== null && "code" in cause && typeof cause.code === "string") {
            sqlStates.push(cause.code);
            console.log("SQLSTATE " + cause.code + " after confirmed rollback");
          }
        }
        throw error;
      }
    },
  });
  const pending = engine.execute(command(wallet));
  void pending.catch(() => {});
  try {
    const waiting = await waitForLock(observer, "for no key update");
    expect(await Promise.race([rolledBack.promise, pending])).toBe(waiting.pid);
    expect(await effects(wallet)).toEqual({ balance: "1000", wagers: 0, ledger: 0, events: 0, jobs: 0 });
    await blocker.query("COMMIT");
    expect(await pending).toMatchObject({ outcome: "accepted", idempotentReplay: false });
    expect(sqlStates).toEqual(["55P03"]);
    expect(await effects(wallet)).toEqual({ balance: "900", wagers: 1, ledger: 1, events: 2, jobs: 0 });
  } finally {
    await blocker.query("ROLLBACK");
    await pending.catch(() => {});
    await blocker.end();
    await db.close();
  }
}, 9000);

type WriteStage = "reserve" | "status" | "wallet" | "ledger" | "outbox-first" | "outbox-second" | "job";

function injectAfter(repositories: WagerRepositories, stage: WriteStage, fail: () => Promise<never>): WagerRepositories {
  function after<Args extends unknown[], Result>(method: (...args: Args) => Promise<Result>, invocation = 1) {
    let calls = 0;
    return async (...args: Args) => {
      const result = await method(...args);
      if (++calls === invocation) await fail();
      return result;
    };
  }
  const { wagers, wallets, ledger, outbox, pendingReferences } = repositories;
  switch (stage) {
    case "reserve": return { ...repositories, wagers: { ...wagers, reserveExternal: after(wagers.reserveExternal) } };
    case "status": return { ...repositories, wagers: { ...wagers, update: after(wagers.update) } };
    case "wallet": return { ...repositories, wallets: { ...wallets, update: after(wallets.update) } };
    case "ledger": return { ...repositories, ledger: { ...ledger, append: after(ledger.append) } };
    case "outbox-first": return { ...repositories, outbox: { enqueue: after(outbox.enqueue) } };
    case "outbox-second": return { ...repositories, outbox: { enqueue: after(outbox.enqueue, 2) } };
    case "job": return { ...repositories, pendingReferences: { create: after(pendingReferences.create) } };
  }
}

test.each(["reserve", "status", "wallet", "ledger", "outbox-first", "outbox-second", "job"] as const)(
  "failure after %s leaves zero partial writes before and after confirmed rollback", async (stage) => {
    const wallet = "recovery-write-" + stage;
    const untouched = { balance: "1000", wagers: 0, ledger: 0, events: 0, jobs: 0 };
    await insertWallet(observer, wallet, "1000");
    const fault = new Error("controlled write boundary: " + stage);
    const db = await createPostgresPersistence();
    try {
      let rollbackConfirmed = false;
      const engine = new FinancialEngine({
        async run(work, budget) {
          try {
            return await db.unitOfWork.run(repos => work(injectAfter(repos, stage, async () => {
              expect(await effects(wallet)).toEqual(untouched);
              throw fault;
            })), budget);
          } catch (error) {
            rollbackConfirmed = error instanceof FinancialTransactionError && error.kind === "rolled-back";
            throw error;
          }
        },
      });
      const input = command(wallet, stage === "job" ? { kind: "REFUND", referenceExternalTransactionId: "not-committed" } : {});
      await expect(engine.execute(input)).rejects.toBe(fault);
      expect(rollbackConfirmed).toBeTrue();
      expect(await effects(wallet)).toEqual(untouched);
      expect(await db.financialEngine.execute(input)).toMatchObject({ outcome: "accepted", idempotentReplay: false });
      expect(await effects(wallet)).toEqual(stage === "job"
        ? { balance: "1000", wagers: 1, ledger: 0, events: 1, jobs: 1 }
        : { balance: "900", wagers: 1, ledger: 1, events: 2, jobs: 0 });
    } finally {
      await db.close();
    }
  },
);

test("a structured unexpected UNIQUE rolls back without retry or terminal business result", async () => {
  const wallet = "recovery-unexpected-unique";
  await insertWallet(observer, wallet, "1000");
  const db = await createPostgresPersistence();
  try {
    const engine = new FinancialEngine(db.unitOfWork, () => "same-generated-id");
    await expect(engine.execute(command(wallet))).rejects.toMatchObject({ code: "23505", constraint: "pk_outbox_messages" });
    console.log("SQLSTATE 23505 pk_outbox_messages");
    expect(await effects(wallet)).toEqual({ balance: "1000", wagers: 0, ledger: 0, events: 0, jobs: 0 });
  } finally {
    await db.close();
  }
});

test("an absent primary read while a competitor is in flight waits for unique arbitration", async () => {
  const wallet = "recovery-in-flight";
  await insertWallet(observer, wallet, "1000");
  const request = command(wallet);
  let commits = 0;
  const lost = Promise.withResolvers<void>();
  const written = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const db = await createPostgresPersistence(undefined, async (verb, finish) => {
    if (verb === "COMMIT" && ++commits === 1) {
      lost.resolve();
      throw new Error("controlled cutoff before first COMMIT send");
    }
    await finish();
  });
  const other = await createPostgresPersistence();
  const winner = other.unitOfWork.run(async repos => {
    await lost.promise;
    const finish = await other.financialEngine.runInUnitOfWork(validateWagerCommand(request), repos);
    written.resolve();
    await release.promise;
    return finish;
  });
  void winner.catch(written.reject);
  let started = 0;
  let settled = false;
  const engine = new FinancialEngine({
    async run(work, budget) {
      if (++started === 2) {
        await written.promise;
        expect(await effects(wallet)).toEqual({ balance: "1000", wagers: 0, ledger: 0, events: 0, jobs: 0 });
      }
      return db.unitOfWork.run(work, budget);
    },
  });
  const response = engine.execute(request).finally(() => { settled = true; });
  void response.catch(() => {});
  try {
    await written.promise;
    await waitForLock(observer, 'insert into "jungle"."wager_transactions"');
    expect(settled).toBeFalse();
    expect(started).toBe(3);
    release.resolve();
    const accepted = await winner;
    if (accepted.outcome !== "accepted") throw new Error("Expected competing acceptance");
    expect(await response).toEqual({ ...accepted, idempotentReplay: true });
    expect(await effects(wallet)).toEqual({ balance: "900", wagers: 1, ledger: 1, events: 2, jobs: 0 });
  } finally {
    lost.resolve();
    release.resolve();
    await Promise.allSettled([winner, response]);
    await other.close();
    await db.close();
  }
});

test("FAILED is forbidden after unconfirmed rollback even for a positive diagnosis", async () => {
  const wallet = "recovery-lost-rollback";
  await insertWallet(observer, wallet, "1000");
  const db = await createPostgresPersistence(undefined, async (verb, finish) => {
    await finish();
    if (verb === "ROLLBACK") throw new Error("controlled loss of ROLLBACK acknowledgment");
  });
  let attempts = 0;
  const engine = new FinancialEngine({
    run: (work, budget) => db.unitOfWork.run(async repos => {
      attempts++;
      await work(repos);
      throw new DiagnosedPermanentFailure("controlled positive diagnosis");
    }, budget),
  });
  try {
    await expect(engine.execute(command(wallet))).rejects.toMatchObject({ kind: "rollback-unknown" });
    expect(attempts).toBe(1);
    expect(await effects(wallet)).toEqual({ balance: "1000", wagers: 0, ledger: 0, events: 0, jobs: 0 });
  } finally {
    await db.close();
  }
});

test("a competing normal winner is preserved by the permanent-failure recording path", async () => {
  const wallet = "recovery-permanent-winner";
  await insertWallet(observer, wallet, "1000");
  const db = await createPostgresPersistence();
  try {
    let attempts = 0;
    const input = command(wallet);
    const engine = new FinancialEngine({
      async run(work, budget) {
        if (++attempts === 2) {
          expect(await db.financialEngine.execute(input)).toMatchObject({ outcome: "accepted", idempotentReplay: false });
        }
        return db.unitOfWork.run(async repos => {
          const result = await work(repos);
          if (attempts === 1) throw new DiagnosedPermanentFailure("controlled positive diagnosis");
          return result;
        }, budget);
      },
    });
    expect(await engine.execute(input)).toMatchObject({ outcome: "accepted", idempotentReplay: true, snapshot: { status: "PROCESSED" } });
    expect(await effects(wallet)).toEqual({ balance: "900", wagers: 1, ledger: 1, events: 2, jobs: 0 });
  } finally {
    await db.close();
  }
});

test("uncertain OpenWallet resolves a competing owner as duplicate", async () => {
  let commits = 0;
  const db = await createPostgresPersistence(undefined, async (verb, finish) => {
    if (verb === "COMMIT" && ++commits === 1) throw new Error("controlled opening cutoff before send");
    await finish();
  });
  const other = await createPostgresPersistence();
  const input = { playerId: "recovery-opening-competing-owner", initialBalance: amount("1.00") };
  let tries = 0;
  const ids = ["recovery-losing-wallet", "recovery-losing-opening", "recovery-losing-ledger",
    "recovery-losing-event-1", "recovery-losing-event-2"];
  const opener = new OpenWallet({
    async run(work, budget) {
      if (++tries === 2) await other.openWallet.execute(input);
      return db.unitOfWork.run(work, budget);
    },
  }, () => ids.shift()!);
  try {
    await expect(opener.execute(input)).rejects.toMatchObject({ code: "WALLET_ALREADY_EXISTS" });
    const { rows: [owner] } = await observer.query("SELECT id FROM jungle.wallets WHERE player_id=$1", [input.playerId]);
    expect(owner.id).not.toBe("recovery-losing-wallet");
    expect(await effects(owner.id)).toEqual({ balance: "100", wagers: 1, ledger: 1, events: 2, jobs: 0 });
    expect(await effects("recovery-losing-wallet")).toEqual({ balance: null, wagers: 0, ledger: 0, events: 0, jobs: 0 });
  } finally {
    await other.close();
    await db.close();
  }
});

test("the transaction budget includes pool waits and applies both local PostgreSQL timeout settings", async () => {
  const orm = await MikroORM.init({ clientUrl: databaseUrl("runtime"), entities: [walletEntity], pool: { min: 0, max: 1 } });
  const database = new PostgresDatabase(orm);
  const held = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const owner = database.transaction("write", async (_, sql) => {
    const { rows } = await sql.raw(`
      SELECT current_setting('lock_timeout') AS lock, current_setting('statement_timeout') AS statement,
        current_setting('transaction_isolation') AS isolation
    `);
    expect(rows).toEqual([{ lock: "2s", statement: "5s", isolation: "read committed" }]);
    held.resolve();
    await release.promise;
  }, { remaining: () => 10000 });
  void owner.catch(held.reject);
  try {
    await held.promise;
    const deadline = performance.now() + 100;
    await expect(database.transaction("write", async () => {
      throw new Error("expired acquisition must not begin");
    }, { remaining: () => deadline - performance.now() })).rejects.toBeInstanceOf(TransactionDeadlineExceeded);
    release.resolve();
    await owner;
    expect(await database.transaction("write", async (_, sql) => (await sql.raw("SELECT 1 AS ok")).rows)).toEqual([{ ok: 1 }]);
  } finally {
    release.resolve();
    await owner.catch(() => {});
    await orm.close();
  }
});

test("caller abort and unattributed PostgreSQL query cancellation remain distinct and never produce FAILED", async () => {
  const wallet = "recovery-query-cancel";
  await insertWallet(observer, wallet, "1000");
  const db = await createPostgresPersistence();
  const blocker = newClient();
  await blocker.connect();
  await blocker.query("BEGIN");
  await blocker.query("SELECT id FROM jungle.wallets WHERE id=$1 FOR NO KEY UPDATE", [wallet]);
  try {
    const sqlCancelled = db.financialEngine.execute(command(wallet));
    void sqlCancelled.catch(() => {});
    const active = await waitForLock(observer, "for no key update");
    const { rows } = await observer.query("SELECT pg_cancel_backend($1) AS cancelled", [active.pid]);
    expect(rows).toEqual([{ cancelled: true }]);
    await expect(sqlCancelled).rejects.toMatchObject({ code: "57014" });
    console.log("SQLSTATE 57014 from controlled pg_cancel_backend");

    const controller = new AbortController();
    const reason = new Error("caller stopped waiting");
    const callerCancelled = db.financialEngine.execute(command(wallet), undefined, controller.signal);
    void callerCancelled.catch(() => {});
    await waitForLock(observer, "for no key update");
    controller.abort(reason);
    await expect(callerCancelled).rejects.toBe(reason);
    expect(await effects(wallet)).toEqual({ balance: "1000", wagers: 0, ledger: 0, events: 0, jobs: 0 });
  } finally {
    await blocker.query("ROLLBACK");
    await blocker.end();
    await db.close();
  }
});

test("three confirmed lock-timeout rollbacks exhaust C8 without durable effects or FAILED", async () => {
  const wallet = "recovery-lock-exhaustion";
  await insertWallet(observer, wallet, "1000");
  const blocker = newClient();
  await blocker.connect();
  await blocker.query("BEGIN");
  await blocker.query("SELECT id FROM jungle.wallets WHERE id=$1 FOR NO KEY UPDATE", [wallet]);
  let rollbacks = 0;
  const db = await createPostgresPersistence(undefined, async (verb, finish) => {
    await finish();
    if (verb === "ROLLBACK") rollbacks++;
  });
  try {
    await expect(db.financialEngine.execute(command(wallet))).rejects.toMatchObject({
      code: "INFRASTRUCTURE_UNAVAILABLE", retryable: true, cause: { kind: "rolled-back", cause: { code: "55P03" } },
    });
    expect(rollbacks).toBe(3);
    expect(await effects(wallet)).toEqual({ balance: "1000", wagers: 0, ledger: 0, events: 0, jobs: 0 });
    console.log("SQLSTATE 55P03: 3 confirmed rollbacks, 0 durable effects");
  } finally {
    await blocker.query("ROLLBACK");
    await blocker.end();
    await db.close();
  }
}, 14000);
