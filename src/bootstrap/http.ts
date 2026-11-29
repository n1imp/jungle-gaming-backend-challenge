import "reflect-metadata";
import { Module, type DynamicModule } from "@nestjs/common";
import { NestFactory } from "@nestjs/core";
import type { Server } from "node:http";
import { financialHttp, type FinancialHttpDiagnostics, type FinancialHttpServices } from "../financial/infrastructure/http/financial-http";
import type { TransactionBoundary } from "../shared/infrastructure/persistence/postgres-database";
import { createPostgresPersistence } from "./postgres";

const HTTP_DATABASE = Symbol("HTTP_DATABASE");

type HttpOptions = Readonly<{
  runtimeUrl?: string;
  port?: number;
  diagnostics: FinancialHttpDiagnostics;
  transactionBoundary?: TransactionBoundary;
}>;

@Module({})
class HttpModule {
  static withPostgres({ runtimeUrl, transactionBoundary }: HttpOptions): DynamicModule {
    return {
      module: HttpModule,
      providers: [{
        provide: HTTP_DATABASE,
        useFactory: async () => {
          const persistence = await createPostgresPersistence(runtimeUrl, transactionBoundary);
          return { ...persistence, onModuleDestroy: persistence.close };
        },
      }],
    };
  }
}

export async function startFinancialHttp(options: HttpOptions) {
  // Nest loads the installed @nestjs/platform-express adapter by default.
  const app = await NestFactory.create(
    HttpModule.withPostgres(options),
    { bodyParser: false, logger: false, abortOnError: false },
  );
  let close: Promise<void> | undefined;
  const stop = () => close ??= app.close();
  try {
    app.getHttpAdapter().getInstance().disable("x-powered-by");
    // Handle the raw request before Express routes, params or parsers decode it.
    app.use(financialHttp(app.get<FinancialHttpServices>(HTTP_DATABASE), options.diagnostics));
    const server: Server = await app.listen(options.port ?? 0, "127.0.0.1");
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Expected a loopback HTTP listener");
    return { port: address.port, stop };
  } catch (error) {
    await stop();
    throw error;
  }
}
