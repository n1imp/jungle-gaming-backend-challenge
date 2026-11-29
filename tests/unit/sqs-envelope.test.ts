import { expect, test } from "bun:test";
import { decodeWagerDelivery, InvalidWagerDelivery } from "../../src/messaging/application/wager-delivery";

const original = '{"messageId":"msg-123","type":"WagerTransactionRequested","occurredAt":"2026-07-29T15:00:00.000Z","data":{"providerId":"provider-a","externalTransactionId":"transaction-123","idempotencyKey":"provider-a:transaction-123","playerId":"0192f28f-5dc0-7d58-bdb2-814ad6a0f4a1","walletId":"0192f291-27dd-7d3f-8071-5f8685deef37","roundId":"round-987","gameId":"fortune-chimp","kind":"BET","money":{"amount":"25.00","currency":"BRL"}}}';
const reordered = original.replace('"messageId":"msg-123","type":"WagerTransactionRequested"',
  '"type":"WagerTransactionRequested","messageId":"msg-123"');

test("decodes the documented raw bodies and produces separate M3/C3 vectors", () => {
  const one = decodeWagerDelivery(original);
  const two = decodeWagerDelivery(reordered);
  expect(one).toMatchObject({
    messageId: "msg-123", hashVersion: 1,
    transportHash: "473b88713ddb25d370dca55b16845d84228009bfa5a781ef3c579067a6bdef9d",
  });
  expect(two.transportHash).toBe("d1817fd13938f7bb09f4f34567f2b059b17a3e0b1875b9a1706037ea524199b9");
  for (const value of [one, two]) {
    expect(value.command.payloadHash).toBe("629836932b79106b99523d06a1e7fa80689b0ea1e1c47aa3f0a5a2c87d0c4344");
    expect(value.command.idempotencyKey).toBe("provider-a:transaction-123");
  }
  const another = { ...JSON.parse(original), data: {
    providerId: "provider-7", externalTransactionId: "tx-bet-001", idempotencyKey: "key-7",
    playerId: "player-42", walletId: "wallet-9", roundId: "round-88", gameId: "game-3",
    kind: "BET", money: { amount: "25.00", currency: "BRL" },
  } };
  expect(decodeWagerDelivery(JSON.stringify(another)).command.payloadHash)
    .toBe("66df488795c2f46bb70e32f278061943c0169f15b44ff26b735ef2c5a5b0c3b4");
});

test("applies the 16 KiB boundary in bytes without lossy surrogate conversion", () => {
  const unicode = original.replace("msg-123", "a𐐀");
  const full = unicode + " ".repeat(16_384 - Buffer.byteLength(unicode));
  expect(decodeWagerDelivery(full).messageId).toBe("a𐐀");
  expect(() => decodeWagerDelivery(full + " ")).toThrow(InvalidWagerDelivery);
  expect(() => decodeWagerDelivery(original.replace("msg-123", "a\ud800"))).toThrow(InvalidWagerDelivery);
});

test("enforces exact shape, strict JSON, data idempotency and Gregorian UTC", () => {
  expect(decodeWagerDelivery(original.replace("2026-07-29", "2000-02-29")).messageId).toBe("msg-123");
  for (const input of [
    "\ufeff" + original, original + "{}", original.replace("msg-123", "a\\u0000"),
    original.replace('"messageId":', '"extra":1,"messageId":'),
    original.replace('"messageId":', '"messageId":"dup","messageId":'),
    original.replace('"amount":', '"amount":"1.00","amount":'),
    original.replace('"kind":"BET"', '"kind":"OPENING"'),
    original.replace('"idempotencyKey":"provider-a:transaction-123",', ""),
    original.replace("2026-07-29", "1900-02-29"),
    original.replace("15:00:00", "24:00:00"), original.replace("15:00:00", "15:00:60"),
    original.replace(".000Z", ".000+00:00"), original.replace(".000Z", ".000Z\\n"),
  ]) expect(() => decodeWagerDelivery(input)).toThrow(InvalidWagerDelivery);
});
