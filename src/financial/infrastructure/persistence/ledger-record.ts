import { WalletLedgerEntry } from "../../domain/wallet-ledger-entry";
import type { LedgerDirection } from "../../domain/wallet";
import { instantFromDatabase, instantToDatabase, safeCounter } from "../../../shared/infrastructure/persistence/postgres-values";
import { fromMinor, toMinor } from "./money-mapper";

export interface LedgerRecord {
  id: string;
  wallet_id: string;
  transaction_id: string;
  currency: string;
  direction: LedgerDirection;
  amount_minor: string;
  balance_before_minor: string;
  balance_after_minor: string;
  wallet_version: string;
  created_at: Date | string;
}

export function ledgerToRecord(entry: WalletLedgerEntry): LedgerRecord {
  return {
    id: entry.id, wallet_id: entry.walletId, transaction_id: entry.transactionId, currency: entry.amount.currency,
    direction: entry.direction, amount_minor: toMinor(entry.amount), balance_before_minor: toMinor(entry.balanceBefore),
    balance_after_minor: toMinor(entry.balanceAfter), wallet_version: String(entry.walletVersion),
    created_at: instantToDatabase(entry.occurredAt),
  };
}

export function ledgerFromRecord(row: LedgerRecord): WalletLedgerEntry {
  return WalletLedgerEntry.rehydrate({
    id: row.id, transactionId: row.transaction_id, walletId: row.wallet_id, direction: row.direction,
    amount: fromMinor(row.amount_minor, row.currency).toJSON(),
    balanceBefore: fromMinor(row.balance_before_minor, row.currency).toJSON(),
    balanceAfter: fromMinor(row.balance_after_minor, row.currency).toJSON(),
    walletVersion: safeCounter(row.wallet_version, 1), occurredAt: instantFromDatabase(row.created_at),
  });
}
