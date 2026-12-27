import type { SavedFilterFields, SavedFilterPage } from "../shared/domain.js";
import { rangeForPresetOn, type DatePreset } from "../shared/date-presets.js";
import type { MonthStarts } from "../shared/periods.js";
import type { SavedFilter } from "./api.js";

/** The address that opens a saved filter, and all a bookmark of one should hold. */
export function savedFilterAddress(filter: SavedFilter) {
  return {
    pathname:
      filter.page === "reports"
        ? `/reports/${filter.filters.report ?? "net-worth"}`
        : "/transactions",
    search: `view=${filter.id}`,
  };
}

/**
 * What a saved filter says, as the address its page would have written.
 *
 * A range saved by name is written by name alone. The days it stands for are
 * worked out by whoever reads it, so the filter shows this month and not the
 * month it was opened in. A range with an open end says so with an empty date,
 * because leaving the date out means today.
 */
export function savedFilterSearch({ id, filters }: SavedFilter): string {
  const params = new URLSearchParams({ view: id });
  if (filters.start === undefined && filters.end === undefined) {
    params.set("preset", filters.preset ?? "all-time");
  } else {
    params.set("preset", "custom");
    params.set("start", filters.start ?? "");
    params.set("end", filters.end ?? "");
  }
  if (filters.accountIds?.length) params.set("accounts", filters.accountIds.join(","));
  if (filters.tagIds?.length) params.set("tags", filters.tagIds.join(","));
  if (filters.type) params.set("type", filters.type);
  if (filters.uncategorized) params.set("uncategorized", "1");
  if (filters.bucket) params.set("bucket", filters.bucket);
  if (filters.compare) params.set("compare", "1");
  if (filters.includeArchived) params.set("archived", "1");
  return params.toString();
}

/**
 * The range on screen as a filter keeps it: the name while the days are still
 * the ones it names, and the days once they are not. An address from last month
 * can say both, and what it shows is the days.
 */
export function savedRange(
  range: { preset: DatePreset; start: string; end: string },
  today: string,
  monthStarts: MonthStarts,
): Pick<SavedFilterFields, "preset" | "start" | "end"> {
  if (range.preset !== "custom") {
    const named = rangeForPresetOn(range.preset, today, monthStarts);
    if (named.start === range.start && named.end === range.end) return { preset: range.preset };
  }
  return {
    ...(range.start ? { start: range.start } : {}),
    ...(range.end ? { end: range.end } : {}),
  };
}

/** One spelling for the ways of saying nothing, so two filters can be compared. */
function settled(page: SavedFilterPage, filters: SavedFilterFields) {
  const { sort = "date", direction = "desc", preset, ...rest } = filters;
  const said: Record<string, unknown> = {
    ...rest,
    ...(page === "transactions" ? { sort, direction } : {}),
    ...(preset === "all-time" ? {} : { preset }),
  };
  return JSON.stringify(
    Object.keys(said)
      .sort()
      .map((key) => [key, Array.isArray(said[key]) ? [...said[key]].sort() : said[key]] as const)
      .filter(
        ([, value]) =>
          value !== undefined && value !== false && !(Array.isArray(value) && !value.length),
      ),
  );
}

export const sameFilters = (
  page: SavedFilterPage,
  left: SavedFilterFields,
  right: SavedFilterFields,
) => settled(page, left) === settled(page, right);
