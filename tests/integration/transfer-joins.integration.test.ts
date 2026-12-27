import { randomUUID } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { Actor, StagedStatus } from "../../src/shared/domain.js";
import { getDb } from "../../src/server/db/client.js";
import { auditEvents, stagedTransactions, transactions, user } from "../../src/server/db/schema.js";
import {
  createAccount,
  listAccounts,
  setAccountArchived,
} from "../../src/server/services/accounts.js";
import {
  createCategory,
  mergeCategories,
  setCategoryArchived,
  updateCategory,
} from "../../src/server/services/categories.js";
import { exportTransactionsCsv, stageCsv } from "../../src/server/services/import-export.js";
import { addLedgerFile, exportLedgerFile } from "../../src/server/services/ledger-file.js";
import { mergePayees } from "../../src/server/services/payees.js";
import {
  commitProposal,
  createProposal,
  getProposal,
} from "../../src/server/services/proposals.js";
import {
  commitStages,
  createStage,
  deleteStages,
  getStage,
  getStagedDuplicateReview,
  listStages,
  updateStage,
} from "../../src/server/services/staging.js";
import {
  exportStatementFile,
  stageStatementFile,
} from "../../src/server/services/statement-file.js";
import {
  createTransactionTemplate,
  deleteTransactionTemplate,
} from "../../src/server/services/transaction-templates.js";
import {
  bulkEditTransactions,
  createTransaction,
  getTransaction,
  listTransactions,
  setTransactionDeleted,
  updateTransaction,
} from "../../src/server/services/transactions.js";
import {
  declineTransfer,
  getTransferJoin,
  getTransferMatches,
  joinTransfer,
  undoTransferJoin,
} from "../../src/server/services/transfer-matches.js";
import { ofxFile } from "../support/statement-files.js";
import { scratchDatabase } from "./support/scratch-database.js";

const integration = describe.skipIf(!process.env.TEST_DATABASE_URL);
const database = scratchDatabase("transfer_joins");

type Row = { id: string; version: number };
let actor: Actor;
let checking: string;
let card: string;
let savings: string;
let euros: string;

const person = async (): Promise<Actor> => {
  const id = randomUUID();
  await getDb()
    .insert(user)
    .values({ id, name: id, email: `${id}@example.com`, emailVerified: true });
  return { userId: id, source: "web" };
};
const key = () => randomUUID();

const left = (amount: string, extra: Record<string, unknown> = {}) => ({
  type: "withdrawal" as const,
  date: "2026-03-03",
  payee: "CARD AUTOPAY",
  description: null,
  fromAccountId: checking,
  amount,
  ...extra,
});
const arrived = (amount: string, extra: Record<string, unknown> = {}) => ({
  type: "deposit" as const,
  date: "2026-03-05",
  payee: "Payment received",
  description: null,
  toAccountId: card,
  amount,
  ...extra,
});
const stage = async (draft: Record<string, unknown>) =>
  (await createStage(actor, { idempotencyKey: key(), draft })) as unknown as Row;
const enter = (draft: Parameters<typeof createTransaction>[1]) =>
  createTransaction(actor, draft, key(), true);
const everyVersion = (rows: readonly Row[]) => ({
  stagedIds: rows.map(({ id }) => id),
  expectedVersions: Object.fromEntries(rows.map(({ id, version }) => [id, version])),
});
const commit = (...rows: Row[]) =>
  commitStages(actor, { ...everyVersion(rows), idempotencyKey: key() });
const offered = async (id: string, wider = false) => {
  const { matches } = await getTransferMatches(actor, id, { wider: wider ? "true" : undefined });
  return matches.map((match) => match.id);
};
const listed = async (id: string) =>
  (await listStages(actor, { limit: 200 })).items.find((row) => row.id === id)!;
const queued = async (validity?: string) =>
  (await listStages(actor, { limit: 200, validity })).items.map((row) => row.id).sort();
const join = (row: Row, other: Row, kind: "staged" | "committed" = "staged", extra = {}) =>
  joinTransfer(actor, {
    stagedId: row.id,
    expectedVersion: row.version,
    other: { kind, id: other.id, expectedVersion: other.version },
    idempotencyKey: key(),
    ...extra,
  });
const statusOf = async (id: string) => {
  const [row] = await getDb()
    .select()
    .from(stagedTransactions)
    .where(eq(stagedTransactions.id, id));
  return row!;
};
const balances = async () =>
  Object.fromEntries((await listAccounts(actor)).map((each) => [each.name, Number(each.balance)]));
const entries = async () => (await listTransactions(actor, { limit: 100 })).items;
/** Each currency whose postings do not come to nothing, of which there may never be one. */
const unsettled = async () =>
  (
    await getDb().execute(sql`
      select currency from posting where user_id = ${actor.userId}
      group by user_id, currency having sum(amount) <> 0
    `)
  ).rows;
const status = async (id: string): Promise<StagedStatus> => (await statusOf(id)).status;

integration("the two halves of a transfer", () => {
  beforeAll(() => database.create(), 60_000);
  afterAll(() => database.drop());
  beforeEach(async () => {
    actor = await person();
    const opened = [];
    for (const [name, type, currency] of [
      ["Checking", "checking", "USD"],
      ["Card", "credit_card", "USD"],
      ["Savings", "savings", "USD"],
      ["Euros", "checking", "EUR"],
    ] as const) {
      opened.push(
        await createAccount(actor, {
          name,
          type,
          currency,
          openingDate: "2026-01-01",
          openingBalance: "0",
        }),
      );
    }
    [checking, card, savings, euros] = opened.map(({ id }) => id) as [
      string,
      string,
      string,
      string,
    ];
  });

  describe("what is offered", () => {
    it("is the same money, the other way around, on another account, within ten days", async () => {
      const out = await stage(left("210.00"));
      const inside = await stage(arrived("210", { date: "2026-03-13" }));
      await stage(arrived("210", { date: "2026-03-14" }));
      await stage(arrived("210.01"));
      await stage(arrived("210", { toAccountId: checking }));
      await stage(left("210", { fromAccountId: savings }));
      expect(await offered(out.id)).toEqual([inside.id]);
      const listed = (await listStages(actor, { limit: 200 })).items;
      expect(listed.find(({ id }) => id === out.id)!.possibleTransfer).toBe(true);
      expect(await queued("transfer")).toContain(out.id);
      expect(await queued("transfer")).toContain(inside.id);
    });

    it("shows every record that fits, says who else wants each, and picks none", async () => {
      const out = await stage(left("50"));
      const other = await stage(left("50", { date: "2026-03-04", fromAccountId: savings }));
      const near = await stage(arrived("50", { date: "2026-03-04" }));
      const booked = await enter(arrived("50", { date: "2026-03-08" }));
      const { half, matches, matchesTruncated } = await getTransferMatches(actor, out.id, {});
      expect(half).toMatchObject({ id: out.id, accountName: "Checking", amount: "50" });
      expect(matchesTruncated).toBe(false);
      expect(matches).toMatchObject([
        { id: near.id, kind: "staged", daysApart: 1, alsoFitsCount: 1, otherCurrency: false },
        { id: booked.id, kind: "committed", daysApart: 5, alsoFitsCount: 1 },
      ]);
      expect(await status(out.id)).toBe("staged");
      expect(await offered(other.id)).toEqual([near.id, booked.id]);
    });

    it("takes in another currency only when somebody asks", async () => {
      const out = await stage(left("100"));
      const abroad = await stage(arrived("92.10", { toAccountId: euros }));
      const same = await stage(arrived("100", { toAccountId: euros }));
      expect(await offered(out.id)).toEqual([]);
      expect(await queued("transfer")).toEqual([]);
      expect((await offered(out.id, true)).sort()).toEqual([abroad.id, same.id].sort());
    });

    it("leaves out a row the queue cannot commit, a split, and an archived account", async () => {
      const out = await stage(left("75"));
      await stage(arrived("75", { payee: "" }));
      const food = await createCategory(actor, { name: "Pay", kind: "income" });
      await stage(
        arrived("75", {
          legs: [
            { categoryId: food.id, amount: "70" },
            { categoryId: null, amount: "5" },
          ],
        }),
      );
      await enter(arrived("75", { toAccountId: savings }));
      const { version } = (await listAccounts(actor)).find(({ id }) => id === savings)!;
      await setAccountArchived(actor, savings, version, true);
      expect(await offered(out.id)).toEqual([]);
    });

    it("leaves out a row that is in the books already", async () => {
      await enter({
        type: "transfer",
        date: "2026-03-04",
        payee: "Card",
        description: null,
        fromAccountId: checking,
        toAccountId: card,
        sourceAmount: "80",
      });
      const out = await stage(left("80"));
      await stage(arrived("80"));
      expect(await queued("transfer")).toEqual([]);
      expect(await offered(out.id)).toEqual([]);
    });

    it("does not reach into another person's queue or books", async () => {
      const out = await stage(left("60"));
      const mine = actor;
      actor = await person();
      const theirs = await createAccount(actor, {
        name: "Card",
        type: "credit_card",
        currency: "USD",
        openingDate: "2026-01-01",
        openingBalance: "0",
      });
      const row = await stage(arrived("60", { toAccountId: theirs.id }));
      await expect(getTransferMatches(actor, out.id, {})).rejects.toThrow(/not found/);
      await expect(join(row, out)).rejects.toThrow(/not found/);
      actor = mine;
      expect(await offered(out.id)).toEqual([]);
      await expect(join(out, row)).rejects.toThrow(/not found/);
    });
  });

  describe("joining two waiting rows", () => {
    it("leaves one waiting transfer that knows both banks' references", async () => {
      const out = await stage(left("210", { externalId: "OUT-1", notes: "From checking" }));
      const into = await stage(arrived("210", { externalId: "IN-1", notes: "On the card" }));
      const made = await join(into, out);
      expect(made).toMatchObject({
        id: into.id,
        transfer: { kind: "staged", id: out.id },
        from: { payee: "CARD AUTOPAY", accountName: "Checking", date: "2026-03-03" },
        to: { payee: "Payment received", accountName: "Card", date: "2026-03-05" },
      });
      expect(await queued()).toEqual([out.id]);
      const waiting = await getStage(actor, out.id);
      expect(waiting).toMatchObject({ joinId: into.id, validationIssues: [] });
      expect(waiting.draft).toMatchObject({
        type: "transfer",
        date: "2026-03-03",
        fromAccountId: checking,
        toAccountId: card,
        sourceAmount: "210",
        destinationAmount: "210",
        externalId: "OUT-1",
        destinationExternalId: "IN-1",
        notes: "From checking\n\nOn the card",
      });

      await commit({ id: out.id, version: waiting.version });
      const [entry] = await entries();
      expect(entry).toMatchObject({
        type: "transfer",
        externalId: "OUT-1",
        destinationExternalId: "IN-1",
        joinId: into.id,
      });
      expect(await balances()).toMatchObject({ Checking: -210, Card: 210 });
      expect(await statusOf(into.id)).toMatchObject({
        status: "joined",
        committedTransactionId: entry!.id,
      });
      expect(await unsettled()).toEqual([]);
    });

    it("gives both rows back when it is undone", async () => {
      const out = await stage(left("210", { externalId: "OUT-1" }));
      const into = await stage(arrived("210", { externalId: "IN-1" }));
      const before = [
        (await getStage(actor, out.id)).draft,
        (await getStage(actor, into.id)).draft,
      ];
      const made = await join(out, into);
      expect(await getTransferJoin(actor, made.id)).toEqual(made);
      await expect(
        undoTransferJoin(actor, made.id, made.transfer.version - 1),
      ).rejects.toMatchObject({ code: "STALE_VERSION" });
      await undoTransferJoin(actor, made.id, made.transfer.version);
      expect(await queued()).toEqual([out.id, into.id].sort());
      expect([
        (await getStage(actor, out.id)).draft,
        (await getStage(actor, into.id)).draft,
      ]).toEqual(before);
      expect(await offered(out.id)).toEqual([into.id]);
      await expect(getTransferJoin(actor, made.id)).rejects.toThrow(/not found/);
      await expect(undoTransferJoin(actor, made.id, 9)).rejects.toThrow(/not found/);
    });

    it("comes apart after it was committed, and the transfer goes back to what it was", async () => {
      const food = await createCategory(actor, { name: "Bills", kind: "expense" });
      const out = await stage(left("210", { categoryId: food.id }));
      const into = await stage(arrived("210"));
      const made = await join(out, into);
      await commit({ id: out.id, version: made.transfer.version });
      const [entry] = await entries();
      await undoTransferJoin(actor, made.id, entry!.version);
      const [back] = await entries();
      expect(back).toMatchObject({ id: entry!.id, type: "withdrawal", categoryId: food.id });
      expect(await balances()).toMatchObject({ Checking: -210, Card: 0 });
      expect(await queued()).toEqual([into.id]);
      expect(await offered(into.id)).toEqual([entry!.id]);
      expect(await unsettled()).toEqual([]);
    });

    it("takes the row that went into it with it when it is deleted", async () => {
      const out = await stage(left("210"));
      const into = await stage(arrived("210"));
      const made = await join(out, into);
      await deleteStages(actor, {
        stagedIds: [out.id],
        expectedVersions: { [out.id]: made.transfer.version },
      });
      expect([await status(out.id), await status(into.id)]).toEqual(["deleted", "deleted"]);
      const again = await stage(arrived("210"));
      expect((await listed(again.id)).repeatsStagedRow).toBe(false);
    });

    it("keeps the category it was filed under once nothing else is", async () => {
      const out = await stage(left("210"));
      const booked = await enter({ ...left("9"), categoryName: "Card bills" });
      const { categoryId } = await getTransaction(actor, booked.id);
      const into = await stage(arrived("210", { categoryId }));
      const made = await join(into, out);
      const { version } = await getTransaction(actor, booked.id);
      await updateTransaction(actor, booked.id, { draft: left("9"), expectedVersion: version });
      await undoTransferJoin(actor, made.id, made.transfer.version);
      expect(await statusOf(into.id)).toMatchObject({
        draft: { categoryName: "Card bills" },
        validationIssues: [],
      });
    });

    it("says the same thing to a request sent twice, and refuses one that is out of date", async () => {
      const out = await stage(left("210"));
      const into = await stage(arrived("210"));
      await expect(join({ ...out, version: 9 }, into)).rejects.toMatchObject({
        code: "STALE_VERSION",
      });
      await expect(join(out, { ...into, version: 9 })).rejects.toMatchObject({
        code: "STALE_VERSION",
      });
      const idempotencyKey = key();
      const first = await join(out, into, "staged", { idempotencyKey });
      expect(await join(out, into, "staged", { idempotencyKey })).toEqual(first);
      await expect(join(out, into)).rejects.toThrow(/This is a transfer already/);
    });

    it("refuses what is not two halves of one transfer", async () => {
      const out = await stage(left("210"));
      await expect(join(out, out)).rejects.toThrow(/both halves/);
      await expect(join(out, await stage(left("210", { fromAccountId: card })))).rejects.toThrow(
        /go the same way/,
      );
      await expect(
        join(out, await stage(arrived("210", { toAccountId: checking }))),
      ).rejects.toThrow(/one account/);
      await expect(join(out, await stage(arrived("209")))).rejects.toThrow(/amounts differ/);
      expect(await status(out.id)).toBe("staged");
    });

    it("keeps both amounts of two currencies and works out nothing between them", async () => {
      const out = await stage(left("100"));
      const abroad = await stage(arrived("92.10", { toAccountId: euros }));
      const made = await join(out, abroad);
      expect((await getStage(actor, out.id)).draft).toMatchObject({
        sourceAmount: "100",
        destinationAmount: "92.10",
      });
      await commit({ id: out.id, version: made.transfer.version });
      expect(await balances()).toMatchObject({ Checking: -100, Euros: 92.1 });
      expect(await unsettled()).toEqual([]);
    });

    it("counts once in the duplicate check while it waits", async () => {
      const out = await stage(left("210"));
      const into = await stage(arrived("210"));
      await join(out, into);
      expect((await listed(out.id)).repeatsStagedRow).toBe(false);
      const again = await stage(arrived("210"));
      expect((await listed(again.id)).repeatsStagedRow).toBe(true);
      const review = await getStagedDuplicateReview(actor, again.id);
      expect([review.first, review.second].map((side) => side?.staged?.id).sort()).toEqual(
        [again.id, out.id].sort(),
      );
    });
  });

  /**
   * The transfer carries one of its halves' day and payee, so the other half is
   * nowhere to be seen in it, and the money went in twice when that half came
   * in again.
   */
  describe("a half that is here more than once", () => {
    const joinedTransfer = async () => {
      const [out, into] = [await stage(left("210")), await stage(arrived("210"))];
      const { transfer } = await join(out, into);
      return { id: transfer.id, version: transfer.version };
    };
    const once = { Checking: -210, Card: 210 };

    it.each(["the transfer", "the half"])(
      "goes in once, whichever commits first: %s",
      async (first) => {
        const [transfer, repeat] = [await joinedTransfer(), await stage(arrived("210"))];
        await expect(commit(transfer, repeat)).rejects.toMatchObject({ code: "DUPLICATE" });
        const order = first === "the transfer" ? [transfer, repeat] : [repeat, transfer];
        await commit(order[0]!);
        await expect(commit(order[1]!)).rejects.toMatchObject({ code: "DUPLICATE" });
      },
    );

    it("is known by what it said before the transfer was renamed", async () => {
      const { id, version } = await joinedTransfer();
      const { draft } = await statusOf(id);
      const renamed = { ...(draft as object), payee: "Paid the card" };
      await updateStage(actor, id, { draft: renamed, expectedVersion: version });
      const repeat = await stage(left("210"));
      await expect(commit({ id, version: version + 1 }, repeat)).rejects.toMatchObject({
        code: "DUPLICATE",
      });
    });

    /**
     * One bank's OFX file gives a line a reference and its CSV of the same month
     * gives it none. The half was compared by its reference alone, so the line
     * read as new and went in a second time beside the transfer that holds it.
     */
    describe.each([
      ["had a reference and comes back without one", { externalId: "FIT-1" }, {}],
      ["had none and comes back with one", {}, { externalId: "FIT-1" }],
      ["comes back under another reference", { externalId: "FIT-1" }, { externalId: "CSV-9" }],
    ])("that %s", (_name, before, after) => {
      it.each(["staged", "committed"] as const)(
        "is refused once joined to a %s row",
        async (to) => {
          const into = await stage(arrived("210", before));
          if (to === "committed") {
            await join(into, await enter(left("210")), "committed");
          } else {
            const { transfer } = await join(into, await stage(left("210")));
            const early = await stage(arrived("210", { ...after, notes: "Early" }));
            expect((await listed(early.id)).repeatsStagedRow).toBe(true);
            const review = await getStagedDuplicateReview(actor, early.id);
            expect(review.second?.staged?.id ?? review.first.staged?.id).toBe(transfer.id);
            await deleteStages(actor, {
              stagedIds: [early.id],
              expectedVersions: { [early.id]: early.version },
            });
            await commit(transfer);
          }
          const [booked] = await entries();
          const again = await stage(arrived("210", after));
          expect(await listed(again.id)).toMatchObject({ duplicateOfId: booked!.id });
          await expect(commit(again)).rejects.toMatchObject({ code: "DUPLICATE" });
          await expect(
            createTransaction(actor, arrived("210", after), key()),
          ).rejects.toMatchObject({ code: "DUPLICATE" });
          expect(await balances()).toMatchObject(once);
        },
      );
    });

    it("is refused as a transfer typed on the half's own day", async () => {
      await join(await stage(arrived("210")), await enter(left("210")), "committed");
      const typed = (from: string) => ({
        type: "transfer" as const,
        date: "2026-03-05",
        payee: "Payment received",
        description: null,
        fromAccountId: from,
        toAccountId: card,
        sourceAmount: "210",
      });
      await expect(createTransaction(actor, typed(checking), key())).rejects.toMatchObject({
        code: "DUPLICATE",
      });
      // Money from somewhere else is another payment, as it is beside any transfer.
      await createTransaction(actor, typed(savings), key());
    });

    // The dry run counted none of these, and the import after it marked one.
    it("marks a transfer on the half's own day, before a file is staged and after", async () => {
      await join(
        await stage(arrived("210", { date: "2026-03-12" })),
        await enter(left("210")),
        "committed",
      );
      const { csv } = await exportTransactionsCsv(actor, {});
      const [head, line] = csv.trim().split(/\r?\n/);
      const from = (account: string) =>
        [
          head,
          line!
            .replace("2026-03-03", "2026-03-12")
            .replaceAll("CARD AUTOPAY", "Payment received")
            .replaceAll("Checking", account)
            .replaceAll(checking, account === "Checking" ? checking : savings),
        ].join("\n");
      const load = (account: string, dryRun: boolean) =>
        stageCsv(actor, {
          csv: from(account),
          fileName: "copy.csv",
          idempotencyKey: key(),
          accountColumn: "account_name",
          dryRun,
        });
      for (const [account, alike] of [
        ["Checking", 1],
        // Money from somewhere else is another payment.
        ["Savings", 0],
      ] as const) {
        expect(await load(account, true)).toMatchObject({ validCount: 1, duplicateCount: alike });
        expect(await load(account, false)).toMatchObject({ validCount: 1, duplicateCount: alike });
      }
      expect(await queued("duplicate")).toHaveLength(1);
    });

    it("is refused when an edit of many would make a row into it", async () => {
      await join(await stage(arrived("210")), await enter(left("210")), "committed");
      const [later, whole] = [
        await enter(arrived("210", { date: "2026-03-20" })),
        await enter({
          type: "transfer",
          date: "2026-03-20",
          payee: "Payment received",
          description: null,
          fromAccountId: checking,
          toAccountId: card,
          sourceAmount: "210",
        }),
      ];
      const moved = ({ id, version }: Row, allowDuplicates: boolean) =>
        bulkEditTransactions(actor, {
          selection: { mode: "ids", items: [{ id, expectedVersion: version }] },
          patch: { date: "2026-03-05" },
          allowDuplicates,
          idempotencyKey: key(),
        });
      await expect(moved(later, false)).rejects.toMatchObject({ code: "DUPLICATE" });
      await expect(moved(whole, false)).rejects.toMatchObject({ code: "DUPLICATE" });
      await moved(later, true);
    });

    /** Told apart from the transfer by six days, so nothing about it said so. */
    it("marks a line a few days from the half, however far that is from the transfer", async () => {
      const into = await stage(arrived("210", { date: "2026-03-09" }));
      const booked = await enter(left("210"));
      await join(into, booked, "committed");
      const near = await stage(arrived("210", { date: "2026-03-10", payee: "Thank you" }));
      const far = await stage(arrived("210", { date: "2026-03-13", payee: "Thank you" }));
      expect(await listed(near.id)).toMatchObject({ likelyDuplicateOfId: booked.id });
      expect(await listed(far.id)).toMatchObject({ likelyDuplicateOfId: null });
      expect(await queued("duplicate")).toEqual([near.id]);
    });

    it("is refused when a deleted transfer is restored over it", async () => {
      await commit(await joinedTransfer());
      const [booked] = await entries();
      await setTransactionDeleted(actor, booked!.id, booked!.version, true);
      await commit(await stage(arrived("210")));
      const restore = (allowDuplicate: boolean) =>
        setTransactionDeleted(actor, booked!.id, booked!.version + 1, false, allowDuplicate);
      await expect(restore(false)).rejects.toMatchObject({ code: "DUPLICATE" });
      expect(await balances()).toMatchObject({ Checking: 0, Card: 210 });
      await restore(true);
    });

    it("is refused as half of a transfer when it is in the books already", async () => {
      await enter(arrived("210"));
      const booked = await enter(left("210"));
      const repeat = await stage(arrived("210"));
      const refusal = { code: "DUPLICATE", details: { id: repeat.id } };
      await expect(join(repeat, booked, "committed")).rejects.toMatchObject(refusal);
      const out = await stage(left("210", { payee: "Paid the card" }));
      await expect(join(repeat, out)).rejects.toMatchObject(refusal);
      expect(await balances()).toMatchObject(once);
      await join(repeat, out, "staged", { allowDuplicate: true });
    });

    /** Left on file as here, it was skipped by every import and in no balance. */
    it("cannot be edited out of the transfer it went into", async () => {
      const waiting = await joinedTransfer();
      const { draft } = await statusOf(waiting.id);
      const without = [left("210"), { ...(draft as object), toAccountId: savings }];
      for (const next of without) {
        await expect(
          updateStage(actor, waiting.id, { draft: next, expectedVersion: waiting.version }),
        ).rejects.toMatchObject({ code: "CONFLICT", details: { joinId: expect.any(String) } });
      }
      await commit(waiting);
      const [booked] = await entries();
      for (const next of without) {
        await expect(
          updateTransaction(actor, booked!.id, {
            draft: next as ReturnType<typeof left>,
            expectedVersion: booked!.version,
          }),
        ).rejects.toMatchObject({ code: "CONFLICT" });
      }
      await updateTransaction(actor, booked!.id, {
        draft: { ...(draft as ReturnType<typeof left>), payee: "Paid the card" },
        expectedVersion: booked!.version,
      });
      expect(await balances()).toMatchObject(once);
    });

    it("is offered again once the transfer has been deleted", async () => {
      await commit(await joinedTransfer());
      const [booked] = await entries();
      const [out, into] = [await stage(left("210")), await stage(arrived("210"))];
      expect(await queued("transfer")).toEqual([]);
      await setTransactionDeleted(actor, booked!.id, booked!.version, true);
      expect(await queued("transfer")).toEqual([out.id, into.id].sort());
      expect(await offered(out.id)).toEqual([into.id]);
    });

    /**
     * Joining wrote the withdrawal and then the deposit, and a delete takes the
     * two in the order of their ids, so half of all pairs could deadlock. Held
     * here where that happens: the delete is waiting for the first of them when
     * the join begins.
     */
    it("is joined or deleted and never deadlocks", async () => {
      const waiting = async (count: number) => {
        for (;;) {
          const { rows } = await getDb().execute<{ held: number }>(sql`
            select count(*)::int as held from pg_stat_activity
            where datname = current_database() and wait_event_type = 'Lock'
          `);
          if (rows[0]!.held >= count) return;
          await new Promise((next) => setTimeout(next, 10));
        }
      };
      const into = await stage(arrived("210"));
      let out = await stage(left("210"));
      while (out.id < into.id) out = await stage(left("210"));
      let work: Promise<PromiseSettledResult<unknown>[]> | undefined;
      await getDb().transaction(async (tx) => {
        await tx
          .select()
          .from(stagedTransactions)
          .where(
            and(eq(stagedTransactions.userId, actor.userId), eq(stagedTransactions.id, into.id)),
          )
          .for("update");
        const gone = deleteStages(actor, {
          stagedIds: [out.id, into.id],
          expectedVersions: { [out.id]: out.version, [into.id]: into.version },
        });
        await waiting(1);
        work = Promise.allSettled([gone, join(into, out)]);
        await waiting(2);
      });
      expect(await work).toMatchObject([
        { status: "fulfilled" },
        { status: "rejected", reason: { code: "NOT_FOUND" } },
      ]);
    });
  });

  describe("joining a waiting row to an entry", () => {
    it("makes the edit a person would, and undoing it edits it back", async () => {
      const booked = await enter(left("210", { externalId: "OUT-1", notes: "Autopay" }));
      const into = await stage(arrived("210", { externalId: "IN-1" }));
      const made = await join(into, booked, "committed");
      expect(made.transfer).toMatchObject({ kind: "committed", id: booked.id });
      const joined = await getTransaction(actor, booked.id);
      expect(joined).toMatchObject({
        type: "transfer",
        date: "2026-03-03",
        payee: "CARD AUTOPAY",
        notes: "Autopay",
        externalId: "OUT-1",
        destinationExternalId: "IN-1",
        joinId: into.id,
      });
      expect(await balances()).toMatchObject({ Checking: -210, Card: 210 });
      await undoTransferJoin(actor, made.id, joined.version);
      const back = await getTransaction(actor, booked.id);
      expect(back).toMatchObject({ type: "withdrawal", externalId: "OUT-1", joinId: null });
      expect(await balances()).toMatchObject({ Checking: -210, Card: 0 });
      expect(await queued()).toEqual([into.id]);
      expect(await unsettled()).toEqual([]);
    });

    it("keeps the entry's own day and payee when the entry is the deposit", async () => {
      const booked = await enter(arrived("210"));
      const out = await stage(left("210"));
      await join(out, booked, "committed");
      expect(await getTransaction(actor, booked.id)).toMatchObject({
        type: "transfer",
        date: "2026-03-05",
        payee: "Payment received",
        sourceAccountId: checking,
        destinationAccountId: card,
      });
    });

    it("refuses what that edit refuses, and changes nothing", async () => {
      const booked = await enter(left("210"));
      const into = await stage(arrived("210"));
      await enter({
        type: "transfer",
        date: "2026-03-03",
        payee: "CARD AUTOPAY",
        description: null,
        fromAccountId: checking,
        toAccountId: card,
        sourceAmount: "210",
      });
      await expect(join(into, booked, "committed")).rejects.toMatchObject({ code: "DUPLICATE" });
      expect(await getTransaction(actor, booked.id)).toMatchObject({ type: "withdrawal" });
      expect(await status(into.id)).toBe("staged");
      const made = await join(into, booked, "committed", { allowDuplicate: true });
      await undoTransferJoin(actor, made.id, made.transfer.version);
      const { version } = await getTransaction(actor, booked.id);
      await setTransactionDeleted(actor, booked.id, version, true);
      await expect(
        join(
          { id: into.id, version: (await statusOf(into.id)).version },
          { id: booked.id, version: version + 1 },
          "committed",
        ),
      ).rejects.toThrow(/deleted/);
    });

    it("brings back a category the join took the last entry of", async () => {
      const booked = await enter(left("210", { categoryName: "Card bills" }));
      const into = await stage(arrived("210"));
      const made = await join(into, booked, "committed");
      const { version } = await getTransaction(actor, booked.id);
      await undoTransferJoin(actor, made.id, version);
      expect((await getTransaction(actor, booked.id)).category?.name).toBe("Card bills");
    });

    /** Neither is on the transfer, so nothing about it said either was in use. */
    it("goes back to a category archived since, whose kind it held meanwhile", async () => {
      const payments = await createCategory(actor, { name: "Card payments", kind: "expense" });
      // A template holds it, or the join would take it away with its last entry.
      await createTransactionTemplate(actor, {
        name: "Pay the card",
        draft: { type: "withdrawal", categoryId: payments.id },
      });
      const booked = await enter(left("210", { categoryId: payments.id }));
      const made = await join(await stage(arrived("210")), booked, "committed");
      await expect(
        updateCategory(actor, payments.id, { expectedVersion: payments.version, kind: "income" }),
      ).rejects.toMatchObject({
        code: "CONFLICT",
        message: expect.stringContaining("undo the join"),
      });
      await setCategoryArchived(actor, payments.id, payments.version, true);
      await undoTransferJoin(actor, made.id, made.transfer.version);
      expect(await getTransaction(actor, booked.id)).toMatchObject({
        type: "withdrawal",
        categoryId: payments.id,
      });
    });

    it("puts a refund back as a refund, and keeps a template deleted since", async () => {
      const food = await createCategory(actor, { name: "Food", kind: "expense" });
      const template = await createTransactionTemplate(actor, {
        name: "Refund",
        draft: { type: "deposit" },
      });
      const booked = await enter(
        arrived("210", { categoryId: food.id, templateId: template.id }) as Parameters<
          typeof enter
        >[0],
      );
      // Nothing about the category says which side the entry is on after this.
      await updateCategory(actor, food.id, {
        name: "Food",
        kind: "both",
        expectedVersion: food.version,
      });
      const sides = async () =>
        (
          await getDb().execute(sql`
            select account.system_kind as side, sum(posting.amount)::text as total
            from posting
            join ledger_account account
              on account.user_id = posting.user_id and account.id = posting.account_id
            where posting.user_id = ${actor.userId} and account.system_kind is not null
            group by posting.user_id, account.system_kind having sum(posting.amount) <> 0
          `)
        ).rows;
      const before = await sides();
      expect(before).toMatchObject([{ side: "expense" }]);
      const made = await join(await stage(left("210")), booked, "committed");
      expect(await sides()).toEqual([]);
      await deleteTransactionTemplate(actor, template.id, template.version);
      await undoTransferJoin(actor, made.id, made.transfer.version);
      expect(await sides()).toEqual(before);
      expect(await getTransaction(actor, booked.id)).toMatchObject({ templateId: template.id });
    });

    it("joins a row whose template has been deleted, to a row and to an entry", async () => {
      const template = await createTransactionTemplate(actor, {
        name: "Card payment",
        draft: { type: "withdrawal" },
      });
      const waiting = await stage(left("210", { templateId: template.id }));
      const other = await stage(left("55", { templateId: template.id }));
      const booked = await enter(arrived("55"));
      await deleteTransactionTemplate(actor, template.id, template.version);
      const made = await join(waiting, await stage(arrived("210")));
      expect((await getStage(actor, made.transfer.id)).draft).toMatchObject({
        type: "transfer",
        templateId: template.id,
      });
      await join(other, booked, "committed");
      expect(await getTransaction(actor, booked.id)).toMatchObject({
        type: "transfer",
        templateId: template.id,
      });
    });

    it("follows a category and a payee merged while it was joined", async () => {
      const old = await createCategory(actor, { name: "Card bills", kind: "expense" });
      const next = await createCategory(actor, { name: "Bills", kind: "expense" });
      await enter(left("1", { categoryId: old.id }));
      const booked = await enter(left("210", { categoryId: old.id }));
      const into = await stage(arrived("210"));
      await stage(arrived("9", { payee: "Card" }));
      const made = await join(into, booked, "committed");
      await mergeCategories(actor, {
        sourceCategoryIds: [old.id],
        targetCategoryId: next.id,
        expectedVersions: { [old.id]: old.version },
        targetExpectedVersion: next.version,
      });
      await mergePayees(actor, {
        targetPayee: "Card",
        sourcePayees: ["CARD AUTOPAY", "Payment received"],
        idempotencyKey: key(),
      });
      const { version } = await getTransaction(actor, booked.id);
      await undoTransferJoin(actor, made.id, version);
      expect(await getTransaction(actor, booked.id)).toMatchObject({
        payee: "Card",
        categoryId: next.id,
      });
      expect((await getStage(actor, into.id)).draft).toMatchObject({ payee: "Card" });
    });

    it("will not take apart a transfer that has been deleted", async () => {
      const booked = await enter(left("210"));
      const into = await stage(arrived("210"));
      const made = await join(into, booked, "committed");
      await setTransactionDeleted(actor, booked.id, made.transfer.version, true);
      await expect(undoTransferJoin(actor, made.id, made.transfer.version + 1)).rejects.toThrow(
        /Restore it/,
      );
    });
  });

  describe("saying no", () => {
    it("is remembered, on whichever side it is asked and once one half is committed", async () => {
      const out = await stage(left("210"));
      const into = await stage(arrived("210"));
      const answer = () =>
        declineTransfer(actor, { stagedId: out.id, other: { kind: "staged", id: into.id } });
      expect(await answer()).toMatchObject({ declined: true });
      await answer();
      const said = await getDb()
        .select()
        .from(auditEvents)
        .where(
          and(eq(auditEvents.userId, actor.userId), eq(auditEvents.operation, "decline_transfer")),
        );
      expect(said).toHaveLength(1);
      expect(await queued("transfer")).toEqual([]);
      expect([await offered(out.id), await offered(into.id)]).toEqual([[], []]);
      expect(await offered(out.id, true)).toEqual([into.id]);
      await commit(out);
      expect(await offered(into.id)).toEqual([]);
      expect(await queued("transfer")).toEqual([]);
    });

    it("is about that pair and no other, and joining the pair takes it back", async () => {
      const out = await stage(left("210"));
      const into = await stage(arrived("210"));
      const other = await stage(arrived("210", { toAccountId: savings }));
      await declineTransfer(actor, { stagedId: into.id, other: { kind: "staged", id: out.id } });
      expect(await offered(out.id)).toEqual([other.id]);
      // Nor does the record turned down count as wanted by the row it was kept from.
      const elsewhere = await stage(left("210", { fromAccountId: savings }));
      const { matches } = await getTransferMatches(actor, elsewhere.id, {});
      expect(matches).toMatchObject([{ id: into.id, alsoFitsCount: 0 }]);
      await deleteStages(actor, {
        stagedIds: [elsewhere.id],
        expectedVersions: { [elsewhere.id]: elsewhere.version },
      });
      const made = await join(out, into);
      await undoTransferJoin(actor, made.id, made.transfer.version);
      expect((await offered(out.id)).sort()).toEqual([into.id, other.id].sort());
    });
  });

  describe("an agent that may only propose", () => {
    it("asks for a join, which joins nothing until somebody commits it", async () => {
      const agent: Actor = { ...actor, source: "mcp" };
      const booked = await enter(left("210"));
      const into = await stage(arrived("210"));
      const proposal = await createProposal(agent, {
        idempotencyKey: key(),
        kind: "join_transfer",
        stagedId: into.id,
        expectedVersion: into.version,
        other: { kind: "committed", id: booked.id, expectedVersion: booked.version },
      });
      expect(await getTransaction(actor, booked.id)).toMatchObject({ type: "withdrawal" });
      expect(await status(into.id)).toBe("staged");
      expect(await getProposal(actor, proposal.id)).toMatchObject({
        kind: "join_transfer",
        subject: "CARD AUTOPAY",
        stale: false,
        join: { from: { accountName: "Checking" }, to: { accountName: "Card" } },
      });
      await commitProposal(actor, { id: proposal.id, idempotencyKey: key() });
      expect(await getTransaction(actor, booked.id)).toMatchObject({
        type: "transfer",
        joinId: into.id,
      });
    });

    it("is out of date once either half has changed", async () => {
      const out = await stage(left("210"));
      const into = await stage(arrived("210"));
      const proposal = await createProposal(actor, {
        idempotencyKey: key(),
        kind: "join_transfer",
        stagedId: out.id,
        expectedVersion: out.version,
        other: { kind: "staged", id: into.id, expectedVersion: into.version },
      });
      await updateStage(actor, into.id, {
        draft: arrived("210", { notes: "Changed" }),
        expectedVersion: into.version,
      });
      expect(await getProposal(actor, proposal.id)).toMatchObject({ stale: true });
      await expect(
        commitProposal(actor, { id: proposal.id, idempotencyKey: key() }),
      ).rejects.toThrow();
      expect(await status(out.id)).toBe("staged");
    });
  });

  describe("a statement brought in again", () => {
    const statement = (account: string, id: string, amount: string, date: string) =>
      ofxFile([{ account, lines: [{ date, amount, id, name: "Payment" }] }]);
    const bring = async (file: string, accountId: string, account: string) =>
      (await stageStatementFile(actor, {
        file,
        fileName: "statement.ofx",
        idempotencyKey: key(),
        accountDecisions: [{ key: account, action: "match", id: accountId }],
      })) as unknown as { stagedIds: string[]; validCount: number; skippedCount: number };

    it("is recognized from either bank, while it waits, once committed and once apart", async () => {
      const outFile = statement("111", "BANK-OUT", "-210.00", "2026-03-03");
      const inFile = statement("222", "CARD-IN", "210.00", "2026-03-05");
      const [out] = (await bring(outFile, checking, "111")).stagedIds;
      const [into] = (await bring(inFile, card, "222")).stagedIds;
      const read = async (id: string) => ({ id, version: (await statusOf(id)).version });
      const made = await join(await read(out!), await read(into!));

      const repeats = async () => [
        (await bring(outFile, checking, "111")).skippedCount,
        (await bring(inFile, card, "222")).skippedCount,
      ];
      expect(await repeats()).toEqual([1, 1]);
      await commit({ id: out!, version: made.transfer.version });
      expect(await repeats()).toEqual([1, 1]);
      expect(await entries()).toHaveLength(1);
      expect(await queued()).toEqual([]);
      await undoTransferJoin(actor, into!, (await entries())[0]!.version);
      expect(await repeats()).toEqual([1, 1]);
      expect(await queued()).toEqual([into]);
    });

    /** Which a replica of the release before this one does to it in a rollout. */
    it("comes back when its transfer was deleted without it", async () => {
      const inFile = statement("222", "CARD-IN", "210.00", "2026-03-05");
      const [into] = (await bring(inFile, card, "222")).stagedIds;
      const { transfer } = await join(await stage(left("210")), {
        id: into!,
        version: (await statusOf(into!)).version,
      });
      expect((await bring(inFile, card, "222")).skippedCount).toBe(1);
      await getDb()
        .update(stagedTransactions)
        .set({ status: "deleted", deletedAt: new Date() })
        .where(eq(stagedTransactions.id, transfer.id));
      expect((await bring(inFile, card, "222")).skippedCount).toBe(0);
    });

    it("carries each bank's own reference on its own account", async () => {
      const booked = await enter(left("210", { externalId: "BANK-OUT" }));
      const into = await stage(arrived("210", { externalId: "CARD-IN" }));
      await join(into, booked, "committed");
      const write = async (accountId: string) =>
        (
          await exportStatementFile(
            actor,
            { accountIds: [accountId], format: "ofx" },
            { maxRows: 100, maxContentBytes: 1_000_000 },
          )
        ).statementFile;
      expect(await write(checking)).toContain("BANK-OUT");
      expect(await write(checking)).not.toContain("CARD-IN");
      expect(await write(card)).toContain("CARD-IN");
    });
  });

  describe("what travels", () => {
    it("is both references, in a Simple Balance file and in the CSV this app writes", async () => {
      const booked = await enter(left("210", { externalId: "BANK-OUT" }));
      const into = await stage(arrived("210", { externalId: "CARD-IN" }));
      await join(into, booked, "committed");
      const { csv } = await exportTransactionsCsv(actor, {});
      const { ledgerFile } = await exportLedgerFile(
        actor,
        { kinds: ["accounts", "categories", "entries"] },
        { maxRows: 100, maxContentBytes: 5_000_000 },
      );
      const before = actor;
      actor = await person();
      await addLedgerFile(actor, {
        ledgerFile,
        fileName: "ledger.json",
        idempotencyKey: key(),
      });
      const [row] = (await listStages(actor, { limit: 10 })).items;
      expect(row!.draft).toMatchObject({
        type: "transfer",
        externalId: "BANK-OUT",
        destinationExternalId: "CARD-IN",
      });
      actor = before;
      await setTransactionDeleted(
        actor,
        booked.id,
        (await getTransaction(actor, booked.id)).version,
        true,
      );
      await stageCsv(actor, {
        csv,
        fileName: "export.csv",
        idempotencyKey: key(),
        defaultAccountId: checking,
      });
      const [again] = (await listStages(actor, { limit: 10 })).items;
      expect(again!.draft).toMatchObject({ destinationExternalId: "CARD-IN" });
    });

    /**
     * Two origins are two entries, and the transfer carries one of its records'.
     * Taken apart afterwards, the other one arrived as an entry nobody had seen.
     */
    it("is found by its bank's reference where the two were taken apart, or not yet joined", async () => {
      const written = async () => {
        const { ledgerFile } = await exportLedgerFile(
          actor,
          { kinds: ["accounts", "staged"] },
          { maxRows: 100, maxContentBytes: 5_000_000 },
        );
        return ledgerFile;
      };
      const out = await stage(left("210", { externalId: "BANK-OUT" }));
      const into = await stage(arrived("210", { externalId: "CARD-IN" }));
      const apart = await written();
      await join(out, into);
      const whole = await written();
      const add = (ledgerFile: string) =>
        addLedgerFile(actor, { ledgerFile, fileName: "ledger.json", idempotencyKey: key() });
      const waiting = async () =>
        (await listStages(actor, {})).items.map((row) => ({
          ...row,
          type: (row.draft as { type: string }).type,
        }));
      for (const [first, second, type] of [
        [whole, apart, "transfer"],
        [apart, whole, "deposit"],
      ] as const) {
        for (const booked of [true, false]) {
          actor = await person();
          await add(first);
          const [known] = (await waiting()).filter((row) => row.type === type);
          const others = (await waiting()).filter((row) => row.type !== type);
          if (others.length) await deleteStages(actor, everyVersion(others));
          if (booked) await commit(known!);
          await add(second);
          const rows = await waiting();
          expect(rows.map((row) => row.type).sort()).toEqual(
            booked ? [type === "deposit" ? "transfer" : "deposit"] : ["deposit", "transfer"],
          );
          await expect(commit(...rows)).rejects.toMatchObject({ code: "DUPLICATE" });
        }
      }
    });

    it("survives an edit from a client that has never heard of it, and null clears it", async () => {
      const booked = await enter(left("210", { externalId: "BANK-OUT" }));
      const into = await stage(arrived("210", { externalId: "CARD-IN" }));
      await join(into, booked, "committed");
      const draft = {
        type: "transfer",
        date: "2026-03-03",
        payee: "Card payment",
        description: null,
        externalId: "BANK-OUT",
        fromAccountId: checking,
        toAccountId: card,
        sourceAmount: "210",
      };
      const edit = async (extra: object = {}) =>
        updateTransaction(actor, booked.id, {
          draft: { ...draft, ...extra },
          expectedVersion: (await getTransaction(actor, booked.id)).version,
        });
      await edit();
      expect((await getTransaction(actor, booked.id)).destinationExternalId).toBe("CARD-IN");
      await edit({ destinationExternalId: null });
      expect((await getTransaction(actor, booked.id)).destinationExternalId).toBeNull();
    });
  });

  it("leaves with the person", async () => {
    const out = await stage(left("210"));
    const into = await stage(arrived("210"));
    await declineTransfer(actor, { stagedId: out.id, other: { kind: "staged", id: into.id } });
    await getDb().delete(user).where(eq(user.id, actor.userId));
    const { rows } = await getDb().execute(
      sql`select 1 from declined_transfer where user_id = ${actor.userId}`,
    );
    expect(rows).toEqual([]);
    expect(
      await getDb().select().from(transactions).where(eq(transactions.userId, actor.userId)),
    ).toEqual([]);
  });
});
