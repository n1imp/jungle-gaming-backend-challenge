import { isCurrencyCode } from "./currency";

export type MoneyProps = Readonly<{ amount: string; currency: string }>;

const maxMinorUnits = 99999999999999999999n;
// The final assertion excludes every remaining character, including line terminators.
const unsignedDecimal = /^(?:0|[1-9][0-9]{0,17})\.[0-9]{2}(?![\s\S])/;
const signedDecimal = /^-?(?:0|[1-9][0-9]{0,17})\.[0-9]{2}(?![\s\S])/;

type MoneyErrorCode = "INVALID_MONEY" | "UNSUPPORTED_CURRENCY" | "CURRENCY_MISMATCH" | "OVERFLOW";

export class MoneyError extends Error {
  constructor(readonly code: MoneyErrorCode) {
    super(code);
  }
}

export function formatMinorUnits(minorUnits: bigint): string {
  const magnitude = minorUnits < 0n ? -minorUnits : minorUnits;
  const fraction = (magnitude % 100n).toString().padStart(2, "0");
  return `${minorUnits < 0n ? "-" : ""}${magnitude / 100n}.${fraction}`;
}

export class Money {
  readonly #minorUnits: bigint;

  private constructor(minorUnits: bigint, readonly currency: string) {
    if (minorUnits < -maxMinorUnits || minorUnits > maxMinorUnits) {
      throw new MoneyError("OVERFLOW");
    }
    this.#minorUnits = minorUnits;
    Object.freeze(this);
  }

  static from(props: MoneyProps): Money {
    return Money.parse(props, unsignedDecimal);
  }

  static zero(currency: string): Money {
    return Money.from({ amount: "0.00", currency });
  }

  static rehydrate(props: MoneyProps): Money {
    return Money.parse(props, signedDecimal);
  }

  private static parse(props: MoneyProps, grammar: RegExp): Money {
    const amount = props?.amount;
    if (typeof amount !== "string" || !grammar.test(amount) || amount === "-0.00") {
      throw new MoneyError("INVALID_MONEY");
    }

    const currency = props.currency;
    if (!isCurrencyCode(currency)) {
      throw new MoneyError("UNSUPPORTED_CURRENCY");
    }
    return new Money(BigInt(amount.replace(".", "")), currency);
  }

  add(other: Money): Money {
    return new Money(this.#minorUnits + this.compatibleUnits(other), this.currency);
  }

  subtract(other: Money): Money {
    return new Money(this.#minorUnits - this.compatibleUnits(other), this.currency);
  }

  negate(): Money {
    return new Money(-this.#minorUnits, this.currency);
  }

  isZero(): boolean {
    return this.#minorUnits === 0n;
  }

  isPositive(): boolean {
    return this.#minorUnits > 0n;
  }

  isNegative(): boolean {
    return this.#minorUnits < 0n;
  }

  isLessThan(other: Money): boolean {
    return this.#minorUnits < this.compatibleUnits(other);
  }

  equals(other: Money): boolean {
    return this.#minorUnits === this.compatibleUnits(other);
  }

  toString(): string {
    return formatMinorUnits(this.#minorUnits);
  }

  toJSON(): MoneyProps {
    return Object.freeze({ amount: this.toString(), currency: this.currency });
  }

  private compatibleUnits(other: Money): bigint {
    if (this.currency !== other.currency) {
      throw new MoneyError("CURRENCY_MISMATCH");
    }
    return other.#minorUnits;
  }
}
