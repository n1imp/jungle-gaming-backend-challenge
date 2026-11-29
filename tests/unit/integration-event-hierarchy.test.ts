import { expect, test } from "bun:test";
import * as events from "../../src/financial/application/integration-events";

const ids = { eventId: "event-1", aggregateId: "wallet-1", correlationId: "correlation-1" };
const instant = Date.UTC(2026, 10, 28, 15, 0, 0, 123);
const money = { amount: "1.00", currency: "BRL" };
const wager = { transactionId: "transaction-1", playerId: "player-1" };
const external = {
  ...wager, origin: "EXTERNAL" as const, providerId: "provider-1", externalTransactionId: "external-1",
  roundId: "round-1", gameId: "game-1",
};
const processed = {
  ...wager, origin: "INTERNAL_OPENING", kind: "OPENING", status: "PROCESSED", walletId: "wallet-1", money,
} as const;
const rejected = {
  ...external, status: "REJECTED", kind: "BET", requestedWalletId: "missing-wallet", failureCode: "WALLET_NOT_FOUND",
} as const;
const pending = {
  ...external, status: "PENDING_REFERENCE", kind: "REFUND", requestedWalletId: "wallet-1",
  referenceExternalTransactionId: "referenced-wager", money,
} as const;
const changed = {
  transactionId: wager.transactionId, walletId: "wallet-1", direction: "CREDIT", walletVersion: 2,
  money, balanceBefore: { amount: "2.00", currency: "BRL" }, balanceAfter: { amount: "3.00", currency: "BRL" },
} as const;
const rejectedIds = { ...ids, aggregateId: wager.transactionId };
const pendingIds = { ...ids, aggregateId: wager.transactionId, causationId: "cause-1" };

test.each([
  ["WagerTransactionProcessed", processed, ids, () => events.integrationEvent("WagerTransactionProcessed", processed, ids, instant)],
  ["WagerTransactionRejected", rejected, rejectedIds,
    () => events.integrationEvent("WagerTransactionRejected", rejected, rejectedIds, instant)],
  ["WagerTransactionPendingReference", pending, pendingIds,
    () => events.integrationEvent("WagerTransactionPendingReference", pending, pendingIds, instant)],
  ["WalletBalanceChanged", changed, ids, () => events.integrationEvent("WalletBalanceChanged", changed, ids, instant)],
] as const)("%s is a concrete immutable event with the exact H v1 JSON envelope", (type, data, envelope, create) => {
  const event = create();
  expect(JSON.parse(JSON.stringify(event))).toStrictEqual({
    ...envelope, eventType: type, occurredAt: "2026-11-28T15:00:00.123Z", version: 1, data,
  });
  expect(Object.isFrozen(event)).toBeTrue();
  expect(Object.isFrozen(event.data)).toBeTrue();
  for (const value of Object.values(event.data)) {
    if (typeof value === "object") expect(Object.isFrozen(value)).toBeTrue();
  }
  expect(typeof events.IntegrationEvent).toBe("function");
  expect(event).toBeInstanceOf(events.IntegrationEvent);
  expect(Object.getPrototypeOf(event)).toBe(events[type].prototype);
  expect(Object.hasOwn(event, "causationId")).toBe("causationId" in envelope);
});
