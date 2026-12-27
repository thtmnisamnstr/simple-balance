import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { Actor } from "../../src/shared/domain.js";
import { getDb } from "../../src/server/db/client.js";
import { user } from "../../src/server/db/schema.js";
import { createAccount, listAccounts } from "../../src/server/services/accounts.js";
import { createCategory } from "../../src/server/services/categories.js";
import {
  exportTransactionsCsv,
  previewCsvAccounts,
  stageCsv,
} from "../../src/server/services/import-export.js";
import { commitStages, listStages } from "../../src/server/services/staging.js";
import {
  createTransaction,
  getTransaction,
  listTransactions,
} from "../../src/server/services/transactions.js";
import { scratchDatabase } from "./support/scratch-database.js";

const integration = describe.skipIf(!process.env.TEST_DATABASE_URL);
const database = scratchDatabase("split_part_csv");

/** A split with parts in other accounts, out to a CSV and back into another ledger. */
let from: Actor;
let to: Actor;
let checking: string;

const person = async (): Promise<Actor> => {
  const id = randomUUID();
  await getDb()
    .insert(user)
    .values({ id, name: id, email: `${id}@example.com`, emailVerified: true });
  return { userId: id, source: "web" };
};
const account = async (who: Actor, name: string, type: string, currency = "USD") =>
  (
    await createAccount(who, {
      name,
      type,
      currency,
      openingDate: "2026-01-01",
      openingBalance: "0",
    } as Parameters<typeof createAccount>[1])
  ).id;
const enter = (draft: Record<string, unknown>) =>
  createTransaction(
    from,
    draft as unknown as Parameters<typeof createTransaction>[1],
    randomUUID(),
  );
const file = async (query: Record<string, unknown> = {}) =>
  (await exportTransactionsCsv(from, query)).csv;
const stage = (csv: string, extra: Record<string, unknown> = {}) =>
  stageCsv(to, {
    csv,
    fileName: "export.csv",
    accountColumn: "account_name",
    idempotencyKey: randomUUID(),
    ...extra,
  }) as Promise<{
    stagedIds: string[];
    skippedCount: number;
    invalidCount: number;
    sample: { draft: { legs?: unknown[] } | null; partial?: { legs?: unknown[] } }[];
    referenceResolution: { accounts: { inputName: string; rowCount: number }[] };
  }>;
const queue = async () => (await listStages(to, { limit: 50 })).items;
const commitAll = async () => {
  const rows = await queue();
  await commitStages(to, {
    stagedIds: rows.map((row) => row.id),
    expectedVersions: Object.fromEntries(rows.map((row) => [row.id, row.version])),
    idempotencyKey: randomUUID(),
  });
};
const balances = async (who: Actor) =>
  Object.fromEntries((await listAccounts(who)).map((row) => [row.name, row.balance]));

integration("a split with a part in another account, in a CSV", () => {
  beforeAll(database.create);
  afterAll(database.drop);
  beforeEach(async () => {
    from = await person();
    to = await person();
    checking = await account(from, "Checking", "checking");
    const mortgage = await account(from, "Mortgage", "loan");
    const pension = await account(from, "Pension", "investment");
    const interest = (await createCategory(from, { name: "Interest", kind: "expense" })).id;
    const salary = (await createCategory(from, { name: "Salary", kind: "income" })).id;
    await enter({
      type: "withdrawal",
      date: "2026-03-01",
      payee: "Home Loan Servicing",
      fromAccountId: checking,
      amount: "1896.20",
      legs: [
        {
          accountId: mortgage,
          amount: "271.20",
          note: "Principal",
          externalId: "LOAN-1",
          tagNames: ["Home"],
        },
        { categoryId: interest, amount: "1625.00" },
      ],
    });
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

  it("comes back a balance adjustment where it was one, split or not", async () => {
    await account(from, "Savings", "savings");
    const here = Object.fromEntries((await listAccounts(from)).map(({ name, id }) => [name, id]));
    const adjusting = { type: "withdrawal", payee: "Balance adjustment", fromAccountId: checking };
    await enter({ ...adjusting, date: "2026-03-30", amount: "7", adjustment: true });
    await enter({
      ...adjusting,
      date: "2026-03-31",
      amount: "12",
      adjustment: true,
      legs: [{ accountId: here.Savings, amount: "8" }, { amount: "4" }],
    });
    await enter({
      ...adjusting,
      date: "2026-03-29",
      amount: "12",
      legs: [
        { accountId: here.Savings, amount: "8" },
        { accountId: here.Mortgage, amount: "4" },
      ],
    });
    for (const [name, type] of [
      ["Checking", "checking"],
      ["Mortgage", "loan"],
      ["Pension", "investment"],
      ["Savings", "savings"],
    ] as const) {
      await account(to, name, type);
    }
    await stage(await file());
    await commitAll();
    expect(await balances(to)).toEqual(await balances(from));
    const { items } = await listTransactions(to, { limit: 50 });
    expect(
      items
        .filter(({ payee }) => payee === "Balance adjustment")
        .map(({ date, adjustment, legs }) => [date, adjustment, legs.length])
        .sort(),
    ).toEqual([
      ["2026-03-29", false, 2],
      ["2026-03-30", true, 0],
      ["2026-03-31", true, 2],
    ]);
  });

  it("comes back whole into another ledger with accounts of those names", async () => {
    await account(to, "Checking", "checking");
    await account(to, "Mortgage", "loan");
    await account(to, "Pension", "investment");
    const csv = await file();
    const preview = await previewCsvAccounts(to, { csv });
    expect(preview.accounts).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ inputName: "Checking", rowCount: 2, resolution: "existing" }),
        expect.objectContaining({ inputName: "Mortgage", rowCount: 1, resolution: "existing" }),
        expect.objectContaining({ inputName: "Pension", rowCount: 1, resolution: "existing" }),
      ]),
    );
    expect(await stage(csv)).toMatchObject({ invalidCount: 0, skippedCount: 0 });
    await commitAll();
    expect(await balances(to)).toEqual(await balances(from));
    expect(await balances(to)).toMatchObject({ Mortgage: "271.2", Pension: "300" });
    const { items } = await listTransactions(to, { search: "Home Loan" });
    const { legs } = await getTransaction(to, items[0]!.id);
    expect(legs[0]).toMatchObject({
      amount: "271.2",
      note: "Principal",
      externalId: "LOAN-1",
      account: { name: "Mortgage" },
      tags: [{ name: "Home" }],
    });
    // And out again the same, but for what is a ledger's own.
    const again = (await exportTransactionsCsv(to, {})).csv;
    const parts = (text: string) =>
      [...text.matchAll(/""accountName"":""(\w+)""[^}]*/g)].map(String);
    expect(parts(again)).toEqual(parts(csv));
    expect(parts(again)).toHaveLength(2);
  });

  it("asks about an account only a part names, and opens it on the day of that part", async () => {
    await account(to, "Checking", "checking");
    await account(to, "Pension", "investment");
    const csv = await file();
    await expect(stage(csv)).rejects.toThrow(/Decide what to do about "Mortgage"/);
    const accountDecisions = [{ key: "Mortgage", action: "create", type: "loan" }];
    const dry = await stage(csv, { accountDecisions, dryRun: true });
    // The name of an account it would open, and never an id nothing answers to.
    expect(JSON.stringify(dry.sample)).toContain('"accountName":"Mortgage"');
    await stage(csv, { accountDecisions });
    expect((await listAccounts(to)).find(({ name }) => name === "Mortgage")).toMatchObject({
      type: "loan",
      openingDate: "2026-03-01",
    });
    await commitAll();
    expect(await balances(to)).toMatchObject({ Mortgage: "271.2" });
  });

  it("leaves a part whose account nobody chose for review, and commits it as nothing else", async () => {
    await account(to, "Checking", "checking");
    await account(to, "Pension", "investment");
    await stage(await file(), {
      accountDecisions: [{ key: "Mortgage", action: "leave_staged" }],
    });
    const row = (await queue()).find(({ draft }) => JSON.stringify(draft).includes("Home Loan"))!;
    expect(row).toMatchObject({
      draft: { legs: [{ accountId: "", amount: "271.2" }, { amount: "1625" }] },
      validationIssues: [
        { field: "legs.0.accountId", message: expect.stringMatching(/"Mortgage"/) },
      ],
    });
    await expect(
      commitStages(to, {
        stagedIds: [row.id],
        expectedVersions: { [row.id]: row.version },
        idempotencyKey: randomUUID(),
      }),
    ).rejects.toThrow();
    expect(await balances(to)).toMatchObject({ Checking: "0" });
  });

  it("does the same where the import puts every row in one account", async () => {
    const defaultAccountId = await account(to, "Checking", "checking");
    await stage(await file(), { accountColumn: undefined, defaultAccountId });
    for (const row of await queue()) {
      expect(row.validationIssues).toEqual([
        {
          field: expect.stringMatching(/^legs\.\d\.accountId$/),
          message: expect.stringMatching(/put every row in one account/),
        },
      ]);
    }
  });

  it("arrives once from the files of both accounts it touches", async () => {
    await account(to, "Checking", "checking");
    await account(to, "Mortgage", "loan");
    await account(to, "Pension", "investment");
    const mortgage = (await listAccounts(from)).find(({ name }) => name === "Mortgage")!.id;
    await stage(await file({ accountId: checking }));
    expect(await stage(await file({ accountId: mortgage }))).toMatchObject({
      skippedCount: 1,
      stagedIds: [],
    });
    expect(await queue()).toHaveLength(2);
  });

  it("counts a row once for an account two of its parts are in", async () => {
    const loan = await account(from, "Car loan", "loan");
    await enter({
      type: "withdrawal",
      date: "2026-03-09",
      payee: "Car Finance",
      fromAccountId: checking,
      amount: "400.00",
      legs: [
        { accountId: loan, amount: "300.00" },
        { accountId: loan, amount: "100.00", note: "Extra" },
      ],
    });
    const { accounts } = await previewCsvAccounts(to, { csv: await file({ accountId: loan }) });
    expect(accounts.map(({ inputName, rowCount }) => [inputName, rowCount])).toEqual([
      ["Checking", 1],
      ["Car loan", 1],
    ]);
  });

  it("refuses the part an account in another currency is chosen for", async () => {
    await account(to, "Checking", "checking");
    await account(to, "Pension", "investment");
    const id = await account(to, "Euros", "loan", "EUR");
    await expect(
      stage(await file(), { accountDecisions: [{ key: "Mortgage", action: "match", id }] }),
    ).rejects.toThrow(/in EUR and the file has "Mortgage" in USD/);
  });
});
