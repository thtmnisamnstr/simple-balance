import { sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { Actor } from "../../src/shared/domain.js";
import { getDb } from "../../src/server/db/client.js";
import { user } from "../../src/server/db/schema.js";
import {
  budgetReportResultSchema,
  forecastResultSchema,
} from "../../src/server/mcp-output-schemas.js";
import { createAccount, setAccountArchived } from "../../src/server/services/accounts.js";
import {
  createBudgetPlan,
  getBudgetReport,
  listBudgetEntries,
  listBudgetPlans,
  setBudgetEntry,
  updateBudgetPlan,
} from "../../src/server/services/budgets.js";
import { createCategory, updateCategory } from "../../src/server/services/categories.js";
import { createCategoryGroup } from "../../src/server/services/category-groups.js";
import { getForecast } from "../../src/server/services/forecast.js";
import { setPreferences } from "../../src/server/services/preferences.js";
import {
  createRecurrence,
  proposeDueOccurrences,
  updateRecurrence,
} from "../../src/server/services/recurrences.js";
import {
  commitStages,
  deleteStages,
  listStages,
  updateStage,
} from "../../src/server/services/staging.js";
import {
  createTransaction,
  setTransactionDeleted,
} from "../../src/server/services/transactions.js";
import { joinTransfer } from "../../src/server/services/transfer-matches.js";
import { scratchDatabase } from "./support/scratch-database.js";

/**
 * Figures that were wrong while the books behind them were right.
 *
 * The clock is held on a Wednesday in the middle of June 2026, because every
 * claim here is about which month a date falls in and whether it has come yet.
 * Only `Date` is replaced: the pool's own timers have to go on running.
 */
const connection = process.env.TEST_DATABASE_URL;
const integration = describe.skipIf(!connection);
const database = scratchDatabase("forecast_figures");
const TODAY = "2026-06-10";

const at = (day: string) => vi.setSystemTime(new Date(`${day}T12:00:00Z`));

let counter = 0;
const nextKey = () => `figures-${String((counter += 1)).padStart(8, "0")}`;

/** A ledger of its own for each claim, so no figure holds another test's money. */
async function ledger(opening = "1000.00") {
  const id = `figures-${(counter += 1)}`;
  const actor: Actor = { userId: id, source: "web" };
  await getDb()
    .insert(user)
    .values({ id, name: "Figures", email: `${id}@example.test`, emailVerified: true });
  await setPreferences(actor, { timezone: "UTC", defaultCurrency: "USD" });
  const open = (name: string, currency = "USD", balance = "0", openingDate = "2026-01-01") =>
    createAccount(actor, {
      name,
      type: "checking",
      currency,
      openingDate,
      openingBalance: balance,
      idempotencyKey: nextKey(),
    });
  const checking = await open("Checking", "USD", opening);
  const category = (name: string, kind: "income" | "expense" = "expense") =>
    createCategory(actor, { name, kind });
  const spend = (date: string, amount: string, payee: string, categoryId?: string) =>
    createTransaction(
      actor,
      {
        type: "withdrawal",
        fromAccountId: checking.id,
        date,
        amount,
        payee,
        categoryId,
        description: null,
      },
      nextKey(),
    );
  const earn = (date: string, amount: string, payee: string, categoryId?: string) =>
    createTransaction(
      actor,
      {
        type: "deposit",
        toAccountId: checking.id,
        date,
        amount,
        payee,
        categoryId,
        description: null,
      },
      nextKey(),
    );
  const group = async (
    name: string,
    policy: "standalone" | "sum_of_children",
    members: { id: string; version: number }[],
  ) => {
    const created = await createCategoryGroup(actor, { name, policy });
    for (const member of members) {
      await updateCategory(actor, member.id, {
        expectedVersion: member.version,
        groupId: created.id,
      });
    }
    return created;
  };
  const budget = (
    target: { categoryId: string } | { groupId: string },
    amount: string,
    rest = {},
  ) =>
    createBudgetPlan(actor, {
      ...target,
      currency: "USD",
      periodUnit: "month",
      amount,
      activeFrom: "2026-01-01",
      ...rest,
    });
  /** One recurring withdrawal from Checking. */
  const recur = (
    payee: string,
    amount: string,
    anchorDate: string,
    rest: { name?: string; categoryId?: string; weekendPolicy?: string } = {},
  ) =>
    createRecurrence(actor, {
      name: rest.name ?? payee,
      schedule: {
        frequency: "monthly",
        interval: 1,
        anchorDate,
        ...(rest.weekendPolicy ? { weekendPolicy: rest.weekendPolicy } : {}),
      },
      shape: {
        type: "withdrawal",
        fromAccountId: checking.id,
        payee,
        amount,
        categoryId: rest.categoryId,
      },
    });
  const forecast = async (query: Record<string, unknown> = {}) => {
    const view = await getForecast(actor, { periodUnit: "month", periods: 3, ...query });
    // Whatever a figure is called, the tool has to declare it, or an agent reads
    // a reply with the field missing while the page shows it.
    expect(forecastResultSchema.parse(view)).toEqual(view);
    return view;
  };
  const dollars = async (query: Record<string, unknown> = {}) =>
    (await forecast(query)).currencies.find((entry) => entry.currency === "USD")!.periods;
  return {
    actor,
    checking,
    open,
    category,
    spend,
    earn,
    group,
    budget,
    recur,
    forecast,
    dollars,
  };
}

integration("the figures a forecast and a budget report give", () => {
  beforeAll(async () => {
    await database.create();
  });
  afterAll(async () => {
    await database.drop();
  });
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    at(TODAY);
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  describe("entries already dated ahead", () => {
    it("counts them in the period they fall in, and closes on what the accounts will hold", async () => {
      const books = await ledger();
      const euros = await books.open("Euros", "EUR");
      const other = await books.open("Savings");
      await books.spend("2026-06-20", "200.00", "Landlord");
      await books.earn("2026-07-05", "500.00", "Employer");
      const convert = (to: string, sourceAmount: string, destinationAmount?: string) =>
        createTransaction(
          books.actor,
          {
            type: "transfer",
            fromAccountId: books.checking.id,
            toAccountId: to,
            date: "2026-07-10",
            sourceAmount,
            destinationAmount,
            payee: "Own transfer",
            description: null,
          },
          nextKey(),
        );
      await convert(euros.id, "100.00", "90.00");
      // Neither of these changes what dollars there are: one moves them between
      // two accounts, and the other was taken back.
      await convert(other.id, "40.00");
      const mistake = await books.spend("2026-07-12", "77.00", "A mistake");
      await setTransactionDeleted(books.actor, mistake.id, mistake.version, true);
      await books.open("Opened later", "USD", "300.00", "2026-08-01");

      const view = await books.forecast();
      const [june, july, august] = view.currencies.find((one) => one.currency === "USD")!.periods;
      // Today's balance is a fact and stays one: none of this has moved.
      expect(view.currencies.find((one) => one.currency === "USD")!.openingBalance).toBe("1000");
      expect(june).toMatchObject({ expectedSpending: "200", expectedIncome: "0", datedEntries: 1 });
      expect(july).toMatchObject({
        expectedSpending: "100",
        expectedIncome: "500",
        datedEntries: 2,
        occurrences: 0,
      });
      expect(august).toMatchObject({ expectedIncome: "300", datedEntries: 1 });
      expect(view.currencies.find((one) => one.currency === "EUR")!.periods[1]).toMatchObject({
        expectedIncome: "90",
        datedEntries: 1,
        projectedBalance: "90",
      });

      // With nothing scheduled, the projection has no opinion of its own: every
      // period closes on exactly what the postings say that day will hold.
      const held = await getDb().execute(sql`
        select coalesce(sum(p.amount), 0)::float8 as held
        from posting p
        join ledger_account a on a.user_id = p.user_id and a.id = p.account_id
        where p.user_id = ${books.actor.userId} and a.system_kind is null
          and p.currency = 'USD' and p.date <= '2026-08-31'
      `);
      expect(Number(august!.projectedBalance)).toBe(Number(held.rows[0]!.held));
      expect(august!.projectedBalance).toBe("1500");
    });

    it("lets one cover a budget and an average, as a recurrence does", async () => {
      const books = await ledger();
      const rent = await books.category("Rent");
      await books.budget({ categoryId: rent.id }, "250.00");
      await books.spend("2026-05-20", "240.00", "Landlord", rent.id);
      await books.spend("2026-06-20", "200.00", "Landlord", rent.id);

      const [june] = await books.dollars({ basis: "recurring_and_budgets" });
      expect(june).toMatchObject({ uncoveredBudget: "50", expectedSpending: "250" });
      const [typical] = await books.dollars({ basis: "recurring_and_history" });
      expect(typical).toMatchObject({ typicalSpending: "40", expectedSpending: "240" });
    });

    it("counts a proposed occurrence once while it waits, once committed, and not at all dismissed", async () => {
      const books = await ledger();
      // Due on Saturday the 13th and paid on the Monday after, so on the Sunday
      // between them its row is in the queue and its money has not moved.
      const recurrence = await books.recur("Landlord", "100.00", "2026-06-13", {
        weekendPolicy: "next_business_day",
      });
      at("2026-06-14");
      const [before] = await books.dollars();
      expect(before).toMatchObject({ expectedSpending: "100", occurrences: 1, datedEntries: 0 });

      await proposeDueOccurrences(books.actor, recurrence.id, "2026-06-14", 50);
      const [row] = (await listStages(books.actor, {})).items;
      expect(row!.draft.date).toBe("2026-06-15");
      const [waiting] = await books.dollars();
      expect(waiting).toMatchObject({ expectedSpending: "100", occurrences: 1, datedEntries: 0 });

      // Corrected on the way in, so only the row's own link says which
      // occurrence it was: nothing about the entry looks like the schedule.
      const corrected = await updateStage(books.actor, row!.id, {
        expectedVersion: row!.version,
        draft: { ...row!.draft, amount: "110.00" },
      });
      await commitStages(books.actor, {
        stagedIds: [corrected.id],
        expectedVersions: { [corrected.id]: corrected.version },
        idempotencyKey: nextKey(),
      });
      const [committed, july] = await books.dollars();
      expect(committed).toMatchObject({ expectedSpending: "110", occurrences: 0, datedEntries: 1 });
      expect(july).toMatchObject({ expectedSpending: "100", occurrences: 1, datedEntries: 0 });
    });

    it("does not project an occurrence somebody dismissed", async () => {
      const books = await ledger();
      const recurrence = await books.recur("Landlord", "100.00", "2026-06-13", {
        weekendPolicy: "next_business_day",
      });
      at("2026-06-14");
      await proposeDueOccurrences(books.actor, recurrence.id, "2026-06-14", 50);
      const [row] = (await listStages(books.actor, {})).items;
      await deleteStages(books.actor, {
        stagedIds: [row!.id],
        expectedVersions: { [row!.id]: row!.version },
      });
      const [june] = await books.dollars();
      expect(june).toMatchObject({ expectedSpending: "0", occurrences: 0, datedEntries: 0 });
    });

    it("takes an entry typed in ahead for the occurrence it would repeat, once", async () => {
      const books = await ledger();
      await books.recur("Landlord", "100.00", "2026-07-13");
      await books.recur("Phone", "30.00", "2026-07-13");
      // The payee's case and spacing are what the duplicate check sets aside.
      await books.spend("2026-07-13", "100.00", "landlord ");
      // Another amount is another payment, which is what the queue would say.
      await books.spend("2026-07-13", "31.00", "Phone");

      const [, july, august] = await books.dollars();
      expect(july).toMatchObject({ expectedSpending: "161", occurrences: 1, datedEntries: 2 });
      expect(august).toMatchObject({ expectedSpending: "130", occurrences: 2, datedEntries: 0 });
    });

    it("lets one entry stand for one occurrence, not for every schedule like it", async () => {
      const books = await ledger();
      const shape = {
        type: "withdrawal" as const,
        fromAccountId: books.checking.id,
        payee: "Transit",
        amount: "20.00",
      };
      const schedule = { frequency: "monthly" as const, interval: 1, anchorDate: "2026-07-13" };
      await createRecurrence(books.actor, { name: "My pass", shape, schedule });
      await createRecurrence(books.actor, { name: "Their pass", shape, schedule });
      await books.spend("2026-07-13", "20.00", "Transit");
      const [, july] = await books.dollars();
      expect(july).toMatchObject({ expectedSpending: "40", occurrences: 1, datedEntries: 1 });
    });

    it("takes a transfer for the payment that is half of it, once", async () => {
      const books = await ledger();
      const card = await books.open("Card");
      await books.recur("Card payment", "500.00", "2026-07-13");
      await books.recur("Card payment", "500.00", "2026-07-13", { name: "Another card" });
      await createTransaction(
        books.actor,
        {
          type: "transfer",
          fromAccountId: books.checking.id,
          toAccountId: card.id,
          date: "2026-07-13",
          sourceAmount: "500.00",
          payee: "Card payment",
          description: null,
        },
        nextKey(),
      );
      const [, july] = await books.dollars();
      expect(july).toMatchObject({ expectedSpending: "500", occurrences: 1 });
    });

    it("takes a joined transfer for both of the payments it was made of", async () => {
      at("2026-07-15");
      const books = await ledger();
      const card = await books.open("Card");
      const paying = await books.recur("Card autopay", "700.00", "2026-07-16");
      await createRecurrence(books.actor, {
        name: "Card receives",
        schedule: { frequency: "monthly", interval: 1, anchorDate: "2026-07-20" },
        shape: {
          type: "deposit",
          toAccountId: card.id,
          payee: "Payment received",
          amount: "700.00",
        },
      });
      const [unentered] = await books.dollars();
      expect(unentered).toMatchObject({ expectedIncome: "700", expectedSpending: "700" });

      // The arrival is typed in ahead, and the payment comes from its schedule.
      // Each half is on the day and in the words its own account has for it, and
      // the transfer keeps one of the two.
      const arrival = await createTransaction(
        books.actor,
        {
          type: "deposit",
          toAccountId: card.id,
          date: "2026-07-20",
          amount: "700.00",
          payee: "Payment received",
          description: null,
        },
        nextKey(),
      );
      await proposeDueOccurrences(books.actor, paying.id, "2026-07-16", 50);
      const [payment] = (await listStages(books.actor, {})).items;
      await joinTransfer(books.actor, {
        idempotencyKey: nextKey(),
        stagedId: payment!.id,
        expectedVersion: payment!.version,
        other: { kind: "committed", id: arrival.id, expectedVersion: arrival.version },
      });
      const [july, august] = await books.dollars();
      expect(july).toMatchObject({ expectedIncome: "0", expectedSpending: "0", occurrences: 0 });
      expect(august).toMatchObject({ expectedIncome: "700", expectedSpending: "700" });
    });

    it("does not spend a committed occurrence on another schedule like it", async () => {
      at("2026-06-13");
      const books = await ledger();
      const mine = await books.recur("Allowance", "20.00", "2026-06-13", {
        weekendPolicy: "next_business_day",
      });
      await books.recur("Allowance", "20.00", "2026-06-13", {
        name: "Another allowance",
        weekendPolicy: "next_business_day",
      });
      expect((await books.dollars())[0]).toMatchObject({ expectedSpending: "40" });
      await proposeDueOccurrences(books.actor, mine.id, "2026-06-13", 50);
      const [row] = (await listStages(books.actor, {})).items;
      await commitStages(books.actor, {
        stagedIds: [row!.id],
        expectedVersions: { [row!.id]: row!.version },
        idempotencyKey: nextKey(),
      });
      expect((await books.dollars())[0]).toMatchObject({
        expectedSpending: "40",
        occurrences: 1,
        datedEntries: 1,
      });
    });

    it("counts an occurrence still to come whose date is in a month already over", async () => {
      const books = await ledger();
      await books.recur("Rent", "900.00", "2026-08-02", { weekendPolicy: "previous_business_day" });
      // The first of August is a Saturday. Sunday's rent is dated the Friday.
      at("2026-08-01");
      const [august] = await books.dollars();
      expect(august).toMatchObject({ expectedSpending: "900", occurrences: 1 });
    });

    it("counts nothing twice on an account that has been archived", async () => {
      const books = await ledger();
      const old = await books.open("Old");
      await createTransaction(
        books.actor,
        {
          type: "deposit",
          toAccountId: old.id,
          date: "2026-07-13",
          amount: "50.00",
          payee: "Interest",
          description: null,
        },
        nextKey(),
      );
      await createTransaction(
        books.actor,
        {
          type: "transfer",
          fromAccountId: books.checking.id,
          toAccountId: old.id,
          date: "2026-07-14",
          sourceAmount: "30.00",
          payee: "Sweep",
          description: null,
        },
        nextKey(),
      );
      await setAccountArchived(books.actor, old.id, old.version, true);
      // The interest never reaches a live account. The sweep leaves one.
      const [, july] = await books.dollars();
      expect(july).toMatchObject({
        expectedIncome: "0",
        expectedSpending: "30",
        projectedBalance: "970",
        datedEntries: 1,
      });
    });

    it("projects the occurrences the scheduler will propose, and no others", async () => {
      const books = await ledger();
      // Settled through July where it came from, as a moved ledger's are.
      await createRecurrence(
        books.actor,
        {
          name: "Moved",
          schedule: { frequency: "monthly", interval: 1, anchorDate: "2026-06-20" },
          shape: {
            type: "withdrawal",
            fromAccountId: books.checking.id,
            payee: "Moved",
            amount: "10.00",
          },
        },
        { lastOccurrenceDate: "2026-07-20" },
      );
      expect((await books.dollars()).map((period) => period.occurrences)).toEqual([0, 0, 1]);

      // The first of August is a Saturday paid on the Friday before it, which
      // is July's money though August is outside the window.
      const early = await ledger();
      await early.recur("Landlord", "100.00", "2026-07-01", {
        weekendPolicy: "previous_business_day",
      });
      expect((await early.dollars({ periods: 2 })).map((period) => period.occurrences)).toEqual([
        0, 2,
      ]);

      // Made on a Saturday for the Sunday after it, whose Friday had gone.
      at("2026-06-13");
      const late = await ledger();
      await late.recur("Landlord", "100.00", "2026-06-14", {
        weekendPolicy: "previous_business_day",
      });
      expect((await late.dollars({ periods: 2 })).map((period) => period.occurrences)).toEqual([
        0, 1,
      ]);

      // Moved a day back after its last row was written, so June's is behind
      // what the scheduler has settled, and it never looks back.
      const moved = await ledger();
      const recurrence = await moved.recur("Landlord", "100.00", "2026-06-14", {
        weekendPolicy: "next_business_day",
      });
      at("2026-06-14");
      await proposeDueOccurrences(moved.actor, recurrence.id, "2026-06-14", 50);
      await updateRecurrence(moved.actor, recurrence.id, {
        expectedVersion: recurrence.version,
        schedule: { anchorDate: "2026-06-13" },
      });
      expect((await moved.dollars({ periods: 2 })).map((period) => period.occurrences)).toEqual([
        0, 1,
      ]);
    });
  });

  describe("what a ledger typically does", () => {
    /** Three finished months of a ledger that began in March, and one trip. */
    async function household() {
      const books = await ledger();
      const pay = await books.category("Salary", "income");
      const rent = await books.category("Rent");
      const food = await books.category("Groceries");
      const travel = await books.category("Travel");
      for (const month of ["03", "04", "05"]) {
        await books.earn(`2026-${month}-05`, "2000.00", "Employer", pay.id);
        await books.spend(`2026-${month}-06`, "600.00", "Landlord", rent.id);
        await books.spend(`2026-${month}-07`, "300.00", "Market", food.id);
      }
      await books.spend("2026-04-18", "1200.00", "Airline", travel.id);
      return { ...books, pay, rent, food, travel };
    }

    it("averages over the periods the ledger existed for, a quiet one included", async () => {
      const books = await household();
      const [, july] = await books.dollars({ basis: "recurring_and_history", lookback: 3 });
      // 600 and 300 a month, and one 1,200 trip in three months is 400.
      expect(july).toMatchObject({ expectedSpending: "1300", typicalSpending: "1300" });
      // Asked for a year of a ledger three months old, it is still thirds.
      const [, longer] = await books.dollars({ basis: "recurring_and_history", lookback: 12 });
      expect(longer).toMatchObject({ expectedSpending: "1300", expectedIncome: "2000" });
    });

    it("reports only the part history added, never more than the total", async () => {
      const books = await household();
      await books.recur("Landlord", "600.00", "2026-07-06", { categoryId: books.rent.id });
      await books.spend("2026-06-06", "600.00", "Landlord", books.rent.id);
      await books.spend("2026-06-08", "250.00", "Market", books.food.id);
      await books.earn("2026-06-05", "2000.00", "Employer", books.pay.id);

      const periods = await books.dollars({ basis: "recurring_and_history", lookback: 3 });
      // June's rent and most of its groceries are spent, and its pay is in the
      // balance it opens on; what is left is 50 of groceries and a trip's 400.
      expect(periods[0]).toMatchObject({
        expectedSpending: "450",
        typicalSpending: "450",
        expectedIncome: "0",
        typicalIncome: "0",
      });
      // July's rent is scheduled, so it is in the total and not in the part.
      expect(periods[1]).toMatchObject({ expectedSpending: "1300", typicalSpending: "700" });
      for (const period of periods) {
        expect(Number(period.typicalSpending)).toBeLessThanOrEqual(Number(period.expectedSpending));
        expect(Number(period.typicalIncome)).toBeLessThanOrEqual(Number(period.expectedIncome));
      }
    });

    it("stays within a total a refund has lowered", async () => {
      const books = await ledger();
      const food = await books.category("Groceries");
      const returns = await books.category("Returns");
      await books.spend("2026-05-06", "100.00", "Market", food.id);
      // Money back into a spending category, dated ahead: July's spending is a
      // hundred of groceries less this.
      await books.earn("2026-07-06", "60.00", "Shop", returns.id);
      const [, july] = await books.dollars({ basis: "recurring_and_history", lookback: 1 });
      expect(july).toMatchObject({ expectedSpending: "40", typicalSpending: "40" });
    });

    it("expects no pay in a ledger that has none, whatever income goes back out of it", async () => {
      const books = await ledger();
      const pay = await books.category("Salary", "income");
      // An overpayment sent back: some this month already, the rest in July.
      await books.spend("2026-06-05", "200.00", "Employer", pay.id);
      await books.spend("2026-07-06", "500.00", "Employer", pay.id);
      const [june, july, august] = await books.dollars({
        basis: "recurring_and_history",
        lookback: 3,
      });
      expect(june).toMatchObject({
        openingBalance: "800",
        expectedIncome: "0",
        typicalIncome: "0",
        projectedBalance: "800",
      });
      expect(july).toMatchObject({
        expectedIncome: "-500",
        typicalIncome: "0",
        projectedBalance: "300",
      });
      expect(august).toMatchObject({ expectedIncome: "0", projectedBalance: "300" });
    });

    it("does not take money arriving from another currency for a month's pay", async () => {
      const books = await household();
      const euros = await books.open("Euros", "EUR", "900.00");
      await createTransaction(
        books.actor,
        {
          type: "transfer",
          fromAccountId: euros.id,
          toAccountId: books.checking.id,
          date: "2026-07-20",
          sourceAmount: "450.00",
          destinationAmount: "500.00",
          payee: "Own transfer",
          description: null,
        },
        nextKey(),
      );
      const [, july] = await books.dollars({ basis: "recurring_and_history", lookback: 3 });
      expect(july).toMatchObject({ expectedIncome: "2500", typicalIncome: "2000" });
    });
  });

  describe("a budget set on a group", () => {
    it("counts in the projection for what its own categories have not said", async () => {
      const books = await ledger();
      const rent = await books.category("Rent");
      const power = await books.category("Power");
      const cinema = await books.category("Cinema");
      const home = await books.group("Home", "standalone", [rent, power]);
      const fun = await books.group("Fun", "sum_of_children", [cinema]);
      expect(fun.policy).toBe("sum_of_children");
      await books.budget({ groupId: home.id }, "1000.00");
      await books.budget({ categoryId: rent.id }, "600.00");
      await books.budget({ categoryId: cinema.id }, "100.00");
      await books.recur("Landlord", "600.00", "2026-07-06", { categoryId: rent.id });
      // A category in the group that has no budget of its own still spends out
      // of the group's.
      await books.spend("2026-07-09", "150.00", "Power company", power.id);

      const [june, july] = await books.dollars({ basis: "recurring_and_budgets" });
      // Home's thousand holds the rent's six hundred rather than adding to it,
      // and Fun is its categories, so it adds nothing they have not.
      expect(june).toMatchObject({ budgetedSpending: "1100", uncoveredBudget: "1100" });
      expect(july).toMatchObject({
        budgetedSpending: "1100",
        uncoveredBudget: "350",
        expectedSpending: "1100",
      });
    });

    it("intends what its categories do when they add up to more than it", async () => {
      const books = await ledger();
      const rent = await books.category("Rent");
      const home = await books.group("Home", "standalone", [rent]);
      await books.budget({ groupId: home.id }, "500.00");
      await books.budget({ categoryId: rent.id }, "600.00");
      const [, july] = await books.dollars({ basis: "recurring_and_budgets" });
      expect(july).toMatchObject({ budgetedSpending: "600", uncoveredBudget: "600" });
    });
  });

  describe("an amount set for one period alone", () => {
    it("is what that period intends, and the period after goes back to the budget", async () => {
      const books = await ledger();
      const food = await books.category("Food");
      const gifts = await books.category("Gifts");
      await books.budget({ categoryId: food.id }, "300.00");
      const only = (categoryId: string, periodStart: string, amount: string) =>
        setBudgetEntry(books.actor, {
          categoryId,
          currency: "USD",
          periodUnit: "month",
          periodStart,
          amount,
        });
      await only(food.id, "2026-07-01", "450.00");
      // With no standing budget under it at all.
      await only(gifts.id, "2026-08-01", "80.00");
      const [june, july, august] = await books.dollars({ basis: "recurring_and_budgets" });
      expect([june, july, august].map((period) => period!.budgetedSpending)).toEqual([
        "300",
        "450",
        "380",
      ]);
      // And what the budget page says of July, once it is here, is the same.
      at("2026-07-02");
      const report = await getBudgetReport(books.actor, { start: "2026-07-01", end: "2026-07-31" });
      expect(report.periods[0]!.budgeted).toBe(july!.budgetedSpending);
    });

    it("is what a budget that steps goes on from", async () => {
      const books = await ledger();
      const rent = await books.category("Rent");
      await books.budget({ categoryId: rent.id }, "100.00", {
        activeFrom: "2026-06-01",
        percentOfPrevious: "10",
      });
      await setBudgetEntry(books.actor, {
        categoryId: rent.id,
        currency: "USD",
        periodUnit: "month",
        periodStart: "2026-07-01",
        amount: "200.00",
      });
      const periods = await books.dollars({ basis: "recurring_and_budgets" });
      at("2026-08-02");
      const report = await getBudgetReport(books.actor, { start: "2026-06-01", end: "2026-08-31" });
      expect(periods.map((period) => period.budgetedSpending)).toEqual(["100", "200", "220"]);
      expect(
        report.periods.map((period) => period.budgeted).sort((a, b) => Number(a) - Number(b)),
      ).toEqual(["100", "200", "220"]);
    });
  });

  // A date field makes 0026 of two digits typed for the year, and folding every
  // month since then holds up everybody the server answers.
  it("answers for the first periods a date can be in, which have none before them", async () => {
    const books = await ledger();
    await books.budget({ categoryId: (await books.category("Food")).id }, "50.00");
    for (const periodUnit of ["week", "month", "quarter", "year"]) {
      expect(
        await getBudgetReport(books.actor, { periodUnit, start: "0001-01-01", end: "0001-01-31" }),
      ).toMatchObject({ start: "0001-01-01", periods: [] });
    }
  });

  it("projects a fund that began long ago without going back to where it began", async () => {
    const books = await ledger();
    const [tax, rent] = [await books.category("Tax"), await books.category("Rent")];
    await books.budget({ categoryId: tax.id }, "0", {
      activeFrom: "0026-01-01",
      rollover: true,
      targetAmount: "600.00",
      targetDate: "0026-06-15",
      targetRepeatMonths: 12,
    });
    await books.budget({ categoryId: rent.id }, "100.00", { activeFrom: "0026-01-01" });
    const began = performance.now();
    const periods = await books.dollars();
    expect(performance.now() - began).toBeLessThan(5000);
    expect(periods.map((period) => period.budgetedSpending)).toEqual(["100", "100", "100"]);
  });

  describe("a whole period against its budgets", () => {
    async function budgeted() {
      const books = await ledger();
      const rent = await books.category("Rent");
      const power = await books.category("Power");
      const food = await books.category("Groceries");
      const cinema = await books.category("Cinema");
      const misc = await books.category("Miscellaneous");
      const home = await books.group("Home", "standalone", [rent, power]);
      await books.group("Fun", "sum_of_children", [cinema]);
      await books.budget({ groupId: home.id }, "1000.00");
      await books.budget({ categoryId: rent.id }, "600.00");
      await books.budget({ categoryId: food.id }, "300.00", {
        activeFrom: "2026-04-01",
        rollover: true,
      });
      await books.budget({ categoryId: cinema.id }, "50.00");
      await books.spend("2026-04-07", "200.00", "Market", food.id);
      await books.spend("2026-05-06", "600.00", "Landlord", rent.id);
      await books.spend("2026-05-09", "150.00", "Power company", power.id);
      await books.spend("2026-05-10", "320.00", "Market", food.id);
      await books.spend("2026-05-11", "20.00", "Cinema", cinema.id);
      await books.spend("2026-05-12", "500.00", "Somewhere", misc.id);
      await books.spend("2026-05-13", "40.00", "Nobody filed this");
      const may = async (query: Record<string, unknown> = {}) => {
        const report = await getBudgetReport(books.actor, {
          start: "2026-05-01",
          end: "2026-05-31",
          periodUnit: "month",
          ...query,
        });
        expect(budgetReportResultSchema.parse(report)).toEqual(report);
        return report.periods.find((period) => period.currency === "USD")!;
      };
      return { ...books, may };
    }

    it("weighs what the budgets allow against what they cover, each once", async () => {
      const { may } = await budgeted();
      const period = await may();
      expect(period.againstBudget).toEqual({
        // Home at a thousand with the rent inside it, groceries, and the cinema
        // under a group that is only its categories.
        budgeted: "1350",
        // And the hundred April left in groceries.
        available: "1450",
        // The power bill nobody budgeted counts, because Home covers it. The
        // 540 that no budget is about does not.
        spent: "1090",
      });
      // The row totals keep the meaning they had for whoever reads them.
      expect(period).toMatchObject({ budgeted: "950", spent: "1630" });
    });

    it("allows a group what its categories were given when that is more", async () => {
      const books = await ledger();
      const rent = await books.category("Rent");
      const home = await books.group("Home", "standalone", [rent]);
      await books.budget({ groupId: home.id }, "500.00");
      await books.budget({ categoryId: rent.id }, "600.00");
      const report = await getBudgetReport(books.actor, { periodUnit: "month" });
      expect(report.periods[0]!.againstBudget).toEqual({
        budgeted: "600",
        available: "600",
        spent: "0",
      });
    });

    it("says the same whether or not the unbudgeted rows were asked for", async () => {
      const { may } = await budgeted();
      const all = await may();
      const only = await may({ includeUnbudgeted: false });
      expect(only.rows.length).toBeLessThan(all.rows.length);
      expect(only.againstBudget).toEqual(all.againstBudget);
    });

    it("is null where nothing is budgeted, which is not a budget of zero", async () => {
      const books = await ledger();
      const food = await books.category("Groceries");
      await books.spend("2026-06-02", "10.00", "Market", food.id);
      const month = async () =>
        (await getBudgetReport(books.actor, { periodUnit: "month" })).periods[0]!.againstBudget;
      expect(await month()).toBeNull();
      await books.budget({ categoryId: food.id }, "0");
      expect(await month()).toEqual({ budgeted: "0", available: "0", spent: "10" });
    });
  });

  /**
   * A group that adds up its categories said $150 budgeted, $20 spent and $230
   * left, and the hundred that makes it add up was on no row of the group.
   */
  it("says what the categories of a group carried, and holds it back once", async () => {
    const books = await ledger();
    const cinema = await books.category("Cinema");
    const music = await books.category("Music");
    await books.group("Fun", "sum_of_children", [cinema, music]);
    await books.budget({ categoryId: cinema.id }, "100.00", {
      activeFrom: "2026-05-01",
      rollover: true,
    });
    // One that carries nothing, so the group's figure is a sum over part of it.
    await books.budget({ categoryId: music.id }, "50.00");
    await books.spend("2026-06-02", "20.00", "Cinema", cinema.id);
    const report = await getBudgetReport(books.actor, { periodUnit: "month" });
    expect(budgetReportResultSchema.parse(report)).toEqual(report);
    const june = report.periods.find((period) => period.currency === "USD")!;
    expect(june.groups[0]).toMatchObject({
      source: "sum",
      limit: "150",
      carriedIn: "100",
      available: "250",
      actual: "20",
      remaining: "230",
      carriedOut: "180",
    });
    // 980 in the account, and the 180 the cinema still holds taken from it
    // once: the group's figure is the same money.
    expect(june).toMatchObject({ perimeter: "980", toAssign: "800" });
  });

  it("says a group carried nothing where none of its categories does", async () => {
    const books = await ledger();
    const cinema = await books.category("Cinema");
    await books.group("Fun", "sum_of_children", [cinema]);
    await books.budget({ categoryId: cinema.id }, "100.00");
    const report = await getBudgetReport(books.actor, { periodUnit: "month" });
    expect(report.periods[0]!.groups[0]).toMatchObject({ carriedIn: null, carriedOut: null });
  });

  it("projects the person's own currency first, as every other page lists it", async () => {
    const books = await ledger();
    await setPreferences(books.actor, { timezone: "UTC", defaultCurrency: "USD" });
    await books.open("Paris", "EUR", "10.00");
    await books.open("Toronto", "CAD", "10.00");
    const view = await books.forecast();
    expect(view.currencies.map((one) => one.currency)).toEqual(["USD", "CAD", "EUR"]);
  });

  /** Rows that agree on everything the lists are ordered by, in one order. */
  it("lists budgets that tie in the same order after one is changed", async () => {
    const books = await ledger();
    const food = await books.category("Groceries");
    const periods = ["month", "year", "quarter", "week"] as const;
    const made = [];
    for (const periodUnit of periods) {
      made.push(
        await books.budget({ categoryId: food.id }, "100.00", {
          periodUnit,
          activeFrom: periodUnit === "week" ? "2026-01-05" : "2026-01-01",
        }),
      );
    }
    for (const currency of ["USD", "EUR", "CAD"]) {
      await setBudgetEntry(books.actor, {
        categoryId: food.id,
        currency,
        periodUnit: "month",
        periodStart: "2026-06-01",
        amount: "20.00",
      });
    }
    const first = made[0]!;
    await updateBudgetPlan(books.actor, first.id, {
      amount: "120.00",
      expectedVersion: first.version,
    });
    const tied = (await listBudgetPlans(books.actor)).filter(
      (plan) => plan.activeFrom === "2026-01-01",
    );
    expect(tied).toHaveLength(3);
    expect(tied.map(({ id }) => id)).toEqual(tied.map(({ id }) => id).sort());
    const entries = (await listBudgetEntries(books.actor)).map(({ id }) => id);
    expect(entries).toHaveLength(3);
    expect(entries).toEqual([...entries].sort());
  });

  /** "2016-01-01 would be earlier than 2026-06-01", for a budget by the month. */
  it("names periods the way the page does when it refuses one", async () => {
    const books = await ledger();
    const food = await books.category("Groceries");
    const plan = await books.budget({ categoryId: food.id }, "100.00", {
      activeFrom: "2026-06-01",
      activeTo: "2026-08-31",
    });
    await expect(
      updateBudgetPlan(books.actor, plan.id, {
        activeTo: "2026-05-20",
        expectedVersion: plan.version,
      }),
    ).rejects.toMatchObject({
      message:
        "A budget cannot end before it starts. This one runs from June 2026, and ending it in May 2026 would be earlier than that. Choose a later end, or delete the budget.",
      details: { activeFrom: "2026-06-01", activeTo: "2026-05-01" },
    });
    await expect(
      books.budget({ categoryId: food.id }, "50.00", { activeFrom: "2026-07-04" }),
    ).rejects.toThrow("already covers June 2026 through August 2026. Windows are whole periods");
    await expect(
      books.budget({ categoryId: food.id }, "50.00", { activeFrom: "2026-05-04" }),
    ).rejects.toThrow("budget already starts in June 2026, which is this period or later");
    await expect(
      books.budget({ categoryId: food.id }, "0", {
        activeFrom: "2026-09-01",
        rollover: true,
        targetAmount: "100.00",
        targetDate: "2026-07-01",
      }),
    ).rejects.toMatchObject({
      message:
        "A sinking fund cannot be needed before it starts saving. This one starts in September 2026 and is needed by July 2026.",
      details: { activeFrom: "2026-09-01", targetDate: "2026-07-01" },
    });
    const weekly = { periodUnit: "week", activeFrom: "2026-06-03" };
    await books.budget({ categoryId: food.id }, "50.00", weekly);
    await expect(
      books.budget({ categoryId: food.id }, "50.00", { ...weekly, activeFrom: "2026-06-17" }),
    ).rejects.toThrow("already covers the week of Jun 1, 2026 and every period after it");
  });
});
