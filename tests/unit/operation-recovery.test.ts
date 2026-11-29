import { expect, test } from "bun:test";
import { FinancialTransactionError, runFinancialOperation } from "../../src/financial/application/operation-recovery";

function clock() {
  let time = 0;
  const sleeps: number[] = [];
  return {
    sleeps, advance: (ms: number) => { time += ms; },
    runtime: { now: () => time, random: () => 0.75, sleep: async (ms: number) => { sleeps.push(ms); time += ms; } },
  };
}
const rolledBack = (code: string) => new FinancialTransactionError("rolled-back", { code });

test("exhausts only three whole attempts with bounded full jitter", async () => {
  const { runtime, sleeps } = clock();
  let attempts = 0;
  await expect(runFinancialOperation({
    attempt: async () => { attempts++; throw rolledBack(["40P01", "40001", "55P03"][attempts - 1]); },
  }, undefined, runtime)).rejects.toMatchObject({ code: "INFRASTRUCTURE_UNAVAILABLE", retryable: true });
  expect(attempts).toBe(3);
  expect(sleeps).toEqual([37.5, 75]);
});

test("won't sleep or start another transaction once jitter would consume the remaining budget", async () => {
  const { runtime, sleeps, advance } = clock();
  let attempts = 0;
  await expect(runFinancialOperation({
    attempt: async budget => {
      attempts++;
      expect(budget.remaining()).toBe(10000);
      advance(9970);
      throw rolledBack("55P03");
    },
  }, undefined, runtime)).rejects.toMatchObject({ code: "INFRASTRUCTURE_UNAVAILABLE" });
  expect(attempts).toBe(1);
  expect(sleeps).toEqual([]);
});

test("probes unknown commit from the same budget and only retries under protection when the probe is absent", async () => {
  const { runtime, advance } = clock();
  const steps: string[] = [];
  const result = await runFinancialOperation({
    attempt: async budget => {
      steps.push("reserve " + budget.remaining());
      if (steps.length === 1) {
        advance(6000);
        throw new FinancialTransactionError("commit-unknown", new Error("test lost response"));
      }
      return "protected reservation";
    },
    recover: async budget => {
      steps.push("read " + budget.remaining());
      advance(500);
      return undefined;
    },
  }, undefined, runtime);
  expect(result).toBe("protected reservation");
  expect(steps).toEqual(["reserve 10000", "read 4000", "reserve 3500"]);
});

test("does not retry CHECK, unconfirmed rollback, or unattributed SQL query cancellation", async () => {
  const { runtime, sleeps } = clock();
  for (const [kind, code] of [["rolled-back", "23514"], ["rollback-unknown", "55P03"], ["rolled-back", "57014"]] as const) {
    let attempts = 0;
    const cause = { code };
    const failure = new FinancialTransactionError(kind, cause);
    await expect(runFinancialOperation({
      attempt: async () => { attempts++; throw failure; },
    }, undefined, runtime)).rejects.toBe(kind === "rollback-unknown" ? failure : cause);
    expect(attempts).toBe(1);
  }
  expect(sleeps).toHaveLength(0);
});

test("uses the caller abort reason before any attempt", async () => {
  const { runtime } = clock();
  const reason = new Error("caller cancelled");
  await expect(runFinancialOperation({
    attempt: async () => { throw new Error("attempt should not start"); },
  }, AbortSignal.abort(reason), runtime)).rejects.toBe(reason);
});

test("three uncertain writes with absent primary reads return retryable unavailability", async () => {
  const { runtime, sleeps } = clock();
  let writes = 0;
  let reads = 0;
  await expect(runFinancialOperation({
    attempt: async () => {
      writes++;
      throw new FinancialTransactionError("commit-unknown", new Error("controlled acknowledgment loss"));
    },
    recover: async () => { reads++; return undefined; },
  }, undefined, runtime)).rejects.toMatchObject({ code: "INFRASTRUCTURE_UNAVAILABLE", retryable: true });
  expect({ writes, reads, sleeps }).toEqual({ writes: 3, reads: 3, sleeps: [] });
});

test("an uncertain commit with an unusable primary read returns unavailability and retains the cause", async () => {
  const { runtime } = clock();
  const readError = new Error("primary unreachable");
  const writeError = new FinancialTransactionError("commit-unknown", new Error("controlled acknowledgment loss"));
  let writes = 0;
  await expect(runFinancialOperation({
    attempt: async () => { writes++; throw writeError; },
    recover: async () => { throw readError; },
  }, undefined, runtime)).rejects.toMatchObject({
    code: "INFRASTRUCTURE_UNAVAILABLE", retryable: true, cause: { errors: [writeError, readError] },
  });
  expect(writes).toBe(1);
});
