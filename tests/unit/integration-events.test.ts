import { expect, test } from "bun:test";
import { integrationEvent, type WagerTransactionPendingReference, type WalletBalanceChanged } from "../../src/financial/application/integration-events";

test("serializes a readonly H pending-reference envelope with canonical UTC milliseconds", () => {
  const event: WagerTransactionPendingReference = integrationEvent("WagerTransactionPendingReference", {
    transactionId: "tx-pending", origin: "EXTERNAL", status: "PENDING_REFERENCE", kind: "REFUND",
    providerId: "provider-a", externalTransactionId: "transaction-789", referenceExternalTransactionId: "transaction-bet-1",
    playerId: "player-1", requestedWalletId: "wallet-1", roundId: "round-987", gameId: "fortune-chimp",
    money: { amount: "25.00", currency: "BRL" },
  }, { eventId: "evt-pending-1", aggregateId: "tx-pending", correlationId: "corr-123", causationId: "tx-pending" }, 1795878000000);
  expect(JSON.parse(JSON.stringify(event))).toEqual({
    eventId: "evt-pending-1", eventType: "WagerTransactionPendingReference", aggregateId: "tx-pending",
    correlationId: "corr-123", causationId: "tx-pending", occurredAt: "2026-11-28T15:00:00.000Z", version: 1,
    data: { transactionId: "tx-pending", origin: "EXTERNAL", status: "PENDING_REFERENCE", kind: "REFUND",
      providerId: "provider-a", externalTransactionId: "transaction-789", referenceExternalTransactionId: "transaction-bet-1",
      playerId: "player-1", requestedWalletId: "wallet-1", roundId: "round-987", gameId: "fortune-chimp",
      money: { amount: "25.00", currency: "BRL" } },
  });
  expect(Object.isFrozen(event)).toBeTrue();
  expect(Object.isFrozen(event.data)).toBeTrue();
  expect(Object.isFrozen(event.data.money)).toBeTrue();
});

test("wallet balance v1 omits absent optional causation and excludes non-v1 instants", () => {
  const data = {
    walletId: "wallet-1", transactionId: "tx-1", direction: "DEBIT" as const, walletVersion: 2,
    money: { amount: "25.00", currency: "BRL" }, balanceBefore: { amount: "1000.00", currency: "BRL" },
    balanceAfter: { amount: "975.00", currency: "BRL" },
  };
  const ids = { eventId: "evt-1", aggregateId: "wallet-1", correlationId: "corr-1" };
  const event: WalletBalanceChanged = integrationEvent("WalletBalanceChanged", data, ids, 0);
  expect(event).toEqual({ ...ids, eventType: "WalletBalanceChanged", occurredAt: "1970-01-01T00:00:00.000Z", version: 1, data });
  expect(Object.hasOwn(event, "causationId")).toBeFalse();
  expect(() => integrationEvent("WalletBalanceChanged", data, ids, 253402300800000)).toThrow(RangeError);
});

test("opening Processed and unresolved Rejected carry only their H v1 fields", () => {
  const ids = { eventId: "evt-123", correlationId: "corr-123", aggregateId: "wallet-1", causationId: "tx-123" };
  const opening = integrationEvent("WagerTransactionProcessed", {
    transactionId: "tx-123", playerId: "player-1", walletId: "wallet-1",
    origin: "INTERNAL_OPENING", kind: "OPENING", status: "PROCESSED", money: { amount: "25.00", currency: "BRL" },
  }, ids, 1795878000000);
  const envelope = { ...ids, occurredAt: "2026-11-28T15:00:00.000Z", version: 1 };
  expect(JSON.parse(JSON.stringify(opening))).toEqual({
    ...envelope, eventType: "WagerTransactionProcessed",
    data: { transactionId: "tx-123", playerId: "player-1", walletId: "wallet-1",
      origin: "INTERNAL_OPENING", kind: "OPENING", status: "PROCESSED", money: { amount: "25.00", currency: "BRL" } },
  });

  const rejected = integrationEvent("WagerTransactionRejected", {
    transactionId: "tx-123", origin: "EXTERNAL", status: "REJECTED", kind: "BET", failureCode: "WALLET_NOT_FOUND",
    playerId: "player-1", requestedWalletId: "missing", providerId: "provider-a",
    externalTransactionId: "bet-1", roundId: "round-1", gameId: "game-1",
  }, { ...ids, aggregateId: "tx-123" }, 1795878000000);
  expect(JSON.parse(JSON.stringify(rejected))).toEqual({
    ...envelope, aggregateId: "tx-123", eventType: "WagerTransactionRejected",
    data: { transactionId: "tx-123", origin: "EXTERNAL", status: "REJECTED", kind: "BET", failureCode: "WALLET_NOT_FOUND",
      playerId: "player-1", requestedWalletId: "missing", providerId: "provider-a",
      externalTransactionId: "bet-1", roundId: "round-1", gameId: "game-1" },
  });
});
