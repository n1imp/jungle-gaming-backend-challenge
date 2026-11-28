import type { BusinessFailureCode, TransactionKind, WagerTransaction } from "./wager-transaction";

type RejectedReference = Readonly<{ outcome: "rejected"; code: BusinessFailureCode }>;
type ReferenceDecision = RejectedReference
  | Readonly<{ outcome: "pending" }>
  | Readonly<{ outcome: "eligible"; referenceTransactionId?: string }>;

// The application supplies the result of the deadline comparison, when applicable.
type ReferenceTiming = Readonly<{ expired: false }>
  | Readonly<{ expired: true; processedBeforeDeadline: boolean }>;

function allowsTarget(source: TransactionKind, target: TransactionKind): boolean {
  if (source === "ROLLBACK") {
    return target === "BET" || target === "WIN" || target === "REFUND";
  }
  return (source === "WIN" || source === "LOSS" || source === "REFUND") && target === "BET";
}

export class ReferencePolicy {
  static evaluate(
    transaction: WagerTransaction,
    target?: WagerTransaction,
    timing: ReferenceTiming = { expired: false },
  ): ReferenceDecision {
    const origin = transaction.origin;
    if (origin.type !== "EXTERNAL" || origin.referenceExternalTransactionId === undefined) {
      return { outcome: "eligible" };
    }
    if (origin.referenceExternalTransactionId === origin.externalTransactionId) {
      return { outcome: "rejected", code: "SELF_REFERENCE" };
    }

    const targetOrigin = target?.origin;
    // A lookup with a different external key supplies no fact about the requested identity.
    if (!target || (targetOrigin?.type === "EXTERNAL" &&
        (targetOrigin.providerId !== origin.providerId ||
        targetOrigin.externalTransactionId !== origin.referenceExternalTransactionId))) {
      return timing.expired
        ? { outcome: "rejected", code: "REFERENCE_NOT_FOUND" }
        : { outcome: "pending" };
    }
    if (target.id === transaction.id) {
      return { outcome: "rejected", code: "SELF_REFERENCE" };
    }
    if (!allowsTarget(transaction.kind, target.kind) || targetOrigin?.type !== "EXTERNAL") {
      return { outcome: "rejected", code: "REFERENCE_KIND_MISMATCH" };
    }
    if (target.playerId !== transaction.playerId || target.walletId !== transaction.walletId ||
        target.money.currency !== transaction.money.currency || targetOrigin.roundId !== origin.roundId) {
      return { outcome: "rejected", code: "REFERENCE_SCOPE_MISMATCH" };
    }
    if (target.status === "REJECTED" || target.status === "FAILED") {
      return { outcome: "rejected", code: "REFERENCE_TERMINAL_INVALID" };
    }
    if (target.status === "PROCESSED" && (!timing.expired || timing.processedBeforeDeadline)) {
      return { outcome: "eligible", referenceTransactionId: target.id };
    }
    return timing.expired
      ? { outcome: "rejected", code: "REFERENCE_NOT_PROCESSED_TIMEOUT" }
      : { outcome: "pending" };
  }
}
