import { describe, expect, it } from "vitest";
import type { BudgetReport, ScheduledSpending } from "../src/client/api.js";
import { dueOn, dueOnNothingShown, stillToComeInWords } from "../src/client/still-to-come.js";

const due = (amount: string) => ({ amount, currency: "USD" });

describe("what is still to come, beside what is left", () => {
  it("says what that would leave", () => {
    expect(stillToComeInWords(due("90"), "210")).toBe(
      "$210.00 left, $90.00 still to come, $120.00 after that.",
    );
    expect(stillToComeInWords(due("210"), "210")).toBe(
      "$210.00 left, $210.00 still to come, nothing after that.",
    );
  });

  it("says in words that more is due than is left", () => {
    expect(stillToComeInWords(due("230"), "210")).toBe(
      "$210.00 left and $230.00 still to come, which is $20.00 more than is left.",
    );
    expect(stillToComeInWords(due("90"), "0")).toBe("Nothing left, and $90.00 still to come.");
    expect(stillToComeInWords(due("90"), "-15")).toBe(
      "$15.00 over already, and $90.00 still to come.",
    );
  });

  it("says a refund is due back and not to come out", () => {
    expect(stillToComeInWords(due("-30"), "210")).toBe("$30.00 is still due back.");
  });

  it("says only the amount where there is no budget to set it against, and nothing for none", () => {
    expect(stillToComeInWords(due("90"), null)).toBe("$90.00 still to come.");
    expect(stillToComeInWords(due("0"), "210")).toBeNull();
  });
});

describe("which row it is on", () => {
  const some = { datedEntries: 0, occurrences: 1 };
  const scheduled: ScheduledSpending = {
    periodUnit: "month",
    periodStart: "2026-12-01",
    start: "2026-12-01",
    end: "2026-12-31",
    from: "2026-12-26",
    categories: [
      { categoryId: "rent", category: "Rent", currency: "USD", amount: "90", ...some },
      { categoryId: "rent", category: "Rent", currency: "EUR", amount: "40", ...some },
      { categoryId: "gym", category: "Gym", currency: "USD", amount: "25", ...some },
      { categoryId: "netted", category: "Netted", currency: "USD", amount: "0", ...some },
    ],
    groups: [{ groupId: "home", name: "Home", currency: "USD", amount: "115", ...some }],
    withoutAmount: [],
  };
  const period = (over: object) =>
    ({
      periodStart: "2026-12-01",
      currency: "USD",
      rows: [{ categoryId: "rent" }],
      ...over,
    }) as unknown as BudgetReport["periods"][number];

  it("is the one of that category or group, in that currency", () => {
    expect(dueOn(scheduled, period({}), { categoryId: "rent" })?.amount).toBe("90");
    expect(dueOn(scheduled, period({ currency: "EUR" }), { categoryId: "rent" })?.amount).toBe(
      "40",
    );
    expect(dueOn(scheduled, period({}), { groupId: "home" })?.amount).toBe("115");
    expect(dueOn(scheduled, period({ currency: "EUR" }), { groupId: "home" })).toBeNull();
    expect(dueOn(scheduled, period({}), { categoryId: null })).toBeNull();
  });

  it("is in no month but the one under way", () => {
    const before = period({ periodStart: "2026-11-01" });
    expect(dueOn(scheduled, before, { categoryId: "rent" })).toBeNull();
    expect(dueOnNothingShown(scheduled, before)).toEqual([]);
    expect(dueOn(undefined, period({}), { categoryId: "rent" })).toBeNull();
  });

  it("is named apart where the month has no row for it", () => {
    expect(dueOnNothingShown(scheduled, period({})).map(({ category }) => category)).toEqual([
      "Gym",
    ]);
    expect(
      dueOnNothingShown(scheduled, period({ currency: "EUR", rows: [] })).map(
        ({ category }) => category,
      ),
    ).toEqual(["Rent"]);
  });
});
