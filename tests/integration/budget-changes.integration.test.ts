import { and, eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { getDb } from "../../src/server/db/client.js";
import { auditEvents, postings } from "../../src/server/db/schema.js";
import {
  budgetMoveResultSchema,
  budgetPlansCreatedResultSchema,
  cursorPageResultSchema,
} from "../../src/server/mcp-output-schemas.js";
import {
  listBudgetMoves,
  moveBudgetAmount,
  undoBudgetMove,
} from "../../src/server/services/budget-moves.js";
import {
  createBudgetPlans,
  deleteBudgetPlan,
  getBudgetPlan,
  getBudgetReport,
  listBudgetEntries,
  listBudgetPlans,
  updateBudgetPlan,
} from "../../src/server/services/budgets.js";
import { mergeCategories } from "../../src/server/services/categories.js";
import { getForecast } from "../../src/server/services/forecast.js";
import { canonicalDecimal, decimal } from "../../src/server/services/helpers.js";
import { type Books, expectDeclared, nextKey, openBooks } from "./support/budget-books.js";
import { scratchDatabase } from "./support/scratch-database.js";

/**
 * Changing a budget part-way, and moving an amount from one to another.
 *
 * The clock is held in the middle of June 2026, because what may be changed
 * and what is already over is the whole of what these say.
 */
const connection = process.env.TEST_DATABASE_URL;
const integration = describe.skipIf(!connection);
const database = scratchDatabase("budget_changes");

const postingsOf = ({ actor }: Books) =>
  getDb().select().from(postings).where(eq(postings.userId, actor.userId));
const operationsOf = async ({ actor }: Books, entityId: string) =>
  (
    await getDb()
      .select({ operation: auditEvents.operation })
      .from(auditEvents)
      .where(and(eq(auditEvents.userId, actor.userId), eq(auditEvents.entityId, entityId)))
  ).map(({ operation }) => operation);

integration("changing budgets part-way", () => {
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

  describe("an amount changed from one period on", () => {
    it("asks for a later date where what it saved up for has been", async () => {
      const books = await openBooks();
      const trip = await books.category("Trip");
      const plan = await books.budget({ categoryId: trip.id }, "0", {
        rollover: true,
        targetAmount: "400.00",
        targetDate: "2026-04-01",
      });
      const change = { priority: 2, expectedVersion: plan.version };
      const onward = { ...change, appliesFrom: "2026-06-01" };
      await expect(updateBudgetPlan(books.actor, plan.id, onward)).rejects.toMatchObject({
        message:
          "This budget saved up for something needed by April 2026, and the change starts in June 2026. Give it a later date to go on saving, or, to change every period this budget covers, finished ones too, leave out when the change starts.",
        details: { fields: ["targetDate"] },
      });
      expect(
        await updateBudgetPlan(books.actor, plan.id, {
          ...onward,
          targetAmount: "400.00",
          targetDate: "2026-12-01",
        }),
      ).toMatchObject({ activeFrom: "2026-06-01", targetDate: "2026-12-01", priority: 2 });
      const before = await getBudgetPlan(books.actor, plan.id);
      expect(
        await updateBudgetPlan(books.actor, plan.id, {
          ...change,
          expectedVersion: before.version,
        }),
      ).toMatchObject({ id: plan.id, targetDate: "2026-04-01", priority: 2 });
    });

    it("leaves every earlier period as it was", async () => {
      const books = await openBooks();
      const groceries = await books.category("Groceries");
      const plan = await books.budget({ categoryId: groceries.id }, "400.00");
      const changed = await updateBudgetPlan(books.actor, plan.id, {
        amount: "450.00",
        appliesFrom: "2026-07-20",
        expectedVersion: plan.version,
      });
      expect(await books.limits("Groceries", "2026-05-01", "2026-06-30")).toEqual([
        "2026-05 400",
        "2026-06 400",
      ]);
      // A new record, so what an answer names is the one that has the amount.
      expect(changed.id).not.toBe(plan.id);
      expect(changed).toMatchObject({ amount: "450", activeFrom: "2026-07-01", activeTo: null });
      expect(await getBudgetPlan(books.actor, plan.id)).toMatchObject({
        amount: "400",
        activeFrom: "2026-01-01",
        activeTo: "2026-06-01",
        version: plan.version + 1,
      });
      expect(await operationsOf(books, plan.id)).toContain("budgetPlan.endForChange");
      expect(await operationsOf(books, changed.id)).toEqual(["budgetPlan.changeFrom"]);
    });

    it("carries what was left across the change", async () => {
      const books = await openBooks();
      const dining = await books.category("Dining");
      await books.spend("2026-04-10", "60.00", dining.id);
      await books.spend("2026-05-10", "130.00", dining.id);
      const plan = await books.budget({ categoryId: dining.id }, "100.00", {
        activeFrom: "2026-04-01",
        rollover: true,
      });
      const row = async () =>
        (
          await getBudgetReport(books.actor, { start: "2026-06-01", end: "2026-06-30" })
        ).periods[0]!.rows.find(({ category }) => category === "Dining");
      expect(await row()).toMatchObject({ limit: "100", carriedIn: "10" });
      await updateBudgetPlan(books.actor, plan.id, {
        amount: "80.00",
        appliesFrom: "2026-06-01",
        expectedVersion: plan.version,
      });
      expect(await row()).toMatchObject({ limit: "80", carriedIn: "10", available: "90" });
    });

    it("carries a stepping budget on from what it had come to", async () => {
      const books = await openBooks();
      const rent = await books.category("Rent");
      const plan = await books.budget({ categoryId: rent.id }, "1000.00", {
        activeFrom: "2026-04-01",
        percentOfPrevious: "10",
      });
      // April 1000, May 1100, June 1210. Ending it in December changes no amount.
      const changed = await updateBudgetPlan(books.actor, plan.id, {
        activeTo: "2026-12-01",
        appliesFrom: "2026-06-01",
        expectedVersion: plan.version,
      });
      expect(changed.amount).toBe("1210");
      expect(await books.limits("Rent", "2026-04-01", "2026-06-30")).toEqual([
        "2026-04 1000",
        "2026-05 1100",
        "2026-06 1210",
      ]);
    });

    it("carries one on from the figure every page has, however long it has run", async () => {
      const books = await openBooks();
      const [gas, other] = [await books.category("Gas"), await books.category("Other")];
      // 157 weeks by June 2026, and a report reads 120 before the one it is about.
      const weekly = { periodUnit: "week", activeFrom: "2023-06-05" };
      const plan = await books.budget({ categoryId: gas.id }, "100.00", {
        ...weekly,
        percentOfPrevious: "1",
      });
      await books.budget({ categoryId: other.id }, "100.00", weekly);
      // Set by hand before the first week any of them reads.
      await books.only({ categoryId: gas.id }, "2023-06-12", "50.00", { periodUnit: "week" });
      const amount = Array.from({ length: 156 }).reduce<string>(
        (limit) => canonicalDecimal(decimal(limit).times("1.01")),
        "50",
      );
      const thisWeek = async (start: string) =>
        (await getBudgetReport(books.actor, { periodUnit: "week", start })).periods
          .at(-1)!
          .rows.find(({ category }) => category === "Gas")!.limit;
      expect(await thisWeek("2026-06-08")).toBe(amount);
      expect(await thisWeek("2026-01-05")).toBe(amount);
      const forecast = await getForecast(books.actor, { periodUnit: "week", periods: 1 });
      expect(forecast.currencies[0]!.periods[0]!.budgetedSpending).toBe(
        canonicalDecimal(decimal(amount).plus(100)),
      );
      const moved = await moveBudgetAmount(books.actor, {
        fromCategoryId: gas.id,
        toCategoryId: other.id,
        currency: "USD",
        periodUnit: "week",
        periodStart: "2026-06-08",
        amount: "10.00",
        idempotencyKey: nextKey(),
      });
      expect(moved.from.before).toBe(amount);
      await undoBudgetMove(books.actor, moved.id);
      const changed = await updateBudgetPlan(books.actor, plan.id, {
        priority: 1,
        appliesFrom: "2026-06-08",
        expectedVersion: plan.version,
      });
      expect(changed.amount).toBe(amount);
      expect(await thisWeek("2026-06-08")).toBe(amount);
    });

    it("keeps saving for the bill that is next, not the first there was", async () => {
      const books = await openBooks();
      const insurance = await books.category("Insurance");
      const plan = await books.budget({ categoryId: insurance.id }, "0", {
        activeFrom: "2025-10-01",
        rollover: true,
        targetAmount: "600.00",
        targetDate: "2026-03-15",
        targetRepeatMonths: 6,
      });
      const changed = await updateBudgetPlan(books.actor, plan.id, {
        targetAmount: "720.00",
        targetDate: null,
        appliesFrom: "2026-07-01",
        expectedVersion: plan.version,
      }).catch((error: Error) => error.message);
      // A target and its date go together, so clearing one says so.
      expect(changed).toMatch(/target/i);
      const raised = await updateBudgetPlan(books.actor, plan.id, {
        targetAmount: "720.00",
        targetDate: "2026-09-15",
        targetRepeatMonths: 6,
        appliesFrom: "2026-07-01",
        expectedVersion: plan.version,
      });
      expect(raised).toMatchObject({ targetAmount: "720", targetDate: "2026-09-15" });
      const kept = await updateBudgetPlan(books.actor, raised.id, {
        priority: 3,
        appliesFrom: "2026-10-01",
        expectedVersion: raised.version,
      });
      // By October the bill of September has gone, and the next is in March.
      expect(kept).toMatchObject({ targetAmount: "720", targetDate: "2027-03-15" });
    });

    /**
     * Due on 31 August and every six months. The next one is on 28 February,
     * and a budget that took that for its first date had every later bill on the
     * 28th.
     */
    it("keeps the day of a bill due at the end of the month", async () => {
      const books = await openBooks();
      const insurance = await books.category("Insurance");
      const plan = await books.budget({ categoryId: insurance.id }, "0", {
        rollover: true,
        targetAmount: "600.00",
        targetDate: "2025-08-31",
        targetRepeatMonths: 6,
        activeFrom: "2025-06-01",
      });
      vi.setSystemTime(new Date("2026-10-10T12:00:00Z"));
      const changed = await updateBudgetPlan(books.actor, plan.id, {
        priority: 2,
        appliesFrom: "2026-10-01",
        expectedVersion: plan.version,
      });
      const due = async (periodStart: string) =>
        (
          await getBudgetReport(books.actor, {
            periodUnit: "month",
            start: periodStart,
            end: periodStart,
          })
        ).periods[0]!.rows[0]!.goal!;
      expect(await due("2026-10-01")).toMatchObject({
        dueDate: "2027-02-28",
        nextDueDate: "2027-08-31",
      });
      // Again, from the budget that change left.
      vi.setSystemTime(new Date("2026-12-10T12:00:00Z"));
      const again = await updateBudgetPlan(books.actor, changed.id, {
        targetAmount: "900.00",
        targetDate: changed.targetDate,
        appliesFrom: "2026-12-01",
        expectedVersion: changed.version,
      });
      expect(again.targetDate).toBe("2026-08-31");
      expect(await due("2026-12-01")).toMatchObject({
        targetAmount: "900",
        dueDate: "2027-02-28",
        nextDueDate: "2027-08-31",
      });
    });

    it("takes a new amount for a bill whose first date has been", async () => {
      const books = await openBooks();
      const insurance = await books.category("Insurance");
      const plan = await books.budget({ categoryId: insurance.id }, "0", {
        rollover: true,
        targetAmount: "600.00",
        targetDate: "2026-02-15",
        targetRepeatMonths: 6,
        activeFrom: "2026-01-01",
      });
      // Both, because half of a target is refused, and the date is the one it has.
      const change = {
        targetAmount: "900.00",
        targetDate: plan.targetDate,
        appliesFrom: "2026-06-01",
        expectedVersion: plan.version,
      };
      expect(await updateBudgetPlan(books.actor, plan.id, change)).toMatchObject({
        activeFrom: "2026-06-01",
        targetAmount: "900",
        targetDate: "2026-08-15",
      });
    });

    it("counts a new interval from the bill that is next, and ends on it with none", async () => {
      const books = await openBooks();
      vi.setSystemTime(new Date("2026-10-10T12:00:00Z"));
      const changedTo = async (targetRepeatMonths: number | null, said: object = {}) => {
        const { id } = await books.category(
          `Bill every ${targetRepeatMonths} ${Object.keys(said)}`,
        );
        const plan = await books.budget({ categoryId: id }, "0", {
          rollover: true,
          targetAmount: "600.00",
          targetDate: "2026-08-31",
          targetRepeatMonths: 6,
          activeFrom: "2026-06-01",
        });
        return updateBudgetPlan(books.actor, plan.id, {
          targetRepeatMonths,
          ...said,
          appliesFrom: "2026-10-01",
          expectedVersion: plan.version,
        });
      };
      // Four months before February is October, which has a 31st and no bill.
      expect(await changedTo(4)).toMatchObject({ targetDate: "2027-02-28" });
      // Every twelve is February again, and no February has one.
      expect(await changedTo(12)).toMatchObject({ targetDate: "2027-02-28" });
      expect(await changedTo(null)).toMatchObject({ targetDate: "2027-02-01" });
      // Named, it is the date the new interval counts from, and the one it had
      // is no exception: paid on 31 August, and from here on once a year.
      const dated = { targetAmount: "600.00", targetDate: "2026-08-31" };
      expect(await changedTo(12, dated)).toMatchObject({ targetDate: "2026-08-31" });
    });

    it("makes a fund that saved up once into one that comes back, after its date", async () => {
      const books = await openBooks();
      const insurance = await books.category("Insurance");
      const plan = await books.budget({ categoryId: insurance.id }, "0", {
        rollover: true,
        targetAmount: "600.00",
        targetDate: "2026-04-01",
      });
      expect(
        await updateBudgetPlan(books.actor, plan.id, {
          targetRepeatMonths: 12,
          appliesFrom: "2026-06-01",
          expectedVersion: plan.version,
        }),
      ).toMatchObject({ activeFrom: "2026-06-01", targetDate: "2026-04-01" });
      const [june] = (
        await getBudgetReport(books.actor, { start: "2026-06-01", end: "2026-06-30" })
      ).periods;
      expect(june!.rows[0]!.goal).toMatchObject({ dueDate: "2027-04-01", periodsLeft: 10 });
    });

    it("leaves an amount set for one later month where it is", async () => {
      const books = await openBooks();
      const gifts = await books.category("Gifts");
      const plan = await books.budget({ categoryId: gifts.id }, "50.00");
      await books.only({ categoryId: gifts.id }, "2026-12-01", "300.00");
      await updateBudgetPlan(books.actor, plan.id, {
        amount: "60.00",
        appliesFrom: "2026-07-01",
        expectedVersion: plan.version,
      });
      expect(await listBudgetEntries(books.actor)).toMatchObject([
        { periodStart: "2026-12-01", amount: "300" },
      ]);
    });

    it("refuses a period that is over, or one past the end, and changes nothing", async () => {
      const books = await openBooks();
      const gas = await books.category("Gas");
      const plan = await books.budget({ categoryId: gas.id }, "50.00", { activeTo: "2026-08-01" });
      const from = (appliesFrom: string) =>
        updateBudgetPlan(books.actor, plan.id, {
          amount: "60.00",
          appliesFrom,
          expectedVersion: plan.version,
        });
      await expect(from("2026-05-31")).rejects.toMatchObject({
        code: "VALIDATION_ERROR",
        details: { earliest: "2026-06-01", fields: ["appliesFrom"] },
      });
      await expect(from("2026-09-01")).rejects.toThrow(/This budget ends in August 2026/);
      expect(await listBudgetPlans(books.actor)).toEqual([plan]);
    });

    it("refuses a version that has moved on, which is what a request sent twice has", async () => {
      const books = await openBooks();
      const gas = await books.category("Gas");
      const plan = await books.budget({ categoryId: gas.id }, "50.00");
      const change = {
        amount: "60.00",
        appliesFrom: "2026-07-01",
        expectedVersion: plan.version,
      };
      await updateBudgetPlan(books.actor, plan.id, change);
      // And not that the budget ends in June, which the first one is what made
      // true and which reads as though it had never been changed at all.
      await expect(updateBudgetPlan(books.actor, plan.id, change)).rejects.toMatchObject({
        code: "STALE_VERSION",
        status: 409,
        details: { currentVersion: plan.version + 1 },
      });
      await expect(
        updateBudgetPlan(books.actor, plan.id, { ...change, appliesFrom: "2026-05-01" }),
      ).rejects.toMatchObject({ code: "STALE_VERSION" });
      expect(await listBudgetPlans(books.actor)).toHaveLength(2);
    });

    it("cuts nothing in two when nothing about it changes, or it starts there anyway", async () => {
      const books = await openBooks();
      const gas = await books.category("Gas");
      const plan = await books.budget({ categoryId: gas.id }, "50.00", {
        activeFrom: "2026-07-01",
      });
      const same = await updateBudgetPlan(books.actor, plan.id, {
        amount: "50.00",
        appliesFrom: "2026-09-01",
        expectedVersion: plan.version,
      });
      expect(same).toEqual(plan);
      const whole = await updateBudgetPlan(books.actor, plan.id, {
        amount: "70.00",
        appliesFrom: "2026-07-01",
        expectedVersion: plan.version,
      });
      expect(whole).toMatchObject({ id: plan.id, amount: "70", activeFrom: "2026-07-01" });
      expect(await listBudgetPlans(books.actor)).toHaveLength(1);
    });

    it("is not found by somebody else", async () => {
      const [mine, theirs] = [await openBooks(), await openBooks()];
      const gas = await mine.category("Gas");
      const plan = await mine.budget({ categoryId: gas.id }, "50.00");
      await expect(
        updateBudgetPlan(theirs.actor, plan.id, {
          amount: "1.00",
          appliesFrom: "2026-07-01",
          expectedVersion: plan.version,
        }),
      ).rejects.toMatchObject({ code: "NOT_FOUND" });
      expect(await listBudgetPlans(mine.actor)).toEqual([plan]);
    });
  });

  describe("an amount moved from one budget to another", () => {
    const two = async () => {
      const books = await openBooks();
      const dining = await books.category("Dining");
      const groceries = await books.category("Groceries");
      await books.budget({ categoryId: dining.id }, "200.00");
      await books.budget({ categoryId: groceries.id }, "400.00");
      const move = (rest: Record<string, unknown> = {}) => ({
        fromCategoryId: dining.id,
        toCategoryId: groceries.id,
        currency: "USD",
        periodStart: "2026-06-10",
        amount: "50.00",
        idempotencyKey: nextKey(),
        ...rest,
      });
      const june = async () => [
        ...(await books.limits("Dining", "2026-06-01", "2026-06-30")),
        ...(await books.limits("Groceries", "2026-06-01", "2026-06-30")),
      ];
      return { books, dining, groceries, move, june };
    };

    it("changes both for that period alone, and writes no posting", async () => {
      const { books, move, june } = await two();
      const before = await postingsOf(books);
      const moved = expectDeclared(
        budgetMoveResultSchema,
        await moveBudgetAmount(books.actor, move()),
      );
      expect(moved).toMatchObject({
        periodStart: "2026-06-01",
        amount: "50",
        movedBack: false,
        from: { name: "Dining", before: "200", after: "150" },
        to: { name: "Groceries", before: "400", after: "450" },
      });
      expect(await june()).toEqual(["2026-06 150", "2026-06 450"]);
      expect(await books.limits("Dining", "2026-05-01", "2026-05-31")).toEqual(["2026-05 200"]);
      expect(await postingsOf(books)).toEqual(before);
    });

    it("moves it once however many times it is sent", async () => {
      const { books, move, june } = await two();
      const request = move();
      const first = await moveBudgetAmount(books.actor, request);
      expect(await moveBudgetAmount(books.actor, request)).toEqual(first);
      expect(await june()).toEqual(["2026-06 150", "2026-06 450"]);
      await expect(
        moveBudgetAmount(books.actor, { ...request, amount: "60.00" }),
      ).rejects.toMatchObject({ code: "CONFLICT" });
    });

    it("moves it once when the same request arrives twice at the same moment", async () => {
      const { books, move, june } = await two();
      const request = move();
      const [one, other] = await Promise.all([
        moveBudgetAmount(books.actor, request),
        moveBudgetAmount(books.actor, request),
      ]);
      expect(other).toEqual(one);
      expect(await june()).toEqual(["2026-06 150", "2026-06 450"]);
    });

    it("loses neither of two moves made at the same moment", async () => {
      const { books, move, june } = await two();
      await Promise.all([
        moveBudgetAmount(books.actor, move()),
        moveBudgetAmount(books.actor, move({ amount: "25.00" })),
      ]);
      expect(await june()).toEqual(["2026-06 125", "2026-06 475"]);
    });

    it("changes neither when one of them cannot be changed", async () => {
      const { books, dining, move, june } = await two();
      const unbudgeted = await books.category("Travel");
      await expect(
        moveBudgetAmount(books.actor, move({ toCategoryId: unbudgeted.id })),
      ).rejects.toThrow(/Travel has no USD budget for June 2026/);
      await expect(moveBudgetAmount(books.actor, move({ amount: "200.01" }))).rejects.toMatchObject(
        { code: "VALIDATION_ERROR", details: { planned: "200", fields: ["amount"] } },
      );
      await expect(
        moveBudgetAmount(books.actor, move({ toCategoryId: dining.id })),
      ).rejects.toThrow();
      expect(await june()).toEqual(["2026-06 200", "2026-06 400"]);
      expect(await listBudgetEntries(books.actor)).toEqual([]);
      expect((await listBudgetMoves(books.actor, {})).items).toEqual([]);
    });

    it("may take all that is planned, and more than is left of it", async () => {
      const { books, dining, move, june } = await two();
      await books.spend("2026-06-02", "180.00", dining.id);
      await moveBudgetAmount(books.actor, move({ amount: "200.00" }));
      expect(await june()).toEqual(["2026-06 0", "2026-06 600"]);
    });

    it("moves nothing between currencies or lengths of period", async () => {
      const { books, move } = await two();
      await expect(moveBudgetAmount(books.actor, move({ currency: "EUR" }))).rejects.toThrow(
        /no EUR budget/,
      );
      await expect(moveBudgetAmount(books.actor, move({ periodUnit: "week" }))).rejects.toThrow(
        /no USD budget/,
      );
    });

    it("does not move between a group and what is in it", async () => {
      const { books, dining, move } = await two();
      const food = await books.group("Food", "standalone", [dining]);
      await books.budget({ groupId: food.id }, "700.00");
      await expect(
        moveBudgetAmount(books.actor, move({ toCategoryId: undefined, toGroupId: food.id })),
      ).rejects.toThrow(/Dining is in Food/);
      const home = await books.group("Home", "standalone", []);
      await books.budget({ groupId: home.id }, "90.00");
      expect(
        await moveBudgetAmount(books.actor, move({ toCategoryId: undefined, toGroupId: home.id })),
      ).toMatchObject({ to: { groupId: home.id, before: "90", after: "140" } });
    });

    it("moves an amount a rule worked out, and refuses one it cannot work out yet", async () => {
      const { books, move } = await two();
      const utilities = await books.category("Utilities");
      for (const month of ["03", "04", "05"]) {
        await books.spend(`2026-${month}-09`, "90.00", utilities.id);
      }
      await books.budget({ categoryId: utilities.id }, "0", { lookbackPeriods: 3 });
      expect(
        await moveBudgetAmount(books.actor, move({ fromCategoryId: utilities.id })),
      ).toMatchObject({ from: { before: "90", after: "40" } });
      await expect(
        moveBudgetAmount(
          books.actor,
          move({ fromCategoryId: utilities.id, periodStart: "2026-09-01" }),
        ),
      ).rejects.toThrow(/no amount to move yet/);
    });

    it("goes back once, and leaves no amount behind that it was the first to set", async () => {
      const { books, move, june } = await two();
      const moved = await moveBudgetAmount(books.actor, move());
      const back = expectDeclared(
        budgetMoveResultSchema,
        await undoBudgetMove(books.actor, moved.id),
      );
      expect(back).toMatchObject({ id: moved.id, movedBack: true });
      expect(await june()).toEqual(["2026-06 200", "2026-06 400"]);
      expect(await listBudgetEntries(books.actor)).toEqual([]);
      await expect(undoBudgetMove(books.actor, moved.id)).rejects.toMatchObject({
        code: "CONFLICT",
      });
      expect(await june()).toEqual(["2026-06 200", "2026-06 400"]);
    });

    it("leaves none behind whichever of two goes back first", async () => {
      const { books, dining, move, june } = await two();
      const first = await moveBudgetAmount(books.actor, move());
      const second = await moveBudgetAmount(books.actor, move({ amount: "25.00" }));
      await undoBudgetMove(books.actor, first.id);
      expect(await june()).toEqual(["2026-06 175", "2026-06 425"]);
      await undoBudgetMove(books.actor, second.id);
      expect(await june()).toEqual(["2026-06 200", "2026-06 400"]);
      expect(await listBudgetEntries(books.actor)).toEqual([]);
      const [plan] = (await listBudgetPlans(books.actor)).filter(
        ({ categoryId }) => categoryId === dining.id,
      );
      await updateBudgetPlan(books.actor, plan!.id, {
        amount: "250.00",
        expectedVersion: plan!.version,
      });
      expect(await june()).toEqual(["2026-06 250", "2026-06 400"]);
    });

    it("writes down what the month plans once it is back, where its budget has changed", async () => {
      const { books, dining, move, june } = await two();
      const moved = await moveBudgetAmount(books.actor, move());
      const [plan] = (await listBudgetPlans(books.actor)).filter(
        ({ categoryId }) => categoryId === dining.id,
      );
      await updateBudgetPlan(books.actor, plan!.id, {
        amount: "250.00",
        expectedVersion: plan!.version,
      });
      await undoBudgetMove(books.actor, moved.id);
      expect(await june()).toEqual(["2026-06 250", "2026-06 400"]);
      const events = await getDb()
        .select({ operation: auditEvents.operation, after: auditEvents.after })
        .from(auditEvents)
        .where(and(eq(auditEvents.userId, books.actor.userId), eq(auditEvents.entityId, moved.id)));
      expect(events.find(({ operation }) => operation === "budgetMove.undo")!.after).toMatchObject({
        from: { before: "150", after: "250" },
        to: { before: "450", after: "400" },
      });
    });

    it("goes back by the amount, keeping what was changed since", async () => {
      const { books, dining, groceries, move, june } = await two();
      await books.only({ categoryId: groceries.id }, "2026-06-01", "410.00");
      const moved = await moveBudgetAmount(books.actor, move());
      const [entry] = (await listBudgetEntries(books.actor)).filter(
        ({ categoryId }) => categoryId === dining.id,
      );
      await books.only({ categoryId: dining.id }, "2026-06-01", "170.00", {
        expectedVersion: entry!.version,
      });
      await undoBudgetMove(books.actor, moved.id);
      expect(await june()).toEqual(["2026-06 220", "2026-06 410"]);
      // Groceries had an amount of its own before the move, so it still has.
      expect(await listBudgetEntries(books.actor)).toHaveLength(2);
    });

    it("says so when it cannot go back, and changes neither", async () => {
      const { books, groceries, move, june } = await two();
      const first = await moveBudgetAmount(books.actor, move());
      const [entry] = (await listBudgetEntries(books.actor)).filter(
        ({ categoryId }) => categoryId === groceries.id,
      );
      await books.only({ categoryId: groceries.id }, "2026-06-01", "20.00", {
        expectedVersion: entry!.version,
      });
      await expect(undoBudgetMove(books.actor, first.id)).rejects.toThrow(
        /Groceries has 20 USD planned for June 2026 now/,
      );
      expect(await june()).toEqual(["2026-06 150", "2026-06 20"]);
    });

    it("says which budget has gone when one of the two is no longer here", async () => {
      const { books, dining, move } = await two();
      const travel = await books.category("Travel");
      const plan = await books.budget({ categoryId: travel.id }, "100.00");
      const from = move({ fromCategoryId: travel.id });
      const moved = await moveBudgetAmount(books.actor, from);
      await deleteBudgetPlan(books.actor, plan.id, plan.version);
      await mergeCategories(books.actor, {
        targetCategoryId: dining.id,
        sourceCategoryIds: [travel.id],
        expectedVersions: { [travel.id]: travel.version },
        targetExpectedVersion: dining.version,
        idempotencyKey: nextKey(),
      });
      await expect(undoBudgetMove(books.actor, moved.id)).rejects.toMatchObject({
        code: "CONFLICT",
        message: expect.stringMatching(/Travel and Groceries are not both here anymore/),
      });
      // It is still in the list, by the name it had, and not as moved back.
      expect((await listBudgetMoves(books.actor, {})).items).toMatchObject([
        { id: moved.id, movedBack: false, from: { name: "Travel" } },
      ]);
    });

    it("lists a period's moves newest first, and says which went back", async () => {
      const { books, move } = await two();
      const first = await moveBudgetAmount(books.actor, move());
      vi.setSystemTime(new Date("2026-06-10T12:01:00Z"));
      const second = await moveBudgetAmount(books.actor, move({ amount: "10.00" }));
      const july = await moveBudgetAmount(books.actor, move({ periodStart: "2026-07-01" }));
      await undoBudgetMove(books.actor, first.id);
      const june = expectDeclared(
        cursorPageResultSchema(budgetMoveResultSchema),
        await listBudgetMoves(books.actor, { start: "2026-06-15", end: "2026-06-15" }),
      );
      expect(june.items.map(({ id, movedBack }) => [id, movedBack])).toEqual([
        [second.id, false],
        [first.id, true],
      ]);
      expect((await listBudgetMoves(books.actor, {})).items.map(({ id }) => id)).toEqual([
        july.id,
        second.id,
        first.id,
      ]);
      expect((await listBudgetMoves(books.actor, { periodUnit: "week" })).items).toEqual([]);
      // One at a time, and a marker is good for the list it came from alone.
      const newest = await listBudgetMoves(books.actor, { limit: 1 });
      expect(newest.items.map(({ id }) => id)).toEqual([july.id]);
      const rest = await listBudgetMoves(books.actor, { cursor: newest.nextCursor, limit: "2" });
      expect(rest.items.map(({ id }) => id)).toEqual([second.id, first.id]);
      expect(rest.items.map(({ movedBack }) => movedBack)).toEqual([false, true]);
      expect(rest.nextCursor).toBeNull();
      await expect(
        listBudgetMoves(books.actor, { cursor: newest.nextCursor, start: "2026-05-01" }),
      ).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
    });

    it("refuses a list that would end before it starts, and one that ends before this month", async () => {
      const { books } = await two();
      for (const range of [
        { start: "2026-06-20", end: "2026-06-10" },
        { start: "2026-07-01", end: "2026-06-30" },
        // With no start it begins this month, so nothing before that is in it.
        { end: "2026-05-31" },
      ]) {
        await expect(listBudgetMoves(books.actor, range), JSON.stringify(range)).rejects.toThrow(
          "Start date must be on or before end date",
        );
      }
      // The month under way, by a day in it that has gone by.
      expect((await listBudgetMoves(books.actor, { end: "2026-06-01" })).items).toEqual([]);
    });

    it("is nobody else's to make, to see or to take back", async () => {
      const { books, move } = await two();
      const theirs = await openBooks();
      const moved = await moveBudgetAmount(books.actor, move());
      await expect(moveBudgetAmount(theirs.actor, move())).rejects.toMatchObject({
        code: "NOT_FOUND",
      });
      await expect(undoBudgetMove(theirs.actor, moved.id)).rejects.toMatchObject({
        code: "NOT_FOUND",
      });
      expect((await listBudgetMoves(theirs.actor, {})).items).toEqual([]);
    });
  });

  describe("several budgets made at once", () => {
    it("makes every one, once", async () => {
      const books = await openBooks();
      const [rent, food] = [await books.category("Rent"), await books.category("Food")];
      const request = {
        budgets: [rent, food].map(({ id }, at) => ({
          categoryId: id,
          currency: "USD",
          periodUnit: "month",
          amount: `${at + 1}00.00`,
          activeFrom: "2026-06-01",
        })),
        idempotencyKey: nextKey(),
      };
      const made = expectDeclared(
        budgetPlansCreatedResultSchema,
        await createBudgetPlans(books.actor, request),
      );
      expect(made.budgets.map(({ targetName, amount }) => [targetName, amount])).toEqual([
        ["Rent", "100"],
        ["Food", "200"],
      ]);
      expect(await createBudgetPlans(books.actor, request)).toEqual(
        JSON.parse(JSON.stringify(made)),
      );
      expect(await listBudgetPlans(books.actor)).toHaveLength(2);
    });

    it("makes none of them when one is refused, and says which", async () => {
      const books = await openBooks();
      const [rent, food] = [await books.category("Rent"), await books.category("Food")];
      const here = await books.budget({ categoryId: food.id }, "50.00");
      const budget = (categoryId: string) => ({
        categoryId,
        currency: "USD",
        periodUnit: "month",
        amount: "10.00",
        activeFrom: "2026-06-01",
      });
      for (const second of [food.id, crypto.randomUUID()]) {
        await expect(
          createBudgetPlans(books.actor, {
            budgets: [budget(rent.id), budget(second)],
            idempotencyKey: nextKey(),
          }),
        ).rejects.toMatchObject({
          message: expect.stringMatching(/^Nothing was saved, because of budget 2 of 2\. /),
          details: { index: 1 },
        });
      }
      // The one that was here is the one that is here, unchanged.
      expect(await listBudgetPlans(books.actor)).toEqual([here]);
    });

    it("makes none for a category that is somebody else's", async () => {
      const [mine, theirs] = [await openBooks(), await openBooks()];
      const rent = await mine.category("Rent");
      await expect(
        createBudgetPlans(theirs.actor, {
          budgets: [
            {
              categoryId: rent.id,
              currency: "USD",
              periodUnit: "month",
              amount: "10.00",
              activeFrom: "2026-06-01",
            },
          ],
          idempotencyKey: nextKey(),
        }),
      ).rejects.toMatchObject({ code: "NOT_FOUND" });
      expect(await listBudgetPlans(mine.actor)).toEqual([]);
    });
  });
});
