import { formatMinorUnits, Money, MoneyError, type MoneyProps } from "./money";
import { isWalletVersion, type Wallet, type WalletEffect } from "./wallet";

export type WalletLedgerEntrySnapshot = Omit<WalletEffect, "amount" | "balanceBefore" | "balanceAfter"> &
  Readonly<{
    id: string;
    transactionId: string;
    amount: MoneyProps;
    balanceBefore: MoneyProps;
    balanceAfter: MoneyProps;
  }>;

export class WalletLedgerEntry {
  private constructor(
    readonly id: string,
    readonly transactionId: string,
    readonly walletId: string,
    readonly direction: WalletEffect["direction"],
    readonly amount: Money,
    readonly balanceBefore: Money,
    readonly balanceAfter: Money,
    readonly walletVersion: number,
    readonly occurredAt: WalletEffect["occurredAt"],
  ) {
    if ([id, walletId, transactionId].some((value) => typeof value !== "string" || !value) ||
        !isWalletVersion(walletVersion) || !Number.isSafeInteger(occurredAt) || !this.isBalanced()) {
      throw new RangeError("Invalid wallet ledger entry");
    }
    Object.freeze(this);
  }

  static create(id: string, transactionId: string, effect: WalletEffect): WalletLedgerEntry {
    return new WalletLedgerEntry(
      id, transactionId, effect.walletId, effect.direction, effect.amount, effect.balanceBefore,
      effect.balanceAfter, effect.walletVersion, effect.occurredAt,
    );
  }

  static rehydrate(snapshot: WalletLedgerEntrySnapshot): WalletLedgerEntry {
    return new WalletLedgerEntry(
      snapshot.id, snapshot.transactionId, snapshot.walletId, snapshot.direction,
      Money.rehydrate(snapshot.amount), Money.rehydrate(snapshot.balanceBefore), Money.rehydrate(snapshot.balanceAfter),
      snapshot.walletVersion, snapshot.occurredAt,
    );
  }

  isBalanced(): boolean {
    const { amount, balanceBefore, balanceAfter, direction } = this;
    if (!amount.isPositive() || balanceBefore.isNegative() || balanceAfter.isNegative() ||
        amount.currency !== balanceBefore.currency || amount.currency !== balanceAfter.currency) {
      return false;
    }

    // For nonnegative balances, compare the exact difference to the signed movement.
    const difference = balanceAfter.subtract(balanceBefore);
    return (direction === "CREDIT" && difference.equals(amount)) ||
      (direction === "DEBIT" && difference.equals(amount.negate()));
  }

  toSnapshot(): WalletLedgerEntrySnapshot {
    return Object.freeze({
      id: this.id,
      transactionId: this.transactionId,
      walletId: this.walletId,
      direction: this.direction,
      amount: this.amount.toJSON(),
      balanceBefore: this.balanceBefore.toJSON(),
      balanceAfter: this.balanceAfter.toJSON(),
      walletVersion: this.walletVersion,
      occurredAt: this.occurredAt,
    });
  }
}

export function reconcileWallet(
  wallet: Pick<Wallet, "id" | "balance">,
  entries: Iterable<WalletLedgerEntry>,
): Readonly<{ reconstructedBalance: string; difference: string }> {
  let reconstructed = 0n;
  for (const entry of entries) {
    if (entry.walletId !== wallet.id) {
      throw new RangeError("Ledger entry belongs to a different wallet");
    }
    if (entry.amount.currency !== wallet.balance.currency) {
      throw new MoneyError("CURRENCY_MISMATCH");
    }
    const amount = BigInt(entry.amount.toString().replace(".", ""));
    reconstructed += entry.direction === "CREDIT" ? amount : -amount;
  }

  const materialized = BigInt(wallet.balance.toString().replace(".", ""));
  return Object.freeze({
    reconstructedBalance: formatMinorUnits(reconstructed),
    difference: formatMinorUnits(materialized - reconstructed),
  });
}
