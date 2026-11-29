import type { LedgerCursor } from "../../application/persistence";
import { parseJsonObject } from "../../../shared/infrastructure/wire/strict-json";
import { HttpInputError } from "./request";

function isPositiveSafeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

export function encodeCursor(cursor: LedgerCursor, limit: number): string {
  return Buffer.from(JSON.stringify({
    cursorVersion: 1, highWaterVersion: cursor.highWater, lastVersion: cursor.lastVersion,
    limit, walletId: cursor.walletId,
  })).toString("base64url");
}

export function ledgerOptions(walletId: string, query: Map<string, string>) {
  const rawLimit = query.get("limit");
  let limit: number | undefined;
  if (rawLimit !== undefined) {
    limit = Number(rawLimit);
    if (!rawLimit || /[^0-9]/.test(rawLimit) || limit < 1 || limit > 100) throw new HttpInputError();
  }
  const encoded = query.get("cursor");
  if (encoded === undefined) return { limit: limit ?? 50 };
  const invalid = new HttpInputError("INVALID_CURSOR");
  if (!encoded || encoded.length > 2048 || /[^A-Za-z0-9_-]/.test(encoded)) throw invalid;

  let fields: Record<string, unknown>;
  try {
    fields = parseJsonObject(Buffer.from(encoded, "base64url"));
  } catch {
    throw invalid;
  }
  const { cursorVersion, highWaterVersion, lastVersion, limit: cursorLimit } = fields;
  if (cursorVersion !== 1 || fields.walletId !== walletId ||
      !isPositiveSafeInteger(highWaterVersion) || !isPositiveSafeInteger(lastVersion) || lastVersion > highWaterVersion ||
      !isPositiveSafeInteger(cursorLimit) || cursorLimit > 100 || (limit !== undefined && limit !== cursorLimit)) {
    throw invalid;
  }
  const cursor = { walletId, highWater: highWaterVersion, lastVersion };
  if (encodeCursor(cursor, cursorLimit) !== encoded) throw invalid;
  return { cursor, limit: cursorLimit };
}
