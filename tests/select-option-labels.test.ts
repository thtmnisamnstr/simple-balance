import { afterEach, describe, expect, it, vi } from "vitest";
import { currencyOptionLabel, timezoneOptionLabel } from "../src/client/select-options.js";

/**
 * A label is asked for by every option of a select at every render of its form,
 * and making its formatters is most of what it costs: Settings made 836 of them
 * each time anything on the page changed.
 */
describe("the labels of a long select", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("are worked out once an hour for a time zone, which is when one can change", () => {
    vi.useFakeTimers({ now: new Date("2026-03-08T09:30:00Z") });
    const made = vi.spyOn(Intl, "DateTimeFormat");
    const before = timezoneOptionLabel("America/Los_Angeles");
    const first = made.mock.calls.length;
    expect(first).toBeGreaterThan(0);
    expect(timezoneOptionLabel("America/Los_Angeles")).toBe(before);
    expect(made.mock.calls.length).toBe(first);
    // The clocks there went forward at ten o'clock in UTC that morning.
    vi.setSystemTime(new Date("2026-03-08T10:00:00Z"));
    expect(timezoneOptionLabel("America/Los_Angeles")).not.toBe(before);
  });

  it("are made with one formatter for every currency", () => {
    currencyOptionLabel("USD");
    const made = vi.spyOn(Intl, "DisplayNames");
    for (const code of ["USD", "EUR", "JPY", "CHF"]) currencyOptionLabel(code);
    expect(made).not.toHaveBeenCalled();
  });
});
