import { randomUUID } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { Actor } from "../../src/shared/domain.js";
import { todayIn } from "../../src/shared/recurrence-dates.js";
import { getDb } from "../../src/server/db/client.js";
import { auditEvents, user } from "../../src/server/db/schema.js";
import {
  createAccount,
  deleteAccount,
  getAccount,
  listAccounts,
  setAccountArchived,
  updateAccount,
} from "../../src/server/services/accounts.js";
import { createCategory } from "../../src/server/services/categories.js";
import { getLoan } from "../../src/server/services/loans.js";
import { setPreferences } from "../../src/server/services/preferences.js";
import { createRecurrence } from "../../src/server/services/recurrences.js";
import { createStage } from "../../src/server/services/staging.js";
import { createTransactionTemplate } from "../../src/server/services/transaction-templates.js";
import {
  createTransaction,
  setTransactionDeleted,
  updateTransaction,
} from "../../src/server/services/transactions.js";
import { scratchDatabase } from "./support/scratch-database.js";

const integration = describe.skipIf(!process.env.TEST_DATABASE_URL);
const database = scratchDatabase("loans");

/**
 * What a loan account keeps about itself, and when it ends if it goes on so.
 *
 * Every date is worked out from today, because the end of a loan is counted from
 * today and what the last few months took off it is read up to today.
 */
let actor: Actor;
let checking: string;
let mortgage: string;
let interest: string;

type Draft = Parameters<typeof createTransaction>[1];
const today = todayIn("UTC");
const monthsFrom = (count: number, day = "01") => {
  const date = new Date(Date.UTC(Number(today.slice(0, 4)), Number(today.slice(5, 7)) - 1, 1));
  date.setUTCMonth(date.getUTCMonth() + count);
  return `${date.toISOString().slice(0, 7)}-${day}`;
};
const OPENED = monthsFrom(-8);

const account = async (extra: Record<string, unknown>) =>
  createAccount(actor, {
    name: "Mortgage",
    type: "loan",
    currency: "USD",
    openingDate: OPENED,
    openingBalance: "-300000",
    ...extra,
  });
const payment = (date: string, principal: string, whole = "1896.20", extra = {}) =>
  createTransaction(
    actor,
    {
      type: "withdrawal",
      date,
      payee: "Home Loan Servicing",
      fromAccountId: checking,
      amount: whole,
      legs: [
        { accountId: mortgage, amount: principal },
        { categoryId: interest, amount: (Number(whole) - Number(principal)).toFixed(2) },
      ],
      ...extra,
    } as unknown as Draft,
    randomUUID(),
  );
const refusal = async (work: Promise<unknown>) => {
  const error = await work.then(
    () => undefined,
    (thrown: unknown) =>
      thrown as Error & {
        code?: string;
        details?: { path: string[]; message: string }[];
        issues?: { path: string[]; message: string }[];
      },
  );
  if (!error) throw new Error("It was allowed");
  const issue = error.issues?.[0] ?? (Array.isArray(error.details) ? error.details[0] : undefined);
  return { message: issue?.message ?? error.message, field: issue?.path.join(".") };
};
const audited = async (id: string) =>
  (await getDb().select().from(auditEvents).where(eq(auditEvents.entityId, id))).length;

integration("a loan's rate and installment", () => {
  beforeAll(database.create);
  afterAll(database.drop);
  beforeEach(async () => {
    const id = randomUUID();
    await getDb()
      .insert(user)
      .values({ id, name: id, email: `${id}@example.com`, emailVerified: true });
    actor = { userId: id, source: "web" };
    checking = (await account({ name: "Checking", type: "checking", openingBalance: "20000" })).id;
    mortgage = (await account({ interestRate: "6.5", loanPayment: "1896.20" })).id;
    interest = (await createCategory(actor, { name: "Interest", kind: "expense" })).id;
  });

  describe("kept on the account", () => {
    it("come back as they were typed, on the account and in the list, and move no balance", async () => {
      await updateAccount(actor, mortgage, {
        expectedVersion: 1,
        loanPaymentExtras: "412.50",
        interestCompounding: "twice_yearly",
      });
      const terms = {
        interestRate: "6.5",
        loanPayment: "1896.2",
        loanPaymentExtras: "412.5",
        interestCompounding: "twice_yearly",
        balance: "-300000",
      };
      expect(await getAccount(actor, mortgage)).toMatchObject(terms);
      expect((await listAccounts(actor)).find(({ id }) => id === mortgage)).toMatchObject(terms);
    });

    it("are on no other kind of account", async () => {
      for (const row of [
        await getAccount(actor, checking),
        (await listAccounts(actor)).find(({ id }) => id === checking)!,
      ]) {
        expect(Object.keys(row)).not.toEqual(expect.arrayContaining(["interestRate"]));
        expect(Object.keys(row)).not.toEqual(expect.arrayContaining(["interestCompounding"]));
      }
      expect(
        await refusal(account({ name: "Card", type: "credit_card", interestRate: "24.99" })),
      ).toEqual({
        message: "Only an account of type Loan has a rate and an installment.",
        field: "interestRate",
      });
      expect(
        await refusal(updateAccount(actor, checking, { expectedVersion: 1, loanPayment: "10" })),
      ).toMatchObject({ field: "loanPayment" });
    });

    it("go when the account stops being a loan, and are not there if it is one again", async () => {
      const card = await updateAccount(actor, mortgage, {
        expectedVersion: 1,
        type: "other_liability",
      });
      expect(Object.keys(card)).not.toContain("interestRate");
      expect(
        await updateAccount(actor, mortgage, { expectedVersion: 2, type: "loan" }),
      ).toMatchObject({ interestRate: null, loanPayment: null, interestCompounding: "monthly" });
    });

    it("can be cleared, and written the same way twice is no change at all", async () => {
      const before = await audited(mortgage);
      const same = await updateAccount(actor, mortgage, {
        expectedVersion: 1,
        interestRate: "6.500",
        loanPayment: "1896.2",
      });
      expect(same.version).toBe(1);
      expect(await audited(mortgage)).toBe(before);
      expect(
        await updateAccount(actor, mortgage, { expectedVersion: 1, interestRate: null }),
      ).toMatchObject({ version: 2, interestRate: null, loanPayment: "1896.2" });
      expect(await refusal(updateAccount(actor, mortgage, { expectedVersion: 1 }))).toMatchObject({
        message: expect.stringMatching(/changed/),
      });
    });

    it.each([
      ["interestRate", "-1"],
      ["interestRate", "1000"],
      ["interestRate", "6.1234567"],
      ["loanPayment", "0"],
      ["loanPaymentExtras", "-5"],
    ])("refuses a %s of %s", async (field, value) => {
      expect(
        await refusal(updateAccount(actor, mortgage, { expectedVersion: 1, [field]: value })),
      ).toMatchObject({ field });
    });
  });

  describe("when it ends", () => {
    it("is worked out from what is owed today", async () => {
      const loan = await getLoan(actor, mortgage, {});
      expect(loan).toMatchObject({
        asOf: today,
        owed: "300000",
        projection: {
          status: "projected",
          monthsLeft: 360,
          endsIn: monthsFrom(360).slice(0, 7),
          lastPayment: "1900.94",
          interestLeft: "382636.74",
        },
        withExtra: { extra: "100", monthsLeft: 312, endsIn: monthsFrom(312).slice(0, 7) },
        next: { date: today, owed: "300000", interest: "1625", principal: "271.2" },
      });
      await payment(today, "271.20");
      expect(await getLoan(actor, mortgage, {})).toMatchObject({
        owed: "299728.8",
        projection: { monthsLeft: 359 },
        lastRecordedOn: today,
        noneForAMonth: false,
      });
    });

    it("counts nothing dated after today", async () => {
      await payment(monthsFrom(2), "271.20");
      expect(await getLoan(actor, mortgage, {})).toMatchObject({
        owed: "300000",
        lastRecordedOn: null,
      });
    });

    it("reads today where the person lives", async () => {
      // Twenty-five hours apart, so it is never the same day in both.
      const [ahead, behind] = ["Pacific/Kiritimati", "Pacific/Pago_Pago"] as const;
      const { id } = await payment(todayIn(ahead), "271.20");
      await setPreferences(actor, { timezone: ahead });
      expect(await getLoan(actor, mortgage, {})).toMatchObject({
        asOf: todayIn(ahead),
        owed: "299728.8",
        lastRecordedOn: todayIn(ahead),
      });
      await setPreferences(actor, { timezone: behind });
      expect(await getLoan(actor, mortgage, { exceptTransactionId: id })).toMatchObject({
        asOf: todayIn(behind),
        owed: "300000",
        lastRecordedOn: null,
        next: { date: todayIn(behind), owed: "300000" },
      });
    });

    it("says so where the installment does not cover the interest", async () => {
      await updateAccount(actor, mortgage, { expectedVersion: 1, loanPayment: "1625" });
      expect(await getLoan(actor, mortgage, {})).toMatchObject({
        projection: { status: "payment_too_small", interestDue: "1625", endsIn: null },
        withExtra: null,
        next: { interest: "1625", principal: null },
      });
    });

    it("waits for both, and still says the interest from the rate alone", async () => {
      await updateAccount(actor, mortgage, { expectedVersion: 1, loanPayment: null });
      expect(await getLoan(actor, mortgage, {})).toMatchObject({
        projection: null,
        withExtra: null,
        next: { interest: "1625", principal: null },
      });
      await updateAccount(actor, mortgage, { expectedVersion: 2, interestRate: null });
      expect(await getLoan(actor, mortgage, {})).toMatchObject({ projection: null, next: null });
    });

    it("is over once nothing is owed, archived or not", async () => {
      const paid = (
        await account({
          name: "Car",
          openingBalance: "0",
          interestRate: "7",
          loanPayment: "495.03",
        })
      ).id;
      const over = { owed: "0", projection: { status: "paid_off" }, next: null };
      expect(await getLoan(actor, paid, {})).toMatchObject({ ...over, noneForAMonth: false });
      await setAccountArchived(actor, paid, 1, true);
      expect(await getLoan(actor, paid, {})).toMatchObject(over);
    });

    it.each([
      ["JPY", "-30000001", "100000", "37500"],
      ["BTC", "-0.5", "0.01", "0.000625"],
      ["USDC", "-1000.5", "50", "1.250625"],
    ])("rounds to the decimals of %s", async (currency, openingBalance, loanPayment, interest) => {
      const { id } = await account({
        name: currency,
        currency,
        openingBalance,
        interestRate: "1.5",
        loanPayment,
      });
      expect(await getLoan(actor, id, {})).toMatchObject({ next: { interest } });
    });

    it("is nobody else's, and only a loan's", async () => {
      expect(await refusal(getLoan({ ...actor, userId: "someone" }, mortgage, {}))).toMatchObject({
        message: expect.stringMatching(/not.*found|No account/i),
      });
      expect(await refusal(getLoan(actor, checking, {}))).toMatchObject({
        message: "Checking is not an account of type Loan, so there is no end of it to work out.",
      });
    });
  });

  describe("the interest offered while an installment is entered", () => {
    it("is on the balance of the day it is for", async () => {
      await payment(monthsFrom(-4), "271.20");
      await payment(monthsFrom(-2), "272.67");
      expect(await getLoan(actor, mortgage, { date: monthsFrom(-1) })).toMatchObject({
        next: { owed: "299456.13", interest: "1622.05", principal: "274.15" },
      });
      expect((await getLoan(actor, mortgage, { date: monthsFrom(-3) })).next).toMatchObject({
        owed: "299728.8",
        interest: "1623.53",
        principal: "272.67",
      });
    });

    it("leaves out the entry being changed", async () => {
      const entry = await payment(monthsFrom(-3), "271.20");
      expect(
        (
          await getLoan(actor, mortgage, {
            date: monthsFrom(-3),
            exceptTransactionId: entry.id,
          })
        ).next,
      ).toMatchObject({ owed: "300000", interest: "1625", principal: "271.2" });
    });

    it("is offered once in a calendar month, and says which payment had it", async () => {
      const asked = async (date: string, exceptTransactionId?: string) => {
        const { next, alreadyPaidOn } = await getLoan(actor, mortgage, {
          date,
          exceptTransactionId,
        });
        return next ? next.interest : alreadyPaidOn;
      };
      const [first, middle, last] = ["01", "14", "28"].map((day) => monthsFrom(-3, day));
      const entry = await payment(middle!, "271.20");
      expect(await asked(first!)).toBe(middle);
      expect(await asked(last!)).toBe(middle);
      expect(await asked(middle!, entry.id)).toBe("1625");
      expect(await asked(monthsFrom(-4, "28"))).toBe("1625");
      expect(await asked(monthsFrom(-2))).toBe("1623.53");

      await setTransactionDeleted(actor, entry.id, entry.version, true);
      expect(await asked(last!)).toBe("1625");
      // Interest the lender added to the loan is not a payment.
      await createTransaction(
        actor,
        {
          type: "withdrawal",
          date: middle,
          payee: "Interest charged",
          fromAccountId: mortgage,
          amount: "1625",
          categoryId: interest,
        } as unknown as Draft,
        randomUUID(),
      );
      expect(await asked(last!)).toBe("1633.8");
    });

    it("never offers more principal than is owed", async () => {
      const last = (
        await account({
          name: "Car",
          openingBalance: "-100",
          interestRate: "7",
          loanPayment: "495.03",
        })
      ).id;
      expect((await getLoan(actor, last, {})).next).toMatchObject({
        interest: "0.58",
        principal: "100",
      });
    });
  });

  describe("what was recorded beside what was expected", () => {
    const three = async (figures: string[], whole?: string) => {
      for (const [index, principal] of figures.entries()) {
        await payment(monthsFrom(index - 3, "05"), principal, whole);
      }
      return (await getLoan(actor, mortgage, {})).recorded;
    };

    it("agrees with the terms, a few days' interest either way", async () => {
      expect(await three(["271.20", "272.67", "274.15"])).toEqual({
        months: 3,
        principal: "818.02",
        expectedPrincipal: "818.02",
        difference: "as_expected",
      });
      await updateAccount(actor, mortgage, { expectedVersion: 1, loanPayment: "1950" });
      expect((await getLoan(actor, mortgage, {})).recorded).toMatchObject({
        difference: "as_expected",
      });
    });

    it("is less where the installment typed has tax and insurance in it", async () => {
      await updateAccount(actor, mortgage, { expectedVersion: 1, loanPayment: "2308.70" });
      expect(await three(["271.20", "272.67", "274.15"])).toMatchObject({
        principal: "818.02",
        difference: "less",
      });
    });

    it("is more where extra was paid off, or interest went down as principal", async () => {
      expect(await three(["1896.20", "1896.20", "1896.20"], "1896.21")).toMatchObject({
        difference: "more",
      });
    });

    it("says nothing about one month, about this month, or about an entry deleted", async () => {
      const entry = await payment(monthsFrom(-2, "05"), "1500.00");
      await payment(monthsFrom(-1, "05"), "272.67");
      await setTransactionDeleted(actor, entry.id, entry.version, true);
      await payment(today, "274.15");
      expect((await getLoan(actor, mortgage, {})).recorded).toBeNull();
    });

    it("notices that none has been recorded for over a month", async () => {
      expect((await getLoan(actor, mortgage, {})).noneForAMonth).toBe(true);
      await payment(monthsFrom(-2), "271.20");
      expect(await getLoan(actor, mortgage, {})).toMatchObject({
        lastRecordedOn: monthsFrom(-2),
        noneForAMonth: true,
      });
      const entry = await payment(today, "272.67");
      expect((await getLoan(actor, mortgage, {})).noneForAMonth).toBe(false);
      // Moved to another day, it is there once and on the day it says now.
      await updateTransaction(actor, entry.id, {
        expectedVersion: entry.version,
        draft: {
          type: "withdrawal",
          date: monthsFrom(-3),
          payee: "Home Loan Servicing",
          fromAccountId: checking,
          amount: "1896.20",
          legs: [
            { accountId: mortgage, amount: "272.67" },
            { categoryId: interest, amount: "1623.53" },
          ],
        },
      } as unknown as Parameters<typeof updateTransaction>[2]);
      expect((await getLoan(actor, mortgage, {})).lastRecordedOn).toBe(monthsFrom(-2));
    });
  });

  describe("an account only a part of something names", () => {
    const legs = () => [
      { accountId: mortgage, amount: "271.20" },
      { categoryId: interest, amount: "1625.00" },
    ];
    const shape = () => ({
      type: "withdrawal",
      payee: "Home Loan Servicing",
      fromAccountId: checking,
      amount: "1896.20",
      legs: legs(),
    });
    const remove = () => refusal(deleteAccount(actor, mortgage, 1));

    it("cannot be deleted under a transaction, or under one that was deleted", async () => {
      const entry = await payment(today, "271.20");
      expect((await remove()).message).toMatch(/1 transaction/);
      await setTransactionDeleted(actor, entry.id, entry.version, true);
      expect((await remove()).message).toMatch(/1 transaction/);
    });

    it("cannot be archived or deleted under a waiting row, or change currency", async () => {
      await createStage(actor, {
        draft: { ...shape(), date: today },
        idempotencyKey: randomUUID(),
      } as unknown as Parameters<typeof createStage>[1]);
      expect((await refusal(setAccountArchived(actor, mortgage, 1, true))).message).toMatch(
        /staged|review/i,
      );
      expect((await remove()).message).toMatch(/staged|review/i);
      expect(
        (await refusal(updateAccount(actor, mortgage, { expectedVersion: 1, currency: "EUR" })))
          .message,
      ).toMatch(/currency/i);
    });

    it("cannot be deleted under a template", async () => {
      await createTransactionTemplate(actor, {
        name: "Mortgage",
        draft: shape(),
      } as unknown as Parameters<typeof createTransactionTemplate>[1]);
      expect((await remove()).message).toMatch(/template/i);
    });

    it("cannot be deleted under a recurring transaction", async () => {
      await createRecurrence(actor, {
        name: "Mortgage",
        shape: shape(),
        schedule: { frequency: "monthly", anchorDate: monthsFrom(1) },
      } as unknown as Parameters<typeof createRecurrence>[1]);
      expect((await remove()).message).toMatch(/recurr|schedule/i);
    });
  });

  it("holds no figure of the projection in any table", async () => {
    await getLoan(actor, mortgage, {});
    const { rows } = await getDb().execute(
      sql`select count(*)::int as count from posting where user_id = ${actor.userId}`,
    );
    // The opening pair of the loan and of the checking account, and nothing else.
    expect(rows).toEqual([{ count: 4 }]);
  });
});
