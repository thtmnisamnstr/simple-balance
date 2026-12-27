/**
 * The ranges a page offers by name, and the days each one is on a given day.
 *
 * Shared because a saved filter keeps the name rather than the days: the page
 * works it out when the filter is opened, and an agent is told the days it
 * covers today by the same function.
 */
import type { BudgetPeriodUnit } from "./domain.js";
import { addPeriods, type MonthStarts, periodAt, periodOf } from "./periods.js";

export const datePresets = [
  "this-month",
  "last-month",
  "year-to-date",
  "last-year",
  "last-30",
  "last-90",
  "all-time",
  "custom",
] as const;

export type DatePreset = (typeof datePresets)[number];

export const dateOnlyUtc = (date: Date) => {
  const year = date.getUTCFullYear();
  const month = String(date.getUTCMonth() + 1).padStart(2, "0");
  const day = String(date.getUTCDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
};

export const addDaysUtc = (date: Date, days: number) => {
  const result = new Date(date);
  result.setUTCDate(result.getUTCDate() + days);
  return result;
};

/**
 * Empty at an end the preset leaves open. A month and a year are the person's
 * own, so this month here and this month on the budget page are the same days.
 */
export function rangeForPresetOn(preset: DatePreset, today: string, monthStarts: MonthStarts) {
  const [year, month, day] = today.split("-").map(Number) as [number, number, number];
  const calendarNow = new Date(Date.UTC(year, month - 1, day));
  const last = (unit: BudgetPeriodUnit) => {
    const { key } = periodOf(monthStarts, unit, today);
    const { start, end } = periodAt(monthStarts, unit, addPeriods(unit, key, -1));
    return { start, end };
  };
  switch (preset) {
    case "this-month":
      return { start: periodOf(monthStarts, "month", today).start, end: today };
    case "last-month":
      return last("month");
    case "year-to-date":
      return { start: periodOf(monthStarts, "year", today).start, end: today };
    case "last-year":
      return last("year");
    case "last-30":
      return { start: dateOnlyUtc(addDaysUtc(calendarNow, -29)), end: today };
    case "last-90":
      return { start: dateOnlyUtc(addDaysUtc(calendarNow, -89)), end: today };
    case "all-time":
      return { start: "", end: "" };
    default:
      return { start: "", end: today };
  }
}
