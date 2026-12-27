import Papa from "papaparse";
import { describe, expect, it } from "vitest";
import { statementCsv, statementSums } from "../src/client/account-statement.js";
import type { AccountStatement, Report, ReportEntry } from "../src/client/api.js";
import { sumMoney } from "../src/client/money.js";
import { reportColumns, reportCsv, reportTables } from "../src/client/report-csv.js";
import { yearSummaries, yearSummaryCsv } from "../src/client/year-summary.js";

/**
 * The files a report downloads, which are what is on the screen: the same rows
 * in the same order, the sums the page drew, and every figure as the exact
 * decimal rather than as the page rounds it.
 */

const read = (csv: string) => {
  const { data, meta, errors } = Papa.parse<Record<string, string>>(csv, { header: true });
  expect(errors).toEqual([]);
  return { headings: meta.fields!, lines: data };
};

const row = (key: string, label: string, values: string[], more: Partial<Row> = {}): Row => ({
  key,
  label,
  kind: "expense",
  archived: false,
  values,
  total: sumMoney(values),
  ...more,
});
type Row = Report["currencies"][number]["rows"][number];

const categories: Report = {
  report: "categories",
  range: { start: "2026-01-01", end: "2026-02-28" },
  asOf: "2026-02-28",
  bucket: "month",
  accumulation: "change",
  includesArchived: false,
  buckets: [
    { start: "2026-01-01", end: "2026-01-31" },
    { start: "2026-02-01", end: "2026-02-28" },
  ],
  currencies: [
    {
      currency: "USD",
      rows: [
        row("expense:rent", "Rent", ["1000.00", "1000.00"]),
        row("expense:food", "=SUM(A1)", ["12.345678901234567891", "-2.50"]),
        row("income:pay", "Pay", ["50.00", "0"], { kind: "income", archived: true }),
      ],
      totals: ["1062.345678901234567891", "997.50"],
    },
    {
      currency: "EUR",
      rows: [row("expense:rent", "Rent", ["5.00", "0"])],
      totals: ["5.00", "0"],
    },
  ],
};

const nothing = new Map<string, string>();

describe("a report's file", () => {
  it("holds every row on the page, in order, each under its own side's sum", () => {
    const { headings, lines } = read(reportCsv(categories, "Category", nothing));
    expect(headings).toEqual(["Currency", "Category", "Jan 1, 2026", "Feb 1, 2026", "Total"]);
    expect(lines.map((line) => [line["Currency"], line["Category"]])).toEqual([
      ["USD", "Rent (expense)"],
      ["USD", "'=SUM(A1) (expense)"],
      ["USD", "Pay (income) (archived)"],
      ["USD", "Total income"],
      ["USD", "Total spending"],
      ["EUR", "Rent (expense)"],
      // Nothing came in in euros, so there is no sum of nothing.
      ["EUR", "Total spending"],
    ]);
    // Both are amounts, and one sum of the two was income plus spending.
    expect(lines[3]).toMatchObject({ "Jan 1, 2026": "50", "Feb 1, 2026": "0", Total: "50" });
    expect(lines[4]).toMatchObject({
      "Jan 1, 2026": "1012.345678901234567891",
      "Feb 1, 2026": "997.5",
      Total: "2009.845678901234567891",
    });
  });

  it("does not say a side twice where the server already named two rows apart", () => {
    const both: Report = {
      ...categories,
      currencies: [
        {
          currency: "USD",
          rows: [
            row("expense:trip", "Trip (expense)", ["5.00", "0"]),
            row("income:trip", "Trip (income)", ["1.00", "0"], { kind: "income" }),
          ],
          totals: ["6.00", "0"],
        },
      ],
    };
    expect(
      read(reportCsv(both, "Category", nothing)).lines.map((line) => line["Category"]),
    ).toEqual(["Trip (expense)", "Trip (income)", "Total income", "Total spending"]);
  });

  it("calls the trial balance's sum the check it is", () => {
    const trial: Report = {
      ...categories,
      report: "trial-balance",
      accumulation: "historical",
      currencies: [categories.currencies[0]!],
    };
    expect(reportTables(trial, nothing)[0]!.footers).toMatchObject([
      { label: "Total, zero when the books are whole" },
    ]);
    // And its rows go by their names: no account is earned or spent.
    expect(read(reportCsv(trial, "Account", nothing)).lines[0]!["Account"]).toBe("Rent");
  });

  it("keeps every decimal place, and leaves a negative figure a number", () => {
    const food = read(reportCsv(categories, "Category", nothing)).lines[1]!;
    expect(food["Jan 1, 2026"]).toBe("12.345678901234567891");
    // An apostrophe here is what a guard over every column would write, and a
    // spreadsheet then leaves the figure out of any sum of the column.
    expect(food["Feb 1, 2026"]).toBe("-2.50");
    expect(food["Total"]).toBe("9.845678901234567891");
  });

  it("leaves out what the page leaves out, and adds the rest up again", () => {
    const { lines } = read(reportCsv(categories, "Category", new Map([["expense:rent", "Rent"]])));
    expect(lines.map((line) => line["Category"])).toEqual([
      "'=SUM(A1) (expense)",
      "Pay (income) (archived)",
      "Total income",
      "Total spending",
    ]);
    expect(lines[3]).toMatchObject({
      "Jan 1, 2026": "12.345678901234567891",
      "Feb 1, 2026": "-2.5",
      Total: "9.845678901234567891",
    });
  });

  it("writes no total for rows that count the same money twice", () => {
    const tags: Report = {
      ...categories,
      report: "tags",
      currencies: [{ ...categories.currencies[0]!, totals: [] }],
    };
    expect(reportTables(tags, nothing)[0]!.footers).toEqual([]);
    expect(read(reportCsv(tags, "Tag", nothing)).lines).toHaveLength(3);
  });

  const compared: Report = {
    ...categories,
    previousBuckets: [
      { start: "2025-01-01", end: "2025-01-31" },
      { start: "2025-02-01", end: "2025-02-28" },
    ],
    currencies: [
      {
        currency: "USD",
        rows: [
          row("expense:rent", "Rent", ["10.00", "20.00"], {
            previousValues: ["1.00", "2.00"],
            previousTotal: "3.00",
          }),
          row("expense:food", "Food", ["100.00", "200.00"], {
            previousValues: ["30.00", "40.00"],
            previousTotal: "70.00",
          }),
        ],
        totals: ["110.00", "220.00"],
        previousTotals: ["31.00", "42.00"],
      },
    ],
  };

  it("sets the year before beside each column, under a heading of its own", () => {
    const { headings, lines } = read(reportCsv(compared, "Category", nothing));
    expect(headings).toEqual([
      "Currency",
      "Category",
      "Jan 1, 2026",
      "Jan 1, 2025 (year before)",
      "Feb 1, 2026",
      "Feb 1, 2025 (year before)",
      "Total",
      "Total (year before)",
    ]);
    expect(Object.values(lines[0]!)).toEqual([
      "USD",
      "Rent (expense)",
      "10.00",
      "1.00",
      "20.00",
      "2.00",
      "30",
      "3.00",
    ]);
    expect(Object.values(lines[2]!).slice(2)).toEqual(["110", "31", "220", "42", "330", "73"]);
  });

  it("adds both years up again without a row the page leaves out", () => {
    const { lines } = read(reportCsv(compared, "Category", new Map([["expense:rent", "Rent"]])));
    expect(Object.values(lines[1]!).slice(2)).toEqual(["100", "30", "200", "40", "300", "70"]);
  });

  /** Two columns under one heading would be one column in the file, with the first gone. */
  it("names no two columns the same, whatever is asked for", () => {
    for (const accumulation of ["change", "historical"] as const) {
      for (const buckets of [compared.buckets, compared.buckets.slice(0, 1)]) {
        const columns = reportColumns({
          ...compared,
          accumulation,
          buckets,
          previousBuckets: compared.previousBuckets!.slice(0, buckets.length),
        });
        const { headings } = read(
          reportCsv({ ...compared, accumulation, buckets }, "Account", nothing),
        );
        expect(columns).toHaveLength(buckets.length * 2 + 2);
        expect(new Set(headings).size).toBe(headings.length);
      }
    }
  });

  it("heads a balance with the day it is the balance on", () => {
    const heads = reportColumns({ ...categories, accumulation: "historical" });
    expect(heads.map((column) => column.heading)).toEqual([
      "Jan 31, 2026",
      "Feb 28, 2026",
      "Closing",
    ]);
  });
});

describe("a year summary", () => {
  const report: Report = {
    ...categories,
    bucket: "none",
    buckets: [{ start: "2025-04-06", end: "2026-04-05" }],
    previousBuckets: [{ start: "2024-04-06", end: "2025-04-05" }],
    currencies: [
      {
        currency: "GBP",
        rows: [
          row("expense:rent", "Rent", ["900.00"], { previousTotal: "800.00" }),
          row("income:pay", "Pay", ["2000.00"], { kind: "income", previousTotal: "1500.00" }),
          row("income:tips", "Tips", ["0.10"], { kind: "income", previousTotal: "0" }),
        ],
        totals: ["2900.10"],
        previousTotals: ["2300.00"],
      },
      {
        currency: "USD",
        rows: [row("expense:rent", "Rent", ["7.00"], { previousTotal: "0" })],
        totals: ["7.00"],
        previousTotals: ["0"],
      },
    ],
  };
  const entry = (of: Partial<ReportEntry>): ReportEntry => ({
    transactionId: "t1",
    legId: null,
    date: "2025-05-01",
    payee: "Landlord",
    description: null,
    accountId: "a1",
    accountName: "Checking",
    row: "expense:rent",
    rowLabel: "Rent",
    currency: "GBP",
    amount: "900.00",
    ...of,
  });

  /**
   * The categories report counts spending as an amount, so adding the two sides
   * up gives the money that moved and not what was left of it. The page's first
   * version did exactly that.
   */
  it("takes spending from income, in each currency and each year", () => {
    const [pounds, dollars] = yearSummaries(report, null);
    expect(pounds!.sides.map(({ title, total, before }) => ({ title, total, before }))).toEqual([
      { title: "Income", total: "2000.1", before: "1500" },
      { title: "Spending", total: "900", before: "800" },
    ]);
    expect(pounds).toMatchObject({ net: "1100.1", before: "700" });
    expect(dollars!.sides.map((side) => side.title)).toEqual(["Spending"]);
    expect(dollars).toMatchObject({ net: "-7", before: "0" });
  });

  it("files each entry under its own category and currency", () => {
    const summaries = yearSummaries(report, [
      entry({}),
      entry({ transactionId: "t2", currency: "USD", amount: "7.00", payee: "Storage" }),
    ]);
    const rent = summaries.map(
      ({ sides }) => sides.find((side) => side.kind === "expense")!.lines[0]!,
    );
    expect(rent.map((line) => line.entries!.map((one) => one.payee))).toEqual([
      ["Landlord"],
      ["Storage"],
    ]);
    // Listed with nothing behind it, which is not the same as not listed.
    expect(summaries[0]!.sides[0]!.lines[0]!.entries).toEqual([]);
  });

  it("downloads the entries only while they are listed", () => {
    const plain = read(
      yearSummaryCsv(yearSummaries(report, null), { listing: false, compared: false }),
    );
    expect(plain.headings).toEqual(["Currency", "Side", "Category", "Amount"]);
    expect(plain.lines.map((line) => [line["Category"], line["Amount"]])).toEqual([
      ["Pay", "2000"],
      ["Tips", "0.1"],
      ["Total income", "2000.1"],
      ["Rent", "900"],
      ["Total spending", "900"],
      ["Income less spending", "1100.1"],
      ["Rent", "7"],
      ["Total spending", "7"],
      ["Income less spending", "-7"],
    ]);

    const listed = read(
      yearSummaryCsv(yearSummaries(report, [entry({ payee: "+44 Lettings" })]), {
        listing: true,
        compared: true,
      }),
    );
    expect(listed.headings).toEqual([
      "Currency",
      "Side",
      "Category",
      "Date",
      "Payee",
      "Description",
      "Account",
      "Amount",
      "Amount (year before)",
    ]);
    expect(listed.lines.find((line) => line["Date"] !== "")).toMatchObject({
      Category: "Rent",
      Date: "2025-05-01",
      Payee: "'+44 Lettings",
      Account: "Checking",
      Amount: "900.00",
      "Amount (year before)": "",
    });
  });
});

describe("an account statement's file", () => {
  const statement: AccountStatement = {
    accountId: "a1",
    accountName: "Checking",
    type: "checking",
    currency: "USD",
    archivedAt: null,
    range: { start: "2026-01-01", end: "2026-01-31" },
    asOf: "2026-01-31",
    openingBalance: "100.00",
    openedWith: "0",
    moneyIn: "50.00",
    moneyOut: "30.00",
    closedOut: "0",
    closingBalance: "120.00",
    entries: [
      {
        transactionId: "t1",
        origin: "transaction",
        date: "2026-01-05",
        payee: "Employer",
        description: "Part-time",
        categories: ["Pay", "Tips"],
        otherAccount: null,
        partAccounts: [],
        amount: "50.00",
        balance: "150.00",
      },
      {
        transactionId: "t2",
        origin: "transaction",
        date: "2026-01-09",
        payee: "Transfer",
        description: null,
        categories: [],
        otherAccount: "Savings",
        partAccounts: [],
        amount: "-30.00",
        balance: "120.00",
      },
    ],
  };

  it("opens with the sums, then a line for each entry with the balance after it", () => {
    const { lines } = read(statementCsv(statement));
    expect(lines.map((line) => [line["Payee"], line["Amount"], line["Balance"]])).toEqual([
      ["Opening balance", "100.00", ""],
      ["Money in", "50.00", ""],
      ["Money out", "30.00", ""],
      ["Closing balance", "120.00", ""],
      ["Employer", "50.00", "150.00"],
      ["Transfer", "-30.00", "120.00"],
    ]);
    expect(lines[4]!["Category or account"]).toBe("Pay, Tips");
    expect(lines[5]!["Category or account"]).toBe("To Savings");
  });

  it("names what an account opened with and what archiving took out, only where they are", () => {
    const labels = (one: AccountStatement) => statementSums(one).map((sum) => sum.label);
    expect(labels(statement)).toEqual([
      "Opening balance",
      "Money in",
      "Money out",
      "Closing balance",
    ]);
    expect(labels({ ...statement, openedWith: "5.00", closedOut: "-125.00" })).toEqual([
      "Opening balance",
      "Opened with",
      "Money in",
      "Money out",
      "Moved out on archiving",
      "Closing balance",
    ]);
  });
});
