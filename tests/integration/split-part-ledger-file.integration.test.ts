import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { Actor } from "../../src/shared/domain.js";
import { parseLedgerFileText, type LedgerFile } from "../../src/shared/ledger-file.js";
import type { LedgerFileMoveResult } from "../../src/shared/ledger-file-move.js";
import { LEDGER_FILE_CONTENT_MAX_BYTES } from "../../src/server/config-limits.js";
import { getDb } from "../../src/server/db/client.js";
import { user } from "../../src/server/db/schema.js";
import {
  createAccount,
  listAccounts,
  setAccountArchived,
} from "../../src/server/services/accounts.js";
import { createCategory } from "../../src/server/services/categories.js";
import {
  addLedgerFile,
  exportLedgerFile,
  moveLedgerFile,
  previewLedgerFile,
} from "../../src/server/services/ledger-file.js";
import { createRecurrence, listRecurrences } from "../../src/server/services/recurrences.js";
import { commitStages, createStage, listStages } from "../../src/server/services/staging.js";
import {
  createTransactionTemplate,
  listTransactionTemplates,
} from "../../src/server/services/transaction-templates.js";
import {
  createTransaction,
  setTransactionDeleted,
  listTransactions,
} from "../../src/server/services/transactions.js";
import { scratchDatabase } from "./support/scratch-database.js";

const integration = describe.skipIf(!process.env.TEST_DATABASE_URL);
const database = scratchDatabase("split_part_ledger_file");
const LIMITS = { maxRows: 100_000, maxContentBytes: LEDGER_FILE_CONTENT_MAX_BYTES };

/** A split with parts in other accounts, in a Simple Balance file added and moved. */
let from: Actor;
let to: Actor;
let checking: string;
let mortgage: string;
let pension: string;
let interest: string;

const person = async (): Promise<Actor> => {
  const id = randomUUID();
  await getDb()
    .insert(user)
    .values({ id, name: id, email: `${id}@example.com`, emailVerified: true });
  return { userId: id, source: "web" };
};
const account = async (name: string, type: string, extra: Record<string, unknown> = {}) =>
  (
    await createAccount(from, {
      name,
      type,
      currency: "USD",
      openingDate: "2026-01-01",
      openingBalance: "0",
      ...extra,
    } as Parameters<typeof createAccount>[1])
  ).id;
const payment = (date: string) => ({
  type: "withdrawal",
  date,
  payee: "Home Loan Servicing",
  fromAccountId: checking,
  amount: "1896.20",
  legs: [
    { accountId: mortgage, amount: "271.20", note: "Principal", externalId: `LOAN-${date}` },
    { categoryId: interest, amount: "1625.00" },
  ],
});
const enter = (draft: Record<string, unknown>) =>
  createTransaction(
    from,
    draft as unknown as Parameters<typeof createTransaction>[1],
    randomUUID(),
  );
const everything = [
  "accounts",
  "categories",
  "entries",
  "deletedEntries",
  "staged",
  "templates",
  "recurrences",
];
const file = async (who: Actor, selection: Record<string, unknown> = { kinds: everything }) =>
  (await exportLedgerFile(who, selection as Parameters<typeof exportLedgerFile>[1], LIMITS))
    .ledgerFile;
const read = (text: string): LedgerFile => {
  const parsed = parseLedgerFileText(text);
  if (!parsed.ok) throw new Error(JSON.stringify(parsed.issues));
  return parsed.file;
};
const send = (ledgerFile: string, extra: Record<string, unknown> = {}) => ({
  ledgerFile,
  fileName: "ledger.json",
  idempotencyKey: randomUUID(),
  ...extra,
});
const move = (ledgerFile: string, extra?: Record<string, unknown>): Promise<LedgerFileMoveResult> =>
  moveLedgerFile(to, send(ledgerFile, extra));
const balances = async (who: Actor) =>
  Object.fromEntries((await listAccounts(who)).map((row) => [row.name, row.balance]));
const refusal = async (attempt: Promise<unknown>) => {
  const error = await attempt.then(
    () => null,
    (thrown: Error) => thrown,
  );
  if (!error) throw new Error("it was not refused");
  return error.message;
};

integration("a split with a part in another account, in a Simple Balance file", () => {
  beforeAll(database.create);
  afterAll(database.drop);
  beforeEach(async () => {
    from = await person();
    to = await person();
    checking = await account("Checking", "checking", { openingBalance: "10000" });
    mortgage = await account("Mortgage", "loan", {
      openingBalance: "-300000",
      interestRate: "6.5",
      loanPayment: "1896.20",
      loanPaymentExtras: "450",
      interestCompounding: "twice_yearly",
    });
    pension = await account("Pension", "investment");
    interest = (await createCategory(from, { name: "Interest", kind: "expense" })).id;
    const salary = (await createCategory(from, { name: "Salary", kind: "income" })).id;
    await enter(payment("2026-03-01"));
    await enter({
      type: "deposit",
      date: "2026-03-05",
      payee: "Employer",
      toAccountId: checking,
      amount: "2000.00",
      legs: [
        { categoryId: salary, amount: "2300.00" },
        { accountId: pension, amount: "-300.00" },
      ],
    });
  });

  it("moves whole: the parts, the bank's reference, the loan's terms and every balance", async () => {
    const gone = await enter(payment("2026-02-01"));
    await setTransactionDeleted(from, gone.id, gone.version, true);
    const text = await file(from);
    expect(read(text).entries.find((entry) => entry.date === "2026-03-01")).toMatchObject({
      legs: [
        { account: "Mortgage", amount: "271.2", externalId: "LOAN-2026-03-01", note: "Principal" },
        { category: "Interest", amount: "1625" },
      ],
    });
    expect(await move(text)).toMatchObject({
      written: { entries: 2, deleted: 1 },
      balances: { checked: 3, notCompared: 0 },
    });
    expect(await balances(to)).toEqual(await balances(from));
    expect(await balances(to)).toMatchObject({ Mortgage: "-299728.8", Pension: "300" });
    const arrived = (await listAccounts(to)).find(({ name }) => name === "Mortgage");
    expect(arrived).toMatchObject({
      interestRate: "6.5",
      loanPayment: "1896.2",
      loanPaymentExtras: "450",
      interestCompounding: "twice_yearly",
    });
    // Out again the same, but for when it was written and which record was made first.
    const portable = (ledger: LedgerFile) => ({
      entries: ledger.entries,
      accounts: [...ledger.accounts].sort((a, b) => (a.key < b.key ? -1 : 1)),
    });
    expect(portable(read(await file(to)))).toEqual(portable(read(text)));
    // And a second time, everything is here.
    expect(await move(text)).toMatchObject({ written: { entries: 0, deleted: 0 } });
  });

  it("moves into a loan that was archived, which then holds nothing", async () => {
    await enter(payment("2026-04-01"));
    await setAccountArchived(
      from,
      mortgage,
      (await listAccounts(from)).find(({ id }) => id === mortgage)!.version,
      true,
    );
    const text = await file(from);
    // One payment at a time: the first with the loan coming in archived, and the
    // next into the archived one that is here by then.
    const whole = JSON.parse(text) as { entries: { date: string }[] };
    const first = JSON.stringify({
      ...whole,
      entries: whole.entries.filter(({ date }) => date !== "2026-04-01"),
      accounts: read(text).accounts.map((each) => ({ ...each, balance: undefined })),
    });
    for (const [part, entries] of [
      [first, 2],
      [text, 1],
    ] as const) {
      expect(await move(part)).toMatchObject({ archived: 1, written: { entries } });
      const loan = (await listAccounts(to, undefined, true)).find(
        ({ name }) => name === "Mortgage",
      );
      expect(loan).toMatchObject({ balance: "0", archivedAt: expect.anything() });
    }
  });

  it("does not bring a loan in new while its part is here on another account", async () => {
    const kinds = ["accounts", "categories", "entries"];
    const decide = (action: string, name?: string) => ({
      decisions: [{ kind: "account", key: "Mortgage", action, name }],
    });
    const paying = await file(from, { kinds, accountIds: [checking, pension] });
    await move(paying, decide("create"));
    const loan = await file(from, { kinds, accountIds: [mortgage] });
    expect(await refusal(move(loan, decide("rename", "Mortgage 2")))).toMatch(
      /One of this file's transactions on "Mortgage" is already here, on another account/,
    );
  });

  it("is in the file of an account only a part of it is in, and arrives once from both", async () => {
    const kinds = ["accounts", "categories", "entries"];
    const loan = await file(from, { kinds, accountIds: [mortgage] });
    expect(read(loan).entries).toHaveLength(1);
    expect(read(loan).accounts.map(({ key, detail }) => [key, detail])).toEqual([
      ["Checking", "reference"],
      ["Mortgage", "full"],
    ]);
    const preview = await previewLedgerFile(to, { ledgerFile: loan });
    expect(preview.plan.records.find(({ key }) => key === "Checking")).toMatchObject({
      outcome: "missing",
      rows: 1,
    });
    const decisions = [{ kind: "account", key: "Checking", action: "create" }];
    expect(await move(loan, { decisions })).toMatchObject({ written: { entries: 1 } });
    expect(await balances(to)).toMatchObject({ Mortgage: "-299728.8", Checking: "-1896.2" });
    // Checking's own file, whose part in the mortgage came with the first.
    const paying = await file(from, { kinds, accountIds: [checking] });
    const { movePlan } = await previewLedgerFile(to, { ledgerFile: paying });
    expect(movePlan.rows).toMatchObject({ entries: 2, alreadyHere: 1 });
    // Mortgage is only named there, and one of the transactions here is on it.
    expect(movePlan.records.find(({ key }) => key === "Mortgage")).toMatchObject({ action: "use" });
  });

  it("asks before using an account here that holds another ledger's part", async () => {
    const theirs = from;
    // A ledger with nothing in it but one split, whose loan is this file's in every field.
    const text = await file(theirs, {
      kinds: ["accounts", "categories", "entries"],
      accountIds: [checking, mortgage, pension],
    });
    const other = JSON.parse(text) as { entries: { id: string; date: string }[] };
    other.entries = other.entries.filter(({ date }) => date === "2026-03-01");
    other.entries[0]!.id = randomUUID();
    const alone = JSON.stringify({
      ...other,
      accounts: (other as unknown as { accounts: Record<string, unknown>[] }).accounts.map(
        ({ balance: _balance, ...rest }) => rest,
      ),
    });
    await move(alone);
    const { movePlan } = await previewLedgerFile(to, { ledgerFile: text });
    expect(movePlan.records.find(({ key }) => key === "Mortgage")).toMatchObject({
      outcome: "duplicate",
    });
  });

  it("stages when it is added, complete where its account is here", async () => {
    const text = await file(from);
    const added = await addLedgerFile(to, send(text));
    expect(added).toMatchObject({ staged: 2, needsReview: 0 });
    const rows = (await listStages(to, { limit: 10 })).items;
    await commitStages(to, {
      stagedIds: rows.map(({ id }) => id),
      expectedVersions: Object.fromEntries(rows.map(({ id, version }) => [id, version])),
      idempotencyKey: randomUUID(),
    });
    expect(await balances(to)).toEqual(await balances(from));
  });

  it("asks which account a part is in when its account is left for review", async () => {
    const kinds = ["categories", "entries"];
    const text = await file(from, { kinds });
    const decide = (key: string, action: string) => ({ kind: "account", key, action });
    const added = await addLedgerFile(
      to,
      send(text, {
        decisions: [
          decide("Checking", "create"),
          decide("Pension", "create"),
          decide("Mortgage", "leave_staged"),
        ],
      }),
    );
    expect(added).toMatchObject({ staged: 2, needsReview: 1 });
    const row = (await listStages(to, { limit: 10 })).items.find(
      ({ validationIssues }) => (validationIssues as unknown[]).length,
    );
    expect(row).toMatchObject({
      draft: { legs: [{ accountId: "", amount: "271.2" }, { amount: "1625" }] },
      validationIssues: [{ field: "legs.0.accountId" }],
    });
    // Which is how it leaves again, and arrives in a third ledger.
    const again = read(await file(to, { kinds: ["staged"] }));
    expect(again.staged.map(({ draft }) => draft.legs?.[0]?.account)).toContain(null);
  });

  it("carries a template, a recurring transaction and a waiting row that hold one", async () => {
    const { date: _date, ...draft } = payment("2026-04-01");
    const parts = [
      { accountId: mortgage, amount: "271.20" },
      { categoryId: interest, amount: "1625.00" },
    ];
    await createTransactionTemplate(from, { name: "Mortgage", draft: { ...draft, legs: parts } });
    await createRecurrence(from, {
      name: "Mortgage",
      shape: { ...draft, legs: parts },
      schedule: { frequency: "monthly", anchorDate: "2099-01-01" },
      notifyOnCreate: false,
    } as Parameters<typeof createRecurrence>[1]);
    await createStage(from, {
      draft: payment("2026-04-01"),
      idempotencyKey: randomUUID(),
    } as never);
    const text = await file(from);
    await move(text);
    const loan = (await listAccounts(to)).find(({ name }) => name === "Mortgage")!.id;
    const named = { legs: [{ accountId: loan }, { categoryId: expect.any(String) }] };
    expect((await listTransactionTemplates(to))[0]).toMatchObject({ draft: named });
    expect((await listRecurrences(to)).items[0]).toMatchObject({ shape: named });
    expect((await listStages(to, { limit: 5 })).items[0]).toMatchObject({
      draft: named,
      validationIssues: [],
    });
    expect(read(await file(to)).templates).toEqual(read(text).templates);
    // The same records again are the ones here, with nothing to ask.
    const { movePlan } = await previewLedgerFile(to, { ledgerFile: text });
    expect(movePlan.problems).toEqual([]);
    // One entry and one waiting row are on it, each by a part.
    const onIt = movePlan.records.find(({ kind, key }) => kind === "account" && key === "Mortgage");
    expect(onIt).toMatchObject({ rows: 2 });
  });

  it("refuses a file whose part is in the account its transaction is on", async () => {
    const broken = JSON.parse(await file(from)) as {
      entries: { legs: { account?: string }[] }[];
    };
    broken.entries[0]!.legs[0]!.account = "Checking";
    expect(await refusal(move(JSON.stringify(broken)))).toMatch(/already on/);
    expect(await listAccounts(to)).toEqual([]);
  });

  it("finds a moved part by its own amount in a list of the account it is in", async () => {
    await move(await file(from));
    const loan = (await listAccounts(to)).find(({ name }) => name === "Mortgage")!.id;
    const { items } = await listTransactions(to, { accountId: loan });
    expect(items).toHaveLength(1);
  });
});
