/**
 * Where a budget's period starts and ends, answered in one place.
 *
 * Pure and shared, because the browser offers a period to choose and the
 * server puts a limit on it, and two answers to "which month is this" would
 * put the limit on a different month from the one that was offered. PostgreSQL
 * answers it too, for the queries that bucket postings, and it does so through
 * one expression of its own (`periodStartSql` in
 * `src/server/services/report-sql.ts`).
 * `tests/integration/periods.integration.test.ts` holds the two to each other
 * over every unit, because an ISO week worked out two ways is the one that
 * would drift.
 *
 * A period travels as its three dates rather than as a start somebody else
 * steps forward from. `key` is what a limit is stored under and what a figure
 * is looked up by; `start` and `end` are the days it covers. They agree today,
 * and nothing outside this file may rely on that.
 *
 * Every date is a `YYYY-MM-DD` string and every intermediate is UTC, as in
 * `recurrence-dates.ts` and for the same reason: a local-time getter moves a
 * date by a day for anybody west of Greenwich.
 */
import type { BudgetPeriodUnit } from "./domain.js";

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
// here as it is in PostgreSQL.
const dayNumber = (date: string) => Date.parse(`${date}T00:00:00Z`) / MS_PER_DAY;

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

const firstOfMonth = (index: number) => written(Math.floor(index / 12), (index % 12) + 1, 1);

/** The first day of the period a date falls in. A week starts on its Monday. */
export function periodStartOf(unit: BudgetPeriodUnit, date: string): string {
  if (unit === "week") {
    const day = dayNumber(date);
    // Day zero was a Thursday, so three days on from a Monday.
    return dateOf(day - ((((day + 3) % 7) + 7) % 7));
  }
  const index = monthIndex(date);
  return firstOfMonth(index - (index % MONTHS[unit]));
}

/**
 * A day some whole number of periods away from this one.
 *
 * From the start of a period it is the start of the other one. From any other
 * day it is some day in it, which is all a caller handing the server a range to
 * round out needs.
 */
export function addPeriods(unit: BudgetPeriodUnit, date: string, count: number): string {
  return unit === "week"
    ? dateOf(dayNumber(date) + 7 * count)
    : firstOfMonth(monthIndex(date) + MONTHS[unit] * count);
}

export function periodOf(unit: BudgetPeriodUnit, date: string): Period {
  const start = periodStartOf(unit, date);
  return { key: start, start, end: dateOf(dayNumber(addPeriods(unit, start, 1)) - 1) };
}

/** Every period from the one a date falls in to the one another does, in order. */
export function periodsCovering(unit: BudgetPeriodUnit, from: string, to: string): Period[] {
  const count = periodsBetween(unit, periodStartOf(unit, from), periodStartOf(unit, to)) + 1;
  const first = periodStartOf(unit, from);
  return Array.from({ length: Math.max(0, count) }, (_, step) =>
    periodOf(unit, addPeriods(unit, first, step)),
  );
}

/** How many whole periods separate two period keys. */
export function periodsBetween(unit: BudgetPeriodUnit, from: string, to: string): number {
  return unit === "week"
    ? Math.round((dayNumber(to) - dayNumber(from)) / 7)
    : (monthIndex(to) - monthIndex(from)) / MONTHS[unit];
}
