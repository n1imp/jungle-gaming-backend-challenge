import { randomUUID } from "node:crypto";
import { ReferencePolicy } from "../domain/reference-policy";
import { ReversalPolicy } from "../domain/reversal-policy";
import { WalletError, type Wallet, type WalletEffect } from "../domain/wallet";
import { WalletLedgerEntry } from "../domain/wallet-ledger-entry";
import { WagerTransaction, type BusinessFailureCode } from "../domain/wager-transaction";
import { balanceChangedData, integrationEvent } from "./integration-events";
import { runFinancialOperation } from "./operation-recovery";
import type { IdentityReservation, ResultSnapshot, WagerRepositories, WagerUnitOfWork } from "./persistence";
import { isBusinessId, validateWagerCommand, type ValidatedWagerCommand } from "./wager-command";

type Accepted = Readonly<{ outcome: "accepted"; snapshot: ResultSnapshot; idempotentReplay: boolean }>;
type IdentityConflict = Readonly<{ outcome: "conflict"; code: "IDEMPOTENCY_CONFLICT" | "EXTERNAL_TRANSACTION_CONFLICT" }>;
export type WagerOutcome = Accepted | IdentityConflict;

function accepted(snapshot: ResultSnapshot, idempotentReplay: boolean): Accepted {
  return Object.freeze({ outcome: "accepted", snapshot, idempotentReplay });
}

function classifyIdentity(
  { byKey, byExternalId }: Omit<Extract<IdentityReservation, { inserted: false }>, "inserted">,
  { hashVersion, payloadHash }: ValidatedWagerCommand,
): WagerOutcome | undefined {
  if (byKey?.transaction.status === "PENDING" || byExternalId?.transaction.status === "PENDING") {
    throw new Error("Durable wager identity is incomplete");
  }
  if (!byKey) return byExternalId && { outcome: "conflict", code: "EXTERNAL_TRANSACTION_CONFLICT" };
  const { transaction } = byKey;
  if (byExternalId?.transaction.id !== transaction.id || byKey.hashVersion !== hashVersion ||
      transaction.origin.type !== "EXTERNAL" || transaction.origin.payloadHash !== payloadHash) {
    return { outcome: "conflict", code: "IDEMPOTENCY_CONFLICT" };
  }
  if (!byKey.initialResult) throw new Error("Accepted wager identity has no initial result");
  return accepted(byKey.initialResult, true);
}

type Decision =
  | Readonly<{ status: "REJECTED"; code: BusinessFailureCode }>
  | Readonly<{ status: "FAILED" }>
  | Readonly<{ status: "PENDING_REFERENCE" }>
  | Readonly<{ status: "PROCESSED"; referenceId?: string; effect?: WalletEffect }>;

async function applyWager(
  { wagers, ledger }: WagerRepositories, transaction: WagerTransaction, command: ValidatedWagerCommand,
  wallet: Wallet, at: number,
): Promise<Decision> {
  const externalReference = command.referenceExternalTransactionId;
  const target = externalReference === undefined || externalReference === command.externalTransactionId
    ? undefined : (await wagers.findByProviderReference(command.providerId, externalReference))?.transaction;
  const reference = ReferencePolicy.evaluate(transaction, target);
  if (reference.outcome === "pending") return { status: "PENDING_REFERENCE" };
  if (reference.outcome === "rejected") return { status: "REJECTED", code: reference.code };

  const { kind, money } = command;
  const referenceId = reference.referenceTransactionId;
  if (kind === "LOSS") return { status: "PROCESSED", referenceId };
  const reversal = kind === "REFUND" || kind === "ROLLBACK";
  let direction = kind === "BET" ? "DEBIT" as const : "CREDIT" as const;
  let amount = money;
  if (reversal) {
    if (!target || referenceId !== target.id) throw new Error("Eligible reversal has no target");
    const direct = (await wagers.findProcessedReversals(target.id)).map(record => record.transaction);
    const refund = target.kind === "BET" && direct.find(candidate => candidate.kind === "REFUND");
    const indirect = refund ? (await wagers.findProcessedReversals(refund.id)).map(record => record.transaction) : [];
    const originalEntry = await ledger.findByTransactionId(target.id);
    const decision = ReversalPolicy.evaluate({ transaction, target, reversals: [...direct, ...indirect], originalEntry });
    if (decision.outcome === "rejected") return { status: "REJECTED", code: decision.code };
    ({ direction, amount } = decision);
  }
  try {
    const effect = direction === "DEBIT" ? wallet.debit(amount, at) : wallet.credit(amount, at);
    return { status: "PROCESSED", referenceId, effect };
  } catch (error) {
    if (!(error instanceof WalletError)) throw error;
    const { code } = error;
    if (code === "WALLET_CURRENCY_MISMATCH") throw error;
    return { status: "REJECTED", code: reversal && code === "INSUFFICIENT_FUNDS" ? "REVERSAL_INSUFFICIENT_FUNDS" : code };
  }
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
    private readonly now: () => number = Date.now,
  ) {}

  async execute(input: unknown, metadata?: unknown, signal?: AbortSignal): Promise<WagerOutcome> {
    const command = validateWagerCommand(input, metadata);
    return runFinancialOperation({
      attempt: budget => this.unitOfWork.run(repositories => this.runInUnitOfWork(command, repositories), budget),
      recover: budget => this.unitOfWork.run(async ({ wagers }) =>
        classifyIdentity(await wagers.findIdentities(command), command), budget),
      recordFailure: budget => this.unitOfWork.run(repositories => this.process(command, repositories, "record-failure"), budget),
    }, signal);
  }

  // The caller owns the transaction and can compose other writes before its commit.
  runInUnitOfWork(command: ValidatedWagerCommand, repositories: WagerRepositories): Promise<WagerOutcome> {
    return this.process(command, repositories, "process");
  }

  private async process(
    command: ValidatedWagerCommand, repositories: WagerRepositories, mode: "process" | "record-failure",
  ): Promise<WagerOutcome> {
    const { wallets, wagers, ledger, outbox, pendingReferences } = repositories;
    const { kind, money, playerId, walletId, providerId, externalTransactionId, roundId, gameId,
      referenceExternalTransactionId, idempotencyKey, payloadHash } = command;
    const transactionId = this.createId();
    const external = {
      providerId, externalTransactionId, roundId, gameId,
      ...(referenceExternalTransactionId === undefined ? {} : { referenceExternalTransactionId }),
    };
    const transaction = WagerTransaction.create({
      id: transactionId, playerId, walletId, kind, money, createdAt: this.now(),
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
    const at = this.now();
    let decision: Decision;
    if (resolution.code) decision = { status: "REJECTED", code: resolution.code };
    else if (mode === "record-failure") decision = { status: "FAILED" };
    else decision = await applyWager(repositories, transaction, command, resolution.wallet, at);
    const resolvedWalletId = wallet?.id ?? null;
    const common = { transactionId, playerId, origin: "EXTERNAL" as const, ...external };
    const envelope = (aggregateId: string) => ({
      eventId: this.createId(), aggregateId,
      correlationId: command.correlationId ?? transactionId, causationId: command.causationId ?? transactionId,
    });
    const snapshotBase = {
      snapshotVersion: 1 as const, transactionId, ...(wallet ? { balance: wallet.balance.toJSON() } : {}),
    };
    let snapshot: ResultSnapshot;
    switch (decision.status) {
      case "FAILED":
        transaction.fail("PERMANENT_PROCESSING_FAILURE", at, {
          permanent: true, noFinancialEffect: true, durableRecordingPossible: true,
        });
        snapshot = Object.freeze({ ...snapshotBase, status: decision.status, result: "PERMANENT_FAILURE",
          failureCode: "PERMANENT_PROCESSING_FAILURE" });
        await wagers.update(transaction, "PENDING", { resolvedWalletId, initialResult: snapshot, terminalResult: snapshot });
        break;
      case "REJECTED":
        transaction.reject(decision.code, at);
        snapshot = Object.freeze({ ...snapshotBase, status: decision.status, result: "BUSINESS_REJECTION", failureCode: decision.code });
        await wagers.update(transaction, "PENDING", { resolvedWalletId, initialResult: snapshot, terminalResult: snapshot });
        await outbox.enqueue(integrationEvent("WagerTransactionRejected", {
          ...common, kind, status: snapshot.status, requestedWalletId: walletId, failureCode: decision.code,
          ...(resolvedWalletId === null ? {} : { resolvedWalletId }),
        }, envelope(resolvedWalletId ?? transactionId), at), walletId);
        break;
      case "PENDING_REFERENCE":
        if (kind === "BET" || referenceExternalTransactionId === undefined) throw new Error("Pending wager lacks a reference");
        transaction.markPendingReference();
        snapshot = Object.freeze({ ...snapshotBase, status: decision.status, result: "ACCEPTED" });
        await wagers.update(transaction, "PENDING", { resolvedWalletId, initialResult: snapshot, terminalResult: null });
        await pendingReferences.create(transactionId);
        await outbox.enqueue(integrationEvent("WagerTransactionPendingReference", {
          ...common, kind, status: snapshot.status, requestedWalletId: walletId, money: money.toJSON(),
          referenceExternalTransactionId,
        }, envelope(transactionId), at), walletId);
        break;
      case "PROCESSED":
        if (!wallet) throw new Error("Processed wager lacks a compatible wallet");
        transaction.markProcessed(decision.referenceId, at);
        snapshot = Object.freeze({ ...snapshotBase, status: decision.status, result: "SUCCESS" });
        await wagers.update(transaction, "PENDING", { resolvedWalletId, initialResult: snapshot, terminalResult: snapshot });
        if (decision.effect) {
          await wallets.update(wallet);
          await ledger.append(WalletLedgerEntry.create(this.createId(), transactionId, decision.effect));
        }
        await outbox.enqueue(integrationEvent("WagerTransactionProcessed", {
          ...common, kind, walletId, status: snapshot.status, money: money.toJSON(),
        }, envelope(walletId), at), walletId);
        if (decision.effect) {
          await outbox.enqueue(integrationEvent("WalletBalanceChanged", balanceChangedData(transactionId, decision.effect),
            envelope(walletId), at), walletId);
        }
        break;
    }
    return accepted(snapshot, false);
  }

  private createId(): string {
    const id = this.nextId();
    if (!isBusinessId(id)) throw new RangeError("Invalid generated business identifier");
    return id;
  }
}
