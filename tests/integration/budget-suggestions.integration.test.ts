import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { budgetSuggestionsResultSchema } from "../../src/server/mcp-output-schemas.js";
import { setAccountArchived } from "../../src/server/services/accounts.js";
import { getBudgetSuggestions } from "../../src/server/services/budget-suggestions.js";
import { createBudgetPlans, getBudgetReport } from "../../src/server/services/budgets.js";
import { setCategoryArchived } from "../../src/server/services/categories.js";
import { setTransactionDeleted } from "../../src/server/services/transactions.js";
import { type Books, expectDeclared, nextKey, openBooks } from "./support/budget-books.js";
import { scratchDatabase } from "./support/scratch-database.js";

/** Budgets worked out from what was spent. Today is the tenth of June 2026. */
const connection = process.env.TEST_DATABASE_URL;
const integration = describe.skipIf(!connection);
const database = scratchDatabase("budget_suggestions");

const suggest = async (books: Books) =>
  expectDeclared(budgetSuggestionsResultSchema, await getBudgetSuggestions(books.actor));
const suggestionFor = async (books: Books, name: string) =>
  (await suggest(books)).suggestions.find(({ category }) => category === name);

integration("budgets suggested from what was spent", () => {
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

  /** A ledger that has been going for longer than the year these look at. */
  const settled = async () => {
    const books = await openBooks();
    await books.spend("2025-01-05", "1.00", (await books.category("Old")).id);
    return books;
  };

  it("counts a month with no spending as a month", async () => {
    const books = await settled();
    const pets = await books.category("Pets");
    await books.spend("2025-08-03", "90.00", pets.id);
    await books.spend("2026-02-03", "30.00", pets.id);
    expect(await suggest(books)).toMatchObject({
      months: 12,
      start: "2025-06-01",
      end: "2026-05-31",
      startsIn: { periodStart: "2026-06-01", start: "2026-06-01", end: "2026-06-30" },
      firstMonthEnds: null,
    });
    expect(await suggestionFor(books, "Pets")).toMatchObject({
      currency: "USD",
      average: "10",
      highest: { amount: "90", periodStart: "2025-08-01", start: "2025-08-01", end: "2025-08-31" },
      monthsWithSpending: 2,
      monthly: { amount: "10" },
    });
  });

  it("leaves out the month under way and what is dated after today", async () => {
    const books = await settled();
    const food = await books.category("Food");
    await books.spend("2026-05-31", "120.00", food.id);
    await books.spend("2026-06-01", "500.00", food.id);
    await books.spend("2026-07-01", "500.00", food.id);
    expect(await suggestionFor(books, "Food")).toMatchObject({ average: "10" });
  });

  it("takes refunds and deleted entries off, and offers nothing for what all came back", async () => {
    const books = await settled();
    const clothes = await books.category("Clothes");
    const returned = await books.category("Returned");
    await books.spend("2026-03-02", "150.00", clothes.id);
    await books.receive("2026-03-20", "30.00", clothes.id);
    const mistake = await books.spend("2026-04-02", "999.00", clothes.id);
    await setTransactionDeleted(books.actor, mistake.id, mistake.version, true);
    await books.spend("2026-03-02", "80.00", returned.id);
    await books.receive("2026-04-02", "80.00", returned.id);
    expect(await suggestionFor(books, "Clothes")).toMatchObject({
      average: "10",
      highest: { amount: "120" },
      monthsWithSpending: 1,
    });
    expect(await suggestionFor(books, "Returned")).toBeUndefined();
  });

  it("counts only whole months while the ledger is younger than a year", async () => {
    const books = await openBooks();
    const food = await books.category("Food");
    await books.spend("2026-03-12", "500.00", food.id);
    await books.spend("2026-04-12", "100.00", food.id);
    await books.spend("2026-05-12", "200.00", food.id);
    await books.spend("2026-04-20", "600.00", (await books.category("Insurance")).id);
    // March began before the ledger did, so it is no whole month.
    expect(await suggest(books)).toMatchObject({ months: 2, start: "2026-04-01" });
    expect(await suggestionFor(books, "Food")).toMatchObject({ average: "150" });
    // Once in two months may be once a year or the first of twelve.
    expect(await suggestionFor(books, "Insurance")).toMatchObject({
      monthsWithSpending: 1,
      fund: null,
    });
  });

  it("says when there will be a month to go by, and that there is nothing before", async () => {
    const empty = await openBooks();
    expect(await suggest(empty)).toMatchObject({
      months: 0,
      start: null,
      firstMonthEnds: null,
      suggestions: [],
    });
    const fresh = await openBooks();
    await fresh.spend("2026-05-20", "10.00", (await fresh.category("Food")).id);
    expect(await suggest(fresh)).toMatchObject({
      months: 0,
      firstMonthEnds: "2026-06-30",
      suggestions: [],
    });
  });

  it("offers to save up for a bill that comes a few times a year", async () => {
    const books = await settled();
    const insurance = await books.category("Insurance");
    const holiday = await books.category("Holiday");
    const doctor = await books.category("Doctor");
    const groceries = await books.category("Groceries");
    await books.spend("2025-09-15", "590.00", insurance.id);
    await books.spend("2026-03-15", "600.00", insurance.id);
    await books.spend("2025-07-20", "1200.00", holiday.id);
    // Twice, a month apart: nothing says when the next would be.
    await books.spend("2026-01-09", "40.00", doctor.id);
    await books.spend("2026-02-09", "40.00", doctor.id);
    for (let month = 1; month <= 5; month += 1) {
      await books.spend(`2026-0${month}-08`, "80.00", groceries.id);
    }
    expect((await suggestionFor(books, "Insurance"))!.fund).toEqual({
      activeFrom: "2026-06-01",
      targetAmount: "600",
      targetDate: "2026-09-15",
      targetRepeatMonths: 6,
    });
    expect((await suggestionFor(books, "Holiday"))!.fund).toEqual({
      activeFrom: "2026-06-01",
      targetAmount: "1200",
      targetDate: "2026-07-20",
      targetRepeatMonths: 12,
    });
    expect((await suggestionFor(books, "Doctor"))!.fund).toBeNull();
    expect((await suggestionFor(books, "Groceries"))!.fund).toBeNull();
  });

  it("looks past a turn that has already gone by", async () => {
    const books = await settled();
    const tires = await books.category("Tires");
    // Twice a year, near enough, and nothing in May, when the next was due.
    await books.spend("2025-06-20", "90.00", tires.id);
    await books.spend("2025-11-20", "90.00", tires.id);
    expect((await suggestionFor(books, "Tires"))!.fund).toMatchObject({
      targetDate: "2026-11-20",
      targetRepeatMonths: 6,
    });
  });

  it("does not say a bill paid this month is due again today", async () => {
    const books = await settled();
    const license = await books.category("License");
    await books.spend("2025-06-03", "70.00", license.id);
    await books.spend("2026-06-03", "75.00", license.id);
    expect((await suggestionFor(books, "License"))!.fund).toMatchObject({
      targetDate: "2027-06-03",
    });
  });

  it("starts a fund the month after when this month's bill is paid, so it is not charged with it", async () => {
    const books = await settled();
    const [insurance, holiday] = [await books.category("Insurance"), await books.category("Trip")];
    await books.spend("2025-06-03", "1200.00", insurance.id);
    await books.spend("2026-06-03", "1200.00", insurance.id);
    await books.spend("2025-09-20", "1200.00", holiday.id);
    const { startsIn, suggestions } = await suggest(books);
    expect(startsIn.periodStart).toBe("2026-06-01");
    const place = { currency: "USD", periodUnit: "month", activeFrom: startsIn.periodStart };
    const planFor = (id: string) => ({
      ...place,
      categoryId: id,
      amount: "0",
      rollover: true,
      ...suggestions.find(({ categoryId }) => categoryId === id)!.fund!,
    });
    await createBudgetPlans(books.actor, {
      budgets: [planFor(insurance.id), planFor(holiday.id)],
      idempotencyKey: nextKey(),
    });
    const { periods } = await getBudgetReport(books.actor, { start: "2026-06-01" });
    const june = periods.find(({ periodStart }) => periodStart === "2026-06-01")!.rows;
    expect(june.find(({ category }) => category === "Insurance")).toMatchObject({
      limit: null,
      actual: "1200",
    });
    expect(june.find(({ category }) => category === "Trip")).toMatchObject({ limit: "300" });
    vi.setSystemTime(new Date("2026-07-10T12:00:00Z"));
    const [july] = (await getBudgetReport(books.actor, { start: "2026-07-01" })).periods;
    expect(july!.rows.find(({ category }) => category === "Insurance")).toMatchObject({
      limit: "100",
      goal: { dueDate: "2027-06-03", perPeriod: "100", saved: "100" },
    });
  });

  it("goes by the day a bill was paid and not by one an entry was taken off", async () => {
    const books = await settled();
    const insurance = await books.category("Insurance");
    await books.spend("2026-03-04", "900.00", insurance.id);
    const mistake = await books.spend("2026-03-28", "900.00", insurance.id);
    await setTransactionDeleted(books.actor, mistake.id, mistake.version, true);
    expect((await suggestionFor(books, "Insurance"))?.fund).toMatchObject({
      targetAmount: "900",
      targetDate: "2027-03-04",
    });
  });

  it("offers a budget that can be saved as it stands, and says what it saved", async () => {
    const books = await settled();
    const [insurance, food] = [await books.category("Insurance"), await books.category("Food")];
    await books.spend("2025-09-15", "600.00", insurance.id);
    await books.spend("2026-04-15", "100.00", food.id);
    const { periodStart: startsIn } = (await suggest(books)).startsIn;
    const fund = (await suggestionFor(books, "Insurance"))!.fund!;
    const { monthly } = (await suggestionFor(books, "Food"))!;
    // A hundred over twelve months is 8.333..., and a budget is in cents.
    expect(monthly).toEqual({ amount: "8.33" });
    const place = { currency: "USD", periodUnit: "month", activeFrom: startsIn };
    await createBudgetPlans(books.actor, {
      budgets: [
        { ...place, categoryId: insurance.id, amount: "0", rollover: true, ...fund },
        { ...place, categoryId: food.id, ...monthly },
      ],
      idempotencyKey: nextKey(),
    });
    const [june] = (await getBudgetReport(books.actor, { start: startsIn, end: startsIn })).periods;
    // Six hundred by September, from June: four months to do it in.
    expect(june!.rows.find(({ category }) => category === "Insurance")).toMatchObject({
      limit: "150",
    });
    expect((await suggestionFor(books, "Insurance"))!.budgets).toHaveLength(1);
  });

  it("says which already have a budget, of their own or of their group", async () => {
    const books = await settled();
    const [food, dining, ended] = [
      await books.category("Food"),
      await books.category("Dining"),
      await books.category("Ended"),
    ];
    for (const { id, name } of [food, dining, ended]) {
      await books.spend("2026-04-15", "120.00", id, { payee: name });
    }
    const own = await books.budget({ categoryId: food.id }, "50.00", { periodUnit: "week" });
    await books.budget({ categoryId: ended.id }, "50.00", { activeTo: "2026-03-01" });
    const out = await books.group("Going out", "standalone", [dining]);
    await books.budget({ groupId: out.id }, "70.00");
    expect(await suggestionFor(books, "Food")).toMatchObject({
      budgets: [{ id: own.id, periodUnit: "week" }],
      coveredBy: null,
    });
    expect(await suggestionFor(books, "Dining")).toMatchObject({
      budgets: [],
      coveredBy: { groupId: out.id, name: "Going out" },
    });
    expect(await suggestionFor(books, "Ended")).toMatchObject({ budgets: [], coveredBy: null });
  });

  it("counts a closed account's spending, and offers nothing for an archived category", async () => {
    const books = await settled();
    const [food, gone] = [await books.category("Food"), await books.category("Gone")];
    const card = await books.open("Old card");
    await books.spend("2026-04-15", "120.00", food.id, { accountId: card.id });
    await books.spend("2026-04-15", "120.00", gone.id);
    await setAccountArchived(books.actor, card.id, card.version, true);
    await setCategoryArchived(books.actor, gone.id, gone.version, true);
    expect(await suggestionFor(books, "Food")).toMatchObject({ average: "10" });
    expect(await suggestionFor(books, "Gone")).toBeUndefined();
  });

  it("keeps currencies apart, the person's own first, and names what nobody filed", async () => {
    const books = await settled();
    const travel = await books.category("Travel");
    const euros = await books.open("Euros", "EUR");
    await books.spend("2026-04-15", "120.00", travel.id);
    await books.spend("2026-04-16", "2400.00", travel.id, { accountId: euros.id });
    await books.spend("2026-04-17", "60.00");
    const { suggestions, uncategorized } = await suggest(books);
    expect(suggestions.map(({ currency, average }) => [currency, average])).toEqual([
      ["USD", "10"],
      ["EUR", "200"],
    ]);
    expect(uncategorized).toEqual([{ currency: "USD", average: "5" }]);
  });

  it("reads nobody else's spending", async () => {
    const [mine, theirs] = [await settled(), await settled()];
    await mine.spend("2026-04-15", "120.00", (await mine.category("Food")).id);
    await mine.spend("2026-04-16", "60.00");
    expect(await suggest(theirs)).toMatchObject({ suggestions: [], uncategorized: [] });
  });
});
