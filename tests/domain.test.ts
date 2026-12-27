import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { staleVersion } from "../src/server/services/errors.js";
import {
  compareCurrencies,
  decimalStringSchema,
  accountCreateSchema,
  bulkDeleteStageSchema,
  budgetReportQuerySchema,
  bulkTransactionEditSchema,
  commitStageSchema,
  isoDateSchema,
  listQuerySchema,
  resolveEntrySide,
  reversesEntry,
  stageCreateSchema,
  transactionDraftSchema,
} from "../src/shared/domain.js";
import {
  CSV_MEDIA_TYPE,
  csvFileLine,
  neutralizeSpreadsheetFormula,
  normalizeCsvRows,
  restoreNeutralizedCell,
  rowsToCsv,
} from "../src/shared/csv.js";
import { previewCsvFile } from "../src/server/csv-parse.js";
import { parseLocalizedAmount } from "../src/shared/amounts.js";
import { rangeForPreset } from "../src/client/date-range.js";
import {
  currencyOptionLabel,
  currencyOptions,
  timezoneOptionLabel,
} from "../src/client/select-options.js";

const accountId = "11111111-1111-4111-8111-111111111111";

describe("boundary schemas", () => {
  it("accepts money only as decimal strings", () => {
    expect(decimalStringSchema.safeParse("123456789.0123").success).toBe(true);
    expect(decimalStringSchema.safeParse(12.34).success).toBe(false);
    expect(decimalStringSchema.safeParse("01.00").success).toBe(false);
  });

  it("enforces the PostgreSQL numeric(44,18) storage boundary", () => {
    expect(
      decimalStringSchema.safeParse("99999999999999999999999999.999999999999999999").success,
    ).toBe(true);
    expect(
      decimalStringSchema.safeParse("-99999999999999999999999999.999999999999999999").success,
    ).toBe(true);
    expect(
      decimalStringSchema.safeParse("100000000000000000000000000.000000000000000000").success,
    ).toBe(false);
    expect(decimalStringSchema.safeParse("0.123456789012345678").success).toBe(true);
    expect(decimalStringSchema.safeParse("0.1234567890123456789").success).toBe(false);
  });

  it("accepts crypto wallet accounts and common crypto asset symbols", () => {
    expect(
      accountCreateSchema.safeParse({
        name: "Cold wallet",
        type: "crypto_wallet",
        currency: "USDT",
        openingDate: "2026-07-30",
        openingBalance: "0.000000000000000001",
      }).success,
    ).toBe(true);
    expect(currencyOptions("USD")).toEqual(
      expect.arrayContaining(["BTC", "ETH", "SOL", "USDC", "USDT"]),
    );
    expect(currencyOptionLabel("USDT")).toBe("Tether (USDT)");
    // The place and its offset, and no abbreviation between them: for most of
    // the world that is "GMT+3", which the offset says again, and on a phone it
    // took the room and the offset was what got cut.
    expect(timezoneOptionLabel("America/Los_Angeles")).toMatch(
      /^America \/ Los Angeles \(UTC-0[78]:00\)$/,
    );
  });

  it("rejects impossible calendar dates", () => {
    expect(isoDateSchema.safeParse("2024-02-29").success).toBe(true);
    expect(isoDateSchema.safeParse("2025-02-29").success).toBe(false);
  });

  it("requires positive human-facing transaction amounts", () => {
    const parsed = transactionDraftSchema.safeParse({
      type: "withdrawal",
      date: "2026-07-30",
      payee: "Lunch counter",
      description: "Lunch",
      fromAccountId: accountId,
      amount: "-12.50",
    });
    expect(parsed.success).toBe(false);
  });

  it("requires a payee and permits an omitted description", () => {
    expect(
      transactionDraftSchema.safeParse({
        type: "deposit",
        date: "2026-07-30",
        payee: "Employer",
        toAccountId: accountId,
        amount: "100",
      }).success,
    ).toBe(true);
    expect(
      transactionDraftSchema.safeParse({
        type: "deposit",
        date: "2026-07-30",
        description: "Salary",
        toAccountId: accountId,
        amount: "100",
      }).success,
    ).toBe(false);
  });

  it("keeps incomplete drafts in staging for later correction", () => {
    const parsed = stageCreateSchema.parse({
      idempotencyKey: "stage-incomplete-draft",
      draft: {
        type: "withdrawal",
        date: "not-yet-fixed",
        description: "",
        amount: "unknown",
      },
    });
    expect(parsed.draft).toMatchObject({
      type: "withdrawal",
      date: "not-yet-fixed",
      amount: "unknown",
    });
  });

  it("parses query booleans only from booleans or literal true and false strings", () => {
    expect(listQuerySchema.parse({ includeDeleted: true }).includeDeleted).toBe(true);
    expect(listQuerySchema.parse({ includeDeleted: false }).includeDeleted).toBe(false);
    expect(listQuerySchema.parse({ includeDeleted: "true" }).includeDeleted).toBe(true);
    expect(listQuerySchema.parse({ includeDeleted: "false" }).includeDeleted).toBe(false);
    expect(listQuerySchema.parse({}).includeDeleted).toBe(false);
    expect(listQuerySchema.safeParse({ includeDeleted: "1" }).success).toBe(false);
    expect(listQuerySchema.safeParse({ includeDeleted: "yes" }).success).toBe(false);
    expect(listQuerySchema.safeParse({ includeDeleted: "" }).success).toBe(false);
  });

  it("strictly validates explicit and snapshot-protected bulk transaction edits", () => {
    const explicit = bulkTransactionEditSchema.parse({
      selection: {
        mode: "ids",
        items: [{ id: accountId, expectedVersion: 1 }],
      },
      patch: { payee: "Updated payee", notes: "" },
      idempotencyKey: "bulk-domain-explicit",
    });
    expect(explicit).toMatchObject({
      allowDuplicates: false,
      dryRun: false,
      patch: { payee: "Updated payee", notes: null },
    });
    expect(explicit.patch).not.toHaveProperty("description");

    expect(
      bulkTransactionEditSchema.safeParse({
        selection: {
          mode: "filter",
          filter: { start: "2026-07-01", includeDeleted: false },
          excludedIds: [],
          expectedCount: 2,
          expectedFingerprint: "a".repeat(64),
        },
        patch: { categoryId: null, description: null },
        idempotencyKey: "bulk-domain-filter",
        dryRun: true,
      }).success,
    ).toBe(true);
    expect(
      bulkTransactionEditSchema.safeParse({
        selection: {
          mode: "filter",
          filter: { limit: 50 },
          excludedIds: [],
        },
        patch: {},
        idempotencyKey: "bulk-domain-invalid",
      }).success,
    ).toBe(false);
  });

  /**
   * The staged selection encodes its versions as a map beside the ids rather
   * than as a list of pairs, which leaves `expectedVersion` a plausible thing
   * to type. MCP refuses it by name at the tool boundary; HTTP drops it and
   * reads the request as one naming no versions at all, which then fails the
   * version check with a worse sentence.
   *
   * That asymmetry is a real defect and is deliberately still here. Closing the
   * shared schema would refuse a body an existing caller may be sending, and a
   * release does not take something away from a client that had it — see
   * `AGENTS.md`. This pins the two halves as they are, so the day somebody
   * closes it they do it on purpose and in a release that says so.
   */
  it("keeps the shared staged selections open, and strict only at the tool boundary", () => {
    const selection = {
      stagedIds: [accountId],
      expectedVersions: { [accountId]: 1 },
    };
    expect(commitStageSchema.safeParse({ ...selection, idempotencyKey: "commit-1" }).success).toBe(
      true,
    );
    expect(bulkDeleteStageSchema.safeParse(selection).success).toBe(true);

    // The shared schema drops it, as it did before.
    expect(
      commitStageSchema.safeParse({
        ...selection,
        idempotencyKey: "commit-2",
        expectedVersion: 1,
      }).success,
    ).toBe(true);
    expect(bulkDeleteStageSchema.safeParse({ ...selection, expectedVersion: 1 }).success).toBe(
      true,
    );

    // The tool boundary refuses it, naming the field, which is where an agent
    // meets it and where the teaching belongs.
    expect(
      commitStageSchema.strict().safeParse({
        ...selection,
        idempotencyKey: "commit-3",
        expectedVersion: 1,
      }).success,
    ).toBe(false);
  });
});

describe("date presets", () => {
  const now = new Date(2026, 6, 30, 12);

  it("creates inclusive current-month and trailing-day ranges", () => {
    expect(rangeForPreset("this-month", now)).toEqual({
      start: "2026-07-01",
      end: "2026-07-30",
    });
    expect(rangeForPreset("last-30", now)).toEqual({
      start: "2026-07-01",
      end: "2026-07-30",
    });
  });

  it("handles the previous month boundary", () => {
    expect(rangeForPreset("last-month", new Date(2026, 0, 9))).toEqual({
      start: "2025-12-01",
      end: "2025-12-31",
    });
  });

  it("uses the configured timezone at a calendar-day boundary", () => {
    const instant = new Date("2026-08-01T06:30:00.000Z");

    expect(rangeForPreset("this-month", instant, "America/Los_Angeles")).toEqual({
      start: "2026-07-01",
      end: "2026-07-31",
    });
    expect(rangeForPreset("this-month", instant, "Asia/Tokyo")).toEqual({
      start: "2026-08-01",
      end: "2026-08-01",
    });
  });
});

describe("CSV normalization", () => {
  it("detects delimiters and headers", async () => {
    const result = await previewCsvFile("Date;Memo;Amount\n30/07/2026;Cafe;-12,50\n");
    expect(result.delimiter).toBe(";");
    expect(result.headers).toEqual(["Date", "Memo", "Amount"]);
  });

  it("parses US, European, and parenthesized numbers", () => {
    expect(parseLocalizedAmount("1,234.56", ".")).toBe("1234.56");
    expect(parseLocalizedAmount("1.234,56", ",")).toBe("1234.56");
    expect(parseLocalizedAmount("1 234,56", ",")).toBe("1234.56");
    expect(parseLocalizedAmount("(14.20)", ".")).toBe("-14.20");
  });

  it("rejects malformed or mismatched thousands separators", () => {
    expect(parseLocalizedAmount("12,34", ".")).toBeNull();
    expect(parseLocalizedAmount("1,2,3", ".")).toBeNull();
    expect(parseLocalizedAmount("12.34", ",")).toBeNull();
    expect(parseLocalizedAmount("1 23 4", ".")).toBeNull();
  });

  it("turns signed bank rows into deposits and withdrawals", () => {
    const rows = normalizeCsvRows(
      [
        { Date: "07/30/2026", Memo: "Paycheck", Amount: "2,000.00" },
        { Date: "07/31/2026", Memo: "Rent", Amount: "-900.00" },
      ],
      {
        mapping: {
          date: "Date",
          payee: "Memo",
          description: "Memo",
          amount: "Amount",
        },
        defaultAccountId: accountId,
        dateFormat: "MDY",
        decimalSeparator: ".",
      },
    );
    expect(rows[0].draft).toMatchObject({
      type: "deposit",
      payee: "Paycheck",
      amount: "2000.00",
    });
    expect(rows[1].draft).toMatchObject({
      type: "withdrawal",
      payee: "Rent",
      amount: "900.00",
    });
  });

  /**
   * A row the importer could not finish is exactly the row somebody is in the
   * queue to fix, so what it did read has to arrive with it. Throwing it away
   * meant retyping a date and a payee the importer had already understood.
   */
  it("keeps what it read from a row it could not finish", () => {
    const [row] = normalizeCsvRows(
      [{ Date: "07/30/2026", Memo: "Corner shop", Amount: "not a number" }],
      {
        mapping: {
          date: "Date",
          payee: "Memo",
          description: "Memo",
          amount: "Amount",
        },
        defaultAccountId: accountId,
        dateFormat: "MDY",
        decimalSeparator: ".",
      },
    );

    expect(row.draft).toBeNull();
    expect(row.issues.map((issue) => issue.field)).toContain("amount");
    expect(row.partial).toMatchObject({
      date: "2026-07-30",
      payee: "Corner shop",
      description: "Corner shop",
      fromAccountId: accountId,
    });
    // The one field it could not read is absent rather than guessed at.
    expect(row.partial).not.toHaveProperty("amount");
  });

  /**
   * A negative in a debit or credit column is direction stated twice and
   * disagreeing. Reading it either way silently reverses half of real bank
   * files, so the row is refused with the sign still legible rather than
   * staged in whichever direction the column implied.
   */
  describe("a signed value in a debit or credit column", () => {
    const rowWith = (cells: Record<string, string>) =>
      normalizeCsvRows([{ Date: "07/30/2026", Memo: "Reversal", ...cells }], {
        mapping: {
          date: "Date",
          payee: "Memo",
          debit: "Debit",
          credit: "Credit",
        },
        defaultAccountId: accountId,
        dateFormat: "MDY",
        decimalSeparator: ".",
      })[0];

    const oneColumn = (column: "Debit" | "Credit", value: string) =>
      normalizeCsvRows([{ Date: "07/30/2026", Memo: "Reversal", [column]: value }], {
        mapping: {
          date: "Date",
          payee: "Memo",
          ...(column === "Debit" ? { debit: "Debit" } : { credit: "Credit" }),
        },
        defaultAccountId: accountId,
        dateFormat: "MDY",
        decimalSeparator: ".",
      })[0];

    // With only one of the two columns mapped, the sign is the one other thing
    // in the file that could state direction, and nothing says which was meant.
    it.each([
      ["Credit", "-250.00"],
      ["Debit", "-250.00"],
      ["Credit", "(250.00)"],
      ["Debit", "(250.00)"],
    ] as const)("refuses %s %s when it is the only column", (column, value) => {
      const row = oneColumn(column, value);
      expect(row.draft).toBeNull();
      expect(row.issues).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            field: column.toLowerCase(),
            message: expect.stringMatching(/states a direction the column already states/i),
          }),
        ]),
      );
    });

    // With both columns mapped the other one is what a reversal goes in, so a
    // sign is redundant rather than contradictory and the column decides. This
    // is how nearly every two-column bank export is written, and refusing it
    // left files with no mapping that would import them at all.
    it.each([
      ["Debit", "-50.00", "withdrawal"],
      ["Credit", "-50.00", "deposit"],
      ["Debit", "(50.00)", "withdrawal"],
    ] as const)("reads %s %s as a %s when both columns are mapped", (column, value, type) => {
      const row = rowWith({ [column]: value });
      expect(row.draft).toMatchObject({ type, amount: "50.00" });
      expect(row.issues).toEqual([]);
    });

    it("still reads an unsigned value in either column", () => {
      expect(rowWith({ Debit: "250.00" }).draft).toMatchObject({
        type: "withdrawal",
        amount: "250.00",
      });
      expect(rowWith({ Credit: "250.00" }).draft).toMatchObject({
        type: "deposit",
        amount: "250.00",
      });
    });

    it("still honors the sign on a mapped signed-amount column", () => {
      const [row] = normalizeCsvRows(
        [{ Date: "07/30/2026", Memo: "Reversal", Amount: "-250.00" }],
        {
          mapping: { date: "Date", payee: "Memo", amount: "Amount" },
          defaultAccountId: accountId,
          dateFormat: "MDY",
          decimalSeparator: ".",
        },
      );
      expect(row.draft).toMatchObject({ type: "withdrawal", amount: "250.00" });
    });

    it("still refuses two columns each holding an amount", () => {
      const row = rowWith({ Debit: "-250.00", Credit: "100.00" });
      expect(row.draft).toBeNull();
      expect(row.issues.map((issue) => issue.message).join(" ")).toMatch(
        /only one of debit and credit/i,
      );
    });

    it("leaves a signed zero alone", () => {
      const row = oneColumn("Debit", "-0.00");
      expect(row.draft).toBeNull();
      expect(row.issues.map((issue) => issue.message).join(" ")).not.toMatch(
        /states a direction the column already states/i,
      );
    });
  });

  it("stages ambiguous debit and credit rows as validation errors", () => {
    const [row] = normalizeCsvRows(
      [
        {
          Date: "07/30/2026",
          Memo: "Ambiguous bank row",
          Debit: "12.00",
          Credit: "12.00",
        },
      ],
      {
        mapping: {
          date: "Date",
          payee: "Memo",
          description: "Memo",
          debit: "Debit",
          credit: "Credit",
        },
        defaultAccountId: accountId,
        dateFormat: "MDY",
        decimalSeparator: ".",
      },
    );

    expect(row.draft).toBeNull();
    expect(row.issues).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          message: expect.stringMatching(/only one of debit and credit/i),
        }),
      ]),
    );
  });

  it("round-trips commas, quotes, and line breaks", async () => {
    const csv = rowsToCsv([{ description: 'Cafe, "North"', notes: "line 1\nline 2" }]);
    const result = await previewCsvFile(csv);
    expect(result.rows[0]).toEqual({
      description: 'Cafe, "North"',
      notes: "line 1\nline 2",
    });
  });

  it("neutralizes spreadsheet formulas only in designated free-text columns", async () => {
    const csv = rowsToCsv(
      [
        {
          transaction_id: "11111111-1111-4111-8111-111111111111",
          date: "2026-07-30",
          description: '=HYPERLINK("https://example.invalid")',
          payee: "  +SUM(1,2)",
          notes: "@malicious",
          source_amount: "-12.34",
          effective_rate: "1.2345",
        },
      ],
      ["description", "payee", "notes"],
    );
    const result = await previewCsvFile(csv);

    expect(result.rows[0]).toEqual({
      transaction_id: "11111111-1111-4111-8111-111111111111",
      date: "2026-07-30",
      description: '\'=HYPERLINK("https://example.invalid")',
      payee: "'  +SUM(1,2)",
      notes: "'@malicious",
      source_amount: "-12.34",
      effective_rate: "1.2345",
    });
  });

  /**
   * The same rule in the spellings a spreadsheet also reads as a formula.
   *
   * Excel and Google Sheets normalize the full-width forms before deciding
   * whether a cell is a formula, so a value led by a full-width equals was
   * neutralized nowhere and evaluated everywhere — the one outright code defect
   * the CSV guide records. The leading-whitespace half is the same story: the
   * class stopped at U+0020, so a no-break space or a zero-width space in front
   * of an `=` carried the cell past the test.
   *
   * Written with escapes rather than the characters themselves, so that what is
   * being tested survives a copy, a paste and an editor that normalizes.
   */
  it("neutralizes the full-width and wide-space spellings too", () => {
    const cases = [
      "\uff1d1+1",
      "\uff0b1",
      "\uff0d1",
      "\uff201",
      "\u00a0=1+1",
      "\u200b@x",
      "\u3000+2",
    ];
    for (const value of cases) {
      const neutralized = neutralizeSpreadsheetFormula(value);
      expect(neutralized, JSON.stringify(value)).toBe(`'${value}`);
      // And taken back exactly, because the two share the pattern on purpose:
      // widening one without the other would import every such cell with an
      // apostrophe glued on and make a second payee on every round trip.
      expect(restoreNeutralizedCell(neutralized), JSON.stringify(value)).toBe(value);
    }
    // Still nothing a person would type. A leading hyphen is a formula leader
    // and stays one; an ordinary name is left alone.
    expect(neutralizeSpreadsheetFormula("Acme Corp")).toBe("Acme Corp");
    expect(neutralizeSpreadsheetFormula("Caf\u00e9 \u2014 Berlin")).toBe("Caf\u00e9 \u2014 Berlin");
  });
});

// A mapping names the column each field is read from, and the names come from
// whoever is doing the import rather than from us.
describe("reading a CSV cell", () => {
  const mapping = (over: Record<string, string>) => ({
    date: "Date",
    payee: "Memo",
    amount: "Amount",
    ...over,
  });

  it("treats an inherited property name as a missing column", () => {
    for (const inherited of ["__proto__", "constructor", "toString"]) {
      const rows = normalizeCsvRows([{ Date: "2026-07-30", Memo: "Paycheck", Amount: "10.00" }], {
        mapping: mapping({ payee: inherited }),
        dateFormat: "YMD",
        decimalSeparator: ".",
        defaultAccountId: accountId,
      });
      // No throw, and the row simply says the field is missing.
      expect(rows[0]!.draft, inherited).toBeNull();
      expect(
        rows[0]!.issues.some((issue) => issue.field === "payee"),
        inherited,
      ).toBe(true);
    }
  });

  // A bank really can head a column `__proto__`, and the parser hands that back
  // as an own property. Written as an object literal it would set the prototype
  // instead, which is why this one is built with defineProperty: the literal
  // form silently tests the missing-column case above all over again.
  it("still reads a column that is genuinely named that", () => {
    const row: Record<string, string> = {
      Date: "2026-07-30",
      Amount: "10.00",
    };
    Object.defineProperty(row, "__proto__", {
      value: "Paycheck",
      enumerable: true,
      writable: true,
      configurable: true,
    });
    const rows = normalizeCsvRows([row], {
      mapping: mapping({ payee: "__proto__" }),
      dateFormat: "YMD",
      decimalSeparator: ".",
      defaultAccountId: accountId,
    });
    expect(rows[0]!.draft).toMatchObject({ payee: "Paycheck" });
  });
});

/**
 * The rule the browser previews and the services enforce. Kept here as well as
 * in the ledger tests because those prove the postings it produces, and these
 * prove the rule itself, which is the thing two sides have to agree about.
 */
describe("which side of the books an entry lands on", () => {
  it("follows the direction when nothing contradicts it", () => {
    expect(resolveEntrySide("deposit", [])).toEqual({
      ok: true,
      counterKind: "income",
      reversal: false,
    });
    expect(resolveEntrySide("withdrawal", [])).toEqual({
      ok: true,
      counterKind: "expense",
      reversal: false,
    });
  });

  it("reads a spending category on a deposit as a refund", () => {
    expect(resolveEntrySide("deposit", ["expense"])).toEqual({
      ok: true,
      counterKind: "expense",
      reversal: true,
    });
  });

  it("reads an income category on a withdrawal as income going back", () => {
    expect(resolveEntrySide("withdrawal", ["income"])).toEqual({
      ok: true,
      counterKind: "income",
      reversal: true,
    });
  });

  it("lets a both-kind category go either way without reversing anything", () => {
    expect(resolveEntrySide("deposit", ["both"])).toMatchObject({
      counterKind: "income",
      reversal: false,
    });
    expect(resolveEntrySide("withdrawal", ["both", "expense"])).toMatchObject({
      counterKind: "expense",
      reversal: false,
    });
  });

  it("refuses an entry that is income and a refund at once", () => {
    const side = resolveEntrySide("deposit", ["income", "expense"]);
    expect(side.ok).toBe(false);
    expect(side.ok === false && side.message).toMatch(/either income or a refund/i);
  });

  it("says a transfer reverses nothing, because it files under no category", () => {
    expect(reversesEntry("transfer", "income")).toBe(false);
    expect(reversesEntry("transfer", "expense")).toBe(false);
    expect(reversesEntry("deposit", "expense")).toBe(true);
    expect(reversesEntry("withdrawal", "income")).toBe(true);
    expect(reversesEntry("deposit", "both")).toBe(false);
  });
});

/**
 * The media type says the first record is a header.
 *
 * RFC 4180's registration defines `header` as `present` or `absent`, and it is
 * the parameter that decides how a reader treats the first record. The export
 * used to declare only `charset`, which tells a consumer the encoding and
 * leaves it to guess the thing that actually changes the parse.
 *
 * The parameter and the header-only empty file are one claim, so they are
 * pinned in one test: if an export matching nothing ever goes back to returning
 * the empty string, `header=present` becomes a lie and this fails.
 */
describe("the CSV media type", () => {
  it("declares a header row, and the export always writes one", () => {
    expect(CSV_MEDIA_TYPE).toBe("text/csv; charset=utf-8; header=present");
    expect(rowsToCsv([], [], ["a", "b"])).toBe("a,b");
    expect(rowsToCsv([{ a: "1", b: "2" }]).split("\r\n")[0]).toBe("a,b");
  });
});

/**
 * One row number, counted the way a person counts.
 *
 * Papa Parse reports two different bases for two different faults, and neither
 * is the line number a spreadsheet shows. A `FieldMismatch` counts data records
 * with the header already removed; a `Quotes` error counts physical records
 * with the header among them. So the same file could report "Row 3" for a fault
 * on line 4 and "Row 2" for a fault on line 3 — both wrong, and wrong by
 * different amounts, which is worse than being consistently off.
 *
 * These cases pin the dependency's behavior as much as ours: if papaparse ever
 * changes either base, this fails rather than the numbers quietly shifting.
 */
describe("which line of a CSV an error is about", () => {
  it("reports the file's own line for a row with too few fields", async () => {
    const preview = await previewCsvFile(
      "date,payee,amount\r\n2026-01-01,Shop,1.00\r\n2026-01-02,Shop\r\n",
    );
    expect(preview.errors.some((error) => error.startsWith("Row 3:"))).toBe(true);
  });

  it("counts the header as row 1, so the first data row is row 2", async () => {
    const preview = await previewCsvFile("date,payee,amount\r\n2026-01-01,Shop\r\n");
    expect(preview.errors.some((error) => error.startsWith("Row 2:"))).toBe(true);
  });

  it("says nothing rather than guessing when the parser gave no row", () => {
    expect(csvFileLine({ type: "Delimiter" })).toBeNull();
  });

  // The two bases, stated as the arithmetic, so the reason for the helper
  // survives even if papaparse's own naming changes.
  it("shifts a field mismatch by two and a quote fault by one", () => {
    expect(csvFileLine({ type: "FieldMismatch", row: 0 })).toBe(2);
    expect(csvFileLine({ type: "Quotes", row: 0 })).toBe(1);
  });
});

/**
 * A flag that arrives as a query string, on the one report whose flags default
 * to on.
 *
 * The budget route used to coerce these two itself with `=== "true"`, so
 * `?includeArchived=1` turned a default-on flag off and said nothing. On this
 * report that is not cosmetic: with it off, every penny spent through an
 * account you have since closed leaves the figures, and a budget spent to the
 * penny reads as underspent.
 */
describe("the budget report's query flags", () => {
  it("defaults both to on, because that is the wider question", () => {
    const parsed = budgetReportQuerySchema.parse({
      start: "2026-01-01",
      end: "2026-03-31",
      periodUnit: "month",
    });
    expect(parsed.includeArchived).toBe(true);
    expect(parsed.includeUnbudgeted).toBe(true);
  });

  it("reads the two spellings a query string can carry", () => {
    const parsed = budgetReportQuerySchema.parse({
      start: "2026-01-01",
      end: "2026-03-31",
      periodUnit: "month",
      includeArchived: "false",
      includeUnbudgeted: "true",
    });
    expect(parsed.includeArchived).toBe(false);
    expect(parsed.includeUnbudgeted).toBe(true);
  });

  it("refuses anything else rather than reading it as off", () => {
    for (const value of ["1", "yes", "TRUE", "on", ""]) {
      const parsed = budgetReportQuerySchema.safeParse({
        start: "2026-01-01",
        end: "2026-03-31",
        periodUnit: "month",
        includeArchived: value,
      });
      expect(parsed.success, `includeArchived=${value || "(empty)"} must be refused`).toBe(false);
    }
  });
});

/**
 * The worked sentences in `common.md`, against the ones the code sends.
 *
 * That table is published as the product's own wording and nothing held it to
 * the code. The stale-fingerprint row read "The selection changed. Preview the
 * selection again and retry", which nothing has ever sent: a fingerprint
 * mismatch threw the generic version conflict, so a caller was told to reload
 * and read the row again — on a refusal that is not about a row and has no
 * version to retry with.
 */
describe("the order a ledger's currencies are shown in", () => {
  /**
   * The Overview and the Reports page both ask this, which is the point of it
   * being one function: two pages ordering the same ledger differently is a
   * defect even when every figure on both is right.
   */
  it("leads with the currency this person chose", () => {
    expect(["EUR", "JPY", "USD"].sort(compareCurrencies("USD"))).toEqual(["USD", "EUR", "JPY"]);
    expect(["EUR", "JPY", "USD"].sort(compareCurrencies("JPY"))).toEqual(["JPY", "EUR", "USD"]);
  });

  it("orders the rest alphabetically behind it", () => {
    // Chosen so alphabetical and preference-first disagree on the first entry
    // and agree on nothing else, which is what makes the assertion able to
    // fail for the right reason.
    expect(["ZAR", "AUD", "USD", "EUR"].sort(compareCurrencies("USD"))).toEqual([
      "USD",
      "AUD",
      "EUR",
      "ZAR",
    ]);
  });

  it("changes nothing when the chosen currency is not in the ledger", () => {
    // Somebody whose default is a currency they hold no account in. The list
    // still has to come back in a defined order rather than an arbitrary one.
    expect(["USD", "EUR", "AUD"].sort(compareCurrencies("NOK"))).toEqual(["AUD", "EUR", "USD"]);
  });
});

describe("the refusal a stale bulk selection sends", () => {
  it("offers the move that works, which is previewing again", () => {
    const refusal = staleVersion({
      expectedCount: 3,
      currentCount: 4,
      expectedFingerprint: "abc",
      currentFingerprint: "def",
    });
    expect(refusal.code).toBe("STALE_VERSION");
    expect(refusal.message).toContain("Preview the selection again");
    expect(refusal.agentMessage).toContain("Preview the selection again");
    const guide = readFileSync(new URL("../docs/standards/common.md", import.meta.url), "utf8");
    expect(guide).toContain(refusal.message.replace(/\.$/, ""));
  });

  it("still tells a caller holding one row to read that row again", () => {
    const refusal = staleVersion({ currentVersion: 7 });
    expect(refusal.message).toContain("Reload");
    expect(refusal.agentMessage).toContain("details.currentVersion");
  });
});

/**
 * `code/errors.md` 3.3: a length rule a person can meet carries the sentence
 * somebody wrote. The local-password route's schema sat inline in the
 * transport, where the message scan could not see it, and refused an
 * eleven-character password with Zod's "Too small: expected string to have
 * >=12 characters".
 */
describe("a sign-in password's length", () => {
  it("is refused in words at either end", async () => {
    const { localPasswordSchema, PASSWORD_MAX_LENGTH, PASSWORD_MIN_LENGTH } =
      await import("../src/shared/domain.js");
    const short = localPasswordSchema.safeParse({
      newPassword: "x".repeat(PASSWORD_MIN_LENGTH - 1),
    });
    expect(short.success).toBe(false);
    expect(short.error?.issues[0]?.message).toBe("A password must be at least 12 characters");
    const long = localPasswordSchema.safeParse({
      newPassword: "x".repeat(PASSWORD_MAX_LENGTH + 1),
    });
    expect(long.error?.issues[0]?.message).toBe("A password must be 128 characters or fewer");
    // A password is the one field where refusing a character somebody chose
    // locks them out, so nothing but the length is held.
    expect(localPasswordSchema.safeParse({ newPassword: `a\tb${"c".repeat(12)}` }).success).toBe(
      true,
    );
  });
});
