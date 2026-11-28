import { describe, expect, test } from "bun:test";
import { Money, MoneyError, type MoneyProps } from "../../src/financial/domain/money";

const brl = (amount: string) => Money.from({ amount, currency: "BRL" });

describe("Money", () => {
  test.each(["0.00", "0.01", "25.00", "90071992547409.93", "999999999999999999.99"])(
    "round-trips %s exactly as MoneyProps",
    (amount) => {
      const money = brl(amount);
      expect(money.toString()).toBe(amount);
      expect(money.toJSON()).toEqual({ amount, currency: "BRL" });
      expect(JSON.stringify(money)).toBe(JSON.stringify({ amount, currency: "BRL" }));
    },
  );

  const invalidAmounts: unknown[] = [
    0, 25, NaN, Infinity, 1n, null, undefined, {}, "1", "1.0", "01.00", "+1.00", "-0.00",
    "-1.00", "1.001", "1e2", "1.00 ", " 1.00", "1.00\n", "1.00\r\n", "1.00\u2028", "１.００",
    "1,000.00", "1000000000000000000.00",
  ];
  for (const amount of invalidAmounts) {
    test(`rejects runtime amount ${Bun.inspect(amount)}`, () => {
      expect(() => Money.from({ amount, currency: "BRL" } as MoneyProps)).toThrow(MoneyError);
    });
  }

  test.each(["brl", " BRL", "BRL\n", "AAA", "BTC", "BGN", 986, {}, null])(
    "rejects invalid currency %p",
    (currency) => {
      expect(() => Money.from({ amount: "1.00", currency } as MoneyProps)).toThrow(MoneyError);
    },
  );

  test("keeps scale two independently of ISO minor units", () => {
    expect(Money.from({ amount: "1.25", currency: "JPY" }).toString()).toBe("1.25");
    expect(Money.zero("BHD").toJSON()).toEqual({ amount: "0.00", currency: "BHD" });
  });

  test("does exact immutable arithmetic, including carry and amounts above the safe integer range", () => {
    const left = brl("0.99");
    const right = brl("0.01");
    expect(left.add(right).toString()).toBe("1.00");
    expect(left.toString()).toBe("0.99");
    expect(right.toString()).toBe("0.01");
    expect(right.add(brl("0.02")).toString()).toBe("0.03");
    expect(brl("90071992547409.93").add(right).toString()).toBe("90071992547409.94");
    expect(Object.isFrozen(right)).toBe(true);
    expect(Object.isFrozen(right.toJSON())).toBe(true);
  });

  test("rehydrates canonical signed values and serializes cancellation as positive zero", () => {
    const negative = Money.rehydrate({ amount: "-0.01", currency: "BRL" });
    expect(negative.equals(Money.zero("BRL").subtract(brl("0.01")))).toBe(true);
    expect(negative.isLessThan(Money.zero("BRL"))).toBe(true);
    expect(negative.equals(brl("0.01"))).toBe(false);
    expect(negative.add(brl("0.01")).toString()).toBe("0.00");
    expect(Money.zero("BRL").negate().toString()).toBe("0.00");
    expect(() => Money.rehydrate({ amount: "-0.00", currency: "BRL" })).toThrow(MoneyError);
    expect(() => Money.rehydrate({ amount: "-1000000000000000000.00", currency: "BRL" })).toThrow(MoneyError);
  });

  test("reports arithmetic overflow symmetrically", () => {
    const max = brl("999999999999999999.99");
    expect(() => max.add(brl("0.01"))).toThrow(MoneyError);
    expect(() => max.negate().subtract(brl("0.01"))).toThrow(MoneyError);
    expect(max.negate().toString()).toBe("-999999999999999999.99");
  });

  test("rejects mismatched currencies in every binary operation", () => {
    const local = brl("1.00");
    const foreign = Money.from({ amount: "1.00", currency: "USD" });
    for (const operation of ["add", "subtract", "equals", "isLessThan"] as const) {
      expect(() => local[operation](foreign)).toThrow(MoneyError);
    }
  });
});
