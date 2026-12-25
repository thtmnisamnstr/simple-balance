import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { Actor, CategoryKind, EntryType, TransactionDraft } from "../../src/shared/domain.js";
import { getDb } from "../../src/server/db/client.js";
import { auditEvents, stagedTransactions, transactions, user } from "../../src/server/db/schema.js";
import { createAccount } from "../../src/server/services/accounts.js";
import {
  createCategory,
  setCategoryArchived,
  updateCategory,
} from "../../src/server/services/categories.js";
import { stageCsv } from "../../src/server/services/import-export.js";
import { exportLedgerFile, moveLedgerFile } from "../../src/server/services/ledger-file.js";
import { getPreferences, setPreferences } from "../../src/server/services/preferences.js";
import { createRecurrence, runDueRecurrences } from "../../src/server/services/recurrences.js";
import {
  commitStages,
  createStage,
  getStage,
  listStages,
} from "../../src/server/services/staging.js";
import {
  createTransaction,
  setTransactionDeleted,
  updateTransaction,
} from "../../src/server/services/transactions.js";
import { todayIn } from "../../src/shared/recurrence-dates.js";
import { scratchDatabase } from "./support/scratch-database.js";

const integration = describe.skipIf(!process.env.TEST_DATABASE_URL);
const database = scratchDatabase("suggested_categories");

let actor: Actor;
let checking: string;
let groceries: string;
let household: string;
let salary: string;

const person = async (): Promise<Actor> => {
  const id = randomUUID();
  await getDb()
    .insert(user)
    .values({ id, name: id, email: `${id}@example.com`, emailVerified: true });
  return { userId: id, source: "web" };
};

const category = async (name: string, kind: CategoryKind = "expense") =>
  createCategory(actor, { name, kind });

let day = 0;
const nextDay = () => `2026-01-${String((day += 1)).padStart(2, "0")}`;

const side = (type: EntryType) =>
  type === "deposit" ? { toAccountId: checking } : { fromAccountId: checking };

/** An entry in the books, each dated a day after the last. */
const entry = async (
  payee: string,
  categoryId: string | null,
  { type = "withdrawal", ...rest }: { type?: EntryType; [field: string]: unknown } = {},
) =>
  createTransaction(
    actor,
    {
      type,
      date: nextDay(),
      payee,
      amount: "10",
      ...side(type),
      ...(categoryId ? { categoryId } : {}),
      ...rest,
    } as TransactionDraft,
    randomUUID(),
  );

const waiting = async (
  payee: string,
  { type = "withdrawal", ...rest }: { type?: EntryType; [field: string]: unknown } = {},
) =>
  createStage(actor, {
    draft: { type, date: nextDay(), payee, amount: "12", ...side(type), ...rest },
    idempotencyKey: randomUUID(),
  });

const suggested = async (id: string) => {
  const listed = (await listStages(actor, { limit: 200 })).items.find((row) => row.id === id)!;
  expect((await getStage(actor, id)).suggestedCategory).toEqual(listed.suggestedCategory);
  return listed.suggestedCategory;
};

const commit = (rows: { id: string; version: number }[], input: Record<string, unknown> = {}) =>
  commitStages(actor, {
    stagedIds: rows.map(({ id }) => id),
    expectedVersions: Object.fromEntries(rows.map(({ id, version }) => [id, version])),
    idempotencyKey: randomUUID(),
    ...input,
  });

const filedUnder = async (transactionId: string) =>
  (
    await getDb()
      .select({ categoryId: transactions.categoryId })
      .from(transactions)
      .where(and(eq(transactions.userId, actor.userId), eq(transactions.id, transactionId)))
  )[0]!.categoryId;

integration("a category suggested from the payee's last", () => {
  beforeAll(() => database.create());
  afterAll(() => database.drop());

  beforeEach(async () => {
    day = 0;
    actor = await person();
    checking = (
      await createAccount(actor, {
        name: "Checking",
        type: "checking",
        currency: "USD",
        openingBalance: "1000",
        openingDate: "2026-01-01",
        idempotencyKey: randomUUID(),
      })
    ).id;
    groceries = (await category("Groceries")).id;
    household = (await category("Household")).id;
    salary = (await category("Salary", "income")).id;
  });

  describe("what is offered", () => {
    it("is the one the payee was last filed under, however it was spelled", async () => {
      await entry("Green  GROCER", groceries);
      const row = await waiting("Green Grocer");
      expect(await suggested(row.id)).toEqual({
        id: groceries,
        name: "Groceries",
        entryCount: 1,
      });
      expect(await suggested((await waiting("Somebody else")).id)).toBeNull();
    });

    // PostgreSQL and JavaScript lower a dotted capital I and a final sigma
    // differently, and the row read alone has to agree with the row in the list.
    it("tells two payees apart as the ledger does, in a list as well as alone", async () => {
      await entry("i̇stanbul", groceries);
      await entry("οδος", household);
      for (const payee of ["İSTANBUL", "i̇stanbul", "ΟΔΟΣ", "οδος", "οδοσ"]) {
        await waiting(payee);
      }
      for (const { id } of (await listStages(actor, { limit: 200 })).items) await suggested(id);
    });

    it("is nothing while any of the last three disagree, and follows them once they agree", async () => {
      await entry("Big Box", household);
      await entry("Big Box", groceries);
      await entry("Big Box", groceries);
      const row = await waiting("Big Box");
      expect(await suggested(row.id)).toBeNull();
      await entry("Big Box", groceries);
      expect(await suggested(row.id)).toMatchObject({ name: "Groceries", entryCount: 3 });
    });

    it("passes over entries nobody filed, and does not count a deleted one", async () => {
      await entry("Corner Shop", groceries);
      const mistake = await entry("Corner Shop", household);
      await entry("Corner Shop", null);
      const row = await waiting("Corner Shop");
      expect(await suggested(row.id)).toBeNull();
      await setTransactionDeleted(actor, mistake.id, mistake.version, true, false);
      expect(await suggested(row.id)).toMatchObject({ name: "Groceries", entryCount: 1 });
    });

    it("is nothing where the last was a split, and never for a split or a transfer", async () => {
      await entry("Warehouse", groceries);
      const row = await waiting("Warehouse");
      const legs = [
        { categoryId: groceries, amount: "4" },
        { categoryId: household, amount: "6" },
      ];
      const split = await waiting("Warehouse", { amount: "10", legs });
      expect(await suggested(row.id)).not.toBeNull();
      expect(await suggested(split.id)).toBeNull();
      await entry("Warehouse", null, { legs });
      expect(await suggested(row.id)).toBeNull();
    });

    it("is never an archived category", async () => {
      await entry("Green Grocer", groceries);
      const row = await waiting("Green Grocer");
      const { version } = await updateCategory(actor, groceries, {
        name: "Food",
        expectedVersion: 1,
      });
      expect(await suggested(row.id)).toMatchObject({ name: "Food" });
      await setCategoryArchived(actor, groceries, version, true);
      expect(await suggested(row.id)).toBeNull();
    });

    it("reads only entries that went the same way, and never makes a refund", async () => {
      await entry("Department Store", groceries);
      const back = await waiting("Department Store", { type: "deposit" });
      expect(await suggested(back.id)).toBeNull();
      // Filed once as the refund it was. The next is not taken for one.
      await entry("Department Store", groceries, { type: "deposit" });
      expect(await suggested(back.id)).toBeNull();
      await entry("Department Store", salary, { type: "deposit" });
      await entry("Department Store", salary, { type: "deposit" });
      await entry("Department Store", salary, { type: "deposit" });
      expect(await suggested(back.id)).toMatchObject({ name: "Salary" });
    });

    it("leaves alone a row that already says, by a category here or one not made yet", async () => {
      await entry("Green Grocer", groceries);
      expect(
        await suggested((await waiting("Green Grocer", { categoryId: household })).id),
      ).toBeNull();
      expect(
        await suggested((await waiting("Green Grocer", { categoryName: "Fruit" })).id),
      ).toBeNull();
    });

    it("is never drawn from somebody else's books", async () => {
      await entry("Green Grocer", groceries);
      const mine = actor;
      actor = await person();
      checking = (
        await createAccount(actor, {
          name: "Theirs",
          type: "checking",
          currency: "USD",
          openingBalance: "0",
          openingDate: "2026-01-01",
          idempotencyKey: randomUUID(),
        })
      ).id;
      expect(await suggested((await waiting("Green Grocer")).id)).toBeNull();
      actor = mine;
    });

    it("is the same for a row from a file, a schedule and an agent", async () => {
      await entry("Green Grocer", groceries);
      const file = await stageCsv(actor, {
        csv: "Date,Payee,Amount\n2026-02-03,GREEN GROCER,-5.00",
        fileName: "bank.csv",
        idempotencyKey: randomUUID(),
        defaultAccountId: checking,
        mapping: { date: "Date", payee: "Payee", amount: "Amount" },
        dateFormat: "YMD",
        decimalSeparator: ".",
      });
      expect(file).toMatchObject({ rowCount: 1 });
      await createRecurrence(actor, {
        name: "Weekly shop",
        shape: {
          type: "withdrawal",
          payee: "Green Grocer",
          amount: "7",
          fromAccountId: checking,
        },
        schedule: { frequency: "weekly", anchorDate: todayIn("UTC") },
      });
      await runDueRecurrences();
      const agent = { ...actor, source: "mcp" as const, clientId: "an-agent" };
      await createStage(agent, {
        draft: {
          type: "withdrawal",
          date: "2026-02-05",
          payee: "Green Grocer",
          amount: "9",
          fromAccountId: checking,
        },
        idempotencyKey: randomUUID(),
      });
      const { items } = await listStages(actor, {});
      expect(items).toHaveLength(3);
      for (const item of items) {
        expect(item.suggestedCategory).toMatchObject({ name: "Groceries" });
      }
    });

    it("writes nothing, and stops when it is turned off", async () => {
      await entry("Green Grocer", groceries);
      const row = await waiting("Green Grocer");
      await setPreferences(actor, { theme: "dark" });
      expect(await suggested(row.id)).not.toBeNull();
      const [stored] = await getDb()
        .select()
        .from(stagedTransactions)
        .where(and(eq(stagedTransactions.userId, actor.userId), eq(stagedTransactions.id, row.id)));
      expect(stored!.draft).not.toHaveProperty("categoryId");
      expect(stored!.version).toBe(row.version);
      await setPreferences(actor, { suggestCategories: false });
      expect(await suggested(row.id)).toBeNull();
      expect(await getPreferences(actor)).toMatchObject({
        theme: "dark",
        suggestCategories: false,
      });
    });
  });

  describe("committing", () => {
    it("files a row under a suggestion only where one was sent for it", async () => {
      await entry("Green Grocer", groceries);
      const [taken, left] = [await waiting("Green Grocer"), await waiting("Green Grocer")];
      const suggestedCategories = { [taken.id]: (await suggested(taken.id))!.id };
      const rehearsed = await commit([taken, left], { suggestedCategories, dryRun: true });
      // Only the row nobody has answered for is still being asked about.
      expect(rehearsed).toMatchObject({ valid: true, count: 2 });
      const { items } = rehearsed as {
        items: { stagedId: string; suggestedCategory?: { id: string } }[];
      };
      expect(
        Object.fromEntries(items.map((item) => [item.stagedId, item.suggestedCategory?.id])),
      ).toEqual({ [taken.id]: undefined, [left.id]: groceries });
      expect(await suggested(taken.id)).not.toBeNull();
      const { committed } = (await commit([taken, left], { suggestedCategories })) as {
        committed: { stagedId: string; transactionId: string }[];
      };
      expect(await filedUnder(committed[0]!.transactionId)).toBe(groceries);
      expect(await filedUnder(committed[1]!.transactionId)).toBeNull();
      const [event] = await getDb()
        .select({ after: auditEvents.after })
        .from(auditEvents)
        .where(
          and(
            eq(auditEvents.userId, actor.userId),
            eq(auditEvents.entityId, taken.id),
            eq(auditEvents.operation, "commit"),
          ),
        );
      expect(event!.after).toMatchObject({ draft: { categoryId: groceries } });
    });

    it("answers the same request twice the same way, whatever was suggested since", async () => {
      await entry("Green Grocer", groceries);
      const row = await waiting("Green Grocer");
      const request = {
        suggestedCategories: { [row.id]: groceries },
        idempotencyKey: randomUUID(),
      };
      const first = await commit([row], request);
      await entry("Green Grocer", household);
      expect(await commit([row], request)).toEqual(first);
      await expect(
        commit([row], { ...request, suggestedCategories: { [row.id]: household } }),
      ).rejects.toMatchObject({ code: "CONFLICT" });
    });

    /**
     * The rows say no category, so the commit took the payee lock without the
     * category one and then went back for it. An edit takes the two the other
     * way around, and one of the pair was answered with a database error.
     */
    it("waits its turn beside an edit that names a category", { timeout: 60_000 }, async () => {
      const card = await createAccount(actor, {
        name: "Card",
        type: "credit_card",
        currency: "USD",
        openingDate: "2026-01-01",
        openingBalance: "0",
      });
      const spent = (notes: string) => ({
        type: "withdrawal" as const,
        date: "2026-01-02",
        payee: "Green Grocer",
        description: null,
        fromAccountId: card.id,
        amount: "5",
        categoryId: groceries,
        notes,
      });
      let edited = await createTransaction(actor, spent("0"), randomUUID());
      for (let round = 1; round <= 8; round += 1) {
        const rows = [];
        for (let line = 0; line < 5; line += 1)
          rows.push(await waiting(`Shop ${round} ${line}`, { date: "2026-01-03" }));
        const [, after] = await Promise.all([
          commit(rows, {
            suggestedCategories: Object.fromEntries(rows.map(({ id }) => [id, groceries])),
          }),
          updateTransaction(actor, edited.id, {
            expectedVersion: edited.version,
            draft: spent(String(round)),
          }),
        ]);
        edited = after;
      }
      expect((await listStages(actor, {})).totalCount).toBe(0);
    });

    it("refuses whole what a suggestion never does", async () => {
      const rows = {
        filed: await waiting("Green Grocer", { categoryId: household }),
        named: await waiting("Green Grocer", { categoryName: "Fruit" }),
        plain: await waiting("Green Grocer"),
      };
      for (const row of [rows.filed, rows.named]) {
        await expect(
          commit([rows.plain, row], { suggestedCategories: { [row.id]: groceries } }),
        ).rejects.toMatchObject({ details: { field: "suggestedCategories", id: row.id } });
      }
      await expect(
        commit([rows.plain], { suggestedCategories: { [rows.plain.id]: salary } }),
      ).rejects.toMatchObject({ details: { field: "suggestedCategories", id: rows.plain.id } });
      await expect(
        commit([rows.plain], { suggestedCategories: { [rows.filed.id]: groceries } }),
      ).rejects.toMatchObject({ details: { field: "suggestedCategories", id: rows.filed.id } });
      await setCategoryArchived(actor, groceries, 1, true);
      await expect(
        commit([rows.plain], { suggestedCategories: { [rows.plain.id]: groceries } }),
      ).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
      expect((await listStages(actor, {})).totalCount).toBe(3);
    });
  });

  it("travels in a Simple Balance file only where it was turned off", async () => {
    const written = async () => {
      const { ledgerFile } = await exportLedgerFile(
        actor,
        { kinds: ["preferences", "categories"] },
        { maxRows: 100, maxContentBytes: 5_000_000 },
      );
      return { ledgerFile, preferences: JSON.parse(ledgerFile).preferences };
    };
    await setPreferences(actor, { timezone: "Europe/Oslo" });
    expect((await written()).preferences).not.toHaveProperty("suggestCategories");
    await setPreferences(actor, { suggestCategories: false });
    const { ledgerFile, preferences } = await written();
    expect(preferences).toMatchObject({ suggestCategories: false });
    actor = await person();
    await moveLedgerFile(actor, { ledgerFile, fileName: "mine", idempotencyKey: randomUUID() });
    expect(await getPreferences(actor)).toMatchObject({
      timezone: "Europe/Oslo",
      suggestCategories: false,
    });
  });
});
