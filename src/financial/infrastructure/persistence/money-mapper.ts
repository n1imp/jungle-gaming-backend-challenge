import { formatMinorUnits, Money } from "../../domain/money";
import { integerFromDatabase } from "../../../shared/infrastructure/persistence/postgres-values";

export function fromMinor(value: unknown, currency: string): Money {
  const minor = integerFromDatabase(value);
  if (minor < 0n) throw new RangeError("Negative persisted money");
  return Money.rehydrate({ amount: formatMinorUnits(minor), currency });
}

export function toMinor(money: Money): string {
  return BigInt(money.toString().replace(".", "")).toString();
}
