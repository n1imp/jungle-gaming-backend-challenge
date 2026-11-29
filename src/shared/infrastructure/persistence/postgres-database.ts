import type { EntityManager, MikroORM } from "@mikro-orm/postgresql";
import type { Knex } from "knex";
import type { Client } from "pg";
import {
  lockConflict, observe, type OperationalObserver, type ProcessingOutcome,
} from "../../application/operational-observer";

type Budget = Readonly<{ remaining(): number; signal?: AbortSignal }>;
type PgConnection = Client & { processID: number; __knex__disposed?: Error };
type Finish = "COMMIT" | "ROLLBACK";

// Allows a controlled test to interrupt the acknowledgment boundary of a real transaction.
export type TransactionBoundary = (verb: Finish, finish: () => Promise<void>, backendPid: number) => Promise<void>;

export class UnconfirmedCommit extends Error {
  constructor(cause: unknown) {
    super("PostgreSQL commit was not confirmed", { cause });
  }
}

export class UnconfirmedRollback extends AggregateError {
  constructor(workError: unknown, rollbackError: unknown) {
    super([workError, rollbackError], "PostgreSQL rollback was not confirmed");
  }
}

export class ConfirmedRollback extends Error {
  constructor(cause: unknown) {
    super("PostgreSQL rolled back the transaction", { cause });
  }
}

export class TransactionDeadlineExceeded extends Error {
  constructor() {
    super("PostgreSQL transaction exceeded the operation deadline");
  }
}

export class PostgresDatabase {
  constructor(
    private readonly orm: MikroORM,
    private readonly boundary?: TransactionBoundary,
    private readonly observer?: OperationalObserver,
    private readonly commitComponent: "sql" | "outbox" | "reference" = "sql",
  ) {}

  async transaction<T>(
    mode: "write" | "snapshot",
    work: (em: EntityManager, sql: Knex.Transaction) => Promise<T>,
    budget?: Budget,
    observed = true,
  ): Promise<T> {
    const observer = observed ? this.observer : undefined;
    const started = observer ? performance.now() : 0;
    const em = this.orm.em.fork({ clear: true, useContext: false });
    const knex = em.getConnection("write").getKnex();
    const pool = knex.client.pool;
    if (!pool) throw new Error("Missing PostgreSQL connection pool");
    budget?.signal?.throwIfAborted();
    if (budget && budget.remaining() <= 0) throw new TransactionDeadlineExceeded();

    // Own the pool lease until we have checked the server acknowledgment. Knex
    // must not return an uncertain connection to the pool on its own.
    const lease = pool.acquire();
    let connection: PgConnection | undefined;
    let sql: Knex.Transaction | undefined;
    let closing: Promise<void> | undefined;
    let deadlineReached = false;
    let committing = false;
    let durationOutcome: ProcessingOutcome = "retryable";
    const discard = (cause: unknown) => {
      if (!connection) {
        lease.abort();
        return;
      }
      connection.__knex__disposed = cause instanceof Error ? cause : new Error("Unusable PostgreSQL connection");
      closing ??= connection.end();
    };
    const abort = () => discard(budget?.signal?.reason);
    const timer = budget && setTimeout(() => {
      deadlineReached = true;
      discard(new TransactionDeadlineExceeded());
    }, Math.ceil(budget.remaining()));
    budget?.signal?.addEventListener("abort", abort, { once: true });
    const checkBudget = () => {
      budget?.signal?.throwIfAborted();
      if (deadlineReached || (budget && budget.remaining() <= 0)) throw new TransactionDeadlineExceeded();
    };

    try {
      const acquired: PgConnection = await lease.promise;
      connection = acquired;
      checkBudget();
      sql = await knex.transaction({ connection });
      // Handle executionPromise together with the wire response when finishing.
      // Knex can reject it first, for example if a connection drops during BEGIN.
      void sql.executionPromise.catch(() => {});
      await sql.raw(mode === "snapshot"
        ? "SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY"
        : "SET TRANSACTION ISOLATION LEVEL READ COMMITTED");
      if (budget) {
        await sql.raw("SET LOCAL lock_timeout = '2s'");
        await sql.raw("SET LOCAL statement_timeout = '5s'");
      }
      em.setTransactionContext(sql);
      const outcome = await work(em, sql);
      await em.flush();
      // A callback that caught a statement failure cannot turn an aborted UoW
      // into a success when PostgreSQL accepts COMMIT as ROLLBACK.
      await sql.raw("SELECT 1");
      checkBudget();
      committing = true;
      await this.finish(sql, "COMMIT", acquired.processID, checkBudget);
      durationOutcome = "confirmed";
      return outcome;
    } catch (error) {
      if (committing) {
        durationOutcome = "unknown";
        observe(observer, { event: "commit_unknown", component: this.commitComponent });
        discard(error);
        throw new UnconfirmedCommit(error);
      }
      const sqlstate_class = lockConflict(error);
      if (sqlstate_class) observe(observer, { event: "lock_conflict", sqlstate_class });
      if (closing || !sql || !connection) {
        if (connection) discard(error);
        checkBudget();
        throw error;
      }
      try {
        await this.finish(sql, "ROLLBACK", connection.processID);
        durationOutcome = "rollback";
      } catch (rollbackError) {
        durationOutcome = "unknown";
        discard(rollbackError);
        checkBudget();
        throw new UnconfirmedRollback(error, rollbackError);
      }
      checkBudget();
      if (budget) throw new ConfirmedRollback(error);
      throw error;
    } finally {
      if (observer) observe(observer, {
        event: "duration", component: "sql", outcome: durationOutcome, seconds: (performance.now() - started) / 1000,
      });
      clearTimeout(timer);
      budget?.signal?.removeEventListener("abort", abort);
      em.resetTransactionContext();
      em.clear();
      if (connection) {
        try {
          await closing;
        } finally {
          await knex.client.releaseConnection(connection);
        }
      }
    }
  }

  private async finish(sql: Knex.Transaction, verb: Finish, pid: number, beforeSend?: () => void): Promise<void> {
    let sent = false;
    let acknowledged = false;
    const send = async () => {
      if (sent) throw new Error("PostgreSQL transaction finish already sent");
      beforeSend?.();
      sent = true;
      // Knex suppresses the wire response for rollback() with no argument.
      // A private marker preserves the response without hiding a server failure.
      const rolledBack = new Error("Explicit PostgreSQL rollback");
      const completion = sql.executionPromise.catch(error => {
        if (verb === "ROLLBACK" && error === rolledBack) return;
        throw error;
      });
      const [query] = await Promise.all([verb === "COMMIT" ? sql.commit() : sql.rollback(rolledBack), completion]);
      // The pinned Knex PG dialect returns its low-level query wrapper here.
      const result = query as { response?: { command: string } } | undefined;
      if (result?.response?.command !== verb) throw new Error("Unexpected PostgreSQL transaction acknowledgment");
      acknowledged = true;
    };
    if (this.boundary) await this.boundary(verb, send, pid);
    else await send();
    if (!acknowledged) throw new Error("Missing PostgreSQL transaction acknowledgment");
  }
}

export function isPgViolation(error: unknown, code: string, constraint: string): boolean {
  return typeof error === "object" && error !== null && "code" in error && error.code === code &&
    "constraint" in error && error.constraint === constraint;
}
