import { randomUUID } from "node:crypto";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { and, eq, inArray, isNull, sql } from "drizzle-orm";
import Papa from "papaparse";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { CsvFileAccount } from "../../src/shared/csv.js";
import type { Actor, UserAccountType } from "../../src/shared/domain.js";
import { getDb } from "../../src/server/db/client.js";
import {
  auditEvents,
  idempotencyRecords,
  importBatches,
  ledgerAccounts,
  stagedTransactions,
  user,
} from "../../src/server/db/schema.js";
import { createMcpServer } from "../../src/server/mcp.js";
import {
  createAccount,
  listAccounts,
  setAccountArchived,
} from "../../src/server/services/accounts.js";
import {
  exportTransactionsCsv,
  previewCsvAccounts,
  stageCsv,
} from "../../src/server/services/import-export.js";
import { commitStages, deleteStages } from "../../src/server/services/staging.js";
import {
  createTransaction,
  setTransactionDeleted,
} from "../../src/server/services/transactions.js";
import { scratchDatabase } from "./support/scratch-database.js";

const integration = describe.skipIf(!process.env.TEST_DATABASE_URL);
const database = scratchDatabase("csv_accounts");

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
  skippedCount: number;
  sample: {
    draft: Record<string, unknown> | null;
    partial?: Record<string, unknown>;
    issues: { field: string; message: string }[];
  }[];
  referenceResolution: { accounts: CsvFileAccount[] };
  importBatchId?: string;
  stagedIds: string[];
};

const stage = async (actor: Actor, csv: string, input: Record<string, unknown> = {}) =>
  (await stageCsv(actor, {
    csv,
    fileName: "file.csv",
    idempotencyKey: randomUUID(),
    accountColumn: "account_name",
    ...input,
  })) as unknown as Staged;

const bank = (...rows: string[]) => ["Date,Payee,Amount,Account", ...rows].join("\n");
const bankInput = {
  accountColumn: "Account",
  mapping: { date: "Date", payee: "Payee", amount: "Amount" },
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

/** Three accounts with a deposit, a withdrawal, a transfer and a conversion. */
const ledger = async () => {
  const actor = await person();
  const checking = await account(actor, "Checking");
  const savings = await account(actor, "-Savings", { type: "savings" });
  const euros = await account(actor, "Euros", { currency: "EUR" });
  const common = { description: null };
  await createTransaction(
    actor,
    {
      type: "deposit",
      date: "2026-02-01",
      payee: "Pay",
      toAccountId: checking.id,
      amount: "900",
      ...common,
    },
    randomUUID(),
  );
  await createTransaction(
    actor,
    {
      type: "withdrawal",
      date: "2026-02-02",
      payee: "Rent",
      fromAccountId: checking.id,
      amount: "300",
      ...common,
    },
    randomUUID(),
  );
  const transfer = await createTransaction(
    actor,
    {
      type: "transfer",
      date: "2026-02-03",
      payee: "Save",
      fromAccountId: checking.id,
      toAccountId: savings.id,
      sourceAmount: "100",
      destinationAmount: "100",
      ...common,
    },
    randomUUID(),
  );
  await createTransaction(
    actor,
    {
      type: "transfer",
      date: "2026-02-04",
      payee: "Trip",
      fromAccountId: checking.id,
      toAccountId: euros.id,
      sourceAmount: "110",
      destinationAmount: "100",
      ...common,
    },
    randomUUID(),
  );
  return { actor, checking, savings, euros, transfer };
};

const ownAccounts = (actor: Actor) =>
  getDb()
    .select()
    .from(ledgerAccounts)
    .where(and(eq(ledgerAccounts.userId, actor.userId), isNull(ledgerAccounts.systemKind)));

const waiting = async (actor: Actor) =>
  (
    await getDb()
      .select({ id: stagedTransactions.id })
      .from(stagedTransactions)
      .where(eq(stagedTransactions.userId, actor.userId))
  ).length;

integration("a CSV whose rows name their own accounts", () => {
  beforeAll(() => database.create(), 60_000);
  afterAll(() => database.drop());

  it("carries one export of every account into another ledger, transfers whole", async () => {
    const from = await ledger();
    const { csv } = await exportTransactionsCsv(from.actor, {});
    const to = await person();
    // Another spelling of the same name, and one that opens like a formula.
    await account(to, "CHECKING");
    await account(to, "-Savings", { type: "savings" });
    await account(to, "Euros", { currency: "EUR" });

    const preview = await previewCsvAccounts(to, { csv });
    expect(preview.accountColumn).toBe("account_name");
    expect(preview.rowsWithoutAccount).toBe(0);
    expect(
      preview.accounts.map((each) => [each.inputName, each.rowCount, each.resolution]),
    ).toEqual(
      expect.arrayContaining([
        ["Checking", 4, "existing"],
        ["-Savings", 1, "existing"],
        ["Euros", 1, "existing"],
      ]),
    );

    const staged = await stage(to, csv);
    expect(staged).toMatchObject({ rowCount: 4, validCount: 4, invalidCount: 0, skippedCount: 0 });
    await commitAll(to, staged.stagedIds);
    expect(await balances(to)).toEqual({ CHECKING: 390, "-Savings": 100, Euros: 100 });
    expect(await balances(from.actor)).toEqual({ Checking: 390, "-Savings": 100, Euros: 100 });
  });

  it("reads no account from the file unless it is asked to", async () => {
    const from = await ledger();
    const { csv } = await exportTransactionsCsv(from.actor, {});
    const to = await person();
    const only = await account(to, "Everything");
    const staged = await stage(to, csv, { accountColumn: undefined, defaultAccountId: only.id });
    expect(staged.referenceResolution.accounts).toEqual([]);
    expect(staged).toMatchObject({ rowCount: 4, validCount: 2, invalidCount: 2, skippedCount: 0 });
    expect(await ownAccounts(to)).toHaveLength(1);
  });

  it("still imports an export written before the column, into one account", async () => {
    const from = await ledger();
    const { csv } = await exportTransactionsCsv(from.actor, {});
    const { data, meta } = Papa.parse<Record<string, string>>(csv, { header: true });
    const old = Papa.unparse(data, {
      columns: meta.fields!.filter((heading) => heading !== "account_name"),
    });
    const to = await person();
    const only = await account(to, "Checking");
    const preview = await previewCsvAccounts(to, { csv: old });
    expect(preview).toMatchObject({ simpleBalanceExport: true, accountColumn: null, accounts: [] });
    await expect(stage(to, old)).rejects.toMatchObject({
      message: expect.stringContaining("written before exports named each row's account"),
    });
    const input = { accountColumn: undefined, defaultAccountId: only.id, dryRun: true };
    const { rowCount, validCount, sample } = await stage(to, old, input);
    expect({ rowCount, validCount }).toEqual({ rowCount: 4, validCount: 2 });
    // And the column, unread, changes nothing about a file that has it.
    expect((await stage(to, csv, input)).sample).toEqual(sample);
  });

  it("asks about a name nothing here answers to, and writes nothing until told", async () => {
    const actor = await person();
    await account(actor, "Checking");
    const csv = bank("2026-03-02,Shop,-5,Checking", "2026-03-01,Shop,-7,Brokerage");
    const dry = await stage(actor, csv, { ...bankInput, dryRun: true });
    expect(dry.referenceResolution.accounts).toEqual([
      expect.objectContaining({ inputName: "Checking", resolution: "existing", message: null }),
      expect.objectContaining({
        inputName: "Brokerage",
        resolution: "undecided",
        accountId: null,
        message: 'No account here is called "Brokerage".',
      }),
    ]);
    expect(dry).toMatchObject({ validCount: 1, invalidCount: 1 });
    await expect(stage(actor, csv, bankInput)).rejects.toMatchObject({
      code: "VALIDATION_ERROR",
      message: 'Decide what to do about "Brokerage" in the file before staging it.',
      details: { field: "accountDecisions", count: 1 },
    });
    expect(await waiting(actor)).toBe(0);
  });

  it("opens an account at zero on its first row, and a dry run opens none", async () => {
    const actor = await person();
    const csv = bank("2026-03-09,Shop,-5,Brokerage", "2026-03-01,Dividend,7,Brokerage");
    const input = {
      ...bankInput,
      accountDecisions: [
        { key: "brokerage", action: "create", type: "investment", currency: "USD" },
      ],
    };
    const dry = await stage(actor, csv, { ...input, dryRun: true });
    expect(dry).toMatchObject({ validCount: 2, invalidCount: 0 });
    expect(dry.referenceResolution.accounts).toEqual([
      expect.objectContaining({ resolution: "new", accountId: null, resolvedName: "Brokerage" }),
    ]);
    // The rehearsal's id is nobody's, so the row says the name instead.
    expect(dry.sample[0]!.draft).toMatchObject({ fromAccountName: "Brokerage" });
    expect(dry.sample[0]!.draft).not.toHaveProperty("fromAccountId");
    expect(await ownAccounts(actor)).toEqual([]);

    const staged = await stage(actor, csv, input);
    const [opened] = await ownAccounts(actor);
    expect(opened).toMatchObject({
      name: "Brokerage",
      type: "investment",
      currency: "USD",
      openingDate: "2026-03-01",
    });
    expect(Number(opened!.openingBalance)).toBe(0);
    expect(staged.referenceResolution.accounts[0]!.accountId).toBe(opened!.id);
    expect(staged.sample[0]!.draft).toMatchObject({ fromAccountId: opened!.id });
    const [audit] = await getDb()
      .select({ operation: auditEvents.operation })
      .from(auditEvents)
      .where(and(eq(auditEvents.userId, actor.userId), eq(auditEvents.entityId, opened!.id)));
    expect(audit).toEqual({ operation: "create_from_csv" });
    await commitAll(actor, staged.stagedIds);
    expect(await balances(actor)).toEqual({ Brokerage: 2 });
  });

  it("refuses a new account under a name taken here, on the dry run too", async () => {
    const actor = await person();
    await account(actor, "Taken");
    const input = {
      ...bankInput,
      accountDecisions: [
        { key: "Other", action: "create", name: "taken", type: "checking", currency: "USD" },
      ],
    };
    for (const dryRun of [true, false]) {
      await expect(
        stage(actor, bank("2026-03-01,Shop,-5,Other"), { ...input, dryRun }),
      ).rejects.toMatchObject({ code: "DUPLICATE" });
    }
    expect(await ownAccounts(actor)).toHaveLength(1);
    expect(await waiting(actor)).toBe(0);
  });

  it("stages a name left for review with everything but its account", async () => {
    const actor = await person();
    const staged = await stage(actor, bank("2026-03-01,Shop,-5,Later"), {
      ...bankInput,
      accountDecisions: [{ key: "Later", action: "leave_staged" }],
    });
    expect(staged).toMatchObject({ rowCount: 1, validCount: 0, invalidCount: 1 });
    const [row] = await getDb()
      .select({ draft: stagedTransactions.draft, issues: stagedTransactions.validationIssues })
      .from(stagedTransactions)
      .where(eq(stagedTransactions.userId, actor.userId));
    expect(row!.draft).toMatchObject({ type: "withdrawal", payee: "Shop", amount: "5" });
    expect(row!.draft).not.toHaveProperty("fromAccountId");
    expect(JSON.stringify(row!.issues)).toContain("Later");
  });

  it("sends rows naming no account to the one chosen, or stages them asking", async () => {
    const actor = await person();
    const checking = await account(actor, "Checking");
    const rest = await account(actor, "Rest");
    const csv = bank("2026-03-01,Shop,-5,Checking", "2026-03-02,Shop,-6,");
    const chosen = await stage(actor, csv, {
      ...bankInput,
      defaultAccountId: rest.id,
      dryRun: true,
    });
    expect(chosen.sample.map((row) => row.draft?.fromAccountId)).toEqual([checking.id, rest.id]);
    const asked = await stage(actor, csv, { ...bankInput, dryRun: true });
    expect(asked).toMatchObject({ validCount: 1, invalidCount: 1 });
    expect(asked.sample[1]!.issues).toEqual([
      { field: "account", message: "This row names no account. Choose one here." },
    ]);
  });

  it("matches nothing to an archived account or one in another currency", async () => {
    const from = await ledger();
    const { csv } = await exportTransactionsCsv(from.actor, {});
    const to = await person();
    const old = await account(to, "Checking");
    await setAccountArchived(to, old.id, old.version, true);
    await account(to, "-Savings", { type: "savings" });
    const dollars = await account(to, "Euros");
    const { accounts } = await previewCsvAccounts(to, { csv });
    const message = (name: string) => accounts.find((each) => each.inputName === name)!.message;
    expect(message("Checking")).toBe('"Checking" here is archived, so it takes no new rows.');
    expect(message("Euros")).toBe('"Euros" here is in USD, and the file has it in EUR.');
    const leave = { key: "Checking", action: "leave_staged" };
    await expect(
      stage(to, csv, {
        accountDecisions: [leave, { key: "Euros", action: "match", id: dollars.id }],
      }),
    ).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
    await expect(
      stage(to, csv, {
        accountDecisions: [{ key: "Checking", action: "match", id: old.id }, leave],
      }),
    ).rejects.toMatchObject({
      message: 'Decide once about each account: "Checking" is there twice.',
    });
  });

  it("answers for another person's account as if it did not exist", async () => {
    const theirs = await account(await person(), "Theirs");
    const actor = await person();
    await expect(
      stage(actor, bank("2026-03-01,Shop,-5,Mine"), {
        ...bankInput,
        accountDecisions: [{ key: "Mine", action: "match", id: theirs.id }],
      }),
    ).rejects.toMatchObject({ message: 'The account chosen for "Mine" was not found.' });
    expect(await waiting(actor)).toBe(0);
  });

  describe("the same transfer in the exports of both its accounts", () => {
    const both = async () => {
      const from = await ledger();
      const checking = await exportTransactionsCsv(from.actor, { accountId: from.checking.id });
      const savings = await exportTransactionsCsv(from.actor, { accountId: from.savings.id });
      const to = await person();
      await account(to, "Checking");
      await account(to, "-Savings", { type: "savings" });
      await account(to, "Euros", { currency: "EUR" });
      return { to, checking: checking.csv, savings: savings.csv };
    };

    it("arrives once, waiting or committed", async () => {
      const { to, checking, savings } = await both();
      const first = await stage(to, checking);
      expect(first).toMatchObject({ rowCount: 4, skippedCount: 0 });
      expect(await stage(to, savings)).toMatchObject({ rowCount: 0, skippedCount: 1 });
      await commitAll(to, first.stagedIds);
      expect(await stage(to, savings)).toMatchObject({ rowCount: 0, skippedCount: 1 });
      expect(await balances(to)).toEqual({ Checking: 390, "-Savings": 100, Euros: 100 });
    });

    it("comes in again once the first is discarded or deleted", async () => {
      const { to, checking, savings } = await both();
      const first = await stage(to, checking);
      const rows = await getDb()
        .select({ id: stagedTransactions.id, version: stagedTransactions.version })
        .from(stagedTransactions)
        .where(eq(stagedTransactions.userId, to.userId));
      await deleteStages(to, {
        stagedIds: first.stagedIds,
        expectedVersions: Object.fromEntries(rows.map((row) => [row.id, row.version])),
      });
      const second = await stage(to, savings);
      expect(second).toMatchObject({ rowCount: 1, skippedCount: 0 });
      await commitAll(to, second.stagedIds);
      const [row] = await getDb()
        .select({ id: stagedTransactions.committedTransactionId })
        .from(stagedTransactions)
        .where(eq(stagedTransactions.id, second.stagedIds[0]!));
      await setTransactionDeleted(to, row!.id!, 1, true);
      expect(await stage(to, savings)).toMatchObject({ rowCount: 1, skippedCount: 0 });
    });

    it("is not a copy somebody edited into another transfer", async () => {
      const { to, checking, savings } = await both();
      await stage(to, checking);
      expect(await stage(to, savings.replace("Save", "Saved more"))).toMatchObject({
        rowCount: 1,
        skippedCount: 0,
      });
    });

    it("is never one of another person's", async () => {
      const { to, checking, savings } = await both();
      await stage(to, checking);
      const other = await person();
      await account(other, "Checking");
      await account(other, "-Savings", { type: "savings" });
      expect(await stage(other, savings)).toMatchObject({ rowCount: 1, skippedCount: 0 });
    });
  });

  it("answers a retry of a stage recorded before accounts were read", async () => {
    const actor = await person();
    const checking = await account(actor, "Checking");
    const input = {
      ...bankInput,
      accountColumn: undefined,
      defaultAccountId: checking.id,
      idempotencyKey: "from-0-2-2",
    };
    const csv = bank("2026-03-01,Shop,-5,Checking");
    const first = await stage(actor, csv, input);
    await getDb()
      .update(idempotencyRecords)
      .set({
        response: sql`(${idempotencyRecords.response} - 'skippedCount') #- '{referenceResolution,accounts}'`,
      })
      .where(eq(idempotencyRecords.userId, actor.userId));
    const again = await stage(actor, csv, input);
    expect(again).toEqual(first);
    expect(await waiting(actor)).toBe(1);
  });

  it("names every account in the file, not only the previewed rows'", async () => {
    const actor = await person();
    const rows = Array.from({ length: 60 }, (_, index) => `2026-03-01,Shop,-${index + 1},First`);
    const preview = await previewCsvAccounts(actor, {
      csv: bank(...rows, "2026-03-01,Shop,-1,Last", "2026-03-01,Shop,-1,"),
    });
    expect(preview.rows).toHaveLength(25);
    expect(preview.accounts.map((each) => each.inputName)).toEqual(["First", "Last"]);
    expect(preview.rowsWithoutAccount).toBe(1);
    // Beside the mapping: a script that sends that back must change nothing.
    expect(preview.suggestedMapping).not.toHaveProperty("account");
  });

  it("drops a guess that is some other column, and refuses a chosen one", async () => {
    const actor = await person();
    const csv = bank(...Array.from({ length: 501 }, (_, n) => `2026-03-01,Shop,-1,Row ${n}`));
    expect(await previewCsvAccounts(actor, { csv })).toMatchObject({
      accountColumn: null,
      accounts: [],
    });
    await expect(
      previewCsvAccounts(actor, { csv, accountColumn: "Account" }),
    ).rejects.toMatchObject({ details: { limit: 500, count: 501 } });
    await expect(previewCsvAccounts(actor, { csv, accountColumn: "Konto" })).rejects.toMatchObject({
      message: 'This file has no column called "Konto". Choose one of its headings.',
    });
  });

  it("answers an agent over a connection, and opens nothing for one that only stages", async () => {
    const actor = await person();
    const csv = bank("2026-03-01,Shop,-5,Agent account");
    const connect = async (scopes: string[]) => {
      const server = createMcpServer({ ...actor, source: "mcp" }, new Set(scopes));
      const client = new Client({ name: "csv-accounts", version: "1.0.0" });
      const [c, s] = InMemoryTransport.createLinkedPair();
      await server.connect(s);
      await client.connect(c);
      await client.listTools();
      return async (name: string, args: Record<string, unknown>) => {
        const reply = await client.callTool({ name, arguments: args });
        expect(JSON.stringify(reply)).not.toContain("Output validation error");
        return reply;
      };
    };
    const input = {
      csv,
      fileName: "agent.csv",
      idempotencyKey: "agent-stage",
      ...bankInput,
      accountDecisions: [
        { key: "Agent account", action: "create", type: "checking", currency: "USD" },
      ],
    };
    const proposer = await connect(["ledger:read", "ledger:stage"]);
    const preview = await proposer("preview_csv", { csv });
    expect(preview.structuredContent).toMatchObject({
      result: { accountColumn: "Account", accounts: [{ resolution: "undecided" }] },
    });
    const refused = await proposer("stage_csv", input);
    expect(refused.isError).toBe(true);
    expect(JSON.stringify(refused)).toContain("ledger:write");
    expect(await ownAccounts(actor)).toEqual([]);

    const writer = await connect(["ledger:read", "ledger:stage", "ledger:write"]);
    expect((await writer("stage_csv", { ...input, dryRun: true })).isError).toBeFalsy();
    expect((await writer("stage_csv", input)).isError).toBeFalsy();
    expect(await ownAccounts(actor)).toHaveLength(1);
    const batches = await getDb()
      .select({ mapping: importBatches.mapping })
      .from(importBatches)
      .where(eq(importBatches.userId, actor.userId));
    expect(batches).toMatchObject([{ mapping: { ...bankInput.mapping, account: "Account" } }]);
  });

  describe("a file from one bank account that is not here", () => {
    const csv = [
      "Date,Payee,Amount",
      "2026-03-04,Shop,-5",
      "2026-02-27,Pay,900",
      "2026-03-09,Rent,-300",
    ].join("\n");
    const mapping = bankInput.mapping;
    const newAccount = { name: " First Bank ", type: "checking", currency: "USD" };
    const headless = { accountColumn: undefined, mapping };
    const stageNew = (actor: Actor, input: Record<string, unknown> = {}) =>
      stage(actor, csv, { ...headless, newAccount, ...input });

    it("opens it, on the day of its earliest row, and a dry run opens nothing", async () => {
      const actor = await person();
      const dry = await stageNew(actor, { dryRun: true });
      expect(dry).toMatchObject({
        validCount: 3,
        invalidCount: 0,
        referenceResolution: {
          accounts: [{ inputName: "", rowCount: 3, resolution: "new", accountId: null }],
        },
      });
      // Named, because the id belonged to an account that was never opened.
      expect(dry.sample[0]!.draft).toMatchObject({ fromAccountName: "First Bank" });
      expect(dry.sample[0]!.draft).not.toHaveProperty("fromAccountId");
      expect(await ownAccounts(actor)).toEqual([]);

      const staged = await stageNew(actor);
      const [opened] = await listAccounts(actor);
      expect(opened).toMatchObject({
        name: "First Bank",
        type: "checking",
        openingDate: "2026-02-27",
        balance: "0",
      });
      expect(staged.referenceResolution.accounts).toMatchObject([
        { inputName: "", resolution: "new", accountId: opened!.id },
      ]);
      await commitAll(actor, staged.stagedIds);
      expect(await balances(actor)).toEqual({ "First Bank": 595 });
    });

    it("answers a retry with the account it opened, and opens one", async () => {
      const actor = await person();
      const input = { idempotencyKey: "the-same-stage" };
      const first = await stageNew(actor, input);
      expect(await stageNew(actor, input)).toEqual(first);
      expect(await ownAccounts(actor)).toHaveLength(1);
      await expect(
        stageNew(actor, { ...input, newAccount: { ...newAccount, name: "Another" } }),
      ).rejects.toMatchObject({ code: "CONFLICT" });
    });

    it("is read the same way the next time, for the account it opened", async () => {
      const actor = await person();
      await stageNew(actor);
      const [opened] = await listAccounts(actor);
      const preview = await previewCsvAccounts(actor, { csv });
      expect(preview.remembered).toMatchObject([{ accountId: opened!.id, mapping }]);
    });

    it("takes the rows that name none, beside accounts the file does name", async () => {
      const actor = await person();
      const staged = await stage(
        actor,
        bank("2026-03-01,Shop,-5,Named", "2026-03-02,Pay,20,", "2026-03-03,Cafe,-4,"),
        {
          ...bankInput,
          accountDecisions: [{ key: "Named", action: "create", type: "savings", currency: "USD" }],
          newAccount,
        },
      );
      expect(staged.validCount).toBe(3);
      await commitAll(actor, staged.stagedIds);
      expect(await balances(actor)).toEqual({ Named: -5, "First Bank": 16 });
    });

    it("opens nothing for a file with no row to put in it", async () => {
      const actor = await person();
      expect(await stage(actor, "Date,Payee,Amount", { ...headless, newAccount })).toMatchObject({
        rowCount: 0,
        referenceResolution: { accounts: [] },
      });
      expect(await ownAccounts(actor)).toEqual([]);
    });

    it("is refused in another currency than the file states", async () => {
      const actor = await person();
      const euros = "Date,Payee,Amount,Cur\n2026-03-04,Shop,-5,EUR\n2026-03-05,Cafe,-3,EUR";
      const input = { ...headless, mapping: { ...mapping, currency: "Cur" } };
      await expect(stage(actor, euros, { ...input, newAccount })).rejects.toThrow(
        'The file has these rows in EUR, so "First Bank" cannot be opened in USD.',
      );
      expect(await ownAccounts(actor)).toEqual([]);
      const staged = await stage(actor, euros, {
        ...input,
        newAccount: { ...newAccount, currency: "EUR" },
      });
      expect(staged).toMatchObject({
        validCount: 2,
        referenceResolution: { accounts: [{ currencies: ["EUR"] }] },
      });
    });

    it("says a day is missing in words a person and a program can each act on", async () => {
      const actor = await person();
      const undated = "Date,Payee,Amount\nsoon,Shop,-5";
      await expect(stage(actor, undated, { ...headless, newAccount })).rejects.toMatchObject({
        message: expect.stringMatching(/Check which column the dates are in/),
        agentMessage: expect.stringMatching(/openingDate/),
      });
    });

    it("is refused, with nothing written, where it has nothing to hold or no right to open", async () => {
      const actor = await person();
      const taken = await account(actor, "first bank");
      await expect(stageNew(actor)).rejects.toMatchObject({ code: "DUPLICATE" });
      await expect(stageNew(actor, { defaultAccountId: taken.id })).rejects.toThrow(/not both/);
      await expect(
        stage(actor, bank("2026-03-01,Shop,-5,first bank"), {
          ...bankInput,
          newAccount: { ...newAccount, name: "Spare" },
        }),
      ).rejects.toMatchObject({ details: { field: "newAccount" } });
      await expect(
        stageCsv(
          actor,
          {
            csv,
            fileName: "file.csv",
            idempotencyKey: randomUUID(),
            mapping,
            newAccount: { ...newAccount, name: "Spare" },
          },
          { mayCreateAccounts: false },
        ),
      ).rejects.toMatchObject({ details: { field: "newAccount" } });
      expect(await ownAccounts(actor)).toHaveLength(1);
      const waiting = await getDb()
        .select({ id: stagedTransactions.id })
        .from(stagedTransactions)
        .where(eq(stagedTransactions.userId, actor.userId));
      expect(waiting).toEqual([]);
    });
  });
});
