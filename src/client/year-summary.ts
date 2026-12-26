import type { CounterKind } from "../shared/domain.js";
import type { Report, ReportEntry } from "./api.js";
import { moneyRemainder, sumMoney } from "./money.js";
import { linesToCsv, rowName } from "./report-csv.js";

export type SummaryLine = {
  key: string;
  label: string;
  archived: boolean;
  amount: string;
  before: string;
  /** What the figure is made of, or null while the page is not listing it. */
  entries: ReportEntry[] | null;
};

export type SummarySide = {
  kind: CounterKind;
  title: string;
  lines: SummaryLine[];
  total: string;
  before: string;
};

export type YearSummary = {
  currency: string;
  sides: SummarySide[];
  net: string;
  before: string;
};

const SIDES = [
  { kind: "income", title: "Income" },
  { kind: "expense", title: "Spending" },
] as const;

/**
 * The categories report as two lists with a sum under each, one per currency.
 *
 * The figures are the report's own, so a line here and the same category on
 * Categories say the same thing. That report counts what was spent as an amount
 * and not as a loss, so the net is income less spending and never the sum of
 * the two. A side with nothing on it is left out rather than drawn with a zero
 * under an empty heading.
 */
export function yearSummaries(
  report: Report,
  entries: readonly ReportEntry[] | null,
): YearSummary[] {
  const behind = new Map<string, ReportEntry[]>();
  for (const entry of entries ?? []) {
    const key = `${entry.currency} ${entry.row}`;
    behind.set(key, [...(behind.get(key) ?? []), entry]);
  }
  return report.currencies.map(({ currency, rows }) => {
    const sides = SIDES.map(({ kind, title }) => {
      const lines = rows
        .filter((row) => row.kind === kind)
        .map((row) => ({
          key: row.key,
          label: row.label,
          archived: row.archived,
          amount: row.total,
          before: row.previousTotal ?? "0",
          entries: entries && (behind.get(`${currency} ${row.key}`) ?? []),
        }));
      return {
        kind,
        title,
        lines,
        total: sumMoney(lines.map((line) => line.amount)),
        before: sumMoney(lines.map((line) => line.before)),
      };
    }).filter((side) => side.lines.length);
    const net = (sum: "total" | "before") => {
      const of = (kind: SummarySide["kind"]) =>
        sides.find((side) => side.kind === kind)?.[sum] ?? "0";
      // Null is for text somebody is still typing, and these are sums.
      return moneyRemainder(of("income"), [of("expense")])!;
    };
    return { currency, sides, net: net("total"), before: net("before") };
  });
}

/** The summary as it is on screen, a line for a line. */
export function yearSummaryCsv(
  summaries: readonly YearSummary[],
  { listing, compared }: { listing: boolean; compared: boolean },
): string {
  const line = (
    currency: string,
    side: string,
    category: string,
    entry: ReportEntry | null,
    amount: string,
    before: string,
  ) => [
    currency,
    side,
    category,
    ...(listing
      ? [entry?.date ?? "", entry?.payee ?? "", entry?.description ?? "", entry?.accountName ?? ""]
      : []),
    amount,
    ...(compared ? [before] : []),
  ];
  return linesToCsv(
    [
      { heading: "Currency" },
      { heading: "Side" },
      { heading: "Category", words: true },
      ...(listing
        ? [
            { heading: "Date" },
            { heading: "Payee", words: true },
            { heading: "Description", words: true },
            { heading: "Account", words: true },
          ]
        : []),
      { heading: "Amount" },
      ...(compared ? [{ heading: "Amount (year before)" }] : []),
    ],
    summaries.flatMap(({ currency, sides, net, before }) => [
      ...sides.flatMap((side) => [
        ...side.lines.flatMap((one) => [
          line(currency, side.title, rowName(one), null, one.amount, one.before),
          ...(one.entries ?? []).map((entry) =>
            line(currency, side.title, rowName(one), entry, entry.amount, ""),
          ),
        ]),
        line(
          currency,
          side.title,
          `Total ${side.title.toLowerCase()}`,
          null,
          side.total,
          side.before,
        ),
      ]),
      line(currency, "Net", "Income less spending", null, net, before),
    ]),
  );
}
