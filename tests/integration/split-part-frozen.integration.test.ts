/**
 * Billing on, for this file only: see `account-limit.integration.test.ts` for
 * why this is at module scope and restored afterward.
 */
const billingEnvironment = {
  SB_BILLING_ENABLED: "true",
  STRIPE_SECRET_KEY: "sk_test_split_frozen",
  STRIPE_PUBLISHABLE_KEY: "pk_test_split_frozen",
  STRIPE_WEBHOOK_SECRET: "whsec_split_frozen",
  STRIPE_PRICE_MONTHLY_ID: "price_monthly",
  STRIPE_PRICE_YEARLY_ID: "price_yearly",
} as const;
const originalEnvironment = Object.fromEntries(
  Object.keys(billingEnvironment).map((key) => [key, process.env[key]]),
);
Object.assign(process.env, billingEnvironment);

import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { Actor } from "../../src/shared/domain.js";
import { getDb } from "../../src/server/db/client.js";
import { billingOverrides, user } from "../../src/server/db/schema.js";
import {
  createAccount,
  getAccount,
  listAccounts,
  setAccountArchived,
  updateAccount,
} from "../../src/server/services/accounts.js";
import { createCategory, mergeCategories } from "../../src/server/services/categories.js";
import { mergePayees } from "../../src/server/services/payees.js";
import { getLoan } from "../../src/server/services/loans.js";
import { repairMispostedEntries } from "../../src/server/services/posting-repairs.js";
import { commitStages, createStage, getStage } from "../../src/server/services/staging.js";
import {
  bulkDeleteTransactions,
  bulkEditTransactions,
  createTransaction,
  getBulkTransactionSelection,
  getTransaction,
  setTransactionDeleted,
  updateTransaction,
} from "../../src/server/services/transactions.js";
import { scratchDatabase } from "./support/scratch-database.js";
import { partsTakenOutBy022, writtenBy022 } from "./support/written-by-0-2-2.js";

const integration = describe.skipIf(!process.env.TEST_DATABASE_URL);
const database = scratchDatabase("split_part_frozen");

/**
 * A payment whose principal is on a frozen loan. The account it is on is in use
 * and nothing in the request names the loan, so each of these has to find it
 * through the part.
 */
let actor: Actor;
let checking: string;
let mortgage: string;
let interest: Awaited<ReturnType<typeof createCategory>>;
let payment: Awaited<ReturnType<typeof createTransaction>>;

type Draft = Parameters<typeof createTransaction>[1];

const paid = async (expiresAt: Date | null) => {
  await getDb().delete(billingOverrides).where(eq(billingOverrides.userId, actor.userId));
  if (!expiresAt) return;
  await getDb().insert(billingOverrides).values({
    userId: actor.userId,
    plan: "plus",
    expiresAt,
    reason: "split fixture",
    operator: "test",
  });
};
const thaw = () => paid(new Date("2099-01-01"));

const open = async (name: string, type = "checking", openingBalance = "5000") =>
  (
    await createAccount(actor, {
      name,
      type,
      currency: "USD",
      openingDate: "2026-01-01",
      openingBalance,
    } as Parameters<typeof createAccount>[1])
  ).id;

const draft = (extra: Record<string, unknown> = {}) =>
  ({
    type: "withdrawal",
    date: "2026-03-01",
    payee: "Home Loan Servicing",
    fromAccountId: checking,
    amount: "1896.20",
    legs: [
      { accountId: mortgage, amount: "271.20" },
      { categoryId: interest.id, amount: "1625.00" },
    ],
    ...extra,
  }) as unknown as Draft;

const refused = (work: Promise<unknown>) => expect(work).rejects.toThrow(/"Mortgage" is frozen/);

integration("a part of a split on a frozen account", () => {
  beforeAll(database.create, 60_000);
  afterAll(async () => {
    await database.drop();
    for (const [key, value] of Object.entries(originalEnvironment)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  beforeEach(async () => {
    const id = randomUUID();
    await getDb()
      .insert(user)
      .values({ id, name: id, email: `${id}@example.com`, emailVerified: true });
    actor = { userId: id, source: "web" };
    await thaw();
    checking = await open("Checking");
    await open("Second");
    await open("Third");
    mortgage = await open("Mortgage", "loan", "-300000");
    interest = await createCategory(actor, { name: "Interest", kind: "expense" });
    payment = await createTransaction(actor, draft(), randomUUID());
    await paid(null);
    const frozen = (await listAccounts(actor)).filter((account) => account.frozen);
    expect(frozen.map(({ name }) => name)).toEqual(["Mortgage"]);
  });

  it("cannot be written, changed, taken off, deleted or brought back", async () => {
    await refused(createTransaction(actor, draft({ date: "2026-04-01" }), randomUUID()));
    const edit = (changed: Draft) =>
      updateTransaction(actor, payment.id, { expectedVersion: payment.version, draft: changed });
    const legs = payment.legs.map(({ id, accountId, categoryId, amount }) => ({
      id,
      amount,
      ...(accountId ? { accountId } : { categoryId }),
    }));
    await refused(edit(draft({ legs, notes: "A note" })));
    await refused(edit(draft({ legs: undefined, categoryId: interest.id })));
    await refused(setTransactionDeleted(actor, payment.id, payment.version, true));

    await thaw();
    const gone = await setTransactionDeleted(actor, payment.id, payment.version, true);
    await paid(null);
    await refused(setTransactionDeleted(actor, payment.id, gone.version, false));
  });

  it("holds nothing back once 0.2.2 has taken that part out", async () => {
    await thaw();
    const { id } = await createTransaction(
      actor,
      draft({
        date: "2026-05-01",
        legs: [
          { accountId: mortgage, amount: "271.20" },
          { categoryId: interest.id, amount: "1025.00" },
          { categoryId: interest.id, amount: "600.00" },
        ],
      }),
      randomUUID(),
    );
    await paid(null);
    await partsTakenOutBy022(actor, id, interest.id);
    const { version } = await getTransaction(actor, id);
    const items = [{ id, expectedVersion: version }];
    expect(
      await getBulkTransactionSelection(actor, { filter: { payee: "Home Loan Servicing" } }),
    ).toMatchObject({ count: 2, frozenCount: 1 });
    await bulkEditTransactions(actor, {
      selection: { mode: "ids", items },
      patch: { payee: "Somebody else" },
      idempotencyKey: randomUUID(),
    } as Parameters<typeof bulkEditTransactions>[1]);
    expect(await getTransaction(actor, id)).toMatchObject({ payee: "Somebody else" });
  });

  it("is found by a mass edit, a mass delete and a merge that name no account", async () => {
    const selection = {
      mode: "ids" as const,
      items: [{ id: payment.id, expectedVersion: payment.version }],
    };
    await refused(
      bulkDeleteTransactions(actor, { selection, idempotencyKey: randomUUID() } as Parameters<
        typeof bulkDeleteTransactions
      >[1]),
    );
    await refused(
      bulkEditTransactions(actor, {
        selection,
        patch: { payee: "Somebody else" },
        idempotencyKey: randomUUID(),
      } as Parameters<typeof bulkEditTransactions>[1]),
    );
    expect(await getBulkTransactionSelection(actor, { filter: {} })).toMatchObject({
      count: 1,
      frozenCount: 1,
      frozenAccounts: [{ name: "Mortgage" }],
    });
    const other = await createCategory(actor, { name: "Loan interest", kind: "expense" });
    await refused(
      mergeCategories(actor, {
        sourceCategoryIds: [interest.id],
        targetCategoryId: other.id,
        expectedVersions: { [interest.id]: interest.version },
        targetExpectedVersion: other.version,
      }),
    );
    await createTransaction(
      actor,
      draft({ payee: "Lender", legs: undefined, categoryId: interest.id }),
      randomUUID(),
    );
    await refused(
      mergePayees(actor, {
        sourcePayees: ["Home Loan Servicing"],
        targetPayee: "Lender",
        idempotencyKey: randomUUID(),
      } as Parameters<typeof mergePayees>[1]),
    );
    expect(await getTransaction(actor, payment.id)).toMatchObject({ version: payment.version });
  });

  it("holds a waiting row until the loan is back in use", async () => {
    const staged = await createStage(actor, {
      draft: draft({ date: "2026-04-01" }),
      idempotencyKey: randomUUID(),
    } as Parameters<typeof createStage>[1]);
    expect(staged.validationIssues).toEqual([
      { field: "draft", message: expect.stringMatching(/"Mortgage" is frozen/) },
    ]);
    const commit = async () => {
      const row = await getStage(actor, staged.id);
      return commitStages(actor, {
        stagedIds: [row.id],
        expectedVersions: { [row.id]: row.version },
        idempotencyKey: randomUUID(),
      });
    };
    await refused(commit());
    await thaw();
    await expect(commit()).resolves.toMatchObject({
      committed: [{ stagedId: staged.id }],
    });
  });

  /**
   * A frozen account is read like any other, so a figure an older server left
   * wrong on one is wrong on every page, and nobody has to unfreeze it to have
   * the server put its own mistake right.
   */
  it("is put back where an older server took it from, frozen or not", async () => {
    await writtenBy022(actor, payment.id);
    expect(await getAccount(actor, mortgage)).toMatchObject({ balance: "-300000" });
    expect(await repairMispostedEntries()).toMatchObject({ repaired: 1, failed: 0 });
    expect(await getAccount(actor, mortgage)).toMatchObject({
      balance: "-299728.8",
      frozen: true,
    });
  });

  it("still says when the loan ends, keeps its terms, and can be put away", async () => {
    expect(await getLoan(actor, mortgage, {})).toMatchObject({ owed: "299728.8" });
    const loan = (await listAccounts(actor)).find(({ id }) => id === mortgage)!;
    await refused(
      updateAccount(actor, mortgage, {
        expectedVersion: loan.version,
        interestRate: "6.5",
      } as Parameters<typeof updateAccount>[2]),
    );
    await setAccountArchived(actor, mortgage, loan.version, true);
    expect(await getAccount(actor, mortgage)).toMatchObject({ balance: "0" });
  });
});
