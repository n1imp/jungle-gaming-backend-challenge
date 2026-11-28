import { IsolationLevel } from "@mikro-orm/core";
import type { EntityManager, MikroORM } from "@mikro-orm/postgresql";
import type { Knex } from "knex";

export class UnconfirmedCommit extends Error {
  constructor(cause: unknown) {
    super("PostgreSQL commit was not confirmed", { cause });
  }
}

export class PostgresDatabase {
  constructor(private readonly orm: MikroORM) {}

  async transaction<T>(
    mode: "write" | "snapshot",
    work: (em: EntityManager, sql: Knex.Transaction) => Promise<T>,
  ): Promise<T> {
    const readOnly = mode === "snapshot";
    const em = this.orm.em.fork({ clear: true, useContext: false });
    await em.begin({
      isolationLevel: readOnly ? IsolationLevel.REPEATABLE_READ : IsolationLevel.READ_COMMITTED,
      readOnly,
    });
    let committing = false;
    try {
      const sql = em.getTransactionContext<Knex.Transaction>();
      if (!sql) throw new Error("Missing PostgreSQL transaction context");
      const outcome = await work(em, sql);
      // Detect a statement failure that the callback caught before a COMMIT can silently roll back.
      await sql.raw("SELECT 1");
      committing = true;
      await em.commit();
      return outcome;
    } catch (error) {
      if (committing) throw new UnconfirmedCommit(error);
      try {
        await em.rollback();
      } catch (rollbackError) {
        throw new AggregateError([error, rollbackError], "PostgreSQL rollback was not confirmed");
      }
      throw error;
    } finally {
      em.resetTransactionContext();
      em.clear();
    }
  }
}

export function isPgViolation(error: unknown, code: string, constraint: string): boolean {
  return typeof error === "object" && error !== null && "code" in error && error.code === code &&
    "constraint" in error && error.constraint === constraint;
}
