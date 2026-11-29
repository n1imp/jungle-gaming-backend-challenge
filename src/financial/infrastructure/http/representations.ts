import type { WagerRead } from "../../application/persistence";
import { IntegrityRepresentationError } from "../../application/persistence";
import type { WalletSnapshot } from "../../domain/wallet";
import type { WalletLedgerEntrySnapshot } from "../../domain/wallet-ledger-entry";

export function publicWallet({ id, playerId, balance, version }: WalletSnapshot) {
  return { id, playerId, balance, version };
}

export function publicLedgerEntry(entry: WalletLedgerEntrySnapshot) {
  const { transactionId, direction, amount, balanceBefore, balanceAfter, walletVersion, occurredAt } = entry;
  return { transactionId, direction, money: amount, balanceBefore, balanceAfter, walletVersion, createdAt: instant(occurredAt) };
}

function instant(value: number): string {
  const formatted = new Date(value).toISOString();
  if (formatted.length !== 24) throw new IntegrityRepresentationError("Timestamp exceeds wire range");
  return formatted;
}

export function publicWager(row: WagerRead) {
  const { id, status, origin, kind, playerId, walletId, money, createdAt, processedAt, failureCode } =
    row.transaction.toSnapshot();
  if (status === "PENDING") throw new IntegrityRepresentationError("Unexpected transient wager");
  const result = status === "PENDING_REFERENCE" ? row.initialResult : row.terminalResult;
  const balance = row.resolvedWalletId === walletId ? row.openingBalance ?? result?.balance : undefined;
  const external = origin.type === "EXTERNAL" ? {
    providerId: origin.providerId,
    externalTransactionId: origin.externalTransactionId,
    roundId: origin.roundId,
    gameId: origin.gameId,
    referenceExternalTransactionId: origin.referenceExternalTransactionId,
  } : undefined;
  return {
    transactionId: id, status, origin: origin.type, kind, requestedPlayerId: playerId, requestedWalletId: walletId,
    resolvedWalletId: row.resolvedWalletId ?? undefined, money, ...external, balance, failureCode,
    createdAt: instant(createdAt), processedAt: processedAt === undefined ? undefined : instant(processedAt),
  };
}
