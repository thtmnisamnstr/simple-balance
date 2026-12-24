import Papa from "papaparse";
import { z } from "zod";
import {
  atMost,
  currencyCodeSchema,
  enter,
  idempotencyKeySchema,
  isoDateSchema,
  oneLine,
  positiveDecimalStringSchema,
  userAccountTypes,
  uuid,
  type EntryType,
  type TransactionDraft,
} from "./domain.js";

export const APP_CSV_FORMAT = "simple-balance-csv-1";

/**
 * What an export is served as.
 *
 * RFC 4180's media type registration defines `header` with the values `present`
 * and `absent`, and it is the parameter that decides how a reader treats the
 * first record. Serving only `charset` told a consumer the encoding and left it
 * to guess the thing that actually changes the parse.
 *
 * `present` is unconditionally true here, and section 12 of `csv.md` is why: an
 * export matching nothing is a header-only file rather than the empty string,
 * so this product has no export whose first record is not a header.
 */
export const CSV_MEDIA_TYPE = "text/csv; charset=utf-8; header=present";

/**
 * The columns an export writes. A file carrying all of them is one of ours.
 *
 * The four account columns name accounts in the ledger the file came from, so
 * they are read only by an import asked to file rows by account, and by name:
 * the ids mean nothing anywhere else.
 */
export const APP_CSV_COLUMNS = [
  "simple_balance_format",
  "transaction_id",
  "transaction_type",
  "date",
  "payee",
  "description",
  "category_id",
  "category_name",
  "notes",
  "roundtrip_text_json",
  "source_account_id",
  "source_account_name",
  "source_amount",
  "source_currency",
  "destination_account_id",
  "destination_account_name",
  "destination_amount",
  "destination_currency",
  "effective_rate",
] as const;

/**
 * `legs_json` is deliberately not one of the columns above. That list is what a
 * file must carry to be recognized as an export at all, so adding to it would
 * stop every file written by an earlier version from being recognized as one.
 * A split is read back when the column is there and nothing is missed when it
 * is not.
 */
export const APP_CSV_LEGS_COLUMN = "legs_json";

/**
 * The bank's own reference for the row, out of the same list and for the same
 * reason. It is written for a person to read; the value the importer trusts
 * travels in `roundtrip_text_json`, where the spreadsheet-formula neutralizer
 * cannot reach it.
 */
export const APP_CSV_EXTERNAL_ID_COLUMN = "external_id";

/**
 * The account a row belongs to, in one column whichever way the money moved:
 * the one it left, or for a deposit the one it reached. Outside the recognition
 * list for the reason `legs_json` is.
 */
export const APP_CSV_ACCOUNT_COLUMN = "account_name";

export function isAppExportCsv(headers: readonly string[]) {
  const available = new Set(headers);
  return APP_CSV_COLUMNS.every((column) => available.has(column));
}

/**
 * The split an exported row carries, or nothing.
 *
 * A leg the file cannot be read as is left out rather than guessed at; the
 * amounts have to add up to the transaction total, and the draft schema and the
 * ledger both refuse a split that does not.
 */
export function parseExportedLegs(value: string | undefined) {
  if (!value?.trim()) return undefined;
  const parsed = z
    .array(
      z
        .object({
          categoryName: z.string().trim().min(1).max(120).nullable().optional(),
          amount: z.string(),
          note: z.string().nullable().optional(),
        })
        .strict(),
    )
    .min(2)
    .safeParse(
      (() => {
        try {
          return JSON.parse(value);
        } catch {
          return null;
        }
      })(),
    );
  return parsed.success ? parsed.data : null;
}

/**
 * How an ambiguous date in a file is read, and which character a file's
 * amounts use for decimals. One tuple each, so the stage schema, the parser and
 * the import page cannot disagree about the set; each was spelled four or five
 * times before, one of them a literal `z.enum` in a service.
 */
export const csvDateFormats = ["YMD", "MDY", "DMY"] as const;
export type CsvDateFormat = (typeof csvDateFormats)[number];
export const csvDecimalSeparators = [".", ","] as const;
export type CsvDecimalSeparator = (typeof csvDecimalSeparators)[number];

/**
 * How an import matched a name in the file: to a category that exists, one
 * it will create, one it will widen, or one left for a commit to decide. A
 * payee is only ever matched or new.
 */
export const categoryResolutions = ["existing", "new", "updated", "deferred"] as const;
export type CategoryResolution = (typeof categoryResolutions)[number];
export const payeeResolutions = ["existing", "new"] as const;
export type PayeeResolution = (typeof payeeResolutions)[number];

export const csvMappingSchema = z
  .object({
    date: z
      .string()
      .min(1)
      .describe(
        "The heading of the column holding each row's date, spelled as the file spells it rather than as this product names the field. A cell dateFormat cannot parse leaves that row in the queue with a date issue, and a heading the file lacks does that to every row: nothing checks a mapping against the header line.",
      ),
    payee: z
      .string()
      .min(1)
      .describe(
        "The heading of the column naming who the money was with. Every row needs one, so a heading the file lacks stages the whole file unfinished. The text is matched against your existing payees, ignoring case and spacing, so a match files under the spelling already here.",
      ),
    description: z
      .string()
      .optional()
      .describe(
        "The heading of the column holding the one-line description for each entry. Leave it out where the file has no such column: a misspelled heading is not refused, it reads blank on every row, so the import succeeds with no descriptions.",
      ),
    amount: z
      .string()
      .optional()
      .describe(
        "The heading of a single signed column, where the minus sign is the only thing saying money went out. Map this or the debit and credit pair; amount wins outright when both are mapped, so a row with a blank amount cell stages unfinished even though those columns hold its figure.",
      ),
    debit: z
      .string()
      .optional()
      .describe(
        "The heading of a two-column file's money-out column, paired with credit and read only when amount is unmapped. A row with non-zero figures in both is refused, and so is a negative figure here unless credit is mapped too: with one column the sign is the only other way to state direction.",
      ),
    credit: z
      .string()
      .optional()
      .describe(
        "The heading of a two-column file's money-in column, paired with debit and read only when amount is unmapped. A row with non-zero figures in both is refused, and so is a negative figure here unless debit is mapped too: with one column the sign is the only other way to state direction.",
      ),
    category: z
      .string()
      .optional()
      .describe(
        "The heading of the column naming each row's category, matched against those already here and created only where nothing matches. Rows naming the same new category settle its kind together, so a purchase and its refund land in one; under ledger:stage the name travels on the staged row instead.",
      ),
    notes: z
      .string()
      .optional()
      .describe(
        "The heading of the column holding the longer note for each entry. A heading the file lacks reads blank on every row without complaint, so check it against the headings `preview_csv` returned before staging four thousand rows with their notes missing.",
      ),
    externalId: z
      .string()
      .optional()
      .describe(
        "The heading of the column holding the bank's own reference, which is what keeps a statement from being imported twice. It is an identity, not a hint: pointed at a column that repeats, such as an account number or a running balance, every row after the first looks like one already seen.",
      ),
  })
  .refine((mapping) => Boolean(mapping.amount || mapping.debit || mapping.credit), {
    message: "Map an amount column, or a debit column, or a credit column",
  });

export type CsvMapping = z.infer<typeof csvMappingSchema>;

/**
 * The headings each field is guessed from, best first, matched ignoring case.
 *
 * Here rather than in the import page because an agent previewing the same
 * file has to be handed the same guess. It was the page's alone, so an agent
 * redid it from the bare headings and could arrive somewhere else — the one
 * rule `AGENTS.md` says has to be one function when a browser previews it.
 */
const csvHeadingGuesses: Readonly<Record<keyof CsvMapping, readonly string[]>> = {
  date: ["date", "posted date", "transaction date"],
  description: ["description", "memo", "details"],
  amount: ["amount", "signed amount"],
  debit: ["debit", "withdrawal", "money out"],
  credit: ["credit", "deposit", "money in"],
  payee: ["payee", "merchant", "description", "memo", "details", "name"],
  category: ["category"],
  notes: ["notes", "note"],
  // The file's own column first. `transaction_id` is the primary key of the
  // ledger the export came from and means nothing here, so guessing it as a
  // bank reference fabricates one and keys the duplicate check on it.
  externalId: ["external_id", "external id", "reference", "fitid"],
};

/**
 * A mapping guessed from the headings alone: each field whose heading this
 * recognizes, and nothing for one it does not.
 *
 * A guess rather than a reading — it never looks at a cell, so a "Description"
 * column holding the merchant is offered as both the payee and the
 * description, and somebody confirms it against the rows before staging.
 */
export function suggestCsvMapping(headers: readonly string[]): Partial<CsvMapping> {
  const byLowercase = new Map(headers.map((header) => [header.toLowerCase(), header]));
  return Object.fromEntries(
    Object.entries(csvHeadingGuesses).flatMap(([field, candidates]) => {
      const match = candidates.map((candidate) => byLowercase.get(candidate)).find(Boolean);
      return match ? [[field, match]] : [];
    }),
  );
}

/**
 * The column naming each row's account, guessed from the headings.
 *
 * Beside the mapping rather than in it: a client written before accounts were
 * read sends `suggestedMapping` back as it came, and would have had its rows
 * filed by a column it never knew about.
 */
export function suggestCsvAccountColumn(headers: readonly string[]): string | null {
  if (isAppExportCsv(headers)) {
    return headers.includes(APP_CSV_ACCOUNT_COLUMN) ? APP_CSV_ACCOUNT_COLUMN : null;
  }
  // What Actual Budget, Quicken, Monarch and YNAB write, then Mint.
  for (const candidate of ["account", "account name"]) {
    const match = headers.find((header) => header.toLowerCase() === candidate);
    if (match) return match;
  }
  return null;
}

/**
 * The most accounts one file may name. A column with more is some other column,
 * and somebody would be asked about each of its values in turn.
 */
export const MAX_CSV_ACCOUNT_NAMES = 500;

/**
 * What a name in the file's account column lands in. `undecided` is a question
 * for the person, and a file with one is previewed and never staged.
 */
export const csvAccountResolutions = ["existing", "new", "deferred", "undecided"] as const;
export type CsvAccountResolution = (typeof csvAccountResolutions)[number];

export type CsvFileAccount = {
  inputName: string;
  /** How many rows name it, a transfer counting once for each side. */
  rowCount: number;
  /** The currencies the file states for it. Only our own export states any. */
  currencies: string[];
  resolution: CsvAccountResolution;
  accountId: string | null;
  resolvedName: string | null;
  /** Why nothing here was used, when nothing was. */
  message: string | null;
};

export type CsvAccountsPreview = {
  accountColumn: string | null;
  accounts: CsvFileAccount[];
  /** Rows naming no account, which go to the one chosen for the import. */
  rowsWithoutAccount: number;
};

export type CsvPreview = {
  delimiter: string;
  headers: string[];
  rows: Record<string, string>[];
  errors: string[];
  /** Whether the file is one of this product's own exports (`isAppExportCsv`). */
  simpleBalanceExport: boolean;
  /**
   * `suggestCsvMapping` over the headings, and empty for an export, whose
   * columns are already known and whose stage ignores any mapping sent.
   */
  suggestedMapping: Partial<CsvMapping>;
};

/**
 * Which line of the file an error is about, counted the way a person counts.
 *
 * Rows from one, with the header as row 1, which is RFC 7111's convention. It
 * is adopted here as a convention rather than claimed as conformance: nothing
 * publishes a `#row=` fragment, and the point is only that every number this
 * product prints means the same thing as the line number a spreadsheet shows.
 *
 * Papa Parse reports two different bases and neither is that one. A
 * `FieldMismatch` carries a 0-based index over data records with the header
 * already removed; a `Quotes` or `MissingQuotes` error carries a 0-based index
 * over physical records with the header among them. So a file whose fourth line
 * has too few fields said "Row 3", and a file whose third line opens an
 * unterminated quote said "Row 2" — two numbers, both wrong, and wrong by
 * different amounts.
 *
 * Blank lines are skipped before anything is counted, so an interior blank
 * leaves the number one low. A trailing blank, which is the common case, comes
 * after everything it could shift.
 */
export function csvFileLine(error: { type?: string; row?: number }): number | null {
  if (typeof error.row !== "number") return null;
  return error.type === "FieldMismatch" ? error.row + 2 : error.row + 1;
}

export function previewCsv(csv: string, limit = 25): CsvPreview {
  const parsed = Papa.parse<Record<string, string>>(csv, {
    header: true,
    skipEmptyLines: "greedy",
    transformHeader: (header) => header.trim(),
    transform: (value) => value.trim(),
    preview: limit,
  });
  const { data: rows, meta, errors } = parsed;
  return describeCsv({ headers: meta.fields ?? [], delimiter: meta.delimiter, rows, errors });
}

export function describeCsv(read: {
  headers: string[];
  delimiter: string;
  rows: Record<string, string>[];
  errors: { type?: string; row?: number; message: string }[];
}): CsvPreview {
  const { headers, delimiter, rows, errors } = read;
  // Worked out here, beside the headings they are read from, so the page and
  // `preview_csv` are handed one answer by one function rather than each
  // reaching its own from `headers`.
  const simpleBalanceExport = isAppExportCsv(headers);
  return {
    delimiter,
    headers,
    rows,
    errors: errors.map((error) => `Row ${csvFileLine(error) ?? "?"}: ${error.message}`),
    simpleBalanceExport,
    suggestedMapping: simpleBalanceExport ? {} : suggestCsvMapping(headers),
  };
}

export function parseLocalizedAmount(
  value: string,
  decimalSeparator: CsvDecimalSeparator,
): string | null {
  let unsigned = value.trim().replace(/[\u00a0\u202f]/g, " ");
  if (!unsigned) return null;
  let negative = false;
  const parenthesized = /^\((.*)\)$/.exec(unsigned);
  if (parenthesized) {
    negative = true;
    unsigned = parenthesized[1]!;
  } else if (unsigned.startsWith("-")) {
    negative = true;
    unsigned = unsigned.slice(1);
  }
  if (!unsigned || unsigned.startsWith("+") || unsigned.includes("-")) {
    return null;
  }

  const groupingSeparator = decimalSeparator === "." ? "," : ".";
  const decimalParts = unsigned.split(decimalSeparator);
  if (decimalParts.length > 2) return null;
  const [integerPart, fraction] = decimalParts;
  if (!integerPart || (fraction !== undefined && !/^\d+$/.test(fraction))) {
    return null;
  }

  const usesConfiguredGrouping = integerPart.includes(groupingSeparator);
  const usesSpaceGrouping = integerPart.includes(" ");
  if (usesConfiguredGrouping && usesSpaceGrouping) return null;
  const grouping = usesConfiguredGrouping ? groupingSeparator : usesSpaceGrouping ? " " : null;
  if (grouping && !new RegExp(`^\\d{1,3}(?:\\${grouping}\\d{3})+$`).test(integerPart)) {
    return null;
  }
  const normalizedInteger = grouping ? integerPart.replaceAll(grouping, "") : integerPart;
  if (!/^(?:0|[1-9]\d*)$/.test(normalizedInteger)) return null;

  const normalized = `${negative ? "-" : ""}${normalizedInteger}${
    fraction === undefined ? "" : `.${fraction}`
  }`;
  return normalized;
}

function parseCsvDate(value: string, dateFormat: CsvDateFormat): string | null {
  const trimmed = value.trim();
  if (dateFormat === "YMD") {
    return isoDateSchema.safeParse(trimmed).success ? trimmed : null;
  }
  const match = /^(\d{1,2})[/.-](\d{1,2})[/.-](\d{4})$/.exec(trimmed);
  if (!match) return null;
  const [, first, second, year] = match;
  const month = dateFormat === "MDY" ? first : second;
  const day = dateFormat === "MDY" ? second : first;
  const result = `${year}-${month.padStart(2, "0")}-${day.padStart(2, "0")}`;
  return isoDateSchema.safeParse(result).success ? result : null;
}

export type CsvRowAccount =
  | { id: string; currency?: string }
  | { issue: { field: string; message: string } };

export const csvRowDate = (
  row: Record<string, string>,
  options: Pick<CsvNormalizeOptions, "mapping" | "dateFormat">,
) => parseCsvDate(csvCell(row, options.mapping.date), options.dateFormat);

export type CsvNormalizeOptions = {
  mapping: CsvMapping;
  defaultAccountId?: string;
  accountOf?: (row: Record<string, string>) => CsvRowAccount;
  dateFormat: CsvDateFormat;
  decimalSeparator: CsvDecimalSeparator;
};

export type NormalizedCsvRow = {
  draft: TransactionDraft | null;
  issues: { field: string; message: string }[];
  rawData: Record<string, string>;
  /**
   * What was read from a row that could not be assembled into a draft.
   *
   * The queue exists to fix rows like this, and fixing one is much easier when
   * the six fields that did parse are already in it. Only ever set beside a null
   * draft; `stageCsv` stores whichever of the two is present.
   */
  partial?: Record<string, unknown>;
};

/**
 * One row of a stage's `sample`, as both the browser and an MCP caller get it.
 *
 * Declared here rather than restated in the client, for the reason
 * `src/client/api.ts` gives twice: a second copy of a shape the server defines
 * is a copy that drifts, and the browser goes on compiling against a shape the
 * API stopped sending.
 */
export type CsvSampleRow = Pick<NormalizedCsvRow, "draft" | "issues" | "partial"> & {
  rawData?: Record<string, string>;
};

/**
 * A cell, or the empty string when the row has no such column.
 *
 * A mapping names the column each field comes from, and the names come from
 * whoever is doing the import. Indexing straight into the row would answer
 * `__proto__` or `constructor` with something inherited rather than with a
 * cell, and `?? ""` does not catch it because it is not missing, just not a
 * string. What arrives downstream is then an object where text was expected.
 */
export function csvCell(row: Record<string, string>, column: string | undefined) {
  if (!column) return "";
  if (!Object.hasOwn(row, column)) return "";
  const value = row[column];
  return typeof value === "string" ? value : "";
}

const zeroAmountPattern = /^-?0(?:\.0+)?$/;

export function normalizeCsvRows(
  rows: Record<string, string>[],
  options: CsvNormalizeOptions,
): NormalizedCsvRow[] {
  const { mapping } = options;
  return rows.map((row) => {
    const issues: { field: string; message: string }[] = [];
    const account = options.accountOf?.(row) ?? { id: options.defaultAccountId! };
    if ("issue" in account) issues.push(account.issue);
    const accountId = "id" in account ? account.id : undefined;
    const date = csvRowDate(row, options);
    if (!date) issues.push({ field: "date", message: "Date could not be parsed" });

    const payee = csvCell(row, mapping.payee).trim();
    if (!payee) issues.push({ field: "payee", message: "Payee is required" });
    const description = mapping.description
      ? csvCell(row, mapping.description).trim() || null
      : null;

    const signedRaw = csvCell(row, mapping.amount);
    const debitRaw = csvCell(row, mapping.debit);
    const creditRaw = csvCell(row, mapping.credit);
    const signedAmount = mapping.amount
      ? parseLocalizedAmount(signedRaw, options.decimalSeparator)
      : null;
    const debit = mapping.debit ? parseLocalizedAmount(debitRaw, options.decimalSeparator) : null;
    const credit = mapping.credit
      ? parseLocalizedAmount(creditRaw, options.decimalSeparator)
      : null;

    if (mapping.amount && signedRaw.trim() && signedAmount === null) {
      issues.push({
        field: "amount",
        message: "Amount must be a number. Check the decimal and thousands separators.",
      });
    }
    if (!mapping.amount && mapping.debit && debitRaw.trim() && debit === null) {
      issues.push({
        field: "debit",
        message: "Debit must be a number. Check the decimal and thousands separators.",
      });
    }
    if (!mapping.amount && mapping.credit && creditRaw.trim() && credit === null) {
      issues.push({
        field: "credit",
        message: "Credit must be a number. Check the decimal and thousands separators.",
      });
    }

    const debitPresent = !mapping.amount && Boolean(debit) && !zeroAmountPattern.test(debit!);
    const creditPresent = !mapping.amount && Boolean(credit) && !zeroAmountPattern.test(credit!);
    if (debitPresent && creditPresent) {
      issues.push({
        field: "amount",
        message: "Only one of debit and credit may contain a non-zero amount",
      });
    }

    // A sign is only ambiguous where it is the one other thing that could state
    // direction. Where the file has both columns, the other one is what carries
    // a reversal, so a sign is redundant and the column decides — which is how
    // nearly every two-column bank export is written. Where it has one, a sign
    // is the only way that file can express the other direction, and reading it
    // either way silently reverses half of real files, so the row is refused
    // the way both columns holding a value is refused just above.
    const bothColumnsMapped = Boolean(mapping.debit && mapping.credit);
    const signedColumn =
      !bothColumnsMapped &&
      ((debitPresent && debit!.startsWith("-") && "debit") ||
        (creditPresent && credit!.startsWith("-") && "credit"));
    if (signedColumn) {
      issues.push({
        field: signedColumn,
        message:
          "A negative value states a direction the column already states, and this file has no other column to say which was meant. Map a debit and a credit column, or a signed amount column, so the direction is stated once.",
      });
    }

    const debitReadable = debitPresent && (bothColumnsMapped || !debit!.startsWith("-"));
    const creditReadable = creditPresent && (bothColumnsMapped || !credit!.startsWith("-"));
    let type: EntryType;
    let amount: string | null;
    if (mapping.amount && signedAmount) {
      type = signedAmount.startsWith("-") ? "withdrawal" : "deposit";
      amount = signedAmount.replace(/^-/, "");
    } else if (debitPresent && creditPresent) {
      type = "withdrawal";
      amount = null;
    } else if (debitReadable) {
      type = "withdrawal";
      amount = debit!.replace(/^-/, "");
    } else if (creditReadable) {
      type = "deposit";
      amount = credit!.replace(/^-/, "");
    } else {
      type = "withdrawal";
      amount = null;
    }

    if (!amount || !positiveDecimalStringSchema.safeParse(amount).success) {
      issues.push({ field: "amount", message: "A non-zero amount is required" });
    }

    if (issues.length || !date || !amount || !payee || !accountId) {
      // Everything that did parse travels with the row. Returning nothing threw
      // away five good fields because a sixth was unreadable, leaving somebody to
      // retype a date and a payee the importer had already understood — and the
      // app-export reader beside this one has always refused to do that.
      return {
        draft: null,
        issues,
        rawData: row,
        partial: {
          type,
          ...(date ? { date } : {}),
          ...(payee ? { payee } : {}),
          ...(amount ? { amount } : {}),
          ...(description ? { description } : {}),
          ...(csvCell(row, mapping.notes) ? { notes: csvCell(row, mapping.notes) } : {}),
          ...(csvCell(row, mapping.externalId)
            ? { externalId: csvCell(row, mapping.externalId) }
            : {}),
          ...(accountId
            ? type === "deposit"
              ? { toAccountId: accountId }
              : { fromAccountId: accountId }
            : {}),
        },
      };
    }

    const common = {
      date,
      payee,
      description,
      notes: csvCell(row, mapping.notes) || null,
      externalId: csvCell(row, mapping.externalId) || null,
    };

    const draft: TransactionDraft =
      type === "deposit"
        ? { type, toAccountId: accountId, amount, ...common }
        : { type, fromAccountId: accountId, amount, ...common };

    return { draft, issues, rawData: row };
  });
}

/**
 * What a spreadsheet will read as a formula, in every spelling of it.
 *
 * The four ASCII leaders are the well-known half. The full-width forms are the
 * half that shipped: Excel and Google Sheets normalize the full-width equals to
 * `=` before deciding whether a cell is a formula, so a cell led by one was
 * neutralized nowhere and evaluated everywhere — the guide called this the one
 * outright code defect it records.
 *
 * The leading-whitespace class is the same story one level down.
 * `[\u0000-\u0020]` covers the ASCII controls and the space and stops there, so
 * a no-break space or any of the Unicode spaces in front of an `=` carried the
 * cell past the test. Widening it is safe for a file written by an older build:
 * nothing could have prefixed a value this did not already match, so
 * `restoreNeutralizedCell` — which shares the pattern deliberately — takes back
 * exactly what was added and nothing else.
 */
const spreadsheetFormulaPattern =
  /^(?:[\u0000-\u0020\u00a0\u1680\u2000-\u200b\u2028\u2029\u202f\u205f\u3000\ufeff]*[=+\-@\uff1d\uff0b\uff0d\uff20]|[\t\r\n])/;

export function neutralizeSpreadsheetFormula(value: unknown): string {
  const stringValue = value == null ? "" : String(value);
  return spreadsheetFormulaPattern.test(stringValue) ? `'${stringValue}` : stringValue;
}

/**
 * Take back the apostrophe the neutralizer adds, for a file written before the
 * value also traveled in `roundtrip_text_json`.
 *
 * Not injective, and cannot be: a category genuinely named `'-Reimbursements`
 * and one named `-Reimbursements` export identically. The JSON channel is what
 * makes new files exact; this is the best answer available for an old one, and
 * it is better than importing every such name with a leading apostrophe glued
 * on and creating a second category on every round trip.
 */
export function restoreNeutralizedCell(value: string) {
  return value.startsWith("'") && spreadsheetFormulaPattern.test(value.slice(1))
    ? value.slice(1)
    : value;
}

const escapeCsv = (value: unknown, protectFromFormulas: boolean) => {
  const stringValue = protectFromFormulas
    ? neutralizeSpreadsheetFormula(value)
    : value == null
      ? ""
      : String(value);
  return /[",\n\r]/.test(stringValue) ? `"${stringValue.replaceAll('"', '""')}"` : stringValue;
};

export function rowsToCsv(
  rows: Record<string, unknown>[],
  formulaProtectedColumns: readonly string[] = [],
  // The columns to write when there are no rows to take them from. Without it
  // an export matching nothing produced the empty string, which is not a CSV
  // file: it has no header record, so RFC 4180 readers reject it and this
  // product's own `z.string().min(1)` refused to preview or stage it. A
  // header-only file is readable by everything, including us, and says plainly
  // that the answer was "nothing" rather than that the export broke.
  headerColumns: readonly string[] = [],
): string {
  if (rows.length === 0) {
    return headerColumns.length === 0
      ? ""
      : headerColumns.map((header) => escapeCsv(header, false)).join(",");
  }
  const headers = Object.keys(rows[0]);
  const protectedColumns = new Set(formulaProtectedColumns);
  return [
    headers.map((header) => escapeCsv(header, false)).join(","),
    ...rows.map((row) =>
      headers.map((header) => escapeCsv(row[header], protectedColumns.has(header))).join(","),
    ),
  ].join("\r\n");
}

export const csvPreviewInputSchema = z.object({
  csv: z.string().min(1).describe("The file's text."),
  accountColumn: z
    .string()
    .min(1, enter("a column heading"))
    .nullable()
    .optional()
    .describe(
      "The heading of the column naming each row's account, to have `accounts` list what it names. Leave it out and the heading is guessed; null reads no accounts.",
    ),
});

const accountKeySchema = z
  .string()
  .trim()
  .min(1, enter("an account name"))
  .max(400, atMost("An account name", 400))
  .describe("The name in the file, as `inputName` in the preview gives it.");

/**
 * What to do about one name in the file. The three answers a Simple Balance
 * file's import offers for an account it only names, under the same words
 * (`ledgerFileDecisionSchema`).
 */
const csvAccountDecisionSchema = z
  .discriminatedUnion("action", [
    z
      .object({
        key: accountKeySchema,
        action: z
          .literal("match")
          .describe("File its rows under this account here, whatever the file calls it."),
        id: uuid().describe(
          "The account here, from `list_accounts`: one neither archived nor frozen, in the currency the file states where it states one.",
        ),
      })
      .strict(),
    z
      .object({
        key: accountKeySchema,
        action: z
          .literal("create")
          .describe(
            "Open an account for it, which needs ledger:write. It opens at zero, so its balance is only what the file's rows move.",
          ),
        name: oneLine(z.string().trim().min(1, enter("a name")).max(120, atMost("A name", 120)))
          .optional()
          .describe("Another name to open it under, needed only when its own is taken here."),
        type: z.enum(userAccountTypes).describe("What kind of account it is. No file says."),
        currency: currencyCodeSchema
          .optional()
          .describe("Its currency, needed unless the preview lists exactly one for it."),
        openingDate: isoDateSchema
          .optional()
          .describe("The day it opens, which is otherwise the earliest row naming it."),
      })
      .strict(),
    z
      .object({
        key: accountKeySchema,
        action: z
          .literal("leave_staged")
          .describe("Stage its rows without the account, for somebody to choose in the queue."),
      })
      .strict(),
  ])
  .describe("What to do about one account the file names.");
export type CsvAccountDecision = z.infer<typeof csvAccountDecisionSchema>;
export const csvAccountDecisionsSchema = z
  .array(csvAccountDecisionSchema)
  .max(MAX_CSV_ACCOUNT_NAMES)
  .optional();

export const csvStageInputSchema = z
  .object({
    csv: z
      .string()
      .min(1)
      .describe("The file's text, decoded. Send the whole file; rows are not streamed."),
    fileName: z
      .string()
      .trim()
      .min(1, enter("a file name"))
      .max(240, atMost("A file name", 240))
      .describe(
        "What the file was called. Recorded on the import batch so somebody can tell one import from another later.",
      ),
    idempotencyKey: idempotencyKeySchema,
    defaultAccountId: uuid()
      .optional()
      .describe(
        "The account every row is posted against, unless accountColumn says to read each row's own; then it takes only the rows that name none, and may be left out. Choose one that is neither archived nor frozen (`list_accounts` reports both): against either, its rows stage with an issue and cannot commit.",
      ),
    accountColumn: z
      .string()
      .min(1, enter("a column heading"))
      .optional()
      .describe(
        "The heading of the column naming each row's account, to file each row under the account here of that name. `preview_csv` guesses it and lists what it names. Left out, no account is read from the file and every row goes to defaultAccountId. For a Simple Balance export it is the one `preview_csv` answers with, and a transfer then arrives with both of its accounts.",
      ),
    accountDecisions: csvAccountDecisionsSchema.describe(
      "What to do about names the preview reports as undecided, or to send a matched one elsewhere. Every name needs an answer before anything is staged; a dry run reports which still do. Ask the person rather than choosing for them.",
    ),
    mapping: csvMappingSchema
      .optional()
      .describe(
        "Which column holds which field. Not needed for a Simple Balance export, whose columns are already known.",
      ),
    dateFormat: z
      .enum(csvDateFormats)
      .default("YMD")
      .describe(
        "How to read an ambiguous date. 03/04/2026 is April 3 under DMY and March 4 under MDY, and nothing in the file says which, so getting this wrong misfiles rows silently rather than failing.",
      ),
    decimalSeparator: z
      .enum(csvDecimalSeparators)
      .default(".")
      .describe(
        "Whether the file writes 1.234,56 or 1,234.56. Wrong, an amount is misread by a factor of a thousand rather than refused.",
      ),
    dryRun: z
      .boolean()
      .default(false)
      .describe(
        "Parse and validate the whole file, reporting what would be staged, without staging anything.",
      ),
  })
  .refine((input) => input.defaultAccountId || input.accountColumn, {
    path: ["defaultAccountId"],
    message: "Choose the account the rows go to, or the column that names each row's own",
  })
  .refine((input) => input.accountColumn || !input.accountDecisions?.length, {
    path: ["accountDecisions"],
    message: "Say which column names the accounts these are about",
  });

export const importBatchListQuerySchema = z.object({
  cursor: z
    .string()
    .min(1)
    .max(500)
    .optional()
    .describe(
      "Resume token from a previous page, taken from `nextCursor`. This list only walks forward.",
    ),
  limit: z.coerce
    .number()
    .int()
    .min(1)
    .max(100)
    .default(25)
    .describe(
      "Batches per page, 1 to 100. Defaults to 25, lower than the other lists because each batch's staged count is worked out when the page is read.",
    ),
});
