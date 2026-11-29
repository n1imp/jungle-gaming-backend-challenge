import { expect, test } from "bun:test";
import { decodeWagerDelivery } from "../../src/messaging/application/wager-delivery";

test("SQS metadata uses application messageId and a fresh correlation without changing hashes", () => {
  const body = '{"messageId":"msg-123","type":"WagerTransactionRequested","occurredAt":"2026-07-29T15:00:00.000Z","data":{"providerId":"provider-a","externalTransactionId":"transaction-123","idempotencyKey":"provider-a:transaction-123","playerId":"0192f28f-5dc0-7d58-bdb2-814ad6a0f4a1","walletId":"0192f291-27dd-7d3f-8071-5f8685deef37","roundId":"round-987","gameId":"fortune-chimp","kind":"BET","money":{"amount":"25.00","currency":"BRL"}}}';
  const first = decodeWagerDelivery(body);
  const second = decodeWagerDelivery(body);
  expect(first.command.causationId).toBe("msg-123");
  expect(first.command.correlationId).toMatch(/^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$/);
  expect(second.command.correlationId).not.toBe(first.command.correlationId);
  expect(first.transportHash).toBe("473b88713ddb25d370dca55b16845d84228009bfa5a781ef3c579067a6bdef9d");
  expect(first.command.payloadHash).toBe("629836932b79106b99523d06a1e7fa80689b0ea1e1c47aa3f0a5a2c87d0c4344");
});
