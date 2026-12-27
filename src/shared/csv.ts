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
import { decimalSeparators, type DecimalSeparator } from "./amounts.js";
import {
  csvDateFormats,
  csvWays,
  markMayBe,
  readCsvAmount,
  readCsvDay,
  readCsvDirection,
  withoutFormulaGuard,
  type CsvAmount,
  type CsvDateFormat,
} from "./csv-cells.js";
import { cleanHumanName, cutText, storableText } from "./names.js";

export { csvDateFormats, type CsvDateFormat };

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

/**
 * The entry's own tags with a comma between them, which no tag's name holds, and
 * its links with a space between them, which no address does. Outside the
 * recognition list for the reason `legs_json` is, and read from
 * `roundtrip_text_json` first for the reason `external_id` is. The tags on a
 * split's parts are only there: 0.2.2 refuses a part of `legs_json` that says
 * more than it knows, and would have lost the split over a tag.
 */
export const APP_CSV_TAGS_COLUMN = "tags";
export const APP_CSV_LINKS_COLUMN = "links";

/**
 * "yes" on an entry that only makes a balance right, and blank on every other.
 * Outside the recognition list for the reason `legs_json` is.
 */
export const APP_CSV_ADJUSTMENT_COLUMN = "balance_adjustment";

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
  const share = { amount: z.string(), note: z.string().nullable().optional() };
  const parsed = z
    .array(
      z.union([
        z
          .object({
            categoryName: z.string().trim().min(1).max(120).nullable().optional(),
            ...share,
          })
          .strict(),
        // A part in another account, by name as the row's own account is. In
        // here rather than beside the split, so that a release that reads no
        // accounts refuses the split: read without one, money that went to a
        // loan would be spending filed under nothing.
        z
          .object({
            accountName: z.string().trim().min(1).max(120),
            externalId: z.string().max(200).nullable().optional(),
            ...share,
          })
          .strict(),
      ]),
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
 * Which character a file's amounts use for decimals. One tuple, as
 * `csvDateFormats` is, so the stage schema, the parser and the import page
 * cannot disagree about the set.
 */
export const csvDecimalSeparators = decimalSeparators;
export type CsvDecimalSeparator = DecimalSeparator;

/**
 * How an import matched a name in the file: to a category that exists, one
 * it will create, one it will widen, or one left for a commit to decide. A
 * payee is only ever matched or new.
 */
export const categoryResolutions = ["existing", "new", "updated", "deferred"] as const;
export type CategoryResolution = (typeof categoryResolutions)[number];
export const payeeResolutions = ["existing", "new"] as const;
export type PayeeResolution = (typeof payeeResolutions)[number];

/** The most values a status column may hold before it is some other column. */
export const MAX_CSV_STATUS_VALUES = 50;

const csvMappingFields = {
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
      "The heading of a single amount column. A minus sign says money went out, unless direction or positiveAmount says otherwise. Map this or the debit and credit pair; amount wins outright when both are mapped, so a row with a blank amount cell stages unfinished even though those columns hold its figure.",
    ),
  positiveAmount: z
    .enum(csvWays)
    .optional()
    .describe(
      "What an amount without a minus is, in the amount column: `in`, the default, or `out` for a file that writes spending that way, as Amex, Discover and Sure do. The preview's neverNegative is true where no amount has a minus, which is a reason to ask.",
    ),
  direction: z
    .string()
    .optional()
    .describe(
      "The heading of a column that says debit or credit, or in or out, read with an amount column that has no signs. A row whose word says neither waits with an issue.",
    ),
  currency: z
    .string()
    .optional()
    .describe(
      "The heading of a column naming each row's currency. It never sets one: a row in another currency than the account it goes to waits with an issue. A sign or code beside the amount is checked the same way with nothing mapped.",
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
  tags: z
    .string()
    .optional()
    .describe(
      "The heading of a column of tags, several to a cell with a comma, a semicolon or a bar between them. One nobody has used is made when its row is committed.",
    ),
  externalId: z
    .string()
    .optional()
    .describe(
      "The heading of the column holding the bank's own reference, which is what keeps a statement from being imported twice. It is an identity, not a hint: pointed at a column that repeats, such as an account number or a running balance, every row after the first looks like one already seen.",
    ),
  status: z
    .string()
    .optional()
    .describe(
      "The heading of a column saying whether each row's money has moved, such as Status or State. Rows with any value outside statusMoved are left out and counted.",
    ),
  statusMoved: z
    .array(z.string().max(200, atMost("A status", 200)))
    .max(MAX_CSV_STATUS_VALUES)
    .optional()
    .describe(
      "The values in the status column that mean the money has moved, ignoring case, with an empty string for a blank cell. The preview's statusValues lists what the column holds.",
    ),
  fee: z
    .string()
    .optional()
    .describe(
      "The heading of a column of fees that are not in the amount already, as Stripe's and Revolut's are not. Each becomes an entry of its own beside the row it was charged on. Leave it unmapped where the amount already has the fee in it, as Venmo's and Wise's do, or it is counted twice.",
    ),
  feeCategory: z
    .string()
    .trim()
    .min(1, enter("a category name"))
    .max(120, atMost("A category name", 120))
    .optional()
    .describe(
      "The category the fees go under, by name, and needed with fee. Matched and made as a category the file names is. Ask the person which.",
    ),
};

export const csvMappingSchema = z
  .object(csvMappingFields)
  .refine((mapping) => Boolean(mapping.amount || mapping.debit || mapping.credit), {
    message: "Map an amount column, or a debit column, or a credit column",
  })
  .refine((mapping) => !mapping.status || mapping.statusMoved?.length, {
    path: ["statusMoved"],
    message: "Say which values of the status column mean the money has moved",
  })
  .refine((mapping) => !mapping.fee || mapping.feeCategory, {
    path: ["feeCategory"],
    message: "Choose the category the fees go under",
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
const csvHeadingGuesses: Readonly<Partial<Record<keyof CsvMapping, readonly string[]>>> = {
  date: [
    ["date", "posted date", "transaction date", "posting date", "post date", "date posted"],
    ["trans. date", "trans date", "completed date", "date completed (utc)", "booking date"],
    ["clearing date", "datetime", "date time", "timestamp", "created utc", "created (utc)"],
    ["created", "postedon", "started date", "date started (utc)", "value date"],
    ["buchungstag", "buchungsdatum", "buchung", "datum", "wertstellung", "wertstellungsdatum"],
  ].flat(),
  description: ["description", "memo", "details", "verwendungszweck", "mededelingen"],
  amount: [
    ["amount", "signed amount", "transaction amount", "amount (total)", "gross", "value"],
    ["net amount", "betrag", "bedrag", "total (inclusive of fees and/or spread)"],
    ["total (inclusive of fees)"],
  ].flat(),
  debit: ["debit", "withdrawal", "money out", "debit amount", "paid out", "outflow", "withdrawals"],
  credit: ["credit", "deposit", "money in", "credit amount", "paid in", "inflow", "deposits"],
  payee: [
    ["payee", "merchant", "description", "name", "memo", "details", "transaction description"],
    ["counter party", "payee name", "partner name", "name of sender/receiver"],
    ["auftraggeber/empfänger", "zahlungsempfänger*in", "empfänger", "naam / omschrijving"],
  ].flat(),
  category: ["category", "spending category", "kategorie"],
  notes: ["notes", "note", "notes and #tags", "notiz"],
  tags: ["tags", "tag", "labels"],
  // The file's own column first. `transaction_id` is the primary key of the
  // ledger the export came from and means nothing here, so guessing it as a
  // bank reference fabricates one and keys the duplicate check on it.
  externalId: ["external_id", "external id", "reference", "fitid"],
};

/**
 * A heading as the guesses compare one: `Trans. Date`, `amount_total` and
 * `Amount (GBP)` as a person would say them. Only a currency comes off the end,
 * because Venmo's `Amount (tip)` is not its amount.
 */
export const csvHeadingKey = (heading: string) =>
  heading
    // Before anything looks for the end of a run of them, which it would do
    // from each one in turn.
    .replace(/\s+/g, " ")
    .replace(/ ?\((?:[A-Z]{3}|\p{Sc})\)$/u, "")
    .replaceAll("_", " ")
    .replace(/ +/g, " ")
    .trim()
    .toLowerCase();

/**
 * A mapping guessed from the headings alone: each field whose heading this
 * recognizes, and nothing for one it does not.
 *
 * A guess rather than a reading: it never looks at a cell, and somebody confirms
 * it against the rows before staging. One heading is offered for one field, the
 * payee choosing first, or a bank's only column of words files every entry under
 * its own payee twice.
 */
export function suggestCsvMapping(headers: readonly string[]): Partial<CsvMapping> {
  const byLowercase = new Map(headers.map((header) => [header.toLowerCase(), header]));
  // The first of two that read alike, so a file with two amount columns is
  // guessed by the one that comes first.
  const byKey = new Map([...headers].reverse().map((header) => [csvHeadingKey(header), header]));
  const taken = new Set<string>();
  const guess = (candidates: readonly string[]) => {
    const match = candidates
      .map((candidate) => byLowercase.get(candidate) ?? byKey.get(candidate))
      .find((header) => header !== undefined && !taken.has(header));
    if (match) taken.add(match);
    return match;
  };
  const { payee = [], ...others } = csvHeadingGuesses;
  const mapped = { payee: guess(payee) } as Record<string, string | undefined>;
  for (const [field, candidates] of Object.entries(others)) mapped[field] = guess(candidates);
  return Object.fromEntries(Object.entries(mapped).filter(([, heading]) => heading));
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
  // What Actual Budget, Quicken, Monarch and YNAB write, then Mint and Sure.
  for (const candidate of ["account", "account name"]) {
    const match = headers.find((header) => csvHeadingKey(header) === candidate);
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
type CsvAccountResolution = (typeof csvAccountResolutions)[number];

export type CsvFileAccount = {
  inputName: string;
  /** How many rows name it, a transfer counting once for each side. */
  rowCount: number;
  /** The currencies the file states for it, where it states any. */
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

/** Another program whose exports are known by their headings. */
export type CsvProgram = {
  id: "firefly" | "actual" | "ynab" | "ynab4" | "monarch" | "sure";
  name: string;
  /** What its export does not carry, for the person to know before they rely on it. */
  leavesOut: string;
};

/**
 * How somebody read the last file with the same headings.
 *
 * Each account has its own, because two banks can name their columns alike and
 * write their signs the other way round. One that read each row's account from
 * a column has no account of its own.
 */
export type CsvRememberedLayout = {
  accountId: string | null;
  accountColumn: string | null;
  mapping: Partial<CsvMapping>;
  dateFormat: CsvDateFormat;
  decimalSeparator: CsvDecimalSeparator;
  usedAt: string;
};

/** What reading the whole file settles that its first rows cannot. */
export type CsvLayoutPreview = {
  /** The lines above the headings, in a file that has any. */
  linesAbove: string[];
  program: CsvProgram | null;
  /** Whether that program's file is read by a reader of its own, with nothing to map. */
  readsItself: boolean;
  /** The orders that read the most of the date column. More than one is a question. */
  dateFormats: CsvDateFormat[];
  decimalSeparators: CsvDecimalSeparator[];
  /** A value the orders above disagree about, or null when none does. */
  dateExample: string | null;
  amountExample: string | null;
  /** What the mapped status column holds, and which of it means money moved. */
  statusValues: { value: string; rowCount: number; moved: boolean }[];
  /** No amount has a minus and nothing else says which way the money went. */
  neverNegative: boolean;
  /** A column of fees nobody has mapped, which the amount may not include. */
  feeColumn: string | null;
  /** The last layout used for each account, and for files that name theirs, newest first. */
  remembered: CsvRememberedLayout[];
};

/** The rows of a file that did not become entries, and why. */
export type CsvLeftOut = {
  /** The status column says their money has not moved. */
  notMoved: number;
  /** What an account here already starts at, or nothing at all. */
  openingBalances: number;
  /** They say neither a day nor an amount. */
  notEntries: number;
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
 * Lines above the headings are part of the file and are counted. Blank lines
 * among the rows are skipped before anything is, so an interior blank leaves
 * the number one low. A trailing blank, which is the common case, comes
 * after everything it could shift.
 */
export function csvFileLine(error: { type?: string; row?: number }, linesAbove = 0): number | null {
  if (typeof error.row !== "number") return null;
  return linesAbove + (error.type === "FieldMismatch" ? error.row + 2 : error.row + 1);
}

/** What a file with nothing in it is told, wherever it was chosen. */
export const EMPTY_FILE = "This file is empty. Export it again, or choose another.";

/** What a file with nothing between its columns is told, which is about no one row. */
const ONE_COLUMN =
  "No comma, semicolon, tab or bar was found between columns, so each line was read as one column. If it should have more, export the file again as CSV.";

export function describeCsv(read: {
  headers: string[];
  delimiter: string;
  rows: Record<string, string>[];
  errors: { type?: string; code?: string; row?: number; message: string }[];
  linesAbove?: number;
}): CsvPreview {
  const { headers, delimiter, rows, errors, linesAbove } = read;
  // Worked out here, beside the headings they are read from, so the page and
  // `preview_csv` are handed one answer by one function rather than each
  // reaching its own from `headers`.
  const simpleBalanceExport = isAppExportCsv(headers);
  return {
    delimiter,
    headers,
    rows,
    errors: errors.map((error) =>
      error.code === "UndetectableDelimiter"
        ? headers.length
          ? ONE_COLUMN
          : EMPTY_FILE
        : `Row ${csvFileLine(error, linesAbove) ?? "?"}: ${error.message}`,
    ),
    simpleBalanceExport,
    suggestedMapping: simpleBalanceExport ? {} : suggestCsvMapping(headers),
  };
}

export type CsvRowAccount =
  | { id: string; currency?: string }
  | { issue: { field: string; message: string } };

export const csvRowDate = (
  row: Record<string, string>,
  options: Pick<CsvNormalizeOptions, "mapping" | "dateFormat">,
) => readCsvDay(csvCell(row, options.mapping.date), options.dateFormat);

/** Which way a row says the money went, in a column of its own or beside the figure. */
export const csvWayOf = (
  row: Record<string, string>,
  mapping: Pick<Partial<CsvMapping>, "direction">,
  { way }: CsvAmount,
) => readCsvDirection(csvCell(row, mapping.direction)) ?? way;

export type CsvNormalizeOptions = {
  mapping: CsvMapping;
  /** Whether the file writes money out with no minus, so that one says something else. */
  outUnsigned?: boolean;
  /** Whether a row's values may be under the wrong headings. */
  runsOver?: (row: Record<string, string>) => boolean;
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
  /** Whether it looks like something here already, or like another row of the file. */
  possibleDuplicate?: boolean;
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

/** Words from a cell, without what an exporter puts in front of one that starts `=`. */
const csvText = (row: Record<string, string>, column: string | undefined) =>
  withoutFormulaGuard(csvCell(row, column).trim()).trim();

/** The tags in one cell. */
export const readCsvTags = (cell: string) =>
  withoutFormulaGuard(cell)
    .split(/[,;|]/)
    .map((name) => cleanHumanName(name))
    .filter(Boolean);

/** Names the date, because a column of them that will not read is one wrong setting. */
const unreadDate = (written: string) =>
  written
    ? `The date "${written.length > 40 ? `${cutText(written, 40)}…` : written}" could not be read. Check the date format, or enter the date yourself.`
    : "The file has no date for this row. Enter one.";

const notANumber = {
  amount: "Amount must be a number. Check the decimal and thousands separators.",
  debit: "Debit must be a number. Check the decimal and thousands separators.",
  credit: "Credit must be a number. Check the decimal and thousands separators.",
};

const zeroAmountPattern = /^-?0(?:\.0+)?$/;

/** Which way a single amount column says the money went, or an issue when it does not. */
function signedAmountType(
  row: Record<string, string>,
  { mapping, outUnsigned }: CsvNormalizeOptions,
  read: CsvAmount,
  issues: { field: string; message: string }[],
): EntryType {
  const { amount, signed } = read;
  const negative = amount.startsWith("-");
  const says = csvWayOf(row, mapping, read);
  if (!mapping.direction && !says) {
    return negative === (mapping.positiveAmount === "out") ? "deposit" : "withdrawal";
  }
  const word = csvCell(row, mapping.direction).trim();
  // A debit of -1.00 among debits of 12.50 is a debit taken back, or it is not.
  if (negative && (says === "in" || (says === "out" && outUnsigned))) {
    issues.push({
      field: "type",
      message: `The file says ${word ? `"${word}"` : `money ${says}`} beside a negative amount, so it says both ways. Choose which it was.`,
    });
  } else if (!says && !signed) {
    issues.push({
      field: "type",
      message: word
        ? `"${word}" does not say whether the money came in or went out. Choose which it was.`
        : "The file does not say whether the money came in or went out. Choose which it was.",
    });
  }
  return says === "in" || (!says && signed && !negative) ? "deposit" : "withdrawal";
}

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
    if (!date) {
      issues.push({ field: "date", message: unreadDate(csvCell(row, mapping.date).trim()) });
    }

    const payee = csvText(row, mapping.payee);
    if (!payee) issues.push({ field: "payee", message: "Payee is required" });
    const description = csvText(row, mapping.description) || null;
    const notes = csvText(row, mapping.notes) || null;
    const externalId = csvText(row, mapping.externalId) || null;
    const tagNames = readCsvTags(csvCell(row, mapping.tags));

    const money = (field: "amount" | "debit" | "credit"): CsvAmount | null => {
      // The amount wins outright, so the pair is not read beside it.
      if (field !== "amount" && mapping.amount) return null;
      const written = csvCell(row, mapping[field]).trim();
      const read = readCsvAmount(written, options.decimalSeparator);
      if (written && !read) {
        issues.push({
          field,
          message: notANumber[field],
        });
      }
      return read;
    };
    const signedAmount = money("amount");
    const debitRead = money("debit");
    const creditRead = money("credit");
    const debit = debitRead?.amount;
    const credit = creditRead?.amount;

    const debitPresent = debit !== undefined && !zeroAmountPattern.test(debit);
    const creditPresent = credit !== undefined && !zeroAmountPattern.test(credit);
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
    if (signedAmount) {
      type = signedAmountType(row, options, signedAmount, issues);
      amount = signedAmount.amount.replace(/^-/, "");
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

    if (options.runsOver?.(row)) {
      amount = null;
      issues.push({
        field: "amount",
        message:
          "This row has more values than the file has headings, as one does with a comma in an amount and no quotes around it. Check it against the file, then fill in its amount.",
      });
    } else if (!amount || !positiveDecimalStringSchema.safeParse(amount).success) {
      issues.push({ field: "amount", message: "A non-zero amount is required" });
    }

    // The file saying which money this is, in a column or beside the figure.
    // The account's currency is the one the entry gets, so a file that says
    // another is put in front of somebody rather than quietly renamed.
    const currency = "id" in account ? account.currency : undefined;
    const written = [
      csvCell(row, mapping.currency).trim(),
      ...[signedAmount, debitPresent && debitRead, creditPresent && creditRead].flatMap((read) =>
        read ? read.marks : [],
      ),
    ];
    const other = currency && written.find((mark) => mark && !markMayBe(mark, currency));
    const unsaid = issues.some((issue) => issue.field === "type");
    if (other) {
      issues.push({
        field: "account",
        message: `The file has this row in ${/^[a-z]{3}$/.test(other) ? other.toUpperCase() : other}, and its account is in ${currency}. Choose an account in that currency, or enter what this one was charged.`,
      });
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
        // What the file contradicts is left blank rather than carried: a row is
        // checked again whenever it is edited, and a full one would pass then
        // without anybody having answered.
        partial: {
          ...(unsaid ? {} : { type }),
          ...(date ? { date } : {}),
          ...(payee ? { payee } : {}),
          ...(amount ? { amount } : {}),
          ...(description ? { description } : {}),
          ...(notes ? { notes } : {}),
          ...(externalId ? { externalId } : {}),
          ...(tagNames.length ? { tagNames } : {}),
          ...(accountId && !other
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
      notes,
      externalId,
      ...(tagNames.length ? { tagNames } : {}),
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
  csv: z.string().overwrite(storableText).min(1, EMPTY_FILE).describe("The file's text."),
  accountColumn: z
    .string()
    .min(1, enter("a column heading"))
    .nullable()
    .optional()
    .describe(
      "The heading of the column naming each row's account, to have `accounts` list what it names. Leave it out and the heading is guessed; null reads no accounts.",
    ),
  // The columns the answer turns on and no others. Each is described where
  // `stage_csv` takes it, one call away, and only named here.
  mapping: z
    .object({
      date: z.string().describe("The date column."),
      amount: z.string().describe("The amount column."),
      direction: z.string().describe("The column saying debit or credit."),
      currency: z.string().describe("The currency column."),
      debit: z.string().describe("The debit column."),
      credit: z.string().describe("The credit column."),
      fee: z.string().describe("The fee column."),
      status: z.string().describe("The status column."),
      statusMoved: csvMappingFields.statusMoved
        .unwrap()
        .describe("The statuses that mean the money has moved."),
    })
    .partial()
    .optional()
    .describe(
      "Columns to read instead of the suggested ones, as in `stage_csv`'s mapping, so that dateFormats, decimalSeparators and statusValues answer for them.",
    ),
});

const accountKeySchema = z
  .string()
  .trim()
  .min(1, enter("an account name"))
  .max(400, atMost("An account name", 400))
  .describe("The name in the file, as `inputName` in the preview gives it.");

const newAccountName = oneLine(
  z.string().trim().min(1, enter("a name")).max(120, atMost("A name", 120)),
);
const newAccountType = z
  .enum(userAccountTypes)
  .describe("What kind of account it is. No file says.");

/**
 * An account to open for the rows no account is named for, which in a file from
 * one bank account is all of them.
 */
export const importNewAccountSchema = z
  .object({
    name: newAccountName.describe("What to call it."),
    type: newAccountType,
    currency: currencyCodeSchema.describe(
      "The currency the file is in. Ask where it does not say.",
    ),
    openingDate: isoDateSchema
      .optional()
      .describe("The day it opens, which is otherwise that of the earliest of its rows."),
  })
  .strict()
  .optional()
  .describe(
    "Open this account for the rows that would go to defaultAccountId, instead of sending one. Needs ledger:write. It opens at zero, or at a starting balance the file gives. The id it was given is in referenceResolution.accounts, under an empty inputName.",
  );
export type ImportNewAccount = NonNullable<z.infer<typeof importNewAccountSchema>>;

/** A row nobody named an account for goes to one account, here already or opened. */
export const NEW_OR_CHOSEN_ACCOUNT =
  "Send defaultAccountId for an account that is here or newAccount for one to open, not both";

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
            "Open an account for it, which needs ledger:write. It opens at zero, or at the starting balance the file gives it.",
          ),
        name: newAccountName
          .optional()
          .describe("Another name to open it under, needed only when its own is taken here."),
        type: newAccountType,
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
      .overwrite(storableText)
      .min(1, EMPTY_FILE)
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
    newAccount: importNewAccountSchema,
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
        "Which column holds which field. Not needed for a Simple Balance export or one from Firefly III, whose columns are already known. `preview_csv` suggests one, and gives the last one used for a file with the same headings.",
      ),
    dateFormat: z
      .enum(csvDateFormats)
      .optional()
      .describe(
        "How to read the dates. Left out, it is worked out from the whole column, and refused where two orders read every date: 03/04/2026 is April 3 under DMY and March 4 under MDY. `preview_csv` lists what fits as dateFormats; ask the person when there is more than one.",
      ),
    decimalSeparator: z
      .enum(csvDecimalSeparators)
      .optional()
      .describe(
        "Whether the file writes 1.234,56 or 1,234.56. Left out, it is worked out from the amounts, and is a point where either reads them all. `preview_csv` lists both as decimalSeparators then, which is a reason to ask: wrong, an amount is out by a factor of a thousand.",
      ),
    dryRun: z
      .boolean()
      .default(false)
      .describe(
        "Parse and validate the whole file, reporting what would be staged, without staging anything.",
      ),
  })
  .refine((input) => input.defaultAccountId || input.newAccount || input.accountColumn, {
    path: ["defaultAccountId"],
    message: "Choose the account the rows go to, or the column that names each row's own",
  })
  .refine((input) => !(input.defaultAccountId && input.newAccount), {
    path: ["newAccount"],
    message: NEW_OR_CHOSEN_ACCOUNT,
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
