import { expect, test } from "bun:test";
import { FinancialTransactionError } from "../../src/financial/application/operation-recovery";
import { InboxConsumer } from "../../src/messaging/application/inbox-consumer";
import type { InboxIdentity, InboxUnitOfWork } from "../../src/messaging/application/inbox-persistence";
import { decodeWagerDelivery } from "../../src/messaging/application/wager-delivery";

const body = '{"messageId":"msg-123","type":"WagerTransactionRequested","occurredAt":"2026-07-29T15:00:00.000Z","data":{"providerId":"provider-a","externalTransactionId":"transaction-123","idempotencyKey":"key","playerId":"player-1","walletId":"wallet-1","roundId":"round-1","gameId":"game-1","kind":"WIN","money":{"amount":"1.00","currency":"BRL"}}}';
const delivery = decodeWagerDelivery(body);
const invoke = (unit: InboxUnitOfWork) => new InboxConsumer(unit, { runInUnitOfWork: async () => {
  throw new Error("financial operation must not run");
} }).consume(delivery, performance.now() + 30_000, new AbortController().signal);

test("generic uncertainty resolves exact inbox before any new reservation", async () => {
  let runs = 0;
  const order: string[] = [];
  const unit: InboxUnitOfWork = {
    async run(work) {
      runs++;
      if (runs === 1) { order.push("unknown"); throw new Error("response lost"); }
      return work({ inbox: {
        async find(identity: InboxIdentity) {
          order.push("find");
          return { ...identity, payloadHash: delivery.transportHash, hashVersion: 1, disposition: "ACK",
            outcomeCode: "PROCESSED", processedAt: 1 };
        },
        async reserve() { order.push("reserve"); throw new Error("unexpected reservation"); },
      } } as never);
    },
  };
  expect(await invoke(unit)).toBe("ACK");
  expect(order).toEqual(["unknown", "find"]);
});

test("failed exact inbox recovery never starts another reservation", async () => {
  let runs = 0;
  const unit: InboxUnitOfWork = { async run() {
    if (++runs === 1) throw new Error("unknown transaction");
    throw new FinancialTransactionError("rolled-back", new Error("lookup failed"));
  } };
  expect(await invoke(unit)).toBe("RETRY");
  expect(runs).toBe(2);
});

test("confirmed unexpected rollback does not start another financial attempt", async () => {
  let runs = 0;
  const unit: InboxUnitOfWork = { async run() {
    runs++;
    throw new FinancialTransactionError("rolled-back", Object.assign(new Error("constraint"), { code: "23514" }));
  } };
  expect(await invoke(unit)).toBe("RETRY");
  expect(runs).toBe(1);
});
