import { and, eq, sql } from "drizzle-orm";
import { Client as PgClient } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Actor } from "../../src/shared/domain.js";
import { getDb } from "../../src/server/db/client.js";
import { runMigrations } from "../../src/server/db/migrate.js";
import { dropScratchDatabase } from "./support/scratch-database.js";
import { auditEvents, transactionTemplates, user } from "../../src/server/db/schema.js";
import { createAccount } from "../../src/server/services/accounts.js";
import { createCategory } from "../../src/server/services/categories.js";
import {
  bulkDeleteTransactionTemplates,
  bulkEditTransactionTemplates,
  createTransactionTemplate,
  deleteTransactionTemplate,
  getTransactionTemplate,
  listTransactionTemplates,
  updateTransactionTemplate,
} from "../../src/server/services/transaction-templates.js";
import {
  bulkEditStages,
  commitStages,
  createStage,
  listStages,
  updateStage,
} from "../../src/server/services/staging.js";
import {
  bulkEditTransactions,
  createTransaction,
  getTransaction,
  setTransactionDeleted,
  updateTransaction,
} from "../../src/server/services/transactions.js";
import { getIdentity } from "../../src/server/services/identity.js";
import {
  getPreferences,
  preferencePatchSchema,
  setPreferences,
} from "../../src/server/services/preferences.js";

/**
 * Removes an account the way a restored backup or a hand-run tidy-up leaves
 * one: gone from the table with a template's jsonb draft still naming it.
 * deleteAccount refuses this on purpose, and the point of these two cases is
 * what the template does when the reference no longer resolves anyway.
 */
async function orphanAccount(id: string) {
  const db = getDb();
  await db.execute(
    sql`delete from posting where account_id = ${id}::uuid
      or opening_account_id = ${id}::uuid
      or closing_account_id = ${id}::uuid`,
  );
  await db.execute(sql`delete from ledger_account where id = ${id}::uuid`);
}

const connection = process.env.TEST_DATABASE_URL;
const integration = describe.skipIf(!connection);
const databaseName = `simple_balance_templates_${process.pid}_${Date.now()}`;
const owner: Actor = { userId: "template-owner", source: "web" };
const stranger: Actor = { userId: "template-stranger", source: "web" };
const originalDatabaseUrl = process.env.DATABASE_URL;

let adminClient: PgClient;
let checkingId: string;
let savingsId: string;
let groceriesId: string;
let strangerAccountId: string;

const withdrawal = (extra: Record<string, unknown> = {}) => ({
  type: "withdrawal" as const,
  ...extra,
});

integration("saving a transaction as a template", () => {
  beforeAll(async () => {
    adminClient = new PgClient({ connectionString: connection });
    await adminClient.connect();
    await adminClient.query(`create database "${databaseName}"`);
    const databaseUrl = new URL(connection!);
    databaseUrl.pathname = `/${databaseName}`;
    process.env.DATABASE_URL = databaseUrl.toString();
    await runMigrations();

    await getDb()
      .insert(user)
      .values([
        {
          id: owner.userId,
          name: "Template Owner",
          email: "template-owner@example.com",
          emailVerified: true,
        },
        {
          id: stranger.userId,
          name: "Stranger",
          email: "template-stranger@example.com",
          emailVerified: true,
        },
      ]);
    const opening = {
      type: "checking" as const,
      currency: "USD",
      openingDate: "2026-01-01",
      openingBalance: "1000",
    };
    checkingId = (await createAccount(owner, { ...opening, name: "Checking" })).id;
    savingsId = (
      await createAccount(owner, {
        ...opening,
        name: "Savings",
        type: "savings",
        openingBalance: "0",
      })
    ).id;
    strangerAccountId = (await createAccount(stranger, { ...opening, name: "Theirs" })).id;
    groceriesId = (await createCategory(owner, { name: "Groceries", kind: "expense" })).id;
  });

  afterAll(async () => {
    await dropScratchDatabase({
      admin: adminClient,
      name: databaseName,
      previousDatabaseUrl: originalDatabaseUrl,
    });
  });

  it("keeps the fields it was given and nothing else", async () => {
    const created = await createTransactionTemplate(owner, {
      name: "Weekly shop",
      draft: withdrawal({
        payee: "Corner Shop",
        fromAccountId: checkingId,
        categoryId: groceriesId,
        amount: "42.50",
      }),
    });
    expect(created.name).toBe("Weekly shop");
    expect(created.version).toBe(1);
    expect(created.draft).toEqual({
      type: "withdrawal",
      payee: "Corner Shop",
      fromAccountId: checkingId,
      categoryId: groceriesId,
      amount: "42.50",
    });
    // Nothing it was not given: no date, no notes, no empty strings.
    expect(Object.keys(created.draft).sort()).toEqual([
      "amount",
      "categoryId",
      "fromAccountId",
      "payee",
      "type",
    ]);
  });

  /**
   * The point of the feature: a recurring payee and category whose amount
   * differs every time. A blank field has to come back absent rather than as an
   * empty string, because the form applying it decides what to fill in by
   * asking whether the key is there.
   */
  it("stores a field left blank as absent, not as empty", async () => {
    const created = await createTransactionTemplate(owner, {
      name: "Varying amount",
      draft: withdrawal({
        payee: "Utilities",
        fromAccountId: checkingId,
        amount: "",
        description: "   ",
        notes: "",
      }),
    });
    expect(created.draft).toEqual({
      type: "withdrawal",
      payee: "Utilities",
      fromAccountId: checkingId,
    });
    expect("amount" in created.draft).toBe(false);
  });

  it("accepts a template that names no account at all", async () => {
    const created = await createTransactionTemplate(owner, {
      name: "Just a payee",
      draft: withdrawal({ payee: "Someone" }),
    });
    expect(created.draft).toEqual({ type: "withdrawal", payee: "Someone" });
  });

  /**
   * One key is refused rather than quietly dropped: a bank's import reference
   * would be copied onto every transaction made from the template, so the next
   * real import of that statement row would be swallowed as one already seen.
   * A date and a category name are stored, because each is visible in the form
   * before anything is submitted.
   */
  it("refuses the import reference and nothing else", async () => {
    await expect(
      createTransactionTemplate(owner, {
        name: "Refused externalId",
        draft: withdrawal({ payee: "Somebody", externalId: "bank-reference-12345" }),
      }),
    ).rejects.toThrow();
    expect((await listTransactionTemplates(owner)).map((t) => t.name)).not.toContain(
      "Refused externalId",
    );

    const dated = await createTransactionTemplate(owner, {
      name: "Keeps a date",
      draft: withdrawal({
        payee: "Landlord",
        date: "2026-03-15",
        categoryName: "Rent",
      }),
    });
    expect(dated.draft).toMatchObject({
      date: "2026-03-15",
      categoryName: "Rent",
    });
  });

  it("accepts a template that says nothing but its name", async () => {
    const bare = await createTransactionTemplate(owner, {
      name: "Nothing at all",
      draft: {},
    });
    expect(bare.draft).toEqual({});
    expect(bare.name).toBe("Nothing at all");
  });

  it("refuses an amount that is not money", async () => {
    for (const amount of ["-5.00", "0", "not-money"]) {
      await expect(
        createTransactionTemplate(owner, {
          name: `Bad amount ${amount}`,
          draft: withdrawal({ payee: "Somebody", amount }),
        }),
      ).rejects.toThrow();
    }
  });

  it("refuses a second template whose name differs only by case or spacing", async () => {
    await createTransactionTemplate(owner, {
      name: "Rent",
      draft: withdrawal({ payee: "Landlord", fromAccountId: checkingId }),
    });
    await expect(
      createTransactionTemplate(owner, {
        name: "  rent ",
        draft: withdrawal({ payee: "Landlord" }),
      }),
    ).rejects.toThrow(/already exists/i);
  });

  it("will not hold an account or category belonging to somebody else", async () => {
    await expect(
      createTransactionTemplate(owner, {
        name: "Not mine",
        draft: withdrawal({ payee: "Somebody", fromAccountId: strangerAccountId }),
      }),
    ).rejects.toThrow(/not one of yours/i);

    const theirCategory = await createCategory(stranger, {
      name: "Theirs",
      kind: "expense",
    });
    await expect(
      createTransactionTemplate(owner, {
        name: "Not my category",
        draft: withdrawal({ payee: "Somebody", categoryId: theirCategory.id }),
      }),
    ).rejects.toThrow(/not one of yours/i);
  });

  it("renames and re-edits under an expected version", async () => {
    const created = await createTransactionTemplate(owner, {
      name: "Coffee",
      draft: withdrawal({ payee: "Cafe", fromAccountId: checkingId, amount: "4.00" }),
    });
    const renamed = await updateTransactionTemplate(owner, created.id, {
      name: "Morning coffee",
      expectedVersion: created.version,
    });
    expect(renamed.name).toBe("Morning coffee");
    expect(renamed.version).toBe(2);
    // A name-only change leaves the draft exactly as it was.
    expect(renamed.draft).toEqual(created.draft);

    await expect(
      updateTransactionTemplate(owner, created.id, {
        name: "Too late",
        expectedVersion: created.version,
      }),
    ).rejects.toThrow();

    const reshaped = await updateTransactionTemplate(owner, created.id, {
      draft: withdrawal({ payee: "Cafe", fromAccountId: checkingId }),
      expectedVersion: renamed.version,
    });
    expect("amount" in reshaped.draft).toBe(false);
    expect(reshaped.name).toBe("Morning coffee");
  });

  /**
   * The template holds account and category ids with no foreign key on purpose.
   * A key would cascade, so tidying up an old account would silently take the
   * saved template with it. What the person gets instead is a template that
   * survives, holding a reference the form drops when it no longer resolves.
   */
  it("survives the deletion of the account it names", async () => {
    const spare = await createAccount(owner, {
      name: "Closing soon",
      type: "checking",
      currency: "USD",
      openingDate: "2026-01-01",
      openingBalance: "0",
    });
    const created = await createTransactionTemplate(owner, {
      name: "Names a doomed account",
      draft: withdrawal({ payee: "Somebody", fromAccountId: spare.id }),
    });

    await orphanAccount(spare.id);

    const survivor = await getTransactionTemplate(owner, created.id);
    expect(survivor.draft.fromAccountId).toBe(spare.id);
  });

  it("deletes on request, and refuses a stale delete", async () => {
    const created = await createTransactionTemplate(owner, {
      name: "Short lived",
      draft: withdrawal({ payee: "Somebody" }),
    });
    await expect(
      deleteTransactionTemplate(owner, created.id, created.version + 3),
    ).rejects.toThrow();
    expect(await getTransactionTemplate(owner, created.id)).toBeTruthy();

    expect(await deleteTransactionTemplate(owner, created.id, created.version)).toEqual({
      id: created.id,
      deleted: true,
    });
    await expect(getTransactionTemplate(owner, created.id)).rejects.toThrow(/not found/i);
  });

  /**
   * A template id is provenance with no foreign key, so deleting the template
   * leaves it on the entries made from it — and every edit then re-checked it,
   * found nothing, and refused. The browser sends the stored id back on every
   * save and offers no way to clear it, so such an entry could not be edited,
   * restored or included in a mass edit at all.
   */
  it("leaves an entry from a deleted template editable", async () => {
    const template = await createTransactionTemplate(owner, {
      name: "Retired template",
      draft: withdrawal({ payee: "Bakery", fromAccountId: checkingId }),
    });
    const entry = await createTransaction(
      owner,
      {
        type: "withdrawal",
        date: "2026-03-02",
        payee: "Bakery",
        description: null,
        fromAccountId: checkingId,
        amount: "6.00",
        templateId: template.id,
      },
      "retired-template-entry",
    );
    await deleteTransactionTemplate(owner, template.id, template.version);

    const draft = {
      type: "withdrawal" as const,
      date: "2026-03-02",
      payee: "Corner bakery",
      description: null,
      fromAccountId: checkingId,
      amount: "6.00",
      templateId: template.id,
    };
    const edited = await updateTransaction(owner, entry.id, {
      draft,
      expectedVersion: entry.version,
    });
    expect(edited.templateId).toBe(template.id);

    const moved = await bulkEditTransactions(owner, {
      selection: { mode: "ids", items: [{ id: entry.id, expectedVersion: edited.version }] },
      patch: { date: "2026-03-03" },
      idempotencyKey: "retired-template-bulk",
      dryRun: false,
    });
    expect(moved.updatedCount).toBe(1);

    const current = await getTransaction(owner, entry.id);
    const voided = await setTransactionDeleted(owner, entry.id, current.version, true);
    const restored = await setTransactionDeleted(owner, entry.id, voided.version, false);
    expect(restored.deletedAt).toBeNull();

    // A different id is still checked: only the one already there is kept.
    await expect(
      updateTransaction(owner, entry.id, {
        draft: { ...draft, templateId: crypto.randomUUID() },
        expectedVersion: restored.version,
      }),
    ).rejects.toThrow(/template this entry was made from was not found/);
  });

  /**
   * The same reference one step earlier. A row waiting in the queue named the
   * template it was made from, somebody deleted the template, and the row still
   * read as ready while every commit of it was refused, with nothing in the form
   * to clear the id with.
   */
  it("leaves a waiting row from a deleted template editable and ready to commit", async () => {
    const template = await createTransactionTemplate(owner, {
      name: "Retired while waiting",
      draft: withdrawal({ payee: "Florist", fromAccountId: checkingId }),
    });
    const draft = {
      type: "withdrawal",
      date: "2026-03-04",
      payee: "Florist",
      fromAccountId: checkingId,
      amount: "31.00",
      templateId: template.id,
    };
    const row = await createStage(owner, { draft, idempotencyKey: "retired-while-waiting" });
    await deleteTransactionTemplate(owner, template.id, template.version);

    const edited = await updateStage(owner, row.id, {
      draft: { ...draft, amount: "32.00" },
      expectedVersion: row.version,
    });
    expect(edited.validationIssues).toEqual([]);

    const moved = await bulkEditStages(owner, {
      selection: { mode: "ids", items: [{ id: row.id, expectedVersion: edited.version }] },
      patch: { date: "2026-03-05" },
      idempotencyKey: "retired-while-waiting-bulk",
      dryRun: false,
    });
    expect(moved).toMatchObject({ updatedCount: 1, validCount: 1 });

    const { committed } = (await commitStages(owner, {
      stagedIds: [row.id],
      expectedVersions: { [row.id]: moved.items[0]!.version },
      idempotencyKey: "retired-while-waiting-commit",
    })) as { committed: { transactionId: string }[] };
    const entry = await getTransaction(owner, committed[0]!.transactionId);
    expect(entry).toMatchObject({ templateId: template.id, sourceAmount: "32" });

    // The entry it became is held to the same rule.
    const voided = await setTransactionDeleted(owner, entry.id, entry.version, true);
    const restored = await setTransactionDeleted(owner, entry.id, voided.version, false);
    expect(restored.deletedAt).toBeNull();
  });

  it("never lets a waiting row keep a template that was never this person's", async () => {
    const theirs = await createTransactionTemplate(stranger, {
      name: "Never yours",
      draft: withdrawal({ payee: "Theirs" }),
    });
    // Staged without an amount, so what was wrong first says nothing about the
    // template, and the edit that fixes it is where the question is asked.
    const draft = {
      type: "withdrawal",
      date: "2026-03-06",
      payee: "Trespass",
      fromAccountId: checkingId,
      templateId: theirs.id,
    };
    const row = await createStage(owner, { draft, idempotencyKey: "never-yours-staged" });
    const edited = await updateStage(owner, row.id, {
      draft: { ...draft, amount: "3.00" },
      expectedVersion: row.version,
    });
    expect(edited.validationIssues).toMatchObject([
      { message: "The template this entry was made from was not found." },
    ]);
    await expect(
      commitStages(owner, {
        stagedIds: [row.id],
        expectedVersions: { [row.id]: edited.version },
        idempotencyKey: "never-yours-commit",
      }),
    ).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
  });

  it("cannot see, edit, or delete another tenant's template", async () => {
    const theirs = await createTransactionTemplate(stranger, {
      name: "Theirs alone",
      draft: withdrawal({ payee: "Their payee", fromAccountId: strangerAccountId }),
    });

    expect((await listTransactionTemplates(owner)).map((t) => t.name)).not.toContain(
      "Theirs alone",
    );
    await expect(getTransactionTemplate(owner, theirs.id)).rejects.toThrow(/not found/i);
    await expect(
      updateTransactionTemplate(owner, theirs.id, {
        name: "Stolen",
        expectedVersion: theirs.version,
      }),
    ).rejects.toThrow(/not found/i);
    await expect(deleteTransactionTemplate(owner, theirs.id, theirs.version)).rejects.toThrow(
      /not found/i,
    );

    const stillTheirs = await getDb()
      .select()
      .from(transactionTemplates)
      .where(eq(transactionTemplates.id, theirs.id));
    expect(stillTheirs).toHaveLength(1);
    expect(stillTheirs[0]!.name).toBe("Theirs alone");
  });

  it("lists this tenant's templates by name", async () => {
    const listed = await listTransactionTemplates(owner);
    const names = listed.map((template) => template.name);
    expect(names).toEqual([...names].sort());
    expect(names).toContain("Weekly shop");
    expect(names.every((name) => name !== "Theirs alone")).toBe(true);
  });

  it("takes a transfer template with both accounts", async () => {
    const created = await createTransactionTemplate(owner, {
      name: "Monthly saving",
      draft: {
        type: "transfer",
        payee: "To savings",
        fromAccountId: checkingId,
        toAccountId: savingsId,
        amount: "200.00",
      },
    });
    expect(created.draft).toMatchObject({
      type: "transfer",
      fromAccountId: checkingId,
      toAccountId: savingsId,
      amount: "200.00",
    });
  });

  /**
   * The link is provenance, so it has to survive everything that happens to the
   * entry afterwards and to be scoped to its owner like every other count.
   */
  describe("counting what came from a template", () => {
    it("counts committed and staged entries, and keeps them apart", async () => {
      const template = await createTransactionTemplate(owner, {
        name: "Counted",
        draft: withdrawal({ payee: "Corner Shop" }),
      });
      const other = await createTransactionTemplate(owner, {
        name: "Uncounted",
        draft: withdrawal({ payee: "Nobody" }),
      });

      await createTransaction(
        owner,
        {
          type: "withdrawal",
          date: "2026-05-01",
          payee: "Corner Shop",
          description: null,
          fromAccountId: checkingId,
          amount: "10.00",
          templateId: template.id,
        },
        "count-committed-1",
      );
      await createStage(owner, {
        draft: {
          type: "withdrawal",
          date: "2026-05-02",
          payee: "Corner Shop",
          fromAccountId: checkingId,
          amount: "11.00",
          templateId: template.id,
        },
        idempotencyKey: "count-staged-1",
      });

      const listed = await listTransactionTemplates(owner);
      const counted = listed.find((row) => row.id === template.id)!;
      expect(counted).toMatchObject({
        transactionCount: 1,
        stagedTransactionCount: 1,
        totalTransactionCount: 2,
      });
      // The one nothing came from is listed at zero rather than left out.
      expect(listed.find((row) => row.id === other.id)).toMatchObject({
        transactionCount: 0,
        stagedTransactionCount: 0,
        totalTransactionCount: 0,
      });
    });

    it("stops counting an entry once it is deleted", async () => {
      const template = await createTransactionTemplate(owner, {
        name: "Counted then deleted",
        draft: withdrawal({ payee: "Gone" }),
      });
      const created = await createTransaction(
        owner,
        {
          type: "withdrawal",
          date: "2026-05-03",
          payee: "Gone",
          description: null,
          fromAccountId: checkingId,
          amount: "12.00",
          templateId: template.id,
        },
        "count-deleted-1",
      );
      const before = (await listTransactionTemplates(owner)).find((row) => row.id === template.id)!;
      expect(before.transactionCount).toBe(1);

      await setTransactionDeleted(owner, created.id, created.version, true);
      const after = (await listTransactionTemplates(owner)).find((row) => row.id === template.id)!;
      expect(after.transactionCount).toBe(0);
    });

    /**
     * Applying a template while editing is the whole reason the picker is on
     * the edit form, so the edit has to record it. The update writes a column
     * list rather than the whole row, and a column left out of that list keeps
     * whatever was there.
     */
    it("records a template applied while editing an entry", async () => {
      const template = await createTransactionTemplate(owner, {
        name: "Applied on edit",
        draft: withdrawal({ payee: "Later" }),
      });
      const created = await createTransaction(
        owner,
        {
          type: "withdrawal",
          date: "2026-05-06",
          payee: "Before",
          description: null,
          fromAccountId: checkingId,
          amount: "15.00",
        },
        "count-edit-1",
      );
      expect(
        (await listTransactionTemplates(owner)).find((r) => r.id === template.id)!.transactionCount,
      ).toBe(0);

      await updateTransaction(owner, created.id, {
        expectedVersion: created.version,
        draft: {
          type: "withdrawal",
          date: "2026-05-06",
          payee: "After",
          description: null,
          fromAccountId: checkingId,
          amount: "15.00",
          templateId: template.id,
        },
      });

      expect(
        (await listTransactionTemplates(owner)).find((r) => r.id === template.id)!.transactionCount,
      ).toBe(1);
    });

    it("lists only the staged rows that came from one template", async () => {
      const mine = await createTransactionTemplate(owner, {
        name: "Staged filter mine",
        draft: withdrawal({ payee: "Mine" }),
      });
      await createStage(owner, {
        draft: {
          type: "withdrawal",
          date: "2026-05-07",
          payee: "From the template",
          fromAccountId: checkingId,
          amount: "16.00",
          templateId: mine.id,
        },
        idempotencyKey: "staged-filter-1",
      });
      await createStage(owner, {
        draft: {
          type: "withdrawal",
          date: "2026-05-07",
          payee: "From nothing",
          fromAccountId: checkingId,
          amount: "17.00",
        },
        idempotencyKey: "staged-filter-2",
      });

      const filtered = await listStages(owner, {
        templateId: mine.id,
        limit: 100,
      });
      expect(filtered.items).toHaveLength(1);
      expect(filtered.items[0]!.draft).toMatchObject({
        payee: "From the template",
      });
    });

    it("will not count another person's entry", async () => {
      const mine = await createTransactionTemplate(owner, {
        name: "Mine to count",
        draft: withdrawal({ payee: "Mine" }),
      });
      await createStage(stranger, {
        draft: {
          type: "withdrawal",
          date: "2026-05-04",
          payee: "Theirs",
          fromAccountId: strangerAccountId,
          amount: "13.00",
          templateId: mine.id,
        },
        idempotencyKey: "count-cross-tenant",
      });
      const counted = (await listTransactionTemplates(owner)).find((row) => row.id === mine.id)!;
      expect(counted.stagedTransactionCount).toBe(0);
    });

    it("refuses an entry naming somebody else's template", async () => {
      const theirs = await createTransactionTemplate(stranger, {
        name: "Not yours",
        draft: withdrawal({ payee: "Theirs" }),
      });
      await expect(
        createTransaction(
          owner,
          {
            type: "withdrawal",
            date: "2026-05-05",
            payee: "Trespass",
            description: null,
            fromAccountId: checkingId,
            amount: "14.00",
            templateId: theirs.id,
          },
          "count-foreign-template",
        ),
      ).rejects.toThrow(/template this entry was made from was not found/);
    });
  });

  describe("changing many templates at once", () => {
    let key = 0;
    const nextKey = () => `bulk-${process.pid}-${(key += 1)}`;

    const make = async (name: string, draft: Record<string, unknown>) =>
      createTransactionTemplate(owner, { name, draft });

    const storedDraft = async (id: string) => {
      const [row] = await getDb()
        .select()
        .from(transactionTemplates)
        .where(eq(transactionTemplates.id, id));
      return row.draft as Record<string, unknown>;
    };

    it("sets one field and clears another across every selected row", async () => {
      const one = await make("Bulk set A", {
        type: "withdrawal",
        payee: "Old",
        fromAccountId: checkingId,
        amount: "10.00",
      });
      const two = await make("Bulk set B", {
        type: "withdrawal",
        payee: "Older",
        fromAccountId: checkingId,
        amount: "20.00",
      });

      const result = await bulkEditTransactionTemplates(owner, {
        selection: {
          items: [
            { id: one.id, expectedVersion: one.version },
            { id: two.id, expectedVersion: two.version },
          ],
        },
        patch: { payee: "New", amount: null },
        idempotencyKey: nextKey(),
      });

      expect(result).toMatchObject({ dryRun: false, changedCount: 2 });
      for (const template of [one, two]) {
        const draft = await storedDraft(template.id);
        expect(draft.payee).toBe("New");
        // Cleared means the key is gone, not present and empty. That is what
        // makes the field one the form asks for when the template is used.
        expect("amount" in draft).toBe(false);
        expect((await getTransactionTemplate(owner, template.id)).version).toBe(
          template.version + 1,
        );
      }
    });

    /**
     * A draft names its category by id or by name. Clearing one left the other,
     * and the template went on proposing the category somebody had just removed.
     */
    it("clears a category a template only names", async () => {
      const named = await make("Bulk named category", {
        type: "withdrawal",
        payee: "Market",
        fromAccountId: checkingId,
        categoryName: "Not made yet",
      });
      const result = await bulkEditTransactionTemplates(owner, {
        selection: { items: [{ id: named.id, expectedVersion: named.version }] },
        patch: { categoryId: null },
        idempotencyKey: nextKey(),
      });
      expect(result).toMatchObject({ changedCount: 1 });
      const draft = await storedDraft(named.id);
      expect(draft).not.toHaveProperty("categoryName");
      expect(draft).not.toHaveProperty("categoryId");
    });

    /**
     * A transfer is filed under nothing. A category set on one was listed on
     * Templates, and the form threw it away each time the template was used.
     */
    it("leaves transfers out of a new category, and drops one on becoming a transfer", async () => {
      const spending = await make("Bulk filed", { type: "withdrawal", categoryName: "Old" });
      const transfer = await make("Bulk transfer", {
        type: "transfer",
        fromAccountId: checkingId,
        toAccountId: savingsId,
      });
      const items = (...templates: { id: string; version: number }[]) => ({
        items: templates.map(({ id, version }) => ({ id, expectedVersion: version })),
      });
      const filed = await bulkEditTransactionTemplates(owner, {
        selection: items(spending, transfer),
        patch: { categoryName: "New" },
        idempotencyKey: nextKey(),
      });
      expect(filed.items.map(({ id }) => id)).toEqual([spending.id]);
      expect(await storedDraft(spending.id)).toMatchObject({ categoryName: "New" });
      expect(await storedDraft(transfer.id)).not.toHaveProperty("categoryName");

      await bulkEditTransactionTemplates(owner, {
        selection: items(filed.items[0]!),
        patch: { type: "transfer" },
        idempotencyKey: nextKey(),
      });
      expect(await storedDraft(spending.id)).toEqual({ type: "transfer" });
    });

    it("refuses the whole edit when one expected version is stale", async () => {
      const fresh = await make("Bulk stale A", {
        type: "withdrawal",
        payee: "Untouched",
      });
      const moved = await make("Bulk stale B", {
        type: "withdrawal",
        payee: "Moved on",
      });
      await updateTransactionTemplate(owner, moved.id, {
        name: "Bulk stale B renamed",
        expectedVersion: moved.version,
      });

      await expect(
        bulkEditTransactionTemplates(owner, {
          selection: {
            items: [
              { id: fresh.id, expectedVersion: fresh.version },
              { id: moved.id, expectedVersion: moved.version },
            ],
          },
          patch: { payee: "Should not land" },
          idempotencyKey: nextKey(),
        }),
      ).rejects.toMatchObject({ code: "STALE_VERSION" });

      expect((await storedDraft(fresh.id)).payee).toBe("Untouched");
      expect((await getTransactionTemplate(owner, fresh.id)).version).toBe(fresh.version);
    });

    it("will not touch a template belonging to somebody else", async () => {
      const mine = await make("Bulk tenant mine", {
        type: "withdrawal",
        payee: "Mine",
      });
      const theirs = await createTransactionTemplate(stranger, {
        name: "Bulk tenant theirs",
        draft: { type: "withdrawal", payee: "Theirs" },
      });

      await expect(
        bulkEditTransactionTemplates(owner, {
          selection: {
            items: [
              { id: mine.id, expectedVersion: mine.version },
              { id: theirs.id, expectedVersion: theirs.version },
            ],
          },
          patch: { payee: "Trespass" },
          idempotencyKey: nextKey(),
        }),
      ).rejects.toMatchObject({ code: "NOT_FOUND" });

      expect((await storedDraft(theirs.id)).payee).toBe("Theirs");
      expect((await storedDraft(mine.id)).payee).toBe("Mine");
    });

    it("replays one idempotency key instead of writing twice", async () => {
      const template = await make("Bulk idempotent", {
        type: "withdrawal",
        payee: "First",
      });
      const input = {
        selection: {
          items: [{ id: template.id, expectedVersion: template.version }],
        },
        patch: { payee: "Second" },
        idempotencyKey: nextKey(),
      };
      const first = await bulkEditTransactionTemplates(owner, input);
      const replay = await bulkEditTransactionTemplates(owner, input);
      expect(replay).toEqual(first);
      expect((await getTransactionTemplate(owner, template.id)).version).toBe(template.version + 1);
    });

    it("refuses a source account for a template that is a deposit", async () => {
      const deposit = await make("Bulk deposit", {
        type: "deposit",
        toAccountId: checkingId,
      });
      await expect(
        bulkEditTransactionTemplates(owner, {
          selection: {
            items: [{ id: deposit.id, expectedVersion: deposit.version }],
          },
          patch: { fromAccountId: savingsId },
          idempotencyKey: nextKey(),
        }),
      ).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
      expect("fromAccountId" in (await storedDraft(deposit.id))).toBe(false);
    });

    it("drops the side a new type cannot hold", async () => {
      const transfer = await make("Bulk retype", {
        type: "transfer",
        fromAccountId: checkingId,
        toAccountId: savingsId,
        amount: "5.00",
        destinationAmount: "5.00",
      });
      await bulkEditTransactionTemplates(owner, {
        selection: {
          items: [{ id: transfer.id, expectedVersion: transfer.version }],
        },
        patch: { type: "withdrawal" },
        idempotencyKey: nextKey(),
      });
      const draft = await storedDraft(transfer.id);
      expect(draft).toMatchObject({
        type: "withdrawal",
        fromAccountId: checkingId,
      });
      expect("toAccountId" in draft).toBe(false);
      expect("destinationAmount" in draft).toBe(false);
    });

    it("refuses the one field a template never stores", async () => {
      const template = await make("Bulk strict", {
        type: "withdrawal",
        payee: "Strict",
      });
      await expect(
        bulkEditTransactionTemplates(owner, {
          selection: {
            items: [{ id: template.id, expectedVersion: template.version }],
          },
          patch: { externalId: "abc" },
          idempotencyKey: nextKey(),
        }),
      ).rejects.toThrow();

      await bulkEditTransactionTemplates(owner, {
        selection: {
          items: [{ id: template.id, expectedVersion: template.version }],
        },
        patch: { date: "2026-01-01", categoryName: "Groceries" },
        idempotencyKey: nextKey(),
      });
      expect(await storedDraft(template.id)).toMatchObject({
        date: "2026-01-01",
        categoryName: "Groceries",
      });
    });

    /**
     * The unchanged row carries enough fields for its stored key order to
     * differ from the schema's: Postgres orders jsonb keys by length, so a
     * comparison against a freshly parsed draft calls every row changed unless
     * both sides are put in the same order first.
     */
    it("leaves a row alone when the patch is what it already holds", async () => {
      const same = await make("Bulk unchanged", {
        type: "withdrawal",
        notes: "unchanged",
        payee: "Same",
        amount: "12.00",
        categoryId: groceriesId,
        fromAccountId: checkingId,
      });
      const other = await make("Bulk changed", {
        type: "withdrawal",
        notes: "changed",
        payee: "Different",
        amount: "12.00",
        categoryId: groceriesId,
        fromAccountId: checkingId,
      });
      const result = await bulkEditTransactionTemplates(owner, {
        selection: {
          items: [
            { id: same.id, expectedVersion: same.version },
            { id: other.id, expectedVersion: other.version },
          ],
        },
        patch: { payee: "Same" },
        idempotencyKey: nextKey(),
      });
      expect(result.changedCount).toBe(1);
      expect(result.items.map((item) => item.id)).toEqual([other.id]);
      expect((await getTransactionTemplate(owner, same.id)).version).toBe(same.version);
    });

    it("deletes every selected template, and none when one is stale", async () => {
      const doomed = await make("Bulk delete A", { type: "withdrawal" });
      const alsoDoomed = await make("Bulk delete B", { type: "withdrawal" });
      const survivor = await make("Bulk delete C", { type: "withdrawal" });

      await expect(
        bulkDeleteTransactionTemplates(owner, {
          selection: {
            items: [
              { id: survivor.id, expectedVersion: survivor.version },
              { id: doomed.id, expectedVersion: doomed.version + 5 },
            ],
          },
          idempotencyKey: nextKey(),
        }),
      ).rejects.toMatchObject({ code: "STALE_VERSION" });
      expect(await getTransactionTemplate(owner, survivor.id)).toBeTruthy();

      const result = await bulkDeleteTransactionTemplates(owner, {
        selection: {
          items: [
            { id: doomed.id, expectedVersion: doomed.version },
            { id: alsoDoomed.id, expectedVersion: alsoDoomed.version },
          ],
        },
        idempotencyKey: nextKey(),
      });
      expect(result.changedCount).toBe(2);
      const names = (await listTransactionTemplates(owner)).map((template) => template.name);
      expect(names).not.toContain("Bulk delete A");
      expect(names).not.toContain("Bulk delete B");
      expect(names).toContain("Bulk delete C");
    });

    /**
     * Dropping a side belongs to a type change and nothing else. A patch that
     * never mentions the type has not asked about the accounts, so taking one
     * away would be a deletion nobody requested.
     */
    it("leaves an unrelated account side alone when the type is not changing", async () => {
      const odd = await make("Bulk two sided", {
        type: "withdrawal",
        payee: "Before",
        fromAccountId: checkingId,
        toAccountId: savingsId,
      });
      await bulkEditTransactionTemplates(owner, {
        selection: { items: [{ id: odd.id, expectedVersion: odd.version }] },
        patch: { payee: "After" },
        idempotencyKey: nextKey(),
      });
      const draft = await storedDraft(odd.id);
      expect(draft).toMatchObject({
        payee: "After",
        fromAccountId: checkingId,
        toAccountId: savingsId,
      });
    });

    it("refuses a received amount for anything that is not a transfer", async () => {
      const withdrawal = await make("Bulk received amount", {
        type: "withdrawal",
        fromAccountId: checkingId,
      });
      await expect(
        bulkEditTransactionTemplates(owner, {
          selection: {
            items: [{ id: withdrawal.id, expectedVersion: withdrawal.version }],
          },
          patch: { destinationAmount: "5.00" },
          idempotencyKey: nextKey(),
        }),
      ).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
      expect("destinationAmount" in (await storedDraft(withdrawal.id))).toBe(false);
    });

    /**
     * A template outlives the account it names, so one holding a deleted
     * account has to stay editable. Checking the whole resulting draft would
     * make its payee unchangeable over an account nobody was touching.
     */
    it("edits a template that still names an account since deleted", async () => {
      const doomed = await createAccount(owner, {
        name: "Closing soon",
        type: "checking",
        currency: "USD",
        openingDate: "2026-01-01",
        openingBalance: "0",
      });
      const template = await make("Bulk orphan", {
        type: "withdrawal",
        payee: "Before",
        fromAccountId: doomed.id,
      });
      await orphanAccount(doomed.id);

      await bulkEditTransactionTemplates(owner, {
        selection: {
          items: [{ id: template.id, expectedVersion: template.version }],
        },
        patch: { payee: "After" },
        idempotencyKey: nextKey(),
      });
      expect((await storedDraft(template.id)).payee).toBe("After");
    });

    // Clearing the type removes the constraint rather than leaving the old one
    // in force, so a side the cleared type no longer rules out can be set in
    // the same patch.
    it("lets a cleared type free the account side it ruled out", async () => {
      const deposit = await make("Bulk clear type", {
        type: "deposit",
        toAccountId: checkingId,
      });
      await bulkEditTransactionTemplates(owner, {
        selection: {
          items: [{ id: deposit.id, expectedVersion: deposit.version }],
        },
        patch: { type: null, fromAccountId: savingsId },
        idempotencyKey: nextKey(),
      });
      const draft = await storedDraft(deposit.id);
      expect(draft).toMatchObject({ fromAccountId: savingsId });
      expect("type" in draft).toBe(false);
    });

    it("writes nothing on a dry run", async () => {
      const template = await make("Bulk dry run", {
        type: "withdrawal",
        payee: "Before",
      });
      const result = await bulkEditTransactionTemplates(owner, {
        selection: {
          items: [{ id: template.id, expectedVersion: template.version }],
        },
        patch: { payee: "After" },
        idempotencyKey: nextKey(),
        dryRun: true,
      });
      expect(result).toMatchObject({ dryRun: true, changedCount: 1 });
      expect((await storedDraft(template.id)).payee).toBe("Before");
    });
  });
});

integration("what an agent reads about the person and their settings", () => {
  const solo: Actor = { userId: "identity-owner", source: "mcp", clientId: "agent-7" };
  const soloDatabase = `simple_balance_identity_${process.pid}_${Date.now()}`;
  let client: PgClient;
  const previousDatabaseUrl = process.env.DATABASE_URL;

  beforeAll(async () => {
    client = new PgClient({ connectionString: connection });
    await client.connect();
    await client.query(`create database "${soloDatabase}"`);
    const url = new URL(connection!);
    url.pathname = `/${soloDatabase}`;
    process.env.DATABASE_URL = url.toString();
    await runMigrations();
    await getDb().insert(user).values({
      id: solo.userId,
      name: "Ada Lovelace",
      email: "ada@example.com",
      emailVerified: true,
    });
  });

  afterAll(async () => {
    await dropScratchDatabase({
      admin: client,
      name: soloDatabase,
      previousDatabaseUrl: previousDatabaseUrl,
    });
  });

  it("reports who the books belong to, and the client asking", async () => {
    expect(await getIdentity(solo)).toEqual({
      userId: solo.userId,
      name: "Ada Lovelace",
      email: "ada@example.com",
      clientId: "agent-7",
      source: "mcp",
      // False because this suite configures no mail server. A reminder is stored
      // whether or not one exists, so this is how an agent tells somebody the
      // reminder it just set up will not arrive until an operator sets SMTP up.
      notificationsAvailable: false,
    });
  });

  // Nothing about how they sign in. That is deployment plumbing, and an agent
  // has no use for knowing which credential doors exist.
  it("says nothing about sign-in methods", async () => {
    const identity = await getIdentity(solo);
    for (const leak of ["password", "google", "mode", "localEnabled"]) {
      expect(Object.keys(identity)).not.toContain(leak);
    }
  });

  /**
   * Until somebody picks, the answer is a default rather than a decision, and
   * an agent has to be able to tell the two apart before it reports what "this
   * month" covered.
   */
  it("distinguishes a default from a choice", async () => {
    const before = await getPreferences(solo);
    expect(before).toMatchObject({
      timezone: "UTC",
      defaultCurrency: "USD",
      chosen: false,
    });

    await setPreferences(solo, {
      timezone: "Europe/London",
      defaultCurrency: "GBP",
    });
    expect(await getPreferences(solo)).toMatchObject({
      timezone: "Europe/London",
      defaultCurrency: "GBP",
      chosen: true,
    });
  });

  // The stored record needs both, so without this a caller changing the
  // timezone would silently overwrite the currency with a guess.
  it("changes one setting without disturbing the other", async () => {
    await setPreferences(solo, {
      timezone: "Europe/London",
      defaultCurrency: "GBP",
    });

    await setPreferences(solo, { timezone: "America/New_York" });
    expect(await getPreferences(solo)).toMatchObject({
      timezone: "America/New_York",
      defaultCurrency: "GBP",
    });

    await setPreferences(solo, { defaultCurrency: "EUR" });
    expect(await getPreferences(solo)).toMatchObject({
      timezone: "America/New_York",
      defaultCurrency: "EUR",
    });
  });

  it("refuses a timezone no calendar recognizes", async () => {
    await expect(setPreferences(solo, { timezone: "Middle/Earth" })).rejects.toThrow();
    expect(await getPreferences(solo)).toMatchObject({
      timezone: "America/New_York",
    });
  });

  // Reading the row and writing both fields back made every partial change a
  // read-modify-write. Two callers each setting a different field both read the
  // same row, and the second to commit put the first one's field back.
  //
  // Last, and on its own actor, because it leaves both fields changed.
  it("keeps both fields when two partial patches land together", async () => {
    const racer: Actor = { userId: "preference-race-user", source: "web" };
    await getDb().insert(user).values({
      id: racer.userId,
      name: "Racer",
      email: "preference-race@example.com",
      emailVerified: true,
    });
    await setPreferences(racer, { timezone: "UTC", defaultCurrency: "USD" });
    // Both connections already open, so the two reads genuinely overlap rather
    // than the second waiting out a handshake while the first commits.
    await Promise.all([getPreferences(racer), getPreferences(racer)]);

    await Promise.all([
      setPreferences(racer, { timezone: "Europe/London" }),
      setPreferences(racer, { defaultCurrency: "EUR" }),
    ]);

    expect(await getPreferences(racer)).toMatchObject({
      timezone: "Europe/London",
      defaultCurrency: "EUR",
    });
  });

  // An empty patch asks for nothing, and its only effect would be to write a
  // defaults row and record that the person had chosen them.
  it("refuses a patch that names no preference", async () => {
    await expect(setPreferences(solo, {})).rejects.toThrow(/at least one preference/i);
  });

  /**
   * The browser offers what it can detect, and that offer is conditional: only
   * while nobody has chosen. Deciding that on the client decides it against the
   * session the page loaded with, so a choice made in Settings on another tab
   * or another device while that page is open used to be overwritten by a guess.
   */
  describe("the timezone the browser guesses", () => {
    const fresh = (suffix: string): Actor => ({
      userId: `preference-adopt-${suffix}`,
      source: "web",
    });
    const register = async (who: Actor) => {
      await getDb()
        .insert(user)
        .values({
          id: who.userId,
          name: "Adopter",
          email: `${who.userId}@example.com`,
          emailVerified: true,
        });
      return who;
    };

    it("is taken when nobody has chosen", async () => {
      const who = await register(fresh("empty"));
      expect(await getPreferences(who)).toMatchObject({ chosen: false });
      await setPreferences(who, {
        timezone: "Europe/Berlin",
        defaultCurrency: "EUR",
        ifUnchosen: true,
      });
      expect(await getPreferences(who)).toMatchObject({
        timezone: "Europe/Berlin",
        defaultCurrency: "EUR",
        chosen: true,
      });
    });

    it("never replaces one somebody chose", async () => {
      const who = await register(fresh("chosen"));
      await setPreferences(who, { timezone: "UTC", defaultCurrency: "GBP" });
      const chosen = await getPreferences(who);

      const answer = await setPreferences(who, {
        timezone: "America/Los_Angeles",
        defaultCurrency: "USD",
        ifUnchosen: true,
      });

      expect(answer).toMatchObject({ timezone: "UTC", defaultCurrency: "GBP" });
      expect(await getPreferences(who)).toMatchObject({
        timezone: "UTC",
        defaultCurrency: "GBP",
      });
      // Nothing happened, so nothing is recorded and the row is untouched:
      // an updatedAt that moved would say a decision had been revisited.
      expect((await getPreferences(who)).updatedAt).toEqual(chosen.updatedAt);
      const events = await getDb()
        .select()
        .from(auditEvents)
        .where(
          and(eq(auditEvents.userId, who.userId), eq(auditEvents.entityType, "user_preferences")),
        );
      expect(events).toHaveLength(1);
    });

    it("does not even validate what it was never going to store", async () => {
      const who = await register(fresh("unknown-zone"));
      await setPreferences(who, { timezone: "America/New_York" });
      // A browser can report a zone this server's ICU does not know. The write
      // is a no-op, so it must not become a 422 on every page load.
      await expect(
        setPreferences(who, {
          timezone: "Middle/Earth",
          defaultCurrency: "USD",
          ifUnchosen: true,
        }),
      ).resolves.toMatchObject({ timezone: "America/New_York" });
    });

    it("still refuses a deliberate write of a timezone no calendar knows", async () => {
      const who = await register(fresh("deliberate"));
      await expect(setPreferences(who, { timezone: "Middle/Earth" })).rejects.toThrow();
    });

    it("lets the first of two guesses win rather than either failing", async () => {
      const who = await register(fresh("race"));
      await Promise.all([getPreferences(who), getPreferences(who)]);
      await Promise.all([
        setPreferences(who, { timezone: "Europe/Berlin", ifUnchosen: true }),
        setPreferences(who, { timezone: "Asia/Tokyo", ifUnchosen: true }),
      ]);
      const settled = await getPreferences(who);
      expect(["Europe/Berlin", "Asia/Tokyo"]).toContain(settled.timezone);
      const events = await getDb()
        .select()
        .from(auditEvents)
        .where(
          and(eq(auditEvents.userId, who.userId), eq(auditEvents.entityType, "user_preferences")),
        );
      expect(events).toHaveLength(1);
    });

    // An agent has no browser locale and nothing to be tentative about, so the
    // flag is not part of the tool's contract and a tool call carrying one
    // writes unconditionally rather than quietly doing nothing.
    it("is not something an agent can ask for", () => {
      expect(preferencePatchSchema.parse({ timezone: "UTC", ifUnchosen: true })).toEqual({
        timezone: "UTC",
      });
    });
  });
});
