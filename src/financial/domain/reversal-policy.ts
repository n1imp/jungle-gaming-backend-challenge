import type { Money } from "./money";
import { ReferencePolicy } from "./reference-policy";
import type { BusinessFailureCode, WagerTransaction } from "./wager-transaction";
import type { LedgerDirection } from "./wallet";
import type { WalletLedgerEntry } from "./wallet-ledger-entry";

type ReversalFacts = Readonly<{
  transaction: WagerTransaction;
  target: WagerTransaction;
  reversals: readonly WagerTransaction[];
  originalEntry?: WalletLedgerEntry;
}>;

type ReversalDecision = Readonly<{ outcome: "rejected"; code: BusinessFailureCode }>
  | Readonly<{ outcome: "eligible"; direction: LedgerDirection; amount: Money }>;

export class ReversalPolicy {
  static evaluate({ transaction, target, reversals, originalEntry }: ReversalFacts): ReversalDecision {
    const { kind } = transaction;
    if (kind !== "REFUND" && kind !== "ROLLBACK") {
      throw new TypeError("Reversal policy requires a REFUND or ROLLBACK");
    }

    const reference = ReferencePolicy.evaluate(transaction, target);
    if (reference.outcome === "rejected") {
      return reference;
    }
    if (reference.outcome !== "eligible" || reference.referenceTransactionId !== target.id) {
      throw new RangeError("Reversal policy requires an eligible processed reference");
    }
    if (!transaction.money.equals(target.money)) {
      return { outcome: "rejected", code: "REVERSAL_AMOUNT_MISMATCH" };
    }

    const processed = reversals.filter((reversal) => reversal.status === "PROCESSED");
    const sameTarget = processed.filter((reversal) => reversal.referenceTransactionId === target.id);
    if (sameTarget.some((reversal) => reversal.kind === kind)) {
      return { outcome: "rejected", code: "REVERSAL_ALREADY_APPLIED" };
    }
    if (target.kind === "BET") {
      const directRollback = sameTarget.some((reversal) => reversal.kind === "ROLLBACK");
      const refund = sameTarget.find((reversal) => reversal.kind === "REFUND");
      const activeRefund = refund !== undefined && !processed.some((reversal) =>
        reversal.kind === "ROLLBACK" && reversal.referenceTransactionId === refund.id);
      if ((kind === "REFUND" && directRollback) || (kind === "ROLLBACK" && activeRefund)) {
        return { outcome: "rejected", code: "BET_ALREADY_COMPENSATED" };
      }
    }

    const expectedOriginalDirection = target.kind === "BET" ? "DEBIT" : "CREDIT";
    if (!originalEntry || originalEntry.walletId !== target.walletId ||
        originalEntry.transactionId !== target.id || originalEntry.amount.currency !== target.money.currency ||
        !originalEntry.amount.equals(target.money) || originalEntry.direction !== expectedOriginalDirection) {
      throw new RangeError("Missing or inconsistent original ledger movement");
    }
    const direction = kind === "REFUND" || originalEntry.direction === "DEBIT" ? "CREDIT" : "DEBIT";
    return { outcome: "eligible", direction, amount: transaction.money };
  }
}
