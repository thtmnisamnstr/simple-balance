import { describe, expect, it } from "vitest";
import type { SavedFilter } from "../src/client/api.js";
import { betweenPages } from "../src/client/router.js";
import {
  sameFilters,
  savedFilterAddress,
  savedFilterSearch,
  savedRange,
} from "../src/client/saved-view.js";
import { rangeForPresetOn } from "../src/shared/date-presets.js";
import type { SavedFilterFields } from "../src/shared/domain.js";
import { CALENDAR_MONTHS } from "../src/shared/periods.js";

const saved = (filters: SavedFilterFields, page: SavedFilter["page"] = "reports"): SavedFilter => ({
  id: "f1",
  page,
  name: "Mine",
  filters,
  range: { start: null, end: null },
  missing: { accountIds: [], tagIds: [] },
  version: 1,
});
const written = (filters: SavedFilterFields) =>
  Object.fromEntries(new URLSearchParams(savedFilterSearch(saved(filters))));

describe("the address of a saved filter", () => {
  it("is its page, its report and its id, and nothing it holds", () => {
    expect(
      savedFilterAddress(saved({ report: "categories", accountIds: ["a"], bucket: "year" })),
    ).toEqual({ pathname: "/reports/categories", search: "view=f1" });
    expect(savedFilterAddress(saved({ search: "Jane Doe" }, "transactions"))).toEqual({
      pathname: "/transactions",
      search: "view=f1",
    });
  });

  it("is read as the address its page would have written", () => {
    expect(
      written({
        report: "categories",
        preset: "year-to-date",
        accountIds: ["a", "b"],
        tagIds: ["t"],
        bucket: "quarter",
        compare: "previous-year",
        includeArchived: true,
      }),
    ).toEqual({
      view: "f1",
      preset: "year-to-date",
      accounts: "a,b",
      tags: "t",
      bucket: "quarter",
      compare: "1",
      archived: "1",
    });
  });

  /** The words somebody typed are read from the filter and never put in an address. */
  it("never carries a search", () => {
    expect(savedFilterSearch(saved({ search: "ZELLE TO JANE DOE" }, "transactions"))).toBe(
      "view=f1&preset=all-time",
    );
  });

  /**
   * An end left out of an address means today, so a filter whose range is open
   * says so with an empty one.
   */
  it("keeps the days it was given, and an open end open", () => {
    expect(written({ start: "2025-04-06", end: "2026-04-05" })).toEqual({
      view: "f1",
      preset: "custom",
      start: "2025-04-06",
      end: "2026-04-05",
    });
    expect(written({ start: "2025-04-06" })).toMatchObject({ start: "2025-04-06", end: "" });
  });
});

describe("the range a filter is saved with", () => {
  const today = "2026-03-10";
  it("is the name while the days are the ones it names", () => {
    expect(
      savedRange(
        { preset: "this-month", ...rangeForPresetOn("this-month", today, CALENDAR_MONTHS) },
        today,
        CALENDAR_MONTHS,
      ),
    ).toEqual({ preset: "this-month" });
  });

  it("is the days once the name no longer says them", () => {
    // An address kept since February names this month and holds February.
    const february = { preset: "this-month" as const, start: "2026-02-01", end: "2026-02-17" };
    expect(savedRange(february, today, CALENDAR_MONTHS)).toEqual({
      start: "2026-02-01",
      end: "2026-02-17",
    });
  });

  it("offers the whole of last year by name", () => {
    expect(rangeForPresetOn("last-year", today, CALENDAR_MONTHS)).toEqual({
      start: "2025-01-01",
      end: "2025-12-31",
    });
  });
});

describe("whether a page still shows what its filter says", () => {
  it("does not mind the order accounts were ticked in, or a default written out", () => {
    expect(
      sameFilters("reports", { accountIds: ["a", "b"] }, { accountIds: ["b", "a"], tagIds: [] }),
    ).toBe(true);
    expect(
      sameFilters("transactions", { sort: "date", direction: "desc", preset: "all-time" }, {}),
    ).toBe(true);
    expect(sameFilters("reports", { includeArchived: false }, {})).toBe(true);
  });

  it("minds everything else", () => {
    const base: SavedFilterFields = { report: "categories", preset: "last-year" };
    for (const change of [
      { report: "tags" },
      { preset: "this-month" },
      { bucket: "month" },
      { compare: "previous-year" },
      { includeArchived: true },
      { accountIds: ["a"] },
      { tagIds: ["t"] },
    ] satisfies SavedFilterFields[]) {
      expect(sameFilters("reports", base, { ...base, ...change }), JSON.stringify(change)).toBe(
        false,
      );
    }
    expect(sameFilters("transactions", {}, { direction: "asc" })).toBe(false);
    expect(sameFilters("transactions", {}, { search: "rent" })).toBe(false);
  });
});

describe("the sidebar's links", () => {
  it("keep the dates and drop what the page was narrowed to", () => {
    expect(
      betweenPages(
        "?view=f1&preset=custom&start=2026-01-01&end=2026-01-31&accounts=a,b&tags=t&name=Jane",
      ),
    ).toBe("preset=custom&start=2026-01-01&end=2026-01-31");
  });
});
