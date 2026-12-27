import { randomUUID } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { Actor, TransactionDraft } from "../../src/shared/domain.js";
import { getDb } from "../../src/server/db/client.js";
import { BATCH_ROWS } from "../../src/server/db/fair-share.js";
import {
  auditEvents,
  ledgerAccounts,
  postings,
  reconciliations,
  transactions,
  user,
} from "../../src/server/db/schema.js";
import {
  createAccount,
  deleteAccount,
  getAccount,
  listAccounts,
  setAccountArchived,
  updateAccount,
} from "../../src/server/services/accounts.js";
import { createCategory } from "../../src/server/services/categories.js";
import {
  alignAdjustment,
  discardReconciliation,
  finishReconciliation,
  getReconciliation,
  listReconciliationEntries,
  listReconciliations,
  reopenReconciliation,
  setStatedBalance,
  startReconciliation,
  tickReconciliationEntries,
  updateReconciliation,
} from "../../src/server/services/reconciliations.js";
import { lockAccountReferences } from "../../src/server/services/helpers.js";
import { setPreferences } from "../../src/server/services/preferences.js";
import {
  commitProposal,
  createProposal,
  getProposal,
} from "../../src/server/services/proposals.js";
import { getReport } from "../../src/server/services/reports.js";
import { commitStages, createStage } from "../../src/server/services/staging.js";
import {
  bulkDeleteTransactions,
  bulkEditTransactions,
  createTransaction,
  getTransaction,
  listTransactions,
  setTransactionDeleted,
  updateTransaction,
} from "../../src/server/services/transactions.js";
import { joinTransfer, undoTransferJoin } from "../../src/server/services/transfer-matches.js";
import { TICKS_CHANGED } from "../../src/shared/reconciliation.js";
import { todayIn } from "../../src/shared/recurrence-dates.js";
import { scratchDatabase } from "./support/scratch-database.js";

const integration = describe.skipIf(!process.env.TEST_DATABASE_URL);
const database = scratchDatabase("reconcile");
const key = () => randomUUID();

let actor: Actor;
let checking: string;

const person = async (): Promise<Actor> => {
  const id = randomUUID();
  await getDb()
    .insert(user)
    .values({ id, name: id, email: `${id}@example.com`, emailVerified: true });
  return { userId: id, source: "web" };
};
const open = async (owner: Actor, name: string, extra: Record<string, unknown> = {}) =>
  (
    await createAccount(owner, {
      name,
      type: "checking",
      currency: "USD",
      openingDate: "2026-01-01",
      openingBalance: "1000",
      ...extra,
    })
  ).id;

type Extra = Record<string, unknown>;
const spend = (amount: string, date: string, extra: Extra = {}) =>
  createTransaction(
    actor,
    {
      type: "withdrawal",
      date,
      payee: "Grocer",
      description: null,
      amount,
      fromAccountId: checking,
      ...extra,
    } as TransactionDraft,
    key(),
    true,
  );
const edit = async (id: string, change: Extra) => {
  const entry = await getTransaction(actor, id);
  return updateTransaction(actor, id, {
    expectedVersion: entry.version,
    allowDuplicate: true,
    draft: {
      type: entry.type,
      date: entry.date,
      payee: entry.payee,
      description: entry.description,
      ...(entry.type === "deposit"
        ? { amount: entry.destinationAmount, toAccountId: entry.destinationAccountId }
        : { amount: entry.sourceAmount, fromAccountId: entry.sourceAccountId }),
      ...change,
    },
  });
};
const remove = async (id: string, deleted = true) =>
  setTransactionDeleted(actor, id, (await getTransaction(actor, id)).version, deleted, true);
const history = (entityId: string) =>
  getDb()
    .select({ operation: auditEvents.operation })
    .from(auditEvents)
    .where(and(eq(auditEvents.userId, actor.userId), eq(auditEvents.entityId, entityId)))
    .orderBy(auditEvents.createdAt)
    .then((rows) => rows.map((row) => row.operation));
/** Which counter-account the other half of an entry sits on now. */
const otherHalf = async (id: string) => {
  const { rows } = await getDb().execute<{ kind: string }>(sql`
    select a.system_kind::text as kind from posting p
    join ledger_account a on a.user_id = p.user_id and a.id = p.account_id
    where p.user_id = ${actor.userId} and p.transaction_id = ${id}::uuid and a.system_kind is not null
    group by a.system_kind having sum(p.amount) <> 0
  `);
  return rows.map((row) => row.kind);
};
const netOf = async () => {
  const { rows } = await getDb().execute<{ net: string }>(
    sql`select sum(amount)::text as net from posting where user_id = ${actor.userId}`,
  );
  return Number(rows[0]!.net);
};
const start = (statementBalance: string, statementDate = "2026-11-30", accountId = checking) =>
  startReconciliation(actor, accountId, { statementDate, statementBalance });
const tick = (id: string, ...transactionIds: string[]) =>
  tickReconciliationEntries(actor, id, { ticked: true, transactionIds });
const finish = async (id: string, extra: Extra = {}) => {
  const { version, difference } = await getReconciliation(actor, id);
  return finishReconciliation(actor, id, {
    expectedVersion: version,
    difference,
    idempotencyKey: key(),
    ...extra,
  });
};
/** Checking agreed at 940 on 30 November, with the two entries it is made of. */
const reconciled = async () => {
  const first = await spend("40", "2026-11-05");
  const second = await spend("20", "2026-11-20");
  const { id } = await start("940");
  await tick(id, first.id, second.id);
  await finish(id);
  return { id, first, second };
};

integration("agreeing an account with its bank", () => {
  beforeAll(database.create, 60_000);
  afterAll(database.drop, 60_000);
  beforeEach(async () => {
    actor = await person();
    checking = await open(actor, "Checking");
  });

  describe("an adjusting entry", () => {
    it("is neither income nor spending until it is filed, and again once it is not", async () => {
      const groceries = await createCategory(actor, { name: "Groceries", kind: "expense" });
      const entry = await spend("25", "2026-11-10", { adjustment: true });
      expect(await otherHalf(entry.id)).toEqual(["adjustment"]);

      await edit(entry.id, { categoryId: groceries.id });
      expect(await otherHalf(entry.id)).toEqual(["expense"]);
      expect((await getTransaction(actor, entry.id)).adjustment).toBe(true);

      await edit(entry.id, { categoryId: null });
      expect(await otherHalf(entry.id)).toEqual(["adjustment"]);

      await remove(entry.id);
      expect(await otherHalf(entry.id)).toEqual([]);
      await remove(entry.id, false);
      expect(await otherHalf(entry.id)).toEqual(["adjustment"]);
      expect(await netOf()).toBe(0);
    });

    it("is income or spending once the marker comes off, and an edit that does not know it keeps it", async () => {
      const entry = await spend("25", "2026-11-10", { adjustment: true });
      await edit(entry.id, { description: "Rounding" });
      expect(await otherHalf(entry.id)).toEqual(["adjustment"]);
      await edit(entry.id, { adjustment: false });
      expect(await otherHalf(entry.id)).toEqual(["expense"]);
      const again = await edit(entry.id, { adjustment: true });
      expect(await otherHalf(entry.id)).toEqual(["adjustment"]);
      expect(again.adjustment).toBe(true);
    });

    it("is filed by a mass edit, and is not among the uncategorized", async () => {
      const groceries = await createCategory(actor, { name: "Groceries", kind: "expense" });
      const adjusting = await spend("25", "2026-11-10", { adjustment: true });
      const plain = await spend("5", "2026-11-10");
      const bare = await listTransactions(actor, { uncategorized: true });
      expect(bare.items.map((item) => item.id)).toEqual([plain.id]);
      await bulkEditTransactions(actor, {
        selection: {
          mode: "ids",
          items: [{ id: adjusting.id, expectedVersion: adjusting.version }],
        },
        patch: { categoryId: groceries.id },
        idempotencyKey: key(),
      });
      expect(await otherHalf(adjusting.id)).toEqual(["expense"]);
    });

    it("has a line of its own in the cash flow and the trial balance, and is in neither total", async () => {
      await spend("25", "2026-11-10", { adjustment: true });
      await spend("5", "2026-11-10");
      const range = { start: "2026-11-01", end: "2026-11-30" };
      const lines = async (report: string) => {
        const { currencies } = (await getReport(actor, { report, ...range })) as unknown as {
          currencies: { rows: { label: string; total: string }[] }[];
        };
        return Object.fromEntries(currencies[0]!.rows.map((row) => [row.label, row.total]));
      };
      expect(await lines("cash-flow")).toEqual({
        "Balance adjustments": "-25",
        "Earning and spending": "-5",
      });
      expect((await lines("trial-balance"))["Balance Adjustments (USD)"]).toBe("25");
      expect(Object.values(await lines("income-expense"))).toEqual(["-5"]);
      expect(Object.values(await lines("categories"))).toEqual(["5"]);
    });
  });

  describe("a reconciliation", () => {
    it("works the difference out again with every tick", async () => {
      const first = await spend("40", "2026-11-05");
      const second = await spend("20", "2026-11-20");
      const started = await start("940");
      expect(started).toMatchObject({ bookBalance: "1000", difference: "-60", finishedAt: null });
      expect(await tick(started.id, first.id)).toMatchObject({ difference: "-20" });
      expect(await tick(started.id, first.id)).toMatchObject({ difference: "-20", version: 1 });
      expect(await tick(started.id, second.id)).toMatchObject({ difference: "0" });
      const off = { ticked: false, transactionIds: [second.id] };
      expect(await tickReconciliationEntries(actor, started.id, off)).toMatchObject({
        difference: "-20",
      });
    });

    it("offers everything unticked however old, and a few days after, and nothing void", async () => {
      const old = await spend("1", "2026-01-02");
      const last = await spend("2", "2026-11-30");
      const after = await spend("3", "2026-12-05");
      await spend("4", "2026-12-06");
      await remove((await spend("5", "2026-11-02")).id);
      const { id } = await start("900");
      const { items, totalCount } = await listReconciliationEntries(actor, id, {});
      expect(items.map((item) => [item.transactionId, item.afterStatement])).toEqual([
        [old.id, false],
        [last.id, false],
        [after.id, true],
      ]);
      expect(totalCount).toBe(3);
      expect(items.every((item) => !item.ticked && !item.inFile)).toBe(true);
      await tickReconciliationEntries(actor, id, { ticked: true, all: true });
      const ticked = await listReconciliationEntries(actor, id, { ticked: "true" });
      expect(ticked.items.map((item) => item.transactionId)).toEqual([old.id, last.id]);
      const paged = await listReconciliationEntries(actor, id, { page: "2", limit: "2" });
      expect(paged).toMatchObject({ page: 2, totalPages: 2, totalCount: 3 });
      // An empty list would say there is nothing left to tick.
      const past = await listReconciliationEntries(actor, id, { page: "9", limit: "2" });
      expect(past).toMatchObject({ page: 2, items: paged.items });
      const records = await listReconciliations(actor, checking, { page: "9" });
      expect(records).toMatchObject({ page: 1, items: [{ id }] });
      expect(paged.items.map((item) => item.transactionId)).toEqual([after.id]);
    });

    it("finishes at nothing left, is not counted again, and leaves what came after", async () => {
      const { id } = await reconciled();
      const finished = await getReconciliation(actor, id);
      expect(finished).toMatchObject({ difference: "0", version: 2, adjustmentId: null });
      expect(finished.finishedAt).not.toBeNull();
      await spend("7", "2026-12-02");
      const account = await getAccount(actor, checking);
      expect(account).toMatchObject({
        reconciledTo: { date: "2026-11-30", balance: "940" },
        balanceSetTo: null,
        unreconciledCount: 1,
      });
      const listed = await listAccounts(actor);
      expect(listed.find((one) => one.id === checking)).toMatchObject({ unreconciledCount: 1 });
      const next = await start("933", "2026-12-20");
      expect(next).toMatchObject({ bookBalance: "940", difference: "-7" });
      const { items } = await listReconciliationEntries(actor, next.id, {});
      expect(items).toHaveLength(1);
      expect(await history(id)).toEqual(["create", "finish"]);
    });

    it("says nothing about an account nobody has reconciled", async () => {
      await spend("7", "2026-11-02");
      expect(await getAccount(actor, checking)).toMatchObject({
        reconciledTo: null,
        balanceSetTo: null,
        unreconciledCount: null,
      });
    });

    it("posts the difference only when it is asked to, dated the statement and ticked", async () => {
      await spend("40", "2026-11-05");
      const { id } = await start("950");
      await expect(finish(id)).rejects.toThrow("There is still a difference");
      expect((await listTransactions(actor, {})).items).toHaveLength(1);

      await expect(finish(id, { difference: "-49", adjust: true })).rejects.toThrow(
        "The difference has changed since you looked",
      );
      const done = await finish(id, { adjust: true });
      expect(done).toMatchObject({ difference: "0", bookBalance: "950" });
      const entry = await getTransaction(actor, done.adjustmentId!);
      expect(entry).toMatchObject({
        type: "withdrawal",
        date: "2026-11-30",
        sourceAmount: "50",
        adjustment: true,
        payee: "Balance adjustment",
      });
      expect(await otherHalf(entry.id)).toEqual(["adjustment"]);
      const { items } = await listReconciliationEntries(actor, id, { ticked: "true" });
      expect(items.map((item) => item.transactionId)).toEqual([entry.id]);
      // The one nobody ticked was not touched.
      expect((await getAccount(actor, checking)).unreconciledCount).toBe(1);
      expect(await netOf()).toBe(0);
    });

    it("posts once however often one finish is sent, and once for two at the same moment", async () => {
      const { id, version } = await start("950");
      const request = {
        expectedVersion: version,
        difference: "-50",
        adjust: true,
        idempotencyKey: key(),
      };
      const [one, two] = await Promise.all([
        finishReconciliation(actor, id, request),
        finishReconciliation(actor, id, request),
      ]);
      expect(two).toEqual(one);
      expect(await finishReconciliation(actor, id, request)).toEqual(one);
      await expect(
        finishReconciliation(actor, id, { ...request, idempotencyKey: key() }),
      ).rejects.toThrow("That reconciliation is finished");
      expect((await listTransactions(actor, {})).items).toHaveLength(1);
    });

    it("is one at a time on an account, after the last, and answers a repeated start", async () => {
      const { id } = await start("940");
      expect((await start("940.00")).id).toBe(id);
      await expect(start("941")).rejects.toThrow("is open already");
      await expect(start("900", "2099-01-01")).rejects.toThrow();
      await finish(id, { adjust: true });
      await expect(start("940", "2026-11-30")).rejects.toThrow(
        "Checking is already reconciled to 2026-11-30",
      );
      await expect(start("940", "2099-01-01")).rejects.toThrow("That day has not ended yet");
      const later = await open(actor, "Later", { openingDate: "2026-06-01" });
      await expect(start("1000", "2026-05-31", later)).rejects.toThrow(
        "Later starts on 2026-06-01",
      );
      const both = await Promise.allSettled([
        start("1000", "2026-07-01", later),
        start("1000", "2026-07-01", later),
      ]);
      const ids = both.map((result) => (result.status === "fulfilled" ? result.value.id : null));
      expect(ids[0]).toBeTruthy();
      expect(ids[1]).toBe(ids[0]);
    });

    it("can be opened again with its ticks, and keeps the order of its neighbors", async () => {
      const { id, second } = await reconciled();
      const december = await start("940", "2026-12-20");
      await expect(reopenReconciliation(actor, id, 2)).rejects.toThrow("is open. Finish it");
      await finish(december.id);
      await expect(reopenReconciliation(actor, id, 1)).rejects.toThrow("changed while you were");
      const again = await reopenReconciliation(actor, id, 2);
      expect(again).toMatchObject({ finishedAt: null, difference: "0", version: 3 });
      expect((await getAccount(actor, checking)).reconciledTo?.date).toBe("2026-12-20");
      await expect(
        updateReconciliation(actor, id, { expectedVersion: 3, statementDate: "2026-12-20" }),
      ).rejects.toThrow("has a later reconciliation");
      const moved = await updateReconciliation(actor, id, {
        expectedVersion: 3,
        statementDate: "2026-11-10",
        statementBalance: "960",
      });
      // The entry of the 20th is not on a statement that ends on the 10th.
      expect(moved).toMatchObject({ difference: "0", version: 4 });
      const { items } = await listReconciliationEntries(actor, id, { ticked: "false" });
      expect(items.map((item) => item.transactionId)).toEqual([]);
      expect((await getReconciliation(actor, december.id)).difference).toBe("-20");
      await updateReconciliation(actor, id, {
        expectedVersion: 4,
        statementDate: "2026-11-30",
        statementBalance: "940",
      });
      await tick(id, second.id);
      await finish(id);
      expect((await getReconciliation(actor, december.id)).difference).toBe("0");
      expect(await history(id)).toEqual([
        "create",
        "finish",
        "reopen",
        "update",
        "update",
        "finish",
      ]);
    });

    it("writes nothing for an edit that changes nothing", async () => {
      const { id } = await start("940");
      const same = { expectedVersion: 1, statementBalance: "940.00", statementDate: "2026-11-30" };
      expect((await updateReconciliation(actor, id, same)).version).toBe(1);
      expect(await history(id)).toEqual(["create"]);
    });

    it("goes when it is discarded, and every entry stays", async () => {
      const entry = await spend("40", "2026-11-05");
      const { id } = await start("950");
      await tick(id, entry.id);
      await expect(discardReconciliation(actor, id, 9)).rejects.toThrow("changed while you were");
      await discardReconciliation(actor, id, 1);
      await expect(getReconciliation(actor, id)).rejects.toThrow("Reconciliation not found");
      expect(await getTransaction(actor, entry.id)).toMatchObject({ version: entry.version });
      expect(await history(id)).toEqual(["create", "delete"]);
      const { id: finished } = await reconciled();
      await expect(discardReconciliation(actor, finished, 2)).rejects.toThrow("is finished");
    });

    it("refuses an entry of another account, one ticked elsewhere, and any on a finished one", async () => {
      const { id, first } = await reconciled();
      await expect(tick(id, first.id)).rejects.toThrow("That reconciliation is finished");
      const next = await start("940", "2026-12-20");
      await expect(tick(next.id, first.id)).rejects.toThrow("the statement of 2026-11-30");
      const other = await open(actor, "Savings");
      const theirs = await spend("5", "2026-11-05", { fromAccountId: other });
      await expect(tick(next.id, theirs.id)).rejects.toThrow("cannot be ticked here");
    });

    it("ticks a transfer on each of its accounts by itself", async () => {
      const savings = await open(actor, "Savings");
      const transfer = await createTransaction(
        actor,
        {
          type: "transfer",
          date: "2026-11-15",
          payee: "Rainy day",
          description: null,
          fromAccountId: checking,
          toAccountId: savings,
          sourceAmount: "100",
        },
        key(),
      );
      const here = await start("900");
      expect(await tick(here.id, transfer.id)).toMatchObject({ difference: "0" });
      const there = await start("1100", "2026-11-30", savings);
      expect(there.difference).toBe("100");
      expect(await tick(there.id, transfer.id)).toMatchObject({ difference: "0" });
    });

    it("works in the account's own currency, for money owed as for money held", async () => {
      const card = await open(actor, "Carte", {
        type: "credit_card",
        currency: "EUR",
        openingBalance: "-200",
      });
      const bought = await spend("30.5", "2026-11-05", { fromAccountId: card });
      const { id } = await start("-230.50", "2026-11-30", card);
      expect(await tick(id, bought.id)).toMatchObject({ bookBalance: "-230.5", difference: "0" });
      const done = await finish(id);
      expect(done.warnings).toBeUndefined();
    });

    it("ticks more than one batch at once", async () => {
      const many = BATCH_ROWS + 20;
      const rows = Array.from({ length: many }, () => ({
        id: randomUUID(),
        userId: actor.userId,
        type: "withdrawal" as const,
        date: "2026-11-05",
        payee: "Meter",
        sourceAccountId: checking,
        sourceAmount: "1",
        sourceCurrency: "USD",
      }));
      const [spending] = await getDb()
        .insert(ledgerAccounts)
        .values({
          userId: actor.userId,
          name: "Expenses",
          type: "cash",
          systemKind: "expense",
          currency: "USD",
          openingDate: "2026-01-01",
        })
        .onConflictDoNothing()
        .returning();
      await getDb().insert(transactions).values(rows);
      await getDb()
        .insert(postings)
        .values(
          rows.flatMap(({ id }) =>
            [
              { accountId: checking, amount: "-1" },
              { accountId: spending!.id, amount: "1" },
            ].map((half) => ({
              ...half,
              userId: actor.userId,
              transactionId: id,
              currency: "USD",
              date: "2026-11-05",
            })),
          ),
        );
      const { id } = await start(String(1000 - many));
      const all = await tickReconciliationEntries(actor, id, { ticked: true, all: true });
      expect(all.difference).toBe("0");
      expect((await getReconciliation(actor, id)).counts.ticked).toBe(many);
      const none = await tickReconciliationEntries(actor, id, { ticked: false, all: true });
      expect(none.difference).toBe(String(-many));
      await tickReconciliationEntries(actor, id, { ticked: true, all: true });
      expect(await discardReconciliation(actor, id, 1)).toEqual({ id, deleted: true });
    });

    it("takes a split and a refund as one line each, for what reached the account", async () => {
      const split = await spend("60", "2026-11-05", {
        legs: [
          { amount: "45", categoryName: "Food" },
          { amount: "15", categoryName: "Household" },
        ],
      });
      const back = await createTransaction(
        actor,
        {
          type: "deposit",
          date: "2026-11-09",
          payee: "Grocer",
          description: null,
          amount: "5",
          toAccountId: checking,
          categoryName: "Food",
          categoryKind: "expense",
        },
        key(),
        true,
      );
      const { id } = await start("945");
      const page = await listReconciliationEntries(actor, id, {});
      expect(page.items.map((entry) => [entry.transactionId, entry.amount])).toEqual([
        [split.id, "-60"],
        [back.id, "5"],
      ]);
      expect((await tick(id, split.id, back.id)).difference).toBe("0");
    });

    it("counts an entry deleted while it is ticked for nothing, and again once it is back", async () => {
      const entry = await spend("40", "2026-11-05");
      const { id } = await start("960");
      await tick(id, entry.id);
      await remove(entry.id);
      expect((await getReconciliation(actor, id)).difference).toBe("-40");
      expect((await listReconciliationEntries(actor, id, {})).items).toEqual([]);
      await remove(entry.id, false);
      expect((await getReconciliation(actor, id)).difference).toBe("0");
      // Three postings by now, and still one line of the statement.
      expect((await listReconciliationEntries(actor, id, {})).items).toMatchObject([
        { transactionId: entry.id, amount: "-40", ticked: true },
      ]);
    });

    it("ends on the person's own day, which may be tomorrow somewhere else", async () => {
      // A day apart at every moment, so no clock has to be held still.
      const [ahead, behind] = ["Pacific/Kiritimati", "Pacific/Niue"];
      const day = todayIn(ahead!);
      await setPreferences(actor, { timezone: behind });
      await expect(start("1000", day)).rejects.toThrow();
      await expect(
        setStatedBalance(actor, checking, { balance: "5", date: day, idempotencyKey: key() }),
      ).rejects.toThrow("That day has not ended yet");
      await setPreferences(actor, { timezone: ahead });
      expect((await start("1000", day)).statementDate).toBe(day);
      const stated = await setStatedBalance(actor, checking, {
        balance: "990",
        idempotencyKey: key(),
      });
      expect(stated.statementDate).toBe(day);
    });

    it("works with nothing on the account at all", async () => {
      const empty = await open(actor, "Drawer", { openingBalance: "0" });
      const { id } = await start("0", "2026-11-30", empty);
      expect((await listReconciliationEntries(actor, id, {})).items).toEqual([]);
      expect(await tickReconciliationEntries(actor, id, { ticked: true, all: true })).toMatchObject(
        { difference: "0" },
      );
      expect((await finish(id)).finishedAt).not.toBeNull();
    });

    it("can be read on an account put away, and only be discarded there", async () => {
      const { id } = await start("940");
      const { version } = await getAccount(actor, checking);
      await setAccountArchived(actor, checking, version, true);
      expect(await getReconciliation(actor, id)).toMatchObject({ bookBalance: "1000" });
      await expect(
        tickReconciliationEntries(actor, id, { ticked: true, all: true }),
      ).rejects.toThrow('"Checking" is archived');
      await expect(
        setStatedBalance(actor, checking, { balance: "5", idempotencyKey: key() }),
      ).rejects.toThrow('"Checking" is archived');
      await expect(start("5", "2026-12-01")).rejects.toThrow('"Checking" is archived');
      expect(await discardReconciliation(actor, id, 1)).toMatchObject({ deleted: true });
    });

    it("belongs to one person", async () => {
      const { id } = await start("940");
      const entry = await spend("5", "2026-11-05");
      const stranger = await person();
      for (const attempt of [
        () => getReconciliation(stranger, id),
        () => listReconciliations(stranger, checking),
        () => listReconciliationEntries(stranger, id, {}),
        () =>
          startReconciliation(stranger, checking, {
            statementDate: "2026-11-30",
            statementBalance: "1",
          }),
        () => updateReconciliation(stranger, id, { expectedVersion: 1, statementBalance: "1" }),
        () => tickReconciliationEntries(stranger, id, { ticked: true, transactionIds: [entry.id] }),
        () =>
          finishReconciliation(stranger, id, {
            expectedVersion: 1,
            difference: "0",
            idempotencyKey: key(),
          }),
        () => reopenReconciliation(stranger, id, 1),
        () => alignAdjustment(stranger, id, { expectedVersion: 1, difference: "0" }),
        () => discardReconciliation(stranger, id, 1),
        () => setStatedBalance(stranger, checking, { balance: "5", idempotencyKey: key() }),
      ]) {
        await expect(attempt()).rejects.toThrow("not found");
      }
    });
  });

  describe("a balance somebody states", () => {
    const state = (balance: string, date?: string, extra: Extra = {}) =>
      setStatedBalance(actor, checking, { balance, date, idempotencyKey: key(), ...extra });

    it("posts what is missing at the end of that day, and nothing where nothing is", async () => {
      await spend("40", "2026-11-05");
      await spend("9", "2026-12-01");
      const set = await state("950", "2026-11-30");
      expect(set).toMatchObject({ kind: "stated", difference: "0", statementDate: "2026-11-30" });
      expect(await getTransaction(actor, set.adjustmentId!)).toMatchObject({
        type: "withdrawal",
        sourceAmount: "10",
        date: "2026-11-30",
        adjustment: true,
      });
      const same = await state("950", "2026-11-30");
      expect(same.adjustmentId).toBeNull();
      expect((await listTransactions(actor, {})).items).toHaveLength(3);
      expect(await getAccount(actor, checking)).toMatchObject({
        reconciledTo: null,
        balanceSetTo: { date: "2026-11-30", balance: "950" },
        unreconciledCount: null,
      });
      expect(await history(set.id)).toEqual(["set_balance", "delete"]);
      expect(await history(same.id)).toEqual(["set_balance"]);
    });

    it("is what was last said of a day, and a day before it is still agreed", async () => {
      const before = await state("990", "2026-11-29");
      const morning = await state("950", "2026-11-30");
      const evening = await state("935", "2026-11-30");
      expect((await listReconciliations(actor, checking, {})).items).toMatchObject([
        { id: evening.id, statementBalance: "935", difference: "0" },
        { id: before.id, statementBalance: "990", difference: "0" },
      ]);
      await expect(getReconciliation(actor, morning.id)).rejects.toThrow("not found");
      expect((await getAccount(actor, checking)).balance).toBe("935");
      expect((await listTransactions(actor, {})).items).toHaveLength(3);
    });

    it("is written once under one key, and never for a day to come or before the account", async () => {
      const idempotencyKey = key();
      const one = await state("1500", "2026-11-30", { idempotencyKey });
      expect(await state("1500", "2026-11-30", { idempotencyKey })).toEqual(one);
      expect(await getDb().$count(reconciliations, eq(reconciliations.userId, actor.userId))).toBe(
        1,
      );
      await expect(state("1", "2099-01-01")).rejects.toThrow("That day has not ended yet");
      await expect(state("1", "2025-12-31")).rejects.toThrow("Checking starts on 2026-01-01");
      expect((await state("5")).statementDate <= new Date().toISOString().slice(0, 10)).toBe(true);
    });

    it("does not stand in the way of deleting an account that never held an entry", async () => {
      const empty = await open(actor, "Empty", { openingBalance: "0" });
      await setStatedBalance(actor, empty, { balance: "0", idempotencyKey: key() });
      const { version } = await getAccount(actor, empty);
      expect(await deleteAccount(actor, empty, version)).toMatchObject({ deleted: true });
    });

    it("survives putting the account away and bringing it back", async () => {
      const set = await state("950", "2026-11-30");
      const { version } = await getAccount(actor, checking);
      const away = await setAccountArchived(actor, checking, version, true);
      expect((await getReconciliation(actor, set.id)).difference).toBe("0");
      await setAccountArchived(actor, checking, away.version, false);
      const back = await getReconciliation(actor, set.id);
      expect(back).toMatchObject({ difference: "0", changes: { count: 0 } });
    });
  });

  describe("what changes afterwards", () => {
    it("puts the record out by it, and names what each entry was and is", async () => {
      const { id, first, second } = await reconciled();
      const answer = await edit(first.id, { amount: "60" });
      expect(answer.warnings).toEqual([
        "You reconciled Checking to 940 USD on 2026-11-30. This takes 20 USD off what it held then.",
      ]);
      await remove(second.id);
      const record = await getReconciliation(actor, id);
      expect(record.difference).toBe("0");
      expect(record.changes.rows).toEqual([
        {
          transactionId: first.id,
          payee: "Grocer",
          was: { date: "2026-11-05", amount: "-40" },
          is: { date: "2026-11-05", amount: "-60" },
        },
        {
          transactionId: second.id,
          payee: "Grocer",
          was: { date: "2026-11-20", amount: "-20" },
          is: null,
        },
      ]);
      await remove(second.id, false);
      expect((await getReconciliation(actor, id)).difference).toBe("20");
    });

    it("says nothing for a category, a note, a payee, or a day still before the statement", async () => {
      const groceries = await createCategory(actor, { name: "Groceries", kind: "expense" });
      const { id, first } = await reconciled();
      const answer = await edit(first.id, {
        categoryId: groceries.id,
        payee: "Greengrocer",
        notes: "Apples",
      });
      expect(answer.warnings).toBeUndefined();
      expect((await getReconciliation(actor, id)).changes.count).toBe(0);
      expect((await edit(first.id, { date: "2026-11-06" })).warnings).toBeUndefined();
      expect((await getReconciliation(actor, id)).difference).toBe("0");
      expect((await edit(first.id, { date: "2026-12-06" })).warnings).toEqual([
        "You reconciled Checking to 940 USD on 2026-11-30. This adds 40 USD to what it held then.",
      ]);
    });

    it("warns about an entry added, moved to another account, or brought back", async () => {
      const { first } = await reconciled();
      const savings = await open(actor, "Savings");
      expect((await spend("5", "2026-12-01")).warnings).toBeUndefined();
      const added = await spend("5", "2026-11-30");
      expect(added.warnings).toEqual([
        "You reconciled Checking to 940 USD on 2026-11-30. This takes 5 USD off what it held then.",
      ]);
      const moved = await edit(first.id, { fromAccountId: savings });
      expect(moved.warnings).toEqual([
        "You reconciled Checking to 940 USD on 2026-11-30. This adds 40 USD to what it held then.",
      ]);
      expect((await remove(added.id)).warnings).toHaveLength(1);
      expect((await remove(added.id, false)).warnings).toHaveLength(1);
    });

    it("says it of the set for a mass edit and a mass delete, before and after", async () => {
      const { first, second } = await reconciled();
      const selection = {
        mode: "ids" as const,
        items: [first, second].map(({ id, version }) => ({ id, expectedVersion: version })),
      };
      const sentence =
        "You reconciled Checking to 940 USD on 2026-11-30. This changes what it held then.";
      const moved = { selection, patch: { date: "2026-12-05" } };
      const dry = await bulkEditTransactions(actor, {
        ...moved,
        dryRun: true,
        idempotencyKey: key(),
      });
      expect(dry.warnings).toEqual([sentence]);
      const within = { selection, patch: { date: "2026-11-02" }, dryRun: true };
      expect(
        (await bulkEditTransactions(actor, { ...within, idempotencyKey: key() })).warnings,
      ).toBeUndefined();
      const idempotencyKey = key();
      const removed = await bulkDeleteTransactions(actor, { selection, idempotencyKey });
      expect(removed.warnings).toEqual([sentence]);
      expect(await bulkDeleteTransactions(actor, { selection, idempotencyKey })).toEqual(removed);
    });

    it("says it of rows committed from the queue, before and after", async () => {
      await reconciled();
      const rows = await Promise.all(
        ["2026-11-12", "2026-12-02"].map(
          async (date) =>
            (await createStage(actor, {
              idempotencyKey: key(),
              draft: {
                type: "withdrawal",
                date,
                payee: `Late ${date}`,
                description: null,
                amount: "7",
                fromAccountId: checking,
              },
            })) as unknown as { id: string; version: number },
        ),
      );
      const commit = (chosen: typeof rows, extra: Extra = {}) =>
        commitStages(actor, {
          stagedIds: chosen.map(({ id }) => id),
          expectedVersions: Object.fromEntries(chosen.map(({ id, version }) => [id, version])),
          idempotencyKey: key(),
          ...extra,
        });
      const sentence =
        "You reconciled Checking to 940 USD on 2026-11-30. This changes what it held then.";
      expect(await commit(rows, { dryRun: true })).toMatchObject({ warnings: [sentence] });
      expect(await commit([rows[1]!])).not.toHaveProperty("warnings");
      const sent = { idempotencyKey: key() };
      const first = await commit([rows[0]!], sent);
      expect(first).toMatchObject({ warnings: [sentence] });
      expect(await commit([rows[0]!], sent)).toEqual(first);
    });

    it("says it when a join makes one of its entries a transfer's half, and when it is undone", async () => {
      const { id, first } = await reconciled();
      const card = await open(actor, "Card", { type: "credit_card", openingBalance: "-500" });
      const on = await start("-460", "2026-11-30", card);
      await finish(on.id, { adjust: true });
      const arrived = (await createStage(actor, {
        idempotencyKey: key(),
        draft: {
          type: "deposit",
          date: "2026-11-06",
          payee: "Payment received",
          description: null,
          amount: "40",
          toAccountId: card,
        },
      })) as unknown as { id: string; version: number };
      const joined = await joinTransfer(actor, {
        stagedId: arrived.id,
        expectedVersion: arrived.version,
        other: { kind: "committed", id: first.id, expectedVersion: first.version },
        idempotencyKey: key(),
      });
      // Checking is where it was. The card owes forty less than was agreed.
      const said = [
        "You reconciled Card to 460 USD owed on 2026-11-30. This takes 40 USD off what was owed then.",
      ];
      expect(joined).toMatchObject({ warnings: said });
      expect((await getReconciliation(actor, id)).difference).toBe("0");
      expect((await getReconciliation(actor, id)).changes.count).toBe(0);
      const apart = await undoTransferJoin(actor, joined.id, joined.transfer.version);
      expect(apart).toMatchObject({
        warnings: [
          "You reconciled Card to 460 USD owed on 2026-11-30. This adds 40 USD to what was owed then.",
        ],
      });
      expect((await getReconciliation(actor, id)).difference).toBe("0");
    });

    it("says it of a change somebody proposed, before it is committed and after", async () => {
      const { first, second } = await reconciled();
      const card = await open(actor, "Card", { type: "credit_card", openingBalance: "-500" });
      const on = await start("-460", "2026-11-30", card);
      await finish(on.id, { adjust: true });
      const agreedAt = "You reconciled Checking to 940 USD on 2026-11-30.";
      const naming = async (id: string) => {
        const { version } = await getTransaction(actor, id);
        return { mode: "ids" as const, items: [{ id, expectedVersion: version }] };
      };
      const decided = async (change: Extra) => {
        const { id } = await createProposal(actor, { ...change, idempotencyKey: key() });
        const { warnings: before } = await getProposal(actor, id);
        const committed = await commitProposal(actor, { id, idempotencyKey: key() });
        expect(committed.warnings).toEqual(before);
        return before;
      };
      const draft = {
        type: "withdrawal",
        date: "2026-11-05",
        payee: "Grocer",
        description: null,
        fromAccountId: checking,
      };
      const update = async (amount: string, extra: Extra = {}) => ({
        kind: "update_transaction",
        transactionId: first.id,
        expectedVersion: (await getTransaction(actor, first.id)).version,
        draft: { ...draft, amount, ...extra },
      });
      expect(await decided(await update("60"))).toEqual([
        `${agreedAt} This takes 20 USD off what it held then.`,
      ]);
      expect(await decided(await update("60", { notes: "Apples" }))).toBeUndefined();
      const patch = { date: "2026-12-05" };
      expect(
        await decided({
          kind: "bulk_edit_transactions",
          selection: await naming(second.id),
          patch,
        }),
      ).toEqual([`${agreedAt} This changes what it held then.`]);
      const third = await spend("40", "2026-11-06");
      const arrived = (await createStage(actor, {
        idempotencyKey: key(),
        draft: { ...draft, type: "deposit", amount: "40", toAccountId: card, payee: "Received" },
      })) as unknown as { id: string; version: number };
      expect(
        await decided({
          kind: "join_transfer",
          stagedId: arrived.id,
          expectedVersion: arrived.version,
          other: { kind: "committed", id: third.id, expectedVersion: third.version },
        }),
      ).toEqual([
        "You reconciled Card to 460 USD owed on 2026-11-30. This takes 40 USD off what was owed then.",
      ]);
      expect(
        await decided({ kind: "bulk_delete_transactions", selection: await naming(first.id) }),
      ).toEqual([`${agreedAt} This changes what it held then.`]);
      // Void already, so there is nothing left for it to move.
      expect(await decided(await update("70"))).toBeUndefined();
    });

    it("names the opening balance where that is what changed", async () => {
      const { id } = await reconciled();
      const { version } = await getAccount(actor, checking);
      const updated = await updateAccount(actor, checking, {
        expectedVersion: version,
        openingBalance: "1100",
      });
      expect(updated.warnings).toEqual([
        "You reconciled Checking to 940 USD on 2026-11-30. This adds 100 USD to what it held then.",
      ]);
      expect(await getReconciliation(actor, id)).toMatchObject({
        difference: "-100",
        changes: {
          count: 1,
          rows: [
            {
              transactionId: null,
              payee: null,
              was: { date: "2026-01-01", amount: "1000" },
              is: { date: "2026-01-01", amount: "1100" },
            },
          ],
        },
      });
    });

    it("names an earlier statement's entry on the later one it also puts out", async () => {
      const { first } = await reconciled();
      const later = await start("940", "2026-12-20");
      await finish(later.id);
      await edit(first.id, { amount: "41" });
      expect(await getReconciliation(actor, later.id)).toMatchObject({
        difference: "1",
        changes: {
          count: 1,
          rows: [{ transactionId: first.id, was: { amount: "-40" }, is: { amount: "-41" } }],
        },
      });
    });

    const reopen = async (id: string) =>
      reopenReconciliation(actor, id, (await getReconciliation(actor, id)).version);
    const align = async (id: string, extra: Extra = {}) => {
      const { version, difference } = await getReconciliation(actor, id);
      return alignAdjustment(actor, id, { expectedVersion: version, difference, ...extra });
    };

    it("brings the adjustment into line through an ordinary edit, and says so once", async () => {
      const entry = await spend("40", "2026-11-05");
      const { id } = await start("950");
      await tick(id, entry.id);
      const done = await finish(id, { adjust: true });
      expect(done.bookBalance).toBe("950");
      await edit(entry.id, { amount: "70" });
      expect((await getReconciliation(actor, id)).difference).toBe("30");
      await expect(align(id, { difference: "29" })).rejects.toThrow("has changed since you looked");
      const aligned = await align(id);
      expect(aligned).toMatchObject({ difference: "0", adjustmentId: done.adjustmentId });
      expect(await getTransaction(actor, done.adjustmentId!)).toMatchObject({
        type: "deposit",
        destinationAmount: "20",
        adjustment: true,
        version: 2,
      });
      expect(await otherHalf(done.adjustmentId!)).toEqual(["adjustment"]);
      expect((await getReconciliation(actor, id)).changes.count).toBe(0);
      expect(await history(id)).toEqual(["create", "finish", "align"]);
      expect(await netOf()).toBe(0);
    });

    describe("on the day of a balance somebody set", () => {
      const day = "2026-11-30";
      const setTo = (balance: string) =>
        setStatedBalance(actor, checking, { balance, date: day, idempotencyKey: key() });
      const record = async (id: string) => {
        const { difference, changes } = await getReconciliation(actor, id);
        return { difference, changed: changes.rows.map(({ transactionId }) => transactionId) };
      };
      const agreedOn = async (id: string) => (await getTransaction(actor, id)).countedIn;

      it("leaves out what is entered after it was set, however that entry changes", async () => {
        const { id } = await setTo("990");
        const still = { difference: "0", changed: [] };
        const dinner = await spend("25", day);
        expect(dinner).not.toHaveProperty("warnings");
        expect(dinner.countedIn).toEqual([{ accountId: checking, stated: false }]);
        expect(await record(id)).toEqual(still);
        expect(await edit(dinner.id, { amount: "30" })).not.toHaveProperty("warnings");
        expect(await remove(dinner.id)).not.toHaveProperty("warnings");
        expect(await remove(dinner.id, false)).not.toHaveProperty("warnings");
        expect(await edit(dinner.id, { date: "2026-12-02" })).not.toHaveProperty("warnings");
        expect(await agreedOn(dinner.id)).toBeUndefined();
        expect(await edit(dinner.id, { date: day })).not.toHaveProperty("warnings");
        expect(await record(id)).toEqual(still);

        // Dated a day earlier it is what the adjustment stood in for.
        const sooner = await edit(dinner.id, { date: "2026-11-29" });
        expect(sooner.warnings).toEqual([
          "You set the balance of Checking to 990 USD on 2026-11-30. This takes 30 USD off what it held then.",
        ]);
        expect(await agreedOn(dinner.id)).toEqual([{ accountId: checking, stated: false }]);
        expect(await record(id)).toEqual({ difference: "30", changed: [dinner.id] });
        expect((await edit(dinner.id, { date: day })).warnings).toEqual([
          "You set the balance of Checking to 990 USD on 2026-11-30. This adds 30 USD to what it held then.",
        ]);
        expect(await record(id)).toEqual(still);
      });

      /**
       * Both sent at once and the entry second, so its transaction begins before
       * the balance is set and writes after. By its beginning it was there, and
       * bringing that into line would have put the account out by the entry.
       */
      it("leaves out an entry that waited while it was set", async () => {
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
        let work: [ReturnType<typeof setTo>, ReturnType<typeof spend>] | undefined;
        await getDb().transaction(async (tx) => {
          await lockAccountReferences(tx, actor, [checking]);
          const set = setTo("990");
          await waiting(1);
          work = [set, spend("25", day)];
          await waiting(2);
        });
        const [{ id }, dinner] = await Promise.all(work!);
        expect(dinner).not.toHaveProperty("warnings");
        expect(await record(id)).toEqual({ difference: "0", changed: [] });
        expect((await getAccount(actor, checking)).balance).toBe("965");
      });

      it("counts what was there when it was set, wherever up to that day it is moved", async () => {
        const [lunch, earlier] = [await spend("10", day), await spend("4", "2026-11-20")];
        const { id } = await setTo("986");
        expect(await agreedOn(lunch.id)).toBeUndefined();
        expect(await edit(earlier.id, { date: day })).not.toHaveProperty("warnings");
        expect(await edit(lunch.id, { date: "2026-11-25" })).not.toHaveProperty("warnings");
        expect(await edit(lunch.id, { date: day })).not.toHaveProperty("warnings");
        expect((await edit(lunch.id, { amount: "12" })).warnings).toHaveLength(1);
        expect(await record(id)).toEqual({ difference: "2", changed: [lunch.id] });
        expect((await edit(lunch.id, { date: "2026-12-03" })).warnings).toHaveLength(1);
        expect(await agreedOn(lunch.id)).toEqual([{ accountId: checking, stated: true }]);
        expect(await record(id)).toEqual({ difference: "-10", changed: [lunch.id] });
        // Back on that day it is what that balance had, and new to an account it was never on.
        expect((await edit(lunch.id, { date: day, amount: "10" })).warnings).toHaveLength(1);
        expect(await record(id)).toEqual({ difference: "0", changed: [] });
        const savings = await open(actor, "Savings");
        await setStatedBalance(actor, savings, {
          balance: "1000",
          date: day,
          idempotencyKey: key(),
        });
        expect((await edit(lunch.id, { fromAccountId: savings })).warnings).toEqual([
          expect.stringContaining("Checking"),
        ]);
      });

      it("is brought into line without what came after, which still came after", async () => {
        const lunch = await spend("10", day);
        const { id, adjustmentId } = await setTo("950");
        const dinner = await spend("25", day);
        const missed = await spend("6", "2026-11-12");
        expect(missed.warnings).toHaveLength(1);
        expect(await record(id)).toEqual({ difference: "6", changed: [missed.id] });
        expect(await align(id)).toMatchObject({ difference: "0", adjustmentId });
        expect((await getTransaction(actor, adjustmentId!)).sourceAmount).toBe("34");
        expect(await record(id)).toEqual({ difference: "0", changed: [] });
        expect(await edit(dinner.id, { amount: "20" })).not.toHaveProperty("warnings");
        expect((await edit(lunch.id, { amount: "11" })).warnings).toHaveLength(1);
        expect(await record(id)).toEqual({ difference: "1", changed: [lunch.id] });
        expect((await getAccount(actor, checking)).balance).toBe("929");
      });

      it("records another adjustment where the first is there and that balance is without it", async () => {
        const { id, adjustmentId } = await setTo("990");
        const other = await spend("10", "2026-11-12");
        expect(await align(id)).toMatchObject({ difference: "0", adjustmentId });
        expect((await getTransaction(actor, adjustmentId!)).deletedAt).not.toBeNull();
        expect(await remove(adjustmentId!, false)).not.toHaveProperty("warnings");
        expect(await record(id)).toEqual({ difference: "0", changed: [] });
        await edit(other.id, { amount: "14" });
        const second = await align(id);
        expect(second.difference).toBe("0");
        expect(second.adjustmentId).not.toBe(adjustmentId);
        expect(await getTransaction(actor, second.adjustmentId!)).toMatchObject({
          destinationAmount: "4",
          date: day,
        });
      });

      it("says it alike of a mass edit, a mass delete and rows from the queue", async () => {
        const lunch = await spend("10", day);
        await setTo("990");
        const dinner = await spend("25", day);
        const selected = (...entries: { id: string; version: number }[]) => ({
          mode: "ids" as const,
          items: entries.map(({ id, version }) => ({ id, expectedVersion: version })),
        });
        const sentence =
          "You set the balance of Checking to 990 USD on 2026-11-30. This changes what it held then.";
        const dry = async (entry: typeof lunch, patch: Extra) =>
          (
            await bulkEditTransactions(actor, {
              selection: selected(entry),
              patch,
              dryRun: true,
              idempotencyKey: key(),
            })
          ).warnings;
        expect(await dry(lunch, { date: "2026-12-02" })).toEqual([sentence]);
        expect(await dry(dinner, { date: "2026-12-02" })).toBeUndefined();
        expect(await dry(dinner, { date: "2026-11-02" })).toEqual([sentence]);
        expect(await dry(lunch, { date: "2026-11-02" })).toBeUndefined();
        const removed = async (entry: typeof lunch) =>
          bulkDeleteTransactions(actor, { selection: selected(entry), idempotencyKey: key() });
        expect(await removed(dinner)).not.toHaveProperty("warnings");
        expect(await removed(lunch)).toMatchObject({ warnings: [sentence] });

        const row = (await createStage(actor, {
          idempotencyKey: key(),
          draft: {
            type: "withdrawal",
            date: day,
            payee: "Taxi",
            description: null,
            amount: "7",
            fromAccountId: checking,
          },
        })) as unknown as { id: string; version: number };
        const commit = (dryRun: boolean) =>
          commitStages(actor, {
            stagedIds: [row.id],
            expectedVersions: { [row.id]: row.version },
            idempotencyKey: key(),
            dryRun,
          });
        expect(await commit(true)).not.toHaveProperty("warnings");
        expect(await commit(false)).not.toHaveProperty("warnings");
      });

      it("still counts the opening balance, and a statement still goes by its day", async () => {
        const { id } = await setTo("990");
        const account = await getAccount(actor, checking);
        const reopened = await updateAccount(actor, checking, {
          expectedVersion: account.version,
          openingBalance: "1005",
        });
        expect(reopened.warnings).toHaveLength(1);
        expect(await record(id)).toEqual({ difference: "-5", changed: [null] });
        const savings = await open(actor, "Savings");
        const statement = await start("1000", day, savings);
        await finish(statement.id);
        const late = await spend("5", day, { fromAccountId: savings });
        expect(late.warnings).toEqual([expect.stringContaining("You reconciled Savings")]);
      });
    });

    it("warns about an entry ticked on a statement though it is dated after it", async () => {
      const [first, late] = [await spend("40", "2026-11-05"), await spend("20", "2026-12-02")];
      const { id } = await start("940");
      await tick(id, first.id, late.id);
      await finish(id);
      expect((await getTransaction(actor, late.id)).countedIn).toEqual([
        { accountId: checking, statement: true },
      ]);
      expect((await getTransaction(actor, first.id)).countedIn).toBeUndefined();
      const listed = (await listTransactions(actor, {})).items;
      expect(listed.filter(({ countedIn }) => countedIn).map((entry) => entry.id)).toEqual([
        late.id,
      ]);
      const said = (what: string) => [
        `You reconciled Checking to 940 USD on 2026-11-30. This ${what} what it held then.`,
      ];
      const current = await getTransaction(actor, late.id);
      const selection = {
        mode: "ids" as const,
        items: [{ id: late.id, expectedVersion: current.version }],
      };
      const dry = async (patch: Extra) =>
        bulkEditTransactions(actor, { selection, patch, dryRun: true, idempotencyKey: key() });
      const savings = await open(actor, "Savings");
      expect((await dry({ accountId: savings })).warnings).toEqual(said("changes"));
      expect(await dry({ date: "2026-12-04" })).not.toHaveProperty("warnings");

      expect((await edit(late.id, { amount: "22" })).warnings).toEqual(said("takes 2 USD off"));
      expect((await getReconciliation(actor, id)).difference).toBe("2");
      expect(await edit(late.id, { payee: "Corner Shop" })).not.toHaveProperty("warnings");
      expect((await remove(late.id)).warnings).toEqual(said("adds 22 USD to"));
      expect((await remove(late.id, false)).warnings).toEqual(said("takes 22 USD off"));
      expect(await spend("9", "2026-12-02")).not.toHaveProperty("warnings");
    });

    it("says which other balance correcting one puts out", async () => {
      const first = await spend("40", "2026-11-05");
      const one = await start("950");
      await tick(one.id, first.id);
      await finish(one.id, { adjust: true });
      const two = await start("940", "2026-12-20");
      await finish(two.id, { adjust: true });
      await edit(first.id, { amount: "70" });
      expect(await align(two.id)).not.toHaveProperty("warnings");
      expect(await align(one.id)).toMatchObject({
        difference: "0",
        warnings: [
          "You reconciled Checking to 940 USD on 2026-12-20. This adds 30 USD to what it held then.",
        ],
      });
      expect(await getReconciliation(actor, two.id)).toMatchObject({ difference: "-30" });
    });

    it("leaves the adjustment alone where ticks went from an earlier statement and no entry changed", async () => {
      const { id: november, first } = await reconciled();
      const december = await start("900", "2026-12-20");
      const { adjustmentId } = await finish(december.id, { adjust: true });
      const reopened = await reopen(november);
      expect((await getReconciliation(actor, december.id)).changes.fromTicks).toBe("0");
      await discardReconciliation(actor, november, reopened.version);
      expect(await getReconciliation(actor, december.id)).toMatchObject({
        difference: "-60",
        changes: { count: 0, fromTicks: "60" },
      });
      await expect(align(december.id)).rejects.toMatchObject({
        status: 409,
        message: TICKS_CHANGED,
        details: { reconciliationId: december.id, fromTicks: "60" },
      });
      expect(await getTransaction(actor, adjustmentId!)).toMatchObject({ version: 1 });

      await tick((await reopen(december.id)).id, first.id);
      await finish(december.id, { adjust: true });
      expect(await getReconciliation(actor, december.id)).toMatchObject({
        difference: "0",
        changes: { count: 0, fromTicks: "0" },
      });
    });

    it("tells what ticks did from what an entry did, and corrects for an entry alone", async () => {
      const { id: november } = await reconciled();
      const older = await spend("8", "2026-11-25");
      const bought = await spend("15", "2026-12-04");
      const december = await start("900", "2026-12-20");
      await tick(december.id, bought.id);
      await finish(december.id, { adjust: true });
      await edit(bought.id, { amount: "22" });
      expect(await getReconciliation(actor, december.id)).toMatchObject({
        difference: "7",
        changes: { count: 1, fromTicks: "0" },
      });
      await reopen(november);
      await tick(november, older.id);
      expect(await getReconciliation(actor, december.id)).toMatchObject({
        difference: "15",
        changes: { count: 1, fromTicks: "-8" },
      });
      await expect(align(december.id)).rejects.toThrow(TICKS_CHANGED);
      await tickReconciliationEntries(actor, november, {
        ticked: false,
        transactionIds: [older.id],
      });
      expect(await align(december.id)).toMatchObject({ difference: "0" });
    });

    it("flips the entry when the difference does, and voids it when nothing is left", async () => {
      const set = await setStatedBalance(actor, checking, {
        balance: "990",
        date: "2026-11-30",
        idempotencyKey: key(),
      });
      const found = await spend("10", "2026-11-04");
      expect(found.warnings).toEqual([
        "You set the balance of Checking to 990 USD on 2026-11-30. This takes 10 USD off what it held then.",
      ]);
      expect(await getReconciliation(actor, set.id)).toMatchObject({
        difference: "10",
        changes: { count: 1, rows: [{ transactionId: found.id, was: null }] },
      });
      await align(set.id);
      const entry = await getTransaction(actor, set.adjustmentId!);
      expect(entry.deletedAt).not.toBeNull();
      expect((await getReconciliation(actor, set.id)).difference).toBe("0");
      // With none left, a balance somebody stated is held to by another.
      await spend("3", "2026-11-04");
      const again = await align(set.id);
      expect(again.adjustmentId).not.toBe(set.adjustmentId);
      expect(again.difference).toBe("0");
    });

    it("asks for a reopening where a statement has no adjustment to correct", async () => {
      const { id, first } = await reconciled();
      await edit(first.id, { amount: "41" });
      await expect(align(id)).rejects.toThrow("Reopen it to find the difference");
    });

    it("finds a finish whose entries changed while it was open, and finishes on what they are", async () => {
      const entry = await spend("40", "2026-11-05");
      const { id } = await start("950");
      await tick(id, entry.id);
      await edit(entry.id, { amount: "50" });
      expect((await finish(id)).difference).toBe("0");
      expect((await getReconciliation(actor, id)).changes.count).toBe(0);
    });
  });
});
