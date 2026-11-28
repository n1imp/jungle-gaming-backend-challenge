import { expect, test } from "bun:test";
import { Money } from "../../src/financial/domain/money";
import { ReferencePolicy } from "../../src/financial/domain/reference-policy";
import { WagerTransaction, type ExternalTransactionProps } from "../../src/financial/domain/wager-transaction";
import { at, brl, external, processed } from "./wager-fixtures";

const candidate = (kind: ExternalTransactionProps["kind"] = "WIN", ref = "ext-bet") =>
  WagerTransaction.create(external(kind, "candidate", ref));
const bet = () => processed(WagerTransaction.create(external("BET", "bet")));

test("supports omitted optional references and awaits missing scoped identities", () => {
  expect(ReferencePolicy.evaluate(WagerTransaction.create(external("WIN", "win"))))
    .toEqual({ outcome: "eligible" });

  const tx = candidate();
  const wantBet = external("BET", "bet");
  for (const target of [
    undefined,
    processed(WagerTransaction.create({
      ...wantBet, origin: { ...wantBet.origin, providerId: "other-provider" },
    })),
    processed(WagerTransaction.create(external("BET", "unrelated"))),
  ]) {
    expect(ReferencePolicy.evaluate(tx, target)).toEqual({ outcome: "pending" });
    expect(ReferencePolicy.evaluate(tx, target, { expired: true, processedBeforeDeadline: false }))
      .toEqual({ outcome: "rejected", code: "REFERENCE_NOT_FOUND" });
  }
});

test("rejects self-reference without a lookup result", () => {
  expect(ReferencePolicy.evaluate(candidate("WIN", "ext-candidate")))
    .toEqual({ outcome: "rejected", code: "SELF_REFERENCE" });
});

test("only permits the approved target graph for each reference-bearing kind", () => {
  const opening = processed(WagerTransaction.createOpening({
    id: "opening", playerId: "p1", walletId: "w1", createdAt: at, money: brl("25.00"),
  }));
  expect(ReferencePolicy.evaluate(candidate("ROLLBACK", "ext-opening"), opening))
    .toEqual({ outcome: "rejected", code: "REFERENCE_KIND_MISMATCH" });

  for (const source of ["WIN", "LOSS", "REFUND", "ROLLBACK"] as const) {
    for (const kind of ["BET", "WIN", "LOSS", "REFUND", "ROLLBACK"] as const) {
      const requires = kind === "REFUND" || kind === "ROLLBACK";
      const target = processed(WagerTransaction.create(external(kind, "target", requires ? "ext-original" : undefined)),
        requires ? "original" : undefined);
      const result = ReferencePolicy.evaluate(candidate(source, "ext-target"), target);
      const allowed = kind === "BET" || (source === "ROLLBACK" && (kind === "WIN" || kind === "REFUND"));
      expect(result).toEqual(allowed
        ? { outcome: "eligible", referenceTransactionId: "target" }
        : { outcome: "rejected", code: "REFERENCE_KIND_MISMATCH" });
    }
  }
});

test("checks player, wallet, currency and round while permitting different games", () => {
  const props = external("BET", "bet");
  for (const change of [
    { playerId: "other-player" },
    { walletId: "other-wallet" },
    { money: Money.from({ amount: "25.00", currency: "USD" }) },
    { origin: { ...props.origin, roundId: "other-round" } },
  ]) {
    const target = processed(WagerTransaction.create({ ...props, ...change }));
    expect(ReferencePolicy.evaluate(candidate(), target)).toEqual({ outcome: "rejected", code: "REFERENCE_SCOPE_MISMATCH" });
  }
  const differentGame = processed(WagerTransaction.create({
    ...props, origin: { ...props.origin, gameId: "other-game" },
  }));
  expect(ReferencePolicy.evaluate(candidate(), differentGame)).toEqual({ outcome: "eligible", referenceTransactionId: "bet" });
});

test("decides from supplied status and timing facts without calculating a deadline", () => {
  const tx = candidate();
  const inFlight = WagerTransaction.create(external("BET", "bet"));
  const late = { expired: true, processedBeforeDeadline: false } as const;
  expect(ReferencePolicy.evaluate(tx, inFlight)).toEqual({ outcome: "pending" });
  expect(ReferencePolicy.evaluate(tx, inFlight, late))
    .toEqual({ outcome: "rejected", code: "REFERENCE_NOT_PROCESSED_TIMEOUT" });
  expect(ReferencePolicy.evaluate(tx, bet(), late))
    .toEqual({ outcome: "rejected", code: "REFERENCE_NOT_PROCESSED_TIMEOUT" });
  expect(ReferencePolicy.evaluate(tx, bet(), { expired: true, processedBeforeDeadline: true }))
    .toEqual({ outcome: "eligible", referenceTransactionId: "bet" });

  const rejected = WagerTransaction.create(external("BET", "bet"));
  rejected.reject("INSUFFICIENT_FUNDS", at);
  const failed = WagerTransaction.create(external("BET", "bet"));
  failed.fail("PERMANENT_PROCESSING_FAILURE", at, {
    permanent: true, noFinancialEffect: true, durableRecordingPossible: true,
  });
  for (const target of [rejected, failed]) {
    expect(ReferencePolicy.evaluate(tx, target)).toEqual({ outcome: "rejected", code: "REFERENCE_TERMINAL_INVALID" });
    expect(ReferencePolicy.evaluate(tx, target, late))
      .toEqual({ outcome: "rejected", code: "REFERENCE_TERMINAL_INVALID" });
  }
  expect(tx.status).toBe("PENDING");
  expect(inFlight.status).toBe("PENDING");
});
