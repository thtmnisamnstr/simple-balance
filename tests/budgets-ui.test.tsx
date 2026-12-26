// @vitest-environment jsdom

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { BudgetPlan, BudgetReport, Category, Forecast, Session } from "../src/client/api.js";
import BudgetsPage from "../src/client/pages/BudgetsPage.js";
import { BrowserRouter, Route, Routes } from "../src/client/router.js";
import { TimezoneProvider } from "../src/client/timezone.js";

const groceries = "11111111-1111-4111-8111-111111111111";
const rent = "22222222-2222-4222-8222-222222222222";
const transport = "44444444-4444-4444-8444-444444444444";

const categories: Category[] = [
  { id: groceries, name: "Groceries", kind: "expense", archivedAt: null, version: 1 },
  { id: rent, name: "Rent", kind: "expense", archivedAt: null, version: 1 },
  {
    id: "33333333-3333-4333-8333-333333333333",
    name: "Salary",
    kind: "income",
    archivedAt: null,
    version: 1,
  },
];

const report: BudgetReport = {
  periodUnit: "month",
  start: "2026-03-01",
  asOf: "2026-03-31",
  otherPeriodUnits: [],
  rollover: null,
  periods: [
    {
      periodStart: "2026-03-01",
      start: "2026-03-01",
      end: "2026-03-31",
      partial: false,
      currency: "USD",
      budgeted: "700",
      spent: "845",
      carriedIn: "0",
      available: "0",
      againstBudget: { budgeted: "800", available: "800", spent: "755" },
      income: "0",
      unfunded: null,
      groups: [],
      toAssign: null,
      perimeter: "0",
      rows: [
        {
          categoryId: groceries,
          category: "Groceries",
          limit: "200",
          actual: "245",
          remaining: "-45",
          source: "plan",
          carriedIn: null,
          available: null,
          carriedOut: null,
          priority: 0,
          funded: null,
        },
        {
          categoryId: rent,
          category: "Rent",
          limit: "500",
          actual: "500",
          remaining: "0",
          source: "entry",
          carriedIn: null,
          available: null,
          carriedOut: null,
          priority: 0,
          funded: null,
        },
        {
          categoryId: transport,
          category: "Transport",
          limit: "100",
          actual: "10",
          remaining: "90",
          source: "plan",
          carriedIn: null,
          available: null,
          carriedOut: null,
          priority: 0,
          funded: null,
        },
        {
          categoryId: null,
          category: "Uncategorized",
          limit: null,
          actual: "100",
          remaining: null,
          source: "none",
          carriedIn: null,
          available: null,
          carriedOut: null,
          priority: 0,
          funded: null,
        },
      ],
    },
  ],
};

function stub(payload: BudgetReport = report) {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(String(input), window.location.origin);
      // Exact, not startsWith: the query string belongs after a "?", and
      // building the URL without one produced "/api/v1/budget-reportstart=..."
      // which a loose matcher would have accepted and nobody would have seen.
      if (url.pathname === "/api/v1/budget-report") return Response.json(payload);
      if (url.pathname === "/api/v1/categories") return Response.json(categories);
      return Response.json([]);
    }),
  );
}

const session = {
  user: { id: "u1", name: "Test", email: "test@example.com" },
  preferences: { timezone: "UTC", defaultCurrency: "USD", chosen: true, theme: "system" },
  auth: { hasLocalPassword: true, hasGoogle: false },
} as unknown as Session;

function renderBudgets(search = "") {
  window.history.replaceState(null, "", `/budgets${search}`);
  return render(
    <QueryClientProvider
      client={
        new QueryClient({
          defaultOptions: {
            queries: { retry: false },
            mutations: { retry: false },
          },
        })
      }
    >
      <TimezoneProvider timezone="UTC">
        <BrowserRouter>
          <Routes>
            <Route path="/budgets" element={<BudgetsPage session={session} />} />
          </Routes>
        </BrowserRouter>
      </TimezoneProvider>
    </QueryClientProvider>,
  );
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  window.history.replaceState(null, "", "/");
});

describe("the budgets page", () => {
  /**
   * The state has to be readable without seeing the color. A bar that is red
   * and nothing else says nothing to anybody who cannot separate red from
   * green, and nothing at all in a printout.
   */
  it("says what each row is doing in words, not only in color", async () => {
    stub();
    renderBudgets();
    expect(await screen.findByText("Over")).toBeInTheDocument();
    // Spent to the penny is neither over nor nearly there.
    expect(screen.getByText("All spent")).toBeInTheDocument();
    expect(screen.getByText("Within budget")).toBeInTheDocument();
    expect(screen.getByText("No budget")).toBeInTheDocument();
  });

  it("shows the limit, the spending and what is left for each category", async () => {
    stub();
    renderBudgets();
    const groceriesRow = (
      await screen.findByRole("rowheader", {
        name: /Groceries/,
      })
    ).closest("tr")!;
    const cells = [...groceriesRow.querySelectorAll("td")].map((cell) => cell.textContent?.trim());
    expect(cells[0]).toContain("200");
    expect(cells[1]).toContain("245");
    expect(cells[2]).toContain("45");
  });

  /**
   * A category budgeted and not spent on is the row a budget page exists for,
   * and the row the obvious query drops. Nothing in the page may reintroduce
   * that: a limit with no spending still renders.
   */
  it("renders a budgeted category that was never spent on", async () => {
    stub({
      ...report,
      periods: [
        {
          ...report.periods[0]!,
          budgeted: "200",
          spent: "0",
          carriedIn: "0",
          available: "0",
          income: "0",
          unfunded: null,
          groups: [],
          toAssign: null,
          perimeter: "0",
          rows: [
            {
              categoryId: groceries,
              category: "Groceries",
              limit: "200",
              actual: "0",
              remaining: "200",
              source: "plan",
              carriedIn: null,
              available: null,
              carriedOut: null,
              priority: 0,
              funded: null,
            },
          ],
        },
      ],
    });
    renderBudgets();
    expect(await screen.findByRole("rowheader", { name: /Groceries/ })).toBeInTheDocument();
    expect(screen.getByText("Within budget")).toBeInTheDocument();
  });

  /** An override is a different thing from a standing budget, and says so. */
  it("marks a period that was overridden", async () => {
    stub();
    renderBudgets();
    expect(await screen.findByText(/This month only/)).toBeInTheDocument();
  });

  /**
   * The server refuses a limit on an income category, so offering one here
   * would be a refusal with no visible cause.
   */
  it("offers only categories that can carry spending", async () => {
    stub();
    renderBudgets();
    // Waiting on the option rather than the field: the select renders with its
    // placeholder before the categories have arrived.
    const groceriesOption = await screen.findByRole("option", {
      name: "Groceries",
    });
    const picker = groceriesOption.closest("select")!;
    const options = [...picker.querySelectorAll("option")].map((option) => option.textContent);
    expect(options).toContain("Groceries");
    expect(options).not.toContain("Salary");
  });

  /**
   * The page tells somebody to end a budget rather than rewrite it, so it has
   * to give them a way to end one. It did not, and the copy was the only place
   * the capability existed.
   */
  it("can end a standing budget without rewriting what past periods intended", async () => {
    const plan = {
      id: "55555555-5555-4555-8555-555555555555",
      categoryId: groceries,
      categoryName: "Groceries",
      groupId: null,
      groupName: null,
      // What the page calls the budget, whichever kind of thing it is about.
      targetName: "Groceries",
      currency: "USD",
      periodUnit: "month" as const,
      amount: "200",
      activeFrom: "2026-01-01",
      activeTo: null,
      rollover: false,
      rolloverCap: null,
      targetAmount: null,
      targetDate: null,
      lookbackPeriods: null,
      percentOfPrevious: null,
      percentOfIncome: null,
      priority: 0,
      amountRule: "fixed" as const,
      version: 1,
    };
    const calls: { url: string; body: unknown; method?: string }[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = new URL(String(input), window.location.origin);
        if (url.pathname === "/api/v1/budget-report") {
          return Response.json({ ...report, periods: [] });
        }
        if (url.pathname.startsWith("/api/v1/budget-plans")) {
          if (init?.method === "PUT") {
            calls.push({
              url: url.pathname,
              method: init.method,
              body: JSON.parse(String(init.body)),
            });
            return Response.json({ ...plan, activeTo: "2026-06-30", version: 2 });
          }
          return Response.json([plan]);
        }
        if (url.pathname === "/api/v1/categories") {
          return Response.json(categories);
        }
        return Response.json([]);
      }),
    );
    renderBudgets();

    // Two actions, so both in the row's menu and no icon (`web.md` 9.8).
    fireEvent.click(await screen.findByRole("button", { name: /Actions for Groceries/ }));
    fireEvent.click(await screen.findByRole("button", { name: "Edit" }));
    fireEvent.change(within(screen.getByRole("dialog")).getByLabelText(/Ends after/), {
      target: { value: "2026-06-30" },
    });
    // The funding order, which only an agent could change until the dialog
    // had the field the create form already had.
    fireEvent.change(within(screen.getByRole("dialog")).getByLabelText(/Funded first/), {
      target: { value: "2" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Save budget" }));

    // Rendered as the period it names, never the raw snapped date: "to
    // June 2026", not "to 2026-06-01", which reads a whole month short.
    await screen.findByText(/onward|June 2026/);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.body).toMatchObject({
      activeTo: "2026-06-30",
      priority: 2,
      expectedVersion: 1,
    });
  });

  /**
   * The gap this closes: the tools could set a single period and the page
   * could not, so an agent had a capability its owner did not.
   */
  it("sets an amount for one period without touching the standing budget", async () => {
    const writes: { body: unknown; method?: string }[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = new URL(String(input), window.location.origin);
        if (url.pathname === "/api/v1/budget-report") return Response.json(report);
        if (url.pathname === "/api/v1/categories") return Response.json(categories);
        if (url.pathname === "/api/v1/budget-entries") {
          if (init?.method === "PUT") {
            writes.push({ method: init.method, body: JSON.parse(String(init.body)) });
            return Response.json({});
          }
          return Response.json([]);
        }
        return Response.json([]);
      }),
    );
    renderBudgets();

    const groceriesRow = (
      await screen.findByRole("rowheader", {
        name: /Groceries/,
      })
    ).closest("tr")!;
    fireEvent.click(
      within(groceriesRow).getByRole("button", {
        name: "Set the amount for Groceries in March 2026",
      }),
    );
    const dialog = within(screen.getByRole("dialog", { name: /Groceries, March 2026/ }));
    // The standing budget's amount, at the currency's decimals rather than as
    // it arrives: "200" opened as "200", and "12.5" as "12.5".
    expect(dialog.getByLabelText(/Amount/)).toHaveValue("200.00");
    fireEvent.change(dialog.getByLabelText(/Amount/), {
      target: { value: "300.00" },
    });
    fireEvent.click(dialog.getByRole("button", { name: "Save override" }));

    await waitFor(() => expect(writes).toHaveLength(1));
    expect(writes[0]!.body).toMatchObject({
      categoryId: groceries,
      currency: "USD",
      periodUnit: "month",
      periodStart: "2026-03-01",
      amount: "300.00",
    });
    // No version on a period that had none: sending one would claim to be
    // changing something that is not there.
    expect(writes[0]!.body).not.toHaveProperty("expectedVersion");
  });

  /**
   * A group with a budget of its own is overridden the way a category is. The
   * tool always took a `groupId`, and the parity register excused the page on
   * the argument that overriding a group is overriding its categories — true
   * of a group that adds its categories up, and false of one that holds its
   * own budget. A group that adds up offers nothing, because it has no amount
   * of its own to set.
   */
  it("sets one period's amount on a group that holds its own budget", async () => {
    const groupId = "99999999-9999-4999-8999-999999999999";
    const groupRow = {
      name: "Household",
      limit: "900",
      actual: "800",
      remaining: "100",
      source: "plan" as const,
      carriedIn: null,
      available: null,
      carriedOut: null,
      priority: 0,
      funded: null,
    };
    const withGroups: BudgetReport = {
      ...report,
      periods: report.periods.map((period) => ({
        ...period,
        groups: [
          { ...groupRow, groupId, policy: "standalone" as const },
          {
            ...groupRow,
            groupId: "88888888-8888-4888-8888-888888888888",
            name: "Leisure",
            policy: "sum_of_children" as const,
            source: "sum" as const,
          },
        ],
      })),
    };
    const writes: unknown[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = new URL(String(input), window.location.origin);
        if (url.pathname === "/api/v1/budget-report") return Response.json(withGroups);
        if (url.pathname === "/api/v1/categories") return Response.json(categories);
        if (url.pathname === "/api/v1/budget-entries" && init?.method === "PUT") {
          writes.push(JSON.parse(String(init.body)));
          return Response.json({});
        }
        return Response.json([]);
      }),
    );
    renderBudgets();

    const household = (await screen.findByRole("rowheader", { name: /Household/ })).closest("tr")!;
    const leisure = screen.getByRole("rowheader", { name: /Leisure/ }).closest("tr")!;
    expect(within(leisure).queryByRole("button")).toBeNull();
    fireEvent.click(
      within(household).getByRole("button", { name: "Set the amount for Household in March 2026" }),
    );
    const dialog = within(screen.getByRole("dialog", { name: /Household, March 2026/ }));
    fireEvent.change(dialog.getByLabelText(/Amount/), { target: { value: "950.00" } });
    fireEvent.click(dialog.getByRole("button", { name: "Save override" }));

    await waitFor(() => expect(writes).toHaveLength(1));
    expect(writes[0]).toMatchObject({ groupId, periodStart: "2026-03-01", amount: "950.00" });
    expect(writes[0]).not.toHaveProperty("categoryId");
  });

  /**
   * The seed a derived rule starts from. The field was recovered after an
   * audit found the browser could not set it while the MCP always could, and
   * nothing in any tier held it — this is the pin, at the wire: the plan the
   * page sends carries both the lookback and the amount typed as its seed.
   */
  it("sends the trailing-average seed with the lookback", async () => {
    const writes: { body: unknown }[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = new URL(String(input), window.location.origin);
        if (url.pathname === "/api/v1/budget-report") return Response.json(report);
        if (url.pathname === "/api/v1/categories") return Response.json(categories);
        if (url.pathname === "/api/v1/budget-plans") {
          if (init?.method === "POST") {
            writes.push({ body: JSON.parse(String(init.body)) });
            return Response.json({});
          }
          return Response.json([]);
        }
        return Response.json([]);
      }),
    );
    renderBudgets();

    await screen.findByRole("option", { name: "Groceries" });
    const form = document.querySelector("form.budget-form")!;
    fireEvent.change(within(form as HTMLElement).getByLabelText(/Category or group/), {
      target: { value: `category:${groceries}` },
    });
    fireEvent.change(within(form as HTMLElement).getByLabelText(/Amount decided by/), {
      target: { value: "average" },
    });
    fireEvent.change(within(form as HTMLElement).getByLabelText(/Months to average/), {
      target: { value: "3" },
    });
    // By placeholder: the Amount label's own hint mentions averaging, so a
    // label query cannot tell the two fields apart.
    fireEvent.change(within(form as HTMLElement).getByPlaceholderText("200.00"), {
      target: { value: "45.00" },
    });
    fireEvent.change(within(form as HTMLElement).getByLabelText(/Starting/), {
      target: { value: "2026-03-01" },
    });
    fireEvent.click(within(form as HTMLElement).getByRole("button", { name: /set budget/i }));

    await waitFor(() => expect(writes).toHaveLength(1));
    expect(writes[0]!.body).toMatchObject({
      categoryId: groceries,
      lookbackPeriods: 3,
      amount: "45.00",
    });
  });

  it("puts a period back on the standing budget", async () => {
    const entry = {
      id: "66666666-6666-4666-8666-666666666666",
      categoryId: rent,
      categoryName: "Rent",
      currency: "USD",
      periodUnit: "month" as const,
      periodStart: "2026-03-01",
      amount: "500",
      version: 3,
    };
    const deletes: { path: string; body: unknown }[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = new URL(String(input), window.location.origin);
        if (url.pathname === "/api/v1/budget-report") return Response.json(report);
        if (url.pathname === "/api/v1/categories") return Response.json(categories);
        if (url.pathname === "/api/v1/budget-entries") return Response.json([entry]);
        if (url.pathname.startsWith("/api/v1/budget-entries/")) {
          deletes.push({ path: url.pathname, body: JSON.parse(String(init!.body)) });
          return Response.json({ id: entry.id });
        }
        return Response.json([]);
      }),
    );
    renderBudgets();

    // Scoped to the report table: an override also appears in the
    // single-periods panel, so an unscoped rowheader now matches twice.
    const reportTable = await screen.findByRole("table", {
      name: /Budget against spending/,
    });
    const rentRow = within(reportTable).getByRole("rowheader", { name: /Rent/ }).closest("tr")!;
    // The row already carries an override, so the action says so.
    fireEvent.click(
      within(rentRow).getByRole("button", { name: "Change the amount for Rent in March 2026" }),
    );
    fireEvent.click(
      within(screen.getByRole("dialog", { name: /Rent, March 2026/ })).getByRole("button", {
        name: /Use standing budget/,
      }),
    );

    await waitFor(() => expect(deletes).toHaveLength(1));
    expect(deletes[0]!.path).toBe(`/api/v1/budget-entries/${entry.id}`);
    expect(deletes[0]!.body).toMatchObject({ expectedVersion: 3 });
  });

  /**
   * A list that failed to load must not read as a list that is empty. Both said
   * "you have none", which is a different and wrong answer.
   */
  it("says the standing budgets failed rather than that there are none", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = new URL(String(input), window.location.origin);
        if (url.pathname === "/api/v1/budget-report") return Response.json(report);
        if (url.pathname === "/api/v1/categories") return Response.json(categories);
        if (url.pathname === "/api/v1/budget-plans") {
          return Response.json(
            { error: { code: "INTERNAL_ERROR", message: "Database is away" } },
            { status: 500 },
          );
        }
        return Response.json([]);
      }),
    );
    renderBudgets();
    expect(
      await screen.findByText(/could not be loaded, so this is not a list/i),
    ).toBeInTheDocument();
    expect(screen.queryByText("No standing budgets yet.")).not.toBeInTheDocument();
  });

  /**
   * `web.md` 12.1, the read behind a picker: the categories failing left "Set
   * a budget" offering nothing to budget, and nothing said why.
   */
  it("says the categories failed rather than offering none to budget", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = new URL(String(input), window.location.origin);
        if (url.pathname === "/api/v1/budget-report") return Response.json(report);
        if (url.pathname === "/api/v1/categories") {
          return Response.json(
            { error: { code: "INTERNAL_ERROR", message: "The categories could not be read." } },
            { status: 500 },
          );
        }
        return Response.json([]);
      }),
    );
    renderBudgets();
    const form = (await screen.findByRole("heading", { name: "Set a budget" })).closest(
      "section",
    ) as HTMLElement;
    expect(
      await within(form).findByText(
        "Your categories did not load. The categories could not be read.",
      ),
    ).toBeInTheDocument();
  });

  /**
   * `web.md` 11.8: the archived flag is a view choice and lives in the address,
   * under the key the other four pages use. This page's default runs the other
   * way, so absent counts archived spending and only leaving it out is written.
   */
  it("keeps its archived box in the address, with the default left unwritten", async () => {
    const asked: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = new URL(String(input), window.location.origin);
        if (url.pathname === "/api/v1/budget-report") {
          asked.push(url.searchParams.get("includeArchived") ?? "");
          return Response.json(report);
        }
        if (url.pathname === "/api/v1/categories") return Response.json(categories);
        return Response.json([]);
      }),
    );
    renderBudgets();
    const box = await screen.findByLabelText("Count spending through archived accounts");
    expect(box).toBeChecked();
    expect(window.location.search).not.toContain("archived");
    await waitFor(() => expect(asked.at(-1)).toBe("true"));

    fireEvent.click(box);
    expect(new URLSearchParams(window.location.search).get("archived")).toBe("0");
    await waitFor(() => expect(asked.at(-1)).toBe("false"));
  });

  it("opens with archived spending left out when the address says so", async () => {
    stub();
    window.history.replaceState(null, "", "/budgets?archived=0");
    render(
      <QueryClientProvider
        client={
          new QueryClient({
            defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
          })
        }
      >
        <TimezoneProvider timezone="UTC">
          <BrowserRouter>
            <Routes>
              <Route path="/budgets" element={<BudgetsPage session={session} />} />
            </Routes>
          </BrowserRouter>
        </TimezoneProvider>
      </QueryClientProvider>,
    );
    expect(
      await screen.findByLabelText("Count spending through archived accounts"),
    ).not.toBeChecked();
  });

  /** A period that has not finished is not a period somebody stayed within. */
  it("says a running period is so far rather than within budget", async () => {
    stub({
      ...report,
      periods: [{ ...report.periods[0]!, partial: true }],
    });
    renderBudgets();
    expect(await screen.findByText("So far")).toBeInTheDocument();
    expect(screen.queryByText("Within budget")).not.toBeInTheDocument();
    // Over is still over: a period being unfinished does not unspend anything.
    expect(screen.getByText("Over")).toBeInTheDocument();
  });

  it("says nothing is budgeted rather than showing an empty table", async () => {
    stub({ ...report, periods: [] });
    renderBudgets();
    expect(await screen.findByText(/Nothing budgeted in this range/)).toBeInTheDocument();
  });

  /**
   * The carry columns, which appear only where something carries.
   *
   * A ledger that has never ticked the box would otherwise grow two columns of
   * dashes, which says a budget has a feature it does not have.
   */
  it("shows what was carried in only when a budget carries something", async () => {
    stub(report);
    renderBudgets();
    expect(await screen.findByRole("rowheader", { name: /Groceries/ })).toBeInTheDocument();
    expect(screen.queryByRole("columnheader", { name: "Carried in" })).not.toBeInTheDocument();

    stub({
      ...report,
      rollover: { from: "2026-01-01", clipped: false },
      periods: [
        {
          ...report.periods[0]!,
          carriedIn: "60",
          available: "260",
          rows: [
            {
              categoryId: groceries,
              category: "Groceries",
              limit: "200",
              actual: "245",
              remaining: "15",
              source: "plan",
              carriedIn: "60",
              available: "260",
              carriedOut: "15",
              priority: 0,
              funded: null,
            },
          ],
        },
      ],
    });
    renderBudgets();
    expect(await screen.findByRole("columnheader", { name: "Carried in" })).toBeInTheDocument();
    expect(screen.getByRole("columnheader", { name: "Available" })).toBeInTheDocument();
    // And the page says how far back the figure was worked out from, because a
    // carry with no visible history is a number nobody can check.
    expect(screen.getByText(/worked out from/i)).toBeInTheDocument();
  });

  it("says when the carry was folded from as far back as it looks", async () => {
    stub({
      ...report,
      rollover: { from: "2020-01-01", clipped: true },
      periods: [
        {
          ...report.periods[0]!,
          carriedIn: "10",
          available: "210",
          rows: [
            {
              ...report.periods[0]!.rows[0]!,
              carriedIn: "10",
              available: "210",
              carriedOut: "0",
              priority: 0,
              funded: null,
            },
          ],
        },
      ],
    });
    renderBudgets();
    expect(await screen.findByText(/as far back as this page looks/i)).toBeInTheDocument();
  });

  /**
   * The funded column, which is the funding order made visible.
   *
   * Same rule as the carry columns and for the same reason: a ledger that never
   * ranked anything should not be told its budgets are unfunded because income
   * happened to land in another period.
   */
  it("shows what the income funds only where somebody ranked something", async () => {
    stub(report);
    renderBudgets();
    expect(await screen.findByRole("rowheader", { name: /Groceries/ })).toBeInTheDocument();
    expect(screen.queryByRole("columnheader", { name: "Funded" })).not.toBeInTheDocument();

    stub({
      ...report,
      periods: [
        {
          ...report.periods[0]!,
          income: "150",
          unfunded: "550",
          rows: [
            {
              ...report.periods[0]!.rows[0]!,
              priority: 1,
              funded: "150",
            },
          ],
        },
      ],
    });
    renderBudgets();
    expect(await screen.findByRole("columnheader", { name: "Funded" })).toBeInTheDocument();
    expect(screen.getByText(/came in, leaving/i)).toBeInTheDocument();
  });
});

/**
 * "All time" on this page, whose report reads a missing start as the current
 * period: that is its documented default, and the preset sends no start. So the
 * one choice that promises everything showed this month and nothing before it.
 */
describe("the budgets page over all time", () => {
  const plan = (over: Partial<BudgetPlan>) =>
    ({
      id: crypto.randomUUID(),
      categoryId: groceries,
      categoryName: "Groceries",
      targetName: "Groceries",
      groupId: null,
      groupName: null,
      currency: "USD",
      periodUnit: "month",
      amount: "200",
      activeFrom: "2025-04-01",
      activeTo: null,
      rollover: false,
      rolloverCap: null,
      targetAmount: null,
      targetDate: null,
      lookbackPeriods: null,
      percentOfPrevious: null,
      percentOfIncome: null,
      priority: 0,
      amountRule: "fixed",
      version: 1,
      ...over,
    }) as BudgetPlan;

  /** Every start a budget report was asked for, null where none was sent. */
  function stubAllTime(plans: BudgetPlan[], entries: unknown[] = []) {
    const asked: (string | null)[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = new URL(String(input), window.location.origin);
        if (url.pathname === "/api/v1/budget-report") {
          asked.push(url.searchParams.get("start"));
          return Response.json(report);
        }
        if (url.pathname === "/api/v1/budget-plans") return Response.json(plans);
        if (url.pathname === "/api/v1/budget-entries") return Response.json(entries);
        return Response.json([]);
      }),
    );
    return asked;
  }

  it("starts at the first period anything is budgeted in, and asks once", async () => {
    const asked = stubAllTime(
      [
        plan({ activeFrom: "2025-06-01" }),
        // Another period's budget is another report's: this one is monthly.
        plan({ activeFrom: "2020-01-06", periodUnit: "week" }),
      ],
      // One period set on its own, before the standing budget began.
      [{ periodUnit: "month", periodStart: "2025-04-01", categoryId: groceries, currency: "USD" }],
    );
    renderBudgets("?preset=all-time");
    expect(await screen.findByText(/March 2026/)).toBeInTheDocument();
    expect(asked).toEqual(["2025-04-01"]);
  });

  it("puts a plus on a budget that grows and none on one that shrinks", async () => {
    const tapering = { amountRule: "incremental" as const };
    stubAllTime([
      plan({ ...tapering, percentOfPrevious: "-2" }),
      plan({ ...tapering, percentOfPrevious: "3" }),
    ]);
    renderBudgets("");
    expect(await screen.findByText("-2% each period")).toBeInTheDocument();
    expect(screen.getByText("+3% each period")).toBeInTheDocument();
  });

  it("leaves the start to the report where nothing is budgeted yet", async () => {
    const asked = stubAllTime([plan({ activeFrom: "2999-01-01" })]);
    renderBudgets("?preset=all-time");
    expect(await screen.findByText(/March 2026/)).toBeInTheDocument();
    expect(asked).toEqual([null]);
  });

  it("goes back as far as the report draws, and says that is what stopped it", async () => {
    const asked = stubAllTime([plan({ activeFrom: "1950-01-02", periodUnit: "week" })]);
    renderBudgets("?preset=all-time");
    fireEvent.change(await screen.findByRole("combobox", { name: "Budgeting by" }), {
      target: { value: "week" },
    });
    expect(await screen.findByText(/the most recent 600 weeks/)).toBeInTheDocument();
    const start = new Date(`${asked.at(-1)}T00:00:00Z`).getTime();
    // Six hundred weeks, this one included, or the server refuses the lot.
    expect(Math.round((Date.now() - start) / (7 * 86_400_000))).toBeGreaterThanOrEqual(599);
    expect((Date.now() - start) / (7 * 86_400_000)).toBeLessThan(600);
  });

  it("sends the range's own start when it has one", async () => {
    const asked = stubAllTime([plan({ activeFrom: "2025-06-01" })]);
    renderBudgets("?preset=custom&start=2026-02-01&end=2026-03-31");
    expect(await screen.findByText(/March 2026/)).toBeInTheDocument();
    expect(asked).toEqual(["2026-02-01"]);
  });
});

describe("the budgets page's projection", () => {
  const period = {
    periodStart: "2026-03-01",
    start: "2026-03-01",
    end: "2026-03-31",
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
  };
  const projection: Forecast = {
    from: "2026-03-10",
    periodUnit: "month",
    basis: "recurring_and_history",
    unprojectable: [],
    otherPeriodUnits: [],
    currencies: [{ currency: "USD", openingBalance: "1000", periods: [period] }],
  };

  function stubForecast(forecast: Forecast) {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = new URL(String(input), window.location.origin);
        if (url.pathname === "/api/v1/budget-report") return Response.json(report);
        if (url.pathname === "/api/v1/forecast") return Response.json(forecast);
        return Response.json([]);
      }),
    );
  }

  it("says how many entries already dated ahead are behind a figure", async () => {
    stubForecast(projection);
    renderBudgets();
    const table = await screen.findByRole("region", { name: "Projected balances in USD" });
    const headings = within(table)
      .getAllByRole("columnheader")
      .map((heading) => heading.textContent);
    const cells = within(within(table).getByRole("rowheader").closest("tr")!).getAllByRole("cell");
    // The row's own name is a header, so its cells start one column in.
    expect(cells[headings.indexOf("Dated ahead") - 1]).toHaveTextContent("2");
    expect(cells[headings.indexOf("Scheduled") - 1]).toHaveTextContent("0");
  });

  it("does not call a ledger with an entry dated ahead nothing to project", async () => {
    // A refund and the purchase it takes back come to nothing between them, and
    // are still two things that are going to happen.
    const nets = { ...period, expectedSpending: "0", projectedBalance: "1000" };
    stubForecast({
      ...projection,
      currencies: [{ currency: "USD", openingBalance: "1000", periods: [nets] }],
    });
    renderBudgets();
    expect(
      await screen.findByRole("region", { name: "Projected balances in USD" }),
    ).toBeInTheDocument();
    expect(screen.queryByText("Nothing to project yet")).not.toBeInTheDocument();
  });

  it("gives each thing it could not project the server's own reason", async () => {
    stubForecast({
      ...projection,
      unprojectable: [
        { id: "a", name: "Electricity", reason: "It has no amount." },
        { id: "b", name: "Fun money", reason: "Its amount is a share of income." },
      ],
    });
    renderBudgets();
    const items = within(
      (await screen.findByText(/could not be projected in full/)).closest<HTMLElement>(".alert")!,
    ).getAllByRole("listitem");
    // One sentence about recurring transactions stood for both of these.
    expect(items.map((item) => item.textContent)).toEqual([
      "Electricity. It has no amount.",
      "Fun money. Its amount is a share of income.",
    ]);
  });
});
