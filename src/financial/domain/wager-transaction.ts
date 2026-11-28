import { Money, type MoneyProps } from "./money";
import type { Instant } from "./wallet";

const externalKinds = ["BET", "WIN", "LOSS", "REFUND", "ROLLBACK"] as const;
type ExternalKind = typeof externalKinds[number];
export type TransactionKind = ExternalKind | "OPENING";

const statuses = ["PENDING", "PENDING_REFERENCE", "PROCESSED", "REJECTED", "FAILED"] as const;
type TransactionStatus = typeof statuses[number];

const businessFailureCodes = [
  "WALLET_NOT_FOUND", "WALLET_PLAYER_MISMATCH", "WALLET_CURRENCY_MISMATCH", "INSUFFICIENT_FUNDS",
  "REVERSAL_INSUFFICIENT_FUNDS", "BALANCE_LIMIT_EXCEEDED", "SELF_REFERENCE", "REFERENCE_KIND_MISMATCH",
  "REFERENCE_SCOPE_MISMATCH", "REFERENCE_NOT_FOUND", "REFERENCE_NOT_PROCESSED_TIMEOUT", "REFERENCE_TERMINAL_INVALID",
  "REVERSAL_AMOUNT_MISMATCH", "REVERSAL_ALREADY_APPLIED", "BET_ALREADY_COMPENSATED",
] as const;
export type BusinessFailureCode = typeof businessFailureCodes[number];
type PermanentFailureCode = "PERMANENT_PROCESSING_FAILURE";
type FailureCode = BusinessFailureCode | PermanentFailureCode;

type TransactionContractCode = "INVALID_PAYLOAD" | "INVALID_KIND" | "INVALID_MONEY" |
  "REFERENCE_REQUIRED" | "REFERENCE_NOT_ALLOWED";

export class TransactionContractError extends Error {
  constructor(readonly code: TransactionContractCode) {
    super(code);
  }
}

export class InvalidTransactionStateError extends Error {}

type ExternalOrigin = Readonly<{
  type: "EXTERNAL";
  providerId: string;
  externalTransactionId: string;
  roundId: string;
  gameId: string;
  referenceExternalTransactionId?: string;
  idempotencyKey: string;
  payloadHash: string;
}>;

type TransactionOrigin = ExternalOrigin | Readonly<{ type: "INTERNAL_OPENING"; walletId: string }>;

type TransactionIdentity = Readonly<{
  id: string;
  walletId: string;
  playerId: string;
  createdAt: Instant;
}>;

type OpeningTransactionProps = TransactionIdentity & Readonly<{ money: Money }>;
export type ExternalTransactionProps = OpeningTransactionProps & Readonly<{
  kind: ExternalKind;
  origin: ExternalOrigin;
}>;

type TransactionState = Readonly<{
  status: TransactionStatus;
  referenceTransactionId?: string;
  failureCode?: FailureCode;
  processedAt?: Instant;
}>;

export type WagerTransactionSnapshot = TransactionIdentity & TransactionState & Readonly<{
  kind: TransactionKind;
  money: MoneyProps;
  origin: TransactionOrigin;
}>;

type TransitionFact = Readonly<{
  transactionId: string;
  status: Exclude<TransactionStatus, "PENDING">;
  occurredAt?: Instant;
  referenceTransactionId?: string;
  failureCode?: FailureCode;
}>;

type ConfirmedPermanentFailure = Readonly<{
  permanent: true;
  noFinancialEffect: true;
  durableRecordingPossible: true;
}>;

function isNonemptyString(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

function requiresReference(kind: TransactionKind): boolean {
  return kind === "REFUND" || kind === "ROLLBACK";
}

function validIdentity({ id, walletId, playerId, createdAt }: TransactionIdentity): boolean {
  return [id, walletId, playerId].every(isNonemptyString) && Number.isSafeInteger(createdAt);
}

function validMoney(kind: TransactionKind, money: Money): boolean {
  return money instanceof Money && (kind === "LOSS" ? !money.isNegative() : money.isPositive());
}

function validState({ status, processedAt, failureCode }: TransactionState): boolean {
  if (!statuses.includes(status)) {
    return false;
  }
  if (status === "PROCESSED") {
    return Number.isSafeInteger(processedAt) && failureCode === undefined;
  }
  if (processedAt !== undefined) {
    return false;
  }
  if (status === "REJECTED") {
    return businessFailureCodes.some((code) => code === failureCode);
  }
  return failureCode === (status === "FAILED" ? "PERMANENT_PROCESSING_FAILURE" : undefined);
}

function validExternalOrigin(origin: ExternalOrigin): boolean {
  return [origin.providerId, origin.externalTransactionId, origin.roundId, origin.gameId,
    origin.idempotencyKey, origin.payloadHash].every(isNonemptyString) &&
    (origin.referenceExternalTransactionId === undefined || isNonemptyString(origin.referenceExternalTransactionId));
}

function copyExternalOrigin(origin: ExternalOrigin): ExternalOrigin {
  const { providerId, externalTransactionId, roundId, gameId, idempotencyKey, payloadHash,
    referenceExternalTransactionId } = origin;
  return Object.freeze({
    type: "EXTERNAL", providerId, externalTransactionId, roundId, gameId, idempotencyKey, payloadHash,
    ...(referenceExternalTransactionId === undefined ? {} : { referenceExternalTransactionId }),
  });
}

export class WagerTransaction {
  #state: TransactionState;

  private constructor(
    readonly id: string,
    readonly walletId: string,
    readonly playerId: string,
    readonly createdAt: Instant,
    readonly kind: TransactionKind,
    readonly money: Money,
    readonly origin: TransactionOrigin,
    state: TransactionState,
  ) {
    this.#state = state;
    Object.freeze(this);
  }

  static create(props: ExternalTransactionProps): WagerTransaction {
    const { id, walletId, playerId, createdAt, kind, money, origin } = props;
    if (!externalKinds.includes(kind) || origin?.type !== "EXTERNAL") {
      throw new TransactionContractError("INVALID_KIND");
    }
    if (!validIdentity(props) || !validExternalOrigin(origin)) {
      throw new TransactionContractError("INVALID_PAYLOAD");
    }
    if (!validMoney(kind, money)) {
      throw new TransactionContractError("INVALID_MONEY");
    }

    const ref = origin.referenceExternalTransactionId;
    if (requiresReference(kind) && ref === undefined) {
      throw new TransactionContractError("REFERENCE_REQUIRED");
    }
    if (kind === "BET" && ref !== undefined) {
      throw new TransactionContractError("REFERENCE_NOT_ALLOWED");
    }

    return new WagerTransaction(id, walletId, playerId, createdAt, kind, money, copyExternalOrigin(origin),
      { status: "PENDING" });
  }

  static createOpening(props: OpeningTransactionProps): WagerTransaction {
    const { id, walletId, playerId, createdAt, money } = props;
    if (!validIdentity(props)) {
      throw new TransactionContractError("INVALID_PAYLOAD");
    }
    if (!validMoney("OPENING", money)) {
      throw new TransactionContractError("INVALID_MONEY");
    }

    return new WagerTransaction(id, walletId, playerId, createdAt, "OPENING", money,
      Object.freeze({ type: "INTERNAL_OPENING", walletId }), { status: "PENDING" });
  }

  static rehydrate(snapshot: WagerTransactionSnapshot): WagerTransaction {
    const { id, walletId, playerId, createdAt, kind, origin, status, referenceTransactionId,
      failureCode, processedAt } = snapshot;
    const money = Money.rehydrate(snapshot.money);
    const ref = origin?.type === "EXTERNAL" ? origin.referenceExternalTransactionId : undefined;
    const validOrigin = kind === "OPENING"
      ? origin?.type === "INTERNAL_OPENING" && origin.walletId === walletId
      : externalKinds.includes(kind) && origin?.type === "EXTERNAL" && validExternalOrigin(origin);
    const validReference =
      (ref !== undefined || (!requiresReference(kind) && status !== "PENDING_REFERENCE")) &&
      (kind !== "BET" || ref === undefined) &&
      (referenceTransactionId === undefined
        ? status !== "PROCESSED" || ref === undefined
        : ref !== undefined && isNonemptyString(referenceTransactionId) && referenceTransactionId !== id);
    if (!validIdentity(snapshot) || !validOrigin || !validMoney(kind, money) || !validReference || !validState(snapshot)) {
      throw new RangeError("Invalid historical transaction snapshot");
    }

    const restoredOrigin = origin.type === "EXTERNAL"
      ? copyExternalOrigin(origin)
      : Object.freeze({ type: "INTERNAL_OPENING" as const, walletId });
    return new WagerTransaction(id, walletId, playerId, createdAt, kind, money, restoredOrigin,
      { status, referenceTransactionId, failureCode, processedAt });
  }

  get status(): TransactionStatus { return this.#state.status; }
  get failureCode(): FailureCode | undefined { return this.#state.failureCode; }
  get processedAt(): Instant | undefined { return this.#state.processedAt; }
  get referenceTransactionId(): string | undefined { return this.#state.referenceTransactionId; }

  isTerminal(): boolean {
    return this.status === "PROCESSED" || this.status === "REJECTED" || this.status === "FAILED";
  }

  requiresReference(): boolean {
    return requiresReference(this.kind);
  }

  canProduceWalletMovement(): boolean {
    return this.kind !== "LOSS";
  }

  markPendingReference(): TransitionFact {
    if (this.status !== "PENDING" || this.origin.type !== "EXTERNAL" ||
        this.origin.referenceExternalTransactionId === undefined) {
      throw new InvalidTransactionStateError("Cannot enter PENDING_REFERENCE");
    }
    this.#state = { ...this.#state, status: "PENDING_REFERENCE" };
    return Object.freeze({ transactionId: this.id, status: "PENDING_REFERENCE" });
  }

  markProcessed(referenceId: string | undefined, at: Instant): TransitionFact {
    this.assertCanFinish(at);
    const hasReference = this.origin.type === "EXTERNAL" &&
      this.origin.referenceExternalTransactionId !== undefined;
    if ((hasReference && (!isNonemptyString(referenceId) || referenceId === this.id)) ||
        (!hasReference && referenceId !== undefined) ||
        (this.referenceTransactionId !== undefined && referenceId !== this.referenceTransactionId)) {
      throw new InvalidTransactionStateError("Invalid resolved reference for processing");
    }

    this.#state = { status: "PROCESSED", referenceTransactionId: referenceId, processedAt: at };
    return Object.freeze({ transactionId: this.id, status: "PROCESSED", occurredAt: at, referenceTransactionId: referenceId });
  }

  reject(code: BusinessFailureCode, at: Instant): TransitionFact {
    this.assertCanFinish(at);
    if (!businessFailureCodes.includes(code)) {
      throw new TypeError("A recognized business failure code is required");
    }
    this.#state = { ...this.#state, status: "REJECTED", failureCode: code };
    return Object.freeze({ transactionId: this.id, status: "REJECTED", occurredAt: at, failureCode: code });
  }

  fail(code: PermanentFailureCode, at: Instant, confirmation: ConfirmedPermanentFailure): TransitionFact {
    this.assertCanFinish(at);
    if (code !== "PERMANENT_PROCESSING_FAILURE" || confirmation?.permanent !== true ||
        confirmation.noFinancialEffect !== true || confirmation.durableRecordingPossible !== true) {
      throw new TypeError("FAILED requires confirmed permanent failure without effect and a durable recording path");
    }
    this.#state = { ...this.#state, status: "FAILED", failureCode: code };
    return Object.freeze({ transactionId: this.id, status: "FAILED", occurredAt: at, failureCode: code });
  }

  toSnapshot(): WagerTransactionSnapshot {
    const { id, walletId, playerId, createdAt, kind, money, origin, status,
      referenceTransactionId, failureCode, processedAt } = this;
    return Object.freeze({
      id, walletId, playerId, createdAt, kind, money: money.toJSON(), origin, status,
      ...(referenceTransactionId === undefined ? {} : { referenceTransactionId }),
      ...(failureCode === undefined ? {} : { failureCode }),
      ...(processedAt === undefined ? {} : { processedAt }),
    });
  }

  private assertCanFinish(at: Instant): void {
    if (this.isTerminal()) {
      throw new InvalidTransactionStateError(`Cannot transition terminal transaction from ${this.status}`);
    }
    if (!Number.isSafeInteger(at)) {
      throw new RangeError("Invalid transaction transition instant");
    }
  }
}
