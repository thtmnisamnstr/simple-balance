import { randomUUID } from "node:crypto";
import { eq, inArray } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { Actor, TransactionDraft } from "../../src/shared/domain.js";
import { getDb } from "../../src/server/db/client.js";
import { stagedTransactions, statementBalances, user } from "../../src/server/db/schema.js";
import { createAccount } from "../../src/server/services/accounts.js";
import { stageCsv } from "../../src/server/services/import-export.js";
import { getPreferences } from "../../src/server/services/preferences.js";
import {
  finishReconciliation,
  getReconciliation,
  listReconciliationEntries,
  listReconciliations,
  startReconciliation,
} from "../../src/server/services/reconciliations.js";
import { commitStages, deleteStages } from "../../src/server/services/staging.js";
import { stageStatementFile } from "../../src/server/services/statement-file.js";
import {
  bulkEditTransactions,
  createTransaction,
  listTransactions,
  setTransactionDeleted,
} from "../../src/server/services/transactions.js";
import { joinTransfer } from "../../src/server/services/transfer-matches.js";
import { todayIn } from "../../src/shared/recurrence-dates.js";
import { type BankStatement, ofxFile, qifFile } from "../support/statement-files.js";
import { scratchDatabase } from "./support/scratch-database.js";

const integration = describe.skipIf(!process.env.TEST_DATABASE_URL);
const database = scratchDatabase("reconcile_files");
const key = () => randomUUID();

let actor: Actor;
let checking: string;
let savings: string;

const open = async (name: string, openingBalance: string) =>
  (
    await createAccount(actor, {
      name,
      type: "checking",
      currency: "USD",
      openingDate: "2026-01-01",
      openingBalance,
    })
  ).id;

/** Checking's own number is 111 and Savings' is 222, in every file here. */
const bring = async (statements: readonly BankStatement[], extra: Record<string, unknown> = {}) => {
  const ids: Record<string, string> = { "111": checking, "222": savings };
  const staged = await stageStatementFile(actor, {
    file: ofxFile(statements),
    fileName: "march.ofx",
    idempotencyKey: key(),
    accountDecisions: statements.flatMap(({ account, lines }) =>
      lines.length ? [{ key: account, action: "match", id: ids[account] }] : [],
    ),
    ...extra,
  });
  return "stagedIds" in staged ? staged.stagedIds : [];
};
const versionsOf = async (ids: readonly string[]) =>
  Object.fromEntries(
    (
      await getDb()
        .select({ id: stagedTransactions.id, version: stagedTransactions.version })
        .from(stagedTransactions)
        .where(inArray(stagedTransactions.id, [...ids]))
    ).map((row) => [row.id, row.version]),
  );
const commit = async (...stagedIds: string[]) =>
  commitStages(actor, {
    stagedIds,
    expectedVersions: await versionsOf(stagedIds),
    allowDuplicates: true,
    idempotencyKey: key(),
  });
const throwOut = async (...stagedIds: string[]) =>
  deleteStages(actor, { stagedIds, expectedVersions: await versionsOf(stagedIds) });
const typed = (amount: string, date: string, payee = "Typed by hand") =>
  createTransaction(
    actor,
    {
      type: "withdrawal",
      date,
      payee,
      description: null,
      amount,
      fromAccountId: checking,
    } as TransactionDraft,
    key(),
    true,
  );
const entriesOf = async (id: string) =>
  (await listReconciliationEntries(actor, id, {})).items.map(
    ({ payee, ticked, inFile, amount }) => ({ payee, ticked, inFile, amount }),
  );

const shop = { date: "2026-03-02", amount: "-12.50", id: "A-1", name: "Corner Shop" };
const payroll = { date: "2026-03-05", amount: "1800.00", id: "A-2", name: "Payroll" };
const check = { date: "2026-03-09", amount: "-40.00", id: "A-3", name: "Plumber" };
const endOfMarch = { amount: "2747.50", date: "2026-03-31" };

integration("reconciling with a bank's own file", () => {
  beforeAll(database.create, 60_000);
  afterAll(database.drop, 60_000);
  beforeEach(async () => {
    const id = randomUUID();
    await getDb()
      .insert(user)
      .values({ id, name: id, email: `${id}@example.com`, emailVerified: true });
    actor = { userId: id, source: "web" };
    checking = await open("Checking", "1000");
    savings = await open("Savings", "0");
  });

  it("offers the balance the file gave, on its own day, and starts with its lines ticked", async () => {
    await commit(
      ...(await bring([{ account: "111", lines: [shop, payroll, check], balance: endOfMarch }])),
    );
    await typed("7", "2026-03-12");
    await typed("3", "2026-02-20", "Before any file");

    const { offer } = await listReconciliations(actor, checking);
    expect(offer).toEqual({
      balance: "2747.5",
      date: "2026-03-31",
      entriesThrough: "2026-03-09",
      fileName: "march.ofx",
    });
    const { id } = await startReconciliation(actor, checking, {
      statementDate: offer!.date,
      statementBalance: offer!.balance,
    });
    expect(await entriesOf(id)).toEqual([
      { payee: "Before any file", ticked: false, inFile: null, amount: "-3" },
      { payee: "Corner Shop", ticked: true, inFile: true, amount: "-12.5" },
      { payee: "Payroll", ticked: true, inFile: true, amount: "1800" },
      { payee: "Plumber", ticked: true, inFile: true, amount: "-40" },
      { payee: "Typed by hand", ticked: false, inFile: false, amount: "-7" },
    ]);
    const only = async (query: Record<string, string>) =>
      (await listReconciliationEntries(actor, id, query)).items.map(({ payee }) => payee);
    expect(await only({ inFile: "false" })).toEqual(["Typed by hand"]);
    expect(await only({ inFile: "true", ticked: "false" })).toEqual([]);
    expect(await getReconciliation(actor, id)).toMatchObject({
      difference: "0",
      counts: { ticked: 3, unticked: 2, notInFile: 1 },
      imported: { from: "2026-03-02", through: "2026-03-31" },
      waiting: { count: 0 },
      thrownOut: { count: 0 },
    });
    expect((await listReconciliations(actor, checking)).offer, "one is open").toBeNull();
    expect((await listReconciliations(actor, savings)).offer, "another account").toBeNull();
  });

  it("names what the file has and the books do not", async () => {
    const [bought, , late] = await bring([
      { account: "111", lines: [shop, payroll, check], balance: endOfMarch },
    ]);
    await throwOut(bought!);
    const { id } = await startReconciliation(actor, checking, {
      statementDate: "2026-03-31",
      statementBalance: "2747.50",
    });
    expect(await getReconciliation(actor, id)).toMatchObject({
      counts: { ticked: 0, unticked: 0, notInFile: 0 },
      waiting: {
        count: 2,
        rows: [
          { payee: "Payroll", amount: "1800", date: "2026-03-05", type: "deposit" },
          { payee: "Plumber", amount: "-40", date: "2026-03-09", type: "withdrawal" },
        ],
      },
      thrownOut: { count: 1, rows: [{ id: bought, payee: "Corner Shop", amount: "-12.5" }] },
    });
    // One dated after the statement is on the next one.
    const { version } = await getReconciliation(actor, id);
    await finishReconciliation(actor, id, {
      expectedVersion: version,
      difference: "1747.5",
      adjust: true,
      idempotencyKey: key(),
    });
    expect((await getReconciliation(actor, id)).waiting.rows.map((row) => row.id)).toContain(late);
  });

  const inTheBooks = async (payee: string) =>
    (await listTransactions(actor, { limit: 50 })).items.find((entry) => entry.payee === payee)!;
  const missing = async (id: string) =>
    (await getReconciliation(actor, id)).thrownOut.rows.map((row) => row.payee);
  const upTo = async (statementDate: string) =>
    (await startReconciliation(actor, checking, { statementDate, statementBalance: "0" })).id;

  it("names a line whose entry has been deleted since, or moved to another account", async () => {
    await commit(
      ...(await bring([{ account: "111", lines: [shop, payroll, check], balance: endOfMarch }])),
    );
    const id = await upTo("2026-03-31");
    expect(await missing(id)).toEqual([]);
    const { id: bought, version } = await inTheBooks("Corner Shop");
    await setTransactionDeleted(actor, bought, version, true);
    const paid = await inTheBooks("Plumber");
    await bulkEditTransactions(actor, {
      selection: { mode: "ids", items: [{ id: paid.id, expectedVersion: paid.version }] },
      patch: { accountId: savings },
      idempotencyKey: key(),
    });
    expect((await getReconciliation(actor, id)).thrownOut).toMatchObject({
      count: 2,
      rows: [
        { payee: "Corner Shop", amount: "-12.5" },
        { payee: "Plumber", amount: "-40" },
      ],
    });
    // Typed in again by hand, it is here, though its row knows nothing of that.
    await typed("12.50", "2026-03-02", "The shop");
    expect(await missing(id)).toEqual(["Plumber"]);
  });

  it("does not name a line that another import of it kept, and names one neither did once", async () => {
    const bankCsv = async (...rows: string[]) =>
      (
        (await stageCsv(actor, {
          csv: ["Date,Payee,Amount", ...rows].join("\n"),
          mapping: { date: "Date", payee: "Payee", amount: "Amount" },
          defaultAccountId: checking,
          fileName: "bank.csv",
          idempotencyKey: key(),
        })) as { stagedIds: string[] }
      ).stagedIds;
    const [bread, meat] = ["2026-03-03,Bakery,-4.00", "2026-03-04,Butcher,-9.00"];
    const [firstBread, firstMeat] = await bankCsv(bread!, meat!, "2026-03-04,Kiosk,-1.00");
    const [secondBread, secondMeat] = await bankCsv(bread!, meat!);
    await commit(secondBread!);
    await throwOut(firstBread!, firstMeat!, secondMeat!);
    const id = await upTo("2026-03-31");
    expect(await missing(id)).toEqual(["Butcher"]);
    // The later import is the one that says what became of a line.
    await commit((await bankCsv(meat!))[0]!);
    expect(await missing(id)).toEqual([]);
  });

  it("forgets a file that was put on the wrong account, thrown out or moved off it", async () => {
    const lines = [shop, payroll, check];
    const ids = await bring([{ account: "111", lines, balance: endOfMarch }]);
    expect((await listReconciliations(actor, checking)).offer).not.toBeNull();
    await throwOut(...ids);
    expect((await listReconciliations(actor, checking)).offer).toBeNull();

    await commit(...(await bring([{ account: "111", lines, balance: endOfMarch }])));
    const entries = (await listTransactions(actor, { limit: 50 })).items;
    await bulkEditTransactions(actor, {
      selection: {
        mode: "ids",
        items: entries.map(({ id, version }) => ({ id, expectedVersion: version })),
      },
      patch: { accountId: savings },
      idempotencyKey: key(),
    });
    await typed("7", "2026-03-06");
    expect((await listReconciliations(actor, checking)).offer).toBeNull();
    const id = await upTo("2026-03-31");
    expect(await getReconciliation(actor, id)).toMatchObject({
      imported: null,
      counts: { unticked: 1, notInFile: 0 },
      thrownOut: { count: 0 },
    });
    expect(await entriesOf(id)).toMatchObject([{ payee: "Typed by hand", inFile: null }]);
  });

  it("says nothing of a month no file covers, and does of a quiet week between two", async () => {
    for (const [name, date] of [
      ["January", "2026-01-20"],
      ["February", "2026-02-10"],
      ["June", "2026-06-15"],
    ] as const) {
      const line = { date, amount: "-5.00", id: name, name };
      await commit(
        ...(await bring([{ account: "111", lines: [line], balance: { amount: "1.00", date } }])),
      );
    }
    await typed("7", "2026-01-28", "Between");
    await typed("8", "2026-04-12", "Never covered");
    const id = await upTo("2026-06-30");
    expect(await entriesOf(id)).toMatchObject([
      { payee: "January", inFile: true },
      { payee: "Between", inFile: false },
      { payee: "February", inFile: true },
      { payee: "Never covered", inFile: null },
      { payee: "June", inFile: true },
    ]);
    expect(await getReconciliation(actor, id)).toMatchObject({
      imported: { from: "2026-01-20", through: "2026-06-15" },
      counts: { notInFile: 1 },
    });
  });

  const covering = async (statement: Omit<BankStatement, "account">) => {
    await commit(...(await bring([{ account: "111", ...statement }])));
    for (const date of ["2026-03-01", "2026-03-30", "2026-04-20"]) await typed("7", date, date);
    const id = await upTo("2026-06-30");
    const { imported } = await getReconciliation(actor, id);
    const inFile = Object.fromEntries(
      (await entriesOf(id)).map((entry) => [entry.payee, entry.inFile]),
    );
    return { imported, inFile };
  };

  it("covers the days a file says it is for, whatever its lines and its balance are on", async () => {
    expect(
      await covering({
        lines: [shop, check],
        days: { from: "2026-03-01", through: "2026-03-31" },
        balance: { amount: "947.50", date: "2026-04-25" },
      }),
    ).toEqual({
      imported: { from: "2026-03-01", through: "2026-03-31" },
      inFile: {
        "2026-03-01": false,
        "Corner Shop": true,
        Plumber: true,
        "2026-03-30": false,
        "2026-04-20": null,
      },
    });
  });

  it("does not stretch a file with no days of its own to a balance from long after its lines", async () => {
    expect(
      await covering({
        lines: [shop, check],
        balance: { amount: "947.50", date: "2026-06-30" },
      }),
    ).toEqual({
      imported: { from: "2026-03-02", through: "2026-03-09" },
      inFile: {
        "2026-03-01": null,
        "Corner Shop": true,
        Plumber: true,
        "2026-03-30": null,
        "2026-04-20": null,
      },
    });
  });

  it("covers an account's quiet month from a file with days and no line for it, and no day still to come", async () => {
    await commit(...(await bring([{ account: "111", lines: [shop] }])));
    await bring([
      { account: "111", lines: [], days: { from: "2026-05-01", through: "2999-12-31" } },
      { account: "222", lines: [{ ...payroll, date: "2026-05-05", id: "B-1" }] },
    ]);
    await typed("7", "2026-04-20", "In April");
    await typed("8", "2026-05-20", "In May");
    const id = await upTo("2026-06-30");
    expect(await entriesOf(id)).toMatchObject([
      { payee: "Corner Shop", inFile: true },
      { payee: "In April", inFile: null },
      { payee: "In May", inFile: false },
    ]);
    const { timezone } = await getPreferences(actor);
    expect((await getReconciliation(actor, id)).imported).toEqual({
      from: "2026-03-02",
      through: todayIn(timezone),
    });
  });

  it("does not name a line thrown out for repeating an entry, and counts that entry", async () => {
    const entry = await typed("12.50", "2026-03-02", "Corner Shop");
    const [repeat] = await bring([{ account: "111", lines: [shop], balance: endOfMarch }]);
    const [row] = await getDb()
      .select({ duplicateOfId: stagedTransactions.duplicateOfId })
      .from(stagedTransactions)
      .where(eq(stagedTransactions.id, repeat!));
    expect(row!.duplicateOfId).toBe(entry.id);
    await throwOut(repeat!);
    const { id } = await startReconciliation(actor, checking, {
      statementDate: "2026-03-31",
      statementBalance: "987.50",
    });
    expect(await getReconciliation(actor, id)).toMatchObject({
      difference: "0",
      thrownOut: { count: 0 },
      counts: { ticked: 1, unticked: 0, notInFile: 0 },
    });
  });

  it("offers nothing a statement could not have ended on", async () => {
    const offered = async (balance: { amount: string; date: string }, lines = [shop, check]) => {
      await bring([{ account: "111", lines, balance }]);
      return (await listReconciliations(actor, checking)).offer;
    };
    expect(await offered({ amount: "5", date: "2026-03-08" }), "before the last line").toBeNull();
    expect(await offered({ amount: "5", date: "2999-01-01" }), "a day to come").toBeNull();
    expect(
      await offered({ amount: "5", date: "1900-01-01" }, [{ ...shop, date: "1899-12-30" }]),
      "before the account",
    ).toBeNull();
    expect(await offered({ amount: "", date: "2026-03-31" }), "no amount").toBeNull();
    expect(await offered({ amount: "987.50", date: "2026-03-31" })).toMatchObject({
      balance: "987.5",
    });
    // Once that far is reconciled, the same file says nothing new.
    const { id, version } = await startReconciliation(actor, checking, {
      statementDate: "2026-03-31",
      statementBalance: "1000",
    });
    await finishReconciliation(actor, id, {
      expectedVersion: version,
      difference: "0",
      idempotencyKey: key(),
    });
    expect((await listReconciliations(actor, checking)).offer).toBeNull();
  });

  it("takes a later file's balance though every line in it is here, and an account's with none", async () => {
    await commit(
      ...(await bring([
        { account: "111", lines: [shop] },
        { account: "222", lines: [{ ...payroll, id: "B-1" }] },
      ])),
    );
    const again = await bring([
      { account: "111", lines: [shop], balance: { amount: "987.50", date: "2026-04-01" } },
      { account: "222", lines: [], balance: { amount: "1801", date: "2026-04-02" } },
    ]);
    expect(again).toEqual([]);
    expect((await listReconciliations(actor, checking)).offer).toMatchObject({
      balance: "987.5",
      date: "2026-04-01",
    });
    expect((await listReconciliations(actor, savings)).offer).toMatchObject({
      balance: "1801",
      date: "2026-04-02",
      entriesThrough: null,
    });
    const { id } = await startReconciliation(actor, checking, {
      statementDate: "2026-04-01",
      statementBalance: "987.50",
    });
    expect((await getReconciliation(actor, id)).counts).toMatchObject({ ticked: 1, unticked: 0 });
  });

  it("knows a transfer from the file of each of its accounts, joined before or after it is committed", async () => {
    const out = { date: "2026-03-10", amount: "-300.00", id: "OUT", name: "To savings" };
    const into = { date: "2026-03-11", amount: "300.00", id: "IN", name: "From checking" };
    for (const [index, committed] of [false, true].entries()) {
      const month = (line: typeof out) => ({
        ...line,
        date: line.date.replace("-03-", `-0${3 + index}-`),
        id: `${line.id}-${index}`,
      });
      const [left] = await bring([{ account: "111", lines: [month(out)] }]);
      const [arrived] = await bring([{ account: "222", lines: [month(into)] }]);
      if (committed) await commit(left!);
      const [staged] = await getDb()
        .select()
        .from(stagedTransactions)
        .where(eq(stagedTransactions.id, left!));
      const other = committed
        ? { kind: "committed", id: staged!.committedTransactionId, expectedVersion: 1 }
        : { kind: "staged", id: left, expectedVersion: staged!.version };
      const { transfer } = await joinTransfer(actor, {
        stagedId: arrived,
        expectedVersion: (await versionsOf([arrived!]))[arrived!],
        other,
        idempotencyKey: key(),
      });
      if (!committed) await commit(transfer.id);
    }
    for (const account of [checking, savings]) {
      const { id } = await startReconciliation(actor, account, {
        statementDate: "2026-04-30",
        statementBalance: "1",
      });
      const entries = await entriesOf(id);
      expect(entries).toHaveLength(2);
      expect(entries.every(({ ticked, inFile }) => ticked && inFile)).toBe(true);
    }
  });

  it("says when an account never had a file, which a transfer in another's does not change", async () => {
    const staged = (await stageStatementFile(actor, {
      file: qifFile(
        "!Account | NChecking | ^",
        "!Type:Bank | D2026-03-20 | T-50 | PMove | L[Savings] | ^",
      ),
      fileName: "checking.qif",
      idempotencyKey: key(),
    })) as { stagedIds: string[] };
    await commit(...staged.stagedIds);
    const read = async (account: string) => {
      const { id } = await startReconciliation(actor, account, {
        statementDate: "2026-03-31",
        statementBalance: "1",
      });
      return getReconciliation(actor, id);
    };
    expect(await read(checking)).toMatchObject({
      imported: { from: "2026-03-20", through: "2026-03-20" },
      counts: { ticked: 1, unticked: 0 },
    });
    expect(await read(savings)).toMatchObject({
      imported: null,
      counts: { ticked: 0, unticked: 1 },
    });
  });

  it("takes a CSV's entries as a file's, and a dry run keeps nothing", async () => {
    const csv = {
      csv: "Date,Payee,Amount\n2026-03-03,Bakery,-4.00\n",
      fileName: "march.csv",
      defaultAccountId: checking,
      mapping: { date: "Date", payee: "Payee", amount: "Amount" },
    };
    await stageCsv(actor, { ...csv, idempotencyKey: key(), dryRun: true });
    const noted = () =>
      getDb().select().from(statementBalances).where(eq(statementBalances.userId, actor.userId));
    expect(await noted()).toEqual([]);
    const staged = (await stageCsv(actor, { ...csv, idempotencyKey: key() })) as {
      stagedIds: string[];
    };
    expect(await noted()).toMatchObject([
      {
        accountId: checking,
        entriesFrom: "2026-03-03",
        entriesThrough: "2026-03-03",
        balance: null,
      },
    ]);
    await commit(...staged.stagedIds);
    const { id, difference } = await startReconciliation(actor, checking, {
      statementDate: "2026-03-31",
      statementBalance: "996",
    });
    expect(difference).toBe("0");
    expect(await entriesOf(id)).toEqual([
      { payee: "Bakery", ticked: true, inFile: true, amount: "-4" },
    ]);
    expect((await listReconciliations(actor, checking)).offer).toBeNull();
  });
});
