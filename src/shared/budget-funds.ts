/**
 * When a fund's bill is due, and how often one may come round.
 *
 * A fund that repeats keeps one date it is due and how many months lie between
 * one and the next. Every other date is worked out from those two and none is
 * stored, which is the promise a recurrence makes and for the reason it
 * makes it: a row that had to be moved on each time would be a write nobody
 * made, and a fund nobody opened for a year would be a year behind.
 *
 * Shared, because the form says when the next one falls and the server saves
 * toward it.
 */
import type { BudgetPeriodUnit } from "./domain.js";
import { type MonthStarts, monthStartsAsOf, periodAt, periodOf } from "./periods.js";
import { daysInMonth } from "./recurrence-dates.js";

/** Ten years, which is as far back as a carry is folded for a monthly budget. */
export const MAX_TARGET_REPEAT_MONTHS = 120;

/**
 * The least a fund may repeat by, per period length.
 *
 * Longer than the budget's own period, because a bill that comes in every one
 * of them is not saved for: it is what the period costs.
 */
export const LEAST_TARGET_REPEAT_MONTHS: Record<BudgetPeriodUnit, number> = {
  week: 1,
  month: 2,
  quarter: 6,
  year: 24,
};

/** The date `count` turns after the one kept, on the last day of a month too short for it. */
export function dueDateAfter(first: string, repeatMonths: number, count: number): string {
  const [year, month, day] = first.split("-").map(Number) as [number, number, number];
  // From the first date every time and never from the one before, so a bill due
  // on the 31st comes back to the 31st after a February.
  const index = year * 12 + (month - 1) + repeatMonths * count;
  const [dueYear, dueMonth] = [Math.floor(index / 12), (index % 12) + 1];
  const dueDay = Math.min(day, daysInMonth(dueYear, dueMonth));
  return [
    String(dueYear).padStart(4, "0"),
    String(dueMonth).padStart(2, "0"),
    String(dueDay).padStart(2, "0"),
  ].join("-");
}

export type FundDue = {
  /** The day, for a fund that repeats. For one that does not, the key of its period. */
  date: string;
  /** The period it was to fall in, as somebody's months stood in the one that asks. */
  key: string;
  /**
   * The period it does fall in. The two differ only for a bill due beside a
   * change of the day months start on, which the period under way had already
   * asked for as due in one month and which is paid in the next.
   */
  falls: string;
  /** How many turns after the first it is. Below zero is before there was one. */
  turn: number;
};

/**
 * What a fund saves toward. One that saves up once keeps the key of the period
 * it is needed by, and one whose bill comes back keeps a day it is due.
 */
type Fund = { targetDate: string; targetRepeatMonths: number | null };

/** One of a fund's due dates, as the period with key `askedIn` sees it. */
export function fundDueAt(
  starts: MonthStarts,
  unit: BudgetPeriodUnit,
  fund: Fund,
  turn: number,
  askedIn: string,
): FundDue {
  if (fund.targetRepeatMonths === null) {
    const { key } = periodAt(starts, unit, fund.targetDate);
    return { date: key, key, falls: key, turn };
  }
  const date = dueDateAfter(fund.targetDate, fund.targetRepeatMonths, turn);
  return {
    date,
    key: periodOf(monthStartsAsOf(starts, askedIn), unit, date).key,
    falls: periodOf(starts, unit, date).key,
    turn,
  };
}

/** The first due date in a period or after it, or null once a fund's only date has passed. */
export function fundDueFrom(
  starts: MonthStarts,
  unit: BudgetPeriodUnit,
  fund: Fund,
  key: string,
): FundDue | null {
  const first = fundDueAt(starts, unit, fund, 0, key);
  if (first.key >= key) return first;
  if (fund.targetRepeatMonths === null) return null;
  const monthsPast =
    (Number(key.slice(0, 4)) - Number(first.date.slice(0, 4))) * 12 +
    (Number(key.slice(5, 7)) - Number(first.date.slice(5, 7)));
  // Whole turns is one too few at most, because the day of the month and the
  // period's own length decide the last of them.
  let due = fundDueAt(starts, unit, fund, Math.floor(monthsPast / fund.targetRepeatMonths), key);
  while (due.key < key) due = fundDueAt(starts, unit, fund, due.turn + 1, key);
  return due;
}

/**
 * The date to keep for a repeating fund that is carried on from a period.
 *
 * The next it is due, because that is what a budget starting then is saving
 * for. But a bill of the 31st that is next due in February says 28 there, and
 * every date counted from that would be a 28th, so it is the last one before
 * it in a month with room for the day. That may be before the budget starts.
 */
export function fundDateCarriedTo(
  starts: MonthStarts,
  unit: BudgetPeriodUnit,
  fund: { targetDate: string; targetRepeatMonths: number },
  key: string,
  repeatMonths = fund.targetRepeatMonths,
): string {
  const next = fundDueFrom(starts, unit, fund, key)!.date;
  const day = fund.targetDate.slice(8);
  // Enough turns to come round to a leap year, for a yearly bill of 29 February.
  for (let back = 0; back <= 8; back += 1) {
    const [year, month] = dueDateAfter(next, repeatMonths, -back).split("-") as [string, string];
    if (Number(year) < 1) break;
    if (daysInMonth(Number(year), Number(month)) < Number(day)) continue;
    const date = `${year}-${month}-${day}`;
    // Coming round more often from here on, it can have one of these before the
    // next and in the budget too. Nobody is billed then, and a budget that
    // started from it asked for the whole bill months early.
    const carried = { targetDate: date, targetRepeatMonths: repeatMonths };
    return fundDueFrom(starts, unit, carried, key)!.date === next ? date : next;
  }
  return next;
}

const UNIT_ADJECTIVE: Record<BudgetPeriodUnit, string> = {
  week: "weekly",
  month: "monthly",
  quarter: "quarterly",
  year: "yearly",
};

/** Why a fund may not come round this often, or null. */
export function repeatRefusal(input: {
  periodUnit: BudgetPeriodUnit;
  targetAmount: string | null;
  targetRepeatMonths: number | null;
}): string | null {
  if (input.targetRepeatMonths === null) return null;
  if (input.targetAmount === null) {
    return "How often it comes round is about something being saved for, and this budget has no target. Send the amount and the date it is first due, or leave the repeat out.";
  }
  const least = LEAST_TARGET_REPEAT_MONTHS[input.periodUnit];
  if (input.targetRepeatMonths < least) {
    return `A ${UNIT_ADJECTIVE[input.periodUnit]} budget can save for something that comes round every ${least} months or more. For a cost that comes in every period, set a budget for that amount instead.`;
  }
  return null;
}
