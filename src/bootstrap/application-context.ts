import "reflect-metadata";
import { Module, type DynamicModule } from "@nestjs/common";
import { NestFactory } from "@nestjs/core";
import { OpenWallet } from "../financial/application/open-wallet";
import { FinancialEngine } from "../financial/application/financial-engine";

export const FINANCIAL_READS = Symbol("FINANCIAL_READS");
const POSTGRES_PERSISTENCE = Symbol("POSTGRES_PERSISTENCE");

type PostgresPersistence = Awaited<ReturnType<typeof import("./postgres").createPostgresPersistence>>;

@Module({})
export class BootstrapModule {
  static withPostgres(runtimeUrl?: string): DynamicModule {
    return {
      module: BootstrapModule,
      providers: [
        {
          provide: FinancialEngine,
          inject: [POSTGRES_PERSISTENCE],
          useFactory: (persistence: PostgresPersistence) => persistence.financialEngine,
        },
        {
          provide: POSTGRES_PERSISTENCE,
          useFactory: async () => {
            const { createPostgresPersistence } = await import("./postgres");
            const persistence = await createPostgresPersistence(runtimeUrl);
            return { ...persistence, onModuleDestroy: persistence.close };
          },
        },
        {
          provide: OpenWallet,
          inject: [POSTGRES_PERSISTENCE],
          useFactory: (persistence: PostgresPersistence) => persistence.openWallet,
        },
        {
          provide: FINANCIAL_READS,
          inject: [POSTGRES_PERSISTENCE],
          useFactory: (persistence: PostgresPersistence) => persistence.reads,
        },
      ],
      exports: [OpenWallet, FinancialEngine, FINANCIAL_READS],
    };
  }
}

export function createApplicationContext(options?: { postgres: { runtimeUrl?: string } }) {
  const rootModule = options ? BootstrapModule.withPostgres(options.postgres.runtimeUrl) : BootstrapModule;
  return NestFactory.createApplicationContext(rootModule, { logger: false, abortOnError: false });
}
