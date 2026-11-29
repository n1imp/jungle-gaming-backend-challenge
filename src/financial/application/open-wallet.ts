import { randomUUID } from "node:crypto";
import { Money, MoneyError } from "../domain/money";
import { Wallet, type WalletSnapshot } from "../domain/wallet";
import { WalletLedgerEntry } from "../domain/wallet-ledger-entry";
import { WagerTransaction } from "../domain/wager-transaction";
import type { FinancialUnitOfWork } from "./persistence";

type OpenWalletCommand = Readonly<{
  playerId: string;
  initialBalance: Money;
  correlationId?: string;
}>;

function businessId(value: string): string {
  if (typeof value !== "string" || !/^[\p{L}\p{N}][\p{L}\p{N}._:-]*(?![\s\S])/u.test(value) ||
      Buffer.byteLength(value, "utf8") > 128) {
    throw new RangeError("Invalid business identifier");
  }
  return value;
}

export class OpenWallet {
  constructor(
    private readonly unitOfWork: FinancialUnitOfWork,
    private readonly nextId: () => string = randomUUID,
    private readonly now: () => number = Date.now,
  ) {}

  async execute(command: OpenWalletCommand): Promise<WalletSnapshot> {
    const { initialBalance } = command;
    // OPENING emits the H v1 financial events, whose currency is BRL.
    if (initialBalance.currency !== "BRL") throw new MoneyError("UNSUPPORTED_CURRENCY");
    const walletId = businessId(this.nextId());
    const playerId = businessId(command.playerId);
    const createdAt = this.now();
    const { wallet, initialEffect } = Wallet.open({ id: walletId, playerId, initialBalance, createdAt });

    return this.unitOfWork.run(async ({ wallets, wagers, ledger, outbox }) => {
      await wallets.insert(wallet);
      if (!initialEffect) return wallet.toSnapshot();

      const transactionId = businessId(this.nextId());
      const correlationId = businessId(command.correlationId ?? walletId);
      const occurredAt = new Date(createdAt).toISOString();
      if (!/^[0-9]{4}-/.test(occurredAt)) throw new RangeError("Event instant outside v1 timestamp format");

      const opening = WagerTransaction.createOpening({ id: transactionId, walletId, playerId, createdAt, money: initialBalance });
      opening.markProcessed(undefined, createdAt);
      await wagers.insertOpening(opening);
      await ledger.append(WalletLedgerEntry.create(businessId(this.nextId()), transactionId, initialEffect));

      const envelope = { aggregateId: walletId, correlationId, causationId: transactionId, occurredAt, version: 1 } as const;
      const money = initialBalance.toJSON();
      await outbox.enqueue({
        ...envelope, eventId: businessId(this.nextId()), eventType: "WagerTransactionProcessed",
        data: { transactionId, origin: "INTERNAL_OPENING", status: "PROCESSED", kind: "OPENING", playerId, walletId, money },
      }, walletId);
      await outbox.enqueue({
        ...envelope, eventId: businessId(this.nextId()), eventType: "WalletBalanceChanged",
        data: { walletId, transactionId, direction: initialEffect.direction, money,
          balanceBefore: initialEffect.balanceBefore.toJSON(), balanceAfter: initialEffect.balanceAfter.toJSON(),
          walletVersion: initialEffect.walletVersion },
      }, walletId);
      return wallet.toSnapshot();
    });
  }
}
