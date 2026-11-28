import { EntitySchema, Type } from "@mikro-orm/core";
import { Wallet } from "../../domain/wallet";
import { instantFromDatabase, instantToDatabase, safeCounter } from "../../../shared/infrastructure/persistence/postgres-values";
import { fromMinor, toMinor } from "./money-mapper";

export interface WalletRecord {
  id: string;
  player_id: string;
  currency: string;
  balance_minor: string;
  version: string;
  created_at: Date | string;
  updated_at: Date | string;
}

class ExactNumericText extends Type<string, string> {
  override convertToJSValue(value: string): string {
    if (typeof value !== "string") throw new RangeError("Expected PostgreSQL numeric text");
    return value;
  }

  override compareAsType() {
    return "string" as const;
  }
}

// Schema metadata for reads only. DDL lives in the versioned SQL migrations.
export const walletEntity = new EntitySchema<WalletRecord>({
  name: "WalletRecord",
  tableName: "wallets",
  schema: "jungle",
  properties: {
    id: { type: "string", primary: true },
    player_id: { type: "string" },
    currency: { type: "string" },
    balance_minor: { type: new ExactNumericText(), columnType: "numeric" },
    version: { type: new ExactNumericText(), columnType: "bigint" },
    created_at: { type: "Date", columnType: "timestamptz" },
    updated_at: { type: "Date", columnType: "timestamptz" },
  },
});

export function walletToRecord(wallet: Wallet): WalletRecord {
  return {
    id: wallet.id, player_id: wallet.playerId, currency: wallet.currency, balance_minor: toMinor(wallet.balance),
    version: String(wallet.version), created_at: instantToDatabase(wallet.createdAt), updated_at: instantToDatabase(wallet.updatedAt),
  };
}

export function walletFromRecord(row: WalletRecord): Wallet {
  return Wallet.rehydrate({
    id: row.id, playerId: row.player_id, currency: row.currency,
    balance: fromMinor(row.balance_minor, row.currency).toJSON(),
    version: safeCounter(row.version, 1), createdAt: instantFromDatabase(row.created_at),
    updatedAt: instantFromDatabase(row.updated_at),
  });
}
