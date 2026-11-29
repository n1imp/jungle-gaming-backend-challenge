import { MikroORM } from "@mikro-orm/postgresql";
import type { FinancialRepositories, FinancialUnitOfWork } from "../financial/application/persistence";
import type { WagerTransaction } from "../financial/domain/wager-transaction";
import { observe, type OperationalEvent, type OperationalObserver, type TraceIds } from "../shared/application/operational-observer";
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
  transactionBoundary?: TransactionBoundary;
  pendingReferenceTtlMs?: number;
  runtime?: Readonly<{ observer: OperationalObserver; component: "sql" | "reference" | "outbox" }>;
  referenceWorker?: ReferenceSchedule & Readonly<{ diagnostics?(event: ReferenceDiagnostic): void }>;
}>;

type Transition = Extract<OperationalEvent, { event: "wager_transition" }> & { transactionId: string };
const discardDriverLog = () => {};

export async function createPostgresPersistence(
  runtimeUrl = databaseUrl("runtime"), boundary?: TransactionBoundary, options: PostgresApplicationOptions = {},
) {
  const orm = await MikroORM.init({
    clientUrl: databaseUrl("runtime", { JUNGLE_DB_RUNTIME_URL: runtimeUrl }),
    entities: [walletEntity], allowGlobalContext: false, debug: false,
    ...(options.runtime && {
      connect: false,
      // Knex's default sink logs raw driver messages, including SQL. Runtime
      // diagnostics are emitted by the classified observer instead.
      driverOptions: { log: {
        debug: discardDriverLog, warn: discardDriverLog, error: discardDriverLog, deprecate: discardDriverLog,
      } },
    }),
  });
  const observer = options.runtime?.observer;
  const database = new PostgresDatabase(orm, boundary, observer, options.runtime?.component);
  const probes = boundary ? new PostgresDatabase(orm) : database;
  const unitOfWork = {
    async run<T>(work: (repositories: Repositories) => Promise<T>, budget?: OperationBudget): Promise<T> {
      const transitions: Transition[] = [];
      const traces = new Map<string, TraceIds>();
      const capture = ({ id, walletId, origin, status }: WagerTransaction) => {
        if (status === "PENDING") return;
        transitions.push({ event: "wager_transition", transactionId: id, walletId, origin: origin.type, status,
          ...(origin.type === "EXTERNAL" && { providerId: origin.providerId }) });
      };
      try {
        const outcome = await database.transaction("write", async (em, sql) => {
          const wagers = wagerRepository(sql);
          const inbox = inboxRepository(sql);
          const outbox = outboxRepository(sql);
          const result = await work({
            wallets: walletRepository(em, sql),
            wagers: observer ? {
              ...wagers,
              async insertOpening(transaction) {
                await wagers.insertOpening(transaction);
                capture(transaction);
              },
              async update(transaction, expectedStatus, metadata) {
                await wagers.update(transaction, expectedStatus, metadata);
                capture(transaction);
              },
            } : wagers,
            ledger: ledgerRepository(sql),
            inbox,
            outbox: observer ? {
              ...outbox,
              async enqueue(event, walletId) {
                await outbox.enqueue(event, walletId);
                if (event.eventType !== "WalletBalanceChanged" && typeof event.data.transactionId === "string") {
                  traces.set(event.data.transactionId, { correlationId: event.correlationId, eventId: event.eventId });
                }
              },
            } : outbox,
            pendingReferences: pendingReferenceRepository(sql),
            jobs: referenceJobs(sql, !!observer), deliveries: outboxDeliveryRepository(sql, !!observer),
            databaseNow: () => databaseNow(sql),
          });
          await wagers.assertComplete();
          await inbox.assertComplete();
          return result;
        }, budget);
        for (const transition of transitions) observe(observer, { ...transition, ...traces.get(transition.transactionId) });
        return outcome;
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
    const financialEngine = new FinancialEngine(unitOfWork, undefined, undefined, options.pendingReferenceTtlMs, observer);
    const worker = options.referenceWorker && new ReferenceWorker(unitOfWork, options.referenceWorker.diagnostics, undefined, observer);
    const scheduler = worker && new ReferenceScheduler(worker, options.referenceWorker);
    const references = worker && scheduler ? { worker, scheduler } : undefined;
    let close: Promise<void> | undefined;
    return {
      unitOfWork, reads: financialReads(database), openWallet: new OpenWallet(unitOfWork, undefined, undefined, observer),
      financialEngine, references,
      probe: () => probes.transaction("snapshot", async () => {}, probeBudget(), false),
      async backlog() {
        return probes.transaction("snapshot", async (_em, sql) => {
          const outbox = await outboxDeliveryRepository(sql).backlog();
          const reference = await referenceJobs(sql).backlog();
          return { outbox, reference };
        }, probeBudget(), false);
      },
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

function probeBudget() {
  const deadline = performance.now() + 2_000;
  return { remaining: () => deadline - performance.now() };
}
