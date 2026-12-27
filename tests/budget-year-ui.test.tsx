// @vitest-environment jsdom

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  BudgetYear,
  BudgetYearCell,
  BudgetYearRow,
  BudgetYearSection,
} from "../src/client/api.js";
import BudgetYearPage from "../src/client/pages/BudgetYearPage.js";
import { BrowserRouter } from "../src/client/router.js";
import { TimezoneProvider } from "../src/client/timezone.js";
import { CALENDAR_MONTHS, type MonthStarts, periodsCovering } from "../src/shared/periods.js";

const today = "2026-03-20";
const groceries = "11111111-1111-4111-8111-111111111111";
const nothing: BudgetYearCell = { planned: null, spent: null };

const row = (over: Partial<BudgetYearRow>): BudgetYearRow => ({
  kind: "category",
  id: groceries,
  name: "Groceries",
  groupId: null,
  policy: null,
  cells: [
    { planned: "400", spent: "380" },
    { planned: "400", spent: "415.5" },
    { planned: "400", spent: "120" },
    ...Array.from({ length: 9 }, () => ({ planned: "400", spent: null })),
  ],
  soFar: { planned: "800", spent: "795.5", left: "4.5", periods: 2, spentWithoutBudget: "0" },
  carriedIn: null,
  ...over,
});

const section = (
  rows: BudgetYearRow[],
  unit: BudgetYearSection["periodUnit"] = "month",
): BudgetYearSection => ({
  periodUnit: unit,
  periods: periodsCovering(CALENDAR_MONTHS, unit, "2026-01-01", "2026-12-31").map(
    ({ key, start, end }) => ({
      periodStart: key,
      start,
      end,
      state: end <= today ? "finished" : start > today ? "later" : "running",
    }),
  ),
  rows,
  total: { cells: rows[0]!.cells, soFar: rows[0]!.soFar },
  carryCutAt: null,
});

const yearOf = (over: Partial<BudgetYear> = {}): BudgetYear => ({
  year: 2026,
  start: "2026-01-01",
  end: "2026-12-31",
  asOf: today,
  years: { first: 2025, last: 2027 },
  currencies: [{ currency: "USD", sections: [section([row({})])] }],
  leftOut: [],
  ...over,
});

function serve(
  answer: BudgetYear | Response,
  address = "/budgets/year",
  monthStarts?: MonthStarts,
) {
  const asked: string[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(String(input), window.location.origin);
      asked.push(`${url.pathname}${url.search}`);
      return answer instanceof Response ? answer.clone() : Response.json(answer);
    }),
  );
  window.history.replaceState(null, "", address);
  render(
    <QueryClientProvider
      client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
    >
      <TimezoneProvider timezone="UTC" monthStarts={monthStarts}>
        <BrowserRouter>
          <BudgetYearPage />
        </BrowserRouter>
      </TimezoneProvider>
    </QueryClientProvider>,
  );
  return asked;
}

const cellsOf = (name: string | RegExp) =>
  within(screen.getByRole("rowheader", { name }).closest("tr")!)
    .getAllByRole("cell")
    .map((cell) => cell.textContent);

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date(`${today}T15:00:00Z`));
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  window.history.replaceState(null, "", "/");
});

describe("a year of budgets on the page", () => {
  it("is this year, with a table for each currency", async () => {
    const asked = serve(
      yearOf({
        currencies: [
          { currency: "USD", sections: [section([row({})])] },
          { currency: "EUR", sections: [section([row({})])] },
        ],
      }),
    );
    expect(await screen.findAllByRole("table")).toHaveLength(2);
    expect(screen.queryByText(/Carried-in figures/)).toBeNull();
    expect(asked).toEqual(["/api/v1/budget-year?year=2026&includeUnbudgeted=true"]);
    expect(screen.getByRole("heading", { level: 1, name: "Budgets for 2026" })).toBeVisible();
    expect(screen.getAllByRole("heading", { level: 2 }).map((one) => one.textContent)).toEqual([
      "USD",
      "EUR",
    ]);
  });

  it("marks the month under way and the ones to come, and gives those their plan alone", async () => {
    serve(yearOf());
    await screen.findByRole("table");
    expect(screen.getAllByRole("columnheader").map((one) => one.textContent)).toEqual([
      "Category or group",
      "Planned",
      "Spent",
      "Left",
      "Jan",
      "Feb",
      "Mar so far",
      ...["Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"].map(
        (month) => `${month} planned`,
      ),
    ]);
    const cells = cellsOf(/^Groceries/);
    expect(cells.slice(0, 7)).toEqual([
      "$800.00",
      "$795.50",
      "$4.50",
      "$380.00 of $400.00",
      "$415.50 over $400.00",
      "$120.00 of $400.00",
      "$400.00",
    ]);
    expect(
      screen.getByText("By the month. Planned, spent and left are for January to February."),
    ).toBeInTheDocument();
  });

  const starts: MonthStarts = [{ firstMonth: "2020-01-01", day: 25 }];
  /** The year kept under 2027 as it is on a day in one of its months. */
  const year2027 = (asOf: string) => {
    vi.setSystemTime(new Date(`${asOf}T12:00:00Z`));
    const periods = periodsCovering(starts, "month", "2026-12-25", "2027-12-24").map(
      ({ key, start, end }) => ({
        periodStart: key,
        start,
        end,
        state:
          end <= asOf
            ? ("finished" as const)
            : start > asOf
              ? ("later" as const)
              : ("running" as const),
      }),
    );
    return serve(
      yearOf({
        year: 2027,
        start: "2026-12-25",
        end: "2027-12-24",
        asOf,
        currencies: [{ currency: "USD", sections: [{ ...section([row({})]), periods }] }],
      }),
      undefined,
      starts,
    );
  };

  it("says once where a carry was cut short, whichever currency it is in", async () => {
    const cut = { ...section([row({ carriedIn: "12000" })]), carryCutAt: "2016-01-01" };
    serve(
      yearOf({
        currencies: [
          { currency: "USD", sections: [cut] },
          { currency: "EUR", sections: [cut] },
        ],
      }),
    );
    expect(await screen.findByText(/Carried-in figures start from/)).toHaveTextContent(
      "Carried-in figures start from Jan 1, 2016, which is as far back as this looks.",
    );
  });

  it("is the twelve months somebody chose, by their days, and the year this one is in", async () => {
    // Two days into the month kept under January.
    const asked = year2027("2026-12-27");
    await screen.findByRole("table");
    expect(asked).toEqual(["/api/v1/budget-year?year=2027&includeUnbudgeted=true"]);
    const headings = screen
      .getAllByRole("columnheader")
      .map((one) => one.textContent!.replaceAll("\u00a0", " "));
    expect(headings.slice(4, 7)).toEqual([
      "Dec 25, 2026 – Jan 24, 2027 so far",
      "Jan 25 – Feb 24 planned",
      "Feb 25 – Mar 24 planned",
    ]);
    // What each cell is called on a phone, where there is no heading over it.
    expect(
      [...document.querySelectorAll(".budget-year-cell")]
        .slice(0, 2)
        .map((cell) => cell.getAttribute("data-figure")),
    ).toEqual(["Dec 25, 2026 – Jan 24, 2027 so far", "Jan 25 – Feb 24, planned"]);
  });

  it("adds up and exports those months by their days, once one of them is over", async () => {
    const saved: Blob[] = [];
    vi.stubGlobal(
      "URL",
      Object.assign(class extends URL {}, {
        createObjectURL: (blob: Blob) => {
          saved.push(blob);
          return "blob:saved";
        },
        revokeObjectURL: () => undefined,
      }),
    );
    year2027("2027-01-26");
    expect(
      await screen.findByText(/Planned, spent and left are for Dec 25, 2026 – Jan 24, 2027\./),
    ).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Download CSV" }));
    const [heading, line] = (await saved[0]!.text()).split("\r\n");
    expect(heading).toContain("Dec 25, 2026 – Jan 24, 2027");
    expect(heading).not.toContain("January");
    // The same days in the column that says what the sums in the row are over.
    expect(line).toContain("Dec 25, 2026 – Jan 24, 2027");
  });

  it("opens a budget's months for a phone, and says so to a screen reader", async () => {
    serve(yearOf());
    const button = await screen.findByRole("button", { name: "Show months of Groceries" });
    expect(button).toHaveAttribute("aria-expanded", "false");
    fireEvent.click(button);
    expect(button).toHaveAttribute("aria-expanded", "true");
    expect(button).toHaveTextContent("Hide months");
    expect(button.closest("tr")).toHaveAttribute("data-open");
    // The one that was pressed, and no other.
    expect(screen.getByRole("button", { name: "Show months of All budgets" })).toHaveAttribute(
      "aria-expanded",
      "false",
    );
  });

  it("names a weekly budget as left out, with the way to it", async () => {
    serve(yearOf({ leftOut: [{ name: "Coffee", currency: "USD", periodUnit: "week" }] }));
    expect(await screen.findByText(/Coffee \(USD\) is budgeted by the week/)).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Budgets, weekly" })).toHaveAttribute(
      "href",
      "/budgets?period=week",
    );
  });

  it("says a figure that cannot be known yet is not known, and why", async () => {
    const cells = [...row({}).cells];
    cells[11] = { planned: null, spent: null, undecided: true };
    serve(yearOf({ currencies: [{ currency: "USD", sections: [section([row({ cells })])] }] }));
    await screen.findByRole("table");
    expect(cellsOf(/^Groceries/).at(-1)).toBe("Not known yet");
    expect(
      screen.getByText(/worked out from spending or income that has not happened/),
    ).toBeVisible();
  });

  it("keeps the year and what is left out in the address", async () => {
    const asked = serve(yearOf());
    await screen.findByRole("table");
    fireEvent.change(screen.getByRole("combobox", { name: "Year" }), { target: { value: "2025" } });
    fireEvent.click(screen.getByRole("checkbox", { name: "Show categories with no budget" }));
    await waitFor(() =>
      expect(asked.at(-1)).toBe("/api/v1/budget-year?year=2025&includeUnbudgeted=false"),
    );
    expect(window.location.search).toBe("?year=2025&unbudgeted=0");
  });

  it("reads an address that holds no year as this one", async () => {
    const asked = serve(yearOf(), "/budgets/year?year=20266");
    await screen.findByRole("table");
    expect(asked).toEqual(["/api/v1/budget-year?year=2026&includeUnbudgeted=true"]);
  });

  it("says there is nothing, and how to see spending where that is what is hidden", async () => {
    serve(yearOf({ currencies: [] }), "/budgets/year?unbudgeted=0");
    expect(
      await screen.findByRole("heading", { name: "Nothing is budgeted in this year" }),
    ).toBeVisible();
    expect(
      screen.getByText(
        "Spending with no budget is left out. Turn on Show categories with no budget.",
      ),
    ).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Download CSV" })).toBeDisabled();
  });

  it("says it did not load, and not that there is nothing", async () => {
    serve(Response.json({ error: { code: "INTERNAL", message: "It broke." } }, { status: 500 }));
    expect(await screen.findByRole("alert")).toHaveTextContent("It broke.");
    expect(screen.queryByRole("heading", { level: 2 })).toBeNull();
  });

  it("adds up no month there is nothing to add up, and no budgets where there are none", async () => {
    const unbudgeted = row({
      cells: [{ planned: null, spent: "20" }, ...Array.from({ length: 11 }, () => nothing)],
      soFar: { planned: null, spent: "20", left: null, periods: 0, spentWithoutBudget: "20" },
    });
    serve(yearOf({ currencies: [{ currency: "USD", sections: [section([unbudgeted])] }] }));
    await screen.findByRole("table");
    expect(cellsOf(/^Groceries/).slice(0, 5)).toEqual(["—", "$20.00", "—", "$20.00", "—"]);
    expect(screen.queryByRole("rowheader", { name: /^All budgets/ })).toBeNull();
  });
});
