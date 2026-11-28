import { Money, MoneyError, type MoneyProps } from "./money";

// Milliseconds since the Unix epoch, provided by the caller.
export type Instant = number;
export type LedgerDirection = "DEBIT" | "CREDIT";

export type WalletEffect = Readonly<{
  walletId: string;
  direction: LedgerDirection;
  amount: Money;
  balanceBefore: Money;
  balanceAfter: Money;
  walletVersion: number;
  occurredAt: Instant;
}>;

type WalletIdentity = Readonly<{ id: string; playerId: string; createdAt: Instant }>;
type WalletOpeningProps = WalletIdentity & Readonly<{ initialBalance: Money }>;

export type WalletSnapshot = WalletIdentity & Readonly<{
  currency: string;
  balance: MoneyProps;
  version: number;
  updatedAt: Instant;
}>;

type WalletOpening = Readonly<{ wallet: Wallet; initialEffect?: WalletEffect }>;
type WalletErrorCode = "WALLET_CURRENCY_MISMATCH" | "INSUFFICIENT_FUNDS" | "BALANCE_LIMIT_EXCEEDED";

export class WalletError extends Error {
  constructor(readonly code: WalletErrorCode) {
    super(code);
  }
}

export function isWalletVersion(value: number): boolean {
  return Number.isSafeInteger(value) && value >= 1;
}

export class Wallet {
  #balance: Money;
  #version: number;
  #updatedAt: Instant;

  private constructor(
    readonly id: string,
    readonly playerId: string,
    readonly createdAt: Instant,
    balance: Money,
    version: number,
    updatedAt: Instant,
  ) {
    if (typeof id !== "string" || !id || typeof playerId !== "string" || !playerId) {
      throw new TypeError("Wallet and player identities are required");
    }
    if (!(balance instanceof Money) || balance.isNegative()) {
      throw new MoneyError("INVALID_MONEY");
    }
    if (!isWalletVersion(version) || !Number.isSafeInteger(createdAt) || !Number.isSafeInteger(updatedAt)) {
      throw new RangeError("Invalid wallet version or instant");
    }

    this.#balance = balance;
    this.#version = version;
    this.#updatedAt = updatedAt;
    Object.freeze(this);
  }

  static open(props: WalletOpeningProps): WalletOpening {
    const { id, playerId, createdAt, initialBalance } = props;
    const wallet = new Wallet(id, playerId, createdAt, initialBalance, 1, createdAt);
    if (initialBalance.isZero()) {
      return Object.freeze({ wallet });
    }

    const initialEffect: WalletEffect = Object.freeze({
      walletId: id,
      direction: "CREDIT",
      amount: initialBalance,
      balanceBefore: Money.zero(initialBalance.currency),
      balanceAfter: initialBalance,
      walletVersion: 1,
      occurredAt: createdAt,
    });
    return Object.freeze({ wallet, initialEffect });
  }

  static rehydrate(snapshot: WalletSnapshot): Wallet {
    const { id, playerId, createdAt, version, updatedAt } = snapshot;
    const balance = Money.rehydrate(snapshot.balance);
    if (balance.currency !== snapshot.currency) {
      throw new WalletError("WALLET_CURRENCY_MISMATCH");
    }
    return new Wallet(id, playerId, createdAt, balance, version, updatedAt);
  }

  get balance(): Money { return this.#balance; }
  get currency(): string { return this.#balance.currency; }
  get version(): number { return this.#version; }
  get updatedAt(): Instant { return this.#updatedAt; }

  debit(amount: Money, occurredAt: Instant): WalletEffect {
    return this.move("DEBIT", amount, occurredAt);
  }

  credit(amount: Money, occurredAt: Instant): WalletEffect {
    return this.move("CREDIT", amount, occurredAt);
  }

  toSnapshot(): WalletSnapshot {
    return Object.freeze({
      id: this.id,
      playerId: this.playerId,
      currency: this.currency,
      balance: this.balance.toJSON(),
      version: this.version,
      createdAt: this.createdAt,
      updatedAt: this.updatedAt,
    });
  }

  private move(direction: LedgerDirection, amount: Money, occurredAt: Instant): WalletEffect {
    if (!(amount instanceof Money) || !amount.isPositive()) {
      throw new MoneyError("INVALID_MONEY");
    }
    if (amount.currency !== this.currency) {
      throw new WalletError("WALLET_CURRENCY_MISMATCH");
    }
    if (!Number.isSafeInteger(occurredAt) || !isWalletVersion(this.version + 1)) {
      throw new RangeError("Invalid wallet effect instant or version");
    }

    const balanceBefore = this.balance;
    if (direction === "DEBIT" && balanceBefore.isLessThan(amount)) {
      throw new WalletError("INSUFFICIENT_FUNDS");
    }

    let balanceAfter: Money;
    try {
      balanceAfter = direction === "DEBIT" ? balanceBefore.subtract(amount) : balanceBefore.add(amount);
    } catch (error) {
      if (error instanceof MoneyError && error.code === "OVERFLOW") {
        throw new WalletError("BALANCE_LIMIT_EXCEEDED");
      }
      throw error;
    }

    const effect: WalletEffect = Object.freeze({
      walletId: this.id,
      direction,
      amount,
      balanceBefore,
      balanceAfter,
      walletVersion: this.version + 1,
      occurredAt,
    });
    this.#balance = balanceAfter;
    this.#version = effect.walletVersion;
    this.#updatedAt = occurredAt;
    return effect;
  }
}
