// @vitest-environment jsdom

import { QueryClient, QueryClientProvider, useQuery } from "@tanstack/react-query";
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { type ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ActivityList } from "../src/client/ActivityList.js";
import { api, type Session } from "../src/client/api.js";
import { CategoryFigureLink } from "../src/client/CategoryFigureLink.js";
import { BarChart, LineChart } from "../src/client/charts.js";
import { DateRangeBar } from "../src/client/components.js";
import { useDateRange } from "../src/client/date-range.js";
import { MonthStartPreference } from "../src/client/MonthStartPreference.js";
import BudgetsPage from "../src/client/pages/BudgetsPage.js";
import ReportsPage from "../src/client/pages/ReportsPage.js";
import { BrowserRouter, Route, Routes } from "../src/client/router.js";
import { TimezoneProvider } from "../src/client/timezone.js";
import { changeMonthStart, monthStartDayOf, type MonthStarts } from "../src/shared/periods.js";

/**
 * A month that starts on payday, on the pages: chosen in Settings, and said by
 * its days wherever a month's name would be about other ones.
 */
const today = "2026-12-26";
const payday: MonthStarts = [{ firstMonth: "2020-01-01", day: 25 }];

const session = (monthStarts: MonthStarts) =>
  ({
    user: { id: "u1", name: "Ada", email: "ada@example.com" },
    preferences: {
      timezone: "UTC",
      defaultCurrency: "USD",
      chosen: true,
      theme: "system",
      monthStartDay: monthStartDayOf(monthStarts),
      monthStarts,
    },
    auth: { hasLocalPassword: true, hasGoogle: false },
  }) as unknown as Session;

const groceries = "11111111-1111-4111-8111-111111111111";
type Reply = (url: URL, init?: RequestInit) => unknown;
/** What a page is told by a route the test has nothing to say about. */
const elsewhere = ({ pathname }: URL) =>
  /moves|tags|saved-filters/.test(pathname) ? { items: [], nextCursor: null } : [];

function serve(reply: Reply) {
  const asked: URL[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input), window.location.origin);
      asked.push(url);
      const answer = reply(url, init) ?? elsewhere(url);
      return answer instanceof Response ? answer : Response.json(answer);
    }),
  );
  return asked;
}

const open = (address: string, monthStarts: MonthStarts | undefined, page: ReactNode) => {
  window.history.replaceState(null, "", address);
  return render(
    <QueryClientProvider
      client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
    >
      <TimezoneProvider timezone="UTC" monthStarts={monthStarts}>
        <BrowserRouter>{page}</BrowserRouter>
      </TimezoneProvider>
    </QueryClientProvider>,
  );
};

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date(`${today}T12:00:00Z`));
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  window.history.replaceState(null, "", "/");
});

describe("choosing the day a month starts on", () => {
  /** The form under a session read the way the app reads it, over a server that keeps the day. */
  function settings({ chosen = [], refuse }: { chosen?: MonthStarts; refuse?: string } = {}) {
    const server = { monthStarts: chosen };
    const sent: unknown[] = [];
    const asked = serve((url, init) => {
      if (url.pathname === "/api/v1/preferences") {
        const body = JSON.parse(String(init!.body)) as { monthStartDay: number };
        sent.push(body);
        if (refuse) return Response.json({ error: { message: refuse } }, { status: 503 });
        server.monthStarts = changeMonthStart(server.monthStarts, body.monthStartDay, today);
        return session(server.monthStarts).preferences;
      }
      return url.pathname === "/api/v1/session" ? session(server.monthStarts) : undefined;
    });
    function App() {
      const { data } = useQuery({
        queryKey: ["session"],
        queryFn: () => api<Session>("/api/v1/session"),
      });
      // Another page's figures, which go out of date with the day.
      useQuery({ queryKey: ["budget-report"], queryFn: () => api("/api/v1/budget-report") });
      return data ? (
        <TimezoneProvider timezone="UTC" monthStarts={data.preferences.monthStarts}>
          <MonthStartPreference preferences={data.preferences} />
        </TimezoneProvider>
      ) : null;
    }
    open("/settings", undefined, <App />);
    return { sent, asked };
  }
  const day = () => screen.findByLabelText("What day are you usually paid?");
  const choose = async (value: string) => fireEvent.change(await day(), { target: { value } });

  it("asks for the day they are paid and says nothing more to somebody with the 1st", async () => {
    settings();
    expect(await day()).toHaveValue("1");
    expect(within(await day()).getAllByRole("option")).toHaveLength(31);
    expect(
      screen.getByText(/If it moves, choose the earliest day it can arrive\./),
    ).toBeInTheDocument();
    // What it does not follow, said where it is chosen.
    expect(screen.getByText(/moves for a weekend, or comes twice a month/)).toBeInTheDocument();
    expect(screen.queryByRole("status")).toBeNull();
  });

  it("says what will happen before it is saved, and what did after", async () => {
    const { sent, asked } = settings();
    await choose("28");
    expect(screen.getByRole("status")).toHaveTextContent(
      "The month under way runs to Dec 27, 2026, and from Dec 28, 2026 every month starts on day 28. Months already over stay as they are, and no budget and no transaction is changed.",
    );
    expect(sent).toEqual([]);
    fireEvent.click(screen.getByRole("button", { name: "Save month start" }));
    expect(await screen.findByText("Month start saved.")).toBeInTheDocument();
    expect(sent).toEqual([{ monthStartDay: 28 }]);
    // Still to begin, so it goes on being said, without what saving would do.
    expect(await screen.findByText(/runs to Dec 27, 2026/)).not.toHaveTextContent(
      "Months already over",
    );
    // Everything else that says a month is asked again.
    await waitFor(() =>
      expect(asked.filter(({ pathname }) => pathname === "/api/v1/budget-report")).toHaveLength(2),
    );
  });

  it("says it of the month that is under way for somebody who chose before", async () => {
    settings({ chosen: payday });
    await choose("10");
    // The month that began yesterday, and not the calendar's December.
    expect(
      screen.getByText(/^The month under way runs to Feb 9, 2027, and from Feb 10, 2027 /),
    ).toBeInTheDocument();
  });

  it("keeps what was picked where the server did not take it, and says why", async () => {
    settings({ refuse: "The server is busy." });
    await choose("10");
    fireEvent.click(screen.getByRole("button", { name: "Save month start" }));
    expect(await screen.findByText("The server is busy.")).toBeInTheDocument();
    expect(await day()).toHaveValue("10");
    // The refusal was about that day, and goes when another is picked.
    await choose("11");
    expect(screen.queryByText("The server is busy.")).toBeNull();
  });
});

describe("the ranges a page offers", () => {
  function Asked() {
    const { start, end, preset } = useDateRange();
    return <output>{`${preset} ${start} ${end}`}</output>;
  }
  const bar = (monthStarts: MonthStarts | undefined, search = "") => {
    open(
      `/transactions${search}`,
      monthStarts,
      <>
        <DateRangeBar />
        <Asked />
      </>,
    );
    return screen.getAllByRole("option").map(({ textContent }) => textContent);
  };
  const asked = () => document.querySelector("output")!.textContent;

  it("say which days they are, and the ones that are not by the month do not", () => {
    expect(bar(payday)).toEqual([
      "This month (Dec 25 – 26)",
      "Last month (Nov 25 – Dec 24)",
      "Year to date (Dec 25 – 26, 2026)",
      "Last year (Dec 25, 2025 – Dec 24, 2026)",
      "Last 30 days",
      "Last 90 days",
      "All time",
      "Custom",
    ]);
    expect(asked()).toBe("this-month 2026-12-25 2026-12-26");
  });

  it("go to the days of the name that is picked, and to this month where an address is no range", () => {
    bar(payday);
    fireEvent.change(screen.getByRole("combobox", { name: "Date preset" }), {
      target: { value: "last-month" },
    });
    expect(asked()).toBe("last-month 2026-11-25 2026-12-24");
    cleanup();
    bar(payday, "?preset=custom&start=2026-12-20&end=2026-12-01");
    expect(asked()).toBe("this-month 2026-12-25 2026-12-26");
  });

  it("are the names alone, over the calendar's days, for somebody who never chose", () => {
    expect(bar(undefined)).toEqual([
      "This month",
      "Last month",
      "Year to date",
      "Last year",
      "Last 30 days",
      "Last 90 days",
      "All time",
      "Custom",
    ]);
    expect(asked()).toBe("this-month 2026-12-01 2026-12-26");
  });

  it("are called custom where the address has the name beside other days", () => {
    bar(payday, "?preset=last-month&start=2026-11-01&end=2026-11-30");
    expect(asked()).toBe("custom 2026-11-01 2026-11-30");
    cleanup();
    // Which the bar says nothing about for the calendar's, as it never did.
    bar(undefined, "?preset=last-month&start=2026-10-01&end=2026-10-31");
    expect(asked()).toBe("last-month 2026-10-01 2026-10-31");
  });
});

describe("a budget's month on its page", () => {
  const period = {
    periodStart: "2027-01-01",
    start: "2026-12-25",
    end: "2027-01-24",
    partial: true,
    currency: "USD",
    budgeted: "400",
    spent: "40",
    carriedIn: "0",
    available: "400",
    againstBudget: null,
    income: "0",
    unfunded: null,
    toAssign: null,
    perimeter: "0",
    groups: [],
    rows: [
      {
        categoryId: groceries,
        category: "Groceries",
        limit: "400",
        actual: "40",
        remaining: "360",
        source: "plan",
        carriedIn: null,
        available: null,
        carriedOut: null,
        priority: 0,
        funded: null,
        goal: null,
      },
    ],
  };
  const plan = {
    id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
    categoryId: groceries,
    groupId: null,
    targetName: "Groceries",
    currency: "USD",
    periodUnit: "month",
    amount: "400",
    activeFrom: "2027-01-01",
    activeTo: null,
    rollover: false,
    priority: 0,
    amountRule: "fixed",
    version: 1,
  };

  const projection = {
    from: today,
    periodUnit: "month",
    basis: "recurring_and_history",
    unprojectable: [],
    otherPeriodUnits: [],
    currencies: [
      {
        currency: "USD",
        openingBalance: "1000",
        periods: [
          {
            periodStart: "2027-02-01",
            start: "2027-01-25",
            end: "2027-02-24",
            openingBalance: "1000",
            expectedIncome: "0",
            expectedSpending: "250",
            budgetedSpending: "0",
            uncoveredBudget: "0",
            typicalSpending: "0",
            typicalIncome: "0",
            projectedBalance: "750",
            occurrences: 0,
            datedEntries: 2,
          },
        ],
      },
    ],
  };

  it("is said by its days, and so are the ones offered and projected beside it", async () => {
    const asked = serve(({ pathname }) =>
      pathname === "/api/v1/budget-report"
        ? {
            periodUnit: "month",
            start: "2026-12-25",
            asOf: today,
            otherPeriodUnits: [],
            rollover: null,
            periods: [period],
          }
        : pathname === "/api/v1/forecast"
          ? projection
          : pathname === "/api/v1/budget-plans"
            ? [plan]
            : pathname === "/api/v1/categories"
              ? [
                  {
                    id: groceries,
                    name: "Groceries",
                    kind: "expense",
                    archivedAt: null,
                    version: 1,
                  },
                ]
              : undefined,
    );
    open(
      "/budgets",
      payday,
      <Routes>
        <Route path="/budgets" element={<BudgetsPage session={session(payday)} />} />
      </Routes>,
    );
    expect(
      await screen.findByRole("heading", {
        name: "Dec 25, 2026 – Jan 24, 2027, USD (so far)",
      }),
    ).toBeInTheDocument();
    const [report] = asked.filter(({ pathname }) => pathname === "/api/v1/budget-report");
    expect(report!.searchParams.get("start")).toBe("2026-12-25");
    const projected = await screen.findByRole("table", { name: /Projected balances/ });
    expect(projected).toHaveTextContent(/Jan 25 – Feb 24, 2027/);
    // Not January, which the month is kept under, nor December, which today is in.
    const months = /\b(January|February|December)\b/;
    expect(document.querySelector("main, body")!.textContent).not.toMatch(months);
  });
});

describe("a budget in the activity log", () => {
  it("is said to have changed from the day its month starts", async () => {
    serve(({ pathname }) =>
      pathname === "/api/v1/audit-events"
        ? {
            items: [
              {
                id: "1",
                actorSource: "web",
                clientId: null,
                clientName: null,
                operation: "budgetPlan.changeFrom",
                entityType: "budget_plan",
                entityId: "2",
                before: null,
                after: { periodUnit: "month", activeFrom: "2027-01-01", categoryId: groceries },
                createdAt: "2026-12-26T12:00:00.000Z",
              },
            ],
            nextCursor: null,
          }
        : undefined,
    );
    open("/audit", payday, <ActivityList empty="Nothing" />);
    expect(await screen.findByText(/changed from Dec 25, 2026 on/)).toBeInTheDocument();
  });
});

describe("what was spent under no category", () => {
  it("opens on the days its figure is for, from the first of a month of theirs", () => {
    serve(() => undefined);
    const figure = {
      categoryId: null,
      side: "expense",
      currency: "USD",
      countsArchived: true,
    } as const;
    open(
      "/",
      payday,
      <CategoryFigureLink {...figure} search="?end=2027-01-24">
        Uncategorized
      </CategoryFigureLink>,
    );
    const link = screen.getByRole("link", { name: "Uncategorized" });
    const { searchParams } = new URL((link as HTMLAnchorElement).href);
    expect([searchParams.get("start"), searchParams.get("end")]).toEqual(["2026-12-25", today]);
  });
});

describe("the months under a chart", () => {
  it("are said by the day each starts, and a balance by the day it is on", () => {
    const chart = {
      buckets: [
        { start: "2026-10-25", end: "2026-11-24" },
        { start: "2026-11-25", end: "2026-12-24" },
      ],
      bucket: "month" as const,
      currency: "USD",
      title: "Net worth",
      series: [{ key: "a", label: "Checking", values: ["1", "2"] }],
    };
    const axis = () =>
      [...document.querySelectorAll(".chart-axis-x span")].map(({ textContent }) => textContent);
    open("/", payday, <BarChart {...chart} />);
    expect(axis()).toEqual(["Oct 25", "Nov 25"]);
    cleanup();
    open("/", payday, <LineChart {...chart} />);
    expect(axis()).toEqual(["Nov 24", "Dec 24"]);
  });
});

describe("the year summary, which goes by the calendar", () => {
  const summary = (monthStarts: MonthStarts | undefined, search: string) => {
    const asked = serve(({ pathname, searchParams }) =>
      pathname === "/api/v1/reports/categories"
        ? {
            report: "categories",
            range: { start: searchParams.get("start"), end: searchParams.get("end") },
            asOf: today,
            bucket: "none",
            accumulation: "change",
            includesArchived: false,
            buckets: [{ start: searchParams.get("start"), end: searchParams.get("end") }],
            currencies: [
              {
                currency: "USD",
                rows: [
                  {
                    key: `expense:${groceries}`,
                    label: "Groceries",
                    kind: "expense",
                    archived: false,
                    values: ["5"],
                    total: "5",
                  },
                ],
                totals: ["-5"],
              },
            ],
          }
        : undefined,
    );
    open(
      `/reports/year-summary${search}`,
      monthStarts,
      <Routes>
        <Route path="/reports/:report" element={<ReportsPage />} />
      </Routes>,
    );
    return () =>
      asked
        .filter(({ pathname }) => pathname === "/api/v1/reports/categories")
        .map(({ searchParams }) => `${searchParams.get("start")} ${searchParams.get("end")}`);
  };
  const ownDays = /Its months and years are the calendar’s/;

  it("reads Last year as the calendar's, says so, and opens a figure on those days", async () => {
    const ranges = summary(payday, "?preset=last-year&start=2025-12-25&end=2026-12-24");
    const figure = await screen.findByRole("link", { name: "Groceries" });
    expect(ranges()).toEqual(["2025-01-01 2025-12-31"]);
    expect(screen.getByText(ownDays)).toBeInTheDocument();
    expect(screen.getByRole("option", { name: "Last year" })).toBeInTheDocument();
    const link = new URL(figure.getAttribute("href")!, window.location.origin).searchParams;
    expect([link.get("preset"), link.get("start"), link.get("end")]).toEqual([
      "custom",
      "2025-01-01",
      "2025-12-31",
    ]);
  });

  it("leaves any two dates alone, for a tax year that is not the calendar's", async () => {
    const ranges = summary(payday, "?preset=custom&start=2025-04-06&end=2026-04-05");
    await screen.findByRole("link", { name: "Groceries" });
    expect(ranges()).toEqual(["2025-04-06 2026-04-05"]);
  });

  it("says nothing of it to somebody whose months are the calendar's", async () => {
    summary(undefined, "?preset=last-year");
    const figure = await screen.findByRole("link", { name: "Groceries" });
    expect(screen.queryByText(ownDays)).toBeNull();
    expect(figure.getAttribute("href")).toContain("preset=last-year");
  });
});
