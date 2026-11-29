import { IntegrityRepresentationError, InvalidLedgerCursor, type FinancialReads, type LedgerCursor } from "../../application/persistence";
import { formatMinorUnits, MoneyError } from "../../domain/money";
import { isWalletVersion } from "../../domain/wallet";
import type { PostgresDatabase } from "../../../shared/infrastructure/persistence/postgres-database";
import { integerFromDatabase, safeCounter } from "../../../shared/infrastructure/persistence/postgres-values";
import { externalWagers } from "./financial-repositories";
import { ledgerFromRecord, type LedgerRecord } from "./ledger-record";
import { walletFromRecord, type WalletRecord } from "./wallet-record";
import { wagerFromRecord, type WagerRecord } from "./wager-record";

function represent<T>(project: () => T): T {
  try {
    return project();
  } catch (cause) {
    if (cause instanceof RangeError || cause instanceof MoneyError) {
      throw new IntegrityRepresentationError("Invalid persisted financial representation", { cause });
    }
    throw cause;
  }
}

function wideAmount(value: bigint): string {
  const amount = formatMinorUnits(value);
  if (!/^-?(?:0|[1-9][0-9]{0,33})\.[0-9]{2}$/.test(amount)) {
    throw new RangeError("Reconciliation amount exceeds the wire range");
  }
  return amount;
}

export function financialReads(database: PostgresDatabase): FinancialReads {
  return {
    getWallet: (id) => database.transaction("snapshot", async (_, sql) => {
      const row = await sql<WalletRecord>("jungle.wallets").where({ id }).first();
      return row && represent(() => walletFromRecord(row).toSnapshot());
    }),
    getWager: (id) => database.transaction("snapshot", async (_, sql) => {
      const row = await sql<WagerRecord>("jungle.wager_transactions").where({ id }).first();
      if (!row) return undefined;
      const wager = represent(() => wagerFromRecord(row));
      if (row.origin !== "INTERNAL_OPENING") return wager;
      const entry = await sql<LedgerRecord>("jungle.wallet_ledger_entries").where({ transaction_id: id }).first();
      if (!entry) throw new IntegrityRepresentationError("Missing opening ledger entry");
      return Object.freeze({ ...wager, openingBalance: represent(() => ledgerFromRecord(entry).toSnapshot().balanceAfter) });
    }),
    getProviderWager: (provider, externalId) => database.transaction("snapshot", async (_, sql) => {
      const row = await externalWagers(sql, provider).andWhere({ external_transaction_id: externalId }).first();
      return row && represent(() => wagerFromRecord(row));
    }),
    async listLedger(walletId, limit = 50, cursor) {
      if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw new RangeError("Invalid ledger page limit");
      if (cursor !== undefined && (!cursor || cursor.walletId !== walletId || !isWalletVersion(cursor.highWater) ||
          !isWalletVersion(cursor.lastVersion) || cursor.lastVersion > cursor.highWater)) {
        throw new InvalidLedgerCursor("Invalid ledger cursor");
      }
      return database.transaction("snapshot", async (_, sql) => {
        const wallet = await sql<WalletRecord>("jungle.wallets").select("version").where({ id: walletId }).first();
        if (!wallet) return undefined;
        const currentVersion = represent(() => safeCounter(wallet.version, 1));
        const highWater = cursor?.highWater ?? currentVersion;
        if (highWater > currentVersion) throw new InvalidLedgerCursor("Invalid ledger high-water");
        const pageQuery = sql<LedgerRecord>("jungle.wallet_ledger_entries").where({ wallet_id: walletId })
          .andWhere("wallet_version", "<=", highWater).orderBy("wallet_version", "desc").limit(limit + 1);
        if (cursor) pageQuery.andWhere("wallet_version", "<", cursor.lastVersion);
        const rows = await pageQuery;
        const entries = represent(() => rows.slice(0, limit).map((row) => ledgerFromRecord(row).toSnapshot()));
        const nextCursor: LedgerCursor | null = rows.length > limit
          ? Object.freeze({ walletId, highWater, lastVersion: entries[entries.length - 1].walletVersion })
          : null;
        return Object.freeze({ highWater, entries: Object.freeze(entries), nextCursor });
      });
    },
    reconcile: (walletId) => database.transaction("snapshot", async (_, sql) => {
      const row = await sql<WalletRecord>("jungle.wallets").where({ id: walletId }).first();
      if (!row) return undefined;
      const wallet = represent(() => walletFromRecord(row));
      const { rows: [aggregate] } = await sql.raw<{
        rows: { calculated_minor: string; checked_entries: string }[];
      }>(`
        SELECT COALESCE(SUM(CASE direction WHEN 'CREDIT' THEN amount_minor ELSE -amount_minor END), 0) AS calculated_minor,
          COUNT(*) AS checked_entries
        FROM jungle.wallet_ledger_entries WHERE wallet_id = ? AND currency = ?
      `, [walletId, wallet.currency]);
      return represent(() => {
        const calculated = integerFromDatabase(aggregate.calculated_minor);
        const difference = integerFromDatabase(row.balance_minor) - calculated;
        return Object.freeze({
          walletId, storedBalance: wallet.balance.toJSON(),
          calculatedBalance: Object.freeze({ amount: wideAmount(calculated), currency: wallet.currency }),
          difference: Object.freeze({ amount: wideAmount(difference), currency: wallet.currency }),
          consistent: difference === 0n, checkedEntries: safeCounter(aggregate.checked_entries),
        });
      });
    }),
  };
}
