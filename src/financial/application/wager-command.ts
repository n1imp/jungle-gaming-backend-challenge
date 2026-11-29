import { createHash } from "node:crypto";
import { Money, type MoneyProps } from "../domain/money";
import { TransactionContractError, type ExternalTransactionProps } from "../domain/wager-transaction";

const kinds = ["BET", "WIN", "LOSS", "REFUND", "ROLLBACK"] as const;
type Kind = ExternalTransactionProps["kind"];
const fields = ["providerId", "externalTransactionId", "playerId", "walletId", "roundId", "gameId",
  "kind", "money", "referenceExternalTransactionId", "idempotencyKey"];

export type WagerMetadataInput = Readonly<{ correlationId?: string; causationId?: string }>;

type BusinessPayload = Readonly<{
  providerId: string;
  externalTransactionId: string;
  playerId: string;
  walletId: string;
  roundId: string;
  gameId: string;
  kind: Kind;
  money: MoneyProps;
  referenceExternalTransactionId?: string;
}>;

const validated = Symbol("validated wager");

export type ValidatedWagerCommand = Omit<BusinessPayload, "money"> & WagerMetadataInput & Readonly<{
  [validated]: true;
  money: Money;
  idempotencyKey: string;
  canonicalJson: string;
  payloadHash: string;
  hashVersion: 1;
}>;

function record(input: unknown, allowed: readonly string[]): Record<string, unknown> {
  if (typeof input !== "object" || input === null ||
      ![Object.prototype, null].includes(Object.getPrototypeOf(input))) {
    throw new TransactionContractError("INVALID_PAYLOAD");
  }
  const copy: Record<string, unknown> = Object.create(null);
  for (const field of Reflect.ownKeys(input)) {
    const descriptor = Object.getOwnPropertyDescriptor(input, field);
    if (typeof field !== "string" || !allowed.includes(field) || !descriptor?.enumerable || !("value" in descriptor)) {
      throw new TransactionContractError("INVALID_PAYLOAD");
    }
    copy[field] = descriptor.value;
  }
  return copy;
}

export function isBusinessId(value: unknown): value is string {
  return typeof value === "string" && /^[\p{L}\p{N}][\p{L}\p{N}._:-]*(?![\s\S])/u.test(value) &&
    Buffer.byteLength(value, "utf8") <= 128;
}

function requireId(value: unknown): string {
  if (!isBusinessId(value)) throw new TransactionContractError("INVALID_PAYLOAD");
  return value;
}

function optionalId(input: Record<string, unknown>, key: string): string | undefined {
  return Object.hasOwn(input, key) ? requireId(input[key]) : undefined;
}

function isKind(kind: unknown): kind is Kind {
  return kinds.some(candidate => candidate === kind);
}

type CanonicalField = string | Readonly<{ [key: string]: CanonicalField }>;

function serialize(field: CanonicalField): string {
  if (typeof field === "string") return JSON.stringify(field);
  return "{" + Object.keys(field).sort().map(key => JSON.stringify(key) + ":" + serialize(field[key])).join(",") + "}";
}

export function validateWagerCommand(input: unknown, metadata: unknown = {}): ValidatedWagerCommand {
  const fieldsByName = record(input, fields);
  const { kind, idempotencyKey } = fieldsByName;
  if (!isKind(kind)) throw new TransactionContractError("INVALID_KIND");
  if (typeof idempotencyKey !== "string" || !/^[a-zA-Z0-9][a-zA-Z0-9._~:-]{0,127}(?![\s\S])/.test(idempotencyKey)) {
    throw new TransactionContractError("INVALID_PAYLOAD");
  }

  const { amount, currency } = record(fieldsByName.money, ["amount", "currency"]);
  if (typeof amount !== "string" || currency !== "BRL") throw new TransactionContractError("INVALID_MONEY");
  const money = Money.from({ amount, currency });
  if (kind !== "LOSS" && !money.isPositive()) throw new TransactionContractError("INVALID_MONEY");

  const reference = optionalId(fieldsByName, "referenceExternalTransactionId");
  if ((kind === "REFUND" || kind === "ROLLBACK") && reference === undefined) {
    throw new TransactionContractError("REFERENCE_REQUIRED");
  }
  if (kind === "BET" && reference !== undefined) throw new TransactionContractError("REFERENCE_NOT_ALLOWED");

  const payload: BusinessPayload = {
    providerId: requireId(fieldsByName.providerId),
    externalTransactionId: requireId(fieldsByName.externalTransactionId),
    playerId: requireId(fieldsByName.playerId),
    walletId: requireId(fieldsByName.walletId),
    roundId: requireId(fieldsByName.roundId),
    gameId: requireId(fieldsByName.gameId),
    kind, money: money.toJSON(),
    ...(reference === undefined ? {} : { referenceExternalTransactionId: reference }),
  };
  const context = record(metadata, ["correlationId", "causationId"]);
  const correlationId = optionalId(context, "correlationId");
  const causationId = optionalId(context, "causationId");
  const canonicalJson = serialize(payload);

  return Object.freeze({
    [validated]: true as const, ...payload, money, idempotencyKey, canonicalJson, hashVersion: 1,
    payloadHash: createHash("sha256").update(canonicalJson, "utf8").digest("hex"),
    ...(correlationId === undefined ? {} : { correlationId }),
    ...(causationId === undefined ? {} : { causationId }),
  });
}
