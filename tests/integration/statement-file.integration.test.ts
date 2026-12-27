import { randomUUID } from "node:crypto";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { and, eq, inArray, isNull } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { CsvFileAccount } from "../../src/shared/csv.js";
import {
  transactionDraftSchema,
  type Actor,
  type UserAccountType,
} from "../../src/shared/domain.js";
import { getDb } from "../../src/server/db/client.js";
import {
  auditEvents,
  importBatches,
  ledgerAccounts,
  stagedTransactions,
  transactions,
  user,
} from "../../src/server/db/schema.js";
import { createMcpServer } from "../../src/server/mcp.js";
import { createAccount, listAccounts } from "../../src/server/services/accounts.js";
import { createCategory } from "../../src/server/services/categories.js";
import {
  commitStages,
  deleteStages,
  getStage,
  updateStage,
} from "../../src/server/services/staging.js";
import {
  exportStatementFile,
  previewStatementFile,
  stageStatementFile,
} from "../../src/server/services/statement-file.js";
import {
  createTransaction,
  setTransactionDeleted,
  updateTransaction,
} from "../../src/server/services/transactions.js";
import { joinTransfer } from "../../src/server/services/transfer-matches.js";
import { decodeStatementBytes, statementFormats } from "../../src/shared/statement-file.js";
import { camtFile, ofxFile, qifFile } from "../support/statement-files.js";
import { scratchDatabase } from "./support/scratch-database.js";

const integration = describe.skipIf(!process.env.TEST_DATABASE_URL);
const database = scratchDatabase("statement_file");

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
) => createAccount(actor, { name, type, currency, openingDate: "2026-01-01", openingBalance: "0" });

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
  referenceResolution: {
    accounts: CsvFileAccount[];
    categories: { inputName: string; kind: string }[];
  };
  importBatchId?: string;
  stagedIds: string[];
};

const stage = async (actor: Actor, file: string, input: Record<string, unknown> = {}) =>
  (await stageStatementFile(actor, {
    file,
    fileName: "statement",
    idempotencyKey: randomUUID(),
    ...input,
  })) as unknown as Staged;

const exported = (actor: Actor, input: object) =>
  exportStatementFile(actor, input, { maxRows: 1000, maxContentBytes: 1_000_000 });

const versions = async (stagedIds: string[]) => {
  const rows = await getDb()
    .select({ id: stagedTransactions.id, version: stagedTransactions.version })
    .from(stagedTransactions)
    .where(inArray(stagedTransactions.id, stagedIds));
  return Object.fromEntries(rows.map((row) => [row.id, row.version]));
};

const commitAll = async (actor: Actor, stagedIds: string[]) =>
  commitStages(actor, {
    stagedIds,
    expectedVersions: await versions(stagedIds),
    idempotencyKey: randomUUID(),
  });

const balances = async (actor: Actor) =>
  Object.fromEntries((await listAccounts(actor)).map((each) => [each.name, Number(each.balance)]));

const entries = (actor: Actor) =>
  getDb()
    .select()
    .from(transactions)
    .where(and(eq(transactions.userId, actor.userId), isNull(transactions.deletedAt)))
    .orderBy(transactions.date);

const march = [
  { date: "2026-03-02", amount: "-12.50", id: "20260302-1", name: "Corner Shop", memo: "Milk" },
  { date: "2026-03-05", amount: "1800.00", id: "20260305-1", name: "Payroll" },
  { date: "2026-03-09", amount: "-40.00", id: "20260309-1", check: "1012" },
];

integration("a bank's own statement file", () => {
  beforeAll(() => database.create(), 60_000);
  afterAll(() => database.drop());

  it("stages an OFX with nothing mapped, and the bank's id is the reference", async () => {
    const actor = await person();
    const checking = await account(actor, "0012345");
    const file = ofxFile([{ account: "0012345", lines: march }]);
    const preview = await previewStatementFile(actor, { file });
    expect(preview).toMatchObject({ format: "ofx", rowCount: 3, rowsWithoutAccount: 0 });
    expect(preview.accounts).toEqual([
      expect.objectContaining({ inputName: "0012345", resolution: "existing", rowCount: 3 }),
    ]);
    const staged = await stage(actor, file);
    expect(staged).toMatchObject({ rowCount: 3, validCount: 3, skippedCount: 0 });
    expect(staged.sample[0]!.draft).toMatchObject({
      type: "withdrawal",
      fromAccountId: checking.id,
      date: "2026-03-02",
      amount: "12.50",
      payee: "Corner Shop",
      description: "Milk",
      externalId: "20260302-1",
    });
    expect(staged.sample[2]!.draft).toMatchObject({ payee: "Check 1012" });
    const [batch] = await getDb()
      .select()
      .from(importBatches)
      .where(eq(importBatches.id, staged.importBatchId!));
    expect(batch).toMatchObject({ kind: "statement", rowCount: 3 });
    await commitAll(actor, staged.stagedIds);
    expect(await balances(actor)).toEqual({ "0012345": 1747.5 });
  });

  it("stages nothing twice from two statements that share days", async () => {
    const actor = await person();
    await account(actor, "0012345");
    const first = await stage(actor, ofxFile([{ account: "0012345", lines: march }]));
    await commitAll(actor, first.stagedIds.slice(0, 2));
    const april = { date: "2026-04-01", amount: "-9.00", id: "20260401-1", name: "Cafe" };
    const file = ofxFile([{ account: "0012345", lines: [...march, april] }]);
    const second = await stage(actor, file);
    expect(second).toMatchObject({ rowCount: 1, validCount: 1, skippedCount: 3 });
    expect(second.sample[0]!.draft).toMatchObject({ payee: "Cafe" });
    expect(await stage(actor, file)).toMatchObject({ rowCount: 0, skippedCount: 4 });
  });

  it("brings back a line somebody discarded, or whose entry they deleted", async () => {
    const actor = await person();
    await account(actor, "0012345");
    const file = ofxFile([{ account: "0012345", lines: march }]);
    const first = await stage(actor, file);
    const [discarded, committed] = first.stagedIds as [string, string, string];
    await deleteStages(actor, {
      stagedIds: [discarded],
      expectedVersions: await versions([discarded]),
    });
    await commitAll(actor, [committed]);
    const [entry] = await entries(actor);
    await setTransactionDeleted(actor, entry!.id, entry!.version, true);
    expect(await stage(actor, file)).toMatchObject({ rowCount: 2, skippedCount: 1 });
  });

  it("counts two lines a bank gave one reference as two", async () => {
    const actor = await person();
    await account(actor, "0012345");
    const twice = { date: "2026-03-02", amount: "-3.00", id: "SAMESAME", name: "Bus" };
    const one = ofxFile([{ account: "0012345", lines: [twice] }]);
    const both = ofxFile([{ account: "0012345", lines: [twice, twice] }]);
    expect(await stage(actor, one)).toMatchObject({ rowCount: 1 });
    const next = await stage(actor, both);
    expect(next).toMatchObject({ rowCount: 1, skippedCount: 1 });
    // And a reference that names two lines identifies neither.
    expect((next.sample[0]!.draft ?? next.sample[0]!.partial)!.externalId).toBeNull();
  });

  it("asks once about an account number, and remembers where its rows went", async () => {
    const actor = await person();
    const mine = await account(actor, "Everyday");
    const file = ofxFile([{ account: "998877", lines: march }]);
    await expect(stage(actor, file)).rejects.toMatchObject({
      details: { field: "accountDecisions", count: 1 },
    });
    await stage(actor, file, {
      accountDecisions: [{ key: "998877", action: "match", id: mine.id }],
    });
    const next = await previewStatementFile(actor, { file });
    expect(next.accounts[0]).toMatchObject({
      resolution: "existing",
      accountId: mine.id,
      message: "Its rows went here last time.",
    });
  });

  it("opens an account with what the file says it held", async () => {
    const actor = await person();
    const file = camtFile(
      "DE89370400440532013000",
      [
        { date: "2026-03-02", amount: "-20.00", id: "REF-000001", name: "Bäckerei", text: "Brot" },
        { date: "2026-03-03", amount: "5.00", id: "REF-000002", name: "Anna", status: "PDNG" },
      ],
      { opening: "100.00" },
    );
    const preview = await previewStatementFile(actor, { file });
    expect(preview.leftOut).toEqual([
      { kind: "pending", account: "DE89370400440532013000", count: 1 },
    ]);
    expect(preview.accounts[0]!.openingBalance).toEqual({ date: "2026-02-28", amount: "100.00" });
    const staged = await stage(actor, file, {
      accountDecisions: [
        {
          key: "DE89370400440532013000",
          action: "create",
          name: "Girokonto",
          type: "checking",
          currency: "EUR",
        },
      ],
    });
    await commitAll(actor, staged.stagedIds);
    expect(await balances(actor)).toEqual({ Girokonto: 80 });
    const [opened] = await getDb()
      .select()
      .from(ledgerAccounts)
      .where(and(eq(ledgerAccounts.userId, actor.userId), isNull(ledgerAccounts.systemKind)));
    expect(opened).toMatchObject({ openingDate: "2026-02-28" });
    const [audit] = await getDb()
      .select({ operation: auditEvents.operation })
      .from(auditEvents)
      .where(and(eq(auditEvents.userId, actor.userId), eq(auditEvents.entityId, opened!.id)));
    expect(audit).toEqual({ operation: "create_from_statement" });
  });

  it("opens an account for a file whose lines name none", async () => {
    const actor = await person();
    const file = qifFile(
      "!Type:Bank",
      "D03/14/2026 | T-30.00 | PMarket | ^",
      "D03/13/2026 | T900.00 | PEmployer | ^",
    );
    const newAccount = { name: "Everyday", type: "checking", currency: "USD" };
    const staged = await stage(actor, file, { newAccount });
    expect(staged).toMatchObject({ rowCount: 2, validCount: 2 });
    await commitAll(actor, staged.stagedIds);
    expect(await balances(actor)).toEqual({ Everyday: 870 });
    const [opened] = await listAccounts(actor);
    expect(opened).toMatchObject({ openingDate: "2026-03-13" });
    // Its lines are found again whatever they were filed under, and no name was
    // remembered for it, since the file gave none.
    const again = await stage(actor, file, { defaultAccountId: opened!.id });
    expect(again.referenceResolution.accounts).toEqual([]);
    // Every line is here, so a second account would be left with nothing in it.
    const second = await stage(actor, file, { newAccount: { ...newAccount, name: "Second" } });
    expect(second).toMatchObject({ rowCount: 0, skippedCount: 2 });
    expect(await listAccounts(actor)).toHaveLength(1);
    await expect(stage(actor, file, { newAccount, defaultAccountId: opened!.id })).rejects.toThrow(
      /not both/,
    );
  });

  it("does not take one account's line for another's where the files name neither", async () => {
    const actor = await person();
    const [checking, savings, cash] = await Promise.all(
      ["Checking", "Savings", "Cash"].map((name) => account(actor, name)),
    );
    const fee = "D03/31/2026 | T-5.00 | PMonthly fee | ^";
    const file = (...records: string[]) => qifFile("!Type:Bank", fee, ...records);
    const into = (id: string, ...records: string[]) =>
      stage(actor, file(...records), { defaultAccountId: id });
    await commitAll(
      actor,
      (await into(checking!.id, "D03/15/2026 | T-20.00 | PShop | ^")).stagedIds,
    );
    const second = await into(savings!.id, "D03/16/2026 | T100.00 | PInterest | ^");
    expect(second).toMatchObject({ rowCount: 2, skippedCount: 0 });
    await commitAll(actor, second.stagedIds);
    expect(await balances(actor)).toEqual({ Checking: -25, Savings: 95, Cash: 0 });
    // Each is still found where it was put, and where somebody moves it.
    const more = "D04/01/2026 | T-1.00 | PBus | ^";
    expect(await into(checking!.id, more)).toMatchObject({ rowCount: 1, skippedCount: 1 });
    const [moved] = (await entries(actor)).filter(
      (entry) => entry.payee === "Monthly fee" && entry.sourceAccountId === savings!.id,
    );
    await updateTransaction(actor, moved!.id, {
      expectedVersion: moved!.version,
      draft: transactionDraftSchema.parse({
        type: "withdrawal",
        date: moved!.date,
        fromAccountId: cash!.id,
        amount: "5",
        payee: "Monthly fee",
      }),
    });
    expect(await into(cash!.id, "D04/03/2026 | T-1.50 | PBus | ^")).toMatchObject({
      rowCount: 1,
      skippedCount: 1,
    });
    expect(
      await stage(actor, file("D04/02/2026 | T-2.00 | PTram | ^"), {
        newAccount: { name: "Joint", type: "checking", currency: "USD" },
      }),
    ).toMatchObject({ rowCount: 2, skippedCount: 0 });
  });

  it("keeps a member's checking and savings apart under the one number they share", async () => {
    const actor = await person();
    const lines = [{ date: "2026-03-02", amount: "-10.00", id: "20260302-9", name: "Shop" }];
    const checking = ofxFile([{ account: "123456", lines }]);
    const savings = checking
      .replace("<ACCTTYPE>CHECKING", "<ACCTTYPE>SAVINGS")
      .replace("20260302-9", "20260302-8");
    await stage(actor, checking, {
      accountDecisions: [
        { key: "123456", action: "match", id: (await account(actor, "Everyday")).id },
      ],
    });
    const resolution = async (file: string) =>
      (await previewStatementFile(actor, { file })).accounts.map((each) => each.resolution);
    expect(await resolution(checking)).toEqual(["existing"]);
    expect(await resolution(savings)).toEqual(["undecided"]);
  });

  it("cuts a long name before an emoji and never through one", async () => {
    const actor = await person();
    const { id } = await account(actor, "Everyday");
    const name = `${"x".repeat(159)}\u{1f600} and more`;
    const line = { date: "2026-03-02", amount: "-10.00", id: "20260302-7" };
    const cut = await stage(actor, ofxFile([{ account: "Everyday", lines: [{ ...line, name }] }]));
    expect(cut.sample[0]!.draft).toMatchObject({ payee: "x".repeat(159) });
    const note = `${"y".repeat(239)}\u{1f600}`;
    const split = `D03/31/2026|T-5.00|PShop|SFood|E${note}|$-2.00|SFun|Eb|$-3.00|^`;
    expect(
      await stage(actor, qifFile("!Type:Bank", split), { defaultAccountId: id }),
    ).toMatchObject({ validCount: 1 });
    // And one a file asks for outright by its number, which is no character.
    const half = await stage(
      actor,
      ofxFile([
        { account: "Everyday", lines: [{ ...line, id: "20260302-6", name: "a&#55357;b" }] },
      ]),
    );
    expect(half.sample[0]!.draft).toMatchObject({ payee: "a&#55357;b" });
  });

  it("reads a file saved as UTF-16 with nothing at its start to say so", async () => {
    const actor = await person();
    const { id } = await account(actor, "Everyday");
    const file = Buffer.from(
      "!Type:Bank\r\nD2026-03-02\r\nT-4.50\r\nPCafé Zoë\r\n^\r\n",
      "utf16le",
    );
    const text = decodeStatementBytes(file);
    expect(await previewStatementFile(actor, { file: text })).toMatchObject({
      rows: [{ date: "2026-03-02", amount: "-4.50", payee: "Café Zoë" }],
    });
    expect(await stage(actor, text, { defaultAccountId: id })).toMatchObject({
      validCount: 1,
      sample: [{ draft: { payee: "Café Zoë" } }],
    });
  });

  it("makes one transfer of the two lines two accounts have of it", async () => {
    const actor = await person();
    const checking = await account(actor, "111");
    const savings = await account(actor, "222", { type: "savings" });
    const out = {
      date: "2026-03-10",
      amount: "-300.00",
      id: "OUT-000001",
      name: "To savings",
      to: "222",
    };
    const into = {
      date: "2026-03-10",
      amount: "300.00",
      id: "IN-000001",
      name: "From checking",
      to: "111",
    };
    const file = ofxFile([
      { account: "111", lines: [...march, out] },
      { account: "222", lines: [into] },
    ]);
    const staged = await stage(actor, file);
    expect(staged).toMatchObject({ rowCount: 4, validCount: 4 });
    expect(staged.sample[3]!.draft).toMatchObject({
      type: "transfer",
      fromAccountId: checking.id,
      toAccountId: savings.id,
      sourceAmount: "300.00",
    });
    await commitAll(actor, staged.stagedIds);
    expect(await balances(actor)).toEqual({ "111": 1447.5, "222": 300 });
    // The far account's own statement brings nothing new.
    const again = await stage(actor, ofxFile([{ account: "222", lines: [into] }]));
    expect(again).toMatchObject({ rowCount: 0, skippedCount: 1 });
  });

  it("stages only the missing half of a transfer whose other half is here", async () => {
    const actor = await person();
    await account(actor, "111");
    const savings = await account(actor, "222", { type: "savings" });
    const out = {
      date: "2026-03-10",
      amount: "-300.00",
      id: "OUT-000001",
      name: "To savings",
      to: "222",
    };
    const into = {
      date: "2026-03-10",
      amount: "300.00",
      id: "IN-000001",
      name: "From checking",
      to: "111",
    };
    await stage(actor, ofxFile([{ account: "111", lines: [out] }]));
    const staged = await stage(
      actor,
      ofxFile([
        { account: "111", lines: [out] },
        { account: "222", lines: [into] },
      ]),
    );
    expect(staged).toMatchObject({ rowCount: 1, skippedCount: 1 });
    expect(staged.sample[0]!.draft).toMatchObject({ type: "deposit", toAccountId: savings.id });
  });

  it("reads a QIF's splits, transfers and refunds, and asks which way its dates run", async () => {
    const actor = await person();
    const checking = await account(actor, "Checking");
    const savings = await account(actor, "Savings", { type: "savings" });
    const file = qifFile(
      "!Type:Cat | NGroceries | E | ^ | NSalary | I | ^",
      "!Account | NChecking | TBank | ^ | !Type:Bank",
      "D03/04/2026 | T1,000.00 | PEmployer | LSalary | SSalary | $1,200.00 | STax | $-150.00 | S[Savings] | $-50.00 | ^",
      "D05/04/2026 | T-30.00 | PMarket | LGroceries | SGroceries | $-20.00 | SHome | EBroom | $-10.00 | ^",
      "D06/04/2026 | T4.00 | PMarket | LGroceries | ^",
    );
    await expect(stage(actor, file)).rejects.toMatchObject({
      message: expect.stringContaining('such as "03/04/2026"'),
      details: { field: "dateFormat", dateFormats: ["MDY", "DMY"] },
    });
    const staged = await stage(actor, file, { dateFormat: "DMY" });
    expect(staged).toMatchObject({ rowCount: 5, validCount: 5 });
    expect(staged.sample.map((row) => row.draft!.type)).toEqual([
      "deposit",
      "withdrawal",
      "transfer",
      "withdrawal",
      "deposit",
    ]);
    expect(staged.sample[2]!.draft).toMatchObject({
      date: "2026-04-03",
      fromAccountId: checking.id,
      toAccountId: savings.id,
      sourceAmount: "50.00",
    });
    expect(staged.sample[3]!.draft!.legs).toHaveLength(2);
    // Its own list says Groceries is spending, so the refund is one.
    expect(
      staged.referenceResolution.categories.find((each) => each.inputName === "Groceries"),
    ).toMatchObject({ kind: "expense" });
    await commitAll(actor, staged.stagedIds);
    expect(await balances(actor)).toEqual({ Checking: 974, Savings: 50 });
  });

  it("says on a dry run what staging says of a split a new category makes two things", async () => {
    const actor = await person();
    const { id } = await account(actor, "Mine");
    await createCategory(actor, { name: "Pay", kind: "income" });
    const file = qifFile(
      "!Type:Bank",
      "D2026-03-02 | T-30.00 | PShed shop | SPay | $-10.00 | SGarden | $-20.00 | ^",
    );
    const input = { defaultAccountId: id };
    const { sample, ...counts } = await stage(actor, file, { ...input, dryRun: true });
    const staged = await stage(actor, file, input);
    expect(staged).toMatchObject({ validCount: 0, invalidCount: 1 });
    expect(counts).toMatchObject({ validCount: 0, invalidCount: 1 });
    expect(sample[0]!.issues).toEqual(staged.sample[0]!.issues);
  });

  it("leaves that question to the commit where only ledger:stage asks", async () => {
    const actor = await person();
    const { id } = await account(actor, "Mine");
    await createCategory(actor, { name: "Pay", kind: "income" });
    const input = {
      file: qifFile(
        "!Type:Bank",
        "D2026-03-02 | T-30.00 | PShed shop | SPay | $-10.00 | SGarden | $-20.00 | ^",
      ),
      fileName: "split.qif",
      idempotencyKey: randomUUID(),
      defaultAccountId: id,
    };
    const proposing = { mayMutateCategories: false, mayCreateAccounts: false };
    const waits = { validCount: 1, invalidCount: 0 };
    expect(await stageStatementFile(actor, { ...input, dryRun: true }, proposing)).toMatchObject(
      waits,
    );
    const staged = (await stageStatementFile(actor, input, proposing)) as unknown as Staged;
    expect(staged).toMatchObject(waits);
    await expect(commitAll(actor, staged.stagedIds)).rejects.toThrow(/not both/);
  });

  it("never commits a line that contradicts its account until somebody answers it", async () => {
    // OFX says so where a line's amount is not in the account's own currency.
    const abroad = ofxFile([
      {
        account: "AAA",
        lines: [{ date: "2026-03-01", amount: "-50.00", id: "X1", name: "Hotel" }],
      },
    ]).replace("<NAME>Hotel", "<CURRENCY><CURRATE>1.1<CURSYM>EUR</CURRENCY><NAME>Hotel");
    const oneWay = camtFile("DE1", [
      { date: "2026-03-01", amount: "-50.00", id: "C1", name: "Hotel" },
    ]).replace("<CdtDbtInd>DBIT</CdtDbtInd>", "");
    const amount = "Enter an amount";
    const type = "Choose deposit, withdrawal or transfer";
    for (const [file, asks, blank, message, answer, came] of [
      [abroad, /50\.00 EUR.*its account is in USD/, "amount", amount, { amount: "54.31" }, -54.31],
      [oneWay, /came in or went out/, "type", type, { type: "deposit" }, 50],
    ] as const) {
      const actor = await person();
      const name = blank === "amount" ? "AAA" : "DE1";
      await account(actor, name, { currency: blank === "amount" ? "USD" : "EUR" });
      const { sample, stagedIds } = await stage(actor, file);
      expect(sample[0]!.issues.map(({ message }) => message)).toEqual([
        expect.stringMatching(asks),
      ]);
      expect(sample[0]!.partial).toMatchObject({ payee: "Hotel", date: "2026-03-01" });
      await expect(commitAll(actor, stagedIds)).rejects.toMatchObject({
        details: { id: stagedIds[0], issues: [expect.objectContaining({ field: blank })] },
      });
      const row = await getStage(actor, stagedIds[0]!);
      const edited = await updateStage(actor, row.id, {
        expectedVersion: row.version,
        draft: { ...row.draft, notes: "Trip" },
      });
      expect(edited.validationIssues).toEqual([{ field: blank, message }]);
      await expect(commitAll(actor, stagedIds)).rejects.toThrow(/complete/);
      expect(await balances(actor)).toEqual({ [name]: 0 });
      await updateStage(actor, row.id, {
        expectedVersion: edited.version,
        draft: { ...edited.draft, ...answer },
      });
      await commitAll(actor, stagedIds);
      expect(await balances(actor)).toEqual({ [name]: came });
    }
  });

  it("refuses an investment statement in words, and a file of another kind", async () => {
    const actor = await person();
    const investments =
      "<OFX><INVSTMTMSGSRSV1><INVSTMTTRNRS><INVSTMTRS><CURDEF>USD<INVACCTFROM><ACCTID>77</INVACCTFROM><INVTRANLIST><BUYSTOCK><INVBUY><INVTRAN><FITID>1</INVTRAN></INVBUY></BUYSTOCK></INVTRANLIST></INVSTMTRS></INVSTMTTRNRS></INVSTMTMSGSRSV1></OFX>";
    for (const file of [investments, qifFile("!Type:Invst | D1/1/2026 | NBuy | YACME | ^")]) {
      await expect(previewStatementFile(actor, { file })).rejects.toMatchObject({
        message: expect.stringContaining("is an investment statement"),
      });
      await expect(stage(actor, file)).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
    }
    await expect(stage(actor, "Date,Payee\n2026-01-01,Shop")).rejects.toMatchObject({
      message: "This is not a QIF, OFX, QFX or camt.053 file.",
    });
  });

  it("says a file was cut short, stages what it holds, and adds the rest from a whole one", async () => {
    const actor = await person();
    const checking = await account(actor, "Checking");
    const accountDecisions = [{ key: "0012345", action: "match", id: checking.id }];
    const file = ofxFile([{ account: "0012345", lines: march }]);
    const cut = file.slice(0, file.indexOf("<TRNAMT>-40.00") + 11);
    expect(await previewStatementFile(actor, { file: cut })).toMatchObject({
      endsEarly: true,
      rowCount: 3,
    });
    const idempotencyKey = randomUUID();
    const dry = await stage(actor, cut, { accountDecisions, dryRun: true });
    const staged = await stage(actor, cut, { accountDecisions, idempotencyKey });
    const again = await stage(actor, cut, { accountDecisions, idempotencyKey });
    for (const answer of [dry, staged, again]) {
      expect(answer).toMatchObject({ endsEarly: true, rowCount: 3, validCount: 2 });
    }
    expect(staged.sample[2]!.issues).toEqual([
      { field: "amount", message: "Enter an amount" },
      { field: "payee", message: "Payee is required" },
    ]);

    expect(await previewStatementFile(actor, { file })).not.toHaveProperty("endsEarly");
    const rest = await stage(actor, file, { accountDecisions });
    expect(rest).toMatchObject({ rowCount: 1, validCount: 1, skippedCount: 2 });
    expect(rest).not.toHaveProperty("endsEarly");
  });

  it("says a file was cut short before its first transaction", async () => {
    const actor = await person();
    const file = camtFile("DE89370400440532013000", march);
    const cut = file.slice(0, file.indexOf("<Ntry>") + 40);
    const refusal = {
      message:
        "This camt.053 (ISO 20022) file ends early, before any transaction. Download it again.",
    };
    await expect(previewStatementFile(actor, { file: cut })).rejects.toMatchObject(refusal);
    await expect(stage(actor, cut)).rejects.toMatchObject(refusal);
  });

  it("reads a file too large for the main thread the same way, up to the row cap", async () => {
    const actor = await person();
    await account(actor, "0012345");
    const lines = (count: number) =>
      Array.from({ length: count }, (_, index) => ({
        date: `2026-03-${String((index % 28) + 1).padStart(2, "0")}`,
        amount: `-${index + 1}.25`,
        id: `BIG-${String(index).padStart(6, "0")}`,
        name: `Shop ${index % 40}`,
      }));
    const file = ofxFile([{ account: "0012345", lines: lines(3000) }]);
    expect(file.length).toBeGreaterThan(256 * 1024);
    const staged = await stage(actor, file);
    expect(staged).toMatchObject({ rowCount: 3000, validCount: 3000 });
    expect(await stage(actor, file)).toMatchObject({ rowCount: 0, skippedCount: 3000 });
    const over = ofxFile([{ account: "0012345", lines: lines(10_001) }]);
    await expect(stage(actor, over)).rejects.toMatchObject({
      message: expect.stringContaining("10,000"),
    });
  }, 60_000);

  it("tells lines apart where the bank gives no reference, or gives one again", async () => {
    const actor = await person();
    await account(actor, "DE1", { currency: "EUR" });
    const line = (date: string, name: string, id?: string) => ({ date, amount: "-3.00", name, id });
    const first = camtFile("DE1", [
      line("2026-03-02", "Bus"),
      line("2026-03-02", "Bus"),
      line("2026-03-02", "Tram"),
      line("2026-03-03", "Rent", "STANDING-ORDER"),
    ]);
    expect(await stage(actor, first)).toMatchObject({ rowCount: 4, skippedCount: 0 });
    const next = await stage(
      actor,
      camtFile("DE1", [
        line("2026-03-02", "Bus"),
        line("2026-03-02", "Tram"),
        line("2026-03-02", "Ferry"),
        line("2026-04-03", "Rent", "STANDING-ORDER"),
      ]),
    );
    expect(next).toMatchObject({ rowCount: 2, skippedCount: 2, validCount: 2 });
    // The bank used it for March's rent, so it does not say which rent this is.
    expect(next.sample.map(({ draft }) => [draft!.payee, draft!.externalId])).toEqual([
      ["Ferry", null],
      ["Rent", null],
    ]);
  });

  it.each(statementFormats)(
    "exports what another ledger stages the same, as %s",
    async (format) => {
      const actor = await person();
      const checking = await account(actor, "Everyday");
      const savings = await account(actor, "Savings", { type: "savings" });
      const euros = await account(actor, "Euros", { currency: "EUR" });
      const write = (draft: object) =>
        createTransaction(actor, transactionDraftSchema.parse(draft), randomUUID());
      await write({
        type: "deposit",
        date: "2026-02-01",
        toAccountId: checking.id,
        amount: "2000",
        payee: "Employer",
        categoryName: "Salary",
      });
      await write({
        type: "withdrawal",
        date: "2026-02-03",
        fromAccountId: checking.id,
        amount: "30",
        payee: "Market",
        legs: [
          { amount: "20", categoryName: "Groceries" },
          { amount: "10", categoryName: "Home", note: "Broom" },
        ],
      });
      const moved = (date: string, to: string, sent: string, arrived: string) =>
        write({
          type: "transfer",
          date,
          fromAccountId: checking.id,
          toAccountId: to,
          sourceAmount: sent,
          destinationAmount: arrived,
          payee: "Move",
        });
      await moved("2026-02-04", savings.id, "500", "500");
      await moved("2026-02-05", euros.id, "110", "100");
      const held = { Everyday: 1360, Savings: 500, Euros: 100 };
      expect(await balances(actor)).toEqual(held);

      const { statementFile, rowCount, fileName } = await exported(actor, { format });
      expect(rowCount).toBe(6);
      expect(fileName).toMatch(/^simple-balance-\d{4}-\d\d-\d\d\.(?:qif|ofx|qfx|xml)$/);

      const other = await person();
      const currencies = { Everyday: "USD", Savings: "USD", Euros: "EUR" };
      const staged = await stage(other, statementFile, {
        ...(format === "qif" ? { dateFormat: "MDY" } : {}),
        accountDecisions: Object.entries(currencies).map(([key, currency]) => ({
          key: key.toLowerCase(),
          action: "create",
          type: "checking",
          currency,
        })),
      });
      expect(staged).toMatchObject({ rowCount: 4, validCount: 4, invalidCount: 0 });
      await commitAll(other, staged.stagedIds);
      expect(await balances(other)).toEqual(held);
      const kinds = (await entries(other)).map(({ type }) => type);
      expect(kinds).toEqual(["deposit", "withdrawal", "transfer", "transfer"]);

      // And the later of two exports that share days adds only what is new.
      await write({
        type: "withdrawal",
        date: "2026-02-06",
        fromAccountId: checking.id,
        amount: "1",
        payee: "Later",
      });
      const later = await exported(actor, { format, start: "2026-02-03" });
      expect(
        await stage(other, later.statementFile, format === "qif" ? { dateFormat: "MDY" } : {}),
      ).toMatchObject({ rowCount: 1, skippedCount: 3 });
    },
  );

  it("finds a line that went into a part of a split on the account it was on", async () => {
    const actor = await person();
    const checking = await account(actor, "Everyday");
    const savings = await account(actor, "Savings", { type: "savings" });
    const pension = await account(actor, "Pension", { type: "investment" });
    const pay = await createTransaction(
      actor,
      transactionDraftSchema.parse({
        type: "deposit",
        date: "2026-03-01",
        payee: "Employer",
        toAccountId: checking.id,
        amount: "2000",
        legs: [
          { categoryName: "Salary", amount: "2300" },
          { accountId: pension.id, amount: "-300" },
        ],
      }),
      randomUUID(),
    );
    const file = qifFile("!Type:Bank", "D2026-03-02|T300.00|PContribution|^");
    const put = await stage(actor, file, { defaultAccountId: savings.id });
    const line = await getStage(actor, put.stagedIds[0]!);
    const moved = await updateStage(actor, line.id, {
      expectedVersion: line.version,
      draft: { ...(line.draft as object), toAccountId: pension.id },
    } as Parameters<typeof updateStage>[2]);
    await joinTransfer(actor, {
      stagedId: line.id,
      expectedVersion: moved.version,
      other: { kind: "committed", id: pay.id, expectedVersion: pay.version },
      allowDuplicate: true,
      idempotencyKey: randomUUID(),
    });
    // A later file, so that it is not known by being the same one.
    const later = qifFile(
      "!Type:Bank",
      "D2026-03-02|T300.00|PContribution|^",
      "D2026-03-20|T1.00|PLater|^",
    );
    const again = (id: string) => stage(actor, later, { defaultAccountId: id, dryRun: true });
    expect(await again(pension.id)).toMatchObject({ rowCount: 1, skippedCount: 1 });
    expect(await again(checking.id)).toMatchObject({ rowCount: 2, skippedCount: 0 });
  });

  it("exports chosen accounts, and refuses what no statement can say", async () => {
    const actor = await person();
    const mine = await account(actor, "Mine");
    const coins = await account(actor, "Coins", { type: "crypto_wallet", currency: "USDC" });
    const only = await exported(actor, { format: "ofx", accountIds: [mine.id] });
    expect(only.statementFile).toContain("<ACCTID>Mine");
    expect(only.statementFile).not.toContain("Coins");
    expect(only.fileName).toMatch(/^simple-balance-accounts-/);
    const refused = async (input: object, message: string | RegExp) =>
      expect(exported(actor, input), JSON.stringify(input)).rejects.toMatchObject({
        message: expect.stringMatching(message),
      });
    await refused({ format: "ofx" }, /^Coins is in USDC/);
    await refused({ format: "qif", start: "2999-01-01" }, /cannot start after today/);
    await refused({ format: "qif", end: "2025-01-01" }, /^None of these accounts had opened/);
    const stranger = await person();
    await expect(
      exported(stranger, { format: "qif", accountIds: [coins.id] }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
  });

  it("answers a retry with the first stage, and writes nothing on a dry run", async () => {
    const actor = await person();
    await account(actor, "0012345");
    const file = ofxFile([{ account: "0012345", lines: march }]);
    const dry = await stage(actor, file, { dryRun: true });
    expect(dry).toMatchObject({ rowCount: 3, validCount: 3 });
    expect(dry.importBatchId).toBeUndefined();
    const input = { idempotencyKey: randomUUID() };
    const first = await stage(actor, file, input);
    expect(await stage(actor, file, input)).toEqual(first);
    const staged = await getDb()
      .select({ id: stagedTransactions.id })
      .from(stagedTransactions)
      .where(eq(stagedTransactions.userId, actor.userId));
    expect(staged).toHaveLength(3);
  });

  it("is reached by an agent, who may not open an account with ledger:stage alone", async () => {
    const actor = await person();
    const checking = await account(actor, "Checking");
    const connect = async (scopes: string[]) => {
      const server = createMcpServer(actor, new Set(scopes));
      const client = new Client({ name: "test", version: "1" });
      const [left, right] = InMemoryTransport.createLinkedPair();
      await Promise.all([server.connect(left), client.connect(right)]);
      return client;
    };
    const client = await connect(["ledger:read", "ledger:stage"]);
    const file = ofxFile([{ account: "0012345", lines: march }]);
    const preview = await client.callTool({ name: "preview_statement_file", arguments: { file } });
    expect(preview.isError).toBeFalsy();
    expect(preview.structuredContent).toMatchObject({ result: { format: "ofx", rowCount: 3 } });
    const cut = await client.callTool({
      name: "preview_statement_file",
      arguments: { file: file.slice(0, -10) },
    });
    expect(cut.structuredContent).toMatchObject({ result: { endsEarly: true, rowCount: 3 } });
    const decide = (decision: object) =>
      client.callTool({
        name: "stage_statement_file",
        arguments: {
          file,
          fileName: "march.ofx",
          idempotencyKey: randomUUID(),
          accountDecisions: [{ key: "0012345", ...decision }],
        },
      });
    const refused = await decide({ action: "create", type: "checking", currency: "USD" });
    expect(refused.isError).toBe(true);
    expect(JSON.stringify(refused.content)).toContain("needs ledger:write");
    const staged = await decide({ action: "match", id: checking.id });
    expect(staged.isError).toBeFalsy();
    expect(staged.structuredContent).toMatchObject({ result: { rowCount: 3, validCount: 3 } });
    const short = await client.callTool({
      name: "stage_statement_file",
      arguments: {
        file: file.slice(0, -10),
        fileName: "march.ofx",
        idempotencyKey: randomUUID(),
        dryRun: true,
      },
    });
    expect(short.isError).toBeFalsy();
    expect(short.structuredContent).toMatchObject({ result: { endsEarly: true } });
    const written = await client.callTool({
      name: "export_statement_file",
      arguments: { format: "qif", accountIds: [checking.id] },
    });
    expect(written.isError).toBeFalsy();
    expect(written.structuredContent).toMatchObject({
      result: { rowCount: 0, statementFile: expect.stringContaining("L[Checking]") },
    });
  });
});
