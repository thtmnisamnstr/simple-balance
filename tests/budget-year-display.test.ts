import { describe, expect, it } from "vitest";
import type {
  BudgetYear,
  BudgetYearCell,
  BudgetYearPeriod,
  BudgetYearRow,
  BudgetYearSection,
} from "../src/client/api.js";
import {
  budgetYearCsv,
  cellInWords,
  hasBudgets,
  isUnderGroup,
  rowNotes,
  sectionInWords,
  soFarSpan,
} from "../src/client/budget-year.js";
import { roundedMoney } from "../src/client/money.js";
import { CALENDAR_MONTHS, periodsCovering } from "../src/shared/periods.js";

const money = (amount: string) => roundedMoney(amount, "USD");
const nothing: BudgetYearCell = { planned: null, spent: null };

const periodsOf = (unit: BudgetYearSection["periodUnit"], today: string): BudgetYearPeriod[] =>
  periodsCovering(CALENDAR_MONTHS, unit, "2026-01-01", "2026-12-31").map(({ key, start, end }) => ({
    periodStart: key,
    start,
    end,
    state: end <= today ? "finished" : start > today ? "later" : "running",
  }));

const row = (over: Partial<BudgetYearRow>): BudgetYearRow => ({
  kind: "category",
  id: "groceries",
  name: "Groceries",
  groupId: null,
  policy: null,
  cells: [],
  soFar: { planned: null, spent: "0", left: null, periods: 0, spentWithoutBudget: "0" },
  carriedIn: null,
  ...over,
});

const section = (
  unit: BudgetYearSection["periodUnit"],
  today: string,
  rows: BudgetYearRow[] = [],
): BudgetYearSection => {
  const periods = periodsOf(unit, today);
  return {
    periodUnit: unit,
    periods,
    rows,
    total: {
      cells: periods.map((_, at) => rows[0]?.cells[at] ?? nothing),
      soFar: rows[0]?.soFar ?? row({}).soFar,
    },
    carryCutAt: null,
  };
};

describe("what the sums of a year are over", () => {
  it("names the finished months and never the one under way", () => {
    expect(soFarSpan(CALENDAR_MONTHS, section("month", "2026-12-26"))).toBe("January to November");
    expect(soFarSpan(CALENDAR_MONTHS, section("month", "2026-02-01"))).toBe("January");
    expect(soFarSpan(CALENDAR_MONTHS, section("month", "2026-12-31"))).toBe("January to December");
    expect(soFarSpan(CALENDAR_MONTHS, section("quarter", "2026-12-26"))).toBe("Q1 to Q3");
  });

  it("says there is nothing to add up before the first one ends", () => {
    expect(soFarSpan(CALENDAR_MONTHS, section("month", "2026-01-20"))).toBeNull();
    expect(sectionInWords(CALENDAR_MONTHS, section("month", "2026-01-20"))).toBe(
      "By the month. No month has finished yet, so there is nothing to add up.",
    );
    expect(sectionInWords(CALENDAR_MONTHS, section("year", "2026-12-26"))).toContain(
      "No year has finished yet",
    );
    expect(sectionInWords(CALENDAR_MONTHS, section("quarter", "2026-12-26"))).toBe(
      "By the quarter. Planned, spent and left are for Q1 to Q3.",
    );
  });
});

describe("one figure of the year", () => {
  it("says what was spent of what was planned, and says over as a word", () => {
    expect(cellInWords({ planned: "400", spent: "380.5" }, money)).toEqual({
      figure: "$380.50",
      beside: "of $400.00",
      over: false,
    });
    expect(cellInWords({ planned: "400", spent: "400" }, money)).toMatchObject({ over: false });
    expect(cellInWords({ planned: "400", spent: "412" }, money)).toEqual({
      figure: "$412.00",
      beside: "over $400.00",
      over: true,
    });
  });

  it("says a later one is its plan alone, and nothing where there is neither", () => {
    expect(cellInWords({ planned: "400", spent: null }, money)).toEqual({
      figure: "$400.00",
      beside: null,
      over: false,
    });
    expect(cellInWords(nothing, money)).toBeNull();
    expect(cellInWords({ planned: null, spent: "0" }, money)).toBeNull();
    expect(cellInWords({ planned: null, spent: "25" }, money)).toMatchObject({
      figure: "$25.00",
      beside: null,
    });
  });

  it("says a budget nobody can work out yet is not known, and still says what was spent", () => {
    expect(cellInWords({ planned: null, spent: null, undecided: true }, money)?.figure).toBe(
      "Not known yet",
    );
    expect(cellInWords({ planned: null, spent: "25", undecided: true }, money)).toEqual({
      figure: "$25.00",
      beside: "budget not known yet",
      over: false,
    });
  });
});

describe("what a row's three sums leave out", () => {
  const months = section("month", "2026-12-26");

  it("is said where a budget covered some of the finished months", () => {
    const soFar = { planned: "1600", spent: "1500", left: "100", periods: 4 };
    expect(rowNotes(row({ soFar: { ...soFar, spentWithoutBudget: "80" } }), months, money)).toEqual(
      ["Budgeted in 4 of 11 months, with $80.00 spent in the others."],
    );
    expect(rowNotes(row({ soFar: { ...soFar, spentWithoutBudget: "0" } }), months, money)).toEqual([
      "Budgeted in 4 of 11 months.",
    ]);
  });

  it("is nothing where it covered all of them, or where there was no budget", () => {
    const soFar = { planned: "4400", spent: "4120", left: "280", spentWithoutBudget: "0" };
    expect(rowNotes(row({ soFar: { ...soFar, periods: 11 } }), months, money)).toEqual([]);
    expect(rowNotes(row({}), months, money)).toEqual([]);
  });

  it("says what came in from the year before, either way", () => {
    expect(rowNotes(row({ carriedIn: "120" }), months, money)).toEqual([
      "Started the year with $120.00 carried in.",
    ]);
    expect(rowNotes(row({ carriedIn: "-45.5" }), months, money)).toEqual([
      "Started the year $45.50 behind.",
    ]);
    expect(rowNotes(row({ carriedIn: "0" }), months, money)).toEqual([]);
  });
});

describe("the year as a file", () => {
  const cells = (unit: BudgetYearSection["periodUnit"], cell: BudgetYearCell) =>
    periodsOf(unit, "2026-12-26").map((period) =>
      period.state === "later" ? { ...cell, spent: null } : cell,
    );
  const food = row({
    kind: "group",
    id: "food",
    name: "Food",
    policy: "sum_of_children",
    cells: cells("month", { planned: "400", spent: "380.5" }),
  });
  const groceries = row({
    groupId: "food",
    name: "=Groceries",
    cells: cells("month", { planned: "400", spent: "380.5" }),
    soFar: {
      planned: "4400",
      spent: "4185.5",
      left: "214.5",
      periods: 11,
      spentWithoutBudget: "0",
    },
  });
  const insurance = row({
    id: "insurance",
    name: "Insurance",
    cells: cells("quarter", { planned: "300", spent: "290" }),
  });
  const share = row({
    id: "gifts",
    name: "Gifts",
    cells: cells("month", { planned: null, spent: null, undecided: true }),
  });
  const year: BudgetYear = {
    year: 2026,
    start: "2026-01-01",
    end: "2026-12-31",
    asOf: "2026-12-26",
    years: { first: 2025, last: 2027 },
    currencies: [
      {
        currency: "USD",
        sections: [
          section("month", "2026-12-26", [food, groceries, share]),
          section("quarter", "2026-12-26", [insurance]),
        ],
      },
    ],
    leftOut: [],
  };
  const lines = budgetYearCsv(CALENDAR_MONTHS, year)
    .trim()
    .split(/\r?\n/)
    .map((line) => line.split(","));
  const at = (heading: string) => lines[0]!.indexOf(heading);
  const lineOf = (name: string) => lines.find((line) => line[2] === name)!;

  it("has a line for each row on screen and one for what they come to", () => {
    expect(lines.slice(1).map((line) => line[2])).toEqual([
      "Food (group)",
      "'=Groceries",
      "Gifts",
      "All budgets",
      "Insurance",
      "All budgets",
    ]);
  });

  it("gives planned and spent a column each, so either can be added up", () => {
    expect(lineOf("'=Groceries")[at("Mar 2026 planned")]).toBe("400");
    expect(lineOf("'=Groceries")[at("Mar 2026 spent")]).toBe("380.5");
    expect(lineOf("'=Groceries")[at("In group")]).toBe("Food");
    expect(lineOf("'=Groceries")[at("Left so far")]).toBe("214.5");
    expect(lineOf("'=Groceries")[at("Year so far")]).toBe("January to November");
  });

  it("puts a quarter's figures in its first month and nowhere else", () => {
    const line = lineOf("Insurance");
    expect(line[at("Apr 2026 planned")]).toBe("300");
    expect(line[at("May 2026 planned")]).toBe("");
    expect(line[at("Jun 2026 spent")]).toBe("");
  });

  it("says a figure nobody can know yet is not known", () => {
    expect(lineOf("Gifts")[at("Feb 2026 planned")]).toBe("not known yet");
  });

  it("leaves out what the budgets come to where there are none", () => {
    const unbudgeted = section("month", "2026-12-26", [
      row({ cells: cells("month", { planned: null, spent: "12" }) }),
    ]);
    expect(hasBudgets(unbudgeted)).toBe(false);
    expect(
      budgetYearCsv(CALENDAR_MONTHS, {
        ...year,
        currencies: [{ currency: "USD", sections: [unbudgeted] }],
      }),
    ).not.toContain("All budgets");
  });

  it("draws a category under its group only where the group has a row", () => {
    const [months] = year.currencies[0]!.sections;
    expect(isUnderGroup(groceries, months!)).toBe(true);
    expect(isUnderGroup({ ...groceries, groupId: "elsewhere" }, months!)).toBe(false);
    expect(isUnderGroup(food, months!)).toBe(false);
  });
});
