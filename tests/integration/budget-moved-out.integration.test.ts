import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { Actor } from "../../src/shared/domain.js";
import { getDb } from "../../src/server/db/client.js";
import { user } from "../../src/server/db/schema.js";
import { createAccount } from "../../src/server/services/accounts.js";
import { createBudgetPlan, getBudgetReport } from "../../src/server/services/budgets.js";
import { createCategory } from "../../src/server/services/categories.js";
import {
  createTransaction,
  setTransactionDeleted,
  updateTransaction,
} from "../../src/server/services/transactions.js";
import { scratchDatabase } from "./support/scratch-database.js";

const integration = describe.skipIf(!process.env.TEST_DATABASE_URL);
const database = scratchDatabase("budget_moved_out");

/** Checking is what the budget is about; the loan, the pension and the euros are left out of it. */
let actor: Actor;
const accounts: Record<string, string> = {};
let interest: string;

type Draft = Parameters<typeof createTransaction>[1];
const enter = (draft: Record<string, unknown>) =>
  createTransaction(actor, { payee: randomUUID(), ...draft } as unknown as Draft, randomUUID());
const move = (from: string, to: string, date: string, sourceAmount: string, more = {}) =>
  enter({
    type: "transfer",
    fromAccountId: accounts[from],
    toAccountId: accounts[to],
    date,
    sourceAmount,
    ...more,
  });
const report = async () => {
  const { periods } = await getBudgetReport(actor, {
    start: "2026-03-01",
    end: "2026-05-31",
    periodUnit: "month",
  });
  return Object.fromEntries(
    periods.map((period) => [`${period.currency} ${period.periodStart.slice(5, 7)}`, period]),
  );
};

integration("what moved out of the budget", () => {
  beforeAll(async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-05-15T12:00:00Z"));
    await database.create();
  });
  afterAll(async () => {
    vi.useRealTimers();
    await database.drop();
  });
  beforeEach(async () => {
    const id = randomUUID();
    await getDb()
      .insert(user)
      .values({ id, name: id, email: `${id}@example.com`, emailVerified: true });
    actor = { userId: id, source: "web" };
    for (const [name, type, currency, inBudget] of [
      ["Checking", "checking", "USD", true],
      ["Savings", "savings", "USD", true],
      ["Mortgage", "loan", "USD", false],
      ["Pension", "investment", "USD", false],
      ["Euros", "checking", "EUR", false],
    ] as const) {
      accounts[name] = (
        await createAccount(actor, {
          name,
          type,
          currency,
          inBudget,
          openingDate: "2026-01-01",
          openingBalance: "5000",
        } as Parameters<typeof createAccount>[1])
      ).id;
    }
    interest = (await createCategory(actor, { name: "Interest", kind: "expense" })).id;
    for (const currency of ["USD", "EUR"]) {
      await createBudgetPlan(actor, {
        categoryId: interest,
        currency,
        periodUnit: "month",
        amount: "2000",
        activeFrom: "2026-03-01",
        rollover: currency === "USD",
      });
    }
  });

  it("is what transfers and parts of splits took across, month by month and by currency", async () => {
    const payment = await enter({
      type: "withdrawal",
      fromAccountId: accounts.Checking,
      date: "2026-03-01",
      amount: "1896.20",
      legs: [
        { accountId: accounts.Mortgage, amount: "271.20" },
        { categoryId: interest, amount: "1625" },
      ],
    });
    await move("Checking", "Pension", "2026-03-31", "100");
    // Between two accounts in the budget, and between two left out of it.
    await move("Checking", "Savings", "2026-03-10", "40");
    await move("Pension", "Mortgage", "2026-03-10", "50");
    // Back again, some of it as a part of something landing outside.
    await move("Pension", "Checking", "2026-04-02", "30");
    await enter({
      type: "withdrawal",
      fromAccountId: accounts.Pension,
      date: "2026-04-03",
      amount: "25",
      legs: [
        { accountId: accounts.Checking, amount: "20" },
        { categoryId: interest, amount: "5" },
      ],
    });
    // Counted in the currency the budget lost, and not in the one that arrived.
    await move("Checking", "Euros", "2026-05-02", "110", { destinationAmount: "100" });
    // Not moved yet.
    await move("Checking", "Pension", "2026-05-20", "999");

    const shown = await report();
    expect(Object.keys(shown)).toHaveLength(6);
    expect(shown["USD 03"]).toMatchObject({ movedOut: "371.2", spent: "1625" });
    expect(shown["USD 04"]).toMatchObject({ movedOut: "-50", spent: "5" });
    expect(shown["USD 05"]).toMatchObject({ movedOut: "110" });
    for (const month of ["03", "04", "05"]) expect(shown[`EUR ${month}`]!.movedOut).toBe("0");

    // What was held, less what was spent and what moved out, is what is held.
    expect(shown["USD 03"]!.perimeter).toBe("8003.8");

    // An entry moved to another day and account leaves nothing behind it.
    const changed = await updateTransaction(actor, payment.id, {
      expectedVersion: payment.version,
      draft: {
        type: "withdrawal",
        fromAccountId: accounts.Savings,
        date: "2026-04-30",
        payee: "Lender",
        amount: "1896.20",
        legs: [
          { accountId: accounts.Mortgage, amount: "272.67" },
          { categoryId: interest, amount: "1623.53" },
        ],
      },
    } as unknown as Parameters<typeof updateTransaction>[2]);
    const after = await report();
    expect(after["USD 03"]!.movedOut).toBe("100");
    expect(after["USD 04"]!.movedOut).toBe("222.67");
    await setTransactionDeleted(actor, changed.id, changed.version, true);
    expect((await report())["USD 04"]!.movedOut).toBe("-50");
  });
});
