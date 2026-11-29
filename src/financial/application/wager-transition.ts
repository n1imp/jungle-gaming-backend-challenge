import { ReferencePolicy } from "../domain/reference-policy";
import { ReversalPolicy } from "../domain/reversal-policy";
import { WalletError, type Wallet, type WalletEffect } from "../domain/wallet";
import { WalletLedgerEntry } from "../domain/wallet-ledger-entry";
import type { WagerTransaction, BusinessFailureCode } from "../domain/wager-transaction";
import { balanceChangedData, integrationEvent } from "./integration-events";
import type { FinancialRepositories, ResultSnapshot } from "./persistence";

export function externalOrigin(transaction: WagerTransaction) {
  if (transaction.origin.type !== "EXTERNAL" || transaction.kind === "OPENING") {
    throw new Error("Expected an external wager");
  }
  return transaction.origin;
}

export function wagerEventData(transaction: WagerTransaction) {
  const { providerId, externalTransactionId, roundId, gameId, referenceExternalTransactionId } = externalOrigin(transaction);
  return {
    transactionId: transaction.id, playerId: transaction.playerId, origin: "EXTERNAL" as const,
    providerId, externalTransactionId, roundId, gameId,
    ...(referenceExternalTransactionId === undefined ? {} : { referenceExternalTransactionId }),
  };
}

export type WagerEventTrace = Readonly<{ correlationId: string; causationId?: string }>;

export class InvalidReversalEvidence extends RangeError {}

export type WagerDecision =
  | Readonly<{ status: "REJECTED"; code: BusinessFailureCode }>
  | Readonly<{ status: "PENDING_REFERENCE" }>
  | Readonly<{ status: "PROCESSED"; referenceId?: string; effect?: WalletEffect }>;

export async function decideWager(
  { wagers, ledger }: FinancialRepositories, transaction: WagerTransaction,
  wallet: Wallet, at: number, expiresAt?: number,
): Promise<WagerDecision> {
  const origin = externalOrigin(transaction);
  const externalReference = origin.referenceExternalTransactionId;
  const target = externalReference === undefined || externalReference === origin.externalTransactionId
    ? undefined : (await wagers.findByProviderReference(origin.providerId, externalReference))?.transaction;
  const timing = expiresAt !== undefined && at >= expiresAt
    ? { expired: true as const, processedBeforeDeadline: target?.processedAt !== undefined && target.processedAt < expiresAt }
    : { expired: false as const };
  const reference = ReferencePolicy.evaluate(transaction, target, timing);
  if (reference.outcome === "pending") return { status: "PENDING_REFERENCE" };
  if (reference.outcome === "rejected") return { status: "REJECTED", code: reference.code };

  const { kind, money } = transaction;
  const referenceId = reference.referenceTransactionId;
  if (kind === "LOSS") return { status: "PROCESSED", referenceId };
  const reversal = kind === "REFUND" || kind === "ROLLBACK";
  let direction = kind === "BET" ? "DEBIT" as const : "CREDIT" as const;
  let amount = money;
  if (reversal) {
    if (!target || referenceId !== target.id) throw new Error("Eligible reversal has no target");
    const direct = (await wagers.findProcessedReversals(target.id)).map(record => record.transaction);
    const refund = target.kind === "BET" && direct.find(candidate => candidate.kind === "REFUND");
    const indirect = refund ? (await wagers.findProcessedReversals(refund.id)).map(record => record.transaction) : [];
    const originalEntry = await ledger.findByTransactionId(target.id);
    const decision = (() => {
      try {
        return ReversalPolicy.evaluate({ transaction, target, reversals: [...direct, ...indirect], originalEntry });
      } catch (error) {
        // The reference was established above. The domain's RangeError here
        // identifies inconsistent evidence for the original movement.
        if (error instanceof RangeError) throw new InvalidReversalEvidence(error.message, { cause: error });
        throw error;
      }
    })();
    if (decision.outcome === "rejected") return { status: "REJECTED", code: decision.code };
    ({ direction, amount } = decision);
  }
  try {
    const effect = direction === "DEBIT" ? wallet.debit(amount, at) : wallet.credit(amount, at);
    return { status: "PROCESSED", referenceId, effect };
  } catch (error) {
    if (!(error instanceof WalletError)) throw error;
    const { code } = error;
    if (code === "WALLET_CURRENCY_MISMATCH") throw error;
    return { status: "REJECTED", code: reversal && code === "INSUFFICIENT_FUNDS" ? "REVERSAL_INSUFFICIENT_FUNDS" : code };
  }
}

export async function persistWagerTerminal(
  { wagers, wallets, ledger, outbox }: FinancialRepositories,
  transaction: WagerTransaction,
  wallet: Wallet | undefined,
  decision: Exclude<WagerDecision, { status: "PENDING_REFERENCE" }> | Readonly<{ status: "FAILED" }>,
  at: number,
  trace: WagerEventTrace,
  nextId: () => string,
  initial?: Extract<ResultSnapshot, { status: "PENDING_REFERENCE" }>,
): Promise<ResultSnapshot> {
  const { id: transactionId, kind, money, walletId } = transaction;
  if (kind === "OPENING") throw new Error("Expected an external wager");
  const common = wagerEventData(transaction);
  const envelope = (aggregateId: string) => ({ eventId: nextId(), aggregateId, ...trace });
  const resolvedWalletId = wallet?.id ?? null;
  const base = {
    snapshotVersion: 1 as const, transactionId,
    ...(wallet ? { balance: wallet.balance.toJSON() } : {}),
  };
  const update = (snapshot: ResultSnapshot) => wagers.update(transaction, initial ? "PENDING_REFERENCE" : "PENDING", {
    resolvedWalletId, initialResult: initial ?? snapshot, terminalResult: snapshot,
  });

  if (decision.status === "FAILED") {
    transaction.fail("PERMANENT_PROCESSING_FAILURE", at, {
      permanent: true, noFinancialEffect: true, durableRecordingPossible: true,
    });
    const snapshot = Object.freeze({ ...base, status: decision.status, result: "PERMANENT_FAILURE" as const,
      failureCode: "PERMANENT_PROCESSING_FAILURE" as const });
    await update(snapshot);
    return snapshot;
  }
  if (decision.status === "REJECTED") {
    transaction.reject(decision.code, at);
    const snapshot = Object.freeze({ ...base, status: decision.status, result: "BUSINESS_REJECTION" as const,
      failureCode: decision.code });
    await update(snapshot);
    await outbox.enqueue(integrationEvent("WagerTransactionRejected", {
      ...common, kind, status: snapshot.status, requestedWalletId: walletId, failureCode: decision.code,
      ...(resolvedWalletId === null ? {} : { resolvedWalletId }),
    }, envelope(resolvedWalletId ?? transactionId), at), walletId);
    return snapshot;
  }

  if (!wallet) throw new Error("Processed wager lacks a compatible wallet");
  transaction.markProcessed(decision.referenceId, at);
  const snapshot = Object.freeze({ ...base, status: decision.status, result: "SUCCESS" as const });
  await update(snapshot);
  if (decision.effect) {
    await wallets.update(wallet);
    await ledger.append(WalletLedgerEntry.create(nextId(), transactionId, decision.effect));
  }
  await outbox.enqueue(integrationEvent("WagerTransactionProcessed", {
    ...common, kind, walletId, status: snapshot.status, money: money.toJSON(),
  }, envelope(walletId), at), walletId);
  if (decision.effect) {
    await outbox.enqueue(integrationEvent("WalletBalanceChanged", balanceChangedData(transactionId, decision.effect),
      envelope(walletId), at), walletId);
  }
  return snapshot;
}
