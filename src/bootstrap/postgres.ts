import { MikroORM } from "@mikro-orm/postgresql";
import type { FinancialRepositories, FinancialUnitOfWork } from "../financial/application/persistence";
import { OpenWallet } from "../financial/application/open-wallet";
import { FinancialEngine } from "../financial/application/financial-engine";
import { FinancialTransactionError, type OperationBudget } from "../financial/application/operation-recovery";
import { financialReads } from "../financial/infrastructure/persistence/financial-reads";
import { ledgerRepository, wagerRepository, walletRepository } from "../financial/infrastructure/persistence/financial-repositories";
import { walletEntity } from "../financial/infrastructure/persistence/wallet-record";
import {
  inboxRepository, outboxRepository, pendingReferenceRepository,
} from "../messaging/infrastructure/persistence/messaging-repositories";
import { outboxDeliveryRepository } from "../messaging/infrastructure/persistence/outbox-delivery";
import { referenceJobs } from "../messaging/infrastructure/persistence/reference-jobs";
import { ReferenceWorker, type ReferenceDiagnostic } from "../messaging/application/reference-worker";
import { ReferenceScheduler, type ReferenceSchedule } from "../messaging/application/reference-scheduler";
import { databaseNow } from "../shared/infrastructure/persistence/postgres-values";
import { databaseUrl } from "../shared/infrastructure/persistence/database-config";
import {
  ConfirmedRollback, PostgresDatabase, TransactionDeadlineExceeded, UnconfirmedCommit, UnconfirmedRollback,
  type TransactionBoundary,
} from "../shared/infrastructure/persistence/postgres-database";

type Repositories = Omit<FinancialRepositories, "outbox"> & {
  readonly inbox: Omit<ReturnType<typeof inboxRepository>, "assertComplete">;
  readonly outbox: ReturnType<typeof outboxRepository>;
  readonly pendingReferences: ReturnType<typeof pendingReferenceRepository>;
  readonly deliveries: ReturnType<typeof outboxDeliveryRepository>;
  readonly jobs: ReturnType<typeof referenceJobs>;
  databaseNow(): Promise<number>;
};

export type PostgresApplicationOptions = Readonly<{
  pendingReferenceTtlMs?: number;
  referenceWorker?: ReferenceSchedule & Readonly<{ diagnostics?(event: ReferenceDiagnostic): void }>;
}>;

export async function createPostgresPersistence(
  runtimeUrl = databaseUrl("runtime"), boundary?: TransactionBoundary, options: PostgresApplicationOptions = {},
) {
  const orm = await MikroORM.init({
    clientUrl: databaseUrl("runtime", { JUNGLE_DB_RUNTIME_URL: runtimeUrl }),
    entities: [walletEntity], allowGlobalContext: false, debug: false,
  });
  const database = new PostgresDatabase(orm, boundary);
  const unitOfWork = {
    async run<T>(work: (repositories: Repositories) => Promise<T>, budget?: OperationBudget): Promise<T> {
      try {
        return await database.transaction("write", async (em, sql) => {
          const wagers = wagerRepository(sql);
          const inbox = inboxRepository(sql);
          const result = await work({
            wallets: walletRepository(em, sql), wagers, ledger: ledgerRepository(sql),
            inbox, outbox: outboxRepository(sql), pendingReferences: pendingReferenceRepository(sql),
            jobs: referenceJobs(sql), deliveries: outboxDeliveryRepository(sql), databaseNow: () => databaseNow(sql),
          });
          await wagers.assertComplete();
          await inbox.assertComplete();
          return result;
        }, budget);
      } catch (error) {
        if (!budget) throw error;
        if (error instanceof ConfirmedRollback) throw new FinancialTransactionError("rolled-back", error.cause);
        if (error instanceof UnconfirmedCommit) throw new FinancialTransactionError("commit-unknown", error);
        if (error instanceof UnconfirmedRollback) throw new FinancialTransactionError("rollback-unknown", error);
        if (error instanceof TransactionDeadlineExceeded) throw new FinancialTransactionError("deadline", error);
        throw error;
      }
    },
  } satisfies FinancialUnitOfWork;
  try {
    const financialEngine = new FinancialEngine(unitOfWork, undefined, undefined, options.pendingReferenceTtlMs);
    const worker = options.referenceWorker && new ReferenceWorker(unitOfWork, options.referenceWorker.diagnostics);
    const scheduler = worker && new ReferenceScheduler(worker, options.referenceWorker);
    const references = worker && scheduler ? { worker, scheduler } : undefined;
    let close: Promise<void> | undefined;
    return {
      unitOfWork, reads: financialReads(database), openWallet: new OpenWallet(unitOfWork), financialEngine, references,
      close: () => close ??= (async () => {
        if (scheduler && !await scheduler.stop()) {
          // Keep the pool available for in-flight work beyond a short custom grace.
          void scheduler.waitForIdle().then(() => orm.close()).catch(() => {});
          return;
        }
        await orm.close();
      })(),
    };
  } catch (error) {
    await orm.close();
    throw error;
  }
}
