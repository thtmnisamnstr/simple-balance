import { expect } from "vitest";
import type { Actor } from "../../../src/shared/domain.js";
import { getDb } from "../../../src/server/db/client.js";
import { user } from "../../../src/server/db/schema.js";
import { createAccount } from "../../../src/server/services/accounts.js";
import {
  createBudgetPlan,
  getBudgetReport,
  setBudgetEntry,
} from "../../../src/server/services/budgets.js";
import { createCategory, updateCategory } from "../../../src/server/services/categories.js";
import { createCategoryGroup } from "../../../src/server/services/category-groups.js";
import { setPreferences } from "../../../src/server/services/preferences.js";
import { createRecurrence } from "../../../src/server/services/recurrences.js";
import { createTransaction } from "../../../src/server/services/transactions.js";

/**
 * Books of one person's own, for the budget suites that hold the clock still.
 *
 * Each test opens a new set, so no figure holds another test's money and no
 * test has to run after another.
 */
let counter = 0;
export const nextKey = () => `budget-books-${String((counter += 1)).padStart(8, "0")}`;

export async function openBooks(preferences: Record<string, unknown> = {}) {
  const id = `budget-books-${(counter += 1)}`;
  const actor: Actor = { userId: id, source: "web" };
  await getDb()
    .insert(user)
    .values({ id, name: "Books", email: `${id}@example.test`, emailVerified: true });
  await setPreferences(actor, { timezone: "UTC", defaultCurrency: "USD", ...preferences });
  const open = (name: string, currency = "USD") =>
    createAccount(actor, {
      name,
      type: "checking",
      currency,
      openingDate: "2020-01-01",
      openingBalance: "0",
      idempotencyKey: nextKey(),
    });
  const checking = await open("Checking");
  const category = (name: string, kind: "income" | "expense" | "both" = "expense") =>
    createCategory(actor, { name, kind });
  const spend = (
    date: string,
    amount: string,
    categoryId?: string,
    { payee = "Shop", accountId = checking.id }: { payee?: string; accountId?: string } = {},
  ) =>
    createTransaction(
      actor,
      {
        type: "withdrawal",
        fromAccountId: accountId,
        date,
        amount,
        payee,
        categoryId,
        description: null,
      },
      nextKey(),
    );
  /** Money coming in: income, or a refund where the category is one that is spent on. */
  const receive = (date: string, amount: string, categoryId?: string, payee = "Shop") =>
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
    rest: Record<string, unknown> = {},
  ) =>
    createBudgetPlan(actor, {
      ...target,
      currency: "USD",
      periodUnit: "month",
      amount,
      activeFrom: "2026-01-01",
      ...rest,
    });
  /** An amount for one period alone. */
  const only = (
    target: { categoryId: string } | { groupId: string },
    periodStart: string,
    amount: string,
    rest: Record<string, unknown> = {},
  ) =>
    setBudgetEntry(actor, {
      ...target,
      currency: "USD",
      periodUnit: "month",
      periodStart,
      amount,
      ...rest,
    });
  /** One recurring transaction, by the month: a payment out of Checking unless its shape says otherwise. */
  const recur = (
    payee: string,
    anchorDate: string,
    shape: Record<string, unknown>,
    schedule: Record<string, unknown> = {},
  ) =>
    createRecurrence(actor, {
      name: payee,
      schedule: { frequency: "monthly", interval: 1, anchorDate, ...schedule },
      shape: {
        payee,
        ...(shape.type === "deposit"
          ? { toAccountId: checking.id }
          : { type: "withdrawal", fromAccountId: checking.id }),
        ...shape,
      },
    });
  /** What the report says each budget was allowed, by name, month by month. */
  const limits = async (name: string, start: string, end: string) => {
    const report = await getBudgetReport(actor, { start, end });
    return report.periods
      .filter(({ currency }) => currency === "USD")
      .map((period) => ({
        month: period.periodStart.slice(0, 7),
        limit:
          period.rows.find(({ category: row }) => row === name)?.limit ??
          period.groups.find(({ name: row }) => row === name)?.limit ??
          null,
      }))
      .sort((left, right) => left.month.localeCompare(right.month))
      .map(({ month, limit }) => `${month} ${limit ?? "none"}`);
  };
  return {
    actor,
    checking,
    open,
    category,
    spend,
    receive,
    group,
    budget,
    only,
    recur,
    limits,
  };
}

export type Books = Awaited<ReturnType<typeof openBooks>>;

/** Whether a view says exactly what its tool declares, so an agent is told every field. */
export function expectDeclared<T>(schema: { parse: (value: unknown) => unknown }, view: T): T {
  // Through JSON, because that is how it leaves, and a `Date` is not a string.
  const sent: unknown = JSON.parse(JSON.stringify(view));
  expect(schema.parse(sent)).toEqual(sent);
  return view;
}
