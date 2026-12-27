import { and, eq, inArray, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Actor } from "../../src/shared/domain.js";
import { getDb } from "../../src/server/db/client.js";
import { ledgerAccounts, postings, user } from "../../src/server/db/schema.js";
import { createAccount } from "../../src/server/services/accounts.js";
import {
  createCategory,
  getCategory,
  mergeCategories,
  updateCategory,
} from "../../src/server/services/categories.js";
import { mergePayees } from "../../src/server/services/payees.js";
import {
  bulkEditTransactions,
  createTransaction,
  getTransaction,
  setTransactionDeleted,
  updateTransaction,
} from "../../src/server/services/transactions.js";
import { scratchDatabase } from "./support/scratch-database.js";

const integration = describe.skipIf(!process.env.TEST_DATABASE_URL);
const database = scratchDatabase("refundside");
const actor: Actor = { userId: "refund-side", source: "web" };

/**
 * An entry stays on the side of the books it is on until somebody recategorizes
 * it. A category widened to cover both directions agrees with whichever one it
 * is asked about, so everything here widens the category first and then does
 * something that is not a recategorization.
 */
integration("which side an entry is on", () => {
  let accountId: string;
  let keys = 0;
  const key = () => `refund-side-${(keys += 1)}`;

  /** What each counter-account holds of one entry, the settled ones left out. */
  const sides = async (transactionId: string) => {
    const rows = await getDb()
      .select({ kind: ledgerAccounts.systemKind, total: sql<string>`sum(${postings.amount})` })
      .from(postings)
      .innerJoin(
        ledgerAccounts,
        and(eq(ledgerAccounts.userId, postings.userId), eq(ledgerAccounts.id, postings.accountId)),
      )
      .where(
        and(
          eq(postings.userId, actor.userId),
          eq(postings.transactionId, transactionId),
          inArray(ledgerAccounts.systemKind, ["income", "expense"]),
        ),
      )
      .groupBy(ledgerAccounts.systemKind);
    return Object.fromEntries(
      rows.filter((row) => Number(row.total) !== 0).map((row) => [row.kind, Number(row.total)]),
    );
  };

  const refundIn = async (name: string) => {
    const category = await createCategory(actor, { name, kind: "expense" });
    const refund = await createTransaction(
      actor,
      {
        type: "deposit",
        date: "2026-03-04",
        payee: `Refund ${name}`,
        description: null,
        toAccountId: accountId,
        amount: "40.00",
        categoryId: category.id,
      },
      key(),
    );
    expect(await sides(refund.id)).toEqual({ expense: -40 });
    return { category, refund };
  };
  const widen = (category: { id: string; version: number }) =>
    updateCategory(actor, category.id, { kind: "both", expectedVersion: category.version });
  const draftOf = async (id: string) => {
    const entry = await getTransaction(actor, id);
    return {
      version: entry.version,
      draft: {
        type: "deposit" as const,
        date: entry.date,
        payee: entry.payee,
        toAccountId: accountId,
        amount: "40.00",
        categoryId: entry.categoryId,
      },
    };
  };

  beforeAll(async () => {
    await database.create();
    await getDb().insert(user).values({
      id: actor.userId,
      name: "Refund side",
      email: "refund-side@example.com",
      emailVerified: true,
    });
    accountId = (
      await createAccount(actor, {
        name: "Checking",
        type: "checking",
        currency: "USD",
        openingDate: "2026-01-01",
        openingBalance: "0",
      })
    ).id;
  });
  afterAll(() => database.drop());

  it("is kept when the notes of a refund are corrected after the category is widened", async () => {
    const { category, refund } = await refundIn("Shoes");
    await widen(category);
    const { version, draft } = await draftOf(refund.id);
    await updateTransaction(actor, refund.id, {
      draft: { ...draft, notes: "Wrong size" },
      expectedVersion: version,
    });
    expect(await sides(refund.id)).toEqual({ expense: -40 });
  });

  it("is kept when the amount changes, and the difference goes to the same side", async () => {
    const { category, refund } = await refundIn("Books");
    await widen(category);
    const { version, draft } = await draftOf(refund.id);
    await updateTransaction(actor, refund.id, {
      draft: { ...draft, amount: "25.00" },
      expectedVersion: version,
    });
    expect(await sides(refund.id)).toEqual({ expense: -25 });
  });

  it("is kept through a mass edit that names no category and no type", async () => {
    const { category, refund } = await refundIn("Garden");
    await widen(category);
    await bulkEditTransactions(actor, {
      selection: {
        mode: "ids",
        items: [{ id: refund.id, expectedVersion: refund.version }],
      },
      patch: { date: "2026-03-09" },
      idempotencyKey: key(),
    });
    expect(await sides(refund.id)).toEqual({ expense: -40 });
  });

  it("is what a deleted entry comes back on", async () => {
    const { category, refund } = await refundIn("Tools");
    const deleted = await setTransactionDeleted(actor, refund.id, refund.version, true);
    expect(await sides(refund.id)).toEqual({});
    await widen(category);
    await setTransactionDeleted(actor, refund.id, deleted.version, false);
    expect(await sides(refund.id)).toEqual({ expense: -40 });
  });

  it("is kept through whatever a deleted entry has changed but its labels", async () => {
    const restored = async (
      name: string,
      change: (refund: { id: string; version: number }) => Promise<unknown>,
    ) => {
      const { category, refund } = await refundIn(name);
      await widen(category);
      const deleted = await setTransactionDeleted(actor, refund.id, refund.version, true);
      await change(deleted);
      const { version } = await draftOf(refund.id);
      expect(version, `${name} was changed`).toBeGreaterThan(deleted.version);
      await setTransactionDeleted(actor, refund.id, version, false);
      return sides(refund.id);
    };
    expect(
      await restored("Notes", async ({ id, version }) => {
        const { draft } = await draftOf(id);
        await updateTransaction(actor, id, {
          draft: { ...draft, notes: "Wrong size" },
          expectedVersion: version,
        });
      }),
    ).toEqual({ expense: -40 });
    expect(
      await restored("Dates", ({ id, version }) =>
        bulkEditTransactions(actor, {
          selection: { mode: "ids", items: [{ id, expectedVersion: version }] },
          patch: { date: "2026-03-08" },
          idempotencyKey: key(),
        }),
      ),
    ).toEqual({ expense: -40 });
    // Merged into a payee another entry already names.
    await createTransaction(
      actor,
      {
        type: "withdrawal",
        date: "2026-03-07",
        payee: "The shop",
        description: null,
        fromAccountId: accountId,
        amount: "1.00",
      },
      key(),
    );
    expect(
      await restored("Names", () =>
        mergePayees(actor, {
          sourcePayees: ["Refund Names"],
          targetPayee: "The shop",
          idempotencyKey: key(),
        }),
      ),
    ).toEqual({ expense: -40 });
    // A live entry keeps its side through a category merge, and so does this.
    const target = await createCategory(actor, { name: "Merged into", kind: "both" });
    expect(
      await restored("Merged", async ({ id }) => {
        const { draft } = await draftOf(id);
        const source = await getCategory(actor, draft.categoryId!);
        await mergeCategories(actor, {
          sourceCategoryIds: [source.id],
          targetCategoryId: target.id,
          expectedVersions: { [source.id]: source.version },
          targetExpectedVersion: target.version,
          idempotencyKey: key(),
        });
      }),
    ).toEqual({ expense: -40 });
  });

  it("is decided by the category an entry was given while it was deleted", async () => {
    const { refund } = await refundIn("Music");
    const other = await createCategory(actor, { name: "Both ways", kind: "both" });
    const deleted = await setTransactionDeleted(actor, refund.id, refund.version, true);
    const { draft } = await draftOf(refund.id);
    const relabeled = await updateTransaction(actor, refund.id, {
      draft: { ...draft, categoryId: other.id },
      expectedVersion: deleted.version,
    });
    await setTransactionDeleted(actor, refund.id, relabeled.version, false);
    expect(await sides(refund.id)).toEqual({ income: -40 });
  });

  it("is decided again when the category is changed, or the direction is", async () => {
    const { category, refund } = await refundIn("Travel");
    await widen(category);
    const other = await createCategory(actor, { name: "Either way", kind: "both" });
    const { version, draft } = await draftOf(refund.id);
    const moved = await updateTransaction(actor, refund.id, {
      draft: { ...draft, categoryId: other.id },
      expectedVersion: version,
    });
    expect(await sides(refund.id)).toEqual({ income: -40 });
    const { toAccountId, ...rest } = draft;
    await updateTransaction(actor, refund.id, {
      draft: { ...rest, type: "withdrawal", fromAccountId: toAccountId, categoryId: other.id },
      expectedVersion: moved.version,
    });
    expect(await sides(refund.id)).toEqual({ expense: 40 });
  });

  it("does not stop a category being put back after it was widened", async () => {
    const { category, refund } = await refundIn("Kitchen");
    const widened = await widen(category);
    const back = await updateCategory(actor, category.id, {
      kind: "expense",
      expectedVersion: widened.version,
    });
    expect(back.kind).toBe("expense");
    expect(await sides(refund.id)).toEqual({ expense: -40 });
  });

  it("does not stop a category made with the wrong kind being corrected", async () => {
    const category = await createCategory(actor, { name: "Wrong kind", kind: "income" });
    const draft = {
      type: "withdrawal" as const,
      date: "2026-03-06",
      payee: "Shop",
      description: null,
      fromAccountId: accountId,
      amount: "12.00",
      categoryId: category.id,
    };
    const bought = await createTransaction(actor, draft, key());
    expect(await sides(bought.id)).toEqual({ income: 12 });
    const corrected = await updateCategory(actor, category.id, {
      kind: "expense",
      expectedVersion: category.version,
    });
    expect(corrected.kind).toBe("expense");
    // And the entry goes where the category says the next time it is written.
    await updateTransaction(actor, bought.id, {
      draft: { ...draft, notes: "Lunch" },
      expectedVersion: bought.version,
    });
    expect(await sides(bought.id)).toEqual({ expense: 12 });
  });

  it("still refuses to narrow a category away from income filed under it", async () => {
    const category = await createCategory(actor, { name: "Side work", kind: "both" });
    const paid = await createTransaction(
      actor,
      {
        type: "deposit",
        date: "2026-03-05",
        payee: "Client",
        description: null,
        toAccountId: accountId,
        amount: "300",
        categoryId: category.id,
      },
      key(),
    );
    expect(await sides(paid.id)).toEqual({ income: -300 });
    const narrow = () =>
      updateCategory(actor, category.id, { kind: "expense", expectedVersion: category.version });
    await expect(narrow()).rejects.toThrow(/applicability conflicts/);
    // Deleting it does not clear the way: restoring it would file it as a refund.
    await setTransactionDeleted(actor, paid.id, paid.version, true);
    await expect(narrow()).rejects.toThrow(/applicability conflicts/);
  });
});
