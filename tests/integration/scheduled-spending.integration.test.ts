import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { getDb } from "../../src/server/db/client.js";
import { auditEvents, postings, stagedTransactions } from "../../src/server/db/schema.js";
import { scheduledSpendingResultSchema } from "../../src/server/mcp-output-schemas.js";
import { getBudgetReport } from "../../src/server/services/budgets.js";
import { getForecast, getScheduledSpending } from "../../src/server/services/forecast.js";
import { proposeDueOccurrences } from "../../src/server/services/recurrences.js";
import { getSummary } from "../../src/server/services/summary.js";
import {
  commitStages,
  createStage,
  listStages,
  updateStage,
} from "../../src/server/services/staging.js";
import { setTransactionDeleted } from "../../src/server/services/transactions.js";
import { type Books, expectDeclared, nextKey, openBooks } from "./support/budget-books.js";
import { scratchDatabase } from "./support/scratch-database.js";

/** What is still due in the month under way. Today is the tenth of June 2026. */
const connection = process.env.TEST_DATABASE_URL;
const integration = describe.skipIf(!connection);
const database = scratchDatabase("scheduled_spending");

const toCome = async (books: Books, query: Record<string, unknown> = {}) =>
  expectDeclared(scheduledSpendingResultSchema, await getScheduledSpending(books.actor, query));
const said = async (books: Books, query: Record<string, unknown> = {}) =>
  (await toCome(books, query)).categories.map(
    ({ category, currency, amount, datedEntries, occurrences }) =>
      `${category} ${currency} ${amount} (${datedEntries} dated, ${occurrences} recurring)`,
  );

integration("what is still to come in the period under way", () => {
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

  it("counts entries dated in the rest of the month and no others", async () => {
    const books = await openBooks();
    const food = await books.category("Food");
    await books.spend("2026-06-10", "1.00", food.id);
    await books.spend("2026-06-11", "10.00", food.id);
    await books.spend("2026-06-30", "5.00", food.id);
    await books.spend("2026-07-01", "99.00", food.id);
    const mistake = await books.spend("2026-06-20", "44.00", food.id);
    await setTransactionDeleted(books.actor, mistake.id, mistake.version, true);
    expect(await toCome(books)).toMatchObject({
      periodUnit: "month",
      periodStart: "2026-06-01",
      end: "2026-06-30",
      from: "2026-06-10",
    });
    expect(await said(books)).toEqual(["Food USD 15 (2 dated, 0 recurring)"]);
    expect(await said(books, { periodUnit: "quarter" })).toEqual([
      "Food USD 15 (2 dated, 0 recurring)",
    ]);
    // The week of the eighth ends on Sunday the fourteenth.
    expect(await said(books, { periodUnit: "week" })).toEqual([
      "Food USD 10 (1 dated, 0 recurring)",
    ]);
  });

  it("counts a recurring payment once, through every way it can be here", async () => {
    const books = await openBooks();
    const rent = await books.category("Rent");
    const monthly = await books.recur("Landlord", "2026-06-20", {
      amount: "900.00",
      categoryId: rent.id,
    });
    // Not proposed yet.
    expect(await said(books)).toEqual(["Rent USD 900 (0 dated, 1 recurring)"]);
    // Entered by hand, ahead of its day.
    const typed = await books.spend("2026-06-20", "900.00", rent.id, { payee: "Landlord" });
    expect(await said(books)).toEqual(["Rent USD 900 (1 dated, 0 recurring)"]);
    await setTransactionDeleted(books.actor, typed.id, typed.version, true);
    // Proposed on the day it is due, and waiting.
    vi.setSystemTime(new Date("2026-06-20T12:00:00Z"));
    await proposeDueOccurrences(books.actor, monthly.id, "2026-06-20", 50);
    expect(await said(books)).toEqual(["Rent USD 900 (0 dated, 1 recurring)"]);
    // In the books, and so no longer to come.
    const [row] = (await listStages(books.actor, {})).items;
    await commitStages(books.actor, {
      stagedIds: [row!.id],
      expectedVersions: { [row!.id]: row!.version },
      idempotencyKey: nextKey(),
    });
    expect(await said(books)).toEqual([]);
  });

  it("counts one that is waiting for a day still to come once", async () => {
    const books = await openBooks();
    const rent = await books.category("Rent");
    // Due on Saturday the thirteenth, and dated the Monday after it.
    const monthly = await books.recur(
      "Landlord",
      "2026-06-13",
      { amount: "900.00", categoryId: rent.id },
      { weekendPolicy: "next_business_day" },
    );
    vi.setSystemTime(new Date("2026-06-13T12:00:00Z"));
    await proposeDueOccurrences(books.actor, monthly.id, "2026-06-13", 50);
    expect((await listStages(books.actor, {})).items).toMatchObject([
      { draft: { date: "2026-06-15" } },
    ]);
    expect(await said(books)).toEqual(["Rent USD 900 (0 dated, 1 recurring)"]);
  });

  it("takes a payment waiting in the queue as the row says it", async () => {
    const books = await openBooks();
    const [power, gas] = [await books.category("Power"), await books.category("Gas")];
    vi.setSystemTime(new Date("2026-06-01T12:00:00Z"));
    const bill = await books.recur("Utility", "2026-06-05", { categoryId: power.id });
    vi.setSystemTime(new Date("2026-06-05T12:00:00Z"));
    await proposeDueOccurrences(books.actor, bill.id, "2026-06-05", 50);
    vi.setSystemTime(new Date("2026-06-10T12:00:00Z"));
    // It says no amount, so it is named and counted as nothing.
    const without = await toCome(books);
    expect(without.categories).toEqual([]);
    expect(without.withoutAmount).toMatchObject([{ name: "Utility", date: "2026-06-05" }]);
    const [waiting] = (await listStages(books.actor, {})).items;
    await updateStage(books.actor, waiting!.id, {
      draft: { ...waiting!.draft, amount: "73.20", categoryId: gas.id },
      expectedVersion: waiting!.version,
    });
    expect(await said(books)).toEqual(["Gas USD 73.2 (0 dated, 1 recurring)"]);
  });

  it("does not count a row that no recurring transaction put in the queue", async () => {
    const books = await openBooks();
    const food = await books.category("Food");
    await createStage(books.actor, {
      draft: {
        type: "withdrawal",
        fromAccountId: books.checking.id,
        date: "2026-06-20",
        amount: "10.00",
        payee: "Shop",
        categoryId: food.id,
      },
      idempotencyKey: nextKey(),
    });
    expect(await said(books)).toEqual([]);
  });

  it("reads a refund as spending coming back, a split by its parts, and no transfer or paycheck", async () => {
    const books = await openBooks();
    const [food, home, pay] = [
      await books.category("Food"),
      await books.category("Home"),
      await books.category("Pay", "income"),
    ];
    const savings = await books.open("Savings");
    await books.recur("Cashback", "2026-06-15", {
      type: "deposit",
      amount: "12.00",
      categoryId: food.id,
    });
    await books.recur("Employer", "2026-06-15", {
      type: "deposit",
      amount: "2000.00",
      categoryId: pay.id,
    });
    await books.recur("Store", "2026-06-16", {
      amount: "50.00",
      legs: [
        { categoryId: food.id, amount: "20.00" },
        { categoryId: home.id, amount: "30.00" },
      ],
    });
    await books.recur("To savings", "2026-06-17", {
      type: "transfer",
      toAccountId: savings.id,
      amount: "100.00",
    });
    expect(await said(books)).toEqual([
      "Food USD 8 (0 dated, 2 recurring)",
      "Home USD 30 (0 dated, 1 recurring)",
    ]);
  });

  it("puts a payment a weekend moves in the month it is moved to", async () => {
    const books = await openBooks();
    const rent = await books.category("Rent");
    vi.setSystemTime(new Date("2026-05-20T12:00:00Z"));
    const shape = { categoryId: rent.id };
    await books.recur(
      "After",
      "2026-05-31",
      { ...shape, amount: "900.00" },
      { weekendPolicy: "next_business_day" },
    );
    await books.recur(
      "Before",
      "2026-05-31",
      { ...shape, amount: "50.00" },
      { weekendPolicy: "previous_business_day" },
    );
    // The 31st of May 2026 is a Sunday, and today is the Saturday before it. One
    // is Monday's, which is June, and the other was Friday's and nobody has
    // entered it.
    vi.setSystemTime(new Date("2026-05-30T12:00:00Z"));
    expect(await said(books)).toEqual(["Rent USD 50 (0 dated, 1 recurring)"]);
  });

  it("adds a group up over all of its categories, budgeted or not", async () => {
    const books = await openBooks();
    const [dining, bars] = [await books.category("Dining"), await books.category("Bars")];
    const out = await books.group("Going out", "standalone", [dining, bars]);
    await books.spend("2026-06-20", "30.00", dining.id);
    await books.spend("2026-06-21", "12.50", bars.id);
    expect((await toCome(books)).groups).toEqual([
      {
        groupId: out.id,
        name: "Going out",
        currency: "USD",
        amount: "42.5",
        datedEntries: 2,
        occurrences: 0,
      },
    ]);
  });

  it("reaches no balance, no report and no budget, and writes nothing", async () => {
    const books = await openBooks();
    const rent = await books.category("Rent");
    await books.budget({ categoryId: rent.id }, "1000.00");
    await books.recur("Landlord", "2026-06-20", { amount: "900.00", categoryId: rent.id });
    const everything = async () => ({
      report: await getBudgetReport(books.actor, { start: "2026-06-01", end: "2026-06-30" }),
      summary: await getSummary(books.actor, { start: "2026-06-01", end: "2026-06-30" }),
      forecast: await getForecast(books.actor, { periodUnit: "month", periods: 2 }),
      rows: await Promise.all(
        [postings, stagedTransactions, auditEvents].map((table) =>
          getDb().select().from(table).where(eq(table.userId, books.actor.userId)),
        ),
      ),
    });
    const before = await everything();
    expect(await said(books)).toEqual(["Rent USD 900 (0 dated, 1 recurring)"]);
    expect(await everything()).toEqual(before);
    expect(before.report.periods[0]!.rows).toMatchObject([
      { limit: "1000", actual: "0", remaining: "1000" },
    ]);
  });

  it("says what a projection says of the same month", async () => {
    const books = await openBooks();
    const [rent, food] = [await books.category("Rent"), await books.category("Food")];
    await books.recur("Landlord", "2026-06-20", { amount: "900.00", categoryId: rent.id });
    await books.recur(
      "Grocer",
      "2026-06-12",
      { amount: "30.00", categoryId: food.id },
      {
        frequency: "weekly",
      },
    );
    await books.spend("2026-06-19", "30.00", food.id, { payee: "Grocer" });
    await books.spend("2026-06-25", "11.00", food.id, { payee: "Baker" });
    const [june] = (await getForecast(books.actor, { periodUnit: "month", periods: 1 }))
      .currencies[0]!.periods;
    const { categories } = await toCome(books);
    const total = categories.reduce((sum, { amount }) => sum + Number(amount) * 100, 0);
    expect(total).toBe(Number(june!.expectedSpending) * 100);
    expect(categories).toMatchObject([
      { category: "Food", amount: "101", datedEntries: 2, occurrences: 2 },
      { category: "Rent", amount: "900" },
    ]);
  });

  it("reads nobody else's", async () => {
    const [mine, theirs] = [await openBooks(), await openBooks()];
    const food = await mine.category("Food");
    await mine.spend("2026-06-20", "30.00", food.id);
    await mine.recur("Landlord", "2026-06-20", { amount: "900.00", categoryId: food.id });
    expect(await toCome(theirs)).toMatchObject({ categories: [], groups: [], withoutAmount: [] });
  });
});
