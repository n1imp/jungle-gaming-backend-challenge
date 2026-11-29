import { createHash, randomUUID } from "node:crypto";
import { isBusinessId, validateWagerCommand } from "../../financial/application/wager-command";
import { parseJsonObject } from "../../shared/infrastructure/wire/strict-json";

export const wagerConsumerName = "wager-transaction-requested-v1";

export class InvalidWagerDelivery extends Error {
  constructor() {
    super("Invalid WagerTransactionRequested delivery");
  }
}

export function messageDigest(bytes: Uint8Array | string): string {
  return createHash("sha256").update(bytes).digest("hex");
}

export function walletMessageGroup(walletId: string): string {
  return "wallet:" + messageDigest(walletId);
}

export function decodeWagerDelivery(body: string) {
  if (body.length > 16_384 || /[\uD800-\uDFFF]/u.test(body) || Buffer.byteLength(body, "utf8") > 16_384) {
    throw new InvalidWagerDelivery();
  }
  const bytes = Buffer.from(body, "utf8");
  const transportHash = messageDigest(bytes);
  try {
    const envelope = parseJsonObject(bytes);
    const { messageId, type, occurredAt, data } = envelope;
    if (Object.keys(envelope).length !== 4 || !isBusinessId(messageId) || type !== "WagerTransactionRequested" ||
        typeof occurredAt !== "string" || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z(?![\s\S])/.test(occurredAt) ||
        new Date(occurredAt).toISOString() !== occurredAt) {
      throw new InvalidWagerDelivery();
    }
    return { messageId, transportHash, hashVersion: 1 as const, command: validateWagerCommand(data, { correlationId: randomUUID(), causationId: messageId }) };
  } catch {
    throw new InvalidWagerDelivery();
  }
}

export type WagerDelivery = ReturnType<typeof decodeWagerDelivery>;
