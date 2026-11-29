import type { MoneyProps } from "../domain/money";
import type { WalletLedgerEntry, WalletLedgerEntrySnapshot } from "../domain/wallet-ledger-entry";
import type { Wallet, WalletSnapshot } from "../domain/wallet";
import type { WagerTransaction, WagerTransactionSnapshot } from "../domain/wager-transaction";
import type { OperationBudget } from "./operation-recovery";

type FailureCode = NonNullable<WagerTransactionSnapshot["failureCode"]>;
type RejectionCode = Exclude<FailureCode, "PERMANENT_PROCESSING_FAILURE">;

export type ResultSnapshot = Readonly<{ snapshotVersion: 1; transactionId: string }> & (
  | Readonly<{ status: "PENDING_REFERENCE"; result: "ACCEPTED"; balance?: MoneyProps }>
  | Readonly<{ status: "PROCESSED"; result: "SUCCESS"; balance?: MoneyProps }>
  | Readonly<{ status: "REJECTED"; result: "BUSINESS_REJECTION"; failureCode: RejectionCode; balance?: MoneyProps }>
  | Readonly<{ status: "FAILED"; result: "PERMANENT_FAILURE"; failureCode: "PERMANENT_PROCESSING_FAILURE"; balance?: MoneyProps }>
);

export type WagerMetadata = Readonly<{
  resolvedWalletId: string | null;
  initialResult: ResultSnapshot | null;
  terminalResult: ResultSnapshot | null;
}>;

export type PersistedWager = WagerMetadata & Readonly<{
  transaction: WagerTransaction;
  hashVersion: 1 | null;
}>;

export type WagerIdentity = Readonly<{ providerId: string; externalTransactionId: string; idempotencyKey: string }>;
export type IdentityReservation = Readonly<{ inserted: true }> | Readonly<{
  inserted: false;
  byKey: PersistedWager | undefined;
  byExternalId: PersistedWager | undefined;
}>;

export interface WalletRepository {
  insert(wallet: Wallet): Promise<void>;
  findByOwner(playerId: string, currency: string): Promise<Wallet | undefined>;
  lockAndRead(id: string): Promise<Wallet | undefined>;
  update(wallet: Wallet): Promise<void>;
}

export interface WagerRepository {
  insertOpening(transaction: WagerTransaction): Promise<void>;
  reserveExternal(transaction: WagerTransaction): Promise<IdentityReservation>;
  findIdentities(identity: WagerIdentity): Promise<Pick<Extract<IdentityReservation, { inserted: false }>, "byKey" | "byExternalId">>;
  findByProviderReference(providerId: string, externalTransactionId: string): Promise<PersistedWager | undefined>;
  findById(id: string): Promise<PersistedWager | undefined>;
  findRequestedWallet(id: string): Promise<string | undefined>;
  lockAndRead(id: string): Promise<PersistedWager | undefined>;
  findProcessedReversals(referenceTransactionId: string): Promise<readonly PersistedWager[]>;
  update(transaction: WagerTransaction, expectedStatus: "PENDING" | "PENDING_REFERENCE", metadata: WagerMetadata): Promise<void>;
}

export interface LedgerRepository {
  append(entry: WalletLedgerEntry): Promise<void>;
  findByTransactionId(id: string): Promise<WalletLedgerEntry | undefined>;
}

export type OutboxEvent = Readonly<{
  eventId: string;
  eventType: "WagerTransactionProcessed" | "WagerTransactionRejected" |
    "WagerTransactionPendingReference" | "WalletBalanceChanged";
  aggregateId: string;
  correlationId: string;
  causationId?: string;
  occurredAt: string;
  version: 1;
  data: Readonly<Record<string, unknown>>;
}>;

export interface OutboxWriter {
  enqueue(event: OutboxEvent, walletId: string): Promise<void>;
}

export interface FinancialRepositories {
  readonly wallets: WalletRepository;
  readonly wagers: WagerRepository;
  readonly ledger: LedgerRepository;
  readonly outbox: OutboxWriter;
}

export interface FinancialUnitOfWork {
  run<T>(work: (repositories: FinancialRepositories) => Promise<T>, budget?: OperationBudget): Promise<T>;
}

export interface WagerRepositories extends FinancialRepositories {
  readonly pendingReferences: { create(transactionId: string, ttlMs?: number): Promise<number> };
  databaseNow(): Promise<number>;
}

export interface WagerUnitOfWork {
  run<T>(work: (repositories: WagerRepositories) => Promise<T>, budget?: OperationBudget): Promise<T>;
}

export class WalletAlreadyExists extends Error {
  readonly code = "WALLET_ALREADY_EXISTS";

  constructor() {
    super("A wallet already exists for this player and currency");
  }
}

export type LedgerCursor = Readonly<{ walletId: string; highWater: number; lastVersion: number }>;
export class InvalidLedgerCursor extends RangeError {}
export class IntegrityRepresentationError extends RangeError {}

export type WagerRead = PersistedWager & Readonly<{ openingBalance?: MoneyProps }>;
export type LedgerPage = Readonly<{ highWater: number; entries: readonly WalletLedgerEntrySnapshot[]; nextCursor: LedgerCursor | null }>;
export type WalletReconciliation = Readonly<{
  walletId: string;
  storedBalance: MoneyProps;
  calculatedBalance: MoneyProps;
  difference: MoneyProps;
  consistent: boolean;
  checkedEntries: number;
}>;

export interface FinancialReads {
  getWallet(walletId: string): Promise<WalletSnapshot | undefined>;
  getWager(transactionId: string): Promise<WagerRead | undefined>;
  getProviderWager(providerId: string, externalTransactionId: string): Promise<WagerRead | undefined>;
  listLedger(walletId: string, limit?: number, cursor?: LedgerCursor): Promise<LedgerPage | undefined>;
  reconcile(walletId: string): Promise<WalletReconciliation | undefined>;
}
