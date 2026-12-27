import { datePresets, rangeForPresetOn, type DatePreset } from "../shared/date-presets.js";
import { isoDateSchema } from "../shared/domain.js";
import {
  addPeriods,
  CALENDAR_MONTHS,
  type MonthStarts,
  periodAt,
  periodOf,
} from "../shared/periods.js";
import type { BudgetPeriodUnitName } from "./api.js";
import { formatDate } from "./money.js";
import { useMonthStarts } from "./month-starts.js";
import { useSearchParams } from "./router.js";
import { calendarDateInTimezone, useTimezone, useToday } from "./timezone.js";

export type { DatePreset } from "../shared/date-presets.js";

/** Ignore an unrecognized `preset` param instead of trusting the URL. */
function presetFromParam(value: string | null): DatePreset {
  return datePresets.includes(value as DatePreset) ? (value as DatePreset) : "this-month";
}

export function rangeForPreset(
  preset: DatePreset,
  now = new Date(),
  timezone = Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC",
  monthStarts: MonthStarts = CALENDAR_MONTHS,
) {
  return rangeForPresetOn(preset, calendarDateInTimezone(now, timezone), monthStarts);
}

/** What a range covers, in words, where either end can be open. */
export const rangeInWords = (range: { start: string; end: string }) =>
  range.start && range.end
    ? `${formatDate(range.start)} to ${formatDate(range.end)}`
    : range.start
      ? `everything from ${formatDate(range.start)}`
      : range.end
        ? `everything up to ${formatDate(range.end)}`
        : "everything";

/** An end before its start. A range left open at one end has no order. */
export const rangeIsReversed = (range: { start: string; end: string }) =>
  Boolean(range.start && range.end) && range.start > range.end;

function rangeAsked(params: URLSearchParams, today: string, monthStarts: MonthStarts) {
  const preset = presetFromParam(params.get("preset"));
  // The active preset owns the fallback range. Deriving it from "this-month"
  // instead silently bounded "all-time" to the current month, because an
  // unbounded range stores no start/end params at all.
  const defaults = rangeForPresetOn(preset, today, monthStarts);
  // Empty is a range left open at that end, which this page writes itself.
  const isDay = (value: string | null) => !value || isoDateSchema.safeParse(value).success;
  // Both or neither: half of a range somebody meant is a range nobody did. And
  // not as they are, because every read refuses a day that is not one, in words
  // about YYYY-MM-DD under a control that shows no such thing.
  const unreadable = !isDay(params.get("start")) || !isDay(params.get("end"));
  const chosenStart = unreadable ? null : params.get("start");
  const chosenEnd = unreadable ? null : params.get("end");
  // A default that would put the end before the start is left open instead. It
  // is a day nobody chose, and starting a range next month is not a mistake.
  const asked = {
    start: chosenStart ?? (chosenEnd && defaults.start > chosenEnd ? "" : defaults.start),
    end: chosenEnd ?? (chosenStart && chosenStart > defaults.end ? "" : defaults.end),
  };
  // With months of their own the bar says which days a name stands for, and an
  // address can hold a name beside other days: one from last month, or one from
  // the year summary, whose years are the calendar's. Those are a range of
  // somebody's choosing and are called that.
  const renamed =
    monthStarts.length > 0 && (asked.start !== defaults.start || asked.end !== defaults.end);
  return { preset: renamed ? ("custom" as const) : preset, asked, unreadable };
}

/**
 * The same address by the name of its range alone, where the days beside the
 * name are the ones it stands for.
 *
 * For a page that reads the name by other months than the page before it did.
 * With the days left in, "Last year" would open the year summary on somebody's
 * own twelve months, under a name that says the calendar's there.
 */
export function searchByName(search: string, today: string, monthStarts: MonthStarts) {
  const params = new URLSearchParams(search);
  if (rangeAsked(params, today, monthStarts).preset === "custom") return search;
  params.delete("start");
  params.delete("end");
  return params.toString();
}

export function useDateRange() {
  const timezone = useTimezone();
  const monthStarts = useMonthStarts();
  const [params, setParams] = useSearchParams();
  const today = useToday(timezone);
  const { preset, asked, unreadable } = rangeAsked(params, today, monthStarts);
  // An address can hold an end before its start, from a bookmark or a hand edit,
  // and every read refuses one. So nothing asks for it: this month is shown, and
  // the bar is handed what was asked for so that it can say so.
  const reversed = rangeIsReversed(asked) ? asked : null;
  const { start, end } = reversed ? rangeForPresetOn("this-month", today, monthStarts) : asked;
  const setRange = (next: { start: string; end: string; preset?: DatePreset }) => {
    const updated = new URLSearchParams(params);
    if (next.start) updated.set("start", next.start);
    else updated.delete("start");
    if (next.end) updated.set("end", next.end);
    else updated.delete("end");
    updated.set("preset", next.preset ?? "custom");
    setParams(updated, { replace: true });
  };
  const setPreset = (next: DatePreset) =>
    setRange({ ...rangeForPreset(next, new Date(), timezone, monthStarts), preset: next });
  return {
    start,
    end,
    preset: reversed ? ("this-month" as const) : preset,
    reversed,
    unreadable,
    setRange,
    setPreset,
  };
}

/** The first day of the first of the last `count` periods, counting the one `day` is in. */
export const periodsBack = (
  monthStarts: MonthStarts,
  unit: BudgetPeriodUnitName,
  day: string,
  count: number,
) => {
  const { key } = periodOf(monthStarts, unit, day);
  return periodAt(monthStarts, unit, addPeriods(unit, key, 1 - count)).start;
};

/**
 * The query string a link should carry when its own text promises rows that an
 * all-time count counted (`web.md` 11.7).
 *
 * Forwarding `location.search` is not enough, and that is how the template
 * used-count link stayed broken after being recorded as fixed: Templates,
 * Categories, Payees, Accounts and Recurrences mount no `DateRangeBar`, so
 * their URL carries no `preset` at all and the forwarded string pins nothing.
 * The destination then reads a missing param as `this-month` — `presetFromParam`
 * above — and a template used forty times over two years opens a list showing
 * the handful dated this month, usually none.
 *
 * `start` and `end` are dropped rather than left alone, because `useDateRange`
 * prefers an explicit param over the preset's own range: keeping them would
 * bound "all-time" to whatever month the arriving URL happened to name. Every
 * other param is kept, so a link that also carries a batch or a payee keeps it.
 */
export function allTimeSearch(search: string) {
  const params = new URLSearchParams(search);
  params.delete("start");
  params.delete("end");
  params.set("preset", "all-time");
  return params.toString();
}

/**
 * The query string a link should carry when the figure it is on is one period's
 * and the page is showing several.
 *
 * March's row on a page showing the year opens March. With the page's own range
 * forwarded it opened the year, under a figure an eighth the size, which is a
 * link that disagrees with what was pressed.
 */
export function periodSearch(search: string, period: { start: string; end: string }) {
  const params = new URLSearchParams(search);
  params.set("start", period.start);
  params.set("end", period.end);
  params.set("preset", "custom");
  return params.toString();
}

/**
 * The same address with its range ending no later than today, for a link from a
 * figure. Every figure stops there and a list of entries does not.
 */
export function searchToToday(search: string, today: string, monthStarts: MonthStarts) {
  const { asked } = rangeAsked(new URLSearchParams(search), today, monthStarts);
  return (asked.end && asked.end <= today) || asked.start > today
    ? search
    : periodSearch(search, { start: asked.start, end: today });
}
