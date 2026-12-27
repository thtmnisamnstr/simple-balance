/**
 * Where a budget's period starts and ends, answered in one place.
 *
 * Pure and shared, because the browser offers a period to choose and the
 * server puts a limit on it, and two answers to "which month is this" would
 * put the limit on a different month from the one that was offered. PostgreSQL
 * answers it too, for the queries that bucket postings, and it does so through
 * one expression of its own (`periodBuckets` in
 * `src/server/services/report-sql.ts`).
 * `tests/integration/periods.integration.test.ts` holds the two to each other
 * over every unit, because an ISO week worked out two ways is the one that
 * would drift.
 *
 * A period travels as its three dates rather than as a start somebody else
 * steps forward from. `key` is what a limit is stored under and what a figure
 * is looked up by, and it is always a day the calendar starts a period on;
 * `start` and `end` are the days it covers. They agree for somebody whose month
 * starts on the 1st and for nobody else, so a key is never shown as a date and
 * never compared with one.
 *
 * Every date is a `YYYY-MM-DD` string and every intermediate is UTC, as in
 * `recurrence-dates.ts` and for the same reason: a local-time getter moves a
 * date by a day for anybody west of Greenwich.
 */
import type { BudgetPeriodUnit } from "./domain.js";
import { daysInMonth } from "./recurrence-dates.js";

export type Period = {
  /** What a limit for this period is stored under. */
  key: string;
  start: string;
  /** The last day in it, not the first day of the next. */
  end: string;
};

const MS_PER_DAY = 86_400_000;

/** How many calendar months one period lasts. A week is not a number of them. */
const MONTHS: Record<Exclude<BudgetPeriodUnit, "week">, number> = {
  month: 1,
  quarter: 3,
  year: 12,
};

// Parsed rather than built with `Date.UTC`, which reads a year below 100 as one
// in the 1900s. A date that old is a typo, and it still has to be the same typo
// here as it is in PostgreSQL. The other end is one step past the last date
// there is: the week after the last one starts in a year of five digits, which a
// parser takes only with a sign and six of them.
const dayNumber = (date: string) =>
  Date.parse(`${date.length > 10 ? `+${date.padStart(12, "0")}` : date}T00:00:00Z`) / MS_PER_DAY;

const written = (year: number, month: number, day: number) =>
  `${String(year).padStart(4, "0")}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;

function dateOf(day: number) {
  const date = new Date(day * MS_PER_DAY);
  return written(date.getUTCFullYear(), date.getUTCMonth() + 1, date.getUTCDate());
}

/** Months since year zero, so moving by some of them needs no case for a year end. */
function monthIndex(date: string) {
  const [year, month] = date.split("-").map(Number) as [number, number];
  return year * 12 + (month - 1);
}

/**
 * The last month there is a date in. The one after it starts in a year of five
 * digits, which sorts before every date that anybody can type.
 */
const LAST_MONTH = monthIndex("9999-12-31");

const firstOfMonth = (index: number) => written(Math.floor(index / 12), (index % 12) + 1, 1);

/**
 * The day somebody's month starts on, and the first month it does.
 *
 * `firstMonth` is a month's key, so `{ firstMonth: "2027-02-01", day: 25 }`
 * says the month keyed February begins on 25 January.
 */
export type MonthStart = { firstMonth: string; day: number };

/**
 * Every day somebody's months have started on, in order. A month takes the last
 * one that had begun by then, and the 1st before the first of them.
 *
 * A history and not a day, because choosing another day must leave the months
 * already behind where they were: a budget's carry is worked out again on every
 * read, from the first month, and one day for all of them would move money
 * between months that are over.
 */
export type MonthStarts = readonly MonthStart[];

/** Months that start on the 1st, which is what somebody who never chose has. */
export const CALENDAR_MONTHS: MonthStarts = [];

/**
 * The last day of a month that still starts the month it is in. Payday on the
 * 16th or later pays for the month after it, so that month takes the name.
 *
 * Decided by the day chosen and never by where most of the days fall, which in
 * February would name one month twice and another not at all.
 */
export const LAST_DAY_NAMING_ITS_OWN_MONTH = 15;

const dayInForce = (starts: MonthStarts, key: string) =>
  starts.filter((one) => one.firstMonth <= key).at(-1)?.day ?? 1;

/** Whether two histories say the same of every month. */
export const sameMonthStarts = (left: MonthStarts, right: MonthStarts) =>
  left.length === right.length &&
  left.every((one, at) => one.firstMonth === right[at]!.firstMonth && one.day === right[at]!.day);

/** The day months start on once everything chosen so far has begun. */
export const monthStartDayOf = (starts: MonthStarts) => starts.at(-1)?.day ?? 1;

/** The day the month with this key starts on, before a short month brings it forward. */
export const monthStartDayIn = dayInForce;

/**
 * The days months started on as they stood in one period.
 *
 * What a budget asked for in a month that is over depended on how many months
 * were left before a date, and that is a question about months still to come.
 * Asked again under a day chosen since, a fund saving for the 28th would find a
 * month more to save in, and every month behind it would ask for less than it
 * did.
 */
export const monthStartsAsOf = (starts: MonthStarts, key: string): MonthStarts =>
  starts.filter((one) => one.firstMonth <= key);

function startOfMonth(starts: MonthStarts, index: number, day?: number) {
  const chosen = day ?? dayInForce(starts, firstOfMonth(index));
  const within = chosen > LAST_DAY_NAMING_ITS_OWN_MONTH ? index - 1 : index;
  const [year, month] = [Math.floor(within / 12), (within % 12) + 1];
  // From the day chosen every time and never from the month before, so the
  // 31st comes back to the 31st after a February.
  return written(year, month, Math.min(chosen, daysInMonth(year, month)));
}

/** The month a day falls in. It can only be the one the calendar says or one beside it. */
function monthHolding(starts: MonthStarts, date: string) {
  const index = monthIndex(date);
  if (index < LAST_MONTH && startOfMonth(starts, index + 1) <= date) return index + 1;
  return startOfMonth(starts, index) <= date ? index : index - 1;
}

const spanOf = (
  starts: MonthStarts,
  unit: Exclude<BudgetPeriodUnit, "week">,
  index: number,
): Period => {
  const first = index - (index % MONTHS[unit]);
  const next = first + MONTHS[unit];
  return {
    key: firstOfMonth(first),
    start: startOfMonth(starts, first),
    end: next > LAST_MONTH ? "9999-12-31" : dateOf(dayNumber(startOfMonth(starts, next)) - 1),
  };
};

function weekOf(date: string): Period {
  const day = dayNumber(date);
  // Day zero was a Thursday, so three days on from a Monday.
  const monday = day - ((((day + 3) % 7) + 7) % 7);
  return { key: dateOf(monday), start: dateOf(monday), end: dateOf(monday + 6) };
}

/**
 * The period a day falls in. A week starts on its Monday whatever a month does.
 *
 * A quarter is three of somebody's own months and a year is the twelve of them
 * keyed January to December, so the parts of either add up to it.
 */
export const periodOf = (starts: MonthStarts, unit: BudgetPeriodUnit, date: string): Period =>
  unit === "week" ? weekOf(date) : spanOf(starts, unit, monthHolding(starts, date));

/** The period with this key: what a stored `period_start` stands for. */
export const periodAt = (starts: MonthStarts, unit: BudgetPeriodUnit, key: string): Period =>
  unit === "week" ? weekOf(key) : spanOf(starts, unit, monthIndex(key));

/**
 * The period a date somebody sent names.
 *
 * The first of a calendar month is the key of one, and it names that one. Any
 * other day names the period it falls in. The first half is what lets a client
 * send back what it was given: for a month that starts on the 10th, the first
 * of February is a day of the month before, and an amount read under
 * `2027-02-01` and sent back under it would have landed a month early.
 */
export const periodNamed = (starts: MonthStarts, unit: BudgetPeriodUnit, date: string): Period =>
  date.endsWith("-01") ? periodAt(starts, unit, date) : periodOf(starts, unit, date);

/**
 * The key of the period some number of periods away from this one. Keys are the
 * calendar's own, so the days somebody's months start on do not come into it.
 */
export function addPeriods(unit: BudgetPeriodUnit, key: string, count: number): string {
  return unit === "week"
    ? dateOf(dayNumber(key) + 7 * count)
    : firstOfMonth(monthIndex(key) + MONTHS[unit] * count);
}

/** Every period from one key to another, in order, and none when they are backward. */
export function periodsFrom(
  starts: MonthStarts,
  unit: BudgetPeriodUnit,
  first: string,
  last: string,
): Period[] {
  return Array.from({ length: Math.max(0, periodsBetween(unit, first, last) + 1) }, (_, step) =>
    periodAt(starts, unit, addPeriods(unit, first, step)),
  );
}

/** Every period from the one a day falls in to the one another does, in order. */
export const periodsCovering = (
  starts: MonthStarts,
  unit: BudgetPeriodUnit,
  from: string,
  to: string,
): Period[] =>
  periodsFrom(starts, unit, periodOf(starts, unit, from).key, periodOf(starts, unit, to).key);

/** How many whole periods separate two period keys. */
export function periodsBetween(unit: BudgetPeriodUnit, from: string, to: string): number {
  return unit === "week"
    ? Math.round((dayNumber(to) - dayNumber(from)) / 7)
    : (monthIndex(to) - monthIndex(from)) / MONTHS[unit];
}

/**
 * Whether these are the days the calendar gives the period, so that a month's
 * name says which ones. A month that runs from the 25th is no more January than
 * February, and calling it either is how somebody budgets the wrong one.
 */
export function isCalendarPeriod(
  unit: BudgetPeriodUnit,
  { start, end }: Pick<Period, "start" | "end">,
): boolean {
  const calendar = periodOf(CALENDAR_MONTHS, unit, start);
  return calendar.start === start && calendar.end === end;
}

/**
 * The history once somebody has chosen another day, on the day they choose it.
 *
 * It counts from the first later month whose start under the new day is still
 * to come. The month under way keeps the day it began on and runs up to there,
 * so it can be cut to fewer days or stretched to more, and no day that has
 * happened changes months.
 *
 * A choice that had not begun yet is replaced rather than added to, except
 * where the month under way has already run past the day it would have ended on
 * without it. Dropping that one would put today in a month that is over.
 */
export function changeMonthStart(starts: MonthStarts, day: number, today: string): MonthStarts {
  // The day already chosen, sent again, moves nothing: working it out afresh a
  // month later would put the change off by that month.
  if (day === monthStartDayOf(starts)) return starts;
  const running = monthHolding(starts, today);
  const upTo = (index: number) => starts.filter((one) => one.firstMonth <= firstOfMonth(index));
  const begun = upTo(running);
  const kept = startOfMonth(begun, running + 1) > today ? begun : upTo(running + 1);
  let first = running + 1;
  while (startOfMonth(kept, first, day) <= today) first += 1;
  const firstMonth = firstOfMonth(first);
  const before = kept.filter((one) => one.firstMonth < firstMonth);
  return dayInForce(before, firstMonth) === day ? before : [...before, { firstMonth, day }];
}
