import type { Knex } from "knex";
import { types } from "pg";

export function integerFromDatabase(value: unknown): bigint {
  if (typeof value !== "string" || !/^-?[0-9]+(?:\.0+)?(?![\s\S])/.test(value)) {
    throw new RangeError("Expected exact integral PostgreSQL text");
  }
  return BigInt(value.split(".", 1)[0]);
}

export function safeCounter(value: unknown, minimum = 0): number {
  const count = integerFromDatabase(value);
  if (count < BigInt(minimum) || count > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new RangeError("PostgreSQL counter exceeds safe integer range");
  }
  return Number(count);
}

export function operationalCounter(value: unknown): bigint {
  const count = integerFromDatabase(value);
  if (count < 0n || count > 9223372036854775807n) {
    throw new RangeError("PostgreSQL operational counter out of range");
  }
  return count;
}

export function instantToDatabase(value: number): Date {
  const date = new Date(value);
  if (!Number.isSafeInteger(value) || !Number.isFinite(date.getTime())) {
    throw new RangeError("Expected an integer instant in milliseconds");
  }
  return date;
}

// MikroORM exposes raw TIMESTAMPTZ as PostgreSQL text, while hydrated entity dates use Date.
const timestampText = /^[0-9]{4,6}-[0-9]{2}-[0-9]{2} [0-9]{2}:[0-9]{2}:[0-9]{2}(?:\.[0-9]{1,3})?[+-][0-9]{2}(?::[0-9]{2}(?::[0-9]{2})?)?(?: BC)?(?![\s\S])/;
const parseTimestamptz = types.getTypeParser(types.builtins.TIMESTAMPTZ);

export function instantFromDatabase(value: unknown): number {
  const date: unknown = typeof value === "string" && timestampText.test(value) ? parseTimestamptz(value) : value;
  if (!(date instanceof Date) || !Number.isSafeInteger(date.getTime())) {
    throw new RangeError("Expected a finite PostgreSQL timestamp");
  }
  return date.getTime();
}

export const databaseClock = "date_trunc('milliseconds', clock_timestamp())";

export async function databaseNow(sql: Knex.Transaction): Promise<number> {
  const { rows: [row] } = await sql.raw<{ rows: { now: unknown }[] }>(`SELECT ${databaseClock} AS now`);
  return instantFromDatabase(row.now);
}
