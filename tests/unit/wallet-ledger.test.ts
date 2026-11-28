import { expect, test } from "bun:test";
import { Money } from "../../src/financial/domain/money";
import { Wallet } from "../../src/financial/domain/wallet";
import { WalletLedgerEntry, reconcileWallet } from "../../src/financial/domain/wallet-ledger-entry";

const at = 1700000000000;
const brl = (amount: string) => Money.from({ amount, currency: "BRL" });
const open = (amount: string) => Wallet.open({ id: "w1", playerId: "p1", initialBalance: brl(amount), createdAt: at });

test("opens zero and positive wallets at version 1, creating an effect only for positive opening", () => {
  const empty = open("0.00");
  expect(empty.initialEffect).toBeUndefined();
  expect(empty.wallet.version).toBe(1);
  const { wallet, initialEffect } = open("25.00");
  expect(wallet.version).toBe(1);
  expect(initialEffect).toEqual({
    walletId: "w1", direction: "CREDIT", amount: brl("25.00"), balanceBefore: brl("0.00"),
    balanceAfter: brl("25.00"), walletVersion: 1, occurredAt: at,
  });
  expect(initialEffect?.amount.toString()).toBe("25.00");
  expect(initialEffect?.balanceBefore.toString()).toBe("0.00");
  expect(Object.isFrozen(initialEffect)).toBe(true);
});

test("credits and debits once per movement and preserves old snapshots and effects", () => {
  const { wallet, initialEffect } = open("25.00");
  const snapshot = wallet.toSnapshot();
  const credit = wallet.credit(brl("0.01"), at + 1);
  const debit = wallet.debit(brl("25.01"), at + 2);
  expect(credit.walletVersion).toBe(2);
  expect(credit.balanceAfter.toString()).toBe("25.01");
  expect(debit.walletVersion).toBe(3);
  expect(debit.balanceBefore.toString()).toBe("25.01");
  expect(wallet.balance.toString()).toBe("0.00");
  expect(wallet.updatedAt).toBe(at + 2);
  expect(snapshot.balance.amount).toBe("25.00");
  expect(initialEffect?.balanceAfter.toString()).toBe("25.00");
  expect(Object.isFrozen(snapshot)).toBe(true);
});

test("rejected operations preserve balance, version and time", () => {
  const { wallet } = open("999999999999999999.98");
  const snapshot = wallet.toSnapshot();
  const usd = Money.from({ amount: "1.00", currency: "USD" });
  for (const operation of [
    () => wallet.credit(brl("0.02"), at + 1),
    () => wallet.debit(brl("999999999999999999.99"), at + 1),
    () => wallet.debit(brl("0.00"), at + 1),
    () => wallet.credit(brl("0.01").negate(), at + 1),
    () => wallet.debit(usd, at + 1),
    () => wallet.credit(usd, at + 1),
    () => wallet.credit(brl("0.01"), NaN),
  ]) {
    expect(operation).toThrow();
    expect(wallet.toSnapshot()).toEqual(snapshot);
  }
});

test("rehydrates a historical version and fails on version exhaustion before mutation", () => {
  const snapshot = { ...open("0.01").wallet.toSnapshot(), version: Number.MAX_SAFE_INTEGER, updatedAt: at + 7 };
  const restored = Wallet.rehydrate(snapshot);
  expect(restored.toSnapshot()).toEqual(snapshot);
  expect(() => restored.credit(brl("0.01"), at + 8)).toThrow();
  expect(restored.toSnapshot()).toEqual(snapshot);
  for (const version of [0, -1, 1.5, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
    expect(() => Wallet.rehydrate({ ...snapshot, version })).toThrow();
  }
  expect(() => Wallet.rehydrate({ ...snapshot, currency: "USD" })).toThrow("WALLET_CURRENCY_MISMATCH");
  expect(() => Wallet.rehydrate({ ...snapshot, balance: brl("0.01").negate().toJSON() })).toThrow("INVALID_MONEY");
});

test("ledger validates each effect, round-trips immutable snapshots and has no mutation operation", () => {
  const { wallet, initialEffect } = open("100.00");
  const debit = wallet.debit(brl("25.00"), at + 1);
  const entry = WalletLedgerEntry.create("l2", "t2", debit);
  const snapshot = entry.toSnapshot();
  expect(entry.isBalanced()).toBe(true);
  expect(snapshot.balanceAfter.amount).toBe("75.00");
  expect(snapshot).toMatchObject({ walletId: "w1", transactionId: "t2", walletVersion: 2, direction: "DEBIT" });
  expect(WalletLedgerEntry.rehydrate(snapshot).toSnapshot()).toEqual(snapshot);
  expect(Object.isFrozen(entry)).toBe(true);
  expect(Object.isFrozen(snapshot)).toBe(true);
  for (const effect of [
    { ...debit, direction: "CREDIT" as const },
    { ...debit, amount: brl("0.00") },
    { ...debit, amount: brl("50.00") },
    { ...debit, balanceAfter: brl("75.00").negate() },
    { ...debit, amount: Money.from({ amount: "25.00", currency: "USD" }) },
    { ...debit, walletVersion: 0 },
    { ...debit, walletId: "" },
  ]) {
    expect(() => WalletLedgerEntry.create("l2", "t2", effect)).toThrow();
  }
  expect(() => WalletLedgerEntry.create("l2", "", debit)).toThrow();
  expect(() => WalletLedgerEntry.rehydrate({ ...snapshot, balanceAfter: brl("76.00").toJSON() })).toThrow();
  const opening = WalletLedgerEntry.create("l1", "t1", initialEffect!);
  expect(opening.toSnapshot()).toMatchObject({ direction: "CREDIT", walletVersion: 1 });
});

test("reconciliation is exact above a Money limit and keeps a wide signed difference", () => {
  const { wallet, initialEffect } = open("999999999999999999.99");
  const debit = WalletLedgerEntry.create("l2", "t2", wallet.debit(brl("0.01"), at + 1));
  const credit = WalletLedgerEntry.create("l3", "t3", wallet.credit(brl("0.01"), at + 2));
  const opening = WalletLedgerEntry.create("l1", "t1", initialEffect!);
  expect(reconcileWallet(wallet, [opening, credit, debit])).toEqual({
    reconstructedBalance: "999999999999999999.99", difference: "0.00",
  });
  expect(reconcileWallet(open("0.00").wallet, [opening, credit])).toEqual({
    reconstructedBalance: "1000000000000000000.00", difference: "-1000000000000000000.00",
  });
});
