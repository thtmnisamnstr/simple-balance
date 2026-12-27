import { isCalendarPeriod, type MonthStarts, periodAt } from "../shared/periods.js";
import type {
  BudgetYear,
  BudgetYearCell,
  BudgetYearPeriod,
  BudgetYearRow,
  BudgetYearSection,
} from "./api.js";
import { formatCount } from "./components.js";
import {
  compareMoney,
  formatDays,
  formatMonthOfYear,
  formatQuarterOfYear,
  formatYear,
  isNegativeMoney,
  isZeroMoney,
  type MonthLength,
} from "./money.js";
import { linesToCsv } from "./report-csv.js";

/** How many months of the year one period of a section covers, and so how many columns. */
export const MONTHS_IN: Record<BudgetYearSection["periodUnit"], number> = {
  month: 1,
  quarter: 3,
  year: 12,
};

/** The twelve months by their keys, for a year of any size. */
export const monthsOf = (year: number) =>
  Array.from(
    { length: 12 },
    (_, month) => `${String(year).padStart(4, "0")}-${String(month + 1).padStart(2, "0")}-01`,
  );

/** Some days of one year, which say it only where they run over into the next. */
const daysOfYear = (start: string, end: string) =>
  formatDays(start, end, start.slice(0, 4) !== end.slice(0, 4));

/**
 * A period of the year the page is about, which does not say the year again.
 *
 * By its days once it is not the calendar's. The first of twelve months that
 * start on the 25th begins in December, so there the years are said.
 */
export function periodOfYear(
  monthStarts: MonthStarts,
  unit: BudgetYearSection["periodUnit"],
  { periodStart }: Pick<BudgetYearPeriod, "periodStart">,
  month: MonthLength = "long",
) {
  const { start, end } = periodAt(monthStarts, unit, periodStart);
  if (!isCalendarPeriod(unit, { start, end })) return daysOfYear(start, end);
  if (unit === "month") return formatMonthOfYear(periodStart, month);
  return unit === "quarter" ? formatQuarterOfYear(periodStart) : formatYear(periodStart);
}

/** Over a column, where a run of days may break at the dash and never inside a date. */
export const overColumn = (name: string) =>
  name
    .split(" – ")
    .map((day) => day.replaceAll(" ", "\u00a0"))
    .join("\u00a0– ");

/**
 * The finished periods in words, "January to November", which is what the three
 * figures for the year so far are over. Null before the first one ends.
 */
export function soFarSpan(
  monthStarts: MonthStarts,
  { periodUnit, periods }: BudgetYearSection,
): string | null {
  const finished = periods.filter(({ state }) => state === "finished");
  const [first] = finished;
  const last = finished.at(-1);
  if (!first || !last) return null;
  if (first === last) return periodOfYear(monthStarts, periodUnit, first);
  // Two names say two spans, and days said as two spans are four dates.
  return isCalendarPeriod(periodUnit, first) && isCalendarPeriod(periodUnit, last)
    ? `${periodOfYear(monthStarts, periodUnit, first)} to ${periodOfYear(monthStarts, periodUnit, last)}`
    : daysOfYear(first.start, last.end);
}

/** What heads a section: how long each budget in it is for, and what its three sums are over. */
export function sectionInWords(monthStarts: MonthStarts, section: BudgetYearSection): string {
  const unit = section.periodUnit;
  const span = soFarSpan(monthStarts, section);
  return `By the ${unit}. ${
    span
      ? `Planned, spent and left are for ${span}.`
      : `No ${unit} has finished yet, so there is nothing to add up.`
  }`;
}

/** Whether anything in it was budgeted, and so whether its budgets come to anything. */
export const hasBudgets = ({ total }: BudgetYearSection) =>
  total.cells.some(({ planned, undecided }) => planned !== null || undecided);

/**
 * What the three sums of a row leave out, which would otherwise be found by
 * adding its months up and getting something else.
 */
export function rowNotes(
  { soFar, carriedIn }: BudgetYearRow,
  { periodUnit, periods }: BudgetYearSection,
  money: (amount: string) => string,
): string[] {
  const finished = periods.filter(({ state }) => state === "finished").length;
  const partly = soFar.planned !== null && soFar.periods < finished;
  return [
    ...(carriedIn === null || isZeroMoney(carriedIn)
      ? []
      : [
          isNegativeMoney(carriedIn)
            ? `Started the year ${money(carriedIn.slice(1))} behind.`
            : `Started the year with ${money(carriedIn)} carried in.`,
        ]),
    ...(partly
      ? [
          `Budgeted in ${formatCount(soFar.periods)} of ${formatCount(finished)} ${periodUnit}s${
            isZeroMoney(soFar.spentWithoutBudget)
              ? ""
              : `, with ${money(soFar.spentWithoutBudget)} spent in the others`
          }.`,
        ]
      : []),
  ];
}

/** Whether a row is drawn under the group it is in, which only one listed here can be. */
export const isUnderGroup = (row: BudgetYearRow, { rows }: BudgetYearSection) =>
  row.groupId !== null && rows.some(({ kind, id }) => kind === "group" && id === row.groupId);

/**
 * What one figure of the year says, as the parts a page sets one above another
 * and a screen reader hears in order.
 *
 * Going over is a word and not only a color: "over $200.00" where a month that
 * kept to its budget says "of $200.00".
 */
export function cellInWords(
  { planned, spent, undecided }: BudgetYearCell,
  money: (amount: string) => string,
): { figure: string; beside: string | null; over: boolean } | null {
  const nothingSpent = spent === null || isZeroMoney(spent);
  if (undecided) {
    return spent === null
      ? { figure: "Not known yet", beside: null, over: false }
      : { figure: money(spent), beside: "budget not known yet", over: false };
  }
  if (planned === null) {
    return nothingSpent ? null : { figure: money(spent), beside: null, over: false };
  }
  if (spent === null) return { figure: money(planned), beside: null, over: false };
  const over = compareMoney(spent, planned) > 0;
  return { figure: money(spent), beside: `${over ? "over" : "of"} ${money(planned)}`, over };
}

const UNDECIDED = "not known yet";

/**
 * The year as it is on screen, a line for a line.
 *
 * Two columns to a month, what was planned and what was spent, because one cell
 * holding both is a cell no spreadsheet can add up. A budget by the quarter or
 * the year has its figures in the first month it covers and nothing in the rest,
 * which is how a cell drawn across three columns is written in a file.
 */
export function budgetYearCsv(monthStarts: MonthStarts, { year, currencies }: BudgetYear): string {
  const months = monthsOf(year);
  return linesToCsv(
    [
      { heading: "Currency" },
      { heading: "Every" },
      { heading: "Category or group", words: true },
      { heading: "In group", words: true },
      { heading: "Year so far" },
      { heading: "Planned so far" },
      { heading: "Spent so far" },
      { heading: "Left so far" },
      { heading: "Spent with no budget" },
      ...months.flatMap((month) => {
        const { start, end } = periodAt(monthStarts, "month", month);
        const name = isCalendarPeriod("month", { start, end })
          ? `${formatMonthOfYear(month)} ${formatYear(month)}`
          : formatDays(start, end);
        return [{ heading: `${name} planned` }, { heading: `${name} spent` }];
      }),
    ],
    currencies.flatMap(({ currency, sections }) =>
      sections.flatMap((section) => {
        const width = MONTHS_IN[section.periodUnit];
        const span = soFarSpan(monthStarts, section);
        const line = (
          name: string,
          group: string,
          { cells, soFar }: Pick<BudgetYearRow, "cells" | "soFar">,
        ) => [
          currency,
          section.periodUnit,
          name,
          group,
          span ?? "",
          // Nothing has finished, so there is no year so far to say zero of.
          ...(span === null
            ? ["", "", "", ""]
            : [soFar.planned ?? "", soFar.spent, soFar.left ?? "", soFar.spentWithoutBudget]),
          ...months.flatMap((_, at) => {
            const cell = at % width === 0 ? cells[at / width] : undefined;
            return [cell?.undecided ? UNDECIDED : (cell?.planned ?? ""), cell?.spent ?? ""];
          }),
        ];
        const nameOf = new Map(
          section.rows.flatMap(({ kind, id, name }) => (kind === "group" ? [[id, name]] : [])),
        );
        return [
          ...section.rows.map((row) =>
            line(
              row.kind === "group" ? `${row.name} (group)` : row.name,
              row.kind === "group" ? "" : (nameOf.get(row.groupId) ?? ""),
              row,
            ),
          ),
          ...(hasBudgets(section) ? [line("All budgets", "", section.total)] : []),
        ];
      }),
    ),
  );
}
