import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { reportBuckets, reportNames, type Actor } from "../../src/shared/domain.js";
import { getDb } from "../../src/server/db/client.js";
import { user } from "../../src/server/db/schema.js";
import { getAccountStatement } from "../../src/server/services/account-statement.js";
import {
  createAccount,
  getAccount,
  setAccountArchived,
} from "../../src/server/services/accounts.js";
import { createCategory } from "../../src/server/services/categories.js";
import { canonicalDecimal, decimal } from "../../src/server/services/helpers.js";
import { getReportEntries } from "../../src/server/services/report-entries.js";
import { getAccountRegister, getReport } from "../../src/server/services/reports.js";
import { getSummary } from "../../src/server/services/summary.js";
import {
  createTransaction,
  setTransactionDeleted,
  updateTransaction,
} from "../../src/server/services/transactions.js";
import { scratchDatabase } from "./support/scratch-database.js";

const integration = describe.skipIf(!process.env.TEST_DATABASE_URL);
const database = scratchDatabase("split_part_reports");
const actor: Actor = { userId: "split-part-reports", source: "web" };

/**
 * Reports of a ledger where one entry reaches several accounts: a loan payment
 * that is part principal, a purchase with cash back, pay with a contribution
 * taken out. Worked out by hand, and then held to the rule every report keeps:
 * the figures for any way of dividing the accounts add up to the whole.
 */
const accounts: Record<string, string> = {};
const categories: Record<string, string> = {};
const entries: Record<string, { id: string; version: number }> = {};
const year = { start: "2026-01-01", end: "2026-12-31" };

type Part = { category?: string; account?: string; amount: string };
type Line = { type: string; on: string; date: string; amount: string; legs: Part[] };
const draftOf = (payee: string, { type, on, legs, ...rest }: Line) =>
  ({
    ...rest,
    type,
    payee,
    ...(type === "deposit" ? { toAccountId: accounts[on] } : { fromAccountId: accounts[on] }),
    legs: legs.map(({ category, account, amount }) => ({
      amount,
      ...(category ? { categoryId: categories[category] } : {}),
      ...(account ? { accountId: accounts[account] } : {}),
    })),
  }) as unknown as Parameters<typeof createTransaction>[1];
const record = async (payee: string, line: Line) => {
  const { id, version } = await createTransaction(actor, draftOf(payee, line), randomUUID());
  entries[payee] = { id, version };
};
const change = async (payee: string, line: Line) => {
  const { id, version } = await updateTransaction(actor, entries[payee]!.id, {
    expectedVersion: entries[payee]!.version,
    draft: draftOf(payee, line),
  } as Parameters<typeof updateTransaction>[2]);
  entries[payee] = { id, version };
};

type Report = Awaited<ReturnType<typeof getReport>>;
const run = (query: Record<string, unknown>, includeArchived = false) =>
  getReport(actor, query, includeArchived);
const totals = (report: Report) =>
  Object.fromEntries((report.currencies[0]?.rows ?? []).map((row) => [row.label, row.total]));
/** Every figure of a report by its row, with the rows of nothing left out. */
const added = (reports: readonly Report[]) => {
  const cells = new Map<string, string[]>();
  for (const { currencies } of reports) {
    for (const { currency, rows } of currencies) {
      for (const { key, values } of rows) {
        const at = `${currency} ${key}`;
        cells.set(
          at,
          values.map((value, index) =>
            canonicalDecimal(decimal(cells.get(at)?.[index] ?? "0").plus(value)),
          ),
        );
      }
    }
  }
  return Object.fromEntries(
    [...cells]
      .filter(([, values]) => values.some((value) => value !== "0"))
      .sort(([left], [right]) => left.localeCompare(right)),
  );
};

integration("reports of entries whose parts are on several accounts", () => {
  beforeAll(async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-06-15T12:00:00Z"));
    await database.create();
    await getDb().insert(user).values({
      id: actor.userId,
      name: actor.userId,
      email: "split-part-reports@example.com",
      emailVerified: true,
    });
    for (const [name, type, openingBalance] of [
      ["Checking", "checking", "10000"],
      ["Mortgage", "loan", "-300000"],
      ["Card", "credit_card", "-500"],
      ["Cash", "cash", "0"],
      ["Pension", "investment", "0"],
      // Holds nothing by the day it is archived, so closing it moves nothing.
      ["Old", "checking", "295"],
    ] as const) {
      accounts[name] = (
        await createAccount(actor, {
          name,
          type,
          currency: "USD",
          openingDate: "2026-01-01",
          openingBalance,
        })
      ).id;
    }
    for (const [name, kind] of [
      ["Interest", "expense"],
      ["Escrow", "expense"],
      ["Food", "expense"],
      ["Salary", "income"],
    ] as const) {
      categories[name] = (await createCategory(actor, { name, kind })).id;
    }
    await record("Lender", {
      type: "withdrawal",
      on: "Checking",
      date: "2026-02-01",
      amount: "2296.20",
      legs: [
        { account: "Mortgage", amount: "271.20" },
        { category: "Interest", amount: "1625" },
        { category: "Escrow", amount: "400" },
      ],
    });
    await record("Grocer", {
      type: "withdrawal",
      on: "Checking",
      date: "2026-02-10",
      amount: "120",
      legs: [
        { category: "Food", amount: "80" },
        { account: "Cash", amount: "40" },
      ],
    });
    await record("Employer", {
      type: "deposit",
      on: "Checking",
      date: "2026-03-05",
      amount: "2000",
      legs: [
        { category: "Salary", amount: "2300" },
        { account: "Pension", amount: "-300" },
      ],
    });
    // Nothing in it is spending: two parts of one account and one of another.
    await record("Standing order", {
      type: "withdrawal",
      on: "Checking",
      date: "2026-03-09",
      amount: "130",
      legs: [
        { account: "Card", amount: "50" },
        { account: "Card", amount: "20" },
        { account: "Pension", amount: "60" },
      ],
    });
    await record("Cash advance", {
      type: "deposit",
      on: "Checking",
      date: "2026-04-02",
      amount: "95",
      legs: [
        { account: "Card", amount: "100" },
        { account: "Cash", amount: "-5" },
      ],
    });
    await record("Old shop", {
      type: "withdrawal",
      on: "Old",
      date: "2026-01-20",
      amount: "300",
      legs: [
        { category: "Food", amount: "250" },
        { account: "Cash", amount: "50" },
      ],
    });

    // On an account still in use, with a part on the one archived below: what it
    // spent is still spent.
    await record("Both", {
      type: "withdrawal",
      on: "Checking",
      date: "2026-01-10",
      amount: "12",
      legs: [
        { category: "Food", amount: "7" },
        { account: "Old", amount: "5" },
      ],
    });

    // Written on the account one of its parts is on now, in another month, and
    // for another amount: each account has held it both ways.
    await record("Turned round", {
      type: "withdrawal",
      on: "Checking",
      date: "2026-02-18",
      amount: "25",
      legs: [
        { account: "Cash", amount: "15" },
        { category: "Food", amount: "10" },
      ],
    });
    await change("Turned round", {
      type: "withdrawal",
      on: "Cash",
      date: "2026-03-18",
      amount: "26",
      legs: [
        { account: "Checking", amount: "16" },
        { category: "Food", amount: "10" },
      ],
    });
    await record("Deleted", {
      type: "withdrawal",
      on: "Checking",
      date: "2026-03-01",
      amount: "1896.20",
      legs: [
        { account: "Mortgage", amount: "272.67" },
        { category: "Interest", amount: "1623.53" },
      ],
    });
    await setTransactionDeleted(actor, entries.Deleted!.id, entries.Deleted!.version, true);
    const old = await getAccount(actor, accounts.Old!);
    await setAccountArchived(actor, old.id, old.version, true);
  });
  afterAll(async () => {
    vi.useRealTimers();
    await database.drop();
  });

  it("counts the parts in categories as spending and income, and no others", async () => {
    expect(totals(await run({ report: "categories", ...year }))).toEqual({
      Salary: "2300",
      Interest: "1625",
      Escrow: "400",
      Food: "97",
    });
    expect(totals(await run({ report: "income-expense", ...year }))).toEqual({
      Income: "2300",
      Expenses: "-2122",
    });
    const { currencies } = await getSummary(actor, year);
    expect(currencies[0]).toMatchObject({ deposits: "2300", withdrawals: "2122" });
  });

  it("puts each part of a payment where its money went in a cash flow", async () => {
    const report = await run({ report: "cash-flow", ...year });
    expect(
      Object.fromEntries(report.currencies[0]!.rows.map((row) => [row.key, row.total])),
    ).toEqual({
      opening: "10000",
      // Pay in full, less the interest, the escrow and the food.
      operating: "178",
      // The principal, what was paid off the card, and what was drawn on it.
      financing: "-241.2",
      investing: "-360",
      // Cash back and the rest left one of these accounts for the other. The 50
      // that came out of the archived account and the 5 that went to it have
      // only their one side here.
      internal: "45",
    });
  });

  it("moves with the balances of the accounts it is about", async () => {
    // The whole of a cash flow, archived accounts in it, is what those accounts hold.
    const flow = await run({ report: "cash-flow", ...year }, true);
    const held = await run({ report: "balance-sheet", ...year }, true);
    const cash = held.currencies[0]!.rows.filter((row) => /^(Checking|Cash|Old)$/.test(row.label));
    const sum = (values: readonly string[]) =>
      canonicalDecimal(values.reduce((all, value) => all.plus(value), decimal("0")));
    expect(sum(flow.currencies[0]!.rows.map((row) => row.total))).toBe(
      sum(cash.map((row) => row.total)),
    );
  });

  it("adds any way of dividing the accounts up to the whole, in every report", async () => {
    const all = Object.values(accounts);
    const divided = [
      all.map((id) => [id]),
      [all.slice(0, 2), all.slice(2)],
      [all.slice(0, 1), all.slice(1)],
    ];
    for (const report of reportNames) {
      for (const bucket of reportBuckets) {
        for (const includeArchived of [false, true]) {
          for (const range of [{}, { start: "2026-02-05", end: "2026-03-31" }]) {
            const query = { report, bucket, ...range };
            const whole = await run(query, includeArchived);
            for (const parts of divided) {
              const reports = await Promise.all(
                parts.map((accountIds) => run({ ...query, accountIds }, includeArchived)),
              );
              expect(added(reports), `${report} by ${bucket}, archived ${includeArchived}`).toEqual(
                added([whole]),
              );
            }
          }
        }
      }
    }
  }, 30_000);

  it("totals zero in a trial balance of one account, whichever end it holds", async () => {
    for (const id of Object.values(accounts)) {
      const report = await run({ report: "trial-balance", accountIds: [id] }, true);
      for (const { totals: columns } of report.currencies) {
        expect(columns.every((total) => total === "0")).toBe(true);
      }
    }
    const loan = await run({ report: "trial-balance", accountIds: [accounts.Mortgage] });
    expect(loan.currencies[0]!.rows.map((row) => [row.key === "transfers", row.total])).toEqual(
      expect.arrayContaining([
        [true, "-271.2"],
        [false, "-299728.8"],
      ]),
    );
  });

  it("lists the entries behind a figure under the account that paid them", async () => {
    const { entries: behind } = await getReportEntries(actor, {
      report: "categories",
      row: `expense:${categories.Interest}`,
      ...year,
    });
    expect(behind).toMatchObject([{ payee: "Lender", amount: "1625", accountName: "Checking" }]);
    // The loan's own figures hold no interest: none was paid from it.
    const loan = await getReportEntries(actor, {
      report: "categories",
      accountIds: [accounts.Mortgage],
      ...year,
    });
    expect(loan.entries).toEqual([]);
  });

  it("shows a loan its principal, and says where it came from", async () => {
    const statement = await getAccountStatement(actor, accounts.Mortgage!, year);
    expect(statement).toMatchObject({
      moneyIn: "271.2",
      moneyOut: "0",
      closingBalance: "-299728.8",
    });
    expect(statement.entries.at(-1)).toMatchObject({
      transactionId: entries.Lender!.id,
      payee: "Lender",
      amount: "271.2",
      otherAccount: "Checking",
      categories: [],
      partAccounts: [],
    });
    const paid = await getAccountStatement(actor, accounts.Checking!, year);
    const line = (payee: string) => paid.entries.find((entry) => entry.payee === payee);
    expect(line("Lender")).toMatchObject({
      amount: "-2296.2",
      otherAccount: null,
      categories: ["Interest", "Escrow"],
      partAccounts: [{ accountName: "Mortgage", amount: "271.2" }],
    });
    expect(line("Employer")).toMatchObject({
      amount: "2000",
      categories: ["Salary"],
      partAccounts: [{ accountName: "Pension", amount: "300" }],
    });
    expect(line("Cash advance")).toMatchObject({
      partAccounts: [
        { accountName: "Card", amount: "-100" },
        { accountName: "Cash", amount: "5" },
      ],
    });
    // Two parts on one account are one line on its statement.
    const card = await getAccountStatement(actor, accounts.Card!, year);
    expect(card.entries.map((entry) => entry.amount)).toEqual(["-500", "70", "-100"]);
  });

  it("lists every posting of a part in the account's register", async () => {
    const loan = await getAccountRegister(actor, accounts.Mortgage!, year);
    expect(loan.entries.map(({ amount, adjustment }) => [amount, adjustment ?? null])).toEqual([
      ["-300000", null],
      ["271.2", null],
      ["272.67", null],
      ["-272.67", "reversal"],
    ]);
    expect(loan.closingBalance).toBe("-299728.8");
  });
});
