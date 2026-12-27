import { randomUUID } from "node:crypto";
import { and, eq, inArray, isNull } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  transactionDraftSchema,
  type Actor,
  type UserAccountType,
} from "../../src/shared/domain.js";
import { getDb } from "../../src/server/db/client.js";
import { stagedTransactions, transactions, user } from "../../src/server/db/schema.js";
import { createAccount, listAccounts } from "../../src/server/services/accounts.js";
import { commitStages, getStage } from "../../src/server/services/staging.js";
import {
  exportStatementFile,
  previewStatementFile,
  stageStatementFile,
} from "../../src/server/services/statement-file.js";
import { createTransaction, getTransaction } from "../../src/server/services/transactions.js";
import { qifFile } from "../support/statement-files.js";
import { scratchDatabase } from "./support/scratch-database.js";

const integration = describe.skipIf(!process.env.TEST_DATABASE_URL);
const database = scratchDatabase("statement_splits");

let actor: Actor;
let checking: string;
let loan: string;

const account = async (
  name: string,
  { type = "checking", currency = "USD" }: { type?: UserAccountType; currency?: string } = {},
) =>
  (
    await createAccount(actor, {
      name,
      type,
      currency,
      openingDate: "2026-01-01",
      openingBalance: "0",
    })
  ).id;

type Leg = { amount: string; accountId?: string; categoryName?: string; note?: string };
type Staged = {
  rowCount: number;
  validCount: number;
  duplicateCount: number;
  skippedCount: number;
  sample: {
    draft: ({ type: string; amount?: string; legs?: Leg[] } & Record<string, unknown>) | null;
    partial?: Record<string, unknown>;
    issues: { field: string; message: string }[];
  }[];
  referenceResolution: { accounts: { inputName: string; rowCount: number }[] };
  stagedIds: string[];
};

const stage = async (file: string, input: Record<string, unknown> = {}) =>
  (await stageStatementFile(actor, {
    file,
    fileName: "books.qif",
    idempotencyKey: randomUUID(),
    ...input,
  })) as unknown as Staged;

const commit = async (...ids: string[]) => {
  const rows = await getDb()
    .select({ id: stagedTransactions.id, version: stagedTransactions.version })
    .from(stagedTransactions)
    .where(inArray(stagedTransactions.id, ids));
  return commitStages(actor, {
    stagedIds: ids,
    expectedVersions: Object.fromEntries(rows.map((row) => [row.id, row.version])),
    idempotencyKey: randomUUID(),
  });
};

const enter = (draft: object) =>
  createTransaction(actor, transactionDraftSchema.parse(draft), randomUUID());

const balances = async () =>
  Object.fromEntries((await listAccounts(actor)).map((each) => [each.name, Number(each.balance)]));

const kinds = ({ sample }: Staged) => sample.map(({ draft, partial }) => (draft ?? partial)!.type);

const of = (name: string) => `!Account | N${name} | ^ | !Type:Bank`;
/** $300 to the bank: $100 off what is owed and $200 of interest. */
const payment = (to = "Loan", date = "2026-03-02") =>
  `D${date} | T-300.00 | PHarbor Bank | MMarch | SInterest | $-200.00 | S[${to}] | EPrincipal | $-100.00 | ^`;
/** The loan's own half of it. */
const received = (from = "Checking", date = "2026-03-02") =>
  `D${date} | T100.00 | PHarbor Bank | L[${from}] | ^`;

integration("a QIF split with a transfer in it", () => {
  beforeAll(database.create, 60_000);
  afterAll(database.drop);
  beforeEach(async () => {
    const id = randomUUID();
    await getDb()
      .insert(user)
      .values({ id, name: id, email: `${id}@example.com`, emailVerified: true });
    actor = { userId: id, source: "web" };
    checking = await account("Checking");
    loan = await account("Loan", { type: "loan" });
  });

  it("comes in as the one entry the bank's line is", async () => {
    const file = qifFile(of("Checking"), payment());
    const preview = await previewStatementFile(actor, { file });
    expect(preview).toMatchObject({ rowCount: 1, rowsWithoutAccount: 0 });
    expect(preview.rows).toEqual([
      expect.objectContaining({
        account: "Checking",
        amount: "-300.00",
        split: JSON.stringify([
          { category: "Interest", amount: "-200.00", note: "" },
          { account: "Loan", amount: "-100.00", note: "Principal" },
        ]),
      }),
    ]);
    expect(preview.accounts).toEqual([
      expect.objectContaining({ inputName: "Checking", accountId: checking, rowCount: 1 }),
      expect.objectContaining({ inputName: "Loan", accountId: loan, rowCount: 1 }),
    ]);

    const staged = await stage(file);
    expect(staged).toMatchObject({ rowCount: 1, validCount: 1, duplicateCount: 0 });
    expect(staged.referenceResolution.accounts.map(({ rowCount }) => rowCount)).toEqual([1, 1]);
    expect(staged.sample[0]!.draft).toMatchObject({
      type: "withdrawal",
      fromAccountId: checking,
      amount: "300.00",
      payee: "Harbor Bank",
      description: "March",
      legs: [
        { categoryId: expect.any(String), amount: "200.00" },
        { accountId: loan, amount: "100.00", note: "Principal" },
      ],
    });
    await commit(...staged.stagedIds);
    expect(await balances()).toEqual({ Checking: -300, Loan: 100 });
    expect(await stage(file)).toMatchObject({ rowCount: 0, skippedCount: 1 });
  });

  it("is a duplicate of the payment that is here, however that was written down", async () => {
    const paid = {
      type: "withdrawal",
      date: "2026-03-02",
      payee: "Harbor Bank",
      fromAccountId: checking,
      amount: "300",
    };
    const file = qifFile(of("Checking"), payment());
    const entry = await enter({
      ...paid,
      legs: [
        { accountId: loan, amount: "100" },
        { categoryName: "Interest", amount: "200" },
      ],
    });
    const dry = await stage(file, { dryRun: true });
    expect(dry).toMatchObject({ rowCount: 1, duplicateCount: 1 });
    const staged = await stage(file);
    expect(staged).toMatchObject({ rowCount: 1, duplicateCount: 1 });
    expect((await getStage(actor, staged.stagedIds[0]!)).duplicateOfId).toBe(entry.id);
    await expect(commit(...staged.stagedIds)).rejects.toMatchObject({ code: "DUPLICATE" });
    // The bank's own download has the one amount and knows of no parts.
    const april = await enter({ ...paid, date: "2026-04-02", categoryName: "Mortgage" });
    const next = await stage(qifFile(of("Checking"), payment("Loan", "2026-04-02")));
    expect((await getStage(actor, next.stagedIds[0]!)).duplicateOfId).toBe(april.id);
  });

  it.each([
    ["after it", [of("Checking"), payment(), of("Loan"), received()]],
    ["before it", [of("Loan"), received(), of("Checking"), payment()]],
  ])("takes in the loan's own half of it, %s in the file", async (_where, records) => {
    const file = qifFile(...records);
    expect(await previewStatementFile(actor, { file })).toMatchObject({ rowCount: 1 });
    const staged = await stage(file);
    expect(staged).toMatchObject({ rowCount: 1, validCount: 1, skippedCount: 0 });
    await commit(...staged.stagedIds);
    expect(await balances()).toEqual({ Checking: -300, Loan: 100 });
  });

  it("is not brought in twice by the loan's file, whichever comes first", async () => {
    const [paid, lent] = [
      qifFile(of("Checking"), payment(), payment("Loan", "2026-04-02")),
      qifFile(of("Loan"), received(), received("Checking", "2026-05-02")),
    ];
    const first = await stage(paid);
    expect(first).toMatchObject({ rowCount: 2, skippedCount: 0 });
    await commit(...first.stagedIds);
    const second = await stage(lent);
    expect(second).toMatchObject({ rowCount: 1, skippedCount: 1 });
    await commit(...second.stagedIds);
    // The principal of May's is here, so only what is left of it comes in.
    const may = await stage(qifFile(of("Checking"), payment("Loan", "2026-05-02")));
    expect(may).toMatchObject({ rowCount: 1, validCount: 1, skippedCount: 1 });
    expect(may.sample[0]!.draft).toMatchObject({
      type: "withdrawal",
      amount: "200",
      categoryId: expect.any(String),
    });
    await commit(...may.stagedIds);
    expect(await balances()).toEqual({ Checking: -900, Loan: 300 });
  });

  it("flags the loan's half where the first file did not say whose it was", async () => {
    const chosen = { defaultAccountId: checking };
    const paid = await stage(qifFile("!Type:Bank", payment()), chosen);
    expect(paid.sample[0]!.draft).toMatchObject({ fromAccountId: checking, amount: "300.00" });
    const lent = await stage(qifFile("!Type:Bank", received()), { defaultAccountId: loan });
    expect(lent).toMatchObject({ rowCount: 1, duplicateCount: 1 });
    expect(kinds(lent)).toEqual(["transfer"]);
    await commit(...paid.stagedIds);
    await expect(commit(...lent.stagedIds)).rejects.toMatchObject({ code: "DUPLICATE" });
    // And the other way about: the payment holds money that is here already.
    const april = await stage(qifFile("!Type:Bank", received("Checking", "2026-04-02")), {
      defaultAccountId: loan,
    });
    await commit(...april.stagedIds);
    const whole = await stage(qifFile("!Type:Bank", payment("Loan", "2026-04-02")), chosen);
    expect(whole).toMatchObject({ rowCount: 1, duplicateCount: 1 });
    await expect(commit(...whole.stagedIds)).rejects.toMatchObject({ code: "DUPLICATE" });
  });

  it("goes by the account chosen for the name in brackets", async () => {
    const file = qifFile(of("Checking"), payment("HOME LOAN 42"));
    expect(await previewStatementFile(actor, { file })).toMatchObject({
      rowCount: 1,
      accounts: [expect.anything(), { inputName: "HOME LOAN 42", resolution: "undecided" }],
    });
    await expect(stage(file)).rejects.toMatchObject({
      details: { field: "accountDecisions", count: 1 },
    });
    const decide = (decision: object) => ({
      accountDecisions: [{ key: "HOME LOAN 42", ...decision }],
    });
    const matched = await stage(file, decide({ action: "match", id: loan }));
    expect(matched).toMatchObject({ rowCount: 1, validCount: 1 });
    expect(matched.sample[0]!.draft!.legs![1]).toMatchObject({ accountId: loan });
    // Where it went is remembered for the next file, a part's name like any other.
    const next = await stage(qifFile(of("Checking"), payment("Home Loan 42", "2026-04-02")));
    expect(next.sample[0]!.draft!.legs![1]).toMatchObject({ accountId: loan });
    await commit(...matched.stagedIds, ...next.stagedIds);
    expect(await balances()).toEqual({ Checking: -600, Loan: 200 });
  });

  it("opens the account a part names, and the one it is all paid from", async () => {
    const staged = await stage(qifFile("!Type:Bank", payment("Car loan")), {
      newAccount: { name: "Everyday", type: "checking", currency: "USD" },
      accountDecisions: [{ key: "Car loan", action: "create", type: "loan", currency: "USD" }],
    });
    expect(staged).toMatchObject({ rowCount: 1, validCount: 1 });
    expect(staged.referenceResolution.accounts).toEqual([
      expect.objectContaining({ inputName: "Car loan", rowCount: 1 }),
      expect.objectContaining({ inputName: "", rowCount: 1 }),
    ]);
    await commit(...staged.stagedIds);
    expect(await balances()).toMatchObject({ Everyday: -300, "Car loan": 100 });
  });

  it("is read apart where no part here could be in that account", async () => {
    const apart = async (to: string, input: Record<string, unknown> = {}, date = "2026-03-02") => {
      const staged = await stage(qifFile(of("Checking"), payment(to, date)), input);
      expect(kinds(staged), to).toEqual(["withdrawal", "transfer"]);
      expect(staged.sample[0]!.draft, to).toMatchObject({ amount: "200" });
      return staged;
    };
    // Nobody has said which account it is.
    const later = await apart("Unknown", {
      accountDecisions: [{ key: "Unknown", action: "leave_staged" }],
    });
    expect(later).toMatchObject({ rowCount: 2, validCount: 1 });
    expect(later.referenceResolution.accounts.map(({ rowCount }) => rowCount)).toEqual([2, 1]);
    // In another currency, which the preview knows as well.
    await account("Euros", { currency: "EUR" });
    const file = qifFile(of("Checking"), payment("Euros"));
    expect(await previewStatementFile(actor, { file })).toMatchObject({ rowCount: 2 });
    await apart("Euros", {}, "2026-04-02");
    // The account it is paid from under another name.
    const itself = await apart(
      "Everyday",
      { accountDecisions: [{ key: "Everyday", action: "match", id: checking }] },
      "2026-05-02",
    );
    expect(itself.sample[1]!.issues[0]!.message).toBe("Transfer accounts must be different");
  });

  it("is one line however it was read the last time", async () => {
    const file = qifFile(of("Checking"), payment("Unknown"));
    const matched = { accountDecisions: [{ key: "Unknown", action: "match", id: loan }] };
    const later = await stage(file, {
      accountDecisions: [{ key: "Unknown", action: "leave_staged" }],
    });
    expect(later.rowCount).toBe(2);
    expect(await stage(file, matched)).toMatchObject({ rowCount: 0, skippedCount: 1 });
    const april = qifFile(of("Checking"), payment("Unknown", "2026-04-02"));
    expect(await stage(april, matched)).toMatchObject({ rowCount: 1 });
    expect(
      await stage(april, { accountDecisions: [{ key: "Unknown", action: "leave_staged" }] }),
    ).toMatchObject({ rowCount: 0, skippedCount: 2 });
  });

  it("keeps what runs against the line as an entry of its own, and pay that does not", async () => {
    const savings = await account("Savings", { type: "savings" });
    const pay = (date: string, ...parts: string[]) =>
      `D${date} | T1,000.00 | PEmployer | ${parts.join(" | ")} | ^`;
    const staged = await stage(
      qifFile(
        "!Type:Cat | NSalary | I | ^",
        of("Checking"),
        pay("2026-03-01", "SSalary", "$1,200.00", "STax", "$-150.00", "S[Savings]", "$-50.00"),
        pay("2026-04-01", "SSalary", "$1,050.00", "S[Savings]", "$-50.00"),
      ),
    );
    expect(kinds(staged)).toEqual(["deposit", "withdrawal", "transfer", "deposit"]);
    expect(staged.sample[3]!.draft).toMatchObject({
      toAccountId: checking,
      amount: "1000.00",
      legs: [
        { categoryId: expect.any(String), amount: "1050.00" },
        { accountId: savings, amount: "-50.00" },
      ],
    });
    await commit(...staged.stagedIds);
    expect(await balances()).toEqual({ Checking: 2000, Loan: 0, Savings: 100 });
  });

  it("may be nothing but transfers, and is one entry when it is two of them", async () => {
    const savings = await account("Savings", { type: "savings" });
    const staged = await stage(
      qifFile(
        of("Checking"),
        "D2026-03-02 | T-150.00 | PMove | S[Loan] | $-100.00 | S[Savings] | $-50.00 | ^",
        "D2026-03-03 | T-70.00 | PMove | S[Loan] | $-70.00 | SFee | $0.00 | ^",
        "D2026-03-04 | T0.00 | PMove | S[Loan] | $-5.00 | S[Savings] | $5.00 | ^",
      ),
    );
    expect(kinds(staged)).toEqual(["withdrawal", "transfer", "transfer", "transfer"]);
    expect(staged.sample[0]!.draft).toMatchObject({
      amount: "150.00",
      legs: [
        { accountId: loan, amount: "100.00" },
        { accountId: savings, amount: "50.00" },
      ],
    });
    await commit(...staged.stagedIds);
    expect(await balances()).toEqual({ Checking: -220, Loan: 175, Savings: 45 });
  });

  it("is read apart past the parts one entry holds", async () => {
    const shop = (count: number, date: string) =>
      [
        `D${date} | T-${count + 100}.00 | PShop`,
        ...Array.from({ length: count }, (_, index) => `SFood ${index} | $-1.00`),
        "S[Loan] | $-100.00 | ^",
      ].join(" | ");
    const staged = await stage(
      qifFile(of("Checking"), shop(49, "2026-03-01"), shop(50, "2026-03-02")),
    );
    expect(kinds(staged)).toEqual(["withdrawal", "withdrawal", "transfer"]);
    expect(staged.sample.map(({ draft }) => draft!.legs?.length)).toEqual([50, 50, undefined]);
    expect(staged).toMatchObject({ validCount: 3 });
  });

  it("gives a transfer two splits both have to the first of them", async () => {
    const staged = await stage(
      qifFile(
        of("Checking"),
        payment(),
        of("Loan"),
        "D2026-03-02 | T90.00 | PHarbor Bank | S[Checking] | $100.00 | SLate fee | $-10.00 | ^",
      ),
    );
    expect(kinds(staged)).toEqual(["withdrawal", "withdrawal"]);
    expect(staged.sample.map(({ draft }) => draft!.amount)).toEqual(["300.00", "10"]);
    await commit(...staged.stagedIds);
    expect(await balances()).toEqual({ Checking: -300, Loan: 90 });
  });

  it("is read apart where the loan's half is another amount", async () => {
    const staged = await stage(
      qifFile(
        of("Checking"),
        payment(),
        of("Loan"),
        "D2026-03-02 | T92.00 | PHarbor Bank | L[Checking] | ^",
      ),
    );
    expect(kinds(staged)).toEqual(["withdrawal", "transfer"]);
    expect(staged.sample[1]!.partial ?? staged.sample[1]!.draft).toMatchObject({
      sourceAmount: "100.00",
      destinationAmount: "92.00",
    });
  });

  it("asks for a day once where the file has none that can be read", async () => {
    const staged = await stage(qifFile(of("Checking"), payment("Loan", "2026-02-31")));
    expect(staged).toMatchObject({ rowCount: 1, validCount: 0 });
    expect(staged.sample[0]!.issues.map(({ field }) => field)).toContain("date");
    expect(staged.sample[0]!.partial).toMatchObject({ amount: "300.00" });
    expect(
      await stage(qifFile(of("Checking"), payment("Loan", "2026-02-31"), payment())),
    ).toMatchObject({ rowCount: 1, skippedCount: 1 });
  });

  it("comes back from our own export the entry it was", async () => {
    const savings = await account("Savings", { type: "savings" });
    const originals = [
      {
        type: "withdrawal",
        date: "2026-03-02",
        payee: "Harbor Bank",
        fromAccountId: checking,
        amount: "300",
        legs: [
          { accountId: loan, amount: "100", note: "Principal" },
          { categoryName: "Interest", amount: "200" },
        ],
      },
      {
        type: "deposit",
        date: "2026-03-03",
        payee: "Employer",
        toAccountId: checking,
        amount: "1000",
        legs: [
          { categoryName: "Salary", amount: "1050" },
          { accountId: savings, amount: "-50" },
        ],
      },
    ];
    for (const draft of originals) await enter(draft);
    const held = await balances();
    const limits = { maxRows: 1000, maxContentBytes: 1_000_000 };
    const { statementFile: file } = await exportStatementFile(actor, { format: "qif" }, limits);

    // Into the ledger it came from, where each is here already.
    const again = await stage(file, { dateFormat: "MDY" });
    expect(again).toMatchObject({ rowCount: 2, duplicateCount: 2 });
    await expect(commit(...again.stagedIds)).rejects.toMatchObject({ code: "DUPLICATE" });

    const id = randomUUID();
    await getDb()
      .insert(user)
      .values({ id, name: id, email: `${id}@example.com`, emailVerified: true });
    actor = { userId: id, source: "web" };
    const staged = await stage(file, {
      dateFormat: "MDY",
      accountDecisions: ["Checking", "Loan", "Savings"].map((key) => ({
        key,
        action: "create",
        type: "checking",
        currency: "USD",
      })),
    });
    expect(staged).toMatchObject({ rowCount: 2, validCount: 2 });
    await commit(...staged.stagedIds);
    expect(await balances()).toEqual(held);
    const entries = await getDb()
      .select({ id: transactions.id })
      .from(transactions)
      .where(and(eq(transactions.userId, id), isNull(transactions.deletedAt)))
      .orderBy(transactions.date);
    const legs = await Promise.all(
      entries.map(async (entry) => (await getTransaction(actor, entry.id)).legs),
    );
    const there = new Map((await listAccounts(actor)).map((each) => [each.name, each.id]));
    expect(legs).toMatchObject([
      [{ accountId: there.get("Loan"), amount: "100", note: "Principal" }, { amount: "200" }],
      [{ amount: "1050" }, { accountId: there.get("Savings"), amount: "-50" }],
    ]);
  });
});
