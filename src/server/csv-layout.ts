import Papa from "papaparse";
import {
  csvCell,
  csvDecimalSeparators,
  csvHeadingKey,
  csvWayOf,
  isAppExportCsv,
  MAX_CSV_STATUS_VALUES,
  normalizeCsvRows,
  suggestCsvMapping,
  type CsvDecimalSeparator,
  type CsvLayoutPreview,
  type CsvMapping,
  type CsvProgram,
} from "../shared/csv.js";
import {
  dateReadings,
  readCsvAmount,
  readCsvDay,
  readCsvDirection,
  readings,
  type CsvDateFormat,
} from "../shared/csv-cells.js";
import { currencyCodeSchema } from "../shared/domain.js";
import { csvNewline, EXTRA } from "./csv-worker.js";
import { validationError } from "./services/errors.js";

/**
 * How a CSV nobody here has seen before is laid out: where its headings are,
 * which program wrote it, which column holds what, and how its dates and
 * amounts are to be read.
 */

type CsvRow = Record<string, string>;

/** How much of a file is looked at for its headings, and how many lines of it. */
const HEADING_CHARACTERS = 64 * 1024;
const HEADING_LINES = 60;

const dateHeadings = new Set(
  [
    ["date", "posted date", "transaction date", "posting date", "post date", "date posted"],
    ["trans. date", "trans date", "booking date", "clearing date", "value date", "completed date"],
    ["date completed (utc)", "datetime", "date time", "timestamp", "created", "created utc"],
    ["created (utc)", "postedon", "started date", "date started (utc)", "available on utc"],
    ["datum", "buchung", "buchungstag", "buchungsdatum", "wertstellung", "wertstellungsdatum"],
  ].flat(),
);
const moneyHeadings = new Set(
  [
    ["amount", "signed amount", "transaction amount", "amount (total)", "gross", "net amount"],
    ["value", "subtotal", "debit", "debit amount", "outflow", "withdrawal", "withdrawals"],
    ["money out", "paid out", "credit", "credit amount", "inflow", "deposit", "deposits"],
    ["money in", "paid in", "betrag", "bedrag", "total (inclusive of fees and/or spread)"],
    ["total (inclusive of fees)"],
  ].flat(),
);

/** A row of headings has to name a day and some money, or it is a row of something else. */
const readsAsHeadings = (cells: readonly string[]) => {
  const keys = cells.map(csvHeadingKey);
  return keys.some((key) => dateHeadings.has(key)) && keys.some((key) => moneyHeadings.has(key));
};

const holdsDay = (cell: string) =>
  /\d/.test(cell) &&
  (readCsvDay(cell, "YMD") ?? readCsvDay(cell, "MDY") ?? readCsvDay(cell, "DMY")) !== null;

const holdsValue = (cell: string) =>
  holdsDay(cell) ||
  (/\d/.test(cell) && (readCsvAmount(cell, ".") ?? readCsvAmount(cell, ",")) !== null);

export type CsvTable = {
  /** The file from its row of headings on. */
  csv: string;
  /** Known only where looking for the headings settled it. */
  delimiter?: string;
  /** The lines before the headings, blank ones included. */
  linesAbove: string[];
  /** Whether the headings are ones put on a file that starts with a transaction. */
  headingsAdded?: boolean;
};

/**
 * The file from its headings on, and what came before them.
 *
 * Banks and payment apps put the account, the dates and a disclaimer first. A
 * file whose first line will do is never looked into further, and neither is
 * one whose first line holds every heading the caller has already mapped, so
 * nothing that worked before this did is read any other way.
 */
export function findCsvTable(csv: string, mapped: readonly string[] = []): CsvTable {
  const text = csv.startsWith("\ufeff") ? csv.slice(1) : csv;
  const head = text.slice(0, HEADING_CHARACTERS);
  const linesOf = (delimiter?: string) => {
    const lines: { cells: string[]; start: number; delimiter: string }[] = [];
    let start = 0;
    Papa.parse<string[]>(head, {
      delimiter,
      newline: csvNewline(head),
      preview: HEADING_LINES,
      step: ({ data, meta }) => {
        const cells = data.map((cell) => cell.trim());
        lines.push({ cells, start, delimiter: meta.delimiter });
        start = meta.cursor;
      },
    });
    return lines;
  };
  const from = (start: number, delimiter: string): CsvTable => ({
    csv: text.slice(start),
    delimiter,
    linesAbove: text.slice(0, start).split(/\r?\n/).slice(0, -1),
  });

  const whole: CsvTable = { csv: text, linesAbove: [] };
  // Our own file is comma-separated whatever is in its notes.
  if (isAppExportCsv(linesOf(",")[0]?.cells ?? [])) return { ...whole, delimiter: "," };
  const sniffed = linesOf();
  const first = sniffed.find(({ cells }) => cells.some(Boolean));
  if (!first || readsAsHeadings(first.cells)) return whole;
  if (mapped.length && mapped.every((heading) => first.cells.includes(heading))) return whole;

  const delimiters = [",", ";", "\t", "|"];
  for (const delimiter of delimiters) {
    const line = linesOf(delimiter).find(({ cells }) => readsAsHeadings(cells));
    if (line) return from(line.start, delimiter);
  }
  // Wells Fargo and TD write no headings, and the first transaction was taken for
  // them: it named the columns and was in none of the rows.
  const second = sniffed.slice(sniffed.indexOf(first) + 1).find(({ cells }) => cells.some(Boolean));
  const day = first.cells.findIndex(holdsDay);
  const isEntry =
    day >= 0 &&
    first.cells.some((cell, at) => at !== day && holdsValue(cell)) &&
    (!second || holdsDay(second.cells[day] ?? ""));
  // As wide as most of the file, because the first row may be the one a comma has
  // cut in two, and one as wide as its headings is a row nothing is wrong with.
  const widths = sniffed
    .filter(({ cells }) => cells.some(Boolean))
    .map(({ cells }) => cells.length);
  const timesSeen = (width: number) => widths.filter((other) => other === width).length;
  const width = widths.reduce((most, one) => (timesSeen(one) > timesSeen(most) ? one : most));
  const headings = Array.from({ length: width }, (_, at) => `Column ${at + 1}`).join(
    first.delimiter,
  );
  const ending = /\r\n|\n|\r/.exec(text)?.[0] ?? "\n";
  const unfound: CsvTable = isEntry
    ? {
        csv: `${headings}${ending}${text}`,
        delimiter: first.delimiter,
        linesAbove: [],
        headingsAdded: true,
      }
    : whole;
  // Headings in a language nobody listed: the first line as wide as the table
  // that holds no day and no figure, below something narrower. A first line as
  // wide as the rest is the headings, however its cells would split at some
  // other mark.
  const filledIn = (lines: readonly { cells: string[] }[]) =>
    lines.map(({ cells }) => cells.filter(Boolean).length);
  const already = filledIn(sniffed.slice(sniffed.indexOf(first)));
  if (already[0]! > 1 && already[0]! >= Math.max(...already) - 1) return unfound;
  for (const delimiter of delimiters) {
    const lines = linesOf(delimiter).filter(({ cells }) => cells.some(Boolean));
    const filled = filledIn(lines);
    const widest = Math.max(...filled);
    if (widest < 3 || filled[0]! >= widest - 1) continue;
    const at = lines.findIndex(
      ({ cells }, index) =>
        filled[index]! >= widest - 1 &&
        !cells.some(holdsValue) &&
        lines[index + 1]?.cells.length === cells.length &&
        lines[index + 1]!.cells.some(holdsValue),
    );
    if (at > 0) return from(lines[at]!.start, delimiter);
  }
  return unfound;
}

/**
 * The programs whose exports are known by their headings.
 *
 * Known rather than guessed at because each has something its headings do not
 * say: Sure writes spending without a minus, Actual writes the total of a split
 * beside its parts, and Firefly III names both sides of every entry.
 */
const programs: readonly (CsvProgram & {
  headings: readonly string[];
  mapping?: Partial<CsvMapping>;
})[] = [
  {
    id: "firefly",
    name: "Firefly III",
    headings: ["journal_id", "type", "amount", "source_name", "source_type", "destination_type"],
    leavesOut:
      "Budgets, bills and attachments are not in it. Each part of a split arrives as an entry of its own.",
  },
  {
    id: "actual",
    name: "Actual Budget",
    headings: ["account", "payee", "notes", "category_group", "split_amount", "cleared"],
    leavesOut:
      "It names no currency, and budgets, schedules and rules are not in it. Each part of a split arrives as an entry of its own.",
  },
  {
    id: "ynab",
    name: "YNAB",
    headings: ["account", "flag", "payee", "category group/category", "outflow", "inflow"],
    leavesOut:
      "It names no currency, and the plan is a separate file that is not read. Each part of a split arrives as an entry of its own.",
  },
  {
    id: "ynab4",
    name: "YNAB 4",
    headings: ["account", "flag", "payee", "master category", "sub category", "outflow", "inflow"],
    mapping: { category: "Sub Category" },
    leavesOut:
      "It names no currency, and the budget is a separate file that is not read. Each part of a split arrives as an entry of its own.",
  },
  {
    id: "monarch",
    name: "Monarch Money",
    headings: ["merchant", "category", "account", "original statement", "amount", "tags"],
    mapping: { payee: "Merchant", description: "Original Statement" },
    leavesOut:
      "It names no currency and has no opening balances. Budgets, goals and rules are not in it.",
  },
  {
    id: "sure",
    name: "Sure",
    headings: ["date", "account_name", "amount", "name", "category", "tags", "notes", "currency"],
    mapping: { payee: "name", positiveAmount: "out" },
    leavesOut: "It has no opening balances, and budgets, rules and trades are not brought across.",
  },
];

/** The program that wrote this file, where its headings say so. */
export function csvProgramOf(headers: readonly string[]) {
  if (isAppExportCsv(headers)) return null;
  const here = new Set(headers.map((header) => header.toLowerCase()));
  return programs.find(({ headings }) => headings.every((heading) => here.has(heading))) ?? null;
}

/**
 * Card files that write what was spent without a minus and a payment with one,
 * each known by headings no other file here has: Amex, Discover, Apple Card and
 * Copilot. Read the usual way round, every purchase in one is income.
 */
const spendingUnsigned: readonly (readonly string[])[] = [
  ["card member", "extended details"],
  ["trans. date", "post date"],
  ["clearing date", "purchased by"],
  ["parent category", "excluded", "recurring"],
];

const present = (rows: readonly CsvRow[], column: string | undefined) =>
  column ? rows.map((row) => csvCell(row, column).trim()).filter(Boolean) : [];

/** Headings that hold a bank's own reference, where no value in them repeats. */
const referenceHeadings = [
  ["external id", "reference", "fitid", "transaction id", "balance transaction id"],
  ["transferwise id", "reference number", "id"],
].flat();
const directionHeadings = [
  ["transaction type", "credit debit indicator", "debit/credit", "credit/debit", "dr/cr", "cr/dr"],
  ["af bij", "soll/haben", "direction", "type", "details"],
].flat();
const statusHeadings = ["status", "state", "cleared", "pending"];
const feeHeadings = ["fee", "fees", "transaction fee"];

const notMoved = new Set(
  [
    ["pending", "declined", "failed", "reverted", "reversed", "cancelled", "canceled", "expired"],
    ["denied", "refused", "rejected", "void", "voided", "in progress", "processing", "incomplete"],
    ["on hold", "unposted", "scheduled", "vorgemerkt"],
  ].flat(),
);

/**
 * Whether a row marked with this value is money that has moved.
 *
 * Only a word known to mean otherwise is left out, so a status nobody has seen
 * arrives in the queue, where somebody can look at it.
 */
const hasMoved = (heading: string, value: string) =>
  csvHeadingKey(heading) === "pending"
    ? !["true", "yes", "y", "1", "pending"].includes(value.trim().toLowerCase())
    : !notMoved.has(value.trim().toLowerCase());

/**
 * How many headings are guessed from. The most any program here writes is
 * dozens, each guess is made against every one of them, and a file of nothing
 * but commas had everybody else waiting while it was.
 */
const GUESSED_HEADINGS = 1000;

/** A mapping guessed from the headings, then held to what the columns contain. */
export function suggestCsvLayout(every: readonly string[], rows: readonly CsvRow[]) {
  const headers = every.slice(0, GUESSED_HEADINGS);
  const program = csvProgramOf(headers);
  const mapping: Partial<CsvMapping> = { ...suggestCsvMapping(headers), ...program?.mapping };
  const spare = (headings: readonly string[]) =>
    headings.flatMap((heading) =>
      headers.filter(
        (header) =>
          csvHeadingKey(header) === heading &&
          !(Object.values(mapping) as unknown[]).includes(header),
      ),
    );

  // The merchant is blank on every line that is not a card payment in a file
  // from Wise, and the description beside it never is.
  if (!program && mapping.payee && present(rows, mapping.payee).length * 2 < rows.length) {
    const fuller = [mapping.description, ...spare(["name", "reference"])].find(
      (column) => column && present(rows, column).length * 2 >= rows.length,
    );
    if (fuller) mapping.payee = fuller;
    if (fuller === mapping.description) delete mapping.description;
  }
  // Chase has the word DEBIT or CREDIT under "Details".
  const descriptions = present(rows, mapping.description);
  if (descriptions.length && descriptions.every((value) => readCsvDirection(value))) {
    delete mapping.description;
  }
  // Barclays calls the column that says DEBIT or CREDIT its category.
  const categories = present(rows, mapping.category);
  if (categories.length && categories.every((value) => readCsvDirection(value))) {
    delete mapping.category;
  }
  const keys = new Set(headers.map(csvHeadingKey));
  if (spendingUnsigned.some((headings) => headings.every((heading) => keys.has(heading)))) {
    mapping.positiveAmount = "out";
  }
  delete mapping.externalId;
  mapping.externalId = spare(referenceHeadings).find((column) => {
    // The primary key of whichever ledger wrote the file, which means nothing
    // here, unless a bank spelled it with a space.
    if (column.toLowerCase() === "transaction_id") return false;
    const values = present(rows, column);
    return values.length > 0 && new Set(values).size === values.length;
  });
  mapping.currency ??= spare(["currency", "währung", "currency code"]).find((column) =>
    present(rows, column).every((value) => /^[a-z]{3}$/i.test(value)),
  );
  if (mapping.amount) {
    const figures = rows.flatMap((row) => {
      const read = readEither(csvCell(row, mapping.amount));
      return read ? [{ row, read }] : [];
    });
    // One reversal with a minus on it does not make the rest say which way they
    // went, so what settles it is an amount without one beside a word for out.
    const unsigned = figures.filter(({ read }) => !read.signed && !read.way && isNonZero(read));
    mapping.direction = spare(directionHeadings).find((column) => {
      const values = present(rows, column);
      return (
        values.length > 0 &&
        values.every((value) => readCsvDirection(value) !== null) &&
        (figures.every(({ read }) => !read.signed) ||
          unsigned.some(({ row }) => readCsvDirection(csvCell(row, column)) === "out"))
      );
    });
  }
  const status = spare(statusHeadings).find((column) =>
    present(rows, column).some((value) => !hasMoved(column, value)),
  );
  if (status) {
    const values = csvStatusValues(rows, status);
    if (values.length <= MAX_CSV_STATUS_VALUES) {
      mapping.status = status;
      mapping.statusMoved = values.flatMap(({ value, moved }) => (moved ? [value] : []));
    }
  }
  const feeColumn =
    spare(feeHeadings).find((column) =>
      present(rows, column).some((value) => isNonZero(readEither(value))),
    ) ?? null;
  const settled = Object.fromEntries(
    Object.entries(mapping).filter(([, value]) => value !== undefined),
  ) as Partial<CsvMapping>;
  return { program, mapping: settled, feeColumn };
}

const readEither = (value: string) => readCsvAmount(value, ".") ?? readCsvAmount(value, ",");
const isNonZero = (read: { amount: string } | null) => read !== null && /[1-9]/.test(read.amount);

/**
 * What a status column holds, most first, and which of it means money moved.
 *
 * `moved` is the whole answer where it comes alone. Beside `leftOut` it is what
 * was said about some other file, and a value in neither is judged as a new one.
 */
export function csvStatusValues(
  rows: readonly CsvRow[],
  column: string,
  moved?: readonly string[],
  leftOut?: readonly string[],
): { value: string; rowCount: number; moved: boolean }[] {
  const counts = new Map<string, number>();
  for (const row of rows) {
    const value = csvCell(row, column).trim();
    counts.set(value, (counts.get(value) ?? 0) + 1);
  }
  const chosen = moved && new Set(moved.map(statusKey));
  const others = leftOut && new Set(leftOut.map(statusKey));
  const isMoved = (value: string) => {
    if (chosen?.has(statusKey(value))) return true;
    const answered = others ? others.has(statusKey(value)) : chosen !== undefined;
    return !answered && hasMoved(column, value);
  };
  return [...counts]
    .map(([value, rowCount]) => ({ value, rowCount, moved: isMoved(value) }))
    .sort((left, right) => right.rowCount - left.rowCount);
}

const statusKey = (value: string) => value.trim().toLowerCase();

export function assertStatusColumn(rows: readonly CsvRow[], column: string) {
  const values = new Set(rows.map((row) => statusKey(csvCell(row, column))));
  if (values.size <= MAX_CSV_STATUS_VALUES) return;
  throw validationError(
    `"${column}" holds ${values.size.toLocaleString("en-US")} different values, so it does not say whether money moved. Choose another column.`,
    { field: "mapping.status", limit: MAX_CSV_STATUS_VALUES, count: values.size },
  );
}

const amountColumns = (mapping: Partial<CsvMapping>) =>
  mapping.amount
    ? [mapping.amount, mapping.fee]
    : [mapping.debit, mapping.credit, mapping.fee].filter(Boolean);

/**
 * The currency a row is in, where the file says so in a word for one currency
 * and no other: a code in its own column or beside the amount, or a euro sign.
 * A dollar sign is a dozen, so it is left for the account to be checked against.
 */
export function csvRowCurrency(row: CsvRow, mapping: Partial<CsvMapping>): string | null {
  const stated = currencyCodeSchema.safeParse(csvCell(row, mapping.currency).trim().toUpperCase());
  if (stated.success) return stated.data;
  const columns = mapping.amount ? [mapping.amount] : [mapping.debit, mapping.credit];
  for (const column of columns) {
    for (const mark of readEither(csvCell(row, column))?.marks ?? []) {
      if (mark === "€") return "EUR";
      if (currencies.has(mark.toUpperCase())) return mark.toUpperCase();
    }
  }
  return null;
}

/** The codes there are, so that the "CR" or "DEB" beside a figure is not one. */
const currencies = new Set(Intl.supportedValuesOf("currency"));

/** How the mapped columns' dates and amounts can be read, over every row of the file. */
export function readCsvLayout(
  rows: readonly CsvRow[],
  mapping: Partial<CsvMapping>,
): Pick<
  CsvLayoutPreview,
  | "dateFormats"
  | "decimalSeparators"
  | "dateExample"
  | "amountExample"
  | "statusValues"
  | "neverNegative"
> {
  const dates = dateReadings(present(rows, mapping.date), readCsvDay);
  const amounts = readings(
    amountColumns(mapping).flatMap((column) => present(rows, column)),
    csvDecimalSeparators,
    (value, separator) => readCsvAmount(value, separator)?.amount ?? null,
  );
  const signed = mapping.amount && !mapping.direction ? present(rows, mapping.amount) : [];
  return {
    dateFormats: dates.ways,
    decimalSeparators: amounts.ways,
    dateExample: dates.example,
    amountExample: amounts.example,
    statusValues: mapping.status ? csvStatusValues(rows, mapping.status, mapping.statusMoved) : [],
    neverNegative:
      signed.length > 0 &&
      !signed.some((value) => {
        const read = readEither(value);
        return read?.amount.startsWith("-") || read?.way === "out";
      }),
  };
}

export type CsvReadingOptions = {
  mapping: CsvMapping;
  dateFormat: CsvDateFormat;
  decimalSeparator: CsvDecimalSeparator;
};

export type CsvOpening = { row: CsvRow; date: string | null; amount: string };

/** The rows a file comes to, once what is not an entry of its own is out of it. */
export type CsvEntries = {
  rows: CsvRow[];
  /** The rows that stand for a fee, each a copy of the row it was charged on. */
  fees: ReadonlySet<CsvRow>;
  /** Which of the rows say what an account held before the file starts. */
  openings: CsvOpening[];
  /** Rows whose status says the money has not moved. */
  notMoved: number;
  /** Rows with neither a day nor any money, such as a balance or a disclaimer. */
  notEntries: number;
  /** Every row that says something about an account. */
  about: CsvRow[];
};

/**
 * The rows that are about money that has moved, and how many are not.
 *
 * Asked apart from what they come to, because the accounts a file names have to
 * be listed before anybody has said how its dates are read.
 */
export function rowsThatMoved(fileRows: readonly CsvRow[], mapping: Partial<CsvMapping>) {
  const { status, statusMoved } = mapping;
  const moved = statusMoved && new Set(statusMoved.map(statusKey));
  const kept = status
    ? fileRows.filter((row) => {
        const value = csvCell(row, status);
        return moved ? moved.has(statusKey(value)) : hasMoved(status, value);
      })
    : fileRows;
  const says = [mapping.date, mapping.amount, mapping.debit, mapping.credit, mapping.fee];
  const speaking = kept.filter((row) => says.some((column) => csvCell(row, column).trim()));
  // A mapping that names a heading the file lacks reads blank on every row, and
  // a file is not empty because of a misspelling.
  const about = speaking.length ? speaking : [...kept];
  return {
    about,
    notMoved: fileRows.length - kept.length,
    notEntries: kept.length - about.length,
  };
}

/** The programs that write what an account held as an entry with this payee. */
const startingBalance = new Set(["actual", "ynab", "ynab4"]);

export function csvEntries(
  fileRows: readonly CsvRow[],
  headers: readonly string[],
  options: CsvReadingOptions,
): CsvEntries {
  const { mapping, decimalSeparator } = options;
  const program = csvProgramOf(headers);
  const amountIn = (row: CsvRow, column: string | undefined) =>
    readCsvAmount(csvCell(row, column), decimalSeparator);

  /** Whether a row has a figure in it, or something in place of one that nobody can read. */
  const saysMoney = (row: CsvRow) =>
    [mapping.amount, mapping.debit, mapping.credit].some((column) => {
      const read = amountIn(row, column);
      return read ? isNonZero(read) : Boolean(csvCell(row, column).trim());
    });

  const { about, ...leftOut } = rowsThatMoved(fileRows, mapping);
  const rows: CsvRow[] = [];
  const fees = new Set<CsvRow>();
  const openings: CsvOpening[] = [];
  for (const row of about) {
    // The total of a split, whose parts are rows of their own below it.
    if (
      program?.id === "actual" &&
      !isNonZero(amountIn(row, "Amount")) &&
      isNonZero(amountIn(row, "Split_Amount"))
    ) {
      continue;
    }
    if (
      program &&
      startingBalance.has(program.id) &&
      csvCell(row, mapping.payee).trim().toLowerCase() === "starting balance"
    ) {
      const [read] = normalizeCsvRows([row], { ...options, defaultAccountId: "" });
      const { type, amount, date } = (read!.draft ?? read!.partial) as Record<string, unknown>;
      // One that cannot be read is a row like any other, which waits for
      // somebody to read it.
      if (typeof amount === "string" || !saysMoney(row)) {
        openings.push({
          row,
          date: typeof date === "string" ? date : null,
          amount: typeof amount === "string" ? (type === "deposit" ? amount : `-${amount}`) : "0",
        });
      }
      rows.push(row);
      continue;
    }
    const fee = isNonZero(amountIn(row, mapping.fee));
    const money = saysMoney(row);
    // A row that is nothing but a fee, as a bank's monthly charge is.
    if (!fee || money) rows.push(row);
    if (fee) {
      const charged = { ...row };
      fees.add(charged);
      rows.push(charged);
    }
  }
  return { rows, fees, openings, about, ...leftOut };
}

/**
 * Which rows have more values than the file has headings, so that the amount may
 * be another value or a part of one.
 *
 * `Rent,-1,200.00` with no quotes is an amount of -1, and it looks right. Every
 * row alike is a file with a column it never named, unless the figure goes on in
 * the value after it, as `-12,50` does in a file of nothing else.
 */
export function rowsRunOver(rows: readonly CsvRow[], mapping: CsvMapping) {
  const extra = (row: CsvRow) => [(row[EXTRA] as string | string[] | undefined) ?? []].flat();
  const alike =
    rows.length > 1 && rows.every((row) => extra(row).length === extra(rows[0]!).length);
  const figures = [mapping.amount, mapping.debit, mapping.credit];
  const isCut = (row: CsvRow) => {
    const cells = Object.entries(row).flatMap(([heading, value]) =>
      [value].flat().map((cell) => ({ heading, cell })),
    );
    return cells.some(
      ({ heading, cell }, at) =>
        figures.includes(heading) &&
        /^\D*\d+$/.test(cell) &&
        /^\d{1,3}(?:\.\d+)?$/.test(cells[at + 1]?.cell ?? ""),
    );
  };
  return (row: CsvRow) =>
    extra(row).length > 0 && ((!alike && extra(row).some(Boolean)) || isCut(row));
}

/** Whether any row says money out beside an amount with no minus. */
export const outIsUnsigned = (
  rows: readonly CsvRow[],
  { mapping, decimalSeparator }: Pick<CsvReadingOptions, "mapping" | "decimalSeparator">,
) =>
  rows.some((row) => {
    const read = readCsvAmount(csvCell(row, mapping.amount), decimalSeparator);
    return isNonZero(read) && !read!.signed && csvWayOf(row, mapping, read!) === "out";
  });

/**
 * How the fee column writes a fee that was charged.
 *
 * Stripe writes one without a minus and PayPal with one. Most fees in a file
 * are charges, so whichever sign most of them have is a charge and the other is
 * one given back.
 */
export function feeIsNegative(
  rows: readonly CsvRow[],
  column: string,
  separator: CsvDecimalSeparator,
) {
  let negative = 0;
  let positive = 0;
  for (const value of present(rows, column)) {
    const read = readCsvAmount(value, separator);
    if (!isNonZero(read)) continue;
    if (read!.amount.startsWith("-")) negative += 1;
    else positive += 1;
  }
  return negative > positive;
}
