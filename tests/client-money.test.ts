import { describe, expect, it } from "vitest";
import {
  amountForInput,
  formatMoney,
  formatPercent,
  formatTime,
  isolated,
  isNegativeMoney,
  isPositiveMoney,
  moneyRatioPercent,
  roundedMoney,
} from "../src/client/money.js";

describe("exact client money rendering", () => {
  it("keeps every integer digit exact without converting through Number", () => {
    expect(formatMoney("99999999999999999999999999.123456789012", "USD", "en-US")).toBe(
      "$99,999,999,999,999,999,999,999,999.123456789012",
    );
    expect(formatMoney("42", "USD", "en-US")).toBe("$42.00");
  });

  it("shows a real currency at its own precision, and past it where the ledger does", () => {
    // A column read at its full scale, with nothing past the cents.
    expect(formatMoney("3250.000000000000000000", "USD", "en-US")).toBe("$3,250.00");
    expect(formatMoney("12.5", "USD", "en-US")).toBe("$12.50");
    expect(formatMoney("1234.56789", "USD", "en-US")).toBe("$1,234.56789");
    // Three of these stood as $0.01 each over a balance of $0.02.
    expect(formatMoney("0.005", "USD", "en-US")).toBe("$0.005");
    expect(formatMoney("0.015000", "USD", "en-US")).toBe("$0.015");
    expect(formatMoney("1234", "JPY", "en-US")).toBe("¥1,234");
    expect(formatMoney("1234.6", "JPY", "en-US")).toBe("¥1,234.6");
  });

  it("rounds a figure that was divided to the currency's own precision", () => {
    expect(roundedMoney("33.333333333333333333", "USD", "en-US")).toBe("$33.33");
    expect(roundedMoney("0.005", "USD", "en-US")).toBe("$0.01");
    expect(roundedMoney("9.999", "USD", "en-US")).toBe("$10.00");
    expect(roundedMoney("1234.6", "JPY", "en-US")).toBe("¥1,235");
    expect(roundedMoney("12.5", "USD", "en-US")).toBe("$12.50");
    expect(roundedMoney("0.123456789", "BTC", "en-US")).toContain("0.123456789");
  });

  it("never renders a rounded-away amount as negative zero", () => {
    expect(roundedMoney("-0.000000000001", "USD", "en-US")).toBe("$0.00");
    expect(roundedMoney("-0.006", "USD", "en-US")).toBe("-$0.01");
  });

  it("keeps full precision for crypto symbols that have no ISO precision", () => {
    // Intl separates a non-symbol currency code with a non-breaking space.
    const plain = (value: string, currency: string) =>
      formatMoney(value, currency, "en-US").replaceAll(" ", " ");

    expect(plain("0.000000010000", "BTC")).toBe("BTC 0.000000010000");
    expect(plain("1.23456789", "ETH")).toBe("ETH 1.23456789");
  });

  /**
   * `Intl` refuses a code that is not three letters, and the figure came back as
   * it is stored. The account picker offers five of them.
   */
  it("writes a four-letter asset the way it writes any other", () => {
    const plain = (value: string, currency: string, locale: string) =>
      formatMoney(value, currency, locale).replaceAll(/[\u00a0\u202f]/g, " ");
    expect(plain("245593000.5", "USDT", "en-US")).toBe("USDT 245,593,000.50");
    expect(plain("-0.000001", "LINK", "en-US")).toBe("-LINK 0.000001");
    expect(plain("12345.678", "USDC", "de-DE")).toBe("12.345,678 USDC");
    // In the same place as a code `Intl` does take.
    expect(plain("12345.678", "BTC", "de-DE")).toBe("12.345,678 BTC");
  });

  it("uses string-safe signs and bounded ratios", () => {
    expect(isNegativeMoney("-0.000000000001")).toBe(true);
    expect(isNegativeMoney("-0.000000000000")).toBe(false);
    expect(isPositiveMoney("0.000000000001")).toBe(true);
    expect(isPositiveMoney("0.000000000000")).toBe(false);
    expect(
      moneyRatioPercent(
        "50000000000000000000000000.000000000001",
        "99999999999999999999999999.999999999999",
      ),
    ).toBe("50");
  });
});

/**
 * The page is English and runs left to right, and `Intl` writes these three
 * locales right to left. Two directions in one line reorder each other: a
 * Hebrew date read day, year, month, and a row of figures joined to a sentence
 * swapped its ends. The marks are the ones that say "this is one thing".
 */
describe("a value whose locale runs right to left", () => {
  const OPEN = "\u2068";
  const CLOSE = "\u2069";
  const whole = (text: string) => text.startsWith(OPEN) && text.endsWith(CLOSE);

  it("is kept whole inside a sentence that runs left to right", () => {
    for (const locale of ["ar-EG", "fa-IR", "he-IL"]) {
      expect(whole(formatMoney("1234.5", "USD", locale)), `${locale} money`).toBe(true);
      expect(whole(formatMoney("-1234.5", "USD", locale)), `${locale} money owed`).toBe(true);
    }
    expect(whole(formatTime("18:30", "ar-EG")), "a time").toBe(true);
    expect(whole(isolated("5 באוק׳ 2026")), "a date").toBe(true);
  });

  it("is the only one that carries marks nobody can see", () => {
    for (const locale of ["en-US", "de-DE", "ja-JP", "hi-IN"]) {
      expect(formatMoney("-1234.5", "USD", locale), locale).not.toMatch(/[\u2066-\u2069]/);
    }
    expect(formatPercent("2.5")).toBe("2.5%");
    expect(formatPercent("2.5", true)).toBe("+2.5%");
    expect(formatPercent("-2", true)).toBe("-2%");
  });
});

describe("an amount put into an input", () => {
  it("starts at the currency's own decimal places, whatever scale it was stored at", () => {
    expect(amountForInput("3250.000000000000000000", "USD")).toBe("3250.00");
    expect(amountForInput("12.5", "USD")).toBe("12.50");
    expect(amountForInput("1850", "USD")).toBe("1850.00");
    expect(amountForInput("-480.25", "USD")).toBe("-480.25");
    expect(amountForInput("116250", "JPY")).toBe("116250");
    expect(amountForInput("116250.000", "JPY")).toBe("116250");
  });

  it("adds and removes only zeros, never a digit somebody stored", () => {
    expect(amountForInput("12.345", "USD")).toBe("12.345");
    expect(amountForInput("0.000000000000000001", "BTC")).toBe("0.000000000000000001");
    expect(amountForInput("2.500000000000000000", "BTC")).toBe("2.5");
    expect(amountForInput("not a number", "USD")).toBe("not a number");
  });
});
