import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { getDb } from "../../src/server/db/client.js";
import { budgetEntries, budgetPlans, postings } from "../../src/server/db/schema.js";
import {
  budgetEntryResultSchema,
  budgetMoveResultSchema,
  budgetPlanResultSchema,
  budgetReportResultSchema,
  budgetSuggestionsResultSchema,
  budgetYearResultSchema,
  scheduledSpendingResultSchema,
} from "../../src/server/mcp-output-schemas.js";
import {
  listBudgetMoves,
  moveBudgetAmount,
  undoBudgetMove,
} from "../../src/server/services/budget-moves.js";
import { getBudgetSuggestions } from "../../src/server/services/budget-suggestions.js";
import { getBudgetYear } from "../../src/server/services/budget-year.js";
import {
  getBudgetPlan,
  getBudgetReport,
  listBudgetEntries,
  listBudgetPlans,
  updateBudgetPlan,
} from "../../src/server/services/budgets.js";
import { getScheduledSpending } from "../../src/server/services/forecast.js";
import { setPreferences } from "../../src/server/services/preferences.js";
import { type Books, expectDeclared, nextKey, openBooks } from "./support/budget-books.js";
import { scratchDatabase } from "./support/scratch-database.js";

/**
 * Budgets for somebody whose months start on payday, and for somebody who has
 * just decided that theirs do.
 *
 * The clock is held at the tenth of June 2026 unless a test moves it.
 */
const connection = process.env.TEST_DATABASE_URL;
const integration = describe.skipIf(!connection);
const database = scratchDatabase("month_start_budgets");

const at = (day: string) => vi.setSystemTime(new Date(`${day}T12:00:00Z`));
const choose = ({ actor }: Books, monthStartDay: number) =>
  setPreferences(actor, { monthStartDay });

/** Books whose months have started on this day since before anything was in them. */
async function paidOn(day: number, preferences: Record<string, unknown> = {}) {
  at("2020-01-05");
  const books = await openBooks({ monthStartDay: day, ...preferences });
  at("2026-06-10");
  return books;
}

type Report = Awaited<ReturnType<typeof getBudgetReport>>;
const report = async ({ actor }: Books, query: Record<string, unknown> = {}) =>
  expectDeclared(budgetReportResultSchema, await getBudgetReport(actor, query));
const periodOf = (of: Report, key: string) => of.periods.find((one) => one.periodStart === key)!;
const rowOf = (of: Report, key: string, name: string) =>
  periodOf(of, key).rows.find((row) => row.category === name)!;

/** Every kind of budget there is, with something spent on each and something moved. */
async function openEverything() {
  const books = await openBooks();
  const named = async (...names: string[]) => {
    const made = [];
    for (const name of names) made.push(await books.category(name));
    return made;
  };
  const [groceries, dining, trip, insurance, rent, power, fun, car, books_] = await named(
    "Groceries",
    "Dining",
    "Trip",
    "Insurance",
    "Rent",
    "Power",
    "Fun",
    "Car",
    "Books",
  );
  const pay = await books.category("Pay", "income");
  const shared = await books.group("Leisure", "standalone", [fun!]);
  await books.group("Travel", "sum_of_children", [car!]);
  const monthly = { activeFrom: "2026-01-01" };
  const plans = [
    await books.budget({ categoryId: groceries!.id }, "400.00", { ...monthly, rollover: true }),
    await books.budget({ categoryId: dining!.id }, "150.00", {
      ...monthly,
      rollover: true,
      rolloverCap: "40.00",
      priority: 2,
    }),
    await books.budget({ categoryId: trip!.id }, "0", {
      ...monthly,
      rollover: true,
      targetAmount: "1200.00",
      targetDate: "2026-11-01",
    }),
    await books.budget({ categoryId: insurance!.id }, "0", {
      ...monthly,
      rollover: true,
      targetAmount: "600.00",
      targetDate: "2026-02-28",
      targetRepeatMonths: 6,
    }),
    await books.budget({ categoryId: rent!.id }, "1000.00", { ...monthly, percentOfPrevious: "3" }),
    await books.budget({ categoryId: power!.id }, "0", { ...monthly, lookbackPeriods: 3 }),
    await books.budget({ groupId: shared.id }, "0", { ...monthly, percentOfIncome: "10" }),
    await books.budget({ categoryId: car!.id }, "300.00", { ...monthly, periodUnit: "quarter" }),
    await books.budget({ categoryId: books_!.id }, "20.00", {
      ...monthly,
      periodUnit: "week",
      rollover: true,
    }),
  ];
  for (const [month, cost] of [
    ["2025-11", 90],
    ["2025-12", 110],
    ["2026-01", 100],
    ["2026-02", 140],
    ["2026-03", 60],
    ["2026-04", 100],
    ["2026-05", 170],
    ["2026-06", 80],
  ] as const) {
    await books.receive(`${month}-01`, String(cost * 25), pay.id);
    const spending: [{ id: string } | undefined, string][] = [
      [groceries, "03"],
      [groceries, "10"],
      [dining, "02"],
      [rent, "01"],
      [power, "07"],
      [fun, "09"],
      [car, "05"],
      [books_, "08"],
      [undefined, "06"],
    ];
    for (const [index, [spent, day]] of spending.entries()) {
      const payee = `Shop ${index}`;
      await books.spend(`${month}-${day}`, String(cost), spent?.id, { payee });
      if (month === "2026-06") continue;
      await books.spend(`${month}-26`, String(cost / 2), spent?.id, { payee });
    }
  }
  await books.spend("2026-03-04", "640.00", insurance!.id);
  await books.only({ categoryId: groceries!.id }, "2026-03-15", "450.00");
  await books.only({ categoryId: dining!.id }, "2026-09-01", "10.00");
  await moveBudgetAmount(books.actor, {
    fromCategoryId: groceries!.id,
    toCategoryId: dining!.id,
    currency: "USD",
    periodStart: "2026-04-20",
    amount: "25.00",
    idempotencyKey: nextKey(),
  });
  return { ...books, plans };
}

/**
 * A finished period, without the three figures in it that are about the future:
 * the day a fund is next due, the month that is in and how far off it is.
 */
const settled = (of: Report, today: string) =>
  of.periods
    .filter(({ end }) => end < today)
    .map((period) => ({
      ...period,
      rows: period.rows.map((row) => {
        if (!row.goal || row.goal.duePeriod.end < today) return row;
        const { dueDate: _day, duePeriod: _period, periodsLeft: _left, ...goal } = row.goal;
        return { ...row, goal };
      }),
    }));

integration("budgets by a month that starts on payday", () => {
  beforeAll(database.create);
  afterAll(database.drop);
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    at("2026-06-10");
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  describe("on the day another one is chosen", () => {
    const units = ["month", "quarter", "year", "week"] as const;
    const everyReport = async (books: Books) =>
      Promise.all(
        units.map((periodUnit) =>
          report(books, { periodUnit, start: "2025-10-01", end: "2026-06-10" }),
        ),
      );
    const stored = async ({ actor }: Books) => ({
      plans: await getDb()
        .select()
        .from(budgetPlans)
        .where(eq(budgetPlans.userId, actor.userId))
        .orderBy(budgetPlans.id),
      entries: await getDb()
        .select()
        .from(budgetEntries)
        .where(eq(budgetEntries.userId, actor.userId))
        .orderBy(budgetEntries.id),
      postings: await getDb()
        .select()
        .from(postings)
        .where(eq(postings.userId, actor.userId))
        .orderBy(postings.id),
    });

    it.each([25, 28, 31, 16, 15, 10, 5])(
      "moves no budget, no posting and nothing that is over, for day %i",
      async (day) => {
        const books = await openEverything();
        const before = await everyReport(books);
        const rows = await stored(books);
        const year = await getBudgetYear(books.actor, { year: 2026 });
        const moves = await listBudgetMoves(books.actor, { start: "2026-01-01" });
        await choose(books, day);

        expect(await stored(books)).toEqual(rows);
        const after = await everyReport(books);
        for (const [index, unit] of units.entries()) {
          expect(settled(after[index]!, "2026-06-10"), unit).toEqual(
            settled(before[index]!, "2026-06-10"),
          );
        }
        // Nor does the month under way: it ends on another day, and what it was
        // handed, planned and has spent by today is what it was this morning.
        const [then, now] = [before[0]!, after[0]!].map((one) => periodOf(one, "2026-06-01"));
        expect(now!.start).toBe("2026-06-01");
        expect(now!.end).not.toBe("2026-06-30");
        const figures = (rows: Report["periods"][number]["rows"]) =>
          rows.map(({ category, limit, actual, carriedIn, available }) => ({
            category,
            limit,
            actual,
            carriedIn,
            available,
          }));
        expect(figures(now!.rows)).toEqual(figures(then!.rows));
        expect(now!.toAssign).toEqual(then!.toAssign);

        const yearNow = await getBudgetYear(books.actor, { year: 2026 });
        const finished = (one: typeof year) =>
          one.currencies[0]!.sections.map(({ periodUnit, rows: budgets }) => ({
            periodUnit,
            rows: budgets.map(({ name, soFar, cells }) => ({
              name,
              soFar,
              cells: cells.slice(0, periodUnit === "month" ? 5 : periodUnit === "quarter" ? 1 : 0),
            })),
          }));
        expect(finished(yearNow)).toEqual(finished(year));
        expect((await listBudgetMoves(books.actor, { start: "2026-01-01" })).items).toEqual(
          moves.items,
        );
      },
      30_000,
    );

    it("goes on saying the same of those months once the new ones have begun", async () => {
      const books = await openEverything();
      const before = await report(books, { start: "2025-10-01", end: "2026-06-10" });
      await choose(books, 25);
      at("2026-07-02");
      const later = await report(books, { start: "2025-10-01", end: "2026-07-02" });
      expect(settled(later, "2026-06-01")).toEqual(settled(before, "2026-06-01"));
      expect(later.periods.slice(-2).map(({ start, end }) => `${start} ${end}`)).toEqual([
        "2026-06-01 2026-06-24",
        "2026-06-25 2026-07-24",
      ]);
    }, 30_000);

    it("keeps rows that the release before this one reads and writes", async () => {
      const books = await paidOn(25);
      const food = await books.category("Food");
      const plan = await books.budget({ categoryId: food.id }, "100.00", {
        activeFrom: "2026-03-28",
        activeTo: "2026-12-30",
      });
      await books.only({ categoryId: food.id }, "2026-05-28", "130.00");
      const { plans, entries } = await stored(books);
      // What it takes as a month: the first of a calendar one, in every column.
      expect(plans[0]).toMatchObject({ activeFrom: "2026-04-01", activeTo: "2027-01-01" });
      expect(entries[0]).toMatchObject({ periodStart: "2026-06-01" });
      expect(plan).toMatchObject({ start: "2026-03-25", end: "2027-01-24" });

      // And the row it writes for August is the month here called August.
      await getDb().insert(budgetEntries).values({
        userId: books.actor.userId,
        categoryId: food.id,
        currency: "USD",
        periodUnit: "month",
        periodStart: "2026-08-01",
        amount: "70",
      });
      at("2026-08-01");
      const read = await report(books, { start: "2026-08-01", end: "2026-08-01" });
      expect(periodOf(read, "2026-08-01")).toMatchObject({
        start: "2026-07-25",
        end: "2026-08-24",
      });
      expect(rowOf(read, "2026-08-01", "Food")).toMatchObject({ limit: "70", source: "entry" });
    });
  });

  describe("once months start on the 25th", () => {
    it("counts spending in the month its day is in", async () => {
      const books = await paidOn(25);
      const food = await books.category("Food");
      await books.budget({ categoryId: food.id }, "100.00");
      await books.spend("2026-05-24", "10.00", food.id);
      await books.spend("2026-05-25", "20.00", food.id);
      await books.spend("2026-06-01", "30.00", food.id);
      const read = await report(books, { start: "2026-05-01", end: "2026-06-10" });
      expect(read.periods.map(({ periodStart, start, end }) => [periodStart, start, end])).toEqual([
        ["2026-05-01", "2026-04-25", "2026-05-24"],
        ["2026-06-01", "2026-05-25", "2026-06-24"],
      ]);
      expect(rowOf(read, "2026-05-01", "Food").actual).toBe("10");
      expect(rowOf(read, "2026-06-01", "Food").actual).toBe("50");
      // A month that is over is counted to its own last day.
      expect(await report(books, { start: "2026-04-01", end: "2026-05-01" })).toMatchObject({
        asOf: "2026-05-24",
      });
      // The report opens on the month under way, whose days are these.
      expect((await report(books)).periods.map(({ start }) => start)).toEqual(["2026-05-25"]);
      at("2026-06-25");
      expect((await report(books)).periods.map(({ periodStart }) => periodStart)).toEqual([
        "2026-07-01",
      ]);
    });

    it("carries what is left over a change, through a short month and a long one", async () => {
      const books = await openBooks();
      const food = await books.category("Food");
      await books.budget({ categoryId: food.id }, "100.00", { rollover: true });
      await books.spend("2026-05-30", "130.00", food.id);
      // June is cut to the 24th, and what is spent on the 26th is July's.
      await choose(books, 25);
      await books.spend("2026-06-09", "40.00", food.id);
      at("2026-07-10");
      await books.spend("2026-06-26", "15.00", food.id);
      // The 10th again: July is over tomorrow and August runs to the 9th of September.
      await choose(books, 10);
      at("2026-09-12");
      await books.spend("2026-08-30", "7.00", food.id);
      const read = await report(books, { start: "2026-05-01", end: "2026-09-12" });
      expect(
        read.periods.map(({ periodStart, start, end }) => {
          const { actual, carriedIn } = rowOf(read, periodStart, "Food");
          return `${start} ${end}: ${carriedIn} in, ${actual} spent`;
        }),
      ).toEqual([
        "2026-05-01 2026-05-31: 400 in, 130 spent",
        "2026-06-01 2026-06-24: 370 in, 40 spent",
        "2026-06-25 2026-08-09: 430 in, 15 spent",
        "2026-08-10 2026-09-09: 515 in, 7 spent",
        "2026-09-10 2026-10-09: 608 in, 0 spent",
      ]);
    });

    it("takes a day of the month for the month it is in, and its date for itself", async () => {
      const books = await paidOn(25);
      const food = await books.category("Food");
      const entry = expectDeclared(
        budgetEntryResultSchema,
        await books.only({ categoryId: food.id }, "2026-06-25", "70.00"),
      );
      expect(entry).toMatchObject({
        periodStart: "2026-07-01",
        start: "2026-06-25",
        end: "2026-07-24",
      });
      // Sent back as it was read, which names the same month and not the one
      // the first of July would be a day of in anybody else's.
      const raised = await books.only({ categoryId: food.id }, entry.periodStart, "75.00", {
        expectedVersion: entry.version,
      });
      // The same again changes nothing, and is answered with the same days.
      expect(
        await books.only({ categoryId: food.id }, "2026-07-24", "75.00", {
          expectedVersion: raised.version,
        }),
      ).toEqual(raised);
      expect(await listBudgetEntries(books.actor)).toHaveLength(1);
    });

    it("takes a share of all that came in over the month before", async () => {
      const books = await paidOn(25);
      const food = await books.category("Food");
      const pay = await books.category("Pay", "income");
      await books.budget({ categoryId: food.id }, "0", {
        activeFrom: "2026-06-01",
        percentOfIncome: "10",
      });
      await books.receive("2026-04-24", "1.00", pay.id);
      await books.receive("2026-04-25", "1000.00", pay.id);
      await books.receive("2026-05-24", "500.00", pay.id);
      await books.receive("2026-05-25", "70.00", pay.id);
      expect(rowOf(await report(books), "2026-06-01", "Food").limit).toBe("150");
      // The page for the year reads the same income by a query of its own.
      const year = await getBudgetYear(books.actor, {});
      expect(year.currencies[0]!.sections[0]!.rows[0]!.cells[5]).toMatchObject({ planned: "150" });
    });

    it("refuses a budget that would end in the month before it starts", async () => {
      const books = await paidOn(10);
      const food = await books.category("Food");
      // June by its date, and a day that is still in May. In the order they
      // were sent they look right.
      await expect(
        books.budget({ categoryId: food.id }, "10.00", {
          activeFrom: "2026-06-01",
          activeTo: "2026-06-05",
        }),
      ).rejects.toThrow(
        "This one runs from the month of Jun 10 – Jul 9, 2026, and ending it in the month of May 10 – Jun 9, 2026 would be earlier than that.",
      );
    });

    it("changes a budget from the month a day is in", async () => {
      const books = await paidOn(25);
      const food = await books.category("Food");
      const plan = await books.budget({ categoryId: food.id }, "100.00");
      // The 26th of May is a day of the month under way, which began the day before.
      const changed = expectDeclared(
        budgetPlanResultSchema,
        await updateBudgetPlan(books.actor, plan.id, {
          amount: "120.00",
          appliesFrom: "2026-05-26",
          expectedVersion: plan.version,
        }),
      );
      expect(changed).toMatchObject({ activeFrom: "2026-06-01", start: "2026-05-25", end: null });
      expect(await getBudgetPlan(books.actor, plan.id)).toMatchObject({
        activeTo: "2026-05-01",
        end: "2026-05-24",
      });
      expect(await books.limits("Food", "2026-05-01", "2026-06-10")).toEqual([
        "2026-05 100",
        "2026-06 120",
      ]);
      await expect(
        updateBudgetPlan(books.actor, changed.id, {
          amount: "1.00",
          appliesFrom: "2026-05-24",
          expectedVersion: changed.version,
        }),
      ).rejects.toMatchObject({ details: { fields: ["appliesFrom"] } });
    });

    it("changes nothing in a month that is over before the calendar's is", async () => {
      const books = await paidOn(25);
      const food = await books.category("Food");
      const plan = await books.budget({ categoryId: food.id }, "100.00", {
        activeFrom: "2026-01-01",
      });
      at("2026-05-26");
      await expect(
        updateBudgetPlan(books.actor, plan.id, {
          amount: "120.00",
          appliesFrom: "2026-05-24",
          expectedVersion: plan.version,
        }),
      ).rejects.toThrow("The month of Apr 25 – May 24, 2026 is over");
    });

    it("says the days of a budget and of an amount wherever one is listed or saved", async () => {
      const books = await paidOn(25);
      const food = await books.category("Food");
      const window = { activeFrom: "2026-06-01", activeTo: "2026-07-01" };
      const days = { start: "2026-05-25", end: "2026-07-24" };
      const plan = await books.budget({ categoryId: food.id }, "100.00", window);
      expect(plan).toMatchObject({ ...window, ...days });
      expect(await listBudgetPlans(books.actor)).toMatchObject([{ ...window, ...days }]);
      const same = { amount: "100.00", expectedVersion: plan.version };
      expect(await updateBudgetPlan(books.actor, plan.id, same)).toMatchObject({
        version: plan.version,
        ...days,
      });
      const named = { periodStart: "2026-06-01", start: "2026-05-25", end: "2026-06-24" };
      expect(await books.only({ categoryId: food.id }, "2026-06-24", "70.00")).toMatchObject(named);
      expect(await listBudgetEntries(books.actor)).toMatchObject([named]);
    });

    it("refuses in the days of the months it is about", async () => {
      const books = await paidOn(25);
      const food = await books.category("Food");
      const first = await books.budget({ categoryId: food.id }, "100.00", {
        activeFrom: "2026-06-01",
        activeTo: "2026-07-01",
      });
      // From a day in the month called September, and the first runs to 24 July.
      await books.budget({ categoryId: food.id }, "120.00", { activeFrom: "2026-08-26" });
      await expect(
        books.budget({ categoryId: food.id }, "5.00", { activeFrom: "2026-07-24" }),
      ).rejects.toThrow(
        /already covers the month of May 25 – Jun 24, 2026 through the month of Jun 25 – Jul 24, 2026\./,
      );
      const move = (patch: object) =>
        updateBudgetPlan(books.actor, first.id, { ...patch, expectedVersion: first.version });
      await expect(move({ activeTo: "2026-08-25" })).rejects.toThrow(
        /already starts in the month of Aug 25 – Sep 24, 2026,/,
      );
      await expect(move({ amount: "1.00", appliesFrom: "2026-05-24" })).rejects.toThrow(
        "The month of Apr 25 – May 24, 2026 is over, and a change can start in the month of May 25 – Jun 24, 2026 or later.",
      );
      await expect(
        moveBudgetAmount(books.actor, {
          fromCategoryId: food.id,
          toCategoryId: (await books.category("Fun")).id,
          currency: "USD",
          periodStart: "2026-05-24",
          amount: "1.00",
          idempotencyKey: nextKey(),
        }),
      ).rejects.toThrow("Food has no USD budget for the month of Apr 25 – May 24, 2026.");
      await expect(
        books.budget({ categoryId: (await books.category("Trip")).id }, "0", {
          rollover: true,
          activeFrom: "2026-06-01",
          targetAmount: "90.00",
          targetDate: "2026-05-24",
        }),
      ).rejects.toThrow(
        "This one starts in the month of May 25 – Jun 24, 2026 and is needed by the month of Apr 25 – May 24, 2026.",
      );
      // One period longer, which is answered with the day that ends.
      expect(await move({ activeTo: "2026-08-24" })).toMatchObject({
        activeTo: "2026-08-01",
        start: "2026-05-25",
        end: "2026-08-24",
      });
    });

    it("goes on saving for the bill a month still holds when it is changed from that month", async () => {
      const books = await paidOn(25);
      const insurance = await books.category("Insurance");
      const plan = await books.budget({ categoryId: insurance.id }, "0", {
        rollover: true,
        targetAmount: "600.00",
        targetDate: "2026-07-28",
        targetRepeatMonths: 6,
      });
      // The 25th of July begins the month the 28th is in, so this bill is still ahead of it.
      const changed = await updateBudgetPlan(books.actor, plan.id, {
        priority: 1,
        appliesFrom: "2026-07-25",
        expectedVersion: plan.version,
      });
      expect(changed).toMatchObject({ activeFrom: "2026-08-01", targetDate: "2026-07-28" });
    });

    it("saves for a bill until the month its day is in", async () => {
      const books = await paidOn(25);
      const insurance = await books.category("Insurance");
      const plan = await books.budget({ categoryId: insurance.id }, "0", {
        activeFrom: "2026-03-01",
        rollover: true,
        targetAmount: "600.00",
        targetDate: "2026-07-28",
        targetRepeatMonths: 6,
      });
      // Kept to the day, and the 28th of July is in the month called August.
      expect(plan).toMatchObject({
        targetDate: "2026-07-28",
        targetPeriod: { periodStart: "2026-08-01", start: "2026-07-25", end: "2026-08-24" },
      });
      const read = await report(books, { start: "2026-03-01", end: "2026-06-10" });
      expect(rowOf(read, "2026-03-01", "Insurance").limit).toBe("100");
      const year = await getBudgetYear(books.actor, {});
      expect(year.currencies[0]!.sections[0]!.rows[0]!.cells[2]!.planned).toBe("100");
      expect(rowOf(read, "2026-06-01", "Insurance").goal).toMatchObject({
        dueDate: "2026-07-28",
        duePeriod: { periodStart: "2026-08-01", start: "2026-07-25" },
        nextDueDate: "2027-01-28",
        periodsLeft: 2,
        perPeriod: "100",
      });
      // Paid on the day, in the month it was saved for.
      await books.spend("2026-07-28", "600.00", insurance.id);
      at("2026-08-26");
      const after = await report(books, { start: "2026-08-01", end: "2026-08-26" });
      expect(rowOf(after, "2026-09-01", "Insurance").goal!.previous).toMatchObject({
        dueDate: "2026-07-28",
        paid: { amount: "600", periodStart: "2026-08-01", start: "2026-07-25", end: "2026-08-24" },
        held: "0",
      });
      expect(rowOf(after, "2026-09-01", "Insurance")).toMatchObject({
        limit: "100",
        carriedIn: "0",
      });
    });

    it("reads a fund's only date as a day, the first of a month as well", async () => {
      const books = await paidOn(10);
      const trip = await books.category("Trip");
      // The first of November is in October here, which is when it is needed by.
      const plan = await books.budget({ categoryId: trip.id }, "0", {
        activeFrom: "2026-06-01",
        rollover: true,
        targetAmount: "500.00",
        targetDate: "2026-11-01",
      });
      expect(plan.targetPeriod).toEqual({
        periodStart: "2026-10-01",
        start: "2026-10-10",
        end: "2026-11-09",
      });
      expect(rowOf(await report(books), "2026-06-01", "Trip").limit).toBe("100");
    });

    it("moves an amount within one of its months, lists it by a day and takes it back", async () => {
      const books = await paidOn(25);
      const [food, fun] = [await books.category("Food"), await books.category("Fun")];
      await books.budget({ categoryId: food.id }, "100.00");
      await books.budget({ categoryId: fun.id }, "50.00");
      const move = expectDeclared(
        budgetMoveResultSchema,
        await moveBudgetAmount(books.actor, {
          fromCategoryId: food.id,
          toCategoryId: fun.id,
          currency: "USD",
          periodStart: "2026-05-28",
          amount: "20.00",
          idempotencyKey: nextKey(),
        }),
      );
      expect(move).toMatchObject({
        periodStart: "2026-06-01",
        start: "2026-05-25",
        end: "2026-06-24",
      });
      expect(await books.limits("Fun", "2026-05-01", "2026-06-10")).toEqual([
        "2026-05 50",
        "2026-06 70",
      ]);
      const listed = async (query: Record<string, unknown>) =>
        (await listBudgetMoves(books.actor, query)).items.map(({ id }) => id);
      expect(await listed({ start: "2026-05-25", end: "2026-05-25" })).toEqual([move.id]);
      expect(await listed({ start: "2026-04-25", end: "2026-05-24" })).toEqual([]);
      expect(await listed({})).toEqual([move.id]);
      expect((await listBudgetMoves(books.actor, {})).items).toMatchObject([
        { periodStart: "2026-06-01", start: "2026-05-25", end: "2026-06-24" },
      ]);
      // Asked for no days it is the month under way, which has none in it once
      // the next one has begun.
      at("2026-06-26");
      expect(await listed({})).toEqual([]);
      at("2026-06-10");
      await undoBudgetMove(books.actor, move.id);
      expect(await books.limits("Fun", "2026-06-01", "2026-06-10")).toEqual(["2026-06 50"]);
    });

    it("moves out of what a budget worked out from its own months", async () => {
      const books = await paidOn(25);
      const [power, fun] = [await books.category("Power"), await books.category("Fun")];
      await books.budget({ categoryId: power.id }, "0", { lookbackPeriods: 1 });
      await books.budget({ categoryId: fun.id }, "50.00");
      await books.spend("2026-05-24", "40.00", power.id);
      await books.spend("2026-05-25", "500.00", power.id);
      const move = await moveBudgetAmount(books.actor, {
        fromCategoryId: power.id,
        toCategoryId: fun.id,
        currency: "USD",
        periodStart: "2026-06-01",
        amount: "10.00",
        idempotencyKey: nextKey(),
      });
      expect(move.from).toMatchObject({ before: "40", after: "30" });
      // And out of the month that has begun, by the calendar still to come.
      at("2026-06-26");
      const next = await moveBudgetAmount(books.actor, {
        fromCategoryId: power.id,
        toCategoryId: fun.id,
        currency: "USD",
        periodStart: "2026-07-01",
        amount: "10.00",
        idempotencyKey: nextKey(),
      });
      expect(next.from).toMatchObject({ before: "500", after: "490" });
    });

    it("suggests from its own months, and from the first whole one there is", async () => {
      const books = await paidOn(25);
      const food = await books.category("Food");
      // Begins part-way through the month from the 25th of January, which is
      // left out, so three whole ones are over: to the 24th of May.
      await books.spend("2026-02-05", "999.00", food.id);
      await books.spend("2026-02-25", "30.00", food.id);
      await books.spend("2026-03-24", "30.00", food.id);
      await books.spend("2026-05-24", "90.00", food.id);
      await books.spend("2026-05-25", "500.00", food.id);
      await books.budget({ categoryId: food.id }, "100.00", {
        activeFrom: "2026-05-01",
        activeTo: "2026-06-01",
      });
      const suggested = expectDeclared(
        budgetSuggestionsResultSchema,
        await getBudgetSuggestions(books.actor),
      );
      expect(suggested).toMatchObject({
        months: 3,
        start: "2026-02-25",
        end: "2026-05-24",
        startsIn: { periodStart: "2026-06-01", start: "2026-05-25", end: "2026-06-24" },
      });
      expect(suggested.suggestions[0]).toMatchObject({
        average: "50",
        highest: {
          amount: "90",
          periodStart: "2026-05-01",
          start: "2026-04-25",
          end: "2026-05-24",
        },
        monthsWithSpending: 2,
        budgets: [{ activeFrom: "2026-05-01", start: "2026-04-25" }],
      });
      // The month that starts on the 25th of June has begun, and the one before
      // it is over a week before the calendar says so.
      at("2026-06-26");
      expect(await getBudgetSuggestions(books.actor)).toMatchObject({
        months: 4,
        end: "2026-06-24",
        startsIn: { periodStart: "2026-07-01", start: "2026-06-25" },
        // The budget it had ran to the end of that one.
        suggestions: [{ budgets: [] }],
      });
    });

    it("suggests nothing from a month the ledger begins on the second day of", async () => {
      const books = await paidOn(25);
      const food = await books.category("Food");
      await books.spend("2026-02-26", "30.00", food.id);
      await books.spend("2026-05-24", "90.00", food.id);
      expect(await getBudgetSuggestions(books.actor)).toMatchObject({
        months: 2,
        start: "2026-03-25",
      });
    });

    it("says what is still to come before its own month ends", async () => {
      const books = await paidOn(25);
      const bills = await books.category("Bills");
      await books.recur("Phone", "2026-06-24", { amount: "30.00", categoryId: bills.id });
      await books.recur("Gym", "2026-06-25", { amount: "45.00", categoryId: bills.id });
      const coming = async () =>
        expectDeclared(scheduledSpendingResultSchema, await getScheduledSpending(books.actor, {}));
      const june = await coming();
      expect(june).toMatchObject({
        periodStart: "2026-06-01",
        start: "2026-05-25",
        end: "2026-06-24",
      });
      expect(JSON.stringify(june)).toContain('"30"');
      expect(JSON.stringify(june)).not.toContain('"45"');
    });
  });

  describe("a year of them", () => {
    it("is the twelve months called January to December, whatever days those are", async () => {
      const books = await paidOn(25);
      const food = await books.category("Food");
      await books.budget({ categoryId: food.id }, "100.00", { activeFrom: "2026-01-01" });
      await books.budget({ categoryId: food.id }, "250.00", {
        activeFrom: "2026-01-01",
        periodUnit: "quarter",
      });
      await books.spend("2025-12-24", "1.00", food.id);
      await books.spend("2025-12-25", "10.00", food.id);
      await books.spend("2026-01-24", "20.00", food.id);
      await books.spend("2026-01-25", "40.00", food.id);
      const year = expectDeclared(budgetYearResultSchema, await getBudgetYear(books.actor, {}));
      expect(year).toMatchObject({ year: 2026, start: "2025-12-25", end: "2026-12-24" });
      const [months, quarters] = year.currencies[0]!.sections;
      expect(months!.periods.slice(0, 2)).toEqual([
        { periodStart: "2026-01-01", start: "2025-12-25", end: "2026-01-24", state: "finished" },
        { periodStart: "2026-02-01", start: "2026-01-25", end: "2026-02-24", state: "finished" },
      ]);
      expect(months!.rows[0]!.cells.slice(0, 2)).toEqual([
        { planned: "100", spent: "30" },
        { planned: "100", spent: "40" },
      ]);
      expect(quarters!.periods[0]).toMatchObject({ start: "2025-12-25", end: "2026-03-24" });
      expect(quarters!.rows[0]!.cells[0]).toEqual({ planned: "250", spent: "70" });
    });

    it("opens on the year whose month is under way, which the last week of December begins", async () => {
      const books = await paidOn(25);
      const food = await books.category("Food");
      await books.budget({ categoryId: food.id }, "100.00");
      at("2026-12-24");
      expect(await getBudgetYear(books.actor, {})).toMatchObject({ year: 2026 });
      at("2026-12-25");
      const year = await getBudgetYear(books.actor, {});
      expect(year).toMatchObject({ year: 2027, start: "2026-12-25" });
      expect(year.currencies[0]!.sections[0]!.periods[0]!.state).toBe("running");
    });

    it("works out the month under way as soon as the one before it is over", async () => {
      const books = await paidOn(25);
      const power = await books.category("Power");
      await books.budget({ categoryId: power.id }, "0", {
        activeFrom: "2026-01-01",
        lookbackPeriods: 1,
      });
      await books.spend("2026-06-24", "40.00", power.id);
      // By the calendar June is still running and July is not begun.
      at("2026-06-26");
      const { cells } = (await getBudgetYear(books.actor, {})).currencies[0]!.sections[0]!.rows[0]!;
      expect(cells.slice(5, 8)).toEqual([
        { planned: "0", spent: "40" },
        { planned: "40", spent: "0" },
        { planned: null, spent: null, undecided: true },
      ]);
    });

    it("adds up across a change, a cut month in its quarter and its year", async () => {
      const books = await openBooks();
      const food = await books.category("Food");
      for (const periodUnit of ["month", "quarter", "year"]) {
        await books.budget({ categoryId: food.id }, "100.00", { periodUnit });
      }
      await books.spend("2026-05-31", "1.00", food.id);
      await choose(books, 25);
      at("2026-12-30");
      for (const [day, amount] of [
        ["2026-06-24", "2.00"],
        ["2026-06-25", "4.00"],
        ["2026-09-24", "8.00"],
        ["2026-09-25", "16.00"],
        ["2026-12-24", "32.00"],
        ["2026-12-25", "64.00"],
      ] as const) {
        await books.spend(day, amount, food.id);
      }
      const year = await getBudgetYear(books.actor, { year: 2026 });
      expect(year).toMatchObject({ start: "2026-01-01", end: "2026-12-24" });
      const spent = year.currencies[0]!.sections.map(({ rows }) =>
        rows[0]!.cells.map((cell) => Number(cell.spent)),
      );
      expect(spent).toEqual([[0, 0, 0, 0, 1, 2, 4, 0, 8, 16, 0, 32], [0, 3, 12, 48], [63]]);
    });
  });

  it("is one person's own, beside somebody who never chose", async () => {
    const [chose, never] = [await paidOn(25), await openBooks()];
    for (const books of [chose, never]) {
      const food = await books.category("Food");
      await books.budget({ categoryId: food.id }, "100.00");
      await books.spend("2026-05-28", "10.00", food.id);
    }
    const actual = async (books: Books) =>
      rowOf(await report(books, { start: "2026-06-01", end: "2026-06-10" }), "2026-06-01", "Food")
        .actual;
    expect(await actual(chose)).toBe("10");
    expect(await actual(never)).toBe("0");
    expect((await listBudgetPlans(never.actor)).map(({ start }) => start)).toEqual(["2026-01-01"]);
  });
});
