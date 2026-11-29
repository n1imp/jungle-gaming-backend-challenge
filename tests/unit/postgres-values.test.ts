import { expect, test } from "bun:test";
import {
  instantFromDatabase, integerFromDatabase, operationalCounter, safeCounter,
} from "../../src/shared/infrastructure/persistence/postgres-values";

import { fromMinor, toMinor } from "../../src/financial/infrastructure/persistence/money-mapper";

test("maps exact cents and normalizes integral numeric scale without coercion", () => {
  for (const [database, amount] of [
    ["0.000", "0.00"], ["1", "0.01"], ["9007199254740993", "90071992547409.93"],
    ["99999999999999999999.0", "999999999999999999.99"],
  ]) {
    const money = fromMinor(database, "USD");
    expect(money.toJSON()).toEqual({ amount, currency: "USD" });
    expect(toMinor(money)).toBe(database.split(".")[0]);
  }
  for (const value of [1, 0.1, null, 1n, "1.01", "-1", "100000000000000000000", "NaN", "Infinity", "-Infinity", "1e3", "1\n"]) {
    expect(() => fromMinor(value, "BRL")).toThrow();
  }
});

test("maps wide sums, integer counters and explicit millisecond timestamps", () => {
  expect(integerFromDatabase("-100000000000000000000.00")).toBe(-100000000000000000000n);
  expect(safeCounter("9007199254740991")).toBe(Number.MAX_SAFE_INTEGER);
  expect(() => safeCounter("9007199254740992")).toThrow();
  expect(() => safeCounter("0", 1)).toThrow();
  expect(operationalCounter("9223372036854775807")).toBe(9223372036854775807n);
  for (const invalid of [-1, "-1", "9223372036854775808", "1.1"]) {
    expect(() => operationalCounter(invalid)).toThrow();
  }
  expect(instantFromDatabase(new Date(1700000000001))).toBe(1700000000001);
  expect(instantFromDatabase("2023-11-14 22:13:20.001+00")).toBe(1700000000001);
  expect(instantFromDatabase("2023-11-14 19:13:20.001-03")).toBe(1700000000001);
  for (const invalid of [new Date(NaN), "infinity", "2023-11-14 22:13:20.001001+00", 1700000000001]) {
    expect(() => instantFromDatabase(invalid)).toThrow();
  }
});
