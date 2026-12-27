import { describe, expect, it } from "vitest";
import { z } from "zod";
import { readTypedAmount } from "../src/shared/amounts.js";
import {
  accountCreateSchema,
  decimalStringSchema,
  positiveDecimalStringSchema,
  transactionDraftSchema,
} from "../src/shared/domain.js";

describe("an amount somebody typed", () => {
  it.each([
    ["8,40", "8.40"],
    ["8.40", "8.40"],
    ["1.234,56", "1234.56"],
    ["1,234.56", "1234.56"],
    ["1 234,56", "1234.56"],
    ["1\u202f234,56", "1234.56"],
    ["1,234,567", "1234567"],
    ["1.234.567", "1234567"],
    ["0,125", "0.125"],
    ["1234,567", "1234.567"],
    [" 12 ", "12"],
    ["-8,40", "-8.40"],
  ])("reads %s as %s", (typed, amount) => {
    expect(readTypedAmount(typed)).toEqual({ kind: "amount", amount });
    // Whichever mark is somebody's own, one reading is one reading.
    expect(readTypedAmount(typed, ",")).toEqual({ kind: "amount", amount });
  });

  it("asks about one mark with three digits after it, and never picks", () => {
    expect(readTypedAmount("1,234")).toEqual({ kind: "ambiguous", readings: ["1234", "1.234"] });
    expect(readTypedAmount("-1,234", ",")).toEqual({
      kind: "ambiguous",
      readings: ["-1234", "-1.234"],
    });
  });

  it("takes a point as written by a program, and asks somebody who writes a comma", () => {
    expect(readTypedAmount("1.234")).toEqual({ kind: "amount", amount: "1.234" });
    expect(readTypedAmount("1.234", ",")).toEqual({
      kind: "ambiguous",
      readings: ["1.234", "1234"],
    });
  });

  it.each(["", "abc", "8,", "12.", "1,2,3", "12,34.5.6", "(8.40)", "1e5", "--5", "007"])(
    "does not read %j",
    (typed) => {
      expect(readTypedAmount(typed)).toEqual({ kind: "unreadable" });
    },
  );
});

describe("the same function in the schemas", () => {
  it("stores the plain form of what it reads", () => {
    expect(positiveDecimalStringSchema.parse("8,40")).toBe("8.40");
    expect(decimalStringSchema.parse("-1.234,56")).toBe("-1234.56");
    const draft = transactionDraftSchema.parse({
      type: "withdrawal",
      date: "2026-12-24",
      payee: "Bakery",
      fromAccountId: "0191d1d0-0000-7000-8000-000000000001",
      amount: "10,00",
      legs: [
        { categoryName: "Bread", amount: "8,40" },
        { categoryName: "Coffee", amount: "1,60" },
      ],
    });
    expect(draft).toMatchObject({
      amount: "10.00",
      legs: [{ amount: "8.40" }, { amount: "1.60" }],
    });
  });

  it("refuses an amount that reads two ways, and says both", () => {
    const refused = positiveDecimalStringSchema.safeParse("1,234");
    expect(refused.error?.issues[0]?.message).toContain("can be read as 1234 or as 1.234");
  });

  it("refuses a sign and a digit too many as it did", () => {
    expect(positiveDecimalStringSchema.safeParse("-8,40").error?.issues[0]?.message).toBe(
      "Amount must be greater than zero",
    );
    expect(positiveDecimalStringSchema.safeParse("0,00").success).toBe(false);
    expect(decimalStringSchema.safeParse(`1,${"1".repeat(19)}`).success).toBe(false);
  });

  // The plain form is the one a program is told to send, so what is published
  // stays the pattern it was before a comma was read.
  it("goes on publishing the plain form", () => {
    const published = z.toJSONSchema(accountCreateSchema, { io: "input" }) as unknown as {
      properties: { openingBalance: { pattern?: string } };
    };
    expect(published.properties.openingBalance.pattern).toBe(
      String.raw`^-?(?:0|[1-9]\d{0,25})(?:\.\d{1,18})?$`,
    );
  });
});
