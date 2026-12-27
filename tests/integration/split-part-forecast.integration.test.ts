import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { Actor } from "../../src/shared/domain.js";
import { todayIn } from "../../src/shared/recurrence-dates.js";
import { getDb } from "../../src/server/db/client.js";
import { user } from "../../src/server/db/schema.js";
import { createAccount } from "../../src/server/services/accounts.js";
import { createCategory } from "../../src/server/services/categories.js";
import { getForecast } from "../../src/server/services/forecast.js";
import { setPreferences } from "../../src/server/services/preferences.js";
import { createRecurrence } from "../../src/server/services/recurrences.js";
import { createTransaction } from "../../src/server/services/transactions.js";
import { scratchDatabase } from "./support/scratch-database.js";

const integration = describe.skipIf(!process.env.TEST_DATABASE_URL);
const database = scratchDatabase("split_part_forecast");

/**
 * What a schedule with a part in another account does to a projection: the
 * interest leaves, and the principal only moves between two accounts whose
 * total the projection already is.
 */
let actor: Actor;
let checking: string;
let mortgage: string;
let pension: string;
let interest: string;
let salary: string;

const nextMonth = (() => {
  const [year, month] = todayIn("UTC").split("-").map(Number) as [number, number];
  return new Date(Date.UTC(year, month, 1)).toISOString().slice(0, 10);
})();
const recur = (name: string, shape: Record<string, unknown>) =>
  createRecurrence(actor, {
    name,
    shape,
    schedule: { frequency: "monthly", anchorDate: nextMonth },
  } as Parameters<typeof createRecurrence>[1]);
const payment = () => ({
  type: "withdrawal",
  fromAccountId: checking,
  payee: "Home Loan Servicing",
  amount: "1896.20",
  legs: [
    { accountId: mortgage, amount: "271.20" },
    { categoryId: interest, amount: "1625.00" },
  ],
});
const month = async () => {
  const forecast = await getForecast(actor, { periodUnit: "month", basis: "recurring" });
  const usd = forecast.currencies.find(({ currency }) => currency === "USD")!;
  expect(forecast.unprojectable).toEqual([]);
  return usd.periods.find(({ periodStart }) => periodStart === nextMonth)!;
};

integration("a schedule with a part in another account, in the forecast", () => {
  beforeAll(database.create);
  afterAll(database.drop);
  beforeEach(async () => {
    const id = randomUUID();
    await getDb()
      .insert(user)
      .values({ id, name: id, email: `${id}@example.com`, emailVerified: true });
    actor = { userId: id, source: "web" };
    await setPreferences(actor, { timezone: "UTC", defaultCurrency: "USD" });
    const account = async (name: string, type: string, openingBalance: string) =>
      (
        await createAccount(actor, {
          name,
          type,
          currency: "USD",
          openingDate: "2026-01-01",
          openingBalance,
        } as Parameters<typeof createAccount>[1])
      ).id;
    checking = await account("Checking", "checking", "10000");
    mortgage = await account("Mortgage", "loan", "-300000");
    pension = await account("Pension", "investment", "0");
    interest = (await createCategory(actor, { name: "Interest", kind: "expense" })).id;
    salary = (await createCategory(actor, { name: "Salary", kind: "income" })).id;
  });

  it("counts the interest of a loan payment and not its principal", async () => {
    await recur("Mortgage payment", payment());
    expect(await month()).toMatchObject({ expectedSpending: "1625", expectedIncome: "0" });
  });

  it("counts pay in full where a contribution comes out of it", async () => {
    await recur("Pay", {
      type: "deposit",
      toAccountId: checking,
      payee: "Employer",
      amount: "2000",
      legs: [
        { categoryId: salary, amount: "2300" },
        { accountId: pension, amount: "-300" },
      ],
    });
    expect(await month()).toMatchObject({ expectedSpending: "0", expectedIncome: "2300" });
  });

  it("counts one with nothing but accounts in it nowhere, as it does a transfer", async () => {
    await recur("Put away", {
      type: "withdrawal",
      fromAccountId: checking,
      payee: "Standing order",
      amount: "130",
      legs: [
        { accountId: mortgage, amount: "70" },
        { accountId: pension, amount: "60" },
      ],
    });
    expect(await month()).toMatchObject({
      expectedSpending: "0",
      expectedIncome: "0",
      occurrences: 0,
    });
  });

  it("counts a payment typed ahead once, beside the schedule for it", async () => {
    await recur("Mortgage payment", payment());
    await createTransaction(
      actor,
      { ...payment(), date: nextMonth } as unknown as Parameters<typeof createTransaction>[1],
      randomUUID(),
    );
    expect(await month()).toMatchObject({
      expectedSpending: "1625",
      occurrences: 0,
      datedEntries: 1,
    });
  });

  it("counts a schedule for the loan's own line with the payment that holds it", async () => {
    // Somebody who scheduled both sides: what leaves checking, and what arrives.
    await recur("Principal", {
      type: "deposit",
      toAccountId: mortgage,
      payee: "Home Loan Servicing",
      amount: "271.20",
      categoryId: salary,
    });
    await recur("Paid from checking", { ...payment(), legs: undefined, categoryId: interest });
    expect(await month()).toMatchObject({ expectedSpending: "1896.2", expectedIncome: "271.2" });
    await createTransaction(
      actor,
      { ...payment(), date: nextMonth } as unknown as Parameters<typeof createTransaction>[1],
      randomUUID(),
    );
    // One entry stands for both, each for its own side of it.
    expect(await month()).toMatchObject({
      expectedSpending: "1625",
      expectedIncome: "0",
      occurrences: 0,
    });
  });
});
