// @vitest-environment jsdom

import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { queryString } from "../src/client/api.js";
import { DateRangeBar } from "../src/client/components.js";
import { periodsBack, rangeForPreset, useDateRange } from "../src/client/date-range.js";
import { BrowserRouter } from "../src/client/router.js";
import { TimezoneProvider } from "../src/client/timezone.js";
import { CALENDAR_MONTHS } from "../src/shared/periods.js";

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

/**
 * An end before its start. Some reads refuse one and some answer it with
 * nothing, and a page showed that nothing as a figure: "$0.00" and "No spending
 * in this range", for a year that had plenty.
 */
describe("an end before its start", () => {
  const query = () => screen.getByTestId("query").textContent;

  it("is marked on both dates and asked of nobody", () => {
    visit("?start=2026-03-01&end=2026-03-31&preset=custom");
    renderRange();
    fireEvent.change(endInput(), { target: { value: "2026-01-15" } });

    expect(endInput()).toHaveValue("2026-01-15");
    const wrong = screen.getByText(/The end is before the start/);
    // What the page is showing meanwhile, which is no longer what the dates say.
    expect(wrong).toHaveTextContent("this page shows Mar 1, 2026 to Mar 31, 2026.");
    for (const field of [startInput(), endInput()]) {
      expect(field).toHaveAttribute("aria-invalid", "true");
      expect(field).toHaveAttribute("aria-describedby", wrong.id);
    }
    expect(query()).toBe("start=2026-03-01&end=2026-03-31");
    expect(new URLSearchParams(window.location.search).get("end")).toBe("2026-03-31");
  });

  it("takes both dates as typed once the other is put right", () => {
    visit("?start=2026-03-01&end=2026-03-31&preset=custom");
    renderRange();
    fireEvent.change(endInput(), { target: { value: "2026-01-15" } });
    fireEvent.change(startInput(), { target: { value: "2026-01-01" } });

    expect(query()).toBe("start=2026-01-01&end=2026-01-15");
    expect(screen.queryByText(/The end is before the start/)).not.toBeInTheDocument();
    expect(startInput()).not.toHaveAttribute("aria-invalid");
  });

  it("is forgotten when a preset is chosen instead", () => {
    renderRange();
    const month = startInput().getAttribute("value");
    fireEvent.change(endInput(), { target: { value: "2020-01-15" } });
    expect(screen.getByLabelText("Date preset")).toHaveValue("custom");
    // The one already in force, so the address itself does not move.
    fireEvent.change(screen.getByLabelText("Date preset"), { target: { value: "this-month" } });

    expect(screen.queryByText(/The end is before the start/)).not.toBeInTheDocument();
    expect(startInput()).toHaveValue(month);
  });

  it("is said of an address that holds one, and this month is shown", () => {
    visit("?start=2026-10-06&end=2026-01-01&preset=custom");
    renderRange();

    expect(startInput()).toHaveValue("2026-10-06");
    expect(endInput()).toHaveValue("2026-01-01");
    expect(screen.getByText(/The end is before the start/)).toBeInTheDocument();
    const month = rangeForPreset("this-month", new Date(), "UTC");
    expect(query()).toBe(queryString(month));
  });

  it("is never made out of a day nobody chose", () => {
    // Custom ends today unless told otherwise, and a range from next month on
    // is not a mistake.
    visit("?start=2999-01-01&preset=custom");
    renderRange();
    expect(query()).toBe("start=2999-01-01");
    expect(endInput()).toHaveValue("");
    expect(startInput()).not.toHaveAttribute("aria-invalid");
  });
});

/**
 * A date being typed over reads as blank from its first key to its last. Sent on
 * as "no end", it became today, in the field and under the fingers typing it.
 */
describe("a date part-way through being typed", () => {
  const query = () => screen.getByTestId("query").textContent;
  const march = () => {
    visit("?start=2026-03-01&end=2026-03-31&preset=custom");
    renderRange();
  };
  const halfTyped = (field: HTMLElement) => {
    fireEvent.change(field, { target: { value: "" } });
    Object.defineProperty(field, "validity", { value: { badInput: true }, configurable: true });
  };

  it("is left as it is, and moves nothing", () => {
    march();
    halfTyped(endInput());
    expect(endInput()).toHaveValue("");
    expect(query()).toBe("start=2026-03-01&end=2026-03-31");
    fireEvent.change(endInput(), { target: { value: "2027-01-15" } });
    expect(query()).toBe("start=2026-03-01&end=2027-01-15");
  });

  it("goes back to the date it was when it is left there", () => {
    march();
    halfTyped(endInput());
    fireEvent.blur(endInput());
    expect(endInput()).toHaveValue("2026-03-31");
    expect(query()).toBe("start=2026-03-01&end=2026-03-31");
  });

  it("is no date once it is cleared and left", () => {
    march();
    fireEvent.change(startInput(), { target: { value: "" } });
    expect(query()).toBe("start=2026-03-01&end=2026-03-31");
    fireEvent.blur(startInput());
    expect(startInput()).toHaveValue("");
    expect(query()).toBe("end=2026-03-31");
  });
});

it("reads a day that is not one as no day at all", () => {
  // Every read refuses it, in words about YYYY-MM-DD, under a control that
  // shows no such thing.
  visit("?start=2026-02-31&end=soon&preset=last-year");
  renderRange();
  expect(screen.getByTestId("query").textContent).toBe(
    queryString(rangeForPreset("last-year", new Date(), "UTC")),
  );
});

describe("the first of the last few periods", () => {
  it("counts the period the day is in, and lands inside the one it names", () => {
    // From the 31st, because a month counted back from it by moving the date
    // alone lands in the month after the one meant, in every shorter one.
    expect(periodsBack(CALENDAR_MONTHS, "month", "2026-03-31", 1)).toBe("2026-03-01");
    expect(periodsBack(CALENDAR_MONTHS, "month", "2026-03-31", 2)).toBe("2026-02-01");
    expect(periodsBack(CALENDAR_MONTHS, "month", "2026-03-31", 15)).toBe("2025-01-01");
    expect(periodsBack(CALENDAR_MONTHS, "week", "2026-03-31", 3)).toBe("2026-03-16");
    expect(periodsBack(CALENDAR_MONTHS, "quarter", "2026-03-31", 2)).toBe("2025-10-01");
    expect(periodsBack(CALENDAR_MONTHS, "year", "2026-03-31", 4)).toBe("2023-01-01");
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
