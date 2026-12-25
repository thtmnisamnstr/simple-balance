import type { BudgetPeriodUnitName } from "./api.js";
import { useSearchParams } from "./router.js";
import { calendarDateInTimezone, useTimezone, useToday } from "./timezone.js";

const dateOnlyUtc = (date: Date) => {
  const year = date.getUTCFullYear();
  const month = String(date.getUTCMonth() + 1).padStart(2, "0");
  const day = String(date.getUTCDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
};

const addDays = (date: Date, days: number) => {
  const result = new Date(date);
  result.setUTCDate(result.getUTCDate() + days);
  return result;
};

const datePresets = [
  "this-month",
  "last-month",
  "year-to-date",
  "last-30",
  "last-90",
  "all-time",
  "custom",
] as const;

export type DatePreset = (typeof datePresets)[number];

/** Ignore an unrecognized `preset` param instead of trusting the URL. */
function presetFromParam(value: string | null): DatePreset {
  return datePresets.includes(value as DatePreset) ? (value as DatePreset) : "this-month";
}

export function rangeForPreset(
  preset: DatePreset,
  now = new Date(),
  timezone = Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC",
) {
  return rangeForPresetOn(preset, calendarDateInTimezone(now, timezone));
}

/** The same, from a calendar day already worked out, as a render has it. */
function rangeForPresetOn(preset: DatePreset, today: string) {
  const [year, month, day] = today.split("-").map(Number) as [number, number, number];
  const calendarNow = new Date(Date.UTC(year, month - 1, day));
  switch (preset) {
    case "this-month":
      return {
        start: `${year}-${String(month).padStart(2, "0")}-01`,
        end: today,
      };
    case "last-month":
      return {
        start: dateOnlyUtc(new Date(Date.UTC(year, month - 2, 1))),
        end: dateOnlyUtc(new Date(Date.UTC(year, month - 1, 0))),
      };
    case "year-to-date":
      return { start: `${year}-01-01`, end: today };
    case "last-30":
      return { start: dateOnlyUtc(addDays(calendarNow, -29)), end: today };
    case "last-90":
      return { start: dateOnlyUtc(addDays(calendarNow, -89)), end: today };
    case "all-time":
      return { start: "", end: "" };
    default:
      return { start: "", end: today };
  }
}

export function useDateRange() {
  const timezone = useTimezone();
  const [params, setParams] = useSearchParams();
  const preset = presetFromParam(params.get("preset"));
  const today = useToday(timezone);
  // The active preset owns the fallback range. Deriving it from "this-month"
  // instead silently bounded "all-time" to the current month, because an
  // unbounded range stores no start/end params at all.
  const defaults = rangeForPresetOn(preset, today);
  const start = params.get("start") ?? defaults.start;
  const end = params.get("end") ?? defaults.end;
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
    setRange({ ...rangeForPreset(next, new Date(), timezone), preset: next });
  return { start, end, preset, setRange, setPreset };
}

/**
 * A day in the first of the last `count` periods, counting the one `day` is in.
 *
 * Some day in it rather than its first, because the server truncates whatever
 * it is handed and the start of an ISO week is not a rule to write down twice.
 */
export function periodsBack(unit: BudgetPeriodUnitName, day: string, count: number) {
  const [year, month, date] = day.split("-").map(Number) as [number, number, number];
  const back = count - 1;
  switch (unit) {
    case "week":
      return dateOnlyUtc(addDays(new Date(Date.UTC(year, month - 1, date)), -7 * back));
    case "month":
      return dateOnlyUtc(new Date(Date.UTC(year, month - 1 - back, 1)));
    case "quarter":
      return dateOnlyUtc(new Date(Date.UTC(year, month - 1 - 3 * back, 1)));
    case "year":
      return dateOnlyUtc(new Date(Date.UTC(year - back, 0, 1)));
  }
}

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
