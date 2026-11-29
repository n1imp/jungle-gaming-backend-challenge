import { setTimeout as delay } from "node:timers/promises";
import { lockConflict, observe, type OperationalObserver, type RetryReason } from "../../shared/application/operational-observer";

export type OperationBudget = Readonly<{
  remaining(): number;
  signal?: AbortSignal;
}>;

export class FinancialTransactionError extends Error {
  constructor(
    readonly kind: "rolled-back" | "commit-unknown" | "rollback-unknown" | "deadline",
    cause: unknown,
  ) {
    super("Financial transaction " + kind, { cause });
  }
}

export class InfrastructureUnavailable extends Error {
  readonly code = "INFRASTRUCTURE_UNAVAILABLE";
  readonly retryable = true;

  constructor(cause?: unknown) {
    super("Financial operation could not be confirmed within its retry budget", { cause });
  }
}

// Reserved for an explicit application diagnosis. SQL, mapping and unknown
// failures do not acquire this type. No production classifier is wired.
export class DiagnosedPermanentFailure extends Error {}

export class UnresolvedWagerReservation extends Error {
  constructor() {
    super("Wager conflict without a matching provider identity");
  }
}

type Runtime = Readonly<{
  now(): number;
  random(): number;
  sleep(ms: number, signal?: AbortSignal): Promise<void>;
}>;
const system: Runtime = {
  now: () => performance.now(),
  random: Math.random,
  sleep: (ms, signal) => delay(ms, undefined, { signal }),
};

type Operation<T> = Readonly<{
  attempt(budget: OperationBudget): Promise<T>;
  recover?(budget: OperationBudget): Promise<T | undefined>;
  recordFailure?(budget: OperationBudget): Promise<T>;
}>;

function transient(cause: unknown): boolean {
  return lockConflict(cause) !== undefined;
}

export async function runFinancialOperation<T>(
  operation: Operation<T>, signal?: AbortSignal, runtime = system, observer?: OperationalObserver,
): Promise<T> {
  const deadline = runtime.now() + 10_000;
  const budget: OperationBudget = { remaining: () => deadline - runtime.now(), signal };
  let lastError: unknown;
  let unresolvedCommit: unknown[] | undefined;
  let perform = operation.attempt;
  let retry: RetryReason | undefined;
  for (let attempt = 1; attempt <= 3; attempt++) {
    signal?.throwIfAborted();
    if (budget.remaining() <= 0) break;
    if (retry) observe(observer, { event: "retry", component: "sql", reason: retry, attempt });
    try {
      return await perform(budget);
    } catch (error) {
      signal?.throwIfAborted();
      if (error instanceof FinancialTransactionError && error.kind === "commit-unknown") unresolvedCommit ??= [];
      unresolvedCommit?.push(error);
      if (!(error instanceof FinancialTransactionError) || error.kind === "rollback-unknown") {
        if (unresolvedCommit) break;
        throw error;
      }
      lastError = error;
      if (error.kind === "deadline") break;
      if (error.kind === "commit-unknown") {
        if (budget.remaining() <= 0 || !operation.recover) break;
        try {
          const recovered = await operation.recover(budget);
          if (recovered !== undefined) return recovered;
        } catch (lookupError) {
          signal?.throwIfAborted();
          unresolvedCommit?.push(lookupError);
          if (!(lookupError instanceof FinancialTransactionError)) break;
          if (lookupError.kind === "deadline") break;
          if (lookupError.kind === "rolled-back" && !transient(lookupError.cause)) break;
        }
        // A missing row is inconclusive. Only the same unique reservation can retry.
        retry = "commit_unknown";
        continue;
      }

      // A later rollback cannot establish that the earlier COMMIT had no effect.
      if (!unresolvedCommit && error.cause instanceof DiagnosedPermanentFailure &&
          operation.recordFailure && perform !== operation.recordFailure) {
        perform = operation.recordFailure;
        retry = "diagnosed_permanent";
        continue;
      }
      if (!(error.cause instanceof UnresolvedWagerReservation) && !transient(error.cause)) {
        if (unresolvedCommit) break;
        throw error.cause;
      }
      if (attempt === 3) break;
      const backoff = runtime.random() * (attempt === 1 ? 50 : 100);
      if (backoff >= budget.remaining()) break;
      try {
        await runtime.sleep(backoff, signal);
        retry = lockConflict(error.cause) ?? "reservation_unresolved";
      } catch (sleepError) {
        signal?.throwIfAborted();
        if (unresolvedCommit) {
          unresolvedCommit.push(sleepError);
          break;
        }
        throw sleepError;
      }
    }
  }
  const cause = unresolvedCommit && unresolvedCommit.length > 1
    ? new AggregateError(unresolvedCommit, "Financial COMMIT remains unresolved")
    : lastError;
  throw new InfrastructureUnavailable(cause);
}
