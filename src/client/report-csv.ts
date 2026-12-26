import { CSV_MEDIA_TYPE, rowsToCsv } from "../shared/csv.js";
import type { Report } from "./api.js";
import { formatDate, sumMoney } from "./money.js";

type ReportCurrency = Report["currencies"][number];

export type ReportColumn = {
  heading: string;
  /** The heading as the page may break it: between two dates and never in one. */
  parts: readonly string[];
  /** The same column a year before, set beside the one it is compared with. */
  yearBefore: boolean;
  /** The last column of a row, its closing balance or its total. */
  closing: boolean;
};

export type ReportTable = {
  currency: string;
  rows: { entry: ReportCurrency["rows"][number]; cells: string[] }[];
  /** None where the rows overlap and a sum of them would count money twice. */
  footers: { label: string; cells: string[] }[];
};

/** `a, b` and `x, y` as `a, x, b, y`: each figure beside the one a year before. */
const beside = (now: readonly string[], before: readonly string[] | undefined) =>
  now.flatMap((value, position) => (before ? [value, before[position] ?? "0"] : [value]));

/**
 * The columns of a report, in the order they are on screen.
 *
 * A balance is as of a day, the last of its period; a period's movement is
 * between two. Headed with the first, a January column of closing balances said
 * "Jan 1" over the figure for the 31st. A single wide column of movement headed
 * with only its first day reads as a report about that day rather than about
 * everything up to now.
 */
export function reportColumns(report: Report): ReportColumn[] {
  const headed = (...parts: string[]) => ({ heading: parts.join(" "), parts });
  const named = ({ start, end }: { start: string; end: string }) =>
    report.accumulation === "historical"
      ? headed(formatDate(end))
      : report.buckets.length > 1
        ? headed(formatDate(start))
        : headed(`${formatDate(start)} –`, formatDate(end));
  const before = report.previousBuckets;
  const last = report.accumulation === "historical" ? "Closing" : "Total";
  return [
    ...report.buckets.flatMap((bucket, position) => [
      { ...named(bucket), yearBefore: false, closing: false },
      ...(before?.[position]
        ? [{ ...named(before[position]), yearBefore: true, closing: false }]
        : []),
    ]),
    { ...headed(last), yearBefore: false, closing: true },
    ...(before ? [{ ...headed(last), yearBefore: true, closing: true }] : []),
  ];
}

/**
 * What is added up under the rows, and what the sum is called.
 *
 * Categories count what was earned and what was spent both as amounts, so one
 * sum of the two was income plus spending, which answers no question. It gets
 * two, in the year summary's words for the same two figures. The trial
 * balance's sum is a check and not something anybody holds.
 */
const footersOf = (report: Report): { label: string; kind?: string }[] =>
  report.report === "categories"
    ? [
        { label: "Total income", kind: "income" },
        { label: "Total spending", kind: "expense" },
      ]
    : report.report === "tags"
      ? []
      : report.report === "trial-balance"
        ? [{ label: "Total, zero when the books are whole" }]
        : [{ label: report.accumulation === "historical" ? "Total held" : "Net" }];

/**
 * A report's tables as they are drawn, one per currency.
 *
 * Built once for the page and for the file it downloads, so the file cannot
 * hold a row the page left out. With rows left out the footer is added up again
 * from the ones on screen, exactly, because one summing rows the view has
 * hidden would disagree with every column above it.
 *
 * A row's last cell is its sum for a movement and its closing for a balance, so
 * the last footer cell is the sum of those either way: the grand total of a
 * flow, and what is held at the close.
 */
export function reportTables(
  report: Report,
  leftOut: { has: (key: string) => boolean; size: number },
): ReportTable[] {
  const compared = report.previousBuckets !== undefined;
  const columns = report.buckets.length;
  return report.currencies.map((currency) => {
    const rows = currency.rows.filter((entry) => !leftOut.has(entry.key));
    return {
      currency: currency.currency,
      rows: rows.map((entry) => ({
        entry,
        cells: [
          ...beside(entry.values, compared ? (entry.previousValues ?? []) : undefined),
          ...beside([entry.total], compared ? [entry.previousTotal ?? "0"] : undefined),
        ],
      })),
      footers: footersOf(report).flatMap(({ label, kind }) => {
        const summed = kind ? rows.filter((entry) => entry.kind === kind) : rows;
        // A side with nothing on it is left out, as the year summary leaves it.
        if (kind && !summed.length) return [];
        const added = (cells: (entry: (typeof rows)[number]) => readonly string[]) =>
          Array.from({ length: columns }, (_, position) =>
            sumMoney(summed.map((entry) => cells(entry)[position] ?? "0")),
          );
        const whole = !kind && !leftOut.size;
        return {
          label,
          cells: [
            ...beside(
              whole ? currency.totals : added((entry) => entry.values),
              compared
                ? whole
                  ? (currency.previousTotals ?? [])
                  : added((entry) => entry.previousValues ?? [])
                : undefined,
            ),
            ...beside(
              [sumMoney(summed.map((entry) => entry.total))],
              compared ? [sumMoney(summed.map((entry) => entry.previousTotal ?? "0"))] : undefined,
            ),
          ],
        };
      }),
    };
  });
}

export const columnName = ({ heading, yearBefore }: ReportColumn) =>
  yearBefore ? `${heading} (year before)` : heading;

/**
 * Which side a row of Categories or Tags is on, or null where that is said.
 *
 * Both sides are drawn as amounts, so nothing else tells Salary from Rent. A
 * category on both is two rows the server has already named apart, in these
 * same words, and the other reports' rows are named for what they are.
 */
export const rowSide = (
  report: Pick<Report, "report">,
  { kind, label }: { kind: string | null; label: string },
) =>
  (report.report === "categories" || report.report === "tags") &&
  kind !== null &&
  !label.endsWith(`(${kind})`)
    ? kind
    : null;

/** The name a row goes by, on screen and in the file. */
export const rowName = (entry: { label: string; archived: boolean }, side: string | null = null) =>
  [entry.label, side && `(${side})`, entry.archived && "(archived)"].filter(Boolean).join(" ");

/**
 * Lines of cells as a CSV, under headings that each name one column.
 *
 * `words` are the columns holding somebody's own text, and only those are
 * guarded against being read as a formula: guarding a figure would put an
 * apostrophe in front of every negative one, and a spreadsheet would then add
 * the column up without them.
 */
export function linesToCsv(
  columns: readonly { heading: string; words?: boolean }[],
  lines: readonly (readonly string[])[],
): string {
  // A date's own reading order is for a page of prose around it (`isolated` in
  // money.ts). Alone in a cell it has none to be mixed up with, and the marks
  // would be two characters in a column name that nobody could see or search for.
  const headings = columns.map((column) => column.heading.replaceAll(/[\u2068\u2069]/g, ""));
  return rowsToCsv(
    lines.map((line) => Object.fromEntries(headings.map((heading, at) => [heading, line[at]]))),
    columns.filter((column) => column.words).map((column) => column.heading),
    headings,
  );
}

/** A report as it is on screen, the currencies one after another. */
export function reportCsv(
  report: Report,
  rowHeading: string,
  leftOut: Parameters<typeof reportTables>[1],
): string {
  return linesToCsv(
    [
      { heading: "Currency" },
      { heading: rowHeading, words: true },
      ...reportColumns(report).map((column) => ({ heading: columnName(column) })),
    ],
    reportTables(report, leftOut).flatMap(({ currency, rows, footers }) => [
      ...rows.map(({ entry, cells }) => [
        currency,
        rowName(entry, rowSide(report, entry)),
        ...cells,
      ]),
      ...footers.map((footer) => [currency, footer.label, ...footer.cells]),
    ]),
  );
}

/**
 * Hand the page's own CSV over as a download.
 *
 * With a byte-order mark, which the exports the server writes do without: this
 * one is opened in a spreadsheet and never imported here, and without a mark
 * Excel reads a payee named Café in the machine's own code page.
 */
export function saveCsv(csv: string, name: string): void {
  const url = URL.createObjectURL(new Blob(["\ufeff", csv], { type: CSV_MEDIA_TYPE }));
  const link = document.createElement("a");
  link.href = url;
  link.download = name;
  link.click();
  URL.revokeObjectURL(url);
}
