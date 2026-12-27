import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { budgetYearResultSchema } from "../../src/server/mcp-output-schemas.js";
import { getBudgetYear } from "../../src/server/services/budget-year.js";
import { getBudgetReport } from "../../src/server/services/budgets.js";
import { type Books, expectDeclared, openBooks } from "./support/budget-books.js";
import { scratchDatabase } from "./support/scratch-database.js";

/** A year of budgets on one page. Today is the tenth of June 2026. */
const connection = process.env.TEST_DATABASE_URL;
const integration = describe.skipIf(!connection);
const database = scratchDatabase("budget_year");

const yearOf = async (books: Books, query: Record<string, unknown> = {}) =>
  expectDeclared(budgetYearResultSchema, await getBudgetYear(books.actor, query));

type Year = Awaited<ReturnType<typeof getBudgetYear>>;
const sectionOf = (year: Year, unit = "month", currency = "USD") =>
  year.currencies
    .find((one) => one.currency === currency)
    ?.sections.find(({ periodUnit }) => periodUnit === unit);
const rowOf = (year: Year, name: string, unit = "month", currency = "USD") =>
  sectionOf(year, unit, currency)?.rows.find((row) => row.name === name);
/** Twelve months as `planned/spent`, with a dash for what there is none of. */
const cells = (row: { cells: { planned: string | null; spent: string | null }[] } | undefined) =>
  row?.cells.map(({ planned, spent }) => `${planned ?? "-"}/${spent ?? "-"}`);

integration("a year of budgets", () => {
  beforeAll(async () => {
    await database.create();
  });
  afterAll(async () => {
    await database.drop();
  });
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-06-10T12:00:00Z"));
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("stops spending at today and goes on saying what is planned", async () => {
    const books = await openBooks();
    const food = await books.category("Food");
    await books.budget({ categoryId: food.id }, "100.00", { activeFrom: "2026-02-01" });
    await books.only({ categoryId: food.id }, "2026-12-01", "250.00");
    await books.spend("2026-01-15", "40.00", food.id);
    await books.spend("2026-03-15", "130.00", food.id);
    await books.spend("2026-06-09", "25.00", food.id);
    // Dated tomorrow and in August, so neither has happened.
    await books.spend("2026-06-11", "7.00", food.id);
    await books.spend("2026-08-11", "9.00", food.id);
    const year = await yearOf(books);
    expect(year).toMatchObject({
      year: 2026,
      start: "2026-01-01",
      end: "2026-12-31",
      asOf: "2026-06-10",
      years: { first: 2026, last: 2027 },
      leftOut: [],
    });
    const section = sectionOf(year)!;
    expect(section.periods.map(({ state }) => state[0]).join("")).toBe("fffffrllllll");
    expect(cells(rowOf(year, "Food"))).toEqual([
      "-/40",
      "100/0",
      "100/130",
      "100/0",
      "100/0",
      "100/25",
      "100/-",
      "100/-",
      "100/-",
      "100/-",
      "100/-",
      "250/-",
    ]);
    // Four finished months with a budget, and January said apart from them.
    expect(rowOf(year, "Food")!.soFar).toEqual({
      planned: "400",
      spent: "130",
      left: "270",
      periods: 4,
      spentWithoutBudget: "40",
    });
    expect(section.total.soFar).toMatchObject({ planned: "400", spent: "130", left: "270" });
  });

  it("says what the budget page says for every month that is finished or under way", async () => {
    const books = await openBooks();
    const [food, rent, car, fun] = [
      await books.category("Food"),
      await books.category("Rent"),
      await books.category("Car"),
      await books.category("Fun"),
    ];
    await books.receive("2025-12-28", "3000.00", undefined, "Employer");
    for (const month of ["01", "02", "03", "04", "05", "06"]) {
      await books.receive(`2026-${month}-05`, `30${month}.00`, undefined, "Employer");
      await books.spend(`2026-${month}-04`, `1${month}.50`, food.id);
      await books.spend(`2026-${month}-02`, "1000.00", rent.id);
    }
    await books.spend("2026-03-20", "480.00", car.id);
    await books.spend("2025-11-20", "33.00", fun.id);
    await books.budget({ categoryId: food.id }, "90.00", {
      activeFrom: "2025-09-01",
      rollover: true,
    });
    await books.budget({ categoryId: rent.id }, "950.00", {
      activeFrom: "2025-10-01",
      percentOfPrevious: "1",
    });
    await books.budget({ categoryId: car.id }, "0", {
      activeFrom: "2025-10-01",
      rollover: true,
      targetAmount: "500.00",
      targetDate: "2026-03-15",
      targetRepeatMonths: 6,
    });
    await books.budget({ categoryId: fun.id }, "10.00", {
      activeFrom: "2025-11-01",
      lookbackPeriods: 3,
    });
    const free = await books.group("Free time", "standalone", [fun]);
    await books.budget({ groupId: free.id }, "0", { percentOfIncome: "5" });
    const home = await books.group("Home", "sum_of_children", [rent, car]);
    const year = await yearOf(books);
    const report = await getBudgetReport(books.actor, { start: "2026-01-01", end: "2026-06-30" });
    let compared = 0;
    for (const period of report.periods) {
      const at = sectionOf(year)!.periods.findIndex(
        ({ periodStart }) => periodStart === period.periodStart,
      );
      for (const row of [
        ...period.rows.map((one) => ({ ...one, id: one.categoryId })),
        ...period.groups.map((one) => ({ ...one, id: one.groupId })),
      ]) {
        const beside = sectionOf(year)!.rows.find(({ id }) => id === row.id);
        // Both leave out a row with nothing to say, each over its own range.
        if (!beside) {
          expect([row.limit, row.actual]).toEqual([null, "0"]);
          continue;
        }
        expect([beside.name, at, beside.cells[at]!.planned, beside.cells[at]!.spent]).toEqual([
          beside.name,
          at,
          row.limit,
          row.actual,
        ]);
        compared += 1;
      }
      expect(sectionOf(year)!.total.cells[at]).toMatchObject({
        planned: period.againstBudget?.budgeted ?? null,
        spent: period.againstBudget?.spent ?? "0",
      });
    }
    expect(compared).toBeGreaterThan(30);
    expect(rowOf(year, "Home")).toMatchObject({ id: home.id, policy: "sum_of_children" });
  });

  it("says what a later month plans only where a budget already says it", async () => {
    const books = await openBooks();
    const [rent, car, power, tithe] = [
      await books.category("Rent"),
      await books.category("Car"),
      await books.category("Power"),
      await books.category("Tithe"),
    ];
    await books.budget({ categoryId: rent.id }, "100.00", {
      activeFrom: "2026-05-01",
      percentOfPrevious: "10",
    });
    // Six hundred every six months, first in September: 150 a month until then,
    // and a hundred a month for the one after it.
    await books.budget({ categoryId: car.id }, "0", {
      activeFrom: "2026-06-01",
      rollover: true,
      targetAmount: "600.00",
      targetDate: "2026-09-15",
      targetRepeatMonths: 6,
    });
    await books.budget({ categoryId: power.id }, "80.00", { lookbackPeriods: 3 });
    await books.budget({ categoryId: tithe.id }, "0", { percentOfIncome: "10" });
    const year = await yearOf(books);
    const later = (name: string) =>
      rowOf(year, name)!
        .cells.slice(6)
        .map(({ planned, undecided }) => (undecided ? "?" : planned));
    expect(later("Rent")).toEqual(["121", "133.1", "146.41", "161.051", "177.1561", "194.87171"]);
    expect(later("Car")).toEqual(["150", "150", "150", "100", "100", "100"]);
    expect(later("Power")).toEqual(["?", "?", "?", "?", "?", "?"]);
    expect(later("Tithe")).toEqual(["?", "?", "?", "?", "?", "?"]);
    // Two of the four cannot be said, so what they come to cannot either.
    expect(sectionOf(year)!.total.cells[6]).toMatchObject({ planned: null, undecided: true });
    expect(sectionOf(year)!.total.cells[5]!.undecided).toBeUndefined();
  });

  it("starts the year from what the year before left, and says so", async () => {
    const books = await openBooks();
    const clothes = await books.category("Clothes");
    await books.budget({ categoryId: clothes.id }, "50.00", {
      activeFrom: "2025-11-01",
      rollover: true,
    });
    await books.spend("2025-12-05", "20.00", clothes.id);
    expect(rowOf(await yearOf(books), "Clothes")).toMatchObject({
      carriedIn: "80",
      soFar: { planned: "250", spent: "0", left: "250", periods: 5 },
    });
    // Next year begins with what this one leaves, and none of it is known.
    expect(rowOf(await yearOf(books, { year: 2025 }), "Clothes")).toMatchObject({
      carriedIn: null,
      soFar: { planned: "100", spent: "20", left: "80", periods: 2 },
    });
  });

  it("says where a carry was cut short, as the report does", async () => {
    const books = await openBooks();
    const [old, recent] = [await books.category("Old"), await books.category("Recent")];
    await books.budget({ categoryId: recent.id }, "50.00", {
      activeFrom: "2016-01-01",
      rollover: true,
    });
    // Ten years of months, which is all of it and as many as are looked at.
    expect(sectionOf(await yearOf(books))).toMatchObject({ carryCutAt: null });
    await books.budget({ categoryId: old.id }, "100.00", {
      activeFrom: "2010-01-01",
      rollover: true,
    });
    const year = await yearOf(books);
    expect(rowOf(year, "Old")!.carriedIn).toBe("12000");
    expect(rowOf(year, "Recent")!.carriedIn).toBe("6000");
    expect(sectionOf(year)!.carryCutAt).toBe("2016-01-01");
  });

  it("counts a group and what is in it once", async () => {
    const books = await openBooks();
    const [dining, bars, food] = [
      await books.category("Dining"),
      await books.category("Bars"),
      await books.category("Food"),
    ];
    const out = await books.group("Going out", "standalone", [dining, bars]);
    await books.budget({ groupId: out.id }, "200.00");
    await books.budget({ categoryId: dining.id }, "120.00");
    await books.budget({ categoryId: food.id }, "300.00");
    await books.spend("2026-01-10", "90.00", dining.id);
    await books.spend("2026-01-11", "30.00", bars.id);
    const section = sectionOf(await yearOf(books))!;
    expect(section.rows.map(({ kind, name }) => `${kind} ${name}`)).toEqual([
      "group Going out",
      "category Bars",
      "category Dining",
      "category Food",
    ]);
    expect(section.total.cells[0]).toEqual({ planned: "500", spent: "120" });
    expect(section.total.soFar).toMatchObject({ planned: "2500", spent: "120", left: "2380" });
  });

  it("has a table for each currency, the person's own first, and never one across them", async () => {
    const books = await openBooks();
    const travel = await books.category("Travel");
    const euros = await books.open("Euros", "EUR");
    await books.budget({ categoryId: travel.id }, "50.00", { currency: "EUR" });
    await books.spend("2026-02-10", "20.00", travel.id, { accountId: euros.id });
    await books.spend("2026-02-10", "5.00", travel.id);
    const year = await yearOf(books);
    expect(year.currencies.map(({ currency }) => currency)).toEqual(["USD", "EUR"]);
    expect(cells(rowOf(year, "Travel", "month", "USD"))![1]).toBe("-/5");
    expect(cells(rowOf(year, "Travel", "month", "EUR"))![1]).toBe("50/20");
  });

  it("lays quarters and years over their own length, and names a week as left out", async () => {
    const books = await openBooks();
    const [car, gym, coffee, food] = [
      await books.category("Car"),
      await books.category("Gym"),
      await books.category("Coffee"),
      await books.category("Food"),
    ];
    await books.budget({ categoryId: car.id }, "300.00", { periodUnit: "quarter" });
    await books.budget({ categoryId: gym.id }, "900.00", { periodUnit: "year" });
    await books.budget({ categoryId: coffee.id }, "20.00", {
      periodUnit: "week",
      activeFrom: "2026-01-05",
    });
    await books.budget({ categoryId: food.id }, "20.00");
    await books.spend("2026-02-10", "120.00", car.id);
    await books.spend("2026-02-10", "800.00", gym.id);
    const year = await yearOf(books);
    expect(year.currencies[0]!.sections.map(({ periodUnit }) => periodUnit)).toEqual([
      "month",
      "quarter",
      "year",
    ]);
    // Said once, by the month, however many lengths there are budgets of.
    expect(sectionOf(year, "quarter")!.rows.map(({ name }) => name)).toEqual(["Car"]);
    expect(cells(rowOf(year, "Car", "quarter"))).toEqual(["300/120", "300/0", "300/-", "300/-"]);
    expect(rowOf(year, "Car", "quarter")!.soFar).toMatchObject({ planned: "300", spent: "120" });
    expect(cells(rowOf(year, "Gym", "year"))).toEqual(["900/800"]);
    // Nothing yearly is finished in June, so the year so far has nothing in it.
    expect(rowOf(year, "Gym", "year")!.soFar).toMatchObject({ planned: null, periods: 0 });
    expect(year.leftOut).toEqual([{ name: "Coffee", currency: "USD", periodUnit: "week" }]);
    expect((await yearOf(books, { year: 2025 })).leftOut).toEqual([]);
  });

  it("shows spending with no budget, and leaves it out when asked", async () => {
    const books = await openBooks();
    const [food, fun] = [await books.category("Food"), await books.category("Fun")];
    await books.budget({ categoryId: food.id }, "20.00");
    await books.spend("2026-02-10", "12.00", fun.id);
    await books.spend("2026-02-10", "8.00");
    const year = await yearOf(books);
    expect(sectionOf(year)!.rows.map(({ name }) => name)).toEqual(["Food", "Fun", "Uncategorized"]);
    expect(rowOf(year, "Fun")!.soFar).toMatchObject({ planned: null, spent: "12", left: null });
    expect(sectionOf(year)!.total.soFar).toMatchObject({ spent: "0" });
    const alone = await yearOf(books, { includeUnbudgeted: "false" });
    expect(sectionOf(alone)!.rows.map(({ name }) => name)).toEqual(["Food"]);
  });

  it("lays out any year the ledger has, one before it and one to come", async () => {
    const books = await openBooks();
    const food = await books.category("Food");
    await books.spend("2023-05-10", "12.00", food.id);
    await books.budget({ categoryId: food.id }, "20.00");
    const old = await yearOf(books, { year: "2023" });
    expect(old).toMatchObject({ asOf: "2023-12-31", years: { first: 2023, last: 2027 } });
    expect(rowOf(old, "Food")!.soFar).toMatchObject({ planned: null, spent: "12", periods: 12 });
    const next = await yearOf(books, { year: 2027 });
    expect(cells(rowOf(next, "Food"))).toEqual(Array.from({ length: 12 }, () => "20/-"));
    expect(next.asOf).toBe("2026-06-10");
    expect((await yearOf(books, { year: 1000 })).currencies).toEqual([]);
    expect((await yearOf(books, { year: 9998 })).currencies).toHaveLength(1);
    await expect(getBudgetYear(books.actor, { year: 9999 })).rejects.toThrow();
  });

  it("reads nobody else's", async () => {
    const [mine, theirs] = [await openBooks(), await openBooks()];
    const food = await mine.category("Food");
    await mine.budget({ categoryId: food.id }, "20.00");
    await mine.spend("2026-02-10", "12.00", food.id);
    expect((await yearOf(theirs)).currencies).toEqual([]);
  });
});
