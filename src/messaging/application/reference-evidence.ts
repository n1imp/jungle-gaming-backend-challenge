import { isDeepStrictEqual } from "node:util";
import { balanceChangedData, integrationEvent } from "../../financial/application/integration-events";
import type { PersistedWager } from "../../financial/application/persistence";
import { isBusinessId } from "../../financial/application/wager-command";
import { wagerEventData, type WagerEventTrace } from "../../financial/application/wager-transition";
import { ReferencePolicy } from "../../financial/domain/reference-policy";
import type { LedgerDirection } from "../../financial/domain/wallet";
import type { WagerTransaction } from "../../financial/domain/wager-transaction";
import type { ReferenceEvent, ReferenceIntegrityCode, ReferenceRepositories } from "./reference-persistence";

export class ReferenceIntegrity extends Error {
  constructor(readonly code: ReferenceIntegrityCode) { super(code); }
}

function eventIds({ id, aggregateId }: ReferenceEvent, trace: WagerEventTrace) {
  return { eventId: id, aggregateId, ...trace };
}

export function pendingTrace(wager: PersistedWager, events: readonly ReferenceEvent[]): WagerEventTrace {
  const { transaction } = wager;
  const { kind, origin, walletId, money } = transaction;
  const pending = events.filter(event => event.type === "WagerTransactionPendingReference");
  const [event] = pending;
  if (pending.length !== 1 || event.aggregateId !== transaction.id || origin.type !== "EXTERNAL" ||
      kind === "BET" || kind === "OPENING" || origin.referenceExternalTransactionId === undefined ||
      typeof event.payload !== "object" || event.payload === null) {
    throw new ReferenceIntegrity("REFERENCE_EVENT_MISMATCH");
  }
  const { correlationId, causationId } = event.payload as Record<string, unknown>;
  if (!isBusinessId(correlationId) || (causationId !== undefined && !isBusinessId(causationId))) {
    throw new ReferenceIntegrity("REFERENCE_EVENT_MISMATCH");
  }
  const trace = { correlationId, ...(causationId === undefined ? {} : { causationId }) };
  const expected = integrationEvent("WagerTransactionPendingReference", {
    ...wagerEventData(transaction), kind, status: "PENDING_REFERENCE", requestedWalletId: walletId,
    money: money.toJSON(), referenceExternalTransactionId: origin.referenceExternalTransactionId,
  }, eventIds(event, trace), event.occurredAt);
  if (!isDeepStrictEqual(event.payload, { ...expected })) throw new ReferenceIntegrity("REFERENCE_EVENT_MISMATCH");
  return trace;
}

async function historicalDirection(
  { wagers, ledger }: Pick<ReferenceRepositories, "wagers" | "ledger">,
  transaction: WagerTransaction, expiresAt: number,
): Promise<LedgerDirection | undefined> {
  const { origin, kind } = transaction;
  if (origin.type !== "EXTERNAL" || origin.referenceExternalTransactionId === undefined) {
    throw new ReferenceIntegrity("REFERENCE_EFFECT_MISMATCH");
  }
  const target = (await wagers.findByProviderReference(origin.providerId, origin.referenceExternalTransactionId))?.transaction;
  const reference = ReferencePolicy.evaluate(transaction, target);
  if (!target || reference.outcome !== "eligible" || reference.referenceTransactionId !== transaction.referenceTransactionId ||
      target.processedAt === undefined || target.processedAt >= expiresAt) {
    throw new ReferenceIntegrity("REFERENCE_EFFECT_MISMATCH");
  }
  if (kind === "WIN") return "CREDIT";
  if (kind === "LOSS") return undefined;

  // Only immutable evidence belongs in recovery. A later reversal may have
  // changed eligibility, and the current wallet may have moved again.
  const original = await ledger.findByTransactionId(target.id);
  const targetDirection = target.kind === "BET" ? "DEBIT" : "CREDIT";
  if (!original || original.transactionId !== target.id || original.walletId !== target.walletId ||
      original.occurredAt !== target.processedAt || original.direction !== targetDirection ||
      !original.amount.equals(target.money) || !transaction.money.equals(target.money)) {
    throw new ReferenceIntegrity("REFERENCE_EFFECT_MISMATCH");
  }
  return kind === "REFUND" || original.direction === "DEBIT" ? "CREDIT" : "DEBIT";
}

export async function verifyTerminal(
  repos: Pick<ReferenceRepositories, "wagers" | "ledger" | "outbox">, wager: PersistedWager, expiresAt: number,
) {
  const { transaction, terminalResult } = wager;
  const { id, walletId, kind, status, money, processedAt, failureCode } = transaction;
  const ledger = await repos.ledger.findByTransactionId(id);
  if (status === "PROCESSED" && ledger?.direction !== await historicalDirection(repos, transaction, expiresAt)) {
    throw new ReferenceIntegrity("REFERENCE_EFFECT_MISMATCH");
  }
  const events = await repos.outbox.referenceEvents(id);
  const movement = status === "PROCESSED" && transaction.canProduceWalletMovement();
  const terminal = events.filter(event => event.type !== "WagerTransactionPendingReference");
  if ((ledger !== undefined) !== movement ||
      (ledger && (ledger.walletId !== walletId || ledger.occurredAt !== processedAt || !ledger.amount.equals(money) ||
        !isDeepStrictEqual(ledger.balanceAfter.toJSON(), terminalResult?.balance)))) {
    throw new ReferenceIntegrity("REFERENCE_EFFECT_MISMATCH");
  }

  const trace = pendingTrace(wager, events);
  // Preserve a positively proven FAILED from C8 if a future composer records it.
  if (status === "FAILED" && terminal.length === 0) return;
  if (terminal.length !== (movement ? 2 : 1) || kind === "OPENING") {
    throw new ReferenceIntegrity("REFERENCE_EVENT_MISMATCH");
  }
  const event = terminal.find(item => item.type ===
    (status === "PROCESSED" ? "WagerTransactionProcessed" : "WagerTransactionRejected"));
  if (!event || event.aggregateId !== walletId) throw new ReferenceIntegrity("REFERENCE_EVENT_MISMATCH");
  const common = wagerEventData(transaction);
  const expected = status === "PROCESSED" && processedAt === event.occurredAt
    ? integrationEvent("WagerTransactionProcessed", { ...common, kind, walletId, status, money: money.toJSON() },
      eventIds(event, trace), event.occurredAt)
    : status === "REJECTED" && failureCode && failureCode !== "PERMANENT_PROCESSING_FAILURE"
      ? integrationEvent("WagerTransactionRejected", {
        ...common, kind, status, requestedWalletId: walletId, resolvedWalletId: walletId, failureCode,
      }, eventIds(event, trace), event.occurredAt)
      : undefined;
  if (!expected || !isDeepStrictEqual(event.payload, { ...expected })) {
    throw new ReferenceIntegrity("REFERENCE_EVENT_MISMATCH");
  }
  if (ledger) {
    const balance = terminal.find(item => item.type === "WalletBalanceChanged");
    if (!balance || balance.aggregateId !== walletId || balance.occurredAt !== processedAt ||
        !isDeepStrictEqual(balance.payload, { ...integrationEvent("WalletBalanceChanged", balanceChangedData(id, ledger),
          eventIds(balance, trace), balance.occurredAt) })) {
      throw new ReferenceIntegrity("REFERENCE_EVENT_MISMATCH");
    }
  }
}
