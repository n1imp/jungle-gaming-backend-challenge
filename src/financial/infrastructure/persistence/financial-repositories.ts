import type { EntityManager } from "@mikro-orm/postgresql";
import type { Knex } from "knex";
import { UnresolvedWagerReservation } from "../../application/operation-recovery";
import {
  WalletAlreadyExists, type LedgerRepository, type WagerRepository, type WalletRepository,
} from "../../application/persistence";
import { isPgViolation } from "../../../shared/infrastructure/persistence/postgres-database";
import { ledgerFromRecord, ledgerToRecord, type LedgerRecord } from "./ledger-record";
import { walletEntity, walletFromRecord, walletToRecord, type WalletRecord } from "./wallet-record";
import { wagerFromRecord, wagerStateToRecord, wagerToRecord, type WagerRecord } from "./wager-record";

export function externalWagers(sql: Knex.Transaction, providerId: string) {
  return sql<WagerRecord>("jungle.wager_transactions").whereRaw("origin = 'EXTERNAL'").andWhere({ provider_id: providerId });
}

export function walletRepository(em: EntityManager, sql: Knex.Transaction): WalletRepository {
  const lockedVersions = new Map<string, number>();
  const wallets = () => sql<WalletRecord>("jungle.wallets");
  return {
    async insert(wallet) {
      try {
        await wallets().insert(walletToRecord(wallet));
      } catch (error) {
        if (isPgViolation(error, "23505", "uq_wallet_player_currency")) throw new WalletAlreadyExists();
        throw error;
      }
    },
    async findByOwner(playerId, currency) {
      const row = await wallets().where({ player_id: playerId, currency }).first();
      return row && walletFromRecord(row);
    },
    async lockAndRead(id) {
      const locked = await wallets().select("id").where({ id }).forNoKeyUpdate().first();
      if (!locked) return undefined;
      const record = await em.findOneOrFail(walletEntity, { id }, { refresh: true });
      const wallet = walletFromRecord(record);
      lockedVersions.set(id, wallet.version);
      return wallet;
    },
    async update(wallet) {
      const previous = lockedVersions.get(wallet.id);
      if (previous === undefined || wallet.version !== previous + 1) {
        throw new Error("Wallet update requires the transaction lock and next version");
      }
      const { balance_minor, version, updated_at } = walletToRecord(wallet);
      const updated = await wallets().where({ id: wallet.id, version: String(previous) }).update({ balance_minor, version, updated_at });
      if (updated !== 1) throw new Error("Locked wallet version changed");
      lockedVersions.set(wallet.id, wallet.version);
    },
  };
}

export function wagerRepository(sql: Knex.Transaction): WagerRepository & { assertComplete(): Promise<void> } {
  const touched = new Set<string>();
  const wagers = () => sql<WagerRecord>("jungle.wager_transactions");
  const findIdentities: WagerRepository["findIdentities"] = async ({ providerId, idempotencyKey, externalTransactionId }) => {
    const matches = await externalWagers(sql, providerId)
      .andWhere((part) => part.where({ idempotency_key: idempotencyKey }).orWhere({ external_transaction_id: externalTransactionId }));
    const mapped = matches.map(wagerFromRecord);
    return {
      byKey: mapped.find(({ transaction }) => transaction.origin.type === "EXTERNAL" && transaction.origin.idempotencyKey === idempotencyKey),
      byExternalId: mapped.find(({ transaction }) =>
        transaction.origin.type === "EXTERNAL" && transaction.origin.externalTransactionId === externalTransactionId),
    };
  };

  return {
    findIdentities,
    async assertComplete() {
      if (touched.size && await wagers().whereIn("id", [...touched]).andWhere({ status: "PENDING" }).first("id")) {
        throw new Error("Cannot commit an incomplete wager reservation");
      }
    },
    async insertOpening(transaction) {
      if (transaction.origin.type !== "INTERNAL_OPENING" || transaction.status !== "PROCESSED") {
        throw new Error("Insert only the final internal OPENING");
      }
      await wagers().insert(wagerToRecord(transaction, { resolvedWalletId: transaction.walletId, initialResult: null, terminalResult: null }));
    },
    async reserveExternal(transaction) {
      const { origin } = transaction;
      if (origin.type !== "EXTERNAL" || transaction.status !== "PENDING") throw new Error("Expected EXTERNAL PENDING reservation");
      const inserted = await wagers().insert(wagerToRecord(transaction, {
        resolvedWalletId: null, initialResult: null, terminalResult: null,
      })).onConflict().ignore().returning("id");
      if (inserted.length === 1) {
        touched.add(transaction.id);
        return { inserted: true };
      }
      const matches = await findIdentities(origin);
      if (!matches.byKey && !matches.byExternalId) throw new UnresolvedWagerReservation();
      if (matches.byKey?.transaction.status === "PENDING" || matches.byExternalId?.transaction.status === "PENDING") {
        throw new Error("Conflicting wager is incomplete");
      }
      return { inserted: false, ...matches };
    },
    async findById(id) {
      const row = await wagers().where({ id }).first();
      return row && wagerFromRecord(row);
    },
    async findRequestedWallet(id) {
      const row = await wagers().where({ id }).first("requested_wallet_id");
      return row?.requested_wallet_id;
    },
    async lockAndRead(id) {
      const row = await wagers().where({ id }).forNoKeyUpdate().first();
      return row && wagerFromRecord(row);
    },
    async findByProviderReference(providerId, externalTransactionId) {
      const row = await externalWagers(sql, providerId).andWhere({ external_transaction_id: externalTransactionId }).first();
      return row && wagerFromRecord(row);
    },
    async findProcessedReversals(referenceTransactionId) {
      const rows = await wagers().where({ reference_transaction_id: referenceTransactionId })
        .whereRaw("status = 'PROCESSED' AND kind IN ('REFUND', 'ROLLBACK')");
      return rows.map(wagerFromRecord);
    },
    async update(transaction, expectedStatus, metadata) {
      const updated = await wagers().where({ id: transaction.id, status: expectedStatus })
        .update(wagerStateToRecord(transaction, metadata));
      if (updated !== 1) throw new Error("Wager transition matched no row");
      touched.add(transaction.id);
    },
  };
}

export function ledgerRepository(sql: Knex.Transaction): LedgerRepository {
  const entries = () => sql<LedgerRecord>("jungle.wallet_ledger_entries");
  return {
    async append(entry) {
      await entries().insert(ledgerToRecord(entry));
    },
    async findByTransactionId(id) {
      const row = await entries().where({ transaction_id: id }).first();
      return row && ledgerFromRecord(row);
    },
  };
}
