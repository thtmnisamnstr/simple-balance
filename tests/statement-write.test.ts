import { readFileSync } from "node:fs";
import { Decimal } from "decimal.js";
import { describe, expect, it } from "vitest";
import { parseLedgerFileText, type LedgerFile } from "../src/shared/ledger-file.js";
import {
  detectStatementFormat,
  statementFormats,
  type StatementFormat,
  type StatementRow,
} from "../src/shared/statement-file.js";
import { interpretStatement } from "../src/server/statement-rows.js";
import { readStatement } from "../src/server/statement-worker.js";
import {
  cannotHold,
  statementsOf,
  writeCamt,
  writeOfx,
  writeQif,
  type WrittenStatement,
} from "../src/server/statement-write.js";

const demo = (() => {
  const read = parseLedgerFileText(
    readFileSync(new URL("../scripts/demo-ledger/demo-ledger.json", import.meta.url), "utf8"),
  );
  if (!read.ok) throw new Error("The demo ledger did not parse");
  return read.file;
})();

const AT = "2026-12-24T10:00:00.000Z";
const write = (format: StatementFormat, file: LedgerFile) => {
  const { statements, categories } = statementsOf(file);
  if (format === "qif") return writeQif(statements, categories, "MDY");
  if (format === "camt053") return writeCamt(statements, AT);
  return writeOfx(statements, AT, format === "qfx" ? "3000" : undefined);
};
const read = (format: StatementFormat, text: string) =>
  interpretStatement(readStatement({ text, format, maxLines: 100_000 }), format);

const number = (amount: string) => new Decimal(amount).toFixed();

/** Every line each account shows, whichever half of a transfer it was read from. */
const linesOf = (rows: readonly StatementRow[], words: (row: StatementRow) => unknown[]) =>
  rows
    .flatMap((row) => [
      ...(row.amount ? [[row.account, row.date, number(row.amount), ...words(row)]] : []),
      ...(row.other_amount
        ? [[row.other_account, row.date, number(row.other_amount), ...words(row)]]
        : []),
    ])
    .map((line) => JSON.stringify(line))
    .sort();

const wordsOf = ({ payee, description }: StatementRow) => [payee, description ?? ""];

type WrittenLine = WrittenStatement["lines"][number];

/**
 * A line as the entries it is read back as. A QIF split with a part in another
 * account is a transfer for that part, and an entry each way for the rest.
 */
const entriesOf = (line: WrittenLine, format: StatementFormat) => {
  const { splits, amount, description } = line;
  if (format !== "qif" || !splits.some(({ other }) => other)) return [{ amount, description }];
  const said = (part: (typeof splits)[number]) => ({
    amount: part.amount,
    description: part.note || description,
  });
  const filed = [false, true].flatMap((out) => {
    const group = splits.filter((part) => !part.other && part.amount.startsWith("-") === out);
    if (group.length < 2) return group.map(said);
    return [{ amount: Decimal.sum(...group.map((part) => part.amount)).toFixed(), description }];
  });
  return [...filed, ...splits.filter(({ other }) => other).map(said)];
};

const expected = (statements: readonly WrittenStatement[], format: StatementFormat) =>
  statements
    .flatMap(({ name, lines }) =>
      lines.flatMap((line) =>
        entriesOf(line, format).map(({ amount, description }) =>
          JSON.stringify([name, line.date, number(amount), line.payee, description]),
        ),
      ),
    )
    .sort();

describe("a statement file of our own", () => {
  it.each(statementFormats)("reads back to the lines it was written from, as %s", (format) => {
    const text = write(format, demo);
    expect(detectStatementFormat(text)).toBe(format);
    const { rows, openings } = read(format, text);
    const { statements } = statementsOf(demo);
    expect(rows.flatMap(({ problems }) => problems)).toEqual([]);
    expect(
      linesOf(
        // A split comes back with its words on its parts.
        rows.map(({ row }) => row),
        wordsOf,
      ),
    ).toEqual(expected(statements, format));
    // Both halves of every transfer became one row.
    const transfers = demo.entries.filter(
      (entry) => entry.type === "transfer" && !entry.deleted && entry.date <= demo.throughDate,
    );
    const parts = statements.flatMap(({ lines }) =>
      lines.flatMap(({ splits }) => splits.filter(({ other }) => other)),
    );
    if (format === "qif") expect(parts.length).toBeGreaterThan(0);
    expect(rows.filter(({ row }) => row.other_account && row.other_amount)).toHaveLength(
      transfers.length + (format === "qif" ? parts.length : 0),
    );
    expect(openings.size).toBe(statements.length);
    for (const { name, opening } of statements) {
      const { date, amount } = openings.get(name.toLowerCase())!;
      expect([date, number(amount)]).toEqual([opening.date, number(opening.amount)]);
    }
  });

  it("comes to what each account holds", () => {
    const { statements } = statementsOf(demo);
    const held = new Map(
      demo.accounts.flatMap((account) =>
        account.detail === "full" && account.archivedAt === null
          ? [[account.name, account.balance] as const]
          : [],
      ),
    );
    expect(held.size).toBeGreaterThan(5);
    for (const [name, balance] of held) {
      const { closing } = statements.find((each) => each.name === name)!;
      expect(number(closing.amount), name).toBe(number(balance!));
    }
  });

  it("carries categories and splits in a QIF, and gives a line one id elsewhere", () => {
    const { rows } = read("qif", write("qif", demo));
    const split = demo.entries.find((entry) => entry.type === "withdrawal" && entry.legs)!;
    const row = rows.find(({ row }) => row.split && row.date === split.date)!.row;
    const names = new Map(demo.categories.map(({ key, name }) => [key, name]));
    expect(JSON.parse(row.split!)).toEqual(
      (split as { legs: { category?: string; amount: string; note?: string }[] }).legs.map(
        (leg) => ({
          category: names.get(leg.category!) ?? "",
          amount: expect.stringMatching(new RegExp(`^-${leg.amount.replace(".", "\\.")}0*$`)),
          note: leg.note ?? "",
        }),
      ),
    );
    for (const format of ["ofx", "camt053"] as const) {
      const ids = read(format, write(format, demo)).rows.map(({ row }) => row.bank_reference);
      expect(new Set(ids).size).toBe(ids.length);
      expect(ids.every((id) => id && id.length <= 32)).toBe(true);
    }
  });
});

const account = (name: string, more: object = {}) => ({
  key: name,
  name,
  detail: "full" as const,
  type: "checking" as const,
  currency: "USD",
  openingDate: "2026-01-01",
  openingBalance: "100",
  institution: null,
  notes: null,
  inBudget: true,
  archivedAt: null,
  inUse: true,
  carriedForward: null,
  ...more,
});
const LONG = "Household joint checking [shared] / everyday";
const PAYEE = `Smith & Sons <Plumbing> ${"x".repeat(130)}`;
const id = (digit: number) => `0000000${digit}-0000-4000-8000-000000000000`;
const small = (accounts: object[], entries: object[]): LedgerFile =>
  ({ ...demo, throughDate: "2026-03-31", accounts, categories: [], entries }) as LedgerFile;

describe("a split with a part in another account", () => {
  const loan = { type: "loan", openingBalance: "-300000" };
  /** One bank's reference for the first, and none for the parts that share a statement. */
  const paid = small(
    [
      account("Checking"),
      account("Mortgage", loan),
      account("Pension", { type: "investment", openingBalance: "0" }),
    ],
    [
      {
        id: id(1),
        type: "withdrawal",
        date: "2026-03-01",
        from: "Checking",
        amount: "1996.20",
        payee: "Home Loan Servicing",
        description: "March",
        notes: "Check 1012",
        legs: [
          { account: "Mortgage", amount: "271.20", externalId: "LOAN-0042" },
          { category: "Interest", amount: "1625.00" },
          { account: "Mortgage", amount: "100.00", note: "Extra" },
        ],
      },
      {
        id: id(2),
        type: "deposit",
        date: "2026-03-05",
        to: "Checking",
        amount: "2000",
        payee: "Employer",
        legs: [
          { category: "Salary", amount: "2300" },
          { account: "Pension", amount: "-300" },
        ],
      },
    ],
  );
  const file = {
    ...paid,
    categories: [
      { key: "Interest", name: "Interest", detail: "full", kind: "expense" },
      { key: "Salary", name: "Salary", detail: "full", kind: "income" },
    ],
  } as LedgerFile;
  const closing = [
    ["Checking", "103.8"],
    ["Mortgage", "-299628.8"],
    ["Pension", "300"],
  ];

  it("is on each account's statement as what it did there", () => {
    const { statements } = statementsOf(file);
    expect(statements.map(({ name, closing }) => [name, closing.amount])).toEqual(closing);
    expect(statements[1]!.lines).toEqual([
      expect.objectContaining({
        amount: "271.20",
        payee: "Home Loan Servicing",
        description: "March",
        check: null,
        reference: "LOAN-0042",
      }),
      expect.objectContaining({
        amount: "100.00",
        description: "Extra",
        reference: "0000000100004000800000000000-2",
      }),
    ]);
  });

  it("is a transfer inside a split in a QIF", () => {
    const text = write("qif", file);
    expect(text).toContain(
      ["L[Mortgage]", "S[Mortgage]", "$-271.20", "SInterest", "$-1625.00", "S[Mortgage]"].join(
        "\r\n",
      ),
    );
    expect(text).toContain(["PHome Loan Servicing", "MExtra", "L[Checking]", "^"].join("\r\n"));
    // Alone, the loan's file still names the account it was paid from.
    const alone = {
      ...file,
      accounts: file.accounts.map((each) =>
        each.name === "Mortgage" ? each : { ...each, detail: "reference" },
      ),
    } as LedgerFile;
    expect(write("qif", alone)).toContain("L[Checking]");
    expect(write("qif", alone)).not.toContain("SInterest");
    // Two names QIF writes alike are told apart on a part as they are on a line.
    const alike = small(
      [account("House [1]"), ...["Loan/1", "Loan-1"].map((name) => account(name, loan))],
      [
        {
          id: id(3),
          type: "withdrawal",
          date: "2026-03-01",
          from: "House [1]",
          amount: "3",
          payee: "Bank",
          legs: [
            { account: "Loan/1", amount: "1" },
            { account: "Loan-1", amount: "2" },
          ],
        },
      ],
    );
    alike.accounts = alike.accounts.map((each, index) =>
      index ? ({ ...each, detail: "reference" } as typeof each) : each,
    );
    expect(write("qif", alike).match(/^S.*$/gm)).toEqual(["S[Loan-1]", "S[Loan-1 2]"]);
  });

  /**
   * The formats with no splits write the whole payment on the account it left,
   * so a loan's line that named that account read back as a transfer, and took
   * the same 271.20 out of it twice.
   */
  it.each(statementFormats)("moves each account by the same once read back, as %s", (format) => {
    const { rows } = read(format, write(format, file));
    expect(rows.flatMap(({ problems }) => problems)).toEqual([]);
    const moved = new Map<string, Decimal>();
    for (const { row } of rows) {
      for (const [name, amount] of [
        [row.account, row.amount],
        [row.other_account, row.other_amount ?? new Decimal(row.amount!).negated().toFixed()],
      ]) {
        if (name) moved.set(name, new Decimal(amount!).plus(moved.get(name) ?? 0));
      }
    }
    const opened = new Map(statementsOf(file).statements.map((each) => [each.name, each.opening]));
    expect(
      closing.map(([name]) => [name, moved.get(name!)!.plus(opened.get(name!)!.amount).toFixed()]),
    ).toEqual(closing);
    if (format === "qif") return;
    const references = rows.map(({ row }) => row.bank_reference);
    expect(new Set(references).size).toBe(5);
    expect(references.every((each) => each!.length <= 32)).toBe(true);
  });
});

describe("what a format has no room for", () => {
  const awkward = small(
    [account(LONG), account(`${LONG} two`)],
    [
      {
        id: id(1),
        type: "withdrawal",
        date: "2026-02-03",
        from: LONG,
        amount: "12.345",
        payee: PAYEE,
        description: "Burst pipe — 50% now",
        notes: "Check 1012",
      },
      {
        id: id(2),
        type: "transfer",
        date: "2026-02-04",
        from: LONG,
        to: `${LONG} two`,
        sourceAmount: "5",
        destinationAmount: "5",
        payee: "Move",
      },
      {
        id: id(3),
        type: "deposit",
        date: "2026-02-05",
        to: LONG,
        amount: "1",
        payee: "Gone",
        deleted: true,
      },
      { id: id(4), type: "deposit", date: "2026-04-05", to: LONG, amount: "1", payee: "Later" },
    ],
  );

  it.each(statementFormats)("still reads back whole, as %s", (format) => {
    const { rows } = read(format, write(format, awkward));
    expect(rows.map(({ row, problems }) => [row, problems])).toEqual([
      [
        expect.objectContaining({
          account: LONG,
          date: "2026-02-03",
          amount: "-12.3450",
          payee: PAYEE,
          description: "Burst pipe — 50% now",
          notes: "Check 1012",
        }),
        [],
      ],
      [
        expect.objectContaining({
          account: LONG,
          other_account: `${LONG} two`,
          amount: "-5.00",
          other_amount: "5.00",
        }),
        [],
      ],
    ]);
  });

  /**
   * A payee longer than camt.053's name for one was cut at the first dash after
   * that, so what followed went to the description. And a description that says
   * what the payee does was taken for a bank repeating itself.
   */
  it.each(["ofx", "qfx", "camt053"] as const)(
    "tells the payee from the description, as %s",
    (format) => {
      const dashed = `${"Long name ".repeat(14)}Ltd - branch 4`;
      const words = [
        { payee: dashed, description: "Deposit - half" },
        { payee: dashed },
        { payee: "Rent", description: "Rent" },
        { payee: "Rent - May", description: "May" },
      ];
      const file = small(
        [account("Everyday")],
        words.map((said, index) => ({
          id: id(index + 1),
          type: "withdrawal",
          date: `2026-02-0${index + 1}`,
          from: "Everyday",
          amount: "5",
          ...said,
        })),
      );
      expect(dashed.length).toBeGreaterThan(140);
      expect(
        read(format, write(format, file)).rows.map(({ row: { payee, description } }) => ({
          payee,
          ...(description === undefined ? {} : { description }),
        })),
      ).toEqual(words);
    },
  );

  it("keeps an OFX inside the lengths other programs hold it to", () => {
    const text = write("ofx", awkward);
    const values = (tag: string) =>
      [...text.matchAll(new RegExp(`<${tag}>(.*)`, "g"))].map(([, value]) =>
        value!.replaceAll("&lt;", "<").replaceAll("&gt;", ">").replaceAll("&amp;", "&").trim(),
      );
    expect(Math.max(...values("NAME").map((value) => value.length))).toBeLessThanOrEqual(32);
    expect(Math.max(...values("ACCTID").map((value) => value.length))).toBeLessThanOrEqual(22);
    expect(new Set(values("ACCTID")).size).toBe(2);
    expect(text).toContain("ENCODING:UTF-8\r\nCHARSET:NONE");
    // Nothing in a value may be taken for a tag.
    expect(text).not.toMatch(/<Plumbing>|& Sons/);
  });

  it("opens at what the account held when the range starts partway", () => {
    const { statements } = statementsOf(
      small(
        [
          account("Old", { carriedForward: { date: "2026-02-01", amount: "140" } }),
          account("New", {
            openingDate: "2026-02-01",
            carriedForward: { date: "2026-02-01", amount: "7" },
          }),
          account("Unopened", { openingDate: "2026-05-01" }),
        ],
        [{ id: id(1), type: "deposit", date: "2026-02-03", to: "Old", amount: "2", payee: "A" }],
      ),
    );
    expect(statements.map(({ name, opening, closing }) => [name, opening, closing.amount])).toEqual(
      [
        ["Old", { date: "2026-02-01", amount: "140" }, "142"],
        ["New", { date: "2026-02-01", amount: "107" }, "107"],
      ],
    );
  });

  it("refuses what OFX and camt.053 would change, and QIF takes it", () => {
    const [coin, precise] = statementsOf(
      small(
        [
          account("Wallet", { currency: "USDC" }),
          account("Precise", { openingBalance: "0.123456789" }),
        ],
        [],
      ),
    ).statements as [WrittenStatement, WrittenStatement];
    expect(cannotHold("ofx", coin)).toMatch(/^Wallet is in USDC, and OFX names a currency with/);
    expect(cannotHold("camt053", precise)).toMatch(/^Precise has an amount with more digits/);
    expect(cannotHold("ofx", precise)).toBeNull();
    expect(cannotHold("qif", coin)).toBeNull();
  });

  it("starts a one-account QIF the way every program reads, and names a bank only when told", () => {
    const one = small([account("Checking")], []);
    expect(write("qif", one)).toMatch(
      /^!Type:Bank\r\nD01\/01\/2026\r\nT100\.00\r\nCX\r\nPOpening Balance\r\nL\[Checking\]\r\n\^\r\n$/,
    );
    expect(write("ofx", one)).not.toContain("INTU.BID");
    expect(write("qfx", one)).toContain("<INTU.BID>3000");
  });
});
