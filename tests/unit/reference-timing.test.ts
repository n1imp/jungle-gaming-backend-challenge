import { expect, test } from "bun:test";
import { referenceDelayMs, referenceDueAt } from "../../src/messaging/application/reference-timing";

test("M7 backoff uses inclusive integer jitter and caps exact bigint attempts at 60 seconds", () => {
  const attempts = [0n, 1n, 2n, 3n, 4n, 5n, 6n, 7n, 9223372036854775807n];
  expect(attempts.map(attempt => referenceDelayMs(attempt, () => 0))).toEqual(
    [2000, 2000, 3000, 5000, 9000, 17000, 33000, 60000, 60000],
  );
  expect(attempts.map(attempt => referenceDelayMs(attempt, () => 0.9999))).toEqual(
    [2000, 2000, 4000, 8000, 16000, 32000, 60000, 60000, 60000],
  );
});

test("only a pre-deadline recheck clamps due time to the immutable expiry", () => {
  expect(referenceDueAt(1_000, 4_000, 2_000)).toBe(3_000);
  expect(referenceDueAt(2_001, 4_000, 2_000)).toBe(4_000);
  expect(referenceDueAt(4_000, 4_000, 2_000)).toBe(6_000);
  expect(referenceDueAt(4_001, 4_000, 2_000)).toBe(6_001);
});
