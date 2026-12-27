import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createAccount } from "../../src/server/services/accounts.js";
import { getBudgetSuggestions } from "../../src/server/services/budget-suggestions.js";
import { moveBudgetAmount } from "../../src/server/services/budget-moves.js";
import { getBudgetYear } from "../../src/server/services/budget-year.js";
import { getBudgetReport } from "../../src/server/services/budgets.js";
import { getForecast, getScheduledSpending } from "../../src/server/services/forecast.js";
import { proposeDueOccurrences } from "../../src/server/services/recurrences.js";
import {
  commitStages,
  createStage,
  listStages,
  updateStage,
} from "../../src/server/services/staging.js";
import { createTransaction } from "../../src/server/services/transactions.js";
import { type Books, nextKey, openBooks } from "./support/budget-books.js";
import { scratchDatabase } from "./support/scratch-database.js";

/**
 * Budgets of a ledger whose loan payments are one entry each. A budget is about
 * what was spent, so the interest is in one and the principal is in none, and
 * every page of it reads the same as it would have with the principal written
 * as a transfer of its own. Today is the tenth of June 2026.
 */
const integration = describe.skipIf(!process.env.TEST_DATABASE_URL);
const database = scratchDatabase("split_part_budgets");

type Loan = { books: Books; mortgage: string; interest: string; escrow: string };
type Way = "one entry" | "two entries";
const PAYEE = "Home Loan Servicing";

const borrowed = async (): Promise<Loan> => {
  const books = await openBooks();
  const { id: mortgage } = await createAccount(books.actor, {
    name: "Mortgage",
    type: "loan",
    currency: "USD",
    openingDate: "2025-01-01",
    openingBalance: "-300000",
    inBudget: false,
  } as Parameters<typeof createAccount>[1]);
  const interest = (await books.category("Interest")).id;
  const escrow = (await books.category("Escrow")).id;
  return { books, mortgage, interest, escrow };
};
const payment = ({ books, mortgage, interest, escrow }: Loan, extra = {}) => ({
  type: "withdrawal",
  fromAccountId: books.checking.id,
  payee: PAYEE,
  amount: "2296.20",
  legs: [
    { accountId: mortgage, amount: "271.20" },
    { categoryId: interest, amount: "1625" },
    { categoryId: escrow, amount: "400" },
  ],
  ...extra,
});
const enter = ({ books }: Loan, draft: Record<string, unknown>) =>
  createTransaction(
    books.actor,
    draft as unknown as Parameters<typeof createTransaction>[1],
    nextKey(),
    true,
  );
const pay = async (loan: Loan, date: string, way: Way) => {
  if (way === "one entry") return enter(loan, payment(loan, { date }));
  const [principal, ...spent] = payment(loan).legs;
  await enter(loan, payment(loan, { date, amount: "2025", legs: spent }));
  return enter(loan, {
    type: "transfer",
    fromAccountId: loan.books.checking.id,
    toAccountId: loan.mortgage,
    payee: PAYEE,
    date,
    sourceAmount: principal!.amount,
  });
};
/** An answer with the ids taken out, because two people's are never the same. */
const said = (view: unknown): unknown =>
  JSON.parse(JSON.stringify(view).replaceAll(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f-]{22}/g, "an id"));
const toCome = async (loan: Loan) => {
  const { categories, withoutAmount } = await getScheduledSpending(loan.books.actor, {});
  return {
    categories: categories.map(
      ({ category, amount, datedEntries, occurrences }) =>
        `${category} ${amount} (${datedEntries} dated, ${occurrences} recurring)`,
    ),
    withoutAmount: withoutAmount.map(({ name }) => name),
  };
};
const recur = (loan: Loan, anchorDate: string, extra = {}) =>
  loan.books.recur(PAYEE, anchorDate, payment(loan, extra));

integration("budgets, where part of a payment lands in an account", () => {
  beforeAll(database.create, 60_000);
  afterAll(database.drop, 60_000);
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-06-10T12:00:00Z"));
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("says the same on every page as it would of two entries", async () => {
    const pages: Record<string, unknown>[] = [];
    for (const way of ["one entry", "two entries"] as const) {
      const loan = await borrowed();
      const { books, interest, escrow } = loan;
      const { actor } = books;
      await books.receive("2025-01-02", "90000", (await books.category("Salary", "income")).id);
      await pay(loan, "2025-02-05", way);
      for (const month of ["12", "01", "02", "03", "04", "05", "06"]) {
        await pay(loan, `${month === "12" ? 2025 : 2026}-${month}-05`, way);
      }
      await pay(loan, "2026-06-25", way);
      const suggested = await getBudgetSuggestions(actor);
      const target = { categoryId: interest };
      await books.budget(target, "1500", { rollover: true });
      await books.budget({ categoryId: escrow }, "500", { rollover: true });
      const move = {
        fromCategoryId: escrow,
        toCategoryId: interest,
        currency: "USD",
        periodStart: "2026-06-01",
        amount: "50",
        idempotencyKey: nextKey(),
      };
      await moveBudgetAmount(actor, move);
      pages.push({
        suggested: said(suggested),
        report: said(await getBudgetReport(actor, { start: "2026-01-01", end: "2026-06-30" })),
        year: said(await getBudgetYear(actor, { year: 2026 })),
        toCome: said(await getScheduledSpending(actor, {})),
        forecast: said(
          await getForecast(actor, { periodUnit: "month", basis: "recurring_and_budgets" }),
        ),
      });
    }
    const [asOne, asTwo] = pages;
    for (const page of Object.keys(asOne!)) expect(asOne![page], page).toEqual(asTwo![page]);

    // And what they say is the interest, the escrow, and what left for the loan.
    const report = asOne!.report as Awaited<ReturnType<typeof getBudgetReport>>;
    const june = report.periods.find(({ periodStart }) => periodStart === "2026-06-01")!;
    expect(june).toMatchObject({ spent: "2025", movedOut: "271.2" });
    expect(june.rows.map(({ category, actual }) => [category, actual])).toEqual(
      expect.arrayContaining([
        ["Interest", "1625"],
        ["Escrow", "400"],
      ]),
    );
    const suggested = asOne!.suggested as Awaited<ReturnType<typeof getBudgetSuggestions>>;
    expect(
      Object.fromEntries(
        suggested.suggestions.map(({ category, highest }) => [category, highest.amount]),
      ),
    ).toEqual({ Interest: "1625", Escrow: "400" });
  });

  it("counts what is still to be paid in interest, once, however it is here", async () => {
    const loan = await borrowed();
    const { actor } = loan.books;
    const monthly = await recur(loan, "2026-06-20");
    const once = {
      categories: ["Escrow 400 (0 dated, 1 recurring)", "Interest 1625 (0 dated, 1 recurring)"],
      withoutAmount: [],
    };
    const sorted = async () => {
      const { categories, withoutAmount } = await toCome(loan);
      return { categories: categories.sort(), withoutAmount };
    };
    expect(await sorted()).toEqual(once);

    // The loan's own schedule is for money the payment already brings: neither
    // an income nor a spending, and nothing to be asked about.
    await loan.books.recur("Principal", "2026-06-20", {
      type: "deposit",
      toAccountId: loan.mortgage,
      payee: PAYEE,
      amount: "271.20",
    });
    expect(await sorted()).toEqual(once);

    // Typed ahead of its day.
    const typed = await enter(loan, payment(loan, { date: "2026-06-20" }));
    expect(await sorted()).toEqual({
      categories: ["Escrow 400 (1 dated, 0 recurring)", "Interest 1625 (1 dated, 0 recurring)"],
      withoutAmount: [],
    });
    expect(typed.legs).toHaveLength(3);

    const waiting = await borrowed();
    const due = await recur(waiting, "2026-06-20");
    vi.setSystemTime(new Date("2026-06-20T12:00:00Z"));
    await proposeDueOccurrences(waiting.books.actor, due.id, "2026-06-20", 50);
    const { categories } = await toCome(waiting);
    expect(categories.sort()).toEqual(once.categories);
    const [row] = (await listStages(waiting.books.actor, {})).items;
    await commitStages(waiting.books.actor, {
      stagedIds: [row!.id],
      expectedVersions: { [row!.id]: row!.version },
      idempotencyKey: nextKey(),
    });
    expect((await toCome(waiting)).categories).toEqual([]);
    expect(monthly.id).not.toBe(due.id);
    expect(actor.userId).not.toBe(waiting.books.actor.userId);
  });

  it("reads the lender's line typed ahead as the payment, as the duplicate check does", async () => {
    const loan = await borrowed();
    await recur(loan, "2026-06-20");
    const expected = async () => {
      const view = await getForecast(loan.books.actor, { periodUnit: "month", basis: "recurring" });
      return view.currencies[0]!.periods[0]!.expectedSpending;
    };
    expect(await expected()).toBe("2025");
    await enter(loan, {
      type: "deposit",
      toAccountId: loan.mortgage,
      payee: PAYEE,
      date: "2026-06-20",
      amount: "271.20",
    });
    await expect(
      createTransaction(
        loan.books.actor,
        payment(loan, { date: "2026-06-20" }) as Parameters<typeof createTransaction>[1],
        nextKey(),
      ),
    ).rejects.toMatchObject({ status: 409 });
    expect(await toCome(loan)).toEqual({ categories: [], withoutAmount: [] });
    expect(await expected()).toBe("0");
  });

  it("counts a payment to accounts alone as nothing to come, with or without its amounts", async () => {
    const loan = await borrowed();
    const savings = await loan.books.open("Savings");
    await recur(loan, "2026-06-20", {
      amount: "150",
      legs: [
        { accountId: loan.mortgage, amount: "100" },
        { accountId: savings.id, amount: "50" },
      ],
    });
    expect(await toCome(loan)).toEqual({ categories: [], withoutAmount: [] });
  });

  it("reads past a waiting payment whose amounts are still to be put right", async () => {
    const loan = await borrowed();
    const { actor } = loan.books;
    vi.setSystemTime(new Date("2026-06-01T12:00:00Z"));
    const monthly = await recur(loan, "2026-06-05");
    vi.setSystemTime(new Date("2026-06-05T12:00:00Z"));
    await proposeDueOccurrences(actor, monthly.id, "2026-06-05", 50);
    vi.setSystemTime(new Date("2026-06-10T12:00:00Z"));
    for (const draft of [
      { legs: [{ accountId: loan.mortgage }, { categoryId: loan.interest, amount: "1625" }] },
      { legs: [{ accountId: loan.mortgage, amount: "271.20" }, { categoryId: loan.interest }] },
      { amount: "about two thousand", legs: undefined, categoryId: loan.interest },
      { amount: "", legs: undefined, categoryId: loan.interest },
      { amount: undefined, legs: [{ amount: "lots" }, { amount: "1" }] },
    ]) {
      const [row] = (await listStages(actor, {})).items;
      await updateStage(actor, row!.id, {
        expectedVersion: row!.version,
        draft: payment(loan, { date: "2026-06-05", ...draft }),
      } as unknown as Parameters<typeof updateStage>[2]);
      expect(await toCome(loan), JSON.stringify(draft)).toEqual({
        categories: [],
        withoutAmount: [PAYEE],
      });
    }
  });

  it("counts a waiting payment nobody scheduled in no budget at all", async () => {
    const loan = await borrowed();
    await createStage(loan.books.actor, {
      idempotencyKey: nextKey(),
      draft: payment(loan, { date: "2026-06-20" }),
    });
    expect(await toCome(loan)).toEqual({ categories: [], withoutAmount: [] });
  });
});
