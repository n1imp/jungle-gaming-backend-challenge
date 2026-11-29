import { randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { FinancialTransactionError, type OperationBudget } from "../../financial/application/operation-recovery";
import type { ResultSnapshot } from "../../financial/application/persistence";
import { observe, type OperationalObserver, type ProcessingOutcome, type RetryReason, type TraceIds } from "../../shared/application/operational-observer";
import { decideWager, InvalidReversalEvidence, persistWagerTerminal } from "../../financial/application/wager-transition";
import { pendingTrace, ReferenceIntegrity, verifyTerminal } from "./reference-evidence";
import type {
  ReferenceBacklog, ReferenceClaim, ReferenceIntegrityCode, ReferenceRepositories, ReferenceUnitOfWork, ReferenceUpdate,
} from "./reference-persistence";
import { referenceDelayMs, referenceDueAt } from "./reference-timing";

type Stopped = "stale" | "expired" | "observed-terminal";
type Result = Stopped | "idle" | "recheck" | "processed" | "rejected" | "released" | "recoverable" | "blocked";
export type ReferenceDiagnostic = TraceIds & (
  | Readonly<{ outcome: Result | "claimed" | "overdue" | "uncertain-claim"; phase: "claim" | "continuation" }>
  | Readonly<{ outcome: "uncertain"; phase: "continuation"; boundary: "commit" | "rollback" | "unconfirmed" }>
  | Readonly<{ outcome: "retry"; phase: "continuation"; attempt: number; code: "40P01" | "40001" | "55P03" }>
  | Readonly<{ outcome: "integrity"; phase: "continuation"; code: ReferenceIntegrityCode }>);

type Runtime = Readonly<{ now(): number; random(): number; sleep(ms: number): Promise<void> }>;
const runtime: Runtime = { now: () => performance.now(), random: Math.random, sleep };

class StopContinuation extends Error {
  constructor(readonly result: Stopped) { super(result); }
}

function retryCode(cause: unknown) {
  const code = typeof cause === "object" && cause !== null && "code" in cause ? cause.code : undefined;
  return code === "40P01" || code === "40001" || code === "55P03" ? code : undefined;
}

async function lockedState(repos: ReferenceRepositories, claim: ReferenceClaim) {
  const routingWallet = await repos.wagers.findRequestedWallet(claim.transactionId);
  if (!routingWallet) throw new ReferenceIntegrity("REFERENCE_STATE_MISMATCH");

  const wallet = await repos.wallets.lockAndRead(routingWallet);
  const wager = await repos.wagers.lockAndRead(claim.transactionId);
  const job = await repos.jobs.lockAndRead(claim.transactionId);
  const at = await repos.databaseNow();
  const transaction = wager?.transaction;
  const initial = wager?.initialResult;
  if (!wallet || !wager || !job || !transaction || job.transactionId !== transaction.id ||
      wallet.id !== transaction.walletId || wallet.id !== wager.resolvedWalletId ||
      wallet.playerId !== transaction.playerId || wallet.currency !== transaction.money.currency ||
      transaction.origin.type !== "EXTERNAL" || transaction.origin.referenceExternalTransactionId === undefined ||
      transaction.kind === "BET" || initial?.status !== "PENDING_REFERENCE") {
    throw new ReferenceIntegrity("REFERENCE_STATE_MISMATCH");
  }

  if (transaction.isTerminal() && job.completedAt !== null) {
    await verifyTerminal(repos, wager, job.expiresAt);
    throw new StopContinuation("observed-terminal");
  }
  if (transaction.status !== "PENDING_REFERENCE" || job.completedAt !== null || wager.terminalResult !== null) {
    throw new ReferenceIntegrity("REFERENCE_STATE_MISMATCH");
  }
  if (job.blockedAt !== null || job.leaseToken !== claim.token) throw new StopContinuation("stale");
  if (job.leaseUntil === null || job.leaseUntil <= at) throw new StopContinuation("expired");

  return { wallet, wager, transaction, job, at, initial };
}

async function absentEffects(repos: ReferenceRepositories, transactionId: string) {
  const ledger = await repos.ledger.findByTransactionId(transactionId);
  const events = await repos.outbox.referenceEvents(transactionId);
  if (ledger || events.some(event => event.type !== "WagerTransactionPendingReference")) {
    throw new ReferenceIntegrity("REFERENCE_EFFECT_MISMATCH");
  }
  return events;
}

export class ReferenceWorker {
  constructor(
    private readonly uow: ReferenceUnitOfWork,
    private readonly diagnostics: (event: ReferenceDiagnostic) => void = () => {},
    private readonly clock = runtime,
    private readonly observer?: OperationalObserver,
  ) {}

  async backlog(): Promise<Readonly<{ status: "available"; values: ReferenceBacklog }> | Readonly<{ status: "unknown" }>> {
    try {
      const deadline = this.clock.now() + 10_000;
      const values = await this.uow.run(repos => repos.jobs.backlog(), { remaining: () => deadline - this.clock.now() });
      return { status: "available", values };
    } catch {
      return { status: "unknown" };
    }
  }

  async runOnce(mayProcess = () => true): Promise<Result> {
    const started = this.clock.now();
    const deadline = started + 10_000;
    const budget = { remaining: () => deadline - this.clock.now() };
    let next: ReferenceClaim | undefined;
    let claimRetry: { reason: RetryReason; attempt: string } | undefined;
    let uncertainAt: number | undefined;
    const markUncertain = () => { uncertainAt ??= this.clock.now(); };
    const result = (outcome: Result, phase: "claim" | "continuation" = "continuation") => {
      this.emit({ outcome, phase, ...(this.observer && next && { transactionId: next.transactionId }) });
      if (outcome === "stale" || outcome === "expired") observe(this.observer, {
        event: "lease_rejected", component: "reference", transactionId: next?.transactionId,
      });
      if (this.observer && (next || uncertainAt !== undefined)) {
        const classification: ProcessingOutcome = uncertainAt !== undefined ? "unknown" : outcome === "recoverable" ? "retryable"
          : outcome === "stale" || outcome === "expired" || outcome === "blocked" ? "permanent" : "confirmed";
        observe(this.observer, { event: "duration", component: "reference", outcome: classification,
          seconds: ((uncertainAt ?? this.clock.now()) - started) / 1000 });
      }
      return outcome;
    };
    if (!mayProcess()) return "idle";

    const token = randomUUID();
    try {
      await this.uow.run(async ({ jobs }) => {
        if (!mayProcess()) return;
        const job = await jobs.claim(token);
        if (job) {
          next = { transactionId: job.transactionId, token };
          if (job.attempts > 1n) claimRetry = { reason: job.retryReason ?? "lease_expired", attempt: job.attempts.toString() };
        }
      }, budget);
    } catch (error) {
      if (!(error instanceof FinancialTransactionError) || error.kind !== "commit-unknown") {
        return result("recoverable", "claim");
      }
      if (this.observer) markUncertain();
      this.emit({ outcome: "uncertain-claim", phase: "claim" });
      if (!next || budget.remaining() <= 0) return result("recoverable", "claim");
      const provisional = next;
      try {
        const known = await this.uow.run(({ jobs }) => jobs.confirmClaim(provisional), budget);
        if (!known) return result("recoverable", "claim");
      } catch {
        return result("recoverable", "claim");
      }
    }
    if (!next) return "idle";
    this.emit({ outcome: "claimed", phase: "claim", ...(this.observer && { transactionId: next.transactionId }) });

    if (!mayProcess()) {
      const claim = next;
      // No continuation started for this token.
      try {
        const released = await this.uow.run(({ jobs }) => jobs.update(claim, { action: "release" }), budget);
        return result(released ? "released" : "stale");
      } catch {
        return result("recoverable");
      }
    }
    if (claimRetry) observe(this.observer, {
      ...claimRetry, event: "retry", component: "reference", transactionId: next.transactionId,
    });
    return result(await this.continueClaim(next, budget, () => { if (this.observer) markUncertain(); }));
  }

  private async continueClaim(claim: ReferenceClaim, budget: OperationBudget, markUncertain: () => void): Promise<Result> {
    let unresolved = false;
    let retry: RetryReason | undefined;
    for (let attempt = 1; attempt <= 3 && budget.remaining() > 0; attempt++) {
      if (retry) observe(this.observer, {
        event: "retry", component: "reference", reason: retry, attempt, transactionId: claim.transactionId,
      });
      try {
        let overdue = false;
        try {
          return await this.uow.run(repos => this.continueInTransaction(repos, claim, () => { overdue = true; }), budget);
        } finally {
          if (overdue) this.emit({ outcome: "overdue", phase: "continuation" });
        }
      } catch (error) {
        if (error instanceof FinancialTransactionError && error.kind === "rolled-back") {
          if (error.cause instanceof StopContinuation) return error.cause.result;
          const integrity = error.cause instanceof ReferenceIntegrity ? error.cause.code
            : error.cause instanceof InvalidReversalEvidence ? "REFERENCE_EFFECT_MISMATCH" : undefined;
          if (integrity) {
            this.emit({ outcome: "integrity", phase: "continuation", code: integrity });
            return unresolved ? "recoverable" : this.afterRollback(claim, budget, integrity);
          }
          const code = retryCode(error.cause);
          if (!code) return "recoverable";
          if (attempt === 3) return unresolved ? "recoverable" : this.afterRollback(claim, budget);
          this.emit({ outcome: "retry", phase: "continuation", attempt, code });
          const wait = this.clock.random() * (attempt === 1 ? 50 : 100);
          if (wait >= budget.remaining()) return "recoverable";
          await this.clock.sleep(wait);
          retry = code;
          continue;
        }

        unresolved = true;
        markUncertain();
        const boundary = error instanceof FinancialTransactionError && error.kind === "commit-unknown" ? "commit"
          : error instanceof FinancialTransactionError && error.kind === "rollback-unknown" ? "rollback"
          : "unconfirmed";
        this.emit({ outcome: "uncertain", phase: "continuation", boundary });
        const observed = await this.observe(claim, budget);
        if (observed !== "arbitrate") return observed;
        retry = "commit_unknown";
      }
    }
    return "recoverable";
  }

  private async continueInTransaction(
    repos: ReferenceRepositories, claim: ReferenceClaim, markOverdue: () => void,
  ): Promise<Result> {
    const { job, at, wager, transaction, wallet, initial } = await lockedState(repos, claim);
    if (at >= job.expiresAt) markOverdue();
    const events = await absentEffects(repos, transaction.id);
    const trace = pendingTrace(wager, events);
    const decision = await decideWager(repos, transaction, wallet, at, job.expiresAt);
    if (decision.status === "PENDING_REFERENCE") {
      const dueAt = referenceDueAt(at, job.expiresAt, referenceDelayMs(job.attempts, this.clock.random));
      await this.fence(repos, claim, { action: "reschedule", dueAt, code: "REFERENCE_RECHECK" });
      return "recheck";
    }
    const snapshot: ResultSnapshot = await persistWagerTerminal(repos, transaction, wallet, decision, at, trace, randomUUID, initial);
    await this.fence(repos, claim, { action: "complete" });
    return snapshot.status === "PROCESSED" ? "processed" : "rejected";
  }

  private async observe(claim: ReferenceClaim, budget: OperationBudget): Promise<Result | "arbitrate"> {
    if (budget.remaining() <= 0) return "recoverable";
    try {
      await this.uow.run(async repos => {
        await lockedState(repos, claim);
        await absentEffects(repos, claim.transactionId);
      }, budget);
      // Only another guarded transaction with the same token can run an effect.
      return "arbitrate";
    } catch (error) {
      if (error instanceof FinancialTransactionError && error.kind === "rolled-back") {
        if (error.cause instanceof StopContinuation) return error.cause.result;
        if (error.cause instanceof ReferenceIntegrity) {
          this.emit({ outcome: "integrity", phase: "continuation", code: error.cause.code });
        }
      }
      return "recoverable";
    }
  }

  private async afterRollback(
    claim: ReferenceClaim, budget: OperationBudget, code?: ReferenceIntegrityCode,
  ): Promise<Result> {
    if (budget.remaining() <= 0) return "recoverable";
    let overdue = false;
    try {
      return await this.uow.run(async repos => {
        const { job, at } = await lockedState(repos, claim);
        overdue = at >= job.expiresAt;
        await absentEffects(repos, claim.transactionId);
        if (code) {
          await this.fence(repos, claim, { action: "block", code });
          return "blocked";
        }
        const dueAt = referenceDueAt(at, job.expiresAt, referenceDelayMs(job.attempts, this.clock.random));
        await this.fence(repos, claim, { action: "reschedule", dueAt, code: "REFERENCE_INFRASTRUCTURE" });
        return "recoverable";
      }, budget);
    } catch (error) {
      if (error instanceof FinancialTransactionError && error.kind === "rolled-back") {
        return error.cause instanceof StopContinuation ? error.cause.result : "recoverable";
      }
      this.emit({ outcome: "uncertain", phase: "continuation", boundary: "unconfirmed" });
      const observed = await this.observe(claim, budget);
      return observed === "arbitrate" ? "recoverable" : observed;
    } finally {
      if (overdue) this.emit({ outcome: "overdue", phase: "continuation" });
    }
  }

  private async fence(repos: ReferenceRepositories, claim: ReferenceClaim, update: ReferenceUpdate) {
    if (!await repos.jobs.update(claim, update)) throw new StopContinuation("stale");
  }

  private emit(event: ReferenceDiagnostic) {
    // Observers must never decide whether a database transaction commits.
    try { this.diagnostics(event); } catch { /* Ignore observer failure. */ }
  }
}
