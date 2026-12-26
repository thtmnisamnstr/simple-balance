import { CSV_MEDIA_TYPE, rowsToCsv } from "../shared/csv.js";
import type { Report } from "./api.js";
import { formatDate, sumMoney } from "./money.js";

type ReportCurrency = Report["currencies"][number];

export type ReportColumn = {
  heading: string;
  /** The same column a year before, set beside the one it is compared with. */
  yearBefore: boolean;
  /** The last column of a row, its closing balance or its total. */
  closing: boolean;
};

export type ReportTable = {
  currency: string;
  rows: { entry: ReportCurrency["rows"][number]; cells: string[] }[];
  /** Null where the rows overlap and a sum of them would count money twice. */
  footer: { label: string; cells: string[] } | null;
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
  const named = ({ start, end }: { start: string; end: string }) =>
    report.accumulation === "historical"
      ? formatDate(end)
      : report.buckets.length > 1
        ? formatDate(start)
        : `${formatDate(start)} – ${formatDate(end)}`;
  const before = report.previousBuckets;
  const last = report.accumulation === "historical" ? "Closing" : "Total";
  return [
    ...report.buckets.flatMap((bucket, position) => [
      { heading: named(bucket), yearBefore: false, closing: false },
      ...(before?.[position]
        ? [{ heading: named(before[position]), yearBefore: true, closing: false }]
        : []),
    ]),
    { heading: last, yearBefore: false, closing: true },
    ...(before ? [{ heading: last, yearBefore: true, closing: true }] : []),
  ];
}

const FOOTERS = { historical: "Total held", categories: "Total filed", flow: "Net" };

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
  return report.currencies.map((currency) => {
    const rows = currency.rows.filter((entry) => !leftOut.has(entry.key));
    const added = (cells: (entry: (typeof rows)[number]) => readonly string[], columns: number) =>
      Array.from({ length: columns }, (_, position) =>
        sumMoney(rows.map((entry) => cells(entry)[position] ?? "0")),
      );
    const columns = report.buckets.length;
    const totals = leftOut.size ? added((entry) => entry.values, columns) : currency.totals;
    const before = compared
      ? leftOut.size
        ? added((entry) => entry.previousValues ?? [], columns)
        : (currency.previousTotals ?? [])
      : undefined;
    return {
      currency: currency.currency,
      rows: rows.map((entry) => ({
        entry,
        cells: [
          ...beside(entry.values, compared ? (entry.previousValues ?? []) : undefined),
          ...beside([entry.total], compared ? [entry.previousTotal ?? "0"] : undefined),
        ],
      })),
      footer: currency.totals.length
        ? {
            label:
              report.report === "categories"
                ? FOOTERS.categories
                : report.accumulation === "historical"
                  ? FOOTERS.historical
                  : FOOTERS.flow,
            cells: [
              ...beside(totals, before),
              ...beside(
                [sumMoney(rows.map((entry) => entry.total))],
                compared ? [sumMoney(rows.map((entry) => entry.previousTotal ?? "0"))] : undefined,
              ),
            ],
          }
        : null,
    };
  });
}

export const columnName = ({ heading, yearBefore }: ReportColumn) =>
  yearBefore ? `${heading} (year before)` : heading;

/** The name a row goes by, on screen and in the file. */
export const rowName = (entry: { label: string; archived: boolean }) =>
  entry.archived ? `${entry.label} (archived)` : entry.label;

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
  const headings = columns.map((column) => column.heading);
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
    reportTables(report, leftOut).flatMap(({ currency, rows, footer }) => [
      ...rows.map(({ entry, cells }) => [currency, rowName(entry), ...cells]),
      ...(footer ? [[currency, footer.label, ...footer.cells]] : []),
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
