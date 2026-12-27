import { randomUUID } from "node:crypto";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { eq, inArray } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { CsvLeftOut } from "../../src/shared/csv.js";
import type { Actor, UserAccountType } from "../../src/shared/domain.js";
import { getDb } from "../../src/server/db/client.js";
import { stagedTransactions, user } from "../../src/server/db/schema.js";
import { createMcpServer } from "../../src/server/mcp.js";
import {
  createAccount,
  listAccounts,
  setAccountArchived,
} from "../../src/server/services/accounts.js";
import {
  listActiveImportBatches,
  previewCsvAccounts,
  stageCsv,
} from "../../src/server/services/import-export.js";
import { commitStages } from "../../src/server/services/staging.js";
import { listTransactions } from "../../src/server/services/transactions.js";
import { scratchDatabase } from "./support/scratch-database.js";

/**
 * Files laid out as banks and other programs lay them out, taken from the
 * preview to a committed balance. Small and written here: the headings are the
 * real ones and the rows are nobody's.
 */
const integration = describe.skipIf(!process.env.TEST_DATABASE_URL);
const database = scratchDatabase("csv_layouts");

const person = async (): Promise<Actor> => {
  const id = randomUUID();
  await getDb()
    .insert(user)
    .values({ id, name: id, email: `${id}@example.com`, emailVerified: true });
  return { userId: id, source: "web" };
};

const account = (
  actor: Actor,
  name: string,
  { type = "checking", currency = "USD" }: { type?: UserAccountType; currency?: string } = {},
) =>
  createAccount(actor, {
    name,
    type,
    currency,
    openingDate: "2026-01-01",
    openingBalance: "0",
  });

type Staged = {
  rowCount: number;
  validCount: number;
  invalidCount: number;
  leftOut?: CsvLeftOut;
  stagedIds: string[];
  sample: {
    draft: Record<string, unknown> | null;
    partial?: Record<string, unknown>;
    issues: { field: string; message: string }[];
  }[];
};

const stage = async (actor: Actor, csv: string, input: Record<string, unknown> = {}) =>
  (await stageCsv(actor, {
    csv,
    fileName: "file.csv",
    idempotencyKey: randomUUID(),
    ...input,
  })) as unknown as Staged;

/** The file staged the way its preview suggests, opening every account it names. */
const stageAsSuggested = async (
  actor: Actor,
  csv: string,
  input: Record<string, unknown> = {},
  mapping: Record<string, unknown> = {},
) => {
  const preview = await previewCsvAccounts(actor, { csv });
  const staged = await stage(actor, csv, {
    accountColumn: preview.accountColumn ?? undefined,
    accountDecisions: preview.accounts
      .filter(({ resolution }) => resolution === "undecided")
      .map(({ inputName, currencies }) => ({
        key: inputName,
        action: "create",
        type: /card/i.test(inputName) ? "credit_card" : "checking",
        currency: currencies[0] ?? "USD",
      })),
    ...(preview.readsItself ? {} : { mapping: { ...preview.suggestedMapping, ...mapping } }),
    ...input,
  });
  return { preview, staged };
};

const commitAll = async (actor: Actor, stagedIds: string[]) => {
  const rows = await getDb()
    .select({ id: stagedTransactions.id, version: stagedTransactions.version })
    .from(stagedTransactions)
    .where(inArray(stagedTransactions.id, stagedIds));
  return commitStages(actor, {
    stagedIds,
    expectedVersions: Object.fromEntries(rows.map((row) => [row.id, row.version])),
    idempotencyKey: randomUUID(),
  });
};

const balances = async (actor: Actor) =>
  Object.fromEntries((await listAccounts(actor)).map((each) => [each.name, Number(each.balance)]));

const lines = (...rows: string[]) => rows.join("\n");

const revolut = (...rows: string[]) =>
  lines(
    "Type,Product,Started Date,Completed Date,Description,Amount,Fee,Currency,State,Balance",
    ...rows,
  );

const firefly = (...rows: string[]) =>
  lines(
    [
      "user_id,group_id,journal_id,created_at,updated_at,group_title,type,currency_code,amount",
      "foreign_currency_code,foreign_amount,description,date,source_name,source_type",
      "destination_name,destination_type,reconciled,category,budget,bill,tags,notes,external_id",
    ].join(","),
    ...rows,
  );

integration("files laid out by somebody else", () => {
  beforeAll(() => database.create(), 60_000);
  afterAll(() => database.drop());

  // It answered with zeros and left an empty import behind it in the queue.
  it("refuses a file with headings and no rows, and keeps no import of it", async () => {
    const actor = await person();
    const checking = await account(actor, "Checking");
    for (const dryRun of [true, false]) {
      await expect(
        stageCsv(actor, {
          csv: "Date,Payee,Amount\n",
          fileName: "empty.csv",
          idempotencyKey: randomUUID(),
          defaultAccountId: checking.id,
          mapping: { date: "Date", payee: "Payee", amount: "Amount" },
          dryRun,
        }),
      ).rejects.toMatchObject({
        code: "VALIDATION_ERROR",
        message: expect.stringContaining("nothing under them"),
      });
    }
    expect((await listActiveImportBatches(actor, {})).items).toEqual([]);
  });

  it("counts the rows whose money has not moved and brings in the rest", async () => {
    const actor = await person();
    const euros = await account(actor, "Euros", { currency: "EUR" });
    const csv = revolut(
      "CARD_PAYMENT,Current,2026-02-01 10:00:00,2026-02-02 09:00:00,Shop,-12.50,0.00,EUR,COMPLETED,87.50",
      "CARD_PAYMENT,Current,2026-02-03 10:00:00,,Hotel,-90.00,0.00,EUR,PENDING,",
      "TOPUP,Current,2026-02-01 08:00:00,2026-02-01 08:00:00,Top up,100.00,0.00,EUR,COMPLETED,100.00",
    );
    const { staged } = await stageAsSuggested(actor, csv, { defaultAccountId: euros.id });
    expect(staged).toMatchObject({
      rowCount: 2,
      validCount: 2,
      leftOut: { notMoved: 1, openingBalances: 0, notEntries: 0 },
    });
    await commitAll(actor, staged.stagedIds);
    expect(await balances(actor)).toEqual({ Euros: 87.5 });
  });

  it("makes a fee an entry of its own, under the category somebody named", async () => {
    const actor = await person();
    const euros = await account(actor, "Euros", { currency: "EUR" });
    const csv = revolut(
      "EXCHANGE,Current,2026-02-01 10:00:00,2026-02-02 09:00:00,Exchanged,-100.00,1.25,EUR,COMPLETED,",
    );
    const { preview, staged } = await stageAsSuggested(
      actor,
      csv,
      { defaultAccountId: euros.id },
      { fee: "Fee", feeCategory: "Bank fees" },
    );
    expect(preview).toMatchObject({ feeColumn: "Fee" });
    expect(preview.suggestedMapping).not.toHaveProperty("fee");
    expect(staged).toMatchObject({ rowCount: 2, validCount: 2 });
    await commitAll(actor, staged.stagedIds);
    expect(await balances(actor)).toEqual({ Euros: -101.25 });
    const { items } = await listTransactions(actor, { limit: 10 });
    expect(
      items.map(({ sourceAmount, payee, description, categoryId }) => [
        Number(sourceAmount),
        payee,
        description,
        categoryId === null,
      ]),
    ).toEqual(
      expect.arrayContaining([
        [1.25, "Exchanged", "Fee", false],
        [100, "Exchanged", null, true],
      ]),
    );
  });

  /**
   * An account gets one currency for good, so a row the file says is another
   * one is never renamed, and stays wrong until somebody answers.
   */
  it("puts a row in another currency in front of somebody, and keeps it there", async () => {
    const actor = await person();
    const dollars = await account(actor, "Dollars");
    const csv = lines(
      "Date,Payee,Amount",
      "2026-02-01,Cafe,-€4.50",
      "2026-02-02,Shop,-$5.00",
      "2026-02-03,Shop,-6.00 cad",
    );
    const { staged } = await stageAsSuggested(actor, csv, { defaultAccountId: dollars.id });
    expect(staged).toMatchObject({ rowCount: 3, validCount: 1, invalidCount: 2 });
    expect(staged.sample[0]).toMatchObject({
      issues: [{ field: "account", message: expect.stringContaining("€") }],
    });
    expect(staged.sample[0]!.partial).not.toHaveProperty("fromAccountId");
    expect(staged.sample[2]!.issues[0]!.message).toContain("CAD");
    await expect(commitAll(actor, staged.stagedIds)).rejects.toThrow();
    expect(await balances(actor)).toEqual({ Dollars: 0 });
  });

  it("brings in the first transaction of a file with no headings", async () => {
    const actor = await person();
    const { id } = await account(actor, "Checking");
    const csv = [
      '"01/15/2026","-5.75","*","","STORE"',
      '"01/14/2026","-120.00","*","","FUEL"',
      '"01/13/2026","1500.00","*","","PAYROLL"',
    ].join("\n");
    const { headers, rows } = await previewCsvAccounts(actor, { csv });
    expect([headers, rows[0]]).toEqual([
      ["Column 1", "Column 2", "Column 3", "Column 4", "Column 5"],
      expect.objectContaining({ "Column 1": "01/15/2026", "Column 5": "STORE" }),
    ]);
    const mapping = { date: "Column 1", amount: "Column 2", payee: "Column 5" };
    const { stagedIds } = await stage(actor, csv, { mapping, defaultAccountId: id });
    await commitAll(actor, stagedIds);
    expect((await listAccounts(actor))[0]!.balance).toBe("1374.25");
    // The next month's starts with another transaction and is known all the same.
    const next = await previewCsvAccounts(actor, {
      csv: '"02/15/2026","-6.00","*","","STORE"\n"02/16/2026","-7.00","*","","FUEL"',
    });
    expect(next.remembered).toEqual([expect.objectContaining({ accountId: id })]);
  });

  it("asks for the amount of that first transaction where a comma has cut it in two", async () => {
    const actor = await person();
    const { id } = await account(actor, "Checking");
    const csv = "2026-12-01,Rent,-1,200.00\n2026-12-02,Market,-31.40\n2026-12-03,Coffee,-4.50";
    const { headers } = await previewCsvAccounts(actor, { csv });
    expect(headers).toEqual(["Column 1", "Column 2", "Column 3"]);
    const { sample } = await stage(actor, csv, {
      mapping: { date: "Column 1", payee: "Column 2", amount: "Column 3" },
      defaultAccountId: id,
    });
    const ready = sample.map(({ draft }) => (draft ? draft.amount : "asks"));
    expect(ready).toEqual(["asks", "31.40", "4.50"]);
    expect(sample[0]!.partial).toMatchObject({ date: "2026-12-01", payee: "Rent" });
  });

  it("asks for the amount of a row a comma without quotes has cut in two", async () => {
    const actor = await person();
    const { id } = await account(actor, "Checking");
    const mapping = { date: "Date", payee: "Payee", amount: "Amount" };
    const staged = async (...lines: string[]) => {
      const { sample, stagedIds } = await stage(actor, lines.join("\n"), {
        mapping,
        defaultAccountId: id,
      });
      const ready = sample.map(({ draft }) => (draft ? draft.amount : "asks"));
      return { sample, stagedIds, ready };
    };
    const odd = await staged(
      "Date,Payee,Amount",
      "2026-03-01,Cafe,-4.50",
      "2026-03-02,Rent,-1,200.00",
    );
    expect(odd.ready).toEqual(["4.50", "asks"]);
    expect(odd.sample[1]!.partial).toMatchObject({ date: "2026-03-02", payee: "Rent" });
    expect(odd.sample[1]!.partial).not.toHaveProperty("amount");
    await expect(commitAll(actor, odd.stagedIds)).rejects.toThrow(/complete/);

    // The last column is blank, so nothing is left over at the end of the row.
    expect(
      (
        await staged(
          "Date,Payee,Amount,Check",
          "2026-03-03,Cafe,-4.50,",
          "2026-03-04,Rent,-1,200.00,",
        )
      ).ready,
    ).toEqual(["4.50", "asks"]);
    // Every row alike, and a decimal comma in each.
    expect(
      (await staged("Date,Payee,Amount", "2026-03-05,Cafe,-4,50", "2026-03-06,Shop,-12,75")).ready,
    ).toEqual(["asks", "asks"]);

    // A column the file has no heading for, or a comma at the end of each row.
    expect(
      (
        await staged(
          "Date,Payee,Amount",
          "2026-03-07,Cafe,-4.50,995.50",
          "2026-03-08,Shop,-12.75,982.75",
        )
      ).ready,
    ).toEqual(["4.50", "12.75"]);
    expect(
      (
        await staged(
          "Date,Payee,Amount,Balance",
          "2026-03-09,Cafe,-5,995,",
          "2026-03-10,Shop,-12,983,",
        )
      ).ready,
    ).toEqual(["5", "12"]);
  });

  it("refuses to guess the order of a date it was not told", async () => {
    const actor = await person();
    const dollars = await account(actor, "Dollars");
    const csv = lines("Date,Payee,Amount", "03/04/2026,Shop,-5.00");
    const input = {
      defaultAccountId: dollars.id,
      mapping: { date: "Date", payee: "Payee", amount: "Amount" },
    };
    await expect(stage(actor, csv, input)).rejects.toMatchObject({
      details: { field: "dateFormat" },
    });
    const staged = await stage(actor, csv, { ...input, dateFormat: "DMY" });
    expect(staged.sample[0]!.draft).toMatchObject({ date: "2026-04-03" });
    // Said once, it is not asked again: the 25th is a day in one order only.
    const settled = await stage(actor, `${csv}\n25/04/2026,Shop,-6.00`, input);
    expect(settled.sample[0]!.draft).toMatchObject({ date: "2026-04-03" });
  });

  describe("the layout of the last file", () => {
    const csv = (day: string) =>
      lines("When,Who,What,How much", `${day}/04/2026,Shop,Food,5.00`, `${day}/05/2026,Bar,,6.00`);
    const mapping = {
      date: "When",
      payee: "Who",
      description: "What",
      amount: "How much",
      positiveAmount: "out",
    } as const;

    it("is offered for the next with the same headings, the account's own first", async () => {
      const actor = await person();
      const card = await account(actor, "Card", { type: "credit_card" });
      const other = await account(actor, "Other");
      expect(await previewCsvAccounts(actor, { csv: csv("02") })).toMatchObject({
        remembered: [],
      });
      await stage(actor, csv("02"), {
        defaultAccountId: card.id,
        mapping,
        dateFormat: "DMY",
      });
      await stage(actor, csv("03"), {
        defaultAccountId: other.id,
        mapping: { ...mapping, positiveAmount: "in" },
        dateFormat: "MDY",
      });
      const { remembered } = await previewCsvAccounts(actor, { csv: csv("04") });
      expect(remembered).toMatchObject([
        { accountId: other.id, mapping: { positiveAmount: "in" }, dateFormat: "MDY" },
        { accountId: card.id, mapping: { positiveAmount: "out" }, dateFormat: "DMY" },
      ]);
      // The same columns in another file's order are another file.
      const reordered = lines("Who,When,What,How much", "Shop,02/04/2026,Food,5.00");
      expect(await previewCsvAccounts(actor, { csv: reordered })).toMatchObject({
        remembered: [],
      });
    });

    it("is never a dry run's or somebody else's, and outlives its account", async () => {
      const [actor, stranger] = [await person(), await person()];
      const card = await account(actor, "Card", { type: "credit_card" });
      const input = { defaultAccountId: card.id, mapping, dateFormat: "DMY" };
      await stage(actor, csv("02"), { ...input, dryRun: true });
      expect((await previewCsvAccounts(actor, { csv: csv("02") })).remembered).toEqual([]);
      const { stagedIds } = await stage(actor, csv("02"), input);
      expect((await previewCsvAccounts(actor, { csv: csv("02") })).remembered).toHaveLength(1);
      expect((await previewCsvAccounts(stranger, { csv: csv("02") })).remembered).toEqual([]);
      await commitAll(actor, stagedIds);
      await setAccountArchived(actor, card.id, 1, true);
      expect((await previewCsvAccounts(actor, { csv: csv("02") })).remembered).toHaveLength(1);
    });

    it("does not bring in what is pending because the last file had nothing pending", async () => {
      const actor = await person();
      const euros = await account(actor, "Euros", { currency: "EUR" });
      const done =
        "CARD_PAYMENT,Current,2026-02-01 10:00:00,2026-02-02 09:00:00,Shop,-12.50,0.00,EUR,COMPLETED,";
      const { preview } = await stageAsSuggested(actor, revolut(done), {
        defaultAccountId: euros.id,
      });
      expect(preview.suggestedMapping).not.toHaveProperty("status");
      const pending = "CARD_PAYMENT,Current,2026-03-03 10:00:00,,Hotel,-90.00,0.00,EUR,PENDING,";
      const next = await previewCsvAccounts(actor, { csv: revolut(done, pending) });
      expect(next.remembered).toMatchObject([
        { mapping: { status: "State", statusMoved: ["COMPLETED"] } },
      ]);
    });
  });

  it("reads Firefly III's entries by which side is the person's own", async () => {
    const actor = await person();
    const csv = firefly(
      "1,1,1,,,,Opening balance,EUR,250.00,,,Initial balance,2026-01-01T00:00:00+01:00,Initial balance account of Checking,Initial balance account,Checking,Asset account,,,,,,,",
      '1,2,2,,,,Withdrawal,EUR,\'-23.45,,,Weekly shop,2026-01-03T09:00:00+01:00,Checking,Asset account,Market,Expense account,,Food,,,"Home, For tax",,ref-2',
      "1,3,3,,,,Transfer,EUR,'-40.00,,,Card bill,2026-01-04T00:00:00+01:00,Checking,Asset account,My card,Asset account,,,,,,,",
      "1,4,4,,,,Deposit,EUR,'-900.00,,,Payday,2026-01-05T00:00:00+01:00,Employer,Revenue account,Checking,Asset account,,Salary,,,,,",
      "1,5,5,,,Big shop,Withdrawal,EUR,'-6.00,,,Soap,2026-01-06T00:00:00+01:00,My card,Asset account,Market,Expense account,,Home,,,,,",
    );
    const { preview, staged } = await stageAsSuggested(actor, csv);
    expect(preview).toMatchObject({
      readsItself: true,
      program: { id: "firefly" },
      accounts: [{ inputName: "Checking" }, { inputName: "My card" }],
    });
    expect(staged).toMatchObject({ rowCount: 4, validCount: 4 });
    await commitAll(actor, staged.stagedIds);
    expect(await balances(actor)).toEqual({ Checking: 1086.55, "My card": 34 });
    const { items } = await listTransactions(actor, { limit: 10 });
    expect(items.map(({ type, payee, date }) => [date, type, payee])).toEqual(
      expect.arrayContaining([
        ["2026-01-03", "withdrawal", "Market"],
        ["2026-01-04", "transfer", expect.any(String)],
        ["2026-01-05", "deposit", "Employer"],
      ]),
    );
    expect(items.find(({ date }) => date === "2026-01-06")?.notes).toContain("Big shop");
    expect(items.flatMap(({ date, tags }) => tags.map(({ name }) => [date, name]))).toEqual([
      ["2026-01-03", "Home"],
      ["2026-01-03", "For tax"],
    ]);
  });

  it("starts an account where a program says it did, once", async () => {
    const actor = await person();
    const actual = (...rows: string[]) =>
      lines(
        "Account,Date,Payee,Notes,Category_Group,Category,Amount,Split_Amount,Cleared",
        "Card,2026-01-01,Starting Balance,,,Starting Balances,-250,0,Reconciled",
        ...rows,
      );
    const first = await stageAsSuggested(
      actor,
      actual("Card,2026-01-12,Shop,,Usual,Groceries,-10,0,Cleared"),
    );
    expect(first.staged).toMatchObject({ rowCount: 1, leftOut: { openingBalances: 0 } });
    await commitAll(actor, first.staged.stagedIds);
    expect(await balances(actor)).toEqual({ Card: -260 });
    // The account is here now, with a balance of its own the file may not touch.
    const again = await stageAsSuggested(
      actor,
      actual("Card,2026-01-13,Shop,,Usual,Groceries,-5,0,Cleared"),
    );
    expect(again.staged).toMatchObject({ rowCount: 1, leftOut: { openingBalances: 1 } });
    await commitAll(actor, again.staged.stagedIds);
    expect(await balances(actor)).toEqual({ Card: -265 });
  });

  /**
   * What an account held at the start is money, and leaving it out of an
   * account that opens at another figure left the balance short by that much
   * with nothing in the queue to say so.
   */
  it("stages an opening balance the account here does not have", async () => {
    const actor = await person();
    const card = await account(actor, "Card", { type: "credit_card" });
    const csv = lines(
      "Account,Date,Payee,Notes,Category_Group,Category,Amount,Split_Amount,Cleared",
      "Card,2026-01-01,Starting Balance,,,Starting Balances,-250,0,Reconciled",
      "Card,2026-01-12,Shop,,Usual,Groceries,-10,0,Cleared",
    );
    const named = await stageAsSuggested(actor, csv);
    expect(named.staged).toMatchObject({ rowCount: 2, leftOut: { openingBalances: 0 } });
    expect(named.staged.sample[0]!.partial ?? named.staged.sample[0]!.draft).toMatchObject({
      payee: "Starting Balance",
      amount: "250",
      fromAccountId: card.id,
    });
    // And the same where one account takes the whole file.
    const whole = await stageAsSuggested(actor, csv, {
      accountColumn: undefined,
      defaultAccountId: card.id,
      accountDecisions: [],
      dryRun: true,
    });
    expect(whole.staged).toMatchObject({ rowCount: 2, leftOut: { openingBalances: 0 } });
    // An account opened for the whole file starts at it, with no row to commit.
    const opened = await stageAsSuggested(actor, csv, {
      accountColumn: undefined,
      accountDecisions: undefined,
      newAccount: { name: "New card", type: "credit_card", currency: "USD" },
    });
    expect(opened.staged).toMatchObject({ rowCount: 1, leftOut: { openingBalances: 0 } });
    await commitAll(actor, opened.staged.stagedIds);
    expect(await balances(actor)).toEqual({ Card: 0, "New card": -260 });
  });

  it("leaves a Firefly III transfer between two names of one account for somebody", async () => {
    const actor = await person();
    const checking = await account(actor, "Checking", { currency: "EUR" });
    const csv = firefly(
      "1,1,1,,,,Transfer,EUR,'-40.00,,,Card bill,2026-01-04T00:00:00+01:00,Everyday,Asset account,Joint,Asset account,,,,,,,",
    );
    const { staged } = await stageAsSuggested(actor, csv, {
      accountDecisions: ["Everyday", "Joint"].map((key) => ({
        key,
        action: "match",
        id: checking.id,
      })),
    });
    expect(staged).toMatchObject({ rowCount: 1, validCount: 0, invalidCount: 1 });
    expect(staged.sample[0]!.issues[0]!.message).toBe("Transfer accounts must be different");
  });

  it("finds the headings below what a payment app puts first", async () => {
    const actor = await person();
    const wallet = await account(actor, "Wallet");
    const csv = lines(
      "Account Statement - (@sam)",
      "Account Activity",
      ",ID,Datetime,Type,Status,Note,From,To,Amount (total),Amount (fee),Funding Source",
      ",,,,,,,,,,Bank",
      ",1001,2026-02-03T12:00:00,Payment,Complete,Rent,Sam,Oak Lettings,- $650.00,,Bank",
      ",1002,2026-02-04T12:00:00,Payment,Complete,Dinner,Alex,Sam,+ $24.00,,",
    );
    const preview = await previewCsvAccounts(actor, { csv });
    expect(preview.linesAbove).toEqual(["Account Statement - (@sam)", "Account Activity"]);
    // Which of the two names is the other person changes from row to row, so
    // nobody here picks one.
    expect(preview.suggestedMapping).not.toHaveProperty("payee");
    const staged = await stage(actor, csv, {
      defaultAccountId: wallet.id,
      mapping: { ...preview.suggestedMapping, payee: "Note" },
    });
    expect(staged).toMatchObject({ rowCount: 2, validCount: 2, leftOut: { notEntries: 1 } });
    await commitAll(actor, staged.stagedIds);
    expect(await balances(actor)).toEqual({ Wallet: -626 });
  });

  it("says the same to an agent as to the page", async () => {
    const actor = await person();
    const euros = await account(actor, "Euros", { currency: "EUR" });
    const csv = revolut(
      "CARD_PAYMENT,Current,2026-02-01 10:00:00,2026-02-02 09:00:00,Shop,-12.50,0.20,EUR,COMPLETED,",
      "CARD_PAYMENT,Current,2026-02-03 10:00:00,,Hotel,-90.00,0.00,EUR,PENDING,",
    );
    const [ours, theirs] = InMemoryTransport.createLinkedPair();
    await createMcpServer(
      { ...actor, source: "mcp" },
      new Set(["ledger:read", "ledger:stage"]),
    ).connect(ours);
    const client = new Client({ name: "test", version: "1.0.0" });
    await client.connect(theirs);
    await client.listTools();
    const call = async (name: string, args: Record<string, unknown>) => {
      const reply = await client.callTool({ name, arguments: args });
      expect(reply.isError, JSON.stringify(reply)).toBeFalsy();
      return (reply.structuredContent as { result: Record<string, unknown> }).result;
    };
    const preview = await call("preview_csv", { csv });
    expect(preview).toMatchObject({
      dateFormats: ["YMD"],
      feeColumn: "Fee",
      statusValues: [
        { value: "COMPLETED", rowCount: 1, moved: true },
        { value: "PENDING", rowCount: 1, moved: false },
      ],
    });
    expect(
      await call("stage_csv", {
        csv,
        fileName: "agent.csv",
        idempotencyKey: randomUUID(),
        defaultAccountId: euros.id,
        mapping: preview.suggestedMapping,
      }),
    ).toMatchObject({ rowCount: 1, leftOut: { notMoved: 1 } });
    const rows = await getDb()
      .select({ draft: stagedTransactions.draft })
      .from(stagedTransactions)
      .where(eq(stagedTransactions.userId, actor.userId));
    expect(rows).toHaveLength(1);
  });
});
