import { expect, test } from "bun:test";
import { ReversalPolicy } from "../../src/financial/domain/reversal-policy";
import { Wallet } from "../../src/financial/domain/wallet";
import { reconcileWallet, WalletLedgerEntry } from "../../src/financial/domain/wallet-ledger-entry";
import { WagerTransaction } from "../../src/financial/domain/wager-transaction";
import { at, brl, external, processed } from "./wager-fixtures";

function wager(kind: "REFUND" | "ROLLBACK", id: string, target: string, amount = "25.00") {
  return WagerTransaction.create(external(kind, id, `ext-${target}`, brl(amount)));
}

function start() {
  const { wallet, initialEffect } = Wallet.open({ id: "w1", playerId: "p1", initialBalance: brl("100.00"), createdAt: at });
  const opening = WalletLedgerEntry.create("l-opening", "opening", initialEffect!);
  const bet = processed(WagerTransaction.create(external("BET", "bet")));
  const betEntry = WalletLedgerEntry.create("l-bet", bet.id, wallet.debit(bet.money, at + 1));
  return { wallet, opening, bet, betEntry };
}

function apply(
  wallet: Wallet,
  transaction: WagerTransaction,
  target: WagerTransaction,
  originalEntry: WalletLedgerEntry,
  reversals: readonly WagerTransaction[],
): WalletLedgerEntry {
  const decision = ReversalPolicy.evaluate({ transaction, target, originalEntry, reversals });
  if (decision.outcome !== "eligible") throw new Error(decision.code);
  const effect = decision.direction === "CREDIT"
    ? wallet.credit(decision.amount, at + 1)
    : wallet.debit(decision.amount, at + 1);
  processed(transaction, target.id);
  return WalletLedgerEntry.create(`l-${transaction.id}`, transaction.id, effect);
}

test("allows direct rollback after rollback of refund, but never another refund", () => {
  const { wallet, opening, bet, betEntry } = start();
  const refund = wager("REFUND", "refund", "bet");
  const direct = wager("ROLLBACK", "direct", "bet");
  const refundEntry = apply(wallet, refund, bet, betEntry, []);
  expect(wallet.balance.toString()).toBe("100.00");
  expect(ReversalPolicy.evaluate({ transaction: direct, target: bet, originalEntry: betEntry, reversals: [refund] }))
    .toEqual({ outcome: "rejected", code: "BET_ALREADY_COMPENSATED" });

  const refundRollback = wager("ROLLBACK", "refund-rollback", "refund");
  const refundReversal = apply(wallet, refundRollback, refund, refundEntry, [refund]);
  expect(refundReversal.direction).toBe("DEBIT");
  expect(wallet.balance.toString()).toBe("75.00");
  const directEntry = apply(wallet, direct, bet, betEntry, [refund, refundRollback]);
  expect(directEntry.direction).toBe("CREDIT");
  expect(wallet.balance.toString()).toBe("100.00");
  expect(wallet.version).toBe(5);
  const reversals = [refund, refundRollback, direct];
  for (const kind of ["REFUND", "ROLLBACK"] as const) {
    expect(ReversalPolicy.evaluate({ transaction: wager(kind, "other", "bet"), target: bet, originalEntry: betEntry, reversals }))
      .toEqual({ outcome: "rejected", code: "REVERSAL_ALREADY_APPLIED" });
  }
  expect(ReversalPolicy.evaluate({
    transaction: wager("ROLLBACK", "repeat", "refund"), target: refund, originalEntry: refundEntry, reversals,
  })).toEqual({ outcome: "rejected", code: "REVERSAL_ALREADY_APPLIED" });
  expect(reconcileWallet(wallet, [opening, betEntry, refundEntry, refundReversal, directEntry]))
    .toEqual({ reconstructedBalance: "100.00", difference: "0.00" });
  expect(bet.status).toBe("PROCESSED");
  expect(betEntry.toSnapshot()).toMatchObject({ direction: "DEBIT", walletVersion: 2 });
});

test("a direct rollback first rules out refund; a rejected refund consumes no eligibility", () => {
  const { wallet, bet, betEntry } = start();
  const rejected = wager("REFUND", "rejected", "bet", "24.99");
  const wrongAmount = ReversalPolicy.evaluate({ transaction: rejected, target: bet, originalEntry: betEntry, reversals: [] });
  expect(wrongAmount).toEqual({ outcome: "rejected", code: "REVERSAL_AMOUNT_MISMATCH" });
  rejected.reject("REVERSAL_AMOUNT_MISMATCH", at);
  const refund = wager("REFUND", "refund", "bet");
  expect(ReversalPolicy.evaluate({ transaction: refund, target: bet, originalEntry: betEntry, reversals: [rejected] }).outcome)
    .toBe("eligible");
  const direct = wager("ROLLBACK", "direct", "bet");
  apply(wallet, direct, bet, betEntry, [rejected]);
  expect(ReversalPolicy.evaluate({ transaction: refund, target: bet, originalEntry: betEntry, reversals: [direct] }))
    .toEqual({ outcome: "rejected", code: "BET_ALREADY_COMPENSATED" });
  expect(wallet.balance.toString()).toBe("100.00");
});

test("rollback of WIN inverts the ledger credit and is unrelated to reversal of BET", () => {
  const { wallet, bet, betEntry } = start();
  const win = processed(WagerTransaction.create(external("WIN", "win", "ext-bet")), bet.id);
  const winEntry = WalletLedgerEntry.create("l-win", win.id, wallet.credit(win.money, at + 1));
  const refund = wager("REFUND", "refund", "bet");
  apply(wallet, refund, bet, betEntry, []);
  const winRollback = wager("ROLLBACK", "win-rollback", "win");
  const movement = apply(wallet, winRollback, win, winEntry, [refund]);
  expect(movement.direction).toBe("DEBIT");
  expect(wallet.balance.toString()).toBe("100.00");
  expect(ReversalPolicy.evaluate({
    transaction: wager("ROLLBACK", "repeat", "win"), target: win, originalEntry: winEntry, reversals: [winRollback],
  })).toEqual({ outcome: "rejected", code: "REVERSAL_ALREADY_APPLIED" });
});

test("an insufficient rollback of REFUND leaves it active and keeps wallet state unchanged", () => {
  const { wallet, bet, betEntry } = start();
  const refund = wager("REFUND", "refund", "bet");
  const refundEntry = apply(wallet, refund, bet, betEntry, []);
  wallet.debit(brl("90.00"), at + 2);
  const before = wallet.toSnapshot();
  const refundRollback = wager("ROLLBACK", "refund-rollback", "refund");
  expect(() => apply(wallet, refundRollback, refund, refundEntry, [refund])).toThrow("INSUFFICIENT_FUNDS");
  expect(wallet.toSnapshot()).toEqual(before);
  expect(refundRollback.status).toBe("PENDING");
  refundRollback.reject("REVERSAL_INSUFFICIENT_FUNDS", at + 3);
  expect(refundRollback.failureCode).toBe("REVERSAL_INSUFFICIENT_FUNDS");
  expect(ReversalPolicy.evaluate({
    transaction: wager("ROLLBACK", "direct", "bet"), target: bet, originalEntry: betEntry,
    reversals: [refund, refundRollback],
  })).toEqual({ outcome: "rejected", code: "BET_ALREADY_COMPENSATED" });
});

test("rejects incompatible reference scope and detects missing or mismatched original movement", () => {
  const { bet, betEntry, opening } = start();
  const rollback = wager("ROLLBACK", "rollback", "bet");
  for (const originalEntry of [undefined, opening]) {
    expect(() => ReversalPolicy.evaluate({ transaction: rollback, target: bet, originalEntry, reversals: [] }))
      .toThrow("original ledger movement");
  }
  const targetProps = external("BET", "bet");
  const otherRound = processed(WagerTransaction.create({
    ...targetProps, origin: { ...targetProps.origin, roundId: "other-round" },
  }));
  expect(ReversalPolicy.evaluate({ transaction: rollback, target: otherRound, originalEntry: betEntry, reversals: [] }))
    .toEqual({ outcome: "rejected", code: "REFERENCE_SCOPE_MISMATCH" });
});

test("rejects partial rollback even when the target and ledger identities match", () => {
  const { bet, betEntry } = start();
  const decision = ReversalPolicy.evaluate({
    transaction: wager("ROLLBACK", "partial", "bet", "24.99"), target: bet, originalEntry: betEntry, reversals: [],
  });
  expect(decision).toEqual({ outcome: "rejected", code: "REVERSAL_AMOUNT_MISMATCH" });
});

test.each([
  ["REFUND", "BET", "CREDIT"],
  ["ROLLBACK", "BET", "CREDIT"],
  ["ROLLBACK", "WIN", "DEBIT"],
  ["ROLLBACK", "REFUND", "DEBIT"],
] as const)("%s of %s detects an inconsistent original %s without a financial effect", (kind, targetKind, direction) => {
  const { wallet, bet } = start();
  const target = targetKind === "BET" ? bet : processed(
    WagerTransaction.create(external(targetKind, "target", "ext-bet")), bet.id,
  );
  const effect = direction === "CREDIT"
    ? wallet.credit(target.money, at + 2)
    : wallet.debit(target.money, at + 2);
  const originalEntry = WalletLedgerEntry.create("l-inconsistent", target.id, effect);
  const transaction = wager(kind, "reversal", target.id);
  const walletBefore = wallet.toSnapshot();
  const transactionBefore = transaction.toSnapshot();
  const targetBefore = target.toSnapshot();
  const entryBefore = originalEntry.toSnapshot();

  expect(originalEntry.isBalanced()).toBe(true);
  expect(() => apply(wallet, transaction, target, originalEntry, []))
    .toThrow("Missing or inconsistent original ledger movement");
  expect(wallet.toSnapshot()).toEqual(walletBefore);
  expect(transaction.toSnapshot()).toEqual(transactionBefore);
  expect(target.toSnapshot()).toEqual(targetBefore);
  expect(originalEntry.toSnapshot()).toEqual(entryBefore);
});
