import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createAccount } from "../../src/server/services/accounts.js";
import { getBudgetReport } from "../../src/server/services/budgets.js";
import { getForecast } from "../../src/server/services/forecast.js";
import { setPreferences } from "../../src/server/services/preferences.js";
import { getReport } from "../../src/server/services/reports.js";
import { createSavedFilter, listSavedFilters } from "../../src/server/services/saved-filters.js";
import { createTransaction } from "../../src/server/services/transactions.js";
import { type Books, nextKey, openBooks } from "./support/budget-books.js";
import { scratchDatabase } from "./support/scratch-database.js";

/**
 * Reports, the forecast and the ranges kept by name, for somebody whose months
 * start on payday. The clock is held at the tenth of June 2026.
 */
const connection = process.env.TEST_DATABASE_URL;
const integration = describe.skipIf(!connection);
const database = scratchDatabase("month_start_reports");

const at = (day: string) => vi.setSystemTime(new Date(`${day}T12:00:00Z`));
async function paidOn(day: number) {
  at("2020-01-05");
  const books = await openBooks({ monthStartDay: day });
  at("2026-06-10");
  return books;
}

const everyDay = [
  "2026-01-20",
  "2026-01-25",
  "2026-03-24",
  "2026-03-31",
  "2026-05-24",
  "2026-06-02",
];
async function spendOn(books: Books, days: readonly string[] = everyDay) {
  const food = await books.category("Food");
  for (const [index, day] of days.entries()) {
    await books.spend(day, String(10 ** Math.min(index, 5)), food.id);
  }
  return food;
}
const spans = ({ buckets }: { buckets: { start: string; end: string }[] }) =>
  buckets.map(({ start, end }) => `${start} ${end}`);
const valuesOf = (of: Awaited<ReturnType<typeof getReport>>, label = "Food") => {
  const row = of.currencies[0]!.rows.find((one) => one.label === label)!;
  return { values: row.values, previous: row.previousValues };
};

integration("reports by a month that starts on payday", () => {
  beforeAll(database.create);
  afterAll(database.drop);
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    at("2026-06-10");
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  const range = { start: "2026-01-10", end: "2026-06-10" };

  it("groups by its months, and its columns come to what one for the range does", async () => {
    const books = await paidOn(25);
    await spendOn(books);
    const monthly = await getReport(books.actor, {
      report: "categories",
      bucket: "month",
      ...range,
    });
    expect(spans(monthly)).toEqual([
      // Clipped to the days asked for, as a calendar month is.
      "2026-01-10 2026-01-24",
      "2026-01-25 2026-02-24",
      "2026-02-25 2026-03-24",
      "2026-03-25 2026-04-24",
      "2026-04-25 2026-05-24",
      "2026-05-25 2026-06-10",
    ]);
    expect(valuesOf(monthly).values).toEqual(["1", "10", "100", "1000", "10000", "100000"]);
    const quarterly = await getReport(books.actor, {
      report: "categories",
      bucket: "quarter",
      ...range,
    });
    expect(spans(quarterly)).toEqual(["2026-01-10 2026-03-24", "2026-03-25 2026-06-10"]);
    expect(valuesOf(quarterly).values).toEqual(["111", "111000"]);
    const whole = await getReport(books.actor, { report: "categories", bucket: "none", ...range });
    expect(valuesOf(whole).values).toEqual(["111111"]);
  });

  it.each(["net-worth", "balance-sheet", "trial-balance", "cash-flow", "income-expense"] as const)(
    "gives %s a figure for each of its months that the days inside it make",
    async (report) => {
      // Asked about a month at a time by its days, which goes by no calendar at
      // all, the answers are the columns of the one that was grouped.
      const books = await paidOn(25);
      await spendOn(books);
      await books.receive("2026-02-24", "70.00");
      await books.receive("2026-02-25", "7.00");
      const grouped = await getReport(books.actor, {
        report,
        bucket: "month",
        start: "2026-01-25",
        end: "2026-06-10",
      });
      expect(grouped.buckets).toHaveLength(5);
      for (const [column, { start, end }] of grouped.buckets.entries()) {
        const alone = await getReport(books.actor, { report, bucket: "none", start, end });
        const figures = (of: typeof grouped, index: number) =>
          Object.fromEntries(
            of.currencies.flatMap(({ currency, rows }) =>
              rows
                .map((row) => [`${currency} ${row.key}`, row.values[index]!] as const)
                .filter(([, value]) => value !== "0"),
            ),
          );
        expect(figures(grouped, column), `${report} from ${start}`).toEqual(figures(alone, 0));
      }
    },
  );

  it("gives a trial balance of some accounts a figure for each of those months too", async () => {
    const books = await paidOn(25);
    await spendOn(books);
    const asking = { report: "trial-balance", accountIds: [books.checking.id] } as const;
    const grouped = await getReport(books.actor, { ...asking, bucket: "month", ...range });
    expect(grouped.buckets).toHaveLength(6);
    const checking = (of: typeof grouped) =>
      of.currencies[0]!.rows.find(({ label }) => label === "Checking")!.values;
    for (const [column, { start, end }] of grouped.buckets.entries()) {
      const alone = await getReport(books.actor, { ...asking, bucket: "none", start, end });
      expect(checking(grouped)[column], start).toBe(checking(alone)[0]);
    }
  });

  it("puts a part of a payment that is in an account in the month it was paid", async () => {
    const books = await paidOn(25);
    const loan = await createAccount(books.actor, {
      name: "Car loan",
      type: "loan",
      currency: "USD",
      inBudget: false,
      openingDate: "2020-01-01",
      openingBalance: "0",
    });
    const interest = await books.category("Interest");
    await books.budget({ categoryId: interest.id }, "50");
    for (const [index, date] of ["2026-04-24", "2026-04-25", "2026-05-25"].entries()) {
      await createTransaction(
        books.actor,
        {
          type: "withdrawal",
          fromAccountId: books.checking.id,
          date,
          payee: "Lender",
          description: null,
          amount: "310",
          legs: [
            { accountId: loan.id, amount: String(300 + index) },
            { categoryId: interest.id, amount: String(10 - index) },
          ],
        },
        nextKey(),
      );
    }

    const budgets = await getBudgetReport(books.actor, { start: "2026-03-25", end: "2026-06-10" });
    expect(
      budgets.periods.map(({ periodStart, movedOut }) => `${periodStart} ${movedOut}`).sort(),
    ).toEqual(["2026-04-01 300", "2026-05-01 301", "2026-06-01 302"]);
    // Asked from part-way through a month, which is reported whole.
    const within = await getBudgetReport(books.actor, { start: "2026-05-01", end: "2026-05-24" });
    expect(within.periods.map(({ movedOut }) => movedOut)).toEqual(["301"]);

    const held = await getReport(books.actor, {
      report: "trial-balance",
      bucket: "month",
      start: "2026-03-25",
      end: "2026-06-10",
      accountIds: [loan.id],
    });
    expect(spans(held)).toEqual([
      "2026-03-25 2026-04-24",
      "2026-04-25 2026-05-24",
      "2026-05-25 2026-06-10",
    ]);
    expect(valuesOf(held, "Car loan").values).toEqual(["300", "601", "903"]);
    expect(valuesOf(held, "Transfers with other accounts").values).toEqual([
      "-300",
      "-601",
      "-903",
    ]);
  });

  it("groups a range with a change in it by the months there were", async () => {
    const books = await openBooks();
    await spendOn(books, ["2026-05-31", "2026-06-10"]);
    await setPreferences(books.actor, { monthStartDay: 25 });
    at("2026-08-26");
    const grouped = await getReport(books.actor, {
      report: "net-worth",
      bucket: "month",
      start: "2026-05-01",
      end: "2026-08-26",
    });
    expect(spans(grouped)).toEqual([
      "2026-05-01 2026-05-31",
      "2026-06-01 2026-06-24",
      "2026-06-25 2026-07-24",
      "2026-07-25 2026-08-24",
      "2026-08-25 2026-08-26",
    ]);
  });

  it("sets a month beside the one with its name a year before", async () => {
    // The day was chosen in between, so the two are not the same days.
    at("2025-01-10");
    const books = await openBooks({ monthStartDay: 1 });
    const food = await books.category("Food");
    at("2025-09-10");
    await setPreferences(books.actor, { monthStartDay: 25 });
    at("2026-06-10");
    for (const [day, amount] of [
      ["2025-04-28", "1"],
      ["2025-05-02", "20"],
      ["2025-05-31", "300"],
      ["2026-04-28", "4000"],
      ["2026-05-20", "50000"],
    ] as const) {
      await books.spend(day, amount, food.id);
    }
    const compared = await getReport(books.actor, {
      report: "categories",
      bucket: "month",
      start: "2026-04-25",
      end: "2026-05-24",
      compare: "previous-year",
    });
    expect(spans(compared)).toEqual(["2026-04-25 2026-05-24"]);
    expect(valuesOf(compared)).toEqual({ values: ["54000"], previous: ["320"] });
    // One column is two dates and a year before them, whatever months start on.
    const whole = await getReport(books.actor, {
      report: "categories",
      bucket: "none",
      start: "2026-04-25",
      end: "2026-05-24",
      compare: "previous-year",
    });
    expect(valuesOf(whole)).toEqual({ values: ["54000"], previous: ["21"] });
  });

  it("sets it beside the same days a year before, where those were theirs too", async () => {
    const books = await paidOn(25);
    const food = await books.category("Food");
    for (const [day, amount] of [
      ["2025-04-24", "1"],
      ["2025-04-25", "20"],
      ["2025-05-24", "300"],
      ["2025-05-25", "4000"],
      ["2026-05-01", "50000"],
    ] as const) {
      await books.spend(day, amount, food.id);
    }
    const compared = await getReport(books.actor, {
      report: "categories",
      bucket: "month",
      start: "2026-04-25",
      end: "2026-05-24",
      compare: "previous-year",
    });
    expect(valuesOf(compared)).toEqual({ values: ["50000"], previous: ["320"] });
  });

  // The day was chosen in 2020, so the first of these are months of the calendar.
  it("refuses the same number of columns as it does for a calendar", async () => {
    const books = await paidOn(25);
    await spendOn(books);
    const asking = (start: string) =>
      getReport(books.actor, { report: "net-worth", bucket: "month", start, end: "2026-06-10" });
    expect((await asking("1976-07-01")).buckets).toHaveLength(600);
    await expect(asking("1976-06-30")).rejects.toThrow(
      "That range needs more than 600 month columns",
    );
    await expect(asking("0001-01-01")).rejects.toThrow("more than 600");
  });

  it("projects its months, and puts a bill in the one it falls in", async () => {
    const books = await paidOn(25);
    const bills = await books.category("Bills");
    await books.recur("Phone", "2026-06-24", { amount: "30.00", categoryId: bills.id });
    await books.recur("Gym", "2026-06-25", { amount: "45.00", categoryId: bills.id });
    // Already in the books, and dated ahead in the month that starts that week.
    await books.spend("2026-06-26", "12.00", bills.id);
    const forecast = await getForecast(books.actor, { periods: 3 });
    expect(
      forecast.currencies[0]!.periods.map(({ periodStart, start, end, expectedSpending }) => [
        periodStart,
        start,
        end,
        expectedSpending,
      ]),
    ).toEqual([
      ["2026-06-01", "2026-05-25", "2026-06-24", "30"],
      ["2026-07-01", "2026-06-25", "2026-07-24", "87"],
      ["2026-08-01", "2026-07-25", "2026-08-24", "75"],
    ]);
    // It opens on the month under way, whichever the calendar is still in.
    at("2026-06-26");
    const [first] = (await getForecast(books.actor, { periods: 1 })).currencies[0]!.periods;
    expect(first).toMatchObject({ periodStart: "2026-07-01", start: "2026-06-25" });
  });

  it("projects a budget by the month it is for, whichever days that is", async () => {
    const books = await paidOn(25);
    const food = await books.category("Food");
    await books.budget({ categoryId: food.id }, "100.00", { activeFrom: "2026-07-01" });
    await books.only({ categoryId: food.id }, "2026-07-26", "130.00");
    const forecast = await getForecast(books.actor, { periods: 3, basis: "recurring_and_budgets" });
    expect(forecast.currencies[0]!.periods.map(({ budgetedSpending }) => budgetedSpending)).toEqual(
      ["0", "100", "130"],
    );
  });

  it("averages what its own finished months spent, from the first day of the first", async () => {
    const books = await paidOn(25);
    const food = await books.category("Food");
    await books.spend("2026-04-24", "1.00", food.id);
    await books.spend("2026-04-25", "20.00", food.id);
    await books.spend("2026-05-24", "10.00", food.id);
    await books.spend("2026-05-25", "4.00", food.id);
    const forecast = await getForecast(books.actor, {
      periods: 2,
      lookback: 1,
      basis: "recurring_and_history",
    });
    // The rest of it in the month under way, which has spent four of it already.
    expect(forecast.currencies[0]!.periods.map(({ typicalSpending }) => typicalSpending)).toEqual([
      "26",
      "30",
    ]);
  });

  it("reads a range kept by name as its months, and the year summary's as the calendar's", async () => {
    const books = await paidOn(25);
    const keep = async (page: string, filters: Record<string, unknown>) =>
      (await createSavedFilter(books.actor, { page, name: JSON.stringify(filters), filters }))
        .range;
    const said = async (preset: string, page = "transactions") => keep(page, { preset });
    expect(await said("this-month")).toEqual({ start: "2026-05-25", end: "2026-06-10" });
    expect(await said("last-month")).toEqual({ start: "2026-04-25", end: "2026-05-24" });
    expect(await said("year-to-date")).toEqual({ start: "2025-12-25", end: "2026-06-10" });
    expect(await said("last-year")).toEqual({ start: "2024-12-25", end: "2025-12-24" });
    expect(await said("last-30")).toEqual({ start: "2026-05-12", end: "2026-06-10" });
    expect(await keep("reports", { report: "year-summary", preset: "last-year" })).toEqual({
      start: "2025-01-01",
      end: "2025-12-31",
    });
    expect(await keep("reports", { report: "categories", preset: "last-year" })).toEqual({
      start: "2024-12-25",
      end: "2025-12-24",
    });
    // Kept as the name, so another day moves what it covers with nobody
    // touching it: the first of the new months is the one from the 10th of July.
    await setPreferences(books.actor, { monthStartDay: 10 });
    at("2026-07-12");
    const [mine] = (await listSavedFilters(books.actor)).items.filter(
      ({ filters }) => filters.preset === "this-month",
    );
    expect(mine!.range).toEqual({ start: "2026-07-10", end: "2026-07-12" });
  });
});
