import { expect, test } from "bun:test";
import {
  InvalidTransactionStateError,
  TransactionContractError,
  WagerTransaction,
  type ExternalTransactionProps,
  type WagerTransactionSnapshot,
} from "../../src/financial/domain/wager-transaction";
import { at, brl, external, processed } from "./wager-fixtures";

const permanent = { permanent: true, noFinancialEffect: true, durableRecordingPossible: true } as const;

test("creates a PENDING external transaction and copies supplied identity and immutable facts", () => {
  const original = external("WIN", "win", "ext-bet");
  const origin = { ...original.origin };
  const wager = WagerTransaction.create({ ...original, origin });
  origin.gameId = "changed";
  expect(wager.toSnapshot()).toMatchObject({
    id: "win", walletId: "w1", playerId: "p1", createdAt: at, status: "PENDING",
    origin: { type: "EXTERNAL", gameId: "game", idempotencyKey: "key-win", payloadHash: "a".repeat(64) },
  });
  expect(wager.processedAt).toBeUndefined();
  expect(wager.requiresReference()).toBe(false);
  expect(wager.canProduceWalletMovement()).toBe(true);
  expect(Object.isFrozen(wager)).toBe(true);
  expect(Object.isFrozen(wager.origin)).toBe(true);
  expect(Object.isFrozen(wager.toSnapshot())).toBe(true);
});

test("creates only positive internal OPENING, with stable wallet identity and no external facts", () => {
  const props = { id: "opening", walletId: "w1", playerId: "p1", createdAt: at };
  const wager = WagerTransaction.createOpening({ ...props, money: brl("10.00") });
  expect(wager.kind).toBe("OPENING");
  expect(wager.status).toBe("PENDING");
  expect(wager.origin).toEqual({ type: "INTERNAL_OPENING", walletId: "w1" });
  expect(wager.canProduceWalletMovement()).toBe(true);
  expect(wager.markProcessed(undefined, at + 1).status).toBe("PROCESSED");
  expect(() => WagerTransaction.createOpening({ ...props, money: brl("0.00") })).toThrow(TransactionContractError);
  expect(() => WagerTransaction.create({ ...external("BET", "t"), kind: "OPENING" as never }))
    .toThrow(TransactionContractError);
  expect(() => WagerTransaction.create({ ...external("BET", "t"), origin: wager.origin } as ExternalTransactionProps))
    .toThrow(TransactionContractError);
});

for (const kind of ["BET", "WIN", "REFUND", "ROLLBACK"] as const) {
  test(`${kind} requires positive money before acceptance`, () => {
    const ref = kind === "REFUND" || kind === "ROLLBACK" ? "ext-bet" : undefined;
    const props = external(kind, "t", ref);
    expect(WagerTransaction.create(props).status).toBe("PENDING");
    expect(() => WagerTransaction.create({ ...props, money: brl("0.00") })).toThrow(TransactionContractError);
    expect(() => WagerTransaction.create({ ...props, money: brl("0.01").negate() })).toThrow(TransactionContractError);
  });
}

for (const amount of ["0.00", "25.00"]) {
  test(`LOSS ${amount} preserves the amount, processes, and has no potential wallet movement`, () => {
    for (const ref of [undefined, "ext-bet"]) {
      const loss = WagerTransaction.create(external("LOSS", "loss", ref, brl(amount)));
      expect(loss.canProduceWalletMovement()).toBe(false);
      expect(loss.money.toString()).toBe(amount);
      loss.markProcessed(ref ? "bet" : undefined, at + 1);
      expect(loss.status).toBe("PROCESSED");
      expect(loss.referenceTransactionId).toBe(ref ? "bet" : undefined);
    }
  });
}

test("enforces required, forbidden and optional reference contracts before acceptance", () => {
  for (const kind of ["REFUND", "ROLLBACK"] as const) {
    expect(() => WagerTransaction.create(external(kind, "t"))).toThrow("REFERENCE_REQUIRED");
    expect(WagerTransaction.create(external(kind, "t", "ext-bet")).requiresReference()).toBe(true);
  }
  expect(() => WagerTransaction.create(external("BET", "t", "ext-bet"))).toThrow("REFERENCE_NOT_ALLOWED");
  expect(() => WagerTransaction.create(external("WIN", "t", ""))).toThrow("INVALID_PAYLOAD");
  expect(() => WagerTransaction.create(external("LOSS", "t", undefined, brl("1.00").negate()))).toThrow("INVALID_MONEY");
  expect(() => WagerTransaction.create({ ...external("BET", "t"), walletId: "" })).toThrow("INVALID_PAYLOAD");
  expect(() => WagerTransaction.create({ ...external("BET", "t"), createdAt: NaN })).toThrow("INVALID_PAYLOAD");
});

test("requires a resolved ID precisely when processing a supplied reference", () => {
  for (const kind of ["WIN", "LOSS", "REFUND", "ROLLBACK"] as const) {
    const wager = WagerTransaction.create(external(kind, "t", "ext-bet"));
    const before = wager.toSnapshot();
    for (const id of [undefined, "", "t"]) {
      expect(() => wager.markProcessed(id, at + 1)).toThrow(InvalidTransactionStateError);
      expect(wager.toSnapshot()).toEqual(before);
    }
    expect(wager.markProcessed("bet", at + 1)).toMatchObject({ status: "PROCESSED", referenceTransactionId: "bet" });
  }

  const bet = WagerTransaction.create(external("BET", "bet"));
  expect(() => bet.markProcessed("other", at + 1)).toThrow(InvalidTransactionStateError);
  expect(() => bet.markProcessed(undefined, Infinity)).toThrow();
  expect(() => bet.markPendingReference()).toThrow(InvalidTransactionStateError);
  expect(bet.status).toBe("PENDING");
  expect(bet.markProcessed(undefined, at + 1).status).toBe("PROCESSED");
});

for (const from of ["PENDING", "PENDING_REFERENCE"] as const) {
  for (const to of ["PROCESSED", "REJECTED", "FAILED"] as const) {
    test(`${from} transitions once to ${to} and becomes terminal`, () => {
      const wager = WagerTransaction.create(external("WIN", "t", "ext-bet"));
      if (from === "PENDING_REFERENCE") {
        const pending = wager.markPendingReference();
        expect(pending.status).toBe("PENDING_REFERENCE");
        expect(Object.isFrozen(pending)).toBe(true);
        expect(wager.failureCode).toBeUndefined();
        expect(wager.processedAt).toBeUndefined();
        expect(() => wager.markPendingReference()).toThrow(InvalidTransactionStateError);
      }
      const fact = to === "PROCESSED"
        ? wager.markProcessed("bet", at + 1)
        : to === "REJECTED"
          ? wager.reject("REVERSAL_INSUFFICIENT_FUNDS", at + 1)
          : wager.fail("PERMANENT_PROCESSING_FAILURE", at + 1, permanent);

      expect(fact).toMatchObject({ transactionId: "t", status: to, occurredAt: at + 1 });
      expect(Object.isFrozen(fact)).toBe(true);
      expect(wager.isTerminal()).toBe(true);
      expect(wager.processedAt).toBe(to === "PROCESSED" ? at + 1 : undefined);
      expect(wager.failureCode).toBe(to === "REJECTED" ? "REVERSAL_INSUFFICIENT_FUNDS"
        : to === "FAILED" ? "PERMANENT_PROCESSING_FAILURE" : undefined);

      const snapshot = wager.toSnapshot();
      for (const change of [
        () => wager.markPendingReference(),
        () => wager.markProcessed("bet", at + 2),
        () => wager.reject("INSUFFICIENT_FUNDS", at + 2),
        () => wager.fail("PERMANENT_PROCESSING_FAILURE", at + 2, permanent),
      ]) {
        expect(change).toThrow(InvalidTransactionStateError);
        expect(wager.toSnapshot()).toEqual(snapshot);
      }
      expect(WagerTransaction.rehydrate(snapshot).toSnapshot()).toEqual(snapshot);
    });
  }
}

test("separates business rejection from confirmed permanent failure at runtime", () => {
  const wager = WagerTransaction.create(external("BET", "t"));
  for (const [reject, fail] of [
    ["PERMANENT_PROCESSING_FAILURE", "INSUFFICIENT_FUNDS"],
    ["INVALID_MONEY", "INFRASTRUCTURE_UNAVAILABLE"],
    ["INFRASTRUCTURE_UNAVAILABLE", "COMMIT_UNKNOWN"],
  ]) {
    expect(() => wager.reject(reject as never, at)).toThrow();
    expect(() => wager.fail(fail as never, at, permanent)).toThrow();
  }
  for (const precondition of [
    undefined,
    { ...permanent, permanent: false },
    { ...permanent, noFinancialEffect: false },
    { ...permanent, durableRecordingPossible: false },
  ]) {
    expect(() => wager.fail("PERMANENT_PROCESSING_FAILURE", at, precondition as typeof permanent)).toThrow();
  }
  expect(wager.status).toBe("PENDING");
  wager.reject("INSUFFICIENT_FUNDS", at);
  expect(wager.failureCode).toBe("INSUFFICIENT_FUNDS");
});

test("restores historical reference facts and pendency without repeating eligibility or transitions", () => {
  const wager = WagerTransaction.create(external("REFUND", "t", "ext-bet"));
  wager.markPendingReference();
  const pendency = wager.toSnapshot();
  const rehydrated = WagerTransaction.rehydrate(pendency);
  expect(rehydrated.toSnapshot()).toEqual(pendency);
  expect(() => rehydrated.markPendingReference()).toThrow(InvalidTransactionStateError);
  rehydrated.reject("REFERENCE_TERMINAL_INVALID", at + 1);
  const snapshot = { ...rehydrated.toSnapshot(), referenceTransactionId: "bet" };
  expect(WagerTransaction.rehydrate(snapshot).toSnapshot()).toEqual(snapshot);
  expect(wager.status).toBe("PENDING_REFERENCE");

  const selfReference = WagerTransaction.create(external("REFUND", "self", "ext-self"));
  selfReference.reject("SELF_REFERENCE", at + 1);
  expect(WagerTransaction.rehydrate(selfReference.toSnapshot()).failureCode).toBe("SELF_REFERENCE");
});

test("rejects structurally impossible historical snapshots without rewriting them", () => {
  const snapshot = processed(WagerTransaction.create(external("WIN", "t", "ext-bet")), "bet").toSnapshot();
  for (const change of [
    { processedAt: undefined },
    { failureCode: "INSUFFICIENT_FUNDS" },
    { referenceTransactionId: undefined },
    { referenceTransactionId: "t" },
    { status: "OTHER" },
    { status: "FAILED", processedAt: undefined, failureCode: "INFRASTRUCTURE_UNAVAILABLE" },
    { status: "REJECTED", processedAt: undefined, failureCode: "PERMANENT_PROCESSING_FAILURE" },
  ]) {
    expect(() => WagerTransaction.rehydrate({ ...snapshot, ...change } as WagerTransactionSnapshot)).toThrow();
  }
});
