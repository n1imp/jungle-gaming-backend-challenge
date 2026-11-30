import { randomUUID } from "node:crypto";
import { Money, MoneyError } from "../domain/money";
import { Wallet, type WalletSnapshot } from "../domain/wallet";
import { WalletLedgerEntry } from "../domain/wallet-ledger-entry";
import { WagerTransaction } from "../domain/wager-transaction";
import { balanceChangedData, integrationEvent } from "./integration-events";
import { runFinancialOperation } from "./operation-recovery";
import { WalletAlreadyExists, type FinancialUnitOfWork } from "./persistence";
import { isBusinessId } from "./wager-command";
import type { OperationalObserver } from "../../shared/application/operational-observer";

type OpenWalletCommand = Readonly<{
  playerId: string;
  initialBalance: Money;
  correlationId?: string;
}>;

function businessId(value: string): string {
  if (!isBusinessId(value)) throw new RangeError("Invalid business identifier");
  return value;
}

export class OpenWallet {
  constructor(
    private readonly unitOfWork: FinancialUnitOfWork,
    private readonly nextId: () => string = randomUUID,
    private readonly now: () => number = Date.now,
    private readonly observer?: OperationalObserver,
  ) {}

  async execute(command: OpenWalletCommand, signal?: AbortSignal): Promise<WalletSnapshot> {
    const { initialBalance } = command;
    // OPENING emits the H v1 financial events, whose currency is BRL.
    if (initialBalance.currency !== "BRL") throw new MoneyError("UNSUPPORTED_CURRENCY");
    const walletId = businessId(this.nextId());
    const playerId = businessId(command.playerId);
    const createdAt = this.now();
    const { wallet, initialEffect } = Wallet.open({ id: walletId, playerId, initialBalance, createdAt });
    const snapshot = wallet.toSnapshot();

    const result = await runFinancialOperation<WalletSnapshot | null>({
      attempt: budget => this.unitOfWork.run(async ({ wallets, wagers, ledger, outbox }) => {
        await wallets.insert(wallet);
        if (!initialEffect) return snapshot;

        const transactionId = businessId(this.nextId());
        const correlationId = businessId(command.correlationId ?? walletId);
        const opening = WagerTransaction.createOpening({ id: transactionId, walletId, playerId, createdAt, money: initialBalance });
        opening.markProcessed(undefined, createdAt);
        await wagers.insertOpening(opening);
        await ledger.append(WalletLedgerEntry.create(businessId(this.nextId()), transactionId, initialEffect));

        const envelope = { aggregateId: walletId, correlationId, causationId: transactionId };
        await outbox.enqueue(integrationEvent("WagerTransactionProcessed", {
          transactionId, origin: "INTERNAL_OPENING", status: "PROCESSED", kind: "OPENING",
          playerId, walletId, money: initialBalance.toJSON(),
        }, { ...envelope, eventId: this.nextId() }, createdAt), walletId);
        await outbox.enqueue(integrationEvent("WalletBalanceChanged", balanceChangedData(transactionId, initialEffect),
          { ...envelope, eventId: this.nextId() }, createdAt), walletId);
        return snapshot;
      }, budget),

      recover: async budget => {
        const existing = await this.unitOfWork.run(({ wallets }) => wallets.findByOwner(playerId, initialBalance.currency), budget);
        if (!existing) return undefined;
        if (existing.id === walletId && existing.createdAt === createdAt) return snapshot;
        return null;
      },
    }, signal, undefined, this.observer);
    if (result === null) throw new WalletAlreadyExists();
    return result;
  }
}
