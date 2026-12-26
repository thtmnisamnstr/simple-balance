// @vitest-environment jsdom

import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { queryString } from "../src/client/api.js";
import { DateRangeBar } from "../src/client/components.js";
import { periodsBack, rangeForPreset, useDateRange } from "../src/client/date-range.js";
import { BrowserRouter } from "../src/client/router.js";
import { TimezoneProvider } from "../src/client/timezone.js";

function visit(search: string) {
  window.history.replaceState(null, "", `/transactions${search}`);
}

/** Surfaces exactly what a list view would send to the API. */
function RangeProbe() {
  const { start, end, preset } = useDateRange();
  return (
    <dl>
      <dt>preset</dt>
      <dd data-testid="preset">{preset}</dd>
      <dt>query</dt>
      <dd data-testid="query">{queryString({ start, end })}</dd>
    </dl>
  );
}

function renderRange() {
  return render(
    <BrowserRouter>
      <TimezoneProvider timezone="UTC">
        <DateRangeBar />
        <RangeProbe />
      </TimezoneProvider>
    </BrowserRouter>,
  );
}

const startInput = () => screen.getByLabelText("Start date");
const endInput = () => screen.getByLabelText("End date");

afterEach(() => {
  cleanup();
  visit("");
});

describe("visible date range", () => {
  it("treats all time as an unbounded range", () => {
    expect(rangeForPreset("all-time", new Date("2026-07-31T12:00:00.000Z"))).toEqual({
      start: "",
      end: "",
    });
  });

  it("keeps a reloaded all-time view unbounded", () => {
    visit("?preset=all-time");
    renderRange();

    expect(screen.getByTestId("preset")).toHaveTextContent("all-time");
    // No start/end means the request carries no date filter at all.
    expect(screen.getByTestId("query")).toBeEmptyDOMElement();
    expect(startInput()).toHaveValue("");
    expect(endInput()).toHaveValue("");
  });

  it("clears both bounds when all time is chosen", () => {
    renderRange();
    expect(screen.getByTestId("query")).not.toBeEmptyDOMElement();

    fireEvent.change(screen.getByLabelText("Date preset"), {
      target: { value: "all-time" },
    });

    expect(screen.getByTestId("query")).toBeEmptyDOMElement();
    expect(startInput()).toHaveValue("");
    expect(endInput()).toHaveValue("");
    const params = new URLSearchParams(window.location.search);
    expect(params.get("preset")).toBe("all-time");
    expect(params.has("start")).toBe(false);
    expect(params.has("end")).toBe(false);
  });

  it("bounds the default view to the current month", () => {
    renderRange();

    const expected = rangeForPreset("this-month", new Date(), "UTC");
    expect(screen.getByTestId("preset")).toHaveTextContent("this-month");
    expect(startInput()).toHaveValue(expected.start);
    expect(endInput()).toHaveValue(expected.end);
  });

  it("honors a preset supplied without explicit bounds", () => {
    visit("?preset=year-to-date");
    renderRange();

    const expected = rangeForPreset("year-to-date", new Date(), "UTC");
    expect(startInput()).toHaveValue(expected.start);
    expect(endInput()).toHaveValue(expected.end);
  });

  it("falls back to the current month for an unrecognized preset", () => {
    visit("?preset=not-a-preset");
    renderRange();

    const expected = rangeForPreset("this-month", new Date(), "UTC");
    expect(screen.getByTestId("preset")).toHaveTextContent("this-month");
    expect(startInput()).toHaveValue(expected.start);
    expect(endInput()).toHaveValue(expected.end);
  });
});

describe("the first of the last few periods", () => {
  it("counts the period the day is in, and lands inside the one it names", () => {
    // From the 31st, because a month counted back from it by moving the date
    // alone lands in the month after the one meant, in every shorter one.
    expect(periodsBack("month", "2026-03-31", 1)).toBe("2026-03-01");
    expect(periodsBack("month", "2026-03-31", 2)).toBe("2026-02-01");
    expect(periodsBack("month", "2026-03-31", 15)).toBe("2025-01-01");
    expect(periodsBack("week", "2026-03-31", 3)).toBe("2026-03-17");
    // Some day in the quarter, which the report truncates to its first.
    expect(periodsBack("quarter", "2026-03-31", 2)).toBe("2025-12-01");
    expect(periodsBack("year", "2026-03-31", 4)).toBe("2023-01-01");
  });
});

describe("today, in a page left open", () => {
  afterEach(() => vi.useRealTimers());

  // The default range ends today. Read during render, a tab left open across
  // midnight went on ending it yesterday until something else re-rendered it;
  // read from a store, it moves when the window comes back.
  it("moves to the new day when the window comes back into view", () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-07-31T23:59:00.000Z"));
    renderRange();
    expect(endInput()).toHaveValue("2026-07-31");

    vi.setSystemTime(new Date("2026-08-01T08:00:00.000Z"));
    act(() => {
      window.dispatchEvent(new Event("focus"));
    });

    expect(endInput()).toHaveValue("2026-08-01");
    expect(startInput()).toHaveValue("2026-08-01");
  });
});
