import { budgetPeriodUnits } from "../shared/domain.js";
import {
  addPeriods,
  isCalendarPeriod,
  type MonthStarts,
  type Period,
  periodAt,
  periodOf,
} from "../shared/periods.js";
import { fundDueFrom } from "../shared/budget-funds.js";
import { listed } from "../shared/names.js";
import type {
  BudgetEntry,
  BudgetPeriodUnitName,
  BudgetPlan,
  BudgetReportRow,
  Category,
} from "./api.js";
import { formatCount } from "./components.js";
import {
  compareMoney,
  formatDate,
  formatDays,
  roundedMoney,
  formatMonth,
  formatPercent,
  formatQuarter,
  formatYear,
  isNegativeMoney,
  isZeroMoney,
  moneyFromUnits,
  moneyUnits,
} from "./money.js";

/**
 * How a budget figure is described, for the two pages that describe one.
 *
 * These were private to the budgets page until the overview grew a panel
 * saying where the budget stands. Two copies of "is this over, nearly there or
 * fine" is two answers to one question, and the one people would notice is the
 * dashboard calling a category fine while the budgets page calls it over.
 */

/** The name the calendar has for a period, or null where the days in it have none. */
function calendarName(monthStarts: MonthStarts, unit: BudgetPeriodUnitName, key: string) {
  if (unit === "week") return `week of ${formatDate(key)}`;
  if (!isCalendarPeriod(unit, periodAt(monthStarts, unit, key))) return null;
  if (unit === "month") return formatMonth(key, "long");
  return unit === "quarter" ? formatQuarter(key) : formatYear(key);
}

/**
 * The period a stored date names, written the way somebody would say it.
 *
 * Both ends of a window are stored as the key of a period, so printing one raw
 * says "to June 1" about a budget that covers all of June, and a budget
 * covering exactly one month reads as a single day.
 *
 * A month that is not the calendar's is written as its days and never by a
 * month's name. The one that starts on 25 January is kept under February, and
 * somebody told "February" on the 27th of January would think it was not theirs
 * yet.
 */
export function periodName(monthStarts: MonthStarts, unit: BudgetPeriodUnitName, key: string) {
  const { start, end } = periodAt(monthStarts, unit, key);
  return calendarName(monthStarts, unit, key) ?? formatDays(start, end);
}

/**
 * One end of a run of periods, for "from" and "to". By the period's name where
 * it has one, which says both ends at once, and otherwise by the day the run
 * begins on or the last day in it.
 */
export const periodEdge = (
  monthStarts: MonthStarts,
  unit: BudgetPeriodUnitName,
  key: string,
  edge: Exclude<keyof Period, "key">,
) => calendarName(monthStarts, unit, key) ?? formatDate(periodAt(monthStarts, unit, key)[edge]);

/**
 * How far through a limit the spending has got, as a width.
 *
 * Clamped at a hundred, because a bar that runs off the panel says less than
 * one that is full beside a number saying how far over. The number is always
 * there and is what anybody reads; the bar is the glance.
 */
export function fillPercent(limit: string, actual: string) {
  // Scaled units rather than Number, because these are money. The float only
  // appears at the very end, where the answer is a CSS width and lossiness is
  // the same lossiness a pixel already is. `moneyRatioPercent` is the wrong
  // helper here: it floors at four percent so a chart bar stays visible, and a
  // budget nobody has spent against must read as nothing, not as a sliver.
  const cap = moneyUnits(limit);
  const spent = moneyUnits(actual);
  if (spent === null || spent <= 0n) return 0;
  if (cap === null || cap <= 0n) return 100;
  const hundredths = (spent * 10_000n) / cap;
  return Math.min(100, Number(hundredths) / 100);
}

/**
 * What the row is doing, as a word.
 *
 * A word rather than only a color, because color alone fails anybody who
 * cannot separate the two and it fails everybody in a printout. The bar takes
 * its color from this, so the two can never disagree.
 */
export function rowState(row: BudgetReportRow, partial = false) {
  if (row.limit === null || row.remaining === null) return "unbudgeted" as const;
  // A share of a month that earned nothing allows nothing. With nothing carried
  // in and nothing spent either, there is no budget here to be all spent. An
  // allowance a debt from last month used up is one, and stays "All spent".
  if ([row.limit, row.available ?? row.limit, row.actual].every(isZeroMoney)) {
    return "unbudgeted" as const;
  }
  // Compared as money rather than as floats. Which side of a limit somebody is
  // on is a decision, and eighteen fractional digits do not survive a float.
  if (isNegativeMoney(row.remaining)) return "over" as const;
  // Spent exactly the limit is neither over nor nearly there. Saying "nearly"
  // to somebody who has spent all of it is the sort of small wrongness that
  // makes a person stop trusting the rest of the page.
  if (compareMoney(row.remaining, "0") === 0) return "spent" as const;
  // While a period is still running, "within budget" is a claim about a month
  // that has not finished. Over is still over, and spent is still spent, but
  // there is nothing to say yet about the rest.
  if (partial) return "running" as const;
  // Against what there was to spend, which for an envelope is its limit plus
  // what it carried in. `remaining` already counts the carry, so a bar drawn
  // against the bare limit disagreed with the word beside it: a category that
  // had rolled money forward showed "nearly there" while its own figure said
  // most of the money was still available.
  if (fillPercent(row.available ?? row.limit, row.actual) >= 80) return "close" as const;
  return "within" as const;
}

export const stateLabel = {
  running: "So far",
  over: "Over",
  spent: "All spent",
  close: "Nearly there",
  within: "Within budget",
  unbudgeted: "No budget",
} as const;

export const stateTone = {
  running: "blue",
  over: "red",
  spent: "amber",
  close: "amber",
  within: "green",
  unbudgeted: "neutral",
} as const;

const PERIOD_PARAMETER = "period";

/** What it reads as with nothing in the address, which is what it leaves out. */
const DEFAULT_PERIOD: BudgetPeriodUnitName = "month";

/**
 * How the Budgets page is grouped, from its address.
 *
 * Its own key rather than the reports' `bucket`: that one can also be "none",
 * and a year chosen for a report would open Budgets on yearly budgets that a
 * ledger budgeted by the month does not have.
 */
export function budgetPeriodUnit(params: URLSearchParams): BudgetPeriodUnitName {
  const asked = params.get(PERIOD_PARAMETER);
  return budgetPeriodUnits.find((unit) => unit === asked) ?? DEFAULT_PERIOD;
}

export function budgetsSearch(search: string, unit: BudgetPeriodUnitName) {
  const params = new URLSearchParams(search);
  if (unit === DEFAULT_PERIOD) params.delete(PERIOD_PARAMETER);
  else params.set(PERIOD_PARAMETER, unit);
  return params.toString();
}

/**
 * The categories a group's spending is the spending on.
 *
 * Archived ones among them, because what was spent on one still counts, and
 * income ones not, because they are never spent on.
 */
export function groupMembers(categories: Category[] | undefined, groupId: string) {
  return (categories ?? []).filter(
    (category) => category.groupId === groupId && category.kind !== "income",
  );
}

export const unitNoun: Record<BudgetPeriodUnitName, string> = {
  week: "week",
  month: "month",
  quarter: "quarter",
  year: "year",
};

/** When a budget runs, for a label, which holds no markup to keep a name whole. */
export function runsInWords(
  monthStarts: MonthStarts,
  { periodUnit, activeFrom, activeTo }: Pick<BudgetPlan, "periodUnit" | "activeFrom" | "activeTo">,
): string {
  const from = periodEdge(monthStarts, periodUnit, activeFrom, "start");
  if (activeTo === null) return `${from} onward`;
  if (activeTo === activeFrom) return `${periodName(monthStarts, periodUnit, activeFrom)} only`;
  return `${from} to ${periodEdge(monthStarts, periodUnit, activeTo, "end")}`;
}

/** A period inside a sentence, where a week needs its article and a run of days needs a noun. */
export function periodInSentence(
  monthStarts: MonthStarts,
  unit: BudgetPeriodUnitName,
  key: string,
) {
  const name = calendarName(monthStarts, unit, key);
  if (name !== null) return unit === "week" ? `the ${name}` : name;
  return `the ${unitNoun[unit]} of ${periodName(monthStarts, unit, key)}`;
}

/** The period something counts from, after "from": the day it starts where it has no name. */
export const startInSentence = (
  monthStarts: MonthStarts,
  unit: BudgetPeriodUnitName,
  key: string,
) => `${unit === "week" ? "the " : ""}${periodEdge(monthStarts, unit, key, "start")}`;

/**
 * The day a form shows for the last period a budget runs in, which is what is
 * typed there: any day in it. The day it is filed under, which the calendar's
 * months start on, and otherwise its last day, because a budget that runs to
 * 24 February and says it ends after 25 January contradicts itself.
 */
export function lastPeriodDay(monthStarts: MonthStarts, unit: BudgetPeriodUnitName, key: string) {
  const period = periodAt(monthStarts, unit, key);
  return isCalendarPeriod(unit, period) ? key : period.end;
}

/** How far ahead a change to a budget may be asked to start, counting the period under way. */
const PERIODS_OFFERED = 12;

/**
 * The periods a change to a budget can start in, the one under way first.
 *
 * Never one that is over: leaving those alone is the reason for asking when, and
 * the server refuses it. None at all where the budget has ended.
 */
export function changeableFrom(
  monthStarts: MonthStarts,
  { periodUnit, activeFrom, activeTo }: Pick<BudgetPlan, "periodUnit" | "activeFrom" | "activeTo">,
  today: string,
): string[] {
  const running = periodOf(monthStarts, periodUnit, today).key;
  const first = activeFrom > running ? activeFrom : running;
  return Array.from({ length: PERIODS_OFFERED }, (_, ahead) =>
    addPeriods(periodUnit, first, ahead),
  ).filter((start) => activeTo === null || start <= activeTo);
}

type BudgetSubject = Pick<BudgetPlan, "categoryId" | "groupId" | "currency" | "periodUnit">;

/** The amounts set for single periods from this one on, which go on winning over the budget. */
export const amountsKept = (
  entries: readonly BudgetEntry[] | undefined,
  subject: BudgetSubject,
  from: string,
) =>
  (entries ?? [])
    .filter(
      (entry) =>
        entry.categoryId === subject.categoryId &&
        entry.groupId === subject.groupId &&
        entry.currency === subject.currency &&
        entry.periodUnit === subject.periodUnit &&
        entry.periodStart >= from,
    )
    .sort((left, right) => left.periodStart.localeCompare(right.periodStart));

export function keptInWords(monthStarts: MonthStarts, kept: readonly BudgetEntry[]): string | null {
  const [only, ...rest] = kept;
  if (!only) return null;
  const named = ({ periodUnit, periodStart }: BudgetEntry) =>
    periodInSentence(monthStarts, periodUnit, periodStart);
  const amount = (entry: BudgetEntry) => roundedMoney(entry.amount, entry.currency);
  if (!rest.length) {
    const when = named(only);
    return `${when.charAt(0).toUpperCase()}${when.slice(1)} keeps the amount set for it alone, ${amount(only)}.`;
  }
  return `These keep the amounts set for them alone: ${listed(
    kept.map((entry) => `${named(entry)} (${amount(entry)})`),
  )}.`;
}

/** How often a bill comes back, after the word "every". */
export const repeatInWords = (months: number) =>
  months % 12 === 0
    ? months === 12
      ? "year"
      : `${formatCount(months / 12)} years`
    : months === 1
      ? "month"
      : `${formatCount(months)} months`;

/** What has no budget, in the address of the two pages that can leave it out. */
export const UNBUDGETED_PARAMETER = "unbudgeted";
/** The address's word for leaving it out, the one choice either page writes. */
export const UNBUDGETED_LEFT_OUT = "0";

/** The first bill a budget is there for, whatever date the bills are counted from. */
export function firstBillOf(monthStarts: MonthStarts, plan: BudgetPlan): string | null {
  const { targetDate, targetRepeatMonths } = plan;
  // Falsy and not null: a server one release back answers without the field
  // while a rollout moves, and it holds no fund that comes back.
  if (!targetDate || !targetRepeatMonths) return null;
  const bill = { targetDate, targetRepeatMonths };
  return formatDate(fundDueFrom(monthStarts, plan.periodUnit, bill, plan.activeFrom)!.date);
}

/**
 * What a budget will do, said once it has been set.
 *
 * By its rule and not by its amount: two of the rules hold an amount of zero
 * that nothing reads, and setting one was answered "Budgeting $0.00".
 */
export function budgetInWords(monthStarts: MonthStarts, plan: BudgetPlan): string {
  const unit = unitNoun[plan.periodUnit];
  const from = startInSentence(monthStarts, plan.periodUnit, plan.activeFrom);
  const amount = roundedMoney(plan.amount, plan.currency);
  if (plan.amountRule === "sinking_fund" && plan.targetAmount && plan.targetDate) {
    // To the day for one that comes back, because the other dates are counted
    // from it, and to the period for one that does not, which is all it keeps.
    const first = firstBillOf(monthStarts, plan);
    const by = first
      ? `${first} and every ${repeatInWords(plan.targetRepeatMonths!)} after`
      : periodInSentence(monthStarts, plan.periodUnit, plan.targetDate);
    return `Saving ${roundedMoney(plan.targetAmount, plan.currency)} for ${plan.targetName} by ${by}, some of it every ${unit} from ${from}.`;
  }
  if (plan.amountRule === "percent_of_income") {
    return `Budgeting ${formatPercent(plan.percentOfIncome ?? "0")} of the income of the ${unit} before for ${plan.targetName}, every ${unit} from ${from}.`;
  }
  if (plan.amountRule === "trailing_average") {
    const over = plan.lookbackPeriods ?? 1;
    return `Budgeting what the last ${over === 1 ? unit : `${formatCount(over)} ${unit}s`} spent on ${plan.targetName}${over === 1 ? "" : ", on average"}, every ${unit} from ${from}.`;
  }
  if (plan.amountRule === "incremental") {
    const step = plan.percentOfPrevious ?? "0";
    return `Budgeting ${amount} for ${plan.targetName} in ${periodInSentence(monthStarts, plan.periodUnit, plan.activeFrom)}, and ${formatPercent(step.replace(/^-/, ""))} ${isNegativeMoney(step) ? "less" : "more"} each ${unit} after it.`;
  }
  return `Budgeting ${amount} for ${plan.targetName} every ${unit}, from ${from}.`;
}

export const unitNounTitle: Record<BudgetPeriodUnitName, string> = {
  week: "Week",
  month: "Month",
  quarter: "Quarter",
  year: "Year",
};

/** Only the plural is irregular enough to be worth a second map. */
export const unitNounPlural: Record<BudgetPeriodUnitName, string> = {
  week: "Weeks",
  month: "Months",
  quarter: "Quarters",
  year: "Years",
};

/**
 * A whole period's state, from the same rule one row uses.
 *
 * The report gives a period what it has and what it spent but not what is
 * left — that figure exists per row. Working it out here rather than in the
 * page keeps the answer to "is this over" in the one place, so the overview and
 * the budgets page cannot come to different conclusions about the same month.
 */
export function periodState(period: {
  budgeted: string;
  spent: string;
  available: string;
  partial: boolean;
}) {
  const available = moneyUnits(period.available);
  const spent = moneyUnits(period.spent);
  const remaining = available === null || spent === null ? null : moneyFromUnits(available - spent);
  return rowState(
    {
      // Only these four decide a state; the rest of a row is about a category
      // and a period has none.
      limit: period.budgeted,
      actual: period.spent,
      remaining,
      available: period.available,
    } as BudgetReportRow,
    period.partial,
  );
}

/**
 * Money that crossed the edge of the budget without being spent or earned, such
 * as a transfer to an account left out of it or the principal of a loan
 * payment. No row has it, so the figure it changes needs somewhere to say why.
 */
export function movedOutInWords(
  movedOut: string,
  { currency, toAssign }: { currency: string; toAssign: string | null },
) {
  const back = isNegativeMoney(movedOut);
  const amount = roundedMoney(movedOut.replace(/^-/, ""), currency);
  const moved = back
    ? `${amount} came in from accounts that are not in the budget. It is not income`
    : `${amount} went to accounts that are not in the budget. It is not spending`;
  return toAssign === null
    ? `${moved}.`
    : `${moved}, and it ${back ? "adds to" : "comes off"} what is left to assign.`;
}
