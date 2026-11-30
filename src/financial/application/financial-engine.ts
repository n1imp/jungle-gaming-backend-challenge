import { randomUUID } from "node:crypto";
import type { Wallet } from "../domain/wallet";
import { WagerTransaction } from "../domain/wager-transaction";
import { integrationEvent } from "./integration-events";
import { decideWager, persistWagerTerminal, wagerEventData, type WagerDecision } from "./wager-transition";
import { runFinancialOperation } from "./operation-recovery";
import type { IdentityReservation, ResultSnapshot, WagerRepositories, WagerUnitOfWork } from "./persistence";
import { isBusinessId, validateWagerCommand, type ValidatedWagerCommand } from "./wager-command";
import {
  observe, type IdentityConflictClass, type OperationalObserver, type TraceIds,
} from "../../shared/application/operational-observer";

type Accepted = Readonly<{ outcome: "accepted"; snapshot: ResultSnapshot; idempotentReplay: boolean }>;
const classification = Symbol("identityConflictClassification");
type IdentityConflict = Readonly<{ outcome: "conflict"; code: "IDEMPOTENCY_CONFLICT" | "EXTERNAL_TRANSACTION_CONFLICT";
  [classification]?: IdentityConflictClass }>;
export type WagerOutcome = Accepted | IdentityConflict;

function accepted(snapshot: ResultSnapshot, idempotentReplay: boolean): Accepted {
  return Object.freeze({ outcome: "accepted", snapshot, idempotentReplay });
}

function conflict(reason: IdentityConflictClass): IdentityConflict {
  return Object.defineProperty({
    outcome: "conflict",
    code: reason === "external_identity_occupied" ? "EXTERNAL_TRANSACTION_CONFLICT" : "IDEMPOTENCY_CONFLICT",
  }, classification, { value: reason });
}

export function observeWagerClassification(
  observer: OperationalObserver | undefined, outcome: WagerOutcome, transport: "HTTP" | "SQS", trace: TraceIds,
): void {
  if (outcome.outcome === "accepted") {
    if (outcome.idempotentReplay) observe(observer, {
      ...trace, event: "replay", transport, transactionId: outcome.snapshot.transactionId,
    });
  } else if (outcome[classification]) {
    observe(observer, { ...trace, event: "identity_conflict", transport, conflict: outcome[classification] });
  }
}

function classifyIdentity(
  { byKey, byExternalId }: Omit<Extract<IdentityReservation, { inserted: false }>, "inserted">,
  { hashVersion, payloadHash }: ValidatedWagerCommand,
): WagerOutcome | undefined {
  if (byKey?.transaction.status === "PENDING" || byExternalId?.transaction.status === "PENDING") {
    throw new Error("Durable wager identity is incomplete");
  }
  if (!byKey) return byExternalId && conflict("external_identity_occupied");
  const { transaction } = byKey;
  if (byExternalId?.transaction.id !== transaction.id || byKey.hashVersion !== hashVersion ||
      transaction.origin.type !== "EXTERNAL" || transaction.origin.payloadHash !== payloadHash) {
    return conflict(byExternalId && byExternalId.transaction.id !== transaction.id ? "crossed_key_identity" : "key_hash_mismatch");
  }
  if (!byKey.initialResult) throw new Error("Accepted wager identity has no initial result");
  return accepted(byKey.initialResult, true);
}

function resolveWallet(requested: Wallet | undefined, command: ValidatedWagerCommand) {
  if (!requested) return { code: "WALLET_NOT_FOUND" } as const;
  if (requested.playerId !== command.playerId) return { code: "WALLET_PLAYER_MISMATCH" } as const;
  if (requested.currency !== command.money.currency) return { code: "WALLET_CURRENCY_MISMATCH" } as const;
  return { wallet: requested } as const;
}

export class FinancialEngine {
  constructor(
    private readonly unitOfWork: WagerUnitOfWork,
    private readonly nextId: () => string = randomUUID,
    private readonly creationClock?: () => number,
    private readonly pendingReferenceTtlMs = 900_000,
    private readonly observer?: OperationalObserver,
  ) {
    if (!Number.isInteger(pendingReferenceTtlMs) || pendingReferenceTtlMs < 1 || pendingReferenceTtlMs > 2_147_483_647) {
      throw new RangeError("Invalid pending reference TTL");
    }
  }

  async execute(input: unknown, metadata?: unknown, signal?: AbortSignal): Promise<WagerOutcome> {
    const command = validateWagerCommand(input, metadata);
    const outcome = await runFinancialOperation({
      attempt: budget => this.unitOfWork.run(repositories => this.runInUnitOfWork(command, repositories), budget),
      recover: budget => this.unitOfWork.run(async ({ wagers }) =>
        classifyIdentity(await wagers.findIdentities(command), command), budget),
      recordFailure: budget => this.unitOfWork.run(repositories => this.process(command, repositories, "record-failure"), budget),
    }, signal, undefined, this.observer);
    observeWagerClassification(this.observer, outcome, "HTTP", {
      correlationId: command.correlationId, walletId: command.walletId, providerId: command.providerId,
    });
    return outcome;
  }

  // The caller owns the transaction and can compose other writes before its commit.
  runInUnitOfWork(
    command: ValidatedWagerCommand, repositories: WagerRepositories, mode: "process" | "record-failure" = "process",
  ): Promise<WagerOutcome> {
    return this.process(command, repositories, mode);
  }

  private async process(
    command: ValidatedWagerCommand, repositories: WagerRepositories, mode: "process" | "record-failure",
  ): Promise<WagerOutcome> {
    const { wallets, wagers, outbox, pendingReferences } = repositories;
    const { kind, money, playerId, walletId, providerId, externalTransactionId, roundId, gameId,
      referenceExternalTransactionId, idempotencyKey, payloadHash } = command;
    const transactionId = this.createId();
    const external = {
      providerId, externalTransactionId, roundId, gameId,
      ...(referenceExternalTransactionId === undefined ? {} : { referenceExternalTransactionId }),
    };
    const transaction = WagerTransaction.create({
      id: transactionId, playerId, walletId, kind, money, createdAt: this.creationClock?.() ?? await repositories.databaseNow(),
      origin: { type: "EXTERNAL", ...external, idempotencyKey, payloadHash },
    });
    const reservation = await wagers.reserveExternal(transaction);
    if (!reservation.inserted) {
      const existing = classifyIdentity(reservation, command);
      if (!existing) throw new Error("Unresolved wager identity conflict");
      return existing;
    }

    const resolution = resolveWallet(await wallets.lockAndRead(walletId), command);
    const wallet = resolution.wallet;
    const at = await repositories.databaseNow();
    let decision: WagerDecision | Readonly<{ status: "FAILED" }>;
    if (resolution.code) decision = { status: "REJECTED", code: resolution.code };
    else if (mode === "record-failure") decision = { status: "FAILED" };
    else decision = await decideWager(repositories, transaction, resolution.wallet, at);
    const trace = {
      correlationId: command.correlationId ?? transactionId, causationId: command.causationId ?? transactionId,
    };
    if (decision.status !== "PENDING_REFERENCE") {
      return accepted(await persistWagerTerminal(repositories, transaction, wallet, decision, at, trace, () => this.createId()), false);
    }

    if (!wallet || kind === "BET" || referenceExternalTransactionId === undefined) throw new Error("Invalid pending wager");
    transaction.markPendingReference();
    const snapshot = Object.freeze({
      snapshotVersion: 1 as const, transactionId, balance: wallet.balance.toJSON(),
      status: decision.status, result: "ACCEPTED" as const,
    });
    await wagers.update(transaction, "PENDING", { resolvedWalletId: wallet.id, initialResult: snapshot, terminalResult: null });
    const pendingAt = await pendingReferences.create(transactionId, this.pendingReferenceTtlMs);
    await outbox.enqueue(integrationEvent("WagerTransactionPendingReference", {
      ...wagerEventData(transaction), kind, status: snapshot.status, requestedWalletId: walletId, money: money.toJSON(),
      referenceExternalTransactionId,
    }, { eventId: this.createId(), aggregateId: transactionId, ...trace }, pendingAt), walletId);
    return accepted(snapshot, false);
  }

  private createId(): string {
    const id = this.nextId();
    if (!isBusinessId(id)) throw new RangeError("Invalid generated business identifier");
    return id;
  }
}
