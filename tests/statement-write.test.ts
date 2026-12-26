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

const expected = (statements: readonly WrittenStatement[]) =>
  statements
    .flatMap(({ name, lines }) =>
      lines.map(({ date, amount, payee, description }) =>
        JSON.stringify([name, date, number(amount), payee, description]),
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
    ).toEqual(expected(statements));
    // Both halves of every transfer became one row.
    const transfers = demo.entries.filter(
      (entry) => entry.type === "transfer" && !entry.deleted && entry.date <= demo.throughDate,
    );
    expect(rows.filter(({ row }) => row.other_account && row.other_amount)).toHaveLength(
      transfers.length,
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
