import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { Actor, TransactionDraft } from "../../src/shared/domain.js";
import {
  defaultLedgerFileKinds,
  type LedgerFile,
  parseLedgerFileText,
  serializeLedgerFile,
  splitLedgerFile,
} from "../../src/shared/ledger-file.js";
import { getDb } from "../../src/server/db/client.js";
import { user } from "../../src/server/db/schema.js";
import { createAccount, listAccounts } from "../../src/server/services/accounts.js";
import { createCategory } from "../../src/server/services/categories.js";
import {
  addLedgerFile,
  exportLedgerFile,
  moveLedgerFile,
  previewLedgerFile,
} from "../../src/server/services/ledger-file.js";
import {
  discardReconciliation,
  finishReconciliation,
  getReconciliation,
  listReconciliationEntries,
  listReconciliations,
  reopenReconciliation,
  setStatedBalance,
  startReconciliation,
  tickReconciliationEntries,
} from "../../src/server/services/reconciliations.js";
import { commitStages, listStages } from "../../src/server/services/staging.js";
import {
  createTransaction,
  getTransaction,
  listTransactions,
  setTransactionDeleted,
  updateTransaction,
} from "../../src/server/services/transactions.js";
import { scratchDatabase } from "./support/scratch-database.js";

const integration = describe.skipIf(!process.env.TEST_DATABASE_URL);
const database = scratchDatabase("reconcile_move");
const key = () => randomUUID();
const kinds = defaultLedgerFileKinds.filter((kind) => kind !== "history");

let source: Actor;
let copy: Actor;
let checking: string;
let savings: string;

const person = async (): Promise<Actor> => {
  const id = randomUUID();
  await getDb()
    .insert(user)
    .values({ id, name: id, email: `${id}@example.com`, emailVerified: true });
  return { userId: id, source: "web" };
};
const open = async (name: string, openingBalance: string) =>
  (
    await createAccount(source, {
      name,
      type: "checking",
      currency: "USD",
      openingDate: "2026-01-01",
      openingBalance,
    })
  ).id;
const enter = async (draft: Record<string, unknown>) =>
  (
    await createTransaction(
      source,
      { payee: "Someone", description: null, ...draft } as TransactionDraft,
      key(),
      true,
    )
  ).id;
const spend = (amount: string, date: string) =>
  enter({ type: "withdrawal", date, amount, fromAccountId: checking });

/** Reconciles an account of the source's to a day, ticking the entries named. */
const reconcile = async (
  accountId: string,
  statementDate: string,
  statementBalance: string,
  ticked: readonly string[],
) => {
  const { id } = await startReconciliation(source, accountId, { statementDate, statementBalance });
  await tickReconciliationEntries(source, id, { ticked: true, transactionIds: ticked });
  const { version, difference } = await getReconciliation(source, id);
  await finishReconciliation(source, id, {
    expectedVersion: version,
    difference,
    adjust: difference !== "0",
    idempotencyKey: key(),
  });
  return id;
};

const exportOf = async (selection: Record<string, unknown> = {}) => {
  const { ledgerFile } = await exportLedgerFile(
    source,
    { kinds, ...selection },
    { maxRows: 100_000, maxContentBytes: 100_000_000 },
  );
  const parsed = parseLedgerFileText(ledgerFile);
  if (!parsed.ok) throw new Error(JSON.stringify(parsed.issues));
  return parsed.file;
};
const move = (file: LedgerFile, part = { index: 1, count: 1 }) =>
  moveLedgerFile(copy, {
    ledgerFile: serializeLedgerFile(file),
    fileName: "ledger.json",
    idempotencyKey: key(),
    part,
  });

/** What a person sees of one account's records, with nothing of either ledger's own in it. */
const seen = async (actor: Actor, name: string) => {
  const account = (await listAccounts(actor)).find((each) => each.name === name)!;
  const { items } = await listReconciliations(actor, account.id);
  return Promise.all(
    items.map(async (record) => {
      const detail = await getReconciliation(actor, record.id);
      const entries = await listReconciliationEntries(actor, record.id, { ticked: "true" });
      return {
        kind: record.kind,
        statementDate: record.statementDate,
        statementBalance: record.statementBalance,
        finishedAt: record.finishedAt,
        difference: record.difference,
        adjustment: record.adjustmentId
          ? (await getTransaction(actor, record.adjustmentId)).payee
          : null,
        ticked: entries.items.map(({ date, amount }) => `${date} ${amount}`),
        changes: detail.changes,
      };
    }),
  );
};

integration("moving a ledger that has been reconciled", () => {
  beforeAll(database.create, 60_000);
  afterAll(database.drop, 60_000);
  beforeEach(async () => {
    source = await person();
    copy = await person();
    checking = await open("Checking", "1000");
    savings = await open("Savings", "0");
  });

  /** Two statements, an open one, a balance that was set, a transfer on each side of it. */
  const kept = async () => {
    const transfer = await enter({
      type: "transfer",
      date: "2026-10-05",
      sourceAmount: "100",
      fromAccountId: checking,
      toAccountId: savings,
    });
    const october = await spend("40", "2026-10-10");
    await reconcile(checking, "2026-10-31", "850", [transfer, october]);
    await reconcile(savings, "2026-10-20", "100", [transfer]);
    const november = await spend("20", "2026-11-10");
    await setStatedBalance(source, savings, {
      balance: "103",
      date: "2026-11-15",
      idempotencyKey: key(),
    });
    const { id } = await startReconciliation(source, checking, {
      statementDate: "2026-11-30",
      statementBalance: "830",
    });
    await tickReconciliationEntries(source, id, { ticked: true, transactionIds: [november] });
    await spend("7", "2026-12-01");
  };

  it("brings the statements, the ticks and the balances somebody set, as they stood", async () => {
    await kept();
    const before = {
      checking: await seen(source, "Checking"),
      savings: await seen(source, "Savings"),
    };
    expect(before.checking).toMatchObject([
      {
        statementDate: "2026-11-30",
        finishedAt: null,
        ticked: ["2026-11-10 -20"],
        difference: "0",
      },
      {
        statementDate: "2026-10-31",
        adjustment: "Balance adjustment",
        ticked: ["2026-10-05 -100", "2026-10-10 -40", "2026-10-31 -10"],
        changes: { count: 0 },
      },
    ]);
    const file = await exportOf();
    expect(
      (await previewLedgerFile(copy, { ledgerFile: serializeLedgerFile(file) })).movePlan.rows,
    ).toMatchObject({ reconciliations: 4 });
    await move(file);
    expect(await seen(copy, "Checking")).toEqual(before.checking);
    expect(await seen(copy, "Savings")).toEqual(before.savings);
    const agreed = async (actor: Actor) =>
      (await listAccounts(actor)).map(
        ({ name, balance, reconciledTo, balanceSetTo, unreconciledCount }) => ({
          name,
          balance,
          reconciledTo,
          balanceSetTo,
          unreconciledCount,
        }),
      );
    expect(await agreed(copy)).toEqual(await agreed(source));

    // Sent again under another key, as one whose key has expired is.
    await move(file);
    expect(await seen(copy, "Checking")).toEqual(before.checking);

    // What changes from here on is told as it is anywhere.
    const { items } = await listTransactions(copy, { limit: 100 });
    const spent = items.find((entry) => entry.date === "2026-10-10")!;
    await setTransactionDeleted(copy, spent.id, spent.version, true);
    expect((await seen(copy, "Checking"))[1]).toMatchObject({
      difference: "-40",
      changes: { count: 1, rows: [{ was: { amount: "-40", date: "2026-10-10" }, is: null }] },
    });
  });

  it("does the same in parts, however the entries fall between them", async () => {
    await kept();
    const file = await exportOf();
    const split = splitLedgerFile(file, { maxRows: 2, maxBytes: 1_000_000 });
    if (!split.ok) throw new Error(split.message);
    expect(split.parts.length).toBeGreaterThan(2);
    for (const [index, part] of split.parts.entries()) {
      await move(part, { index: index + 1, count: split.parts.length });
      // Half of a ledger is not a ledger that has changed.
      for (const record of await seenLoosely(copy)) expect(record.changes.count).toBe(0);
    }
    expect(await seen(copy, "Checking")).toEqual(await seen(source, "Checking"));
    expect(await seen(copy, "Savings")).toEqual(await seen(source, "Savings"));
  });

  it("ticks a transfer on its second account when that account's file comes after", async () => {
    await kept();
    for (const accountId of [checking, savings]) {
      const file = await exportOf({
        kinds: ["accounts", "categories", "entries", "deletedEntries"],
        accountIds: [accountId],
      });
      const other = accountId === checking ? "Savings" : "Checking";
      expect(file.accounts.find((account) => account.name === other)?.detail).toBe("reference");
      await moveLedgerFile(copy, {
        ledgerFile: serializeLedgerFile(file),
        fileName: "ledger.json",
        idempotencyKey: key(),
        // Only the first file names an account that is not here yet.
        decisions:
          accountId === checking
            ? [{ kind: "account", key: other, action: "create", openingDate: "2026-01-01" }]
            : [],
      });
    }
    const on = async (name: string) =>
      (await seen(copy, name)).map(({ statementDate, ticked }) => ({ statementDate, ticked }));
    const there = async (name: string) =>
      (await seen(source, name)).map(({ statementDate, ticked }) => ({ statementDate, ticked }));
    expect(await on("Checking")).toEqual(await there("Checking"));
    expect(await on("Savings")).toEqual(await there("Savings"));
  });

  it("keeps out of a balance what was entered after it was set, on the day it was set for", async () => {
    const day = "2026-11-15";
    await spend("10", day);
    const balance = { balance: "990", date: day, idempotencyKey: key() };
    await setStatedBalance(source, checking, balance);
    const dinner = await spend("25", day);
    await enter({
      type: "transfer",
      date: day,
      sourceAmount: "5",
      fromAccountId: checking,
      toAccountId: savings,
    });
    const before = await seen(source, "Checking");
    expect(before).toMatchObject([{ difference: "0", changes: { count: 0 } }]);

    const file = await exportOf();
    const { key: account } = file.accounts.find(({ name }) => name === "Checking")!;
    const said = Object.fromEntries(
      file.entries.map((entry) => [
        entry.type === "transfer" ? entry.sourceAmount : entry.amount,
        entry.afterBalanceSet,
      ]),
    );
    expect(said).toEqual({ "5": [account], "10": undefined, "25": [account] });
    const split = splitLedgerFile(file, { maxRows: 1, maxBytes: 1_000_000 });
    if (!split.ok) throw new Error(split.message);
    expect(split.parts.length).toBeGreaterThan(2);
    for (const [index, part] of split.parts.entries()) {
      await move(part, { index: index + 1, count: split.parts.length });
    }
    expect(await seen(copy, "Checking")).toEqual(before);

    const { items } = await listTransactions(copy, { limit: 100 });
    const change = async (amount: string) => {
      const { id, version } = items.find((entry) => entry.sourceAmount === amount)!;
      return setTransactionDeleted(copy, id, version, true);
    };
    expect(await change("25")).not.toHaveProperty("warnings");
    expect(await change("5")).not.toHaveProperty("warnings");
    expect(await seen(copy, "Checking")).toEqual(before);
    expect(await change("10")).toMatchObject({ warnings: [expect.stringContaining("990")] });
    expect(await seen(copy, "Checking")).toMatchObject([
      { difference: "-10", changes: { count: 1 } },
    ]);

    // One that is deleted is in no balance, so there is nothing to keep it out of.
    const { version } = await getTransaction(source, dinner);
    await setTransactionDeleted(source, dinner, version, true);
    const deleted = (await exportOf()).entries.find((entry) => entry.deleted);
    expect(deleted).toMatchObject({ amount: "25" });
    expect(deleted).not.toHaveProperty("afterBalanceSet");
  });

  it("refuses a file that keeps an entry out of a balance it does not have", async () => {
    const entry = await spend("25", "2026-11-15");
    await setStatedBalance(source, checking, {
      balance: "990",
      date: "2026-11-15",
      idempotencyKey: key(),
    });
    const file = await exportOf();
    const refusals = (change: Record<string, unknown>) => {
      const entries = file.entries.map((one) => (one.id === entry ? { ...one, ...change } : one));
      const parsed = parseLedgerFileText(serializeLedgerFile({ ...file, entries } as LedgerFile));
      return parsed.ok ? [] : parsed.issues.map(({ message }) => message);
    };
    const [one, other] = ["Checking", "Savings"].map(
      (name) => file.accounts.find((account) => account.name === name)!.key,
    );
    expect(refusals({ afterBalanceSet: [one] })).toEqual([]);
    expect(refusals({ afterBalanceSet: [other] })).toEqual([
      expect.stringContaining("not on an account with the key"),
    ]);
    expect(refusals({ afterBalanceSet: [one], date: "2026-11-16" })).toEqual([
      expect.stringContaining("has no balance set for 2026-11-16 in this file"),
    ]);
  });

  it("leaves them out of a file with a date range, and of an add", async () => {
    await kept();
    const ranged = await exportOf({ end: "2026-11-30" });
    expect(JSON.stringify(ranged)).not.toContain("reconcil");
    const file = await exportOf();
    const added = await addLedgerFile(copy, {
      ledgerFile: serializeLedgerFile(file),
      fileName: "ledger.json",
      idempotencyKey: key(),
    });
    expect(added.plan.rows.reconciliations).toBe(4);
    const { rows } = await getDb().execute(
      sql`select 1 from reconciliation where user_id = ${copy.userId}`,
    );
    expect(rows).toEqual([]);
    // The adjusting entry is still one when it is committed.
    const { items } = await listStages(copy, { limit: 100 });
    expect(
      items.filter(({ draft }) => (draft as { adjustment?: boolean }).adjustment),
    ).toHaveLength(2);
  });

  it("keeps a record that does not add up as it is, and an adjustment whose entry was deleted", async () => {
    const first = await spend("40", "2026-10-10");
    const id = await reconcile(checking, "2026-10-31", "950", [first]);
    const { adjustmentId } = await getReconciliation(source, id);
    const entry = await getTransaction(source, adjustmentId!);
    await setTransactionDeleted(source, entry.id, entry.version, true);
    const whole = await exportOf();
    await move(whole);
    expect(await seen(copy, "Checking")).toMatchObject([
      { difference: "-10", changes: { count: 0 } },
    ]);

    copy = await person();
    await move(await exportOf({ kinds: kinds.filter((kind) => kind !== "deletedEntries") }));
    expect(await seen(copy, "Checking")).toMatchObject([{ difference: "-10", adjustment: null }]);
  });

  it("writes a file of an entry ticked on one account and corrected to another since", async () => {
    const moved = await spend("40", "2026-10-10");
    const stayed = await spend("5", "2026-10-11");
    await reconcile(checking, "2026-10-31", "955", [moved, stayed]);
    const { version } = await getTransaction(source, moved);
    await updateTransaction(source, moved, {
      draft: {
        type: "withdrawal",
        date: "2026-10-10",
        payee: "Someone",
        description: null,
        amount: "40",
        fromAccountId: savings,
      },
      expectedVersion: version,
    });
    const file = await exportOf();
    expect(file.entries.map(({ date, reconciled }) => [date, reconciled])).toEqual([
      ["2026-10-10", undefined],
      ["2026-10-11", { Checking: "2026-10-31" }],
    ]);
    await move(file);
    expect((await seen(source, "Checking"))[0]).toMatchObject({ difference: "-40" });
    expect((await seen(copy, "Checking"))[0]).toMatchObject({
      difference: "-40",
      ticked: ["2026-10-11 -5"],
    });
  });

  it("tells ticks taken off in the copy from the difference a record arrived with", async () => {
    const first = await spend("40", "2026-10-10");
    await reconcile(checking, "2026-10-31", "960", [first]);
    const second = await spend("5", "2026-11-10");
    const later = await reconcile(checking, "2026-11-30", "950", [second]);
    const { adjustmentId } = await getReconciliation(source, later);
    const entry = await getTransaction(source, adjustmentId!);
    await setTransactionDeleted(source, entry.id, entry.version, true);
    await move(await exportOf());
    const [november, october] = (
      await listReconciliations(
        copy,
        (await listAccounts(copy)).find(({ name }) => name === "Checking")!.id,
      )
    ).items;
    expect(await getReconciliation(copy, november!.id)).toMatchObject({
      difference: "-5",
      changes: { count: 0, fromTicks: "0" },
    });
    const reopened = await reopenReconciliation(copy, october!.id, october!.version);
    await discardReconciliation(copy, october!.id, reopened.version);
    expect(await getReconciliation(copy, november!.id)).toMatchObject({
      difference: "-45",
      changes: { count: 0, fromTicks: "40" },
    });
  });

  describe("with a loan paid out of one entry", () => {
    const names = ["Checking", "Savings", "Mortgage"];
    /**
     * A payment ticked on both accounts it reaches and another on the loan's
     * alone, the entry that made the loan agree, and an adjustment on checking
     * whose money turned out to have gone in part to savings.
     */
    const borrowed = async (owed = 5000) => {
      const mortgage = (
        await createAccount(source, {
          name: "Mortgage",
          type: "loan",
          currency: "USD",
          openingDate: "2026-01-01",
          openingBalance: String(-owed),
        })
      ).id;
      const interest = (await createCategory(source, { name: "Interest", kind: "expense" })).id;
      const pay = (date: string, extra: Record<string, unknown> = {}) =>
        enter({
          type: "withdrawal",
          date,
          payee: "Lender",
          amount: "300",
          fromAccountId: checking,
          legs: [
            { accountId: mortgage, amount: "270", note: "Principal", externalId: `L-${date}` },
            { categoryId: interest, amount: "30" },
          ],
          ...extra,
        });
      const october = await pay("2026-10-01");
      const found = await enter({
        type: "withdrawal",
        date: "2026-10-31",
        payee: "Balance adjustment",
        amount: "12",
        fromAccountId: checking,
        adjustment: true,
        legs: [{ accountId: savings, amount: "8" }, { amount: "4" }],
      });
      await reconcile(checking, "2026-10-31", "688", [october, found]);
      await reconcile(savings, "2026-10-31", "8", [found]);
      const november = await pay("2026-11-01");
      // Out by five, which nobody could explain.
      await reconcile(mortgage, "2026-11-30", String(545 - owed), [october, november]);
      const gone = await pay("2026-11-20");
      const { version } = await getTransaction(source, gone);
      await setTransactionDeleted(source, gone, version, true);
    };
    const everywhere = async (actor: Actor) => ({
      records: Object.fromEntries(
        await Promise.all(names.map(async (name) => [name, await seen(actor, name)] as const)),
      ),
      accounts: (await listAccounts(actor))
        .map(({ name, balance, reconciledTo, unreconciledCount }) => ({
          name,
          balance,
          reconciledTo,
          unreconciledCount,
        }))
        .sort((a, b) => a.name.localeCompare(b.name)),
    });

    it("moves whole, each side of an entry ticked against its own statement", async () => {
      await borrowed();
      const before = await everywhere(source);
      expect(before.records).toMatchObject({
        Checking: [{ difference: "0", ticked: ["2026-10-01 -300", "2026-10-31 -12"] }],
        Savings: [{ difference: "0", ticked: ["2026-10-31 8"] }],
        Mortgage: [
          { difference: "0", ticked: ["2026-10-01 270", "2026-11-01 270", "2026-11-30 5"] },
        ],
      });
      const file = await exportOf();
      expect(file.entries.find(({ date }) => date === "2026-10-01")!.reconciled).toEqual({
        Checking: "2026-10-31",
        Mortgage: "2026-11-30",
      });
      expect(file.entries.find(({ payee }) => payee === "Balance adjustment")).toMatchObject({
        adjustment: true,
        legs: [
          { account: "Savings", amount: "8" },
          { category: null, amount: "4" },
        ],
        reconciled: { Checking: "2026-10-31", Savings: "2026-10-31" },
      });
      expect(await move(file)).toMatchObject({
        written: { entries: 4, deleted: 1 },
        balances: { checked: 3, notCompared: 0 },
      });
      expect(await everywhere(copy)).toEqual(before);

      // Out of the copy it is the same file, but for when it was written.
      const written = source;
      source = copy;
      const again = await exportOf();
      source = written;
      expect(again.entries).toEqual(file.entries);
    });

    it("moves in parts", async () => {
      await borrowed();
      const before = await everywhere(source);
      const split = splitLedgerFile(await exportOf(), { maxRows: 2, maxBytes: 1_000_000 });
      if (!split.ok) throw new Error(split.message);
      for (const [index, part] of split.parts.entries()) {
        await move(part, { index: index + 1, count: split.parts.length });
      }
      expect(await everywhere(copy)).toEqual(before);
    });

    it("moves an account's file at a time, and is ticked on each as it comes", async () => {
      // An account a file only names comes in at nothing.
      await borrowed(0);
      const before = await everywhere(source);
      const accountOf = Object.fromEntries(
        (await listAccounts(source)).map(({ id, name }) => [name, id]),
      );
      const here = new Set<string>();
      for (const name of names) {
        const file = await exportOf({
          kinds: ["accounts", "categories", "entries", "deletedEntries"],
          accountIds: [accountOf[name]],
        });
        await moveLedgerFile(copy, {
          ledgerFile: serializeLedgerFile(file),
          fileName: "ledger.json",
          idempotencyKey: key(),
          decisions: file.accounts.flatMap(({ key: account, detail }) =>
            detail === "reference" && !here.has(account)
              ? [{ kind: "account", key: account, action: "create", openingDate: "2026-01-01" }]
              : [],
          ),
        });
        for (const { key: account } of file.accounts) here.add(account);
      }
      const { records } = await everywhere(copy);
      for (const name of names) {
        const ticked = (all: typeof records) =>
          all[name]!.map(({ statementDate, ticked: on }) => ({ statementDate, on }));
        expect(ticked(records), name).toEqual(ticked(before.records));
      }
    });

    it("adds up when it is added instead, and committed", async () => {
      await borrowed();
      await addLedgerFile(copy, {
        ledgerFile: serializeLedgerFile(await exportOf()),
        fileName: "ledger.json",
        idempotencyKey: key(),
      });
      const { items } = await listStages(copy, { limit: 100 });
      expect(items.every(({ validationIssues }) => !(validationIssues as unknown[]).length)).toBe(
        true,
      );
      await commitStages(copy, {
        stagedIds: items.map(({ id }) => id),
        expectedVersions: Object.fromEntries(items.map(({ id, version }) => [id, version])),
        idempotencyKey: key(),
      });
      const balances = async (actor: Actor) =>
        Object.fromEntries((await listAccounts(actor)).map(({ name, balance }) => [name, balance]));
      expect(await balances(copy)).toEqual(await balances(source));
      const { items: added } = await listTransactions(copy, { limit: 100 });
      expect(added.filter(({ adjustment }) => adjustment)).toHaveLength(2);
    });

    it("refuses a file that ticks an entry on an account no part of it is in", async () => {
      await borrowed();
      const file = await exportOf();
      const entry = file.entries.find(({ date }) => date === "2026-10-01")!;
      const broken = {
        ...file,
        entries: [{ ...entry, reconciled: { Savings: "2026-10-31" } }],
      } as LedgerFile;
      const parsed = parseLedgerFileText(serializeLedgerFile(broken));
      expect(parsed.ok ? [] : parsed.issues.map(({ message }) => message)).toEqual([
        expect.stringContaining("not on an account with the key"),
      ]);
    });
  });
});

/** Every record there is, with what has changed on it. */
const seenLoosely = async (actor: Actor) => {
  const records = await Promise.all(
    (await listAccounts(actor)).map(({ id }) => listReconciliations(actor, id)),
  );
  return Promise.all(
    records.flatMap(({ items }) => items).map((record) => getReconciliation(actor, record.id)),
  );
};
