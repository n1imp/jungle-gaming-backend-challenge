import { expect, test } from "bun:test";
import { validateWagerCommand } from "../../src/financial/application/wager-command";

const bet = {
  providerId: "provider-7", externalTransactionId: "tx-bet-001", playerId: "player-42",
  walletId: "wallet-9", roundId: "round-88", gameId: "game-3", kind: "BET",
  money: { amount: "25.00", currency: "BRL" }, idempotencyKey: "key-1",
};

test("matches C3 v1 BET, REFUND and amount-mutation vectors", () => {
  const { canonicalJson, payloadHash, hashVersion } = validateWagerCommand(bet);
  expect(canonicalJson).toBe('{"externalTransactionId":"tx-bet-001","gameId":"game-3","kind":"BET","money":{"amount":"25.00","currency":"BRL"},"playerId":"player-42","providerId":"provider-7","roundId":"round-88","walletId":"wallet-9"}');
  expect(hashVersion).toBe(1);
  expect(payloadHash).toBe("66df488795c2f46bb70e32f278061943c0169f15b44ff26b735ef2c5a5b0c3b4");
  expect(validateWagerCommand({
    ...bet, kind: "REFUND", externalTransactionId: "tx-refund-002", referenceExternalTransactionId: "tx-bet-001",
  }).payloadHash).toBe("e3050f0c7e8ac0da581501c1ae0200feb350975e61688544c77b4072b4e3757f");
  expect(validateWagerCommand({ ...bet, money: { ...bet.money, amount: "26.00" } }).payloadHash)
    .toBe("950e29973eb6670d1c795b52591abbe6f08f11730163ce570a1120b446e6e458");
});

test("excludes metadata and order while preserving business spelling and identity bytes", () => {
  const reordered = Object.fromEntries(Object.entries(bet).reverse());
  expect(validateWagerCommand({
    ...reordered, idempotencyKey: "key-2~", money: { currency: "BRL", amount: "25.00" },
  }, { correlationId: "corr-1", causationId: "msg-1" }).payloadHash).toBe(validateWagerCommand(bet).payloadHash);
  const hashes = [
    bet, { ...bet, providerId: "Provider-7" }, { ...bet, providerId: "other-provider" },
    { ...bet, playerId: "Å" }, { ...bet, playerId: "Å" }, { ...bet, walletId: "other" },
    { ...bet, roundId: "other" }, { ...bet, gameId: "other" }, { ...bet, externalTransactionId: "other" },
    { ...bet, kind: "WIN" }, { ...bet, kind: "WIN", referenceExternalTransactionId: "ref-1" },
    { ...bet, kind: "WIN", referenceExternalTransactionId: "ref-2" },
  ].map(input => validateWagerCommand(input).payloadHash);
  expect(new Set(hashes).size).toBe(hashes.length);
  expect(validateWagerCommand({ ...bet, playerId: "é".repeat(64), idempotencyKey: "A".repeat(128) }).playerId)
    .toBe("é".repeat(64));
});

test.each([
  { extra: true }, { kind: "OPENING" }, { referenceExternalTransactionId: null },
  { referenceExternalTransactionId: undefined }, { referenceExternalTransactionId: "referenced" },
  { kind: "REFUND" }, { kind: "ROLLBACK" }, { kind: "WIN", referenceExternalTransactionId: "" },
  { money: { amount: 25, currency: "BRL" } }, { money: { amount: "25.00", currency: "USD" } },
  { money: { amount: "25.00", currency: "BRL", extra: true } },
  { money: { amount: "0.00", currency: "BRL" } }, { money: { amount: "01.00", currency: "BRL" } },
  { money: { amount: "25.000", currency: "BRL" } }, { money: { amount: "25.00\n", currency: "BRL" } },
  { money: { amount: "1000000000000000000.00", currency: "BRL" } },
  { money: { amount: "-1.00", currency: "BRL" } }, { playerId: "é".repeat(65) },
  { playerId: "\ud800" }, { walletId: "A\n" }, { roundId: "has space" }, { externalTransactionId: "n\u0000ul" },
  { idempotencyKey: "é" }, { idempotencyKey: "~first" }, { idempotencyKey: "X".repeat(129) },
  { gameId: undefined }, { externalTransactionId: 5 },
])("rejects malformed fields %j before hashing", (patch) => {
  expect(() => validateWagerCommand({ ...bet, ...patch })).toThrow();
});

test("allows zero LOSS and the maximum exact positive amount", () => {
  expect(validateWagerCommand({ ...bet, kind: "LOSS", money: { ...bet.money, amount: "0.00" } }).money.toString())
    .toBe("0.00");
  expect(validateWagerCommand({ ...bet, money: { ...bet.money, amount: "999999999999999999.99" } }).money.toString())
    .toBe("999999999999999999.99");
});
