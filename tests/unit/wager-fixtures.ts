import { Money } from "../../src/financial/domain/money";
import {
  WagerTransaction,
  type ExternalTransactionProps,
} from "../../src/financial/domain/wager-transaction";

export const at = 1700000000000;
export const brl = (amount: string) => Money.from({ amount, currency: "BRL" });

export function external(
  kind: ExternalTransactionProps["kind"],
  id: string,
  referenceExternalTransactionId?: string,
  money = brl("25.00"),
): ExternalTransactionProps {
  return {
    id, walletId: "w1", playerId: "p1", createdAt: at, kind, money,
    origin: {
      type: "EXTERNAL", providerId: "provider", externalTransactionId: `ext-${id}`,
      roundId: "round", gameId: "game", idempotencyKey: `key-${id}`, payloadHash: "a".repeat(64),
      referenceExternalTransactionId,
    },
  };
}

export function processed(tx: WagerTransaction, referenceId?: string): WagerTransaction {
  tx.markProcessed(referenceId, at + 1);
  return tx;
}
