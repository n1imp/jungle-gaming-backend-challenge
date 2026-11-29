import { expect, test } from "bun:test";
import { IntegrityRepresentationError } from "../../src/financial/application/persistence";
import { encodeCursor, ledgerOptions } from "../../src/financial/infrastructure/http/ledger-cursor";
import { financialReads } from "../../src/financial/infrastructure/persistence/financial-reads";
import type { PostgresDatabase } from "../../src/shared/infrastructure/persistence/postgres-database";

const expected = [
  [7, "eyJjdXJzb3JWZXJzaW9uIjoxLCJoaWdoV2F0ZXJWZXJzaW9uIjo4LCJsYXN0VmVyc2lvbiI6NywibGltaXQiOjIsIndhbGxldElkIjoid2FsbGV0LTEifQ"],
  [5, "eyJjdXJzb3JWZXJzaW9uIjoxLCJoaWdoV2F0ZXJWZXJzaW9uIjo4LCJsYXN0VmVyc2lvbiI6NSwibGltaXQiOjIsIndhbGxldElkIjoid2FsbGV0LTEifQ"],
  [3, "eyJjdXJzb3JWZXJzaW9uIjoxLCJoaWdoV2F0ZXJWZXJzaW9uIjo4LCJsYXN0VmVyc2lvbiI6MywibGltaXQiOjIsIndhbGxldElkIjoid2FsbGV0LTEifQ"],
] as const;

test.each(expected)("IMP5-A03 exact documented v1 cursor with lastVersion %i", (lastVersion, encoded) => {
  const cursor = { walletId: "wallet-1", highWater: 8, lastVersion };
  expect(encodeCursor(cursor, 2)).toBe(encoded);
  expect(ledgerOptions("wallet-1", new Map([["cursor", encoded]]))).toEqual({ cursor, limit: 2 });
});

test.each([
  '{"cursorVersion":2,"highWaterVersion":8,"lastVersion":7,"limit":2,"walletId":"wallet-1"}',
  '{"cursorVersion":1,"highWaterVersion":8.0,"lastVersion":7,"limit":2,"walletId":"wallet-1"}',
  '{"cursorVersion":1,"highWaterVersion":9007199254740992,"lastVersion":7,"limit":2,"walletId":"wallet-1"}',
  '{"cursorVersion":1,"highWaterVersion":8,"lastVersion":9,"limit":2,"walletId":"wallet-1"}',
  '{"cursorVersion":1,"highWaterVersion":8,"lastVersion":7,"limit":0,"walletId":"wallet-1"}',
  '{"cursorVersion":1,"highWaterVersion":8,"lastVersion":7,"limit":2,"walletId":"wallet-1","extra":true}',
  '{"cursorVersion":1,"highWaterVersion":8,"lastVersion":7,"limit":2,"walletId":"wallet-\\u0031"}',
  '{"cursorVersion":1,"highWaterVersion":8,"lastVersion":7,"limit":2,"limit":2,"walletId":"wallet-1"}',
])("IMP5-A03 rejects alternate cursor representation %s", json => {
  const encoded = Buffer.from(json).toString("base64url");
  expect(() => ledgerOptions("wallet-1", new Map([["cursor", encoded]]))).toThrow("INVALID_CURSOR");
});

test("IMP5-A06 rejects an unrepresentable database COUNT as a typed projection error", async () => {
  const timestamp = new Date(1700000000000);
  const row = {
    id: "wallet-1", player_id: "player-1", currency: "BRL", balance_minor: "0", version: "1",
    created_at: timestamp, updated_at: timestamp,
  };
  const sql = Object.assign(() => ({ where: () => ({ first: async () => row }) }), {
    raw: async () => ({ rows: [{ calculated_minor: "0", checked_entries: "9007199254740992" }] }),
  });
  const database = {
    transaction: async (_mode: string, work: (em: unknown, query: typeof sql) => Promise<unknown>) => work(undefined, sql),
  } as unknown as PostgresDatabase;
  await expect(financialReads(database).reconcile("wallet-1")).rejects.toBeInstanceOf(IntegrityRepresentationError);
});
