import type { PersistedWager, ResultSnapshot, WagerMetadata } from "../../application/persistence";
import { Money } from "../../domain/money";
import { WagerTransaction, type WagerTransactionSnapshot } from "../../domain/wager-transaction";
import { instantFromDatabase, instantToDatabase } from "../../../shared/infrastructure/persistence/postgres-values";
import { fromMinor, toMinor } from "./money-mapper";

type Status = WagerTransactionSnapshot["status"];
type FailureCode = NonNullable<WagerTransactionSnapshot["failureCode"]>;

export interface WagerRecord {
  id: string;
  requested_wallet_id: string;
  requested_player_id: string;
  resolved_wallet_id: string | null;
  currency: string;
  amount_minor: string;
  origin: "EXTERNAL" | "INTERNAL_OPENING";
  kind: WagerTransactionSnapshot["kind"];
  status: Status;
  provider_id: string | null;
  external_transaction_id: string | null;
  round_id: string | null;
  game_id: string | null;
  reference_external_transaction_id: string | null;
  idempotency_key: string | null;
  payload_hash: string | null;
  hash_version: number | null;
  initial_result: unknown;
  terminal_result: unknown;
  reference_transaction_id: string | null;
  failure_code: FailureCode | null;
  created_at: Date | string;
  processed_at: Date | string | null;
}

const results = {
  PENDING_REFERENCE: "ACCEPTED", PROCESSED: "SUCCESS",
  REJECTED: "BUSINESS_REJECTION", FAILED: "PERMANENT_FAILURE",
} as const;

function objectValue(value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new RangeError("Expected a persisted JSON object");
  }
  return value as Record<string, unknown>;
}

function readResult(value: unknown, row: WagerRecord, status: Exclude<Status, "PENDING">): ResultSnapshot {
  const data = objectValue(value);
  const { snapshotVersion, transactionId, result, failureCode } = data;
  const expectedFailure = status === "REJECTED" || status === "FAILED" ? row.failure_code : null;
  if (snapshotVersion !== 1 || transactionId !== row.id || data.status !== status ||
      result !== results[status] ||
      (expectedFailure === null ? Object.hasOwn(data, "failureCode") : failureCode !== expectedFailure) ||
      Object.keys(data).some((key) => !["snapshotVersion", "transactionId", "status", "result", "failureCode", "balance"].includes(key))) {
    throw new RangeError("Invalid result snapshot");
  }

  if (Object.hasOwn(data, "balance")) {
    const balance = objectValue(data.balance);
    if (row.resolved_wallet_id === null || balance.currency !== row.currency ||
        Object.keys(balance).length !== 2 || typeof balance.amount !== "string") {
      throw new RangeError("Invalid historical snapshot balance");
    }
    return Object.freeze({ ...data, balance: Money.from({ amount: balance.amount, currency: row.currency }).toJSON() }) as ResultSnapshot;
  }
  return Object.freeze({ ...data }) as ResultSnapshot;
}

export function wagerFromRecord(row: WagerRecord): PersistedWager {
  if (row.resolved_wallet_id !== null && row.resolved_wallet_id !== row.requested_wallet_id) {
    throw new RangeError("Resolved wallet differs from requested wallet");
  }
  if (row.resolved_wallet_id !== null && row.status === "REJECTED" &&
      (row.failure_code === "WALLET_NOT_FOUND" || row.failure_code === "WALLET_PLAYER_MISMATCH" ||
       row.failure_code === "WALLET_CURRENCY_MISMATCH")) {
    throw new RangeError("Wallet resolution rejection has a resolved wallet");
  }

  let origin: WagerTransactionSnapshot["origin"];
  let initialResult: ResultSnapshot | null = null;
  let terminalResult: ResultSnapshot | null = null;
  let hashVersion: 1 | null = null;

  if (row.origin === "EXTERNAL") {
    const { provider_id, external_transaction_id, round_id, game_id, idempotency_key, payload_hash } = row;
    if (!provider_id || !external_transaction_id || !round_id || !game_id || !idempotency_key ||
        !/^[A-Za-z0-9][A-Za-z0-9._~:-]{0,127}(?![\s\S])/.test(idempotency_key) ||
        typeof payload_hash !== "string" || !/^[a-f0-9]{64}(?![\s\S])/.test(payload_hash) || row.hash_version !== 1) {
      throw new RangeError("Invalid external transaction identity or hash version");
    }
    origin = {
      type: "EXTERNAL", providerId: provider_id, externalTransactionId: external_transaction_id, roundId: round_id,
      gameId: game_id, idempotencyKey: idempotency_key, payloadHash: payload_hash,
      ...(row.reference_external_transaction_id === null ? {} : {
        referenceExternalTransactionId: row.reference_external_transaction_id,
      }),
    };
    hashVersion = 1;
    if (row.status !== "PENDING") {
      const initialStatus = objectValue(row.initial_result).status === "PENDING_REFERENCE" ? "PENDING_REFERENCE" : row.status;
      initialResult = readResult(row.initial_result, row, initialStatus);
      if (row.status !== "PENDING_REFERENCE") {
        terminalResult = readResult(row.terminal_result, row, row.status);
        if (initialStatus !== "PENDING_REFERENCE" && initialResult.balance?.amount !== terminalResult.balance?.amount) {
          throw new RangeError("First terminal acceptance has differing snapshots");
        }
      }
    }
  } else {
    if (row.origin !== "INTERNAL_OPENING" || row.status !== "PROCESSED" ||
        [row.provider_id, row.external_transaction_id, row.round_id, row.game_id, row.idempotency_key,
          row.payload_hash, row.hash_version, row.reference_external_transaction_id].some((value) => value !== null)) {
      throw new RangeError("Invalid internal opening identity");
    }
    origin = { type: "INTERNAL_OPENING", walletId: row.requested_wallet_id };
  }
  if ((initialResult === null && row.initial_result !== null) || (terminalResult === null && row.terminal_result !== null) ||
      (row.status === "PROCESSED" && row.resolved_wallet_id === null)) {
    throw new RangeError("Unexpected persisted wager snapshot or resolution");
  }

  const transaction = WagerTransaction.rehydrate({
    id: row.id, walletId: row.requested_wallet_id, playerId: row.requested_player_id,
    kind: row.kind, status: row.status, money: fromMinor(row.amount_minor, row.currency).toJSON(), origin,
    createdAt: instantFromDatabase(row.created_at),
    ...(row.processed_at === null ? {} : { processedAt: instantFromDatabase(row.processed_at) }),
    ...(row.failure_code === null ? {} : { failureCode: row.failure_code }),
    ...(row.reference_transaction_id === null ? {} : { referenceTransactionId: row.reference_transaction_id }),
  });
  return Object.freeze({ transaction, hashVersion, resolvedWalletId: row.resolved_wallet_id, initialResult, terminalResult });
}

export function wagerStateToRecord(transaction: WagerTransaction, metadata: WagerMetadata) {
  return {
    status: transaction.status, resolved_wallet_id: metadata.resolvedWalletId,
    reference_transaction_id: transaction.referenceTransactionId ?? null, failure_code: transaction.failureCode ?? null,
    processed_at: transaction.processedAt === undefined ? null : instantToDatabase(transaction.processedAt),
    initial_result: metadata.initialResult, terminal_result: metadata.terminalResult,
  };
}

export function wagerToRecord(transaction: WagerTransaction, metadata: WagerMetadata): WagerRecord {
  const { origin } = transaction;
  const external = origin.type === "EXTERNAL" ? origin : undefined;
  return {
    id: transaction.id, requested_wallet_id: transaction.walletId, requested_player_id: transaction.playerId,
    currency: transaction.money.currency, amount_minor: toMinor(transaction.money), origin: origin.type, kind: transaction.kind,
    provider_id: external?.providerId ?? null, external_transaction_id: external?.externalTransactionId ?? null,
    round_id: external?.roundId ?? null, game_id: external?.gameId ?? null,
    reference_external_transaction_id: external?.referenceExternalTransactionId ?? null,
    idempotency_key: external?.idempotencyKey ?? null, payload_hash: external?.payloadHash ?? null,
    hash_version: external ? 1 : null, created_at: instantToDatabase(transaction.createdAt),
    ...wagerStateToRecord(transaction, metadata),
  };
}
