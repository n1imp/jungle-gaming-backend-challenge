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

export abstract class IntegrationEvent<Type extends string, Data extends object> implements EnvelopeIds {
  declare readonly eventType: Type;
  declare readonly eventId: string;
  declare readonly aggregateId: string;
  declare readonly correlationId: string;
  declare readonly causationId?: string;
  declare readonly occurredAt: string;
  declare readonly version: 1;
  declare readonly data: Data;

  protected constructor(
    eventType: Type, data: Data, { eventId, aggregateId, correlationId, causationId }: EnvelopeIds, instant: number,
  ) {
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
    ])));
    Object.freeze(Object.assign(this, {
      eventType, eventId, aggregateId, correlationId, ...(causationId === undefined ? {} : { causationId }), occurredAt,
      version: 1, data: immutableData,
    }));
  }
}

type FinancialEvent<Type extends keyof EventData> = IntegrationEvent<Type, EventData[Type]>;

export class WagerTransactionProcessed extends IntegrationEvent<"WagerTransactionProcessed", ProcessedData> {
  constructor(data: ProcessedData, ids: EnvelopeIds, instant: number) {
    super("WagerTransactionProcessed", data, ids, instant);
  }
}

export class WagerTransactionRejected extends IntegrationEvent<"WagerTransactionRejected", RejectedData> {
  constructor(data: RejectedData, ids: EnvelopeIds, instant: number) {
    super("WagerTransactionRejected", data, ids, instant);
  }
}

export class WagerTransactionPendingReference extends IntegrationEvent<"WagerTransactionPendingReference", PendingData> {
  constructor(data: PendingData, ids: EnvelopeIds, instant: number) {
    super("WagerTransactionPendingReference", data, ids, instant);
  }
}

export class WalletBalanceChanged extends IntegrationEvent<"WalletBalanceChanged", BalanceData> {
  constructor(data: BalanceData, ids: EnvelopeIds, instant: number) {
    super("WalletBalanceChanged", data, ids, instant);
  }
}

const eventClasses: {
  [Type in keyof EventData]: new (data: EventData[Type], ids: EnvelopeIds, instant: number) => FinancialEvent<Type>;
} = { WagerTransactionProcessed, WagerTransactionRejected, WagerTransactionPendingReference, WalletBalanceChanged };

export function integrationEvent<Type extends keyof EventData>(
  eventType: Type, data: EventData[Type], ids: EnvelopeIds, instant: number,
): FinancialEvent<Type> {
  return new eventClasses[eventType](data, ids, instant);
}

export function balanceChangedData(transactionId: string, effect: WalletEffect): BalanceData {
  return {
    walletId: effect.walletId, transactionId, direction: effect.direction, money: effect.amount.toJSON(),
    balanceBefore: effect.balanceBefore.toJSON(), balanceAfter: effect.balanceAfter.toJSON(), walletVersion: effect.walletVersion,
  };
}
