import { randomUUID } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { FinancialEngine } from "../../application/financial-engine";
import type { OpenWallet } from "../../application/open-wallet";
import { FinancialTransactionError, InfrastructureUnavailable } from "../../application/operation-recovery";
import {
  IntegrityRepresentationError, InvalidLedgerCursor, WalletAlreadyExists, type FinancialReads,
} from "../../application/persistence";
import { isBusinessId, validateWagerCommand } from "../../application/wager-command";
import { Money, MoneyError } from "../../domain/money";
import { TransactionContractError } from "../../domain/wager-transaction";
import {
  TransactionDeadlineExceeded, UnconfirmedCommit, UnconfirmedRollback,
} from "../../../shared/infrastructure/persistence/postgres-database";
import { InvalidWireJson } from "../../../shared/infrastructure/wire/strict-json";
import { observe, type OperationalObserver } from "../../../shared/application/operational-observer";
import { encodeCursor, ledgerOptions } from "./ledger-cursor";
import { publicLedgerEntry, publicWager, publicWallet } from "./representations";
import { header, HttpInputError, jsonBody, noBody, queryParams, readCorrelation, routeId, splitTarget } from "./request";

type Fields = Record<string, unknown>;
type HttpResult = Readonly<{ status: number; body: unknown }>;
type ReconciliationLabels = Readonly<{ role: "api"; outcome: "mismatch" }>;
type MismatchLog = ReconciliationLabels & Readonly<{ event: "wallet_reconciliation_mismatch"; correlationId: string }>;

export interface FinancialHttpDiagnostics {
  log(event: MismatchLog): void;
  // A zero add records a successful observation with no mismatch.
  add(name: "reconciliation_mismatches_total", labels: ReconciliationLabels, count: 0 | 1): void;
}

export type FinancialHttpServices = Readonly<{
  openWallet: OpenWallet;
  financialEngine: FinancialEngine;
  reads: FinancialReads;
}>;

type HttpOutcome = "success" | "invalid" | "conflict" | "missing" | "rejected" | "unavailable" | "error";
export type HttpOperations = Readonly<{
  ready(): Promise<boolean>;
  draining(): boolean;
  track<T>(work: Promise<T>): Promise<T>;
  observer: OperationalObserver;
  log(outcome: HttpOutcome, correlationId: string): void;
}>;

function result(status: number, body: unknown): HttpResult {
  return { status, body };
}

function errorResult(status: number, code: string, correlationId: string, transaction?: Fields): HttpResult {
  return result(status, {
    error: { code, retryable: status === 503, correlationId },
    ...(transaction && { transaction }),
  });
}

function isUnavailable(error: unknown): boolean {
  if (error instanceof FinancialTransactionError && error.kind === "rollback-unknown") return true;
  if (error instanceof InfrastructureUnavailable || error instanceof UnconfirmedCommit ||
      error instanceof UnconfirmedRollback || error instanceof TransactionDeadlineExceeded) return true;
  if (!(error instanceof Error)) return false;
  if (error.name === "KnexTimeoutError") return true;
  const code = "code" in error ? error.code : undefined;
  return typeof code === "string" && /^(?:08[A-Z0-9]{3}|53[A-Z0-9]{3}|57P0[123]|E(?:CONNRESET|CONNREFUSED|TIMEDOUT|HOSTUNREACH|NETUNREACH|PIPE))$/.test(code);
}

function mapError(error: unknown, correlationId: string): HttpResult {
  if (error instanceof HttpInputError || error instanceof TransactionContractError) {
    return errorResult(400, error.code, correlationId);
  }
  if (error instanceof InvalidWireJson) return errorResult(400, "INVALID_PAYLOAD", correlationId);
  if (error instanceof InvalidLedgerCursor) return errorResult(400, "INVALID_CURSOR", correlationId);
  if (error instanceof WalletAlreadyExists) return errorResult(409, error.code, correlationId);
  if (error instanceof IntegrityRepresentationError) return errorResult(500, "INTEGRITY_REPRESENTATION_ERROR", correlationId);
  if (isUnavailable(error)) return errorResult(503, "INFRASTRUCTURE_UNAVAILABLE", correlationId);
  return errorResult(500, "INTERNAL_ERROR", correlationId);
}

function exactObject(value: unknown, keys: readonly string[]): value is Fields {
  return typeof value === "object" && value !== null && !Array.isArray(value) &&
    Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
}

function openingMoney(value: unknown): Money {
  if (!exactObject(value, ["amount", "currency"]) || typeof value.amount !== "string" || value.currency !== "BRL") {
    throw new HttpInputError("INVALID_MONEY");
  }
  try {
    return Money.from({ amount: value.amount, currency: value.currency });
  } catch (error) {
    if (error instanceof MoneyError) throw new HttpInputError("INVALID_MONEY");
    throw error;
  }
}

export function financialHttp(services: FinancialHttpServices, diagnostics: FinancialHttpDiagnostics, operations?: HttpOperations) {
  const { openWallet, financialEngine, reads } = services;
  const reconciliationLabels = { role: "api", outcome: "mismatch" } as const;
  async function dispatch(request: IncomingMessage, correlationId: string): Promise<HttpResult> {
    const [path, rawQuery] = splitTarget(request.url ?? "");
    const notFound = () => errorResult(404, "RESOURCE_NOT_FOUND", correlationId);
    const method = request.method;

    if (method === "POST" && path === "/wallets") {
      queryParams(rawQuery, []);
      const input = await jsonBody(request);
      if (!exactObject(input, ["playerId", "initialBalance"]) || !isBusinessId(input.playerId)) throw new HttpInputError();
      const wallet = await openWallet.execute({
        playerId: input.playerId, initialBalance: openingMoney(input.initialBalance), correlationId,
      });
      return result(201, publicWallet(wallet));
    }

    if (method === "POST" && path === "/wagering/transactions") {
      queryParams(rawQuery, []);
      const idempotencyKey = header(request, "idempotency-key");
      const input = await jsonBody(request);
      if (Object.hasOwn(input, "idempotencyKey")) throw new HttpInputError();
      const command = { ...input, idempotencyKey };
      const metadata = { correlationId };
      const outcome = await financialEngine.execute(command, metadata).catch(error => {
        if (error instanceof MoneyError) {
          // Distinguish command validation from a Money failure during processing.
          try {
            validateWagerCommand(command, metadata);
          } catch (validationError) {
            if (validationError instanceof MoneyError) throw new HttpInputError("INVALID_MONEY");
            throw validationError;
          }
        }
        throw error;
      });
      if (outcome.outcome === "conflict") return errorResult(409, outcome.code, correlationId);
      const { transactionId, status, balance } = outcome.snapshot;
      const transaction = { transactionId, status, balance, idempotentReplay: outcome.idempotentReplay };
      if (outcome.snapshot.status === "REJECTED" || outcome.snapshot.status === "FAILED") {
        const { failureCode } = outcome.snapshot;
        return errorResult(status === "REJECTED" ? 422 : 500, failureCode, correlationId, { ...transaction, failureCode });
      }
      return result(status === "PROCESSED" ? 200 : 202, transaction);
    }

    const walletPath = /^\/wallets\/([^/]*)(?:\/(ledger|reconciliation))?$/.exec(path);
    if (walletPath && (walletPath[2] === "reconciliation" ? method === "POST" : method === "GET")) {
      const walletId = routeId(walletPath[1]);
      const route = walletPath[2];
      const query = queryParams(rawQuery, route === "ledger" ? ["limit", "cursor"] : []);
      await noBody(request);
      if (route === "ledger") {
        const { cursor, limit } = ledgerOptions(walletId, query);
        const page = await reads.listLedger(walletId, limit, cursor);
        return page ? result(200, {
          walletId, highWaterVersion: page.highWater, entries: page.entries.map(publicLedgerEntry),
          nextCursor: page.nextCursor ? encodeCursor(page.nextCursor, limit) : null,
        }) : notFound();
      }
      if (route === "reconciliation") {
        const reconciliation = await reads.reconcile(walletId);
        if (!reconciliation) return notFound();
        if (!reconciliation.consistent) {
          // Observer failures must not replace the confirmed read or prevent the other signal.
          try {
            diagnostics.log({ event: "wallet_reconciliation_mismatch", correlationId, ...reconciliationLabels });
          } catch { /* The sink owns its delivery failures. */ }
        }
        try {
          diagnostics.add("reconciliation_mismatches_total", reconciliationLabels, reconciliation.consistent ? 0 : 1);
        } catch { /* The sink owns its delivery failures. */ }
        observe(operations?.observer, {
          event: "reconciliation", outcome: reconciliation.consistent ? "consistent" : "mismatch", correlationId, walletId,
        });
        return result(200, reconciliation);
      }
      const wallet = await reads.getWallet(walletId);
      return wallet ? result(200, publicWallet(wallet)) : notFound();
    }

    const wagerPath = /^\/wagering\/transactions\/([^/]*)$/.exec(path);
    const providerPath = /^\/providers\/([^/]*)\/wagering\/transactions\/([^/]*)$/.exec(path);
    if (method === "GET" && (wagerPath || providerPath)) {
      queryParams(rawQuery, []);
      await noBody(request);
      const wager = providerPath
        ? await reads.getProviderWager(routeId(providerPath[1]), routeId(providerPath[2]))
        : await reads.getWager(routeId(wagerPath![1]));
      return wager ? result(200, publicWager(wager)) : notFound();
    }
    return notFound();
  }

  return async (request: IncomingMessage, response: ServerResponse): Promise<void> => {
    let correlationId: string = randomUUID();
    let output: HttpResult;
    try {
      correlationId = readCorrelation(request) ?? correlationId;
      const [path, rawQuery] = splitTarget(request.url ?? "");
      if (operations && request.method === "GET" && (path === "/health/live" || path === "/health/ready")) {
        queryParams(rawQuery, []);
        await noBody(request);
        const ready = path === "/health/live" || (await operations.ready() && !operations.draining());
        output = ready ? result(200, { status: "ok", correlationId }) :
          result(503, { status: "unavailable", code: "INFRASTRUCTURE_UNAVAILABLE", correlationId });
      } else if (operations?.draining()) {
        output = errorResult(503, "INFRASTRUCTURE_UNAVAILABLE", correlationId);
      } else {
        const work = dispatch(request, correlationId);
        output = await (operations ? operations.track(work) : work);
      }
    } catch (error) {
      output = mapError(error, correlationId);
    }

    try { operations?.log(httpOutcome(output.status), correlationId); } catch { /* Logs never control the response. */ }
    if (response.destroyed) return;
    if (!request.readableEnded) {
      response.setHeader("Connection", "close");
      request.resume();
    }
    response.statusCode = output.status;
    response.setHeader("Content-Type", "application/json; charset=utf-8");
    response.setHeader("X-Correlation-ID", Buffer.from(correlationId).toString("latin1"));
    response.end(JSON.stringify(output.body));
  };
}

function httpOutcome(status: number): HttpOutcome {
  switch (status) {
    case 400: return "invalid";
    case 404: return "missing";
    case 409: return "conflict";
    case 422: return "rejected";
    case 503: return "unavailable";
    default: return status < 400 ? "success" : "error";
  }
}
