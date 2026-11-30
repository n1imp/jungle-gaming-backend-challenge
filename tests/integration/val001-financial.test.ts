import { afterAll, beforeAll, expect, test } from "bun:test";
import { createPostgresPersistence } from "../../src/bootstrap/postgres";
import type { WagerOutcome } from "../../src/financial/application/financial-engine";
import { OpenWallet } from "../../src/financial/application/open-wallet";
import { InfrastructureUnavailable } from "../../src/financial/application/operation-recovery";
import { amount, newClient } from "./fixtures";
import { deadline } from "./messaging/support";
import { inspectWallet } from "./val001-oracle";

const observer = newClient();
type Persistence = Awaited<ReturnType<typeof createPostgresPersistence>>;
let db: Persistence;

beforeAll(async () => {
  await observer.connect();
  db = await createPostgresPersistence();
});
afterAll(async () => {
  try { await db?.close(); } finally { await observer.end(); }
});

const money = (amount: string) => ({ amount, currency: "BRL" });
const bet = (walletId: string, playerId: string, id: string, value: string) => ({
  walletId, playerId, providerId: "val001-financial", externalTransactionId: id, idempotencyKey: id,
  kind: "BET", roundId: "r", gameId: "g", money: money(value),
});
const open = (playerId: string, balance = "100.00") =>
  new OpenWallet(db.unitOfWork).execute({ playerId, initialBalance: amount(balance) });

function accepted(result: WagerOutcome) {
  if (result.outcome !== "accepted") throw new Error("Expected accepted wagering identity");
  return result;
}

type Command = ReturnType<typeof bet>;
async function settle(result: PromiseSettledResult<WagerOutcome>, actor: Persistence, input: Command) {
  if (result.status === "fulfilled") return accepted(result.value);
  if (!(result.reason instanceof InfrastructureUnavailable)) throw result.reason;
  console.log("VAL-001 observing transient outcome by original wagering identity");
  return accepted(await actor.financialEngine.execute(input, undefined, AbortSignal.timeout(10_000)));
}

async function lockWaits(fragment: string, count: number, blockerPid: number) {
  const end = performance.now() + 1800;
  do {
    const { rows } = await observer.query<{ pid: number; blockers: number[] }>(`
      SELECT pid, pg_blocking_pids(pid) AS blockers FROM pg_stat_activity
      WHERE usename=current_user AND wait_event_type='Lock' AND lower(query) LIKE $1
    `, [fragment]);
    if (rows.length >= count && rows.some(row => row.blockers.includes(blockerPid))) {
      console.log("VAL-001 observed lock waits", blockerPid, rows.map(row => row.pid));
      return;
    }
    await Bun.sleep(10);
  } while (performance.now() < end);
  throw new Error("Expected PostgreSQL lock wait before releasing the barrier");
}

const opening = { kind: "OPENING", direction: "CREDIT", amount: 10000n, version: 1n };
const debit = (amount: bigint) => ({ kind: "BET", direction: "DEBIT", amount, version: 2n });

test("VAL-001 C1 observes competing reservations for 50 identical BET deliveries after positive OPENING", async () => {
  const player = "val001-fifty";
  const wallet = await open(player);
  const input = bet(wallet.id, player, "val001-fifty-bet", "25.00");
  const reached = Promise.withResolvers<number>();
  const release = Promise.withResolvers<void>();
  const winner = await createPostgresPersistence(undefined, async (verb, finish, pid) => {
    if (verb === "COMMIT") {
      reached.resolve(pid);
      await deadline(release.promise, 4500, "VAL-001 writer commit barrier");
    }
    await finish();
  });
  const deliveries: Promise<WagerOutcome>[] = [];
  try {
    const follower = await createPostgresPersistence();
    try {
      const first = winner.financialEngine.execute(input);
      deliveries.push(first);
      void first.catch(reached.reject);
      const pid = await deadline(reached.promise, 4500, "VAL-001 first writer");
      const actors = Array.from({ length: 49 }, (_, index) => index % 2 === 0 ? db : follower);
      for (const actor of actors) {
        const delivery = actor.financialEngine.execute(input);
        deliveries.push(delivery);
        void delivery.catch(() => {});
      }
      await lockWaits('%insert into "jungle"."wager_transactions"%', 2, pid);
      expect(await inspectWallet(observer, wallet.id)).toMatchObject({ stored: 10000n, version: 1n, effects: [opening] });
      release.resolve();
      const [initial, ...duplicates] = await Promise.allSettled(deliveries);
      const original = await settle(initial, winner, input);
      expect(original).toMatchObject({ idempotentReplay: false, snapshot: { status: "PROCESSED", balance: money("75.00") } });
      const results = await Promise.all(duplicates.map((result, index) => settle(result, actors[index], input)));
      expect(results).toHaveLength(49);
      for (const result of results) expect(result).toEqual({ ...original, idempotentReplay: true });
      expect(await inspectWallet(observer, wallet.id)).toEqual({
        stored: 7500n, calculated: 7500n, consistent: true, version: 2n, transactions: 2, effects: [opening, debit(2500n)],
      });
    } finally {
      release.resolve();
      await Promise.allSettled(deliveries);
      await follower.close();
    }
  } finally { await winner.close(); }
}, 30_000);

test("VAL-001 C2–C3 serialize two 80.00 BETs and let an independent wallet commit before release", async () => {
  const player = "val001-competing";
  const wallet = await open(player);
  const independent = await open("val001-independent");
  const pair = ["a", "b"].map(id => bet(wallet.id, player, "val001-80-" + id, "80.00"));
  const blocker = newClient();
  await blocker.connect();
  const deliveries: Promise<WagerOutcome>[] = [];
  try {
    await blocker.query("BEGIN");
    const { rows: [{ pid }] } = await blocker.query<{ pid: number }>("SELECT pg_backend_pid() AS pid");
    await blocker.query("SELECT id FROM jungle.wallets WHERE id=$1 FOR NO KEY UPDATE", [wallet.id]);
    for (const input of pair) {
      const delivery = db.financialEngine.execute(input);
      deliveries.push(delivery);
      void delivery.catch(() => {});
    }
    await lockWaits("%for no key update%", 2, pid);
    const other = bet(independent.id, independent.playerId, "val001-other-bet", "25.00");
    expect(accepted(await db.financialEngine.execute(other, undefined, AbortSignal.timeout(1500))).snapshot)
      .toMatchObject({ status: "PROCESSED", balance: money("75.00") });
    expect(await inspectWallet(observer, independent.id)).toMatchObject({
      consistent: true, stored: 7500n, version: 2n, transactions: 2, effects: [opening, debit(2500n)],
    });
    expect(await inspectWallet(observer, wallet.id)).toMatchObject({ stored: 10000n, version: 1n, effects: [opening] });
    await blocker.query("COMMIT");
    const original = await Promise.all((await Promise.allSettled(deliveries)).map((result, index) => settle(result, db, pair[index])));
    expect(original.map(result => result.snapshot.status).sort()).toEqual(["PROCESSED", "REJECTED"]);
    expect(original.find(result => result.snapshot.status === "REJECTED")?.snapshot)
      .toMatchObject({ failureCode: "INSUFFICIENT_FUNDS", balance: money("20.00") });
    expect(original.find(result => result.snapshot.status === "PROCESSED")?.snapshot.balance).toEqual(money("20.00"));
    const durable = await inspectWallet(observer, wallet.id);
    expect(durable).toEqual({
      stored: 2000n, calculated: 2000n, consistent: true, version: 2n, transactions: 3, effects: [opening, debit(8000n)],
    });
    for (const [index, input] of pair.entries()) {
      expect(await db.financialEngine.execute(input)).toEqual({ ...original[index], idempotentReplay: true });
    }
    expect(await inspectWallet(observer, wallet.id)).toEqual(durable);
  } finally {
    try { await blocker.query("ROLLBACK"); } finally {
      await Promise.allSettled(deliveries);
      await blocker.end();
    }
  }
}, 30_000);

test("VAL-001 independent SQL reports an intentional wide-integer mismatch without repair", async () => {
  const wallet = await open("val001-divergent", "90071992547409.93");
  await observer.query("UPDATE jungle.wallets SET balance_minor=balance_minor+1 WHERE id=$1", [wallet.id]);
  const mismatch = await inspectWallet(observer, wallet.id);
  expect(mismatch).toMatchObject({ consistent: false, stored: 9007199254740994n, calculated: 9007199254740993n, version: 1n });
  expect(await inspectWallet(observer, wallet.id)).toEqual(mismatch);
});
