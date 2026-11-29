import { MikroORM } from "@mikro-orm/postgresql";
import type { FinancialRepositories, FinancialUnitOfWork } from "../financial/application/persistence";
import { OpenWallet } from "../financial/application/open-wallet";
import { financialReads } from "../financial/infrastructure/persistence/financial-reads";
import { ledgerRepository, wagerRepository, walletRepository } from "../financial/infrastructure/persistence/financial-repositories";
import { walletEntity } from "../financial/infrastructure/persistence/wallet-record";
import {
  inboxRepository, outboxRepository, pendingReferenceRepository,
} from "../messaging/infrastructure/persistence/messaging-repositories";
import { databaseUrl } from "../shared/infrastructure/persistence/database-config";
import { PostgresDatabase } from "../shared/infrastructure/persistence/postgres-database";

type Repositories = Omit<FinancialRepositories, "outbox"> & {
  readonly inbox: Omit<ReturnType<typeof inboxRepository>, "assertComplete">;
  readonly outbox: ReturnType<typeof outboxRepository>;
  readonly pendingReferences: ReturnType<typeof pendingReferenceRepository>;
};

export async function createPostgresPersistence(runtimeUrl = databaseUrl("runtime")) {
  const orm = await MikroORM.init({
    clientUrl: databaseUrl("runtime", { JUNGLE_DB_RUNTIME_URL: runtimeUrl }),
    entities: [walletEntity], allowGlobalContext: false, debug: false,
  });
  const database = new PostgresDatabase(orm);
  const unitOfWork = {
    run<T>(work: (repositories: Repositories) => Promise<T>): Promise<T> {
      return database.transaction("write", async (em, sql) => {
        const wagers = wagerRepository(sql);
        const inbox = inboxRepository(sql);
        const result = await work({
          wallets: walletRepository(em, sql), wagers, ledger: ledgerRepository(sql),
          inbox, outbox: outboxRepository(sql), pendingReferences: pendingReferenceRepository(sql),
        });
        await wagers.assertComplete();
        await inbox.assertComplete();
        return result;
      });
    },
  } satisfies FinancialUnitOfWork;
  return {
    unitOfWork, reads: financialReads(database), openWallet: new OpenWallet(unitOfWork),
    close: () => orm.close(),
  };
}
