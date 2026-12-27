// @vitest-environment jsdom

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  Account,
  BudgetEntry,
  BudgetPlan,
  BudgetReport,
  Category,
  CategoryGroup,
  Forecast,
  Session,
} from "../src/client/api.js";
import { budgetInWords, rowState } from "../src/client/budget-display.js";
import BudgetsPage from "../src/client/pages/BudgetsPage.js";
import { BrowserRouter, Route, Routes } from "../src/client/router.js";
import { TimezoneProvider } from "../src/client/timezone.js";
import { CALENDAR_MONTHS } from "../src/shared/periods.js";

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
          goal: null,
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
          goal: null,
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
          goal: null,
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
          goal: null,
        },
      ],
    },
  ],
};

/** What a page of lists is told by a route the test has nothing to say about. */
const elsewhere = (input: RequestInfo | URL) =>
  Response.json(
    new URL(String(input), window.location.origin).pathname === "/api/v1/budget-moves"
      ? { items: [], nextCursor: null }
      : [],
  );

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
      return elsewhere(input);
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
  it("calls a budget of nothing with nothing spent no budget, and one that is used up all spent", () => {
    const state = (limit: string, available: string | null, actual: string, remaining: string) =>
      rowState({ limit, available, actual, remaining } as Parameters<typeof rowState>[0]);
    expect(state("0.00", null, "0.00", "0.00")).toBe("unbudgeted");
    expect(state("0.00", "0.00", "0.00", "0.00")).toBe("unbudgeted");
    expect(state("20.00", null, "20.00", "0.00")).toBe("spent");
    // Twenty allowed and twenty owed from last month: a budget, with none left.
    expect(state("20.00", "0.00", "0.00", "0.00")).toBe("spent");
  });

  it("says what each row is doing in words, not only in color", async () => {
    stub();
    renderBudgets();
    expect(await screen.findByText("Over")).toBeInTheDocument();
    // Spent to the penny is neither over nor nearly there.
    expect(screen.getByText("All spent")).toBeInTheDocument();
    expect(screen.getByText("Within budget")).toBeInTheDocument();
    expect(screen.getByText("No budget")).toBeInTheDocument();
  });

  /** Drawn a third full and called within budget, it was read out as $300 of $200. */
  it("describes a bar by what it is drawn against, which is what the row may spend", async () => {
    const carried = {
      ...report.periods[0]!.rows[0]!,
      limit: "200",
      carriedIn: "700",
      available: "900",
      actual: "300",
      remaining: "600",
    };
    stub({
      ...report,
      periods: [{ ...report.periods[0]!, rows: [carried, report.periods[0]!.rows[2]!] }],
    });
    renderBudgets();
    const bar = async (name: RegExp) =>
      within((await screen.findByRole("rowheader", { name })).closest("tr")!).getByRole("img");
    expect(await bar(/Groceries/)).toHaveAccessibleName("$300.00 of $900.00 spent");
    expect(await bar(/Transport/)).toHaveAccessibleName("$10.00 of $100.00 spent");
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

  /** The principal of a loan payment is on no row, and it lowers what is left to assign. */
  it("says what moved to accounts left out of the budget, and only where something did", async () => {
    const moved = (movedOut: string, toAssign: string | null) =>
      stub({ ...report, periods: [{ ...report.periods[0]!, movedOut, toAssign }] });
    moved("271.2", "900");
    const first = renderBudgets();
    expect(
      await screen.findByText(
        "$271.20 went to accounts that are not in the budget. It is not spending, and it comes off what is left to assign.",
      ),
    ).toBeInTheDocument();
    first.unmount();
    moved("-40", null);
    const second = renderBudgets();
    expect(
      await screen.findByText(
        "$40.00 came in from accounts that are not in the budget. It is not income.",
      ),
    ).toBeInTheDocument();
    second.unmount();
    moved("0", "900");
    renderBudgets();
    expect(await screen.findByText(/left to assign/)).toBeInTheDocument();
    expect(screen.queryByText(/accounts that are not in the budget/)).toBeNull();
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
              goal: null,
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
        return elsewhere(input);
      }),
    );
    renderBudgets();

    // Two actions, so both in the row's menu and no icon (`web.md` 9.8).
    fireEvent.click(await screen.findByRole("button", { name: /Actions for Groceries, / }));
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
      activeTo: "2026-06-01",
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
          return elsewhere(input);
        }
        return elsewhere(input);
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
        name: "Actions for Groceries in March 2026, USD",
      }),
    );
    fireEvent.click(within(groceriesRow).getByRole("button", { name: "Set amount" }));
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
      goal: null,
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
        return elsewhere(input);
      }),
    );
    renderBudgets();

    const household = (await screen.findByRole("rowheader", { name: /Household/ })).closest("tr")!;
    const leisure = screen.getByRole("rowheader", { name: /Leisure/ }).closest("tr")!;
    expect(within(leisure).queryByRole("button")).toBeNull();
    fireEvent.click(
      within(household).getByRole("button", {
        name: "Actions for Household in March 2026, USD",
      }),
    );
    fireEvent.click(within(household).getByRole("button", { name: "Set amount" }));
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
          return elsewhere(input);
        }
        return elsewhere(input);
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
        return elsewhere(input);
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
      within(rentRow).getByRole("button", {
        name: "Actions for Rent in March 2026, USD",
      }),
    );
    fireEvent.click(within(rentRow).getByRole("button", { name: "Change amount" }));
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
        return elsewhere(input);
      }),
    );
    renderBudgets();
    const alert = await screen.findByText(/^Your standing budgets did not load\. Database is away/);
    expect(within(alert).getByRole("button", { name: "Try again" })).toBeInTheDocument();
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
        return elsewhere(input);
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
  it.each([
    ["archived", "includeArchived", "Count spending through archived accounts"],
    ["unbudgeted", "includeUnbudgeted", "Show categories with no budget"],
  ])("keeps %s in the address, with the default left unwritten", async (key, field, label) => {
    const asked: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = new URL(String(input), window.location.origin);
        if (url.pathname === "/api/v1/budget-report") {
          asked.push(url.searchParams.get(field) ?? "");
          return Response.json(report);
        }
        if (url.pathname === "/api/v1/categories") return Response.json(categories);
        return elsewhere(input);
      }),
    );
    renderBudgets();
    const box = await screen.findByLabelText(label);
    expect(box).toBeChecked();
    expect(window.location.search).not.toContain(key);
    await waitFor(() => expect(asked.at(-1)).toBe("true"));

    fireEvent.click(box);
    expect(new URLSearchParams(window.location.search).get(key)).toBe("0");
    await waitFor(() => expect(asked.at(-1)).toBe("false"));
  });

  it("opens with what the address leaves out left out", async () => {
    stub();
    window.history.replaceState(null, "", "/budgets?archived=0&unbudgeted=0");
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
    expect(screen.getByLabelText("Show categories with no budget")).not.toBeChecked();
  });

  it("sends no funding order for a group, whatever was typed before one was chosen", async () => {
    const home = "55555555-5555-4555-8555-555555555555";
    const sent: Record<string, unknown>[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const { pathname } = new URL(String(input), window.location.origin);
        if (init?.body) sent.push(JSON.parse(String(init.body)) as Record<string, unknown>);
        if (pathname === "/api/v1/categories") return Response.json(categories);
        if (pathname === "/api/v1/category-groups") {
          return Response.json([
            { id: home, name: "Home", policy: "standalone", categoryCount: 1, version: 1 },
          ]);
        }
        return elsewhere(input);
      }),
    );
    renderBudgets();
    await screen.findByRole("option", { name: "Home (group)" });
    const target = screen.getByLabelText(/^Category or group/);
    fireEvent.change(target, { target: { value: `category:${groceries}` } });
    fireEvent.change(screen.getByLabelText(/^Amount \(USD\)/), { target: { value: "200" } });
    fireEvent.change(screen.getByLabelText(/^Starting/), { target: { value: "2026-03-01" } });
    fireEvent.change(screen.getByLabelText(/^Funded first/), { target: { value: "1" } });
    fireEvent.change(target, { target: { value: `group:${home}` } });
    expect(screen.queryByLabelText(/^Funded first/)).toBeNull();
    fireEvent.submit(target.closest("form")!);
    await waitFor(() => expect(sent).toHaveLength(1));
    expect(sent[0]).toMatchObject({ groupId: home, amount: "200" });
    expect(sent[0]).not.toHaveProperty("priority");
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
              goal: null,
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
              goal: null,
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
              goal: null,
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
        return elsewhere(input);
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
        return elsewhere(input);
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

  it("reads the projection of a server from before entries dated ahead were counted", async () => {
    // A split deployment serves this page from its own container, which can be
    // the new one while 0.2.2 is still answering. The whole page went, over a
    // column that release has nothing in.
    const { datedEntries: _, ...from022 } = period;
    stubForecast({
      ...projection,
      currencies: [{ currency: "USD", openingBalance: "1000", periods: [from022] }],
    });
    renderBudgets();
    const table = await screen.findByRole("region", { name: "Projected balances in USD" });
    const headings = within(table)
      .getAllByRole("columnheader")
      .map((heading) => heading.textContent);
    const cells = within(within(table).getByRole("rowheader").closest("tr")!).getAllByRole("cell");
    expect(cells[headings.indexOf("Dated ahead") - 1]).toHaveTextContent("0");
    expect(cells.at(-1)).toHaveTextContent("750");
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

const standingBudget = (over: Partial<BudgetPlan> = {}) =>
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
    amountRule: "fixed",
    version: 4,
    ...over,
  }) as BudgetPlan;

/** What the page reads, each answer replaceable, and every write it sends. */
function serveBudgets(
  answers: {
    report?: BudgetReport;
    plans?: BudgetPlan[];
    entries?: Partial<BudgetEntry>[];
    categories?: Category[];
    groups?: Partial<CategoryGroup>[];
    accounts?: Partial<Account>[];
    forecast?: Forecast;
    write?: (body: Record<string, unknown>) => Response;
  } = {},
) {
  const writes: { method: string; path: string; body: Record<string, unknown> }[] = [];
  const reads: URL[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input), window.location.origin);
      if (init?.method && init.method !== "GET") {
        const body = JSON.parse(String(init.body)) as Record<string, unknown>;
        writes.push({ method: init.method, path: url.pathname, body });
        return answers.write?.(body) ?? Response.json(standingBudget(body as Partial<BudgetPlan>));
      }
      reads.push(url);
      if (url.pathname === "/api/v1/budget-report") return Response.json(answers.report ?? report);
      if (url.pathname === "/api/v1/budget-plans") return Response.json(answers.plans ?? []);
      if (url.pathname === "/api/v1/budget-entries") return Response.json(answers.entries ?? []);
      if (url.pathname === "/api/v1/categories")
        return Response.json(answers.categories ?? categories);
      if (url.pathname === "/api/v1/category-groups") return Response.json(answers.groups ?? []);
      if (url.pathname === "/api/v1/accounts") return Response.json(answers.accounts ?? []);
      if (url.pathname === "/api/v1/forecast" && answers.forecast)
        return Response.json(answers.forecast);
      return elsewhere(input);
    }),
  );
  return { writes, reads };
}

const householdId = "99999999-9999-4999-8999-999999999999";
const householdRow = {
  groupId: householdId,
  name: "Household",
  policy: "sum_of_children" as const,
  limit: "700",
  actual: "745",
  remaining: "15",
  source: "sum" as const,
  carriedIn: "60",
  available: "760",
  carriedOut: "15",
  priority: 0,
  funded: null,
  goal: null,
};
const inHousehold = categories.map((category) =>
  category.kind === "income" ? category : { ...category, groupId: householdId },
);
const reportWithGroups = (group = {}, period = {}): BudgetReport => ({
  ...report,
  periods: [{ ...report.periods[0]!, groups: [{ ...householdRow, ...group }], ...period }],
});

describe("what a budget's figures and rows say about themselves", () => {
  /**
   * A row's spending is its own month's. The link carried the page's range, so
   * "$245.00 in March" opened a year of groceries.
   */
  it("opens a category over the period the row is about", async () => {
    serveBudgets({ report: reportWithGroups(), categories: inHousehold });
    renderBudgets("?preset=custom&start=2026-01-01&end=2026-12-31");
    const table = await screen.findByRole("table", { name: /Budget against spending/ });
    const opened = (scope: HTMLElement) => {
      const href = within(scope).getByRole("link", { name: "Groceries" }).getAttribute("href")!;
      const url = new URL(href, window.location.origin);
      return [url.pathname, url.searchParams.get("start"), url.searchParams.get("end")];
    };
    const march = [`/categories/${groceries}`, "2026-03-01", "2026-03-31"];
    expect(opened(table)).toEqual(march);
    expect(opened(screen.getByRole("table", { name: /^Groups for/ }))).toEqual(march);
    expect(within(table).getByRole("link", { name: "Uncategorized" })).toHaveAttribute(
      "href",
      "/transactions?preset=custom&start=2026-03-01&end=2026-03-31&type=withdrawal&uncategorized=1",
    );
  });

  it("lists the categories a group is made of", async () => {
    serveBudgets({ report: reportWithGroups(), categories: inHousehold });
    renderBudgets();
    const row = (await screen.findByRole("rowheader", { name: /Household/ })).closest("tr")!;
    await waitFor(() =>
      expect(
        within(row)
          .getAllByRole("link")
          .map((link) => link.textContent),
      ).toEqual(["Groceries", "Rent"]),
    );
  });

  /**
   * Budget $700 and spent $745 with $15 left does not add up, and it is the
   * sixty dollars carried in that makes it. The table below had the columns.
   */
  it("shows what a group carried in, where one did", async () => {
    serveBudgets({ report: reportWithGroups() });
    const first = renderBudgets();
    const cellsByHeading = async () => {
      const table = await screen.findByRole("table", { name: /^Groups for/ });
      const headings = within(table)
        .getAllByRole("columnheader")
        .map((heading) => heading.textContent);
      const cells = [
        ...within(table)
          .getByRole("rowheader", { name: /Household/ })
          .closest("tr")!.children,
      ].map((cell) => cell.textContent);
      return Object.fromEntries(headings.map((heading, index) => [heading, cells[index]]));
    };
    expect(await cellsByHeading()).toMatchObject({
      Budget: "$700.00",
      "Carried in": "$60.00",
      Available: "$760.00",
      Spent: "$745.00",
    });
    first.unmount();

    serveBudgets({
      report: reportWithGroups({ carriedIn: null, available: null, carriedOut: null }),
    });
    renderBudgets();
    expect(await cellsByHeading()).not.toHaveProperty("Carried in");
  });

  /** "Because accounts can be left out", said of a ledger with none left out. */
  it("names the accounts left out of what there is to assign", async () => {
    const assignable = reportWithGroups({}, { toAssign: "400", perimeter: "1000" });
    const account = (name: string, inBudget: boolean, currency = "USD") => ({
      id: name,
      name,
      currency,
      inBudget,
    });
    serveBudgets({
      report: assignable,
      accounts: [
        account("Checking", true),
        account("Roth IRA", false),
        account("Old Cash", false),
        account("Paris", false, "EUR"),
      ],
    });
    const first = renderBudgets();
    expect(
      await screen.findByText(
        /your budgets have claimed the rest, and because Roth IRA and Old Cash are not in the budget\./,
      ),
    ).toBeInTheDocument();
    first.unmount();

    serveBudgets({ report: assignable, accounts: [account("Checking", true)] });
    renderBudgets();
    expect(await screen.findByText(/your budgets have claimed the rest\./)).toBeInTheDocument();
  });

  /** With a $250,000 loan left out, $400 is far more than all their accounts come to. */
  it("does not call it less than somebody has, which a loan left out makes untrue", async () => {
    const checking = { id: "Checking", name: "Checking", currency: "USD", inBudget: true };
    serveBudgets({
      report: reportWithGroups({}, { toAssign: "400", perimeter: "1000" }),
      accounts: [checking, { ...checking, id: "Mortgage", name: "Mortgage", inBudget: false }],
    });
    renderBudgets();
    const said = await screen.findByText(/because Mortgage is not in the budget\./);
    expect(said).toHaveTextContent(
      "It is not the total of all your accounts, because your budgets have claimed the rest, and because Mortgage is not in the budget.",
    );
    expect(said).not.toHaveTextContent(/less than/);
  });

  it("gives no reason for a figure that is all there is", async () => {
    const untouched = reportWithGroups({}, { toAssign: "1000", perimeter: "1000" });
    const checking = { id: "Checking", name: "Checking", currency: "USD", inBudget: true };
    serveBudgets({ report: untouched, accounts: [checking] });
    const first = renderBudgets();
    const said = await screen.findByText(/in the accounts this budget is about\./);
    // The accounts answer after the figures do.
    await waitFor(() => expect(said).not.toHaveTextContent("It is not the total"));
    first.unmount();

    serveBudgets({
      report: untouched,
      accounts: [checking, { ...checking, id: "Roth IRA", name: "Roth IRA", inBudget: false }],
    });
    renderBudgets();
    expect(
      await screen.findByText(
        /It is not the total of all your accounts, because Roth IRA is not in the budget\./,
      ),
    ).toBeInTheDocument();
  });

  it("says dates that have not come are still to come, not that nothing is budgeted", async () => {
    serveBudgets({ report: { ...report, periods: [] }, plans: [standingBudget()] });
    renderBudgets("?preset=custom&start=2999-01-01&end=2999-12-31");
    expect(await screen.findByText("These dates are still to come")).toBeInTheDocument();
    expect(screen.queryByText(/Nothing budgeted in this range/)).not.toBeInTheDocument();
  });

  it("starts a projection from the balance it was worked out from", async () => {
    const month = {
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
      occurrences: 1,
      datedEntries: 0,
    };
    serveBudgets({
      forecast: {
        from: "2026-03-10",
        periodUnit: "month",
        basis: "recurring_and_history",
        unprojectable: [],
        otherPeriodUnits: ["week", "quarter", "year"],
        currencies: [{ currency: "USD", openingBalance: "1000", periods: [month] }],
      },
    });
    renderBudgets();
    const table = await screen.findByRole("table", { name: /Projected balances in USD/ });
    expect(
      screen.getByRole("heading", {
        name: "Projected balances in USD, starting from $1,000.00 on Mar 10, 2026",
      }),
    ).toBeInTheDocument();
    // A heading like the ones beside it, rather than the word from a sentence.
    expect(within(table).getAllByRole("columnheader")[0]).toHaveTextContent(/^Month$/);
    expect(screen.getByText(/You also budget by week, quarter and year, and/)).toBeInTheDocument();
  });
});

describe("the standing budgets and the single periods", () => {
  const plans = [
    standingBudget({ categoryId: rent, targetName: "Rent", amount: "1000" }),
    standingBudget({ amount: "90", activeFrom: "2025-01-01", activeTo: "2025-12-01" }),
    standingBudget({ amount: "200" }),
    standingBudget({ amount: "200", currency: "EUR" }),
    standingBudget({
      categoryId: null,
      groupId: householdId,
      targetName: "Household",
      amount: "0",
      amountRule: "percent_of_income",
      percentOfIncome: "10",
      periodUnit: "week",
      activeFrom: "2026-01-05",
    }),
  ];

  it("gives no two rows' controls the same name", async () => {
    serveBudgets({
      plans,
      entries: [
        { id: "a", periodStart: "2026-03-01", currency: "USD" },
        { id: "b", periodStart: "2026-04-01", currency: "USD" },
        { id: "c", periodStart: "2026-04-01", currency: "EUR" },
      ].map((entry) => ({
        ...entry,
        categoryId: groceries,
        groupId: null,
        targetName: "Groceries",
        periodUnit: "month" as const,
        amount: "300",
        version: 1,
      })),
    });
    renderBudgets();
    await screen.findByRole("button", { name: "Actions for Rent in March 2026, USD" });
    const menus = screen.getAllByRole("button", { name: /^Actions for/ });
    const removals = await screen.findAllByRole("button", { name: /^Remove the override/ });
    const names = [...menus, ...removals].map(
      (button) => button.getAttribute("aria-label") ?? button.textContent,
    );
    // Five standing budgets, three single periods, and the three rows of March
    // that are about a category.
    expect(names).toHaveLength(11);
    expect(new Set(names).size).toBe(11);
  });

  it("puts either list in the order of the column pressed", async () => {
    serveBudgets({ plans });
    renderBudgets();
    const table = await screen.findByRole("table", { name: /Standing budgets/ });
    const column = (index: number) =>
      within(table)
        .getAllByRole("rowheader")
        .map((heading) => heading.closest("tr")!.children[index]!.textContent!.trim());
    expect(column(0).map((name) => name.split(" ")[0])).toEqual([
      "Groceries",
      "Groceries",
      "Groceries",
      "Household",
      "Rent",
    ]);
    fireEvent.click(within(table).getByRole("button", { name: /^Amount/ }));
    // As money and not as text, and a budget with no figure of its own last.
    const amounts = column(1);
    expect(amounts[0]).toBe("$1,000.00");
    expect(amounts.slice(-2)).toEqual(["$90.00", "Calculated"]);
    fireEvent.click(within(table).getByRole("button", { name: /^Amount/ }));
    expect(column(1)[0]).toBe("$90.00");
    expect(column(1).at(-1)).toBe("Calculated");
  });

  it("marks a row that is about a group", async () => {
    serveBudgets({ plans });
    renderBudgets();
    expect(await screen.findByRole("rowheader", { name: /^Household Group/ })).toBeInTheDocument();
    for (const row of screen.getAllByRole("rowheader", { name: /^Groceries/ })) {
      expect(row).not.toHaveTextContent("Group ");
    }
  });
});

describe("the grouping a budget is read by", () => {
  /** `web.md` 11.8: a link to the weekly view opened the monthly one. */
  it("is in the address, with the month left out", async () => {
    const { reads } = serveBudgets();
    renderBudgets("?preset=custom&start=2026-01-01&end=2026-03-31&period=week");
    const box = await screen.findByRole("combobox", { name: "Budgeting by" });
    expect(box).toHaveValue("week");
    const units = () =>
      reads
        .filter((url) => url.pathname === "/api/v1/budget-report")
        .map((url) => url.searchParams.get("periodUnit"));
    await waitFor(() => expect(units()).toEqual(["week"]));

    fireEvent.change(box, { target: { value: "quarter" } });
    expect(new URLSearchParams(window.location.search).get("period")).toBe("quarter");
    fireEvent.change(box, { target: { value: "month" } });
    expect(new URLSearchParams(window.location.search).has("period")).toBe(false);
    // And it takes nothing else out of the address with it.
    expect(new URLSearchParams(window.location.search).get("start")).toBe("2026-01-01");
  });

  it("is the month where the address names no such grouping", async () => {
    serveBudgets();
    renderBudgets("?period=fortnight");
    expect(await screen.findByRole("combobox", { name: "Budgeting by" })).toHaveValue("month");
  });
});

describe("setting a budget", () => {
  it("says a category is needed where there is none to budget", async () => {
    serveBudgets({ report: { ...report, periods: [] }, categories: [categories[2]!] });
    renderBudgets();
    const link = await screen.findByRole("link", { name: "Add one on Categories" });
    expect(link.getAttribute("href")).toMatch(/^\/categories/);
    expect(screen.getByRole("button", { name: /set budget/i })).toBeDisabled();
  });

  it("takes the funding order as a whole number, here and in the dialog", async () => {
    serveBudgets({ plans: [standingBudget()] });
    renderBudgets();
    fireEvent.click(await screen.findByRole("button", { name: /Actions for Groceries, / }));
    fireEvent.click(await screen.findByRole("button", { name: "Edit" }));
    const fields = screen.getAllByLabelText(/Funded first/);
    expect(fields).toHaveLength(2);
    for (const field of fields) {
      expect(field).toHaveAttribute("type", "number");
      expect(field).toHaveAttribute("min", "0");
      expect(field).toHaveAttribute("max", "9999");
      expect(field).toHaveAttribute("step", "1");
    }
  });

  /**
   * Two of the rules hold an amount of zero that nothing reads, and setting one
   * was answered "Budgeting $0.00 for Groceries".
   */
  it("says what was set by its rule", () => {
    const said = (over: Partial<BudgetPlan>) =>
      budgetInWords(CALENDAR_MONTHS, standingBudget({ activeFrom: "2026-06-01", ...over }));
    expect(said({})).toBe("Budgeting $200.00 for Groceries every month, from June 2026.");
    expect(said({ amount: "0", amountRule: "percent_of_income", percentOfIncome: "10" })).toBe(
      "Budgeting 10% of the income of the month before for Groceries, every month from June 2026.",
    );
    expect(said({ amount: "0", amountRule: "trailing_average", lookbackPeriods: 3 })).toBe(
      "Budgeting what the last 3 months spent on Groceries, on average, every month from June 2026.",
    );
    expect(said({ amount: "0", amountRule: "trailing_average", lookbackPeriods: 1 })).toBe(
      "Budgeting what the last month spent on Groceries, every month from June 2026.",
    );
    expect(said({ amountRule: "incremental", percentOfPrevious: "-5" })).toBe(
      "Budgeting $200.00 for Groceries in June 2026, and 5% less each month after it.",
    );
    expect(
      said({
        amount: "0",
        amountRule: "sinking_fund",
        targetAmount: "600",
        targetDate: "2026-12-01",
      }),
    ).toBe("Saving $600.00 for Groceries by December 2026, some of it every month from June 2026.");
    expect(
      said({
        amount: "0",
        amountRule: "sinking_fund",
        targetAmount: "600",
        targetDate: "2026-12-20",
        targetRepeatMonths: 6,
      }),
    ).toBe(
      "Saving $600.00 for Groceries by Dec 20, 2026 and every 6 months after, some of it every month from June 2026.",
    );
    // The bill it is for, and not the one before it that its dates are counted from.
    expect(
      said({
        amount: "0",
        amountRule: "sinking_fund",
        targetAmount: "600",
        targetDate: "2026-02-28",
        targetRepeatMonths: 6,
      }),
    ).toContain("by Aug 28, 2026 and every 6 months after");
    expect(said({ periodUnit: "week", activeFrom: "2026-06-01" })).toBe(
      "Budgeting $200.00 for Groceries every week, from the week of Jun 1, 2026.",
    );
  });

  it("says it on the page once it is set", async () => {
    const { writes } = serveBudgets({
      write: () =>
        Response.json(
          standingBudget({
            amount: "0",
            amountRule: "percent_of_income",
            percentOfIncome: "10",
            activeFrom: "2026-03-01",
          }),
        ),
    });
    renderBudgets();
    await screen.findByRole("option", { name: "Groceries" });
    const form = within(document.querySelector<HTMLElement>("form.budget-form")!);
    fireEvent.change(form.getByLabelText(/Category or group/), {
      target: { value: `category:${groceries}` },
    });
    fireEvent.change(form.getByLabelText(/Amount decided by/), { target: { value: "income" } });
    fireEvent.change(form.getByLabelText(/Share of income/), { target: { value: "10" } });
    fireEvent.change(form.getByLabelText(/Starting/), { target: { value: "2026-03-01" } });
    fireEvent.click(form.getByRole("button", { name: /set budget/i }));
    expect(
      await screen.findByText(/Budgeting 10% of the income of the month before for Groceries/),
    ).toBeInTheDocument();
    expect(writes).toHaveLength(1);
  });
});

/**
 * Everything a rule is worked out from, which an agent could change in place
 * and a person was told to delete the budget for.
 */
describe("changing what a budget is worked out from", () => {
  async function editing(plan: BudgetPlan, write?: () => Response) {
    const served = serveBudgets({ plans: [plan], ...(write ? { write } : {}) });
    renderBudgets();
    fireEvent.click(await screen.findByRole("button", { name: /Actions for Groceries, / }));
    fireEvent.click(await screen.findByRole("button", { name: "Edit" }));
    const dialog = within(screen.getByRole("dialog", { name: "Budget for Groceries" }));
    // All of it, because these are about the fields. When a change starts has
    // tests of its own in tests/budget-changes-ui.test.tsx.
    fireEvent.change(dialog.getByLabelText(/^Change it from/), { target: { value: "" } });
    return { ...served, dialog };
  }
  const saved = async (writes: { body: Record<string, unknown> }[]) => {
    fireEvent.click(screen.getByRole("button", { name: "Save budget" }));
    await waitFor(() => expect(writes).toHaveLength(1));
    return writes[0]!.body;
  };

  it("moves a fund's target and its date together", async () => {
    const { writes, dialog } = await editing(
      standingBudget({
        amount: "0",
        amountRule: "sinking_fund",
        rollover: true,
        targetAmount: "600",
        targetDate: "2026-12-01",
      }),
    );
    // The amount a fund holds is a zero nothing reads.
    expect(dialog.queryByLabelText(/^Amount/)).not.toBeInTheDocument();
    expect(dialog.getByLabelText(/Saving up for/)).toHaveValue("600.00");
    expect(dialog.getByLabelText(/Needed by/)).toHaveValue("2026-12-01");
    // A fund that does not keep what it saved is not saving.
    expect(dialog.getByRole("checkbox")).toBeChecked();
    expect(dialog.getByRole("checkbox")).toBeDisabled();
    fireEvent.change(dialog.getByLabelText(/Saving up for/), { target: { value: "900.00" } });
    // The date goes with it, because the server takes the pair or neither.
    expect(await saved(writes)).toEqual({
      targetAmount: "900.00",
      targetDate: "2026-12-01",
      expectedVersion: 4,
    });
  });

  it("changes how often a fund's bill comes back, and stops it coming back", async () => {
    const fund = {
      amount: "0",
      amountRule: "sinking_fund" as const,
      rollover: true,
      targetAmount: "600",
      targetDate: "2026-12-20",
    };
    const { writes, dialog } = await editing(standingBudget({ ...fund, targetRepeatMonths: 6 }));
    const every = dialog.getByLabelText(/Comes back every/);
    expect(every).toHaveValue(6);
    // A monthly budget has nothing to save up for a bill that comes monthly.
    expect(every).toHaveAttribute("min", "2");
    fireEvent.change(every, { target: { value: "12" } });
    // With the date beside it, which the form says the others are counted from.
    expect(await saved(writes)).toEqual({
      targetAmount: "600.00",
      targetDate: "2026-12-20",
      targetRepeatMonths: 12,
      expectedVersion: 4,
    });
    cleanup();
    const again = await editing(standingBudget({ ...fund, targetRepeatMonths: 6 }));
    fireEvent.change(again.dialog.getByLabelText(/Comes back every/), { target: { value: "" } });
    expect(await saved(again.writes)).toEqual({ targetRepeatMonths: null, expectedVersion: 4 });
  });

  it("changes how many periods an average is taken over", async () => {
    const { writes, dialog } = await editing(
      standingBudget({ amountRule: "trailing_average", lookbackPeriods: 3 }),
    );
    const over = dialog.getByLabelText(/Months to average/);
    expect(over).toHaveValue(3);
    expect(over).toHaveAttribute("max", "24");
    fireEvent.change(over, { target: { value: "6" } });
    expect(await saved(writes)).toEqual({ lookbackPeriods: 6, expectedVersion: 4 });
  });

  it("changes the step of a budget that grows", async () => {
    const { writes, dialog } = await editing(
      standingBudget({ amountRule: "incremental", percentOfPrevious: "5" }),
    );
    fireEvent.change(dialog.getByLabelText(/Increase each period by/), {
      target: { value: "-2.5" },
    });
    expect(await saved(writes)).toEqual({ percentOfPrevious: "-2.5", expectedVersion: 4 });
  });

  it("changes the share of a budget that follows income", async () => {
    const { writes, dialog } = await editing(
      standingBudget({ amount: "0", amountRule: "percent_of_income", percentOfIncome: "10" }),
    );
    expect(dialog.queryByLabelText(/^Amount/)).not.toBeInTheDocument();
    fireEvent.change(dialog.getByLabelText(/Share of income/), { target: { value: "12.5" } });
    expect(await saved(writes)).toEqual({ percentOfIncome: "12.5", expectedVersion: 4 });
  });

  it("sends what was changed and nothing that was not", async () => {
    const { writes, dialog } = await editing(
      standingBudget({ rollover: true, rolloverCap: "50", priority: 3, activeTo: "2026-12-01" }),
    );
    fireEvent.change(dialog.getByLabelText(/^Amount/), { target: { value: "250.00" } });
    expect(await saved(writes)).toEqual({ amount: "250.00", expectedVersion: 4 });
  });

  it("clears the cap with the carry it was a limit on", async () => {
    const { writes, dialog } = await editing(standingBudget({ rollover: true, rolloverCap: "50" }));
    fireEvent.click(dialog.getByRole("checkbox"));
    expect(await saved(writes)).toEqual({
      rollover: false,
      rolloverCap: null,
      expectedVersion: 4,
    });
  });

  /** Clearing one is how a budget changes kind, which this dialog does not do. */
  it.each([
    [
      /Saving up for/,
      { amountRule: "sinking_fund", targetAmount: "600", targetDate: "2026-12-01" },
    ],
    [/Needed by/, { amountRule: "sinking_fund", targetAmount: "600", targetDate: "2026-12-01" }],
    [/Months to average/, { amountRule: "trailing_average", lookbackPeriods: 3 }],
    [/Increase each period by/, { amountRule: "incremental", percentOfPrevious: "5" }],
    [/Share of income/, { amountRule: "percent_of_income", percentOfIncome: "10" }],
  ] as [RegExp, Partial<BudgetPlan>][])("does not save %s left empty", async (label, over) => {
    const { writes, dialog } = await editing(
      standingBudget({ ...over, rollover: over.amountRule === "sinking_fund" }),
    );
    fireEvent.change(dialog.getByLabelText(label), { target: { value: "" } });
    expect(dialog.getByLabelText(label)).toBeInvalid();
    fireEvent.click(screen.getByRole("button", { name: "Save budget" }));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(writes).toEqual([]);
  });

  it("stays open over a refusal, with what was typed still there", async () => {
    const message =
      "A sinking fund cannot be needed before it starts saving. This one starts in June 2026 and is needed by January 2026.";
    const { writes, dialog } = await editing(
      standingBudget({
        amount: "0",
        amountRule: "sinking_fund",
        rollover: true,
        activeFrom: "2026-06-01",
        targetAmount: "600",
        targetDate: "2026-12-01",
      }),
      () =>
        Response.json(
          {
            error: { code: "VALIDATION_ERROR", message, details: { fields: ["targetDate"] } },
          },
          { status: 400 },
        ),
    );
    fireEvent.change(dialog.getByLabelText(/Needed by/), { target: { value: "2026-01-31" } });
    await saved(writes);
    expect(await dialog.findByText(message)).toBeInTheDocument();
    expect(dialog.getByLabelText(/Needed by/)).toHaveValue("2026-01-31");
  });
});
