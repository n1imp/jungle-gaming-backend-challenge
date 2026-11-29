import type { MoneyProps } from "../domain/money";
import type { BusinessFailureCode, ExternalTransactionProps } from "../domain/wager-transaction";
import type { LedgerDirection, WalletEffect } from "../domain/wallet";
import { isBusinessId } from "./wager-command";

type ExternalKind = ExternalTransactionProps["kind"];
type WagerData = Readonly<{ transactionId: string; playerId: string }>;
type ExternalData = WagerData & Readonly<{
  origin: "EXTERNAL";
  providerId: string;
  externalTransactionId: string;
  roundId: string;
  gameId: string;
  referenceExternalTransactionId?: string;
}>;
type ProcessedData = WagerData & Readonly<{ status: "PROCESSED"; walletId: string; money: MoneyProps }> & (
  | (ExternalData & Readonly<{ kind: ExternalKind }>)
  | Readonly<{ origin: "INTERNAL_OPENING"; kind: "OPENING" }>
);
type RejectedData = ExternalData & Readonly<{
  status: "REJECTED"; kind: ExternalKind; requestedWalletId: string;
  resolvedWalletId?: string; failureCode: BusinessFailureCode;
}>;
type PendingData = ExternalData & Readonly<{
  status: "PENDING_REFERENCE"; kind: Exclude<ExternalKind, "BET">;
  requestedWalletId: string; referenceExternalTransactionId: string; money: MoneyProps;
}>;
type BalanceData = Readonly<{
  walletId: string;
  transactionId: string;
  direction: LedgerDirection;
  money: MoneyProps;
  balanceBefore: MoneyProps;
  balanceAfter: MoneyProps;
  walletVersion: number;
}>;

type EventData = {
  WagerTransactionProcessed: ProcessedData;
  WagerTransactionRejected: RejectedData;
  WagerTransactionPendingReference: PendingData;
  WalletBalanceChanged: BalanceData;
};

type EnvelopeIds = Readonly<{ eventId: string; aggregateId: string; correlationId: string; causationId?: string }>;

export interface IntegrationEvent<Type extends string, Data> extends EnvelopeIds {
  readonly eventType: Type;
  readonly occurredAt: string;
  readonly version: 1;
  readonly data: Data;
}

type FinancialEvent<Type extends keyof EventData> = IntegrationEvent<Type, EventData[Type]>;
export type WagerTransactionProcessed = FinancialEvent<"WagerTransactionProcessed">;
export type WagerTransactionRejected = FinancialEvent<"WagerTransactionRejected">;
export type WagerTransactionPendingReference = FinancialEvent<"WagerTransactionPendingReference">;
export type WalletBalanceChanged = FinancialEvent<"WalletBalanceChanged">;

export function integrationEvent<Type extends keyof EventData>(
  eventType: Type, data: EventData[Type], { eventId, aggregateId, correlationId, causationId }: EnvelopeIds, instant: number,
): FinancialEvent<Type> {
  if (![eventId, aggregateId, correlationId, ...(causationId === undefined ? [] : [causationId])].every(isBusinessId)) {
    throw new RangeError("Invalid event identifier");
  }
  const occurredAt = new Date(instant).toISOString();
  if (!Number.isSafeInteger(instant) || !/^[0-9]{4}-/.test(occurredAt)) {
    throw new RangeError("Event instant outside v1 timestamp format");
  }
  // v1 payloads contain only scalar fields and MoneyProps values.
  const immutableData = Object.freeze(Object.fromEntries(Object.entries(data).map(([key, value]) => [
    key, typeof value === "object" ? Object.freeze({ ...value }) : value,
  ]))) as EventData[Type];
  return Object.freeze({
    eventType, eventId, aggregateId, correlationId, ...(causationId === undefined ? {} : { causationId }), occurredAt,
    version: 1, data: immutableData,
  });
}

export function balanceChangedData(transactionId: string, effect: WalletEffect): BalanceData {
  return {
    walletId: effect.walletId, transactionId, direction: effect.direction, money: effect.amount.toJSON(),
    balanceBefore: effect.balanceBefore.toJSON(), balanceAfter: effect.balanceAfter.toJSON(), walletVersion: effect.walletVersion,
  };
}
