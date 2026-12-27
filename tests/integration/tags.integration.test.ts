import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { and, eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { Actor, TransactionDraft } from "../../src/shared/domain.js";
import { MAX_ENTRY_TAGS } from "../../src/shared/domain.js";
import { LEDGER_FILE_CONTENT_MAX_BYTES } from "../../src/server/config-limits.js";
import { ledgerFileKinds } from "../../src/shared/ledger-file.js";
import { getDb } from "../../src/server/db/client.js";
import { auditEvents, postings, stagedTransactions, user } from "../../src/server/db/schema.js";
import { createAccount, listAccounts } from "../../src/server/services/accounts.js";
import { BATCH_ROWS } from "../../src/server/db/fair-share.js";
import { exportTransactionsCsv, stageCsv } from "../../src/server/services/import-export.js";
import {
  addLedgerFile,
  exportLedgerFile,
  moveLedgerFile,
  previewLedgerFile,
} from "../../src/server/services/ledger-file.js";
import {
  commitProposal,
  createProposal,
  getProposal,
} from "../../src/server/services/proposals.js";
import {
  createRecurrence,
  getRecurrence,
  listRecurrences,
  updateRecurrence,
} from "../../src/server/services/recurrences.js";
import {
  bulkEditStages,
  commitStages,
  createStage,
  getStage,
  listStages,
  previewBulkStageSelection,
  updateStage,
} from "../../src/server/services/staging.js";
import {
  deleteTag,
  listTags,
  listTagSummaries,
  mergeTags,
  updateTag,
} from "../../src/server/services/tags.js";
import {
  bulkEditTransactionTemplates,
  createTransactionTemplate,
  getTransactionTemplate,
  listTransactionTemplates,
  updateTransactionTemplate,
} from "../../src/server/services/transaction-templates.js";
import {
  bulkEditTransactions,
  createTransaction,
  getBulkTransactionSelection,
  getTransaction,
  listTransactions,
  setTransactionDeleted,
  updateTransaction,
} from "../../src/server/services/transactions.js";
import { createSavedFilter, listSavedFilters } from "../../src/server/services/saved-filters.js";
import { joinTransfer, undoTransferJoin } from "../../src/server/services/transfer-matches.js";
import { scratchDatabase } from "./support/scratch-database.js";

const integration = describe.skipIf(!process.env.TEST_DATABASE_URL);
const database = scratchDatabase("tags");

let actor: Actor;
let checking: string;
let savings: string;

const key = () => randomUUID();
const person = async (): Promise<Actor> => {
  const id = randomUUID();
  await getDb()
    .insert(user)
    .values({ id, name: id, email: `${id}@example.com`, emailVerified: true });
  return { userId: id, source: "web" };
};
const account = async (owner: Actor, name: string) =>
  (
    await createAccount(owner, {
      name,
      type: "checking",
      currency: "USD",
      openingDate: "2026-01-01",
      openingBalance: "1000",
    })
  ).id;

type Extra = Record<string, unknown>;
const stagedFrom = async (...asked: Parameters<typeof stageCsv>) =>
  ((await stageCsv(...asked)) as unknown as { stagedIds: string[] }).stagedIds;
const spent = (extra: Extra = {}) =>
  ({
    type: "withdrawal",
    date: "2026-03-03",
    payee: "Trattoria",
    amount: "30",
    fromAccountId: checking,
    ...extra,
  }) as TransactionDraft;
const enter = (extra: Extra = {}, owner = actor) =>
  createTransaction(owner, spent(extra), key(), true);
const stage = (extra: Extra = {}) =>
  createStage(actor, { idempotencyKey: key(), draft: spent(extra) });
const names = async () => (await listTags(actor)).items.map((tag) => tag.name);
const named = async (name: string) =>
  (await listTags(actor)).items.find((tag) => tag.name === name)!;
const on = (entry: { tags: { name: string }[] }) => entry.tags.map((tag) => tag.name);
const postingCount = (id: string) =>
  getDb().$count(postings, and(eq(postings.userId, actor.userId), eq(postings.transactionId, id)));
const history = async (entityId: string) =>
  getDb()
    .select()
    .from(auditEvents)
    .where(and(eq(auditEvents.userId, actor.userId), eq(auditEvents.entityId, entityId)))
    .orderBy(auditEvents.createdAt);
const commit = (...rows: { id: string; version: number }[]) =>
  commitStages(actor, {
    stagedIds: rows.map((row) => row.id),
    expectedVersions: Object.fromEntries(rows.map((row) => [row.id, row.version])),
    allowDuplicates: true,
    idempotencyKey: key(),
  });
const committedAs = (result: Awaited<ReturnType<typeof commit>>, stagedId: string) =>
  (result as { committed: { stagedId: string; transactionId: string }[] }).committed.find(
    (item) => item.stagedId === stagedId,
  )!.transactionId;
const picked = (...rows: { id: string; version: number }[]) => ({
  mode: "ids" as const,
  items: rows.map((row) => ({ id: row.id, expectedVersion: row.version })),
});
const editAll = (rows: { id: string; version: number }[], patch: Extra, extra: Extra = {}) =>
  bulkEditTransactions(actor, {
    selection: picked(...rows),
    patch,
    allowDuplicates: true,
    idempotencyKey: key(),
    ...extra,
  });

integration("tags", () => {
  beforeAll(() => database.create());
  afterAll(() => database.drop());
  beforeEach(async () => {
    actor = await person();
    checking = await account(actor, "Checking");
    savings = await account(actor, "Savings");
  });

  describe("on an entry", () => {
    it("are made by typing them, once each whatever the case or spacing", async () => {
      const first = await enter({ tagNames: ["Italy trip", "Work"] });
      const second = await enter({ tagNames: [" italy  TRIP ", "Italy Trip"] });
      expect(on(first)).toEqual(["Italy trip", "Work"]);
      expect(on(second)).toEqual(["Italy trip"]);
      expect(await names()).toEqual(["Italy trip", "Work"]);
      const [made] = await history((await named("Work")).id);
      expect(made).toMatchObject({ entityType: "tag", operation: "create_from_transaction" });
    });

    it("write no posting when they change, and move the version once", async () => {
      const entry = await enter({ tagNames: ["Italy trip"] });
      const before = await postingCount(entry.id);
      const { tags: _tags, ...rest } = entry;
      const edited = await updateTransaction(actor, entry.id, {
        expectedVersion: rest.version,
        draft: spent({ tagNames: ["Italy trip", "Owed to me"] }),
      });
      expect(on(edited)).toEqual(["Italy trip", "Owed to me"]);
      expect(edited.version).toBe(entry.version + 1);
      expect(await postingCount(entry.id)).toBe(before);
      const [, update] = await history(entry.id);
      const [was, is] = [update!.before, update!.after] as { tagIds: string[] }[];
      expect([was!.tagIds.length, is!.tagIds.length]).toEqual([1, 2]);
    });

    it("write nothing at all when they are the same in another order", async () => {
      const entry = await enter({ tagNames: ["A", "B"] });
      const again = await updateTransaction(actor, entry.id, {
        expectedVersion: entry.version,
        draft: spent({ tagNames: ["b", "a"] }),
      });
      expect(again.version).toBe(entry.version);
      expect(await history(entry.id)).toHaveLength(1);
    });

    it("are kept by an edit that says nothing of them, and taken off by an empty list", async () => {
      const entry = await enter({ tagNames: ["Work"] });
      const kept = await updateTransaction(actor, entry.id, {
        expectedVersion: entry.version,
        draft: spent({ notes: "Lunch" }),
      });
      expect(on(kept)).toEqual(["Work"]);
      const cleared = await updateTransaction(actor, entry.id, {
        expectedVersion: kept.version,
        draft: spent({ notes: "Lunch", tagIds: [] }),
      });
      expect(on(cleared)).toEqual([]);
      // Nothing else carried it, so it goes the way a category does.
      expect(await names()).toEqual([]);
    });

    it("belong to a part of a split as well, and follow the part by its id", async () => {
      const entry = await enter({
        tagNames: ["Italy trip"],
        legs: [
          { categoryName: "Food", amount: "20", tagNames: ["Owed to me"] },
          { categoryName: "Wine", amount: "10" },
        ],
      });
      expect(entry.legs.map((leg) => on(leg))).toEqual([["Owed to me"], []]);
      const before = await postingCount(entry.id);
      const edited = await updateTransaction(actor, entry.id, {
        expectedVersion: entry.version,
        draft: spent({
          legs: [
            { id: entry.legs[1]!.id, categoryId: entry.legs[1]!.categoryId, amount: "10" },
            { id: entry.legs[0]!.id, categoryId: entry.legs[0]!.categoryId, amount: "20" },
          ],
        }),
      });
      expect(on(edited)).toEqual(["Italy trip"]);
      expect(edited.legs.map((leg) => on(leg))).toEqual([[], ["Owed to me"]]);

      const relabeled = await updateTransaction(actor, entry.id, {
        expectedVersion: edited.version,
        draft: spent({
          legs: edited.legs.map(({ id, categoryId, amount }) => ({
            id,
            categoryId,
            amount,
            tagNames: ["Work"],
          })),
        }),
      });
      expect(relabeled.version).toBe(edited.version + 1);
      expect(relabeled.legs.map((leg) => on(leg))).toEqual([["Work"], ["Work"]]);
      expect(await postingCount(entry.id)).toBe(before);
      expect(await names()).toEqual(["Italy trip", "Work"]);
      const last = (await history(entry.id)).at(-1)!;
      expect((last.before as { legs: { tagIds: unknown }[] }).legs[1]!.tagIds).toHaveLength(1);
    });

    it("go on a transfer too", async () => {
      const moved = await createTransaction(
        actor,
        {
          type: "transfer",
          date: "2026-03-04",
          payee: "Set aside",
          description: null,
          fromAccountId: checking,
          toAccountId: savings,
          sourceAmount: "50",
          tagNames: ["Italy trip"],
        },
        key(),
      );
      expect(on(moved)).toEqual(["Italy trip"]);
    });

    it("are refused past the most one may carry, with a comma, and from somebody else", async () => {
      const many = Array.from({ length: MAX_ENTRY_TAGS + 1 }, (_, index) => `Tag ${index}`);
      await expect(enter({ tagNames: many })).rejects.toThrow(/At most 20 tags/);
      await expect(enter({ tagNames: ["One, two"] })).rejects.toThrow(/comma/);
      await expect(enter({ tagNames: ["One， two"] })).rejects.toThrow(/comma/);
      const other = await person();
      const theirs = await createTransaction(
        other,
        spent({ fromAccountId: await account(other, "Theirs"), tagNames: ["Private"] }),
        key(),
      );
      await expect(enter({ tagIds: [theirs.tags[0]!.id] })).rejects.toThrow(/tag was not found/);
      await expect(deleteTag(actor, theirs.tags[0]!.id, 1)).rejects.toThrow(/Tag not found/);
      expect(await names()).toEqual([]);
    });

    it("stay through a delete and a restore", async () => {
      const entry = await enter({
        tagNames: ["Italy trip"],
        legs: [
          { amount: "20", tagNames: ["Owed to me"] },
          { amount: "10", note: "Mine" },
        ],
      });
      const gone = await setTransactionDeleted(actor, entry.id, entry.version, true);
      expect(await names()).toEqual(["Italy trip", "Owed to me"]);
      const back = await setTransactionDeleted(actor, entry.id, gone.version, false);
      expect([on(back), ...back.legs.map((leg) => on(leg))]).toEqual([
        ["Italy trip"],
        ["Owed to me"],
        [],
      ]);
    });
  });

  describe("links", () => {
    it("are kept as typed, in order, and only http and https", async () => {
      const entry = await enter({
        links: ["https://drive.example.com/receipt/1", " HTTP://Example.com/a "],
      });
      expect(entry.links).toEqual(["https://drive.example.com/receipt/1", "http://example.com/a"]);
      for (const refused of [
        "javascript:alert(1)",
        "ftp://example.com/a",
        "example.com/a",
        "https://user:pass@example.com/",
      ]) {
        await expect(enter({ links: [refused] })).rejects.toThrow(/A link/);
      }
      await expect(
        enter({ links: Array.from({ length: 6 }, (_, index) => `https://example.com/${index}`) }),
      ).rejects.toThrow(/5 links/);
    });

    it("are kept by an edit that says nothing of them, and write no posting", async () => {
      const entry = await enter({ links: ["https://example.com/a"] });
      const before = await postingCount(entry.id);
      const kept = await updateTransaction(actor, entry.id, {
        expectedVersion: entry.version,
        draft: spent({ notes: "Lunch" }),
      });
      expect(kept.links).toEqual(["https://example.com/a"]);
      const cleared = await updateTransaction(actor, entry.id, {
        expectedVersion: kept.version,
        draft: spent({ notes: "Lunch", links: [] }),
      });
      expect(cleared.links).toEqual([]);
      expect(await postingCount(entry.id)).toBe(before);
    });
  });

  describe("in lists", () => {
    it("narrow the books to the entries that carry any of them", async () => {
      const whole = await enter({ tagNames: ["Italy trip"], payee: "Whole" });
      const part = await enter({
        payee: "Part",
        legs: [
          { amount: "20", tagNames: ["Italy trip"] },
          { amount: "10", tagNames: ["Italy trip"] },
        ],
      });
      const other = await enter({ payee: "Other", tagNames: ["Work"] });
      await enter({ payee: "None" });
      const [italy, work] = [await named("Italy trip"), await named("Work")];
      const listed = async (tagIds: string[]) =>
        (await listTransactions(actor, { limit: 50, tagIds })).items.map((row) => row.id).sort();
      expect(await listed([italy.id])).toEqual([whole.id, part.id].sort());
      expect(await listed([italy.id, work.id])).toEqual([whole.id, part.id, other.id].sort());
      expect((await listTagSummaries(actor)).items).toMatchObject([
        { name: "Italy trip", transactionCount: 2, stagedTransactionCount: 0, totalCount: 2 },
        { name: "Work", transactionCount: 1 },
      ]);
    });
  });

  describe("in a mass edit", () => {
    it("go on beside the ones a row has, and come off its parts as well", async () => {
      const plain = await enter({ tagNames: ["Work"] });
      const split = await enter({
        legs: [
          { amount: "20", tagNames: ["Work"] },
          { amount: "10", tagNames: ["Work", "Mine"] },
        ],
      });
      const work = await named("Work");
      const { updatedCount } = await editAll([plain, split], {
        addTagNames: ["Italy trip"],
        removeTagIds: [work.id],
      });
      expect(updatedCount).toBe(2);
      const [after, afterSplit] = [
        await getTransaction(actor, plain.id),
        await getTransaction(actor, split.id),
      ];
      expect(on(after)).toEqual(["Italy trip"]);
      expect(on(afterSplit)).toEqual(["Italy trip"]);
      expect(afterSplit.legs.map((leg) => on(leg))).toEqual([[], ["Mine"]]);
      expect(await names()).toEqual(["Italy trip", "Mine"]);
    });

    it("leave a row that has it already alone, and say so before anything is written", async () => {
      const has = await enter({ tagNames: ["Italy trip"] });
      const lacks = await enter();
      const patch = { addTagNames: ["italy trip"] };
      const planned = await editAll([has, lacks], patch, { dryRun: true });
      expect(planned.updatedCount).toBe(1);
      const made = await editAll([has, lacks], { addTagNames: ["New one"] }, { dryRun: true });
      expect(made.updatedCount).toBe(2);
      expect(await names()).toEqual(["Italy trip"]);
      expect((await editAll([has, lacks], patch)).updatedCount).toBe(1);
      expect((await getTransaction(actor, has.id)).version).toBe(has.version);
    });

    it("are refused by name where they would put too many on one", async () => {
      const full = await enter({
        payee: "Full",
        tagNames: Array.from({ length: MAX_ENTRY_TAGS }, (_, index) => `Tag ${index}`),
      });
      await expect(editAll([full], { addTagNames: ["One more"] })).rejects.toThrow(
        /more than 20 tags on the Full transaction/,
      );
      // One it already has is not one more.
      expect((await editAll([full], { addTagNames: ["tag 3"] })).updatedCount).toBe(0);
    });

    /**
     * A tag goes with the last thing that carries it, and here that is in the
     * first batch. The one after it found no such tag and turned every row
     * down, on that request and on each sent again to finish it.
     */
    it("come off more rows than one batch holds, whichever batch has the last of them", async () => {
      const rows = BATCH_ROWS + 20;
      const waiting = await stagedFrom(actor, {
        csv: [
          "Date,Payee,Amount",
          ...Array.from({ length: rows }, (_, row) => `2026-02-01,Shop ${row},-1.00`),
        ].join("\n"),
        fileName: "many.csv",
        defaultAccountId: checking,
        mapping: { date: "Date", payee: "Payee", amount: "Amount" },
        idempotencyKey: key(),
      });
      const [first, ...others] = [...waiting].sort();
      const entry = await enter({ tagNames: ["Trip"] });
      const trip = await named("Trip");
      const { draft } = await getStage(actor, first!);
      await updateStage(actor, first!, {
        draft: { ...draft, tagIds: [trip.id] },
        expectedVersion: 1,
      });
      await updateTransaction(actor, entry.id, {
        draft: spent({ tagNames: [] }),
        expectedVersion: entry.version,
      });
      const queue = [{ id: first!, version: 2 }, ...others.map((id) => ({ id, version: 1 }))];
      const unwanted = { removeTagIds: [randomUUID()], date: "2026-02-02" };
      const editQueue = (patch: Extra) =>
        bulkEditStages(actor, { selection: picked(...queue), patch, idempotencyKey: key() });
      await expect(editQueue(unwanted)).rejects.toThrow(/^That tag was not found/);
      expect(await editQueue({ removeTagIds: [trip.id], date: "2026-02-02" })).toMatchObject({
        updatedCount: rows,
      });
      expect(await names()).toEqual([]);

      const { committed } = (await commit(
        ...queue.map(({ id, version }) => ({ id, version: version + 1 })),
      )) as { committed: { transactionId: string }[] };
      const books = committed
        .map(({ transactionId }) => ({ id: transactionId, version: 1 }))
        .sort((left, right) => (left.id < right.id ? -1 : 1));
      await editAll(books.slice(0, 1), { addTagNames: ["Trip"] });
      books[0]!.version = 2;
      await expect(editAll(books, unwanted)).rejects.toThrow(/^That tag was not found/);
      const { id } = await named("Trip");
      expect((await editAll(books, { removeTagIds: [id], date: "2026-02-03" })).updatedCount).toBe(
        rows,
      );
      expect(await names()).toEqual([]);
    }, 60_000);

    it("select by tag, the whole of a filter", async () => {
      await enter({ tagNames: ["Italy trip"] });
      await enter({ tagNames: ["Italy trip"], payee: "Hotel" });
      await enter({ payee: "Elsewhere" });
      const filter = { tagIds: [(await named("Italy trip")).id] };
      const seen = await getBulkTransactionSelection(actor, { filter, excludedIds: [] });
      expect(seen.count).toBe(2);
      const edited = await bulkEditTransactions(actor, {
        selection: {
          mode: "filter",
          filter,
          excludedIds: [],
          expectedCount: seen.count,
          expectedFingerprint: seen.fingerprint,
        },
        patch: { addTagNames: ["Work"] },
        idempotencyKey: key(),
      });
      expect(edited.updatedCount).toBe(2);
    });
  });

  describe("in the queue", () => {
    it("wait by name, and are made by the commit rather than by the row", async () => {
      const rows = [
        await stage({ tagNames: ["Italy trip"], links: ["https://example.com/a"] }),
        await stage({
          payee: "Hotel",
          legs: [
            { amount: "20", tagNames: ["Italy trip"] },
            { amount: "10", note: "Bar" },
          ],
        }),
      ];
      expect(rows.map((row) => row.validationIssues)).toEqual([[], []]);
      expect(await names()).toEqual([]);
      const done = await commit(...rows);
      expect(await names()).toEqual(["Italy trip"]);
      const [first, second] = await Promise.all(
        rows.map((row) => getTransaction(actor, committedAs(done, row.id))),
      );
      expect([on(first!), first!.links]).toEqual([["Italy trip"], ["https://example.com/a"]]);
      expect(on(second!.legs[0]!)).toEqual(["Italy trip"]);
    });

    it("are found by name once the tag has been made", async () => {
      const waiting = await stage({ tagNames: ["italy  trip"] });
      await stage({ payee: "Elsewhere" });
      await enter({ tagNames: ["Italy trip"] });
      const italy = await named("Italy trip");
      const { items } = await listStages(actor, { limit: 50, tagIds: [italy.id] });
      expect(items.map((row) => row.id)).toEqual([waiting.id]);
      expect((await listTagSummaries(actor)).items).toMatchObject([
        { transactionCount: 1, stagedTransactionCount: 1, totalCount: 2 },
      ]);
      const selection = await previewBulkStageSelection(actor, {
        filter: { tagIds: [italy.id] },
        excludedIds: [],
      });
      expect(selection.count).toBe(1);
      // Taking the tag off takes the name off too, or committing would put it back.
      await bulkEditStages(actor, {
        selection: picked(waiting),
        patch: { removeTagIds: [italy.id] },
        idempotencyKey: key(),
      });
      const draft = (await getStage(actor, waiting.id)).draft as Record<string, unknown>;
      expect([draft.tagIds, draft.tagNames]).toEqual([undefined, undefined]);
    });

    it("are proposed in a mass edit without being made", async () => {
      const row = await stage();
      await bulkEditStages(actor, {
        selection: picked(row),
        patch: { addTagNames: ["Work"] },
        idempotencyKey: key(),
      });
      expect((await getStage(actor, row.id)).draft).toMatchObject({ tagNames: ["Work"] });
      expect(await names()).toEqual([]);
    });

    it("say what is wrong on a row a mass edit gives too many", async () => {
      const row = await stage({
        tagNames: Array.from({ length: MAX_ENTRY_TAGS }, (_, index) => `Tag ${index}`),
      });
      await bulkEditStages(actor, {
        selection: picked(row),
        patch: { addTagNames: ["One more"] },
        idempotencyKey: key(),
      });
      const after = await getStage(actor, row.id);
      expect(after.validationIssues).toMatchObject([{ message: "At most 20 tags" }]);
      await expect(commit(after)).rejects.toThrow();
    });

    it("are kept by an edit that says nothing of them", async () => {
      const row = await stage({ tagNames: ["Work"], links: ["https://example.com/a"] });
      const kept = await updateStage(actor, row.id, {
        draft: spent({ notes: "Lunch" }),
        expectedVersion: row.version,
      });
      expect(kept.draft).toMatchObject({ tagNames: ["Work"], links: ["https://example.com/a"] });
      const same = await updateStage(actor, row.id, {
        draft: spent({ notes: "Lunch", tagNames: ["Work"], links: ["https://example.com/a"] }),
        expectedVersion: kept.version,
      });
      expect(same.version).toBe(kept.version);
      const cleared = await updateStage(actor, row.id, {
        draft: spent({ notes: "Lunch", tagIds: [], links: [] }),
        expectedVersion: kept.version,
      });
      expect(cleared.draft).not.toHaveProperty("tagNames");
      expect(cleared.draft).not.toHaveProperty("links");
    });

    it("keep an unreadable tag or link on the row, with what is wrong with it", async () => {
      const row = await stage({ tagNames: "Work", links: ["javascript:alert(1)"] });
      expect((row.validationIssues as { field: string }[]).map((issue) => issue.field)).toEqual([
        "links.0",
        "tagNames",
      ]);
      expect(row.draft).toMatchObject({ tagNames: "Work", links: ["javascript:alert(1)"] });
    });
  });

  describe("renamed, merged and deleted", () => {
    /** One of everything that can name a tag, all of them naming this one. */
    const everywhere = async (name: string) => {
      const entry = await enter({ tagNames: [name] });
      const { id } = await named(name);
      const split = await enter({
        payee: "Split",
        legs: [
          { amount: "20", tagIds: [id] },
          { amount: "10", note: "Bar" },
        ],
      });
      const byId = await stage({ payee: "By id", tagIds: [id] });
      const byName = await stage({ payee: "By name" });
      // As a file that came before the tag did left it.
      await getDb()
        .update(stagedTransactions)
        .set({ draft: spent({ payee: "By name", tagNames: [name.toUpperCase()] }) })
        .where(eq(stagedTransactions.id, byName.id));
      const template = await createTransactionTemplate(actor, {
        name: `Template ${name}`,
        draft: { payee: "Trattoria", tagNames: [name] },
      });
      const recurrence = await createRecurrence(actor, {
        name: `Monthly ${name}`,
        schedule: {
          frequency: "monthly",
          interval: 1,
          anchorDate: "2027-03-01",
          monthPolicy: "last_day",
          weekendPolicy: "allow",
        },
        shape: {
          type: "withdrawal",
          payee: "Standing",
          amount: "20",
          fromAccountId: checking,
          legs: [
            { amount: "15", tagIds: [id] },
            { amount: "5", note: "Fee" },
          ],
        },
      } as never);
      expect(template.draft).toEqual({ payee: "Trattoria", tagIds: [id] });
      return { id, entry, split, byId, byName, template, recurrence };
    };
    const carried = async (all: Awaited<ReturnType<typeof everywhere>>) => {
      const stagedTags = async (id: string) => {
        const { draft } = await getStage(actor, id);
        return [draft.tagIds, draft.tagNames];
      };
      const { shape } = await getRecurrence(actor, all.recurrence.id);
      return {
        entry: on(await getTransaction(actor, all.entry.id)),
        split: (await getTransaction(actor, all.split.id)).legs.map((leg) => on(leg)),
        byId: await stagedTags(all.byId.id),
        byName: await stagedTags(all.byName.id),
        template: (await getTransactionTemplate(actor, all.template.id)).draft.tagIds,
        recurrence: shape.legs!.map((leg) => leg.tagIds),
      };
    };

    it("renaming touches no entry, and gives a row waiting under the old name the tag", async () => {
      const all = await everywhere("Italy");
      const { version } = await named("Italy");
      const renamed = await updateTag(actor, all.id, {
        name: "Italy 2026",
        expectedVersion: version,
      });
      expect(renamed).toMatchObject({ name: "Italy 2026", version: version + 1 });
      expect((await getTransaction(actor, all.entry.id)).version).toBe(all.entry.version);
      expect(await carried(all)).toEqual({
        entry: ["Italy 2026"],
        split: [["Italy 2026"], []],
        byId: [[all.id], undefined],
        byName: [[all.id], undefined],
        template: [all.id],
        recurrence: [[all.id], undefined],
      });
      expect((await getStage(actor, all.byId.id)).version).toBe(all.byId.version);
      const same = await updateTag(actor, all.id, {
        name: "Italy 2026",
        expectedVersion: renamed.version,
      });
      expect(same.version).toBe(renamed.version);
      // The template and the recurring transaction name it by its id, so
      // neither of them changed and neither has a line in the history saying so.
      expect(await history(all.template.id)).toHaveLength(1);
      expect(await history(all.recurrence.id)).toHaveLength(1);
      await enter({ tagNames: ["Work"] });
      await expect(
        updateTag(actor, all.id, { name: "WORK", expectedVersion: renamed.version }),
      ).rejects.toThrow(/already exists/);
      await expect(
        updateTag(actor, all.id, { name: "Spain", expectedVersion: version }),
      ).rejects.toMatchObject({ code: "STALE_VERSION" });
    });

    it("merging puts the target on everything once, and says how many", async () => {
      const all = await everywhere("Italy");
      const both = await enter({ payee: "Both", tagNames: ["Italia", "Italy", "Work"] });
      const [target, source] = [await named("Italia"), await named("Italy")];
      const request = {
        sourceTagIds: [source.id],
        targetTagId: target.id,
        expectedVersions: { [source.id]: source.version },
        targetExpectedVersion: target.version,
        idempotencyKey: key(),
      };
      const merged = await mergeTags(actor, request);
      expect(merged).toMatchObject({
        targetTag: { id: target.id, name: "Italia" },
        updatedTransactionCount: 3,
        updatedStagedTransactionCount: 2,
      });
      expect(await mergeTags(actor, request)).toEqual(merged);
      expect(await names()).toEqual(["Italia", "Work"]);
      expect(on(await getTransaction(actor, both.id)).sort()).toEqual(["Italia", "Work"]);
      expect((await getTransaction(actor, both.id)).version).toBe(both.version + 1);
      expect(await carried(all)).toEqual({
        entry: ["Italia"],
        split: [["Italia"], []],
        byId: [[target.id], undefined],
        byName: [[target.id], undefined],
        template: [target.id],
        recurrence: [[target.id], undefined],
      });
      const splitNow = await getTransaction(actor, all.split.id);
      expect([splitNow.version, on(splitNow)]).toEqual([all.split.version + 1, []]);
      const last = (await history(all.split.id)).at(-1)!;
      expect(last.operation).toBe("tag_merge");
      expect((last.after as { legs: { tagIds: string[] }[] }).legs[0]!.tagIds).toEqual([target.id]);
      expect((await getStage(actor, all.byId.id)).version).toBe(all.byId.version + 1);
    });

    it("deleting takes it off everything and leaves the entries as they are", async () => {
      const all = await everywhere("Italy");
      const before = await postingCount(all.entry.id);
      const deleted = await setTransactionDeleted(
        actor,
        (await enter({ payee: "Gone", tagIds: [all.id] })).id,
        1,
        true,
      );
      const { version } = await named("Italy");
      await expect(deleteTag(actor, all.id, version + 1)).rejects.toMatchObject({
        code: "STALE_VERSION",
      });
      expect(await deleteTag(actor, all.id, version)).toEqual({
        id: all.id,
        deleted: true,
        updatedTransactionCount: 3,
        updatedStagedTransactionCount: 2,
      });
      expect(await names()).toEqual([]);
      expect(await carried(all)).toEqual({
        entry: [],
        split: [[], []],
        byId: [undefined, undefined],
        byName: [undefined, undefined],
        template: undefined,
        recurrence: [undefined, undefined],
      });
      expect(await postingCount(all.entry.id)).toBe(before);
      const back = await setTransactionDeleted(actor, deleted.id, deleted.version + 1, false);
      expect(on(back)).toEqual([]);
    });
  });

  /**
   * A saved filter is the one thing that names a tag and is not an entry of any
   * kind, so it is the one an edit to the entries can leave naming nothing.
   */
  describe("in a saved filter", () => {
    const filterOn = (name: string, tagIds: string[]) =>
      createSavedFilter(actor, { page: "transactions", name, filters: { tagIds } });
    const filters = async () =>
      Object.fromEntries(
        (await listSavedFilters(actor)).items.map(({ name, filters, missing }) => [
          name,
          [filters.tagIds, missing.tagIds],
        ]),
      );

    it("are followed there by a merge and a deletion", async () => {
      await enter({ tagNames: ["Italia", "Italy", "Work"] });
      const [target, source, work] = [
        await named("Italia"),
        await named("Italy"),
        await named("Work"),
      ];
      await filterOn("The trip", [source.id]);
      await filterOn("Both", [work.id, source.id, target.id]);
      await mergeTags(actor, {
        sourceTagIds: [source.id],
        targetTagId: target.id,
        expectedVersions: { [source.id]: source.version },
        targetExpectedVersion: target.version,
        idempotencyKey: key(),
      });
      expect(await filters()).toEqual({
        "The trip": [[target.id], []],
        Both: [[work.id, target.id], []],
      });
      await deleteTag(actor, target.id, target.version);
      // The first would show every entry there is under the trip's name, so it
      // keeps what it named and says that it has gone.
      expect(await filters()).toEqual({
        "The trip": [[target.id], [target.id]],
        Both: [[work.id], []],
      });
    });

    it("are kept by it when an edit takes the last one off", async () => {
      const entry = await enter({ tagNames: ["Lisbon", "Work"] });
      const { id } = await named("Lisbon");
      await filterOn("Lisbon", [id]);
      await updateTransaction(actor, entry.id, {
        expectedVersion: entry.version,
        draft: spent({ tagIds: [] }),
      });
      expect(await names()).toEqual(["Lisbon"]);
      expect(await filters()).toEqual({ Lisbon: [[id], []] });
    });
  });

  it("a link is written, listed and exported, and never opened", async () => {
    const asked: string[] = [];
    const server = createServer((request, response) => {
      asked.push(request.url ?? "");
      response.end("ok");
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const { port } = server.address() as AddressInfo;
      const link = `http://127.0.0.1:${port}/receipt`;
      expect((await fetch(`${link}?by=test`)).ok).toBe(true);
      const entry = await enter({ links: [link] });
      const [row] = [await stage({ links: [link] })];
      await commit(row!);
      await updateTransaction(actor, entry.id, {
        draft: spent({ links: [link, `${link}/2`] }),
        expectedVersion: entry.version,
      });
      const { csv } = await exportTransactionsCsv(actor, {});
      await stageCsv(actor, {
        csv,
        fileName: "links.csv",
        defaultAccountId: checking,
        allowDuplicates: true,
        idempotencyKey: key(),
      });
      await listTransactions(actor, { limit: 10 });
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(asked).toEqual(["/receipt?by=test"]);
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });

  describe("on a template or a recurring transaction", () => {
    it("are kept by an edit that says nothing of them, and hold the tag", async () => {
      const { tags: made } = await enter({ tagNames: ["Work"] });
      const template = await createTransactionTemplate(actor, {
        name: "Lunch",
        draft: { payee: "Trattoria", tagIds: [made[0]!.id] },
      });
      const kept = await updateTransactionTemplate(actor, template.id, {
        draft: { payee: "Osteria" },
        expectedVersion: template.version,
      });
      expect(kept.draft).toEqual({ payee: "Osteria", tagIds: [made[0]!.id] });
      const patched = await bulkEditTransactionTemplates(actor, {
        selection: { items: [{ id: template.id, expectedVersion: kept.version }] },
        patch: { addTagNames: ["Not here yet"], removeTagIds: [made[0]!.id] },
        idempotencyKey: key(),
      });
      expect(patched.changedCount).toBe(1);
      expect((await getTransactionTemplate(actor, template.id)).draft).toEqual({
        payee: "Osteria",
        tagNames: ["Not here yet"],
      });
      await expect(
        createTransactionTemplate(actor, { name: "Bad", draft: { tagIds: [randomUUID()] } }),
      ).rejects.toThrow(/tag was not found/);

      const recurrence = await createRecurrence(actor, {
        name: "Standing",
        schedule: {
          frequency: "monthly",
          interval: 1,
          anchorDate: "2027-03-01",
          monthPolicy: "last_day",
          weekendPolicy: "allow",
        },
        shape: spentShape({ tagIds: [made[0]!.id] }),
      } as never);
      const edited = await updateRecurrence(actor, recurrence.id, {
        shape: spentShape({ notes: "Later" }),
        expectedVersion: recurrence.version,
      });
      expect(edited.shape.tagIds).toEqual([made[0]!.id]);
    });
    const spentShape = (extra: Extra) => ({
      type: "withdrawal",
      payee: "Standing",
      amount: "20",
      fromAccountId: checking,
      ...extra,
    });
  });

  describe("through a join", () => {
    it("are kept from both halves, and go back to the one each was on", async () => {
      const out = await enter({
        tagNames: ["Work"],
        links: ["https://example.com/out"],
        amount: "75",
      });
      const into = await createStage(actor, {
        idempotencyKey: key(),
        draft: {
          type: "deposit",
          date: "2026-03-04",
          payee: "Arrived",
          toAccountId: savings,
          amount: "75",
          tagNames: ["Italy trip"],
          links: ["https://example.com/in"],
        },
      });
      const join = await joinTransfer(actor, {
        stagedId: into.id,
        expectedVersion: into.version,
        other: { kind: "committed", id: out.id, expectedVersion: out.version },
        idempotencyKey: key(),
      });
      const transfer = await getTransaction(actor, out.id);
      expect(on(transfer)).toEqual(["Work", "Italy trip"]);
      expect(transfer.links).toEqual(["https://example.com/out", "https://example.com/in"]);
      await undoTransferJoin(actor, join.id, transfer.version);
      const apart = await getTransaction(actor, out.id);
      expect([on(apart), apart.links]).toEqual([["Work"], ["https://example.com/out"]]);
      expect((await getStage(actor, into.id)).draft).toMatchObject({
        links: ["https://example.com/in"],
      });
    });
  });

  it("a join that would leave more links or tags than one entry holds says which", async () => {
    const pair = async (out: Extra, into: Extra) => {
      const from = await enter({ amount: "75", ...out });
      const to = await createStage(actor, {
        idempotencyKey: key(),
        draft: {
          type: "deposit",
          date: "2026-03-04",
          payee: "Arrived",
          toAccountId: savings,
          amount: "75",
          ...into,
        },
      });
      return joinTransfer(actor, {
        stagedId: to.id,
        expectedVersion: to.version,
        other: { kind: "committed", id: from.id, expectedVersion: from.version },
        idempotencyKey: key(),
      });
    };
    const links = (from: string) => [1, 2, 3].map((each) => `https://example.com/${from}/${each}`);
    await expect(pair({ links: links("a") }, { links: links("b") })).rejects.toThrow(
      "Together these two have 6 links, and one transaction holds 5. Take some off one of them first.",
    );
    const tagged = (from: string) =>
      Array.from({ length: MAX_ENTRY_TAGS - 5 }, (_, each) => `${from} ${each}`);
    await expect(pair({ tagNames: tagged("a") }, { tagNames: tagged("b") })).rejects.toThrow(
      /^Together these two have 30 tags, and one transaction holds 20\./,
    );
  });

  describe("proposed on an entry that is there", () => {
    it("are shown by name, new ones marked, and made by the commit", async () => {
      const entry = await enter({ tagNames: ["Work"] });
      const agent: Actor = { ...actor, source: "mcp" };
      const proposal = await createProposal(agent, {
        kind: "update_transaction",
        transactionId: entry.id,
        expectedVersion: entry.version,
        draft: spent({ tagNames: ["work", "Italy trip"], links: ["https://example.com/a"] }),
        idempotencyKey: key(),
      });
      expect(await names()).toEqual(["Work"]);
      const [shown] = (await getProposal(actor, proposal.id)).transactions;
      expect(shown!.changes).toEqual([
        {
          field: "tags",
          before: [{ text: "Work" }],
          after: [{ text: "Work" }, { text: "Italy trip", isNew: true }],
        },
        { field: "links", before: [], after: [{ text: "https://example.com/a" }] },
      ]);
      await commitProposal(actor, { id: proposal.id, idempotencyKey: key() });
      expect(on(await getTransaction(actor, entry.id))).toEqual(["Work", "Italy trip"]);

      const now = await getTransaction(actor, entry.id);
      const off = await createProposal(agent, {
        kind: "update_transaction",
        transactionId: entry.id,
        expectedVersion: now.version,
        draft: spent({ tagIds: [], links: now.links }),
        idempotencyKey: key(),
      });
      await commitProposal(actor, { id: off.id, idempotencyKey: key() });
      expect(on(await getTransaction(actor, entry.id))).toEqual([]);
      const last = await getTransaction(actor, entry.id);
      const mass = await createProposal(agent, {
        kind: "bulk_edit_transactions",
        selection: picked(last),
        patch: { addTagNames: ["Work"] },
        idempotencyKey: key(),
      });
      const [entryShown] = (await getProposal(actor, mass.id)).transactions;
      expect(entryShown!.changes).toEqual([
        { field: "tags", before: [], after: [{ text: "Work", isNew: true }] },
      ]);
    });

    it("hold their tags while they wait, when the last entry carrying one drops it", async () => {
      const agent: Actor = { ...actor, source: "mcp" };
      const said = (tag: string) => ({ tagNames: [tag] });
      for (const [tag, asked] of [
        ["Edited", (tagName: string) => ({ draft: spent({ payee: "Ferry", ...said(tagName) }) })],
        ["Mass", (tagName: string) => ({ patch: { addTagNames: [tagName] } })],
      ] as const) {
        const last = await enter({ payee: `Last with ${tag}`, ...said(tag) });
        const entry = await enter({ payee: "Ferry" });
        const proposal = await createProposal(agent, {
          idempotencyKey: key(),
          ...("draft" in asked(tag)
            ? {
                kind: "update_transaction",
                transactionId: entry.id,
                expectedVersion: entry.version,
              }
            : { kind: "bulk_edit_transactions", selection: picked(entry) }),
          ...asked(tag),
        });
        await updateTransaction(actor, last.id, {
          expectedVersion: last.version,
          draft: spent({ payee: last.payee, tagIds: [] }),
        });
        expect(await names()).toContain(tag);
        await commitProposal(actor, { id: proposal.id, idempotencyKey: key() });
        expect(on(await getTransaction(actor, entry.id))).toEqual([tag]);
      }
    });
  });

  describe("in a file", () => {
    /** One entry with a tag on the whole and on a part, one with links, and one with neither. */
    const three = async () => {
      await enter({
        payee: "Split",
        tagNames: ["=Work", "Italy trip"],
        legs: [
          { amount: "20", tagNames: ["Owed to me"] },
          { amount: "10", note: "Bar" },
        ],
      });
      await enter({ payee: "Linked", links: ["https://example.com/a,b", "https://example.com/c"] });
      await enter({ payee: "Plain" });
    };
    const read = async (owner: Actor) =>
      Object.fromEntries(
        (await listTransactions(owner, { limit: 50 })).items.map((entry) => [
          entry.payee,
          [on(entry), entry.legs.map((leg) => on(leg)), entry.links],
        ]),
      );
    const asWritten = {
      Split: [["=Work", "Italy trip"], [["Owed to me"], []], []],
      Linked: [[], [], ["https://example.com/a,b", "https://example.com/c"]],
      Plain: [[], [], []],
    };

    it("survive a CSV, which shows them to somebody reading it", async () => {
      await three();
      const { csv } = await exportTransactionsCsv(actor, {});
      expect(csv.split("\r\n")[0]).toMatch(/,account_name,tags,links,/);
      expect(csv).toContain('"\'=Work, Italy trip"');
      const other = await person();
      const into = await account(other, "Checking");
      const stagedIds = await stagedFrom(other, {
        csv,
        fileName: "export.csv",
        defaultAccountId: into,
        idempotencyKey: key(),
      });
      expect((await listTags(other)).items).toEqual([]);
      await commitStages(other, {
        stagedIds,
        expectedVersions: Object.fromEntries(stagedIds.map((id) => [id, 1])),
        idempotencyKey: key(),
      });
      expect(await read(other)).toEqual(asWritten);
      expect((await listTags(other)).items).toHaveLength(3);
    });

    it("come in from another program's column", async () => {
      const csv = [
        "Date,Merchant,Category,Account,Original Statement,Notes,Amount,Tags,Owner",
        '2026-02-01,Grocer,Food,Checking,GROCER 12,,-10.00,"Italy trip, Work",Sam',
        "2026-02-02,Grocer,Food,Checking,GROCER 12,,-11.00,,Sam",
      ].join("\n");
      const stagedIds = await stagedFrom(actor, {
        csv,
        fileName: "monarch.csv",
        defaultAccountId: checking,
        mapping: { date: "Date", payee: "Merchant", amount: "Amount", tags: "Tags" },
        idempotencyKey: key(),
      });
      const drafts = (await Promise.all(stagedIds.map((id) => getStage(actor, id)))).map(
        ({ draft }) => draft.tagNames,
      );
      expect(drafts).toEqual([["Italy trip", "Work"], undefined]);
    });

    it("count toward what one Simple Balance file may carry by name, as they are in it", async () => {
      const long = Array.from({ length: MAX_ENTRY_TAGS }, (_, each) => `${each}`.padEnd(110, "x"));
      const size = (kind: "entries" | "staged", maxContentBytes: number) =>
        exportLedgerFile(actor, { kinds: [kind] }, { maxRows: 100, maxContentBytes });
      const [whole, part] = [long.slice(0, 10), long.slice(10)];
      await enter({ tagNames: whole });
      await enter({ legs: [{ amount: "20", tagNames: part }, { amount: "10" }] });
      await stage({ tagIds: await Promise.all(whole.map(async (name) => (await named(name)).id)) });
      // Ten names of 110 characters are 1,100, and their ids are under 400.
      await expect(size("entries", 2_000)).rejects.toThrow(/one export carries at most 2,000/);
      await expect(size("staged", 1_000)).rejects.toThrow(/one export carries at most 1,000/);
      expect((await size("entries", 4_000)).rowCount).toBe(2);
    });

    it("survive a Simple Balance file, added or moved, with what repeats them", async () => {
      await three();
      const { id: workId } = await named("=Work");
      await createTransactionTemplate(actor, {
        name: "Lunch",
        draft: {
          payee: "Trattoria",
          tagIds: [workId],
          legs: [{ categoryName: "Food", tagNames: ["Owed to me"] }, { categoryName: "Wine" }],
        },
      });
      await createRecurrence(actor, {
        name: "Rent",
        schedule: {
          frequency: "monthly",
          interval: 1,
          anchorDate: "2027-03-01",
          monthPolicy: "last_day",
          weekendPolicy: "allow",
        },
        shape: {
          type: "withdrawal",
          payee: "Landlord",
          amount: "20",
          fromAccountId: checking,
          tagIds: [workId],
        },
      } as never);
      await stage({ payee: "Waiting", tagNames: ["New one"], links: ["https://example.com/w"] });
      const { ledgerFile } = await exportLedgerFile(
        actor,
        { kinds: ledgerFileKinds.filter((kind) => kind !== "history") },
        { maxRows: 1000, maxContentBytes: LEDGER_FILE_CONTENT_MAX_BYTES },
      );
      const file = JSON.parse(ledgerFile);
      expect(ledgerFile).not.toContain(workId);
      expect(file.entries.map((entry: { tagNames?: string[] }) => entry.tagNames)).toEqual(
        expect.arrayContaining([["=Work", "Italy trip"], undefined]),
      );

      const held = async (owner: Actor) => {
        const tagged = new Map((await listTags(owner)).items.map((tag) => [tag.id, tag.name]));
        const said = ({ tagIds, tagNames }: { tagIds?: unknown; tagNames?: unknown }) => [
          ...((tagIds as string[]) ?? []).map((id) => tagged.get(id)),
          ...((tagNames as string[]) ?? []),
        ];
        const [template] = await listTransactionTemplates(owner);
        const [recurrence] = (await listRecurrences(owner)).items;
        return [
          said(template!.draft),
          said(template!.draft.legs![0]!),
          said(recurrence!.shape as object),
        ];
      };

      const moved = await person();
      await moveLedgerFile(moved, {
        ledgerFile,
        fileName: "move.json",
        idempotencyKey: key(),
      });
      expect(await read(moved)).toEqual(asWritten);
      expect(await held(moved)).toEqual([["=Work"], ["Owed to me"], ["=Work"]]);
      const [waiting] = (await listStages(moved, { limit: 10 })).items;
      expect(waiting!.draft).toMatchObject({
        tagNames: ["New one"],
        links: ["https://example.com/w"],
      });
      const balance = async (owner: Actor) =>
        (await listAccounts(owner)).map((each) => [each.name, each.balance]);
      expect(await balance(moved)).toEqual(await balance(actor));

      const added = await person();
      await addLedgerFile(added, { ledgerFile, fileName: "add.json", idempotencyKey: key() });
      expect(await held(added)).toEqual([["=Work"], ["Owed to me"], ["=Work"]]);
      const rows = (await listStages(added, { limit: 50 })).items;
      await commitStages(added, {
        stagedIds: rows.map((row) => row.id),
        expectedVersions: Object.fromEntries(rows.map((row) => [row.id, row.version])),
        idempotencyKey: key(),
      });
      expect(await read(added)).toMatchObject(asWritten);

      // The same template is the same one here, and one whose tags differ is not.
      const outcomes = async () =>
        (await previewLedgerFile(added, { ledgerFile })).plan.records.flatMap((record) =>
          record.kind === "template" ? [record.outcome] : [],
        );
      expect(await outcomes()).toEqual(["exists"]);
      const [template] = await listTransactionTemplates(added);
      await updateTransactionTemplate(added, template!.id, {
        draft: { ...template!.draft, tagNames: [] },
        expectedVersion: template!.version,
      });
      expect(await outcomes()).toEqual(["duplicate"]);
    });
  });

  it("leave every balance and every currency's books as they were", async () => {
    const entry = await enter({ tagNames: ["A"] });
    await editAll([entry], { addTagNames: ["B"] });
    const { id, version } = await named("A");
    await deleteTag(actor, id, version);
    const { rows } = await getDb().execute(sql`
      select currency from posting where user_id = ${actor.userId}
      group by currency having sum(amount) <> 0`);
    expect(rows).toEqual([]);
    expect(await postingCount(entry.id)).toBe(2);
  });
});
