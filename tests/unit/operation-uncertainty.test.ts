import { expect, test } from "bun:test";
import { DiagnosedPermanentFailure, FinancialTransactionError, runFinancialOperation } from "../../src/financial/application/operation-recovery";

const connectionFailure = new Error("controlled connection acquisition failure");
const integrityFailure = new FinancialTransactionError("rolled-back", { code: "23514" });
const rollbackFailure = new FinancialTransactionError("rollback-unknown", new Error("controlled missing ROLLBACK acknowledgment"));
const diagnosedFailure = new FinancialTransactionError("rolled-back", new DiagnosedPermanentFailure("controlled diagnosis"));

test.each([
  ["connection acquisition failure", connectionFailure],
  ["nontransient failure with confirmed rollback", integrityFailure],
  ["unconfirmed rollback", rollbackFailure],
  ["later permanent diagnosis", diagnosedFailure],
] as const)("preserves prior COMMIT uncertainty after an absent read and %s", async (_, laterError) => {
  const uncertainty = new FinancialTransactionError("commit-unknown", new Error("controlled missing COMMIT acknowledgment"));
  const calls: string[] = [];
  await expect(runFinancialOperation({
    attempt: async () => {
      calls.push("attempt");
      throw calls.length === 1 ? uncertainty : laterError;
    },
    recover: async () => { calls.push("read"); return undefined; },
    recordFailure: async () => { calls.push("record failure"); return "FAILED"; },
  })).rejects.toMatchObject({
    code: "INFRASTRUCTURE_UNAVAILABLE", retryable: true, cause: { errors: [uncertainty, laterError] },
  });
  expect(calls).toEqual(["attempt", "read", "attempt"]);
});

test("propagates an initial nontransient error with no subsequent attempt or recovery read", async () => {
  const calls: string[] = [];
  await expect(runFinancialOperation({
    attempt: async () => { calls.push("attempt"); throw integrityFailure; },
    recover: async () => { calls.push("read"); return undefined; },
  })).rejects.toBe(integrityFailure.cause);
  expect(calls).toEqual(["attempt"]);
});

test("preserves abort reason after an inconclusive recovery read", async () => {
  const controller = new AbortController();
  const reason = new Error("caller cancelled during recovery");
  let attempts = 0;
  await expect(runFinancialOperation({
    attempt: async () => { attempts++; throw new FinancialTransactionError("commit-unknown", new Error()); },
    recover: async () => { controller.abort(reason); return undefined; },
  }, controller.signal)).rejects.toBe(reason);
  expect(attempts).toBe(1);
});

test("keeps the uncertain COMMIT cause when the deadline expires during recovery", async () => {
  let time = 0;
  let attempts = 0;
  const uncertainty = new FinancialTransactionError("commit-unknown", new Error("controlled missing COMMIT acknowledgment"));
  await expect(runFinancialOperation({
    attempt: async () => { attempts++; throw uncertainty; },
    recover: async () => { time = 10_000; return undefined; },
  }, undefined, { now: () => time, random: () => 0, sleep: async () => {} })).rejects.toMatchObject({
    code: "INFRASTRUCTURE_UNAVAILABLE", retryable: true, cause: uncertainty,
  });
  expect(attempts).toBe(1);
});
