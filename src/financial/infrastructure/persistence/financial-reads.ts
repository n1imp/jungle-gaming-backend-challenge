import type { FinancialReads, LedgerCursor } from "../../application/persistence";
import { formatMinorUnits } from "../../domain/money";
import { isWalletVersion } from "../../domain/wallet";
import type { PostgresDatabase } from "../../../shared/infrastructure/persistence/postgres-database";
import { integerFromDatabase, safeCounter } from "../../../shared/infrastructure/persistence/postgres-values";
import { externalWagers } from "./financial-repositories";
import { ledgerFromRecord, type LedgerRecord } from "./ledger-record";
import { walletFromRecord, type WalletRecord } from "./wallet-record";
import { wagerFromRecord, type WagerRecord } from "./wager-record";

export function financialReads(database: PostgresDatabase): FinancialReads {
  return {
    getWallet: (id) => database.transaction("snapshot", async (_, sql) => {
      const row = await sql<WalletRecord>("jungle.wallets").where({ id }).first();
      return row && walletFromRecord(row).toSnapshot();
    }),
    getWager: (id) => database.transaction("snapshot", async (_, sql) => {
      const row = await sql<WagerRecord>("jungle.wager_transactions").where({ id }).first();
      return row && wagerFromRecord(row);
    }),
    getProviderWager: (provider, externalId) => database.transaction("snapshot", async (_, sql) => {
      const row = await externalWagers(sql, provider).andWhere({ external_transaction_id: externalId }).first();
      return row && wagerFromRecord(row);
    }),
    async listLedger(walletId, limit = 50, cursor) {
      if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw new RangeError("Invalid ledger page limit");
      if (cursor !== undefined && (!cursor || cursor.walletId !== walletId || !isWalletVersion(cursor.highWater) ||
          !isWalletVersion(cursor.lastVersion) || cursor.lastVersion > cursor.highWater)) {
        throw new RangeError("Invalid ledger cursor");
      }
      return database.transaction("snapshot", async (_, sql) => {
        const wallet = await sql<WalletRecord>("jungle.wallets").select("version").where({ id: walletId }).first();
        if (!wallet) return undefined;
        const currentVersion = safeCounter(wallet.version, 1);
        const highWater = cursor?.highWater ?? currentVersion;
        if (highWater > currentVersion) throw new RangeError("Invalid ledger high-water");
        const pageQuery = sql<LedgerRecord>("jungle.wallet_ledger_entries").where({ wallet_id: walletId })
          .andWhere("wallet_version", "<=", highWater).orderBy("wallet_version", "desc").limit(limit + 1);
        if (cursor) pageQuery.andWhere("wallet_version", "<", cursor.lastVersion);
        const rows = await pageQuery;
        const entries = rows.slice(0, limit).map((row) => ledgerFromRecord(row).toSnapshot());
        const nextCursor: LedgerCursor | null = rows.length > limit
          ? Object.freeze({ walletId, highWater, lastVersion: entries[entries.length - 1].walletVersion })
          : null;
        return Object.freeze({ entries: Object.freeze(entries), nextCursor });
      });
    },
    reconcile: (walletId) => database.transaction("snapshot", async (_, sql) => {
      const row = await sql<WalletRecord>("jungle.wallets").where({ id: walletId }).first();
      if (!row) return undefined;
      const wallet = walletFromRecord(row);
      const { rows: [aggregate] } = await sql.raw<{
        rows: { calculated_minor: string; checked_entries: string }[];
      }>(`
        SELECT COALESCE(SUM(CASE direction WHEN 'CREDIT' THEN amount_minor ELSE -amount_minor END), 0) AS calculated_minor,
          COUNT(*) AS checked_entries
        FROM jungle.wallet_ledger_entries WHERE wallet_id = ? AND currency = ?
      `, [walletId, wallet.currency]);
      const calculated = integerFromDatabase(aggregate.calculated_minor);
      const difference = integerFromDatabase(row.balance_minor) - calculated;
      return Object.freeze({
        walletId, storedBalance: wallet.balance.toJSON(),
        calculatedBalance: Object.freeze({ amount: formatMinorUnits(calculated), currency: wallet.currency }),
        difference: Object.freeze({ amount: formatMinorUnits(difference), currency: wallet.currency }),
        consistent: difference === 0n, checkedEntries: safeCounter(aggregate.checked_entries),
      });
    }),
  };
}
