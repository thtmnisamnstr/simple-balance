// @vitest-environment jsdom

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { BudgetReport, Summary } from "../src/client/api.js";
import DashboardPage from "../src/client/pages/DashboardPage.js";
import { BrowserRouter, Route, Routes } from "../src/client/router.js";
import { TimezoneProvider } from "../src/client/timezone.js";
import type { MonthStarts } from "../src/shared/periods.js";

const groceries = "11111111-1111-4111-8111-111111111111";
const rent = "22222222-2222-4222-8222-222222222222";

const summary: Summary = {
  range: { start: "2026-03-01", end: "2026-03-31" },
  asOf: "2026-03-31",
  includesArchived: false,
  currencies: [
    {
      currency: "USD",
      balance: "1000",
      deposits: "2000",
      withdrawals: "1000",
      netCashFlow: "1000",
      accounts: [
        { id: "a1", name: "Current", type: "checking", balance: "1000", archivedAt: null },
      ],
      spendingByCategory: [{ categoryId: groceries, category: "Groceries", amount: "245" }],
    },
  ],
};

/** A period holding two budgeted categories and one that is not budgeted. */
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
      partial: true,
      currency: "USD",
      budgeted: "700",
      spent: "845",
      carriedIn: "0",
      available: "700",
      // Not `spent`: a hundred of that is money no budget is about.
      againstBudget: { budgeted: "700", available: "700", spent: "745" },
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
          available: "200",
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
          source: "plan",
          carriedIn: null,
          available: "500",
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

/**
 * Groceries carries $50 forward, so its limit and what it may spend differ.
 *
 * The case that caught a real defect: the figure said "of $200.00" while the
 * bar and the badge were drawn against $250.00.
 */
const carrying: BudgetReport = {
  ...report,
  periods: [
    {
      ...report.periods[0]!,
      // The period totals diverge too, so the header is covered by the same
      // case as the row. They used to be left equal, which is why the header
      // printing `budgeted` beside a bar drawn against `available` survived.
      budgeted: "700",
      available: "750",
      spent: "720",
      againstBudget: { budgeted: "700", available: "750", spent: "620" },
      rows: [
        {
          ...report.periods[0]!.rows[0]!,
          actual: "120",
          carriedIn: "50",
          available: "250",
          remaining: "130",
        },
        ...report.periods[0]!.rows.slice(1),
      ],
    },
  ],
};

/** Two periods in range: only the newest is broken down. */
const twoPeriods: BudgetReport = {
  ...report,
  periods: [
    {
      ...report.periods[0]!,
      periodStart: "2026-02-01",
      start: "2026-02-01",
      end: "2026-02-28",
      partial: false,
    },
    report.periods[0]!,
  ],
};

/**
 * A budget nobody has spent against, and a group holding its own budget.
 *
 * The case the panel exists for and used to hide: `Rent` is budgeted at 500
 * with nothing spent, so it ranks last by how much of its money is gone and a
 * cap of six buried it. There is no cap now — the list is as long as the
 * budgets somebody set.
 */
const unspent: BudgetReport = {
  ...report,
  periods: [
    {
      ...report.periods[0]!,
      groups: [
        {
          groupId: "aaaaaaaa-1111-4111-8111-111111111111",
          name: "Fixed costs",
          policy: "standalone",
          limit: "800",
          actual: "500",
          remaining: "300",
          source: "plan",
          carriedIn: null,
          available: "800",
          carriedOut: null,
          priority: 0,
          funded: null,
          goal: null,
        },
      ],
      rows: [
        { ...report.periods[0]!.rows[0]! },
        { ...report.periods[0]!.rows[1]!, actual: "0", remaining: "500" },
        report.periods[0]!.rows[2]!,
      ],
    },
  ],
};

/**
 * Budgeted only at the group level, which the panel used to hide entirely.
 *
 * `period.budgeted` sums category limits alone, so this period reads zero and
 * was filtered out — taking its group rows with it. The panel said nothing was
 * budgeted while the budgets page showed the group, and one unrelated $1
 * category budget was enough to make the whole thing reappear. `againstBudget`
 * is the figure that knows about both, and the line is drawn from it.
 */
const groupOnly: BudgetReport = {
  ...report,
  periods: [
    {
      ...report.periods[0]!,
      budgeted: "0",
      available: "0",
      spent: "500",
      againstBudget: { budgeted: "800", available: "800", spent: "500" },
      groups: [
        {
          groupId: "bbbbbbbb-2222-4222-8222-222222222222",
          name: "Fixed costs",
          policy: "standalone",
          limit: "800",
          actual: "500",
          remaining: "300",
          source: "plan",
          carriedIn: null,
          available: "800",
          carriedOut: null,
          priority: 0,
          funded: null,
          goal: null,
        },
      ],
      rows: [report.periods[0]!.rows[2]!],
    },
  ],
};

/**
 * Seven budgeted categories, which is one more than the cap that used to exist.
 *
 * The fixture matters: the first version of the "caps nothing" test used two
 * budgeted rows, and two is under a cap of six — it passed against the code it
 * was written to refuse.
 */
const sevenBudgets: BudgetReport = {
  ...report,
  periods: [
    {
      ...report.periods[0]!,
      rows: Array.from({ length: 7 }, (_, index) => ({
        ...report.periods[0]!.rows[1]!,
        categoryId: `cccccccc-${String(index).padStart(4, "0")}-4000-8000-000000000000`,
        category: `Budget ${index + 1}`,
        actual: "0",
        remaining: "500",
      })),
    },
  ],
};

/** The same range, with every limit gone: spending, and nothing budgeted. */
const nothingBudgeted: BudgetReport = {
  ...report,
  periods: [
    {
      ...report.periods[0]!,
      budgeted: "0",
      available: "0",
      againstBudget: null,
      rows: [report.periods[0]!.rows[2]!],
    },
  ],
};

function stub(
  budget: BudgetReport | "error" = report,
  overview: Summary = summary,
  plans: unknown[] = [{}],
  categories: unknown[] = [],
) {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(String(input), window.location.origin);
      if (url.pathname === "/api/v1/summary") return Response.json(overview);
      if (url.pathname === "/api/v1/budget-report") {
        if (budget === "error")
          return Response.json({ error: { message: "nope" } }, { status: 500 });
        return Response.json(budget);
      }
      if (url.pathname === "/api/v1/budget-plans") return Response.json(plans);
      if (url.pathname === "/api/v1/categories") return Response.json(categories);
      return Response.json([]);
    }),
  );
}

function renderOverview(search = "?start=2026-03-01&end=2026-03-31", monthStarts?: MonthStarts) {
  window.history.replaceState(null, "", `/${search}`);
  return render(
    <QueryClientProvider
      client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
    >
      <TimezoneProvider timezone="UTC" monthStarts={monthStarts}>
        <BrowserRouter>
          <Routes>
            <Route path="/" element={<DashboardPage defaultCurrency="USD" />} />
          </Routes>
        </BrowserRouter>
      </TimezoneProvider>
    </QueryClientProvider>,
  );
}

/**
 * The budget panel alone.
 *
 * A category name appears twice on this page — once under "Spending by
 * category" and once here — so an unscoped query finds both and the failure
 * reads as a missing element rather than as a duplicate.
 */
async function budgetPanel() {
  const heading = await screen.findByRole("heading", { name: "Budget" });
  return heading.closest("section") as HTMLElement;
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

/**
 * The Overview's budget panel, which had no test at all.
 *
 * That is how an unreachable branch shipped: the panel is gated on
 * `isError || isPending || periods.length`, and the empty state inside it is
 * gated on `!isError && !isPending && periods.length === 0` — the exact
 * complement, so the message could never render and the whole panel vanished
 * instead. A reader with budgets set in another month saw no panel and no
 * reason, which reads as the section never having been built.
 */
/**
 * The figure tiles: each is named by its label, and a balance below zero says
 * so the way the net beside it always did (`web.md` 10.1).
 */
describe("the Overview's figures", () => {
  it("names each tile and marks a balance below zero", async () => {
    stub(report, {
      ...summary,
      currencies: [{ ...summary.currencies[0]!, balance: "-250", netCashFlow: "-250" }],
    });
    renderOverview();
    const balance = await screen.findByRole("article", { name: "Balance" });
    expect(within(balance).getByText("-$250.00")).toHaveClass("money-negative");
  });

  it("names income and spending as the reports do, and says where refunds went", async () => {
    // "Deposits" and "Withdrawals" are what the register calls its rows, and a
    // refund is a deposit there and money off the expenses here, so the two
    // never agreed. "Net cash flow" was not the cash flow report's net either.
    stub();
    renderOverview();
    const income = await screen.findByRole("article", { name: "Income" });
    expect(within(income).getByText("Refunds not counted")).toBeInTheDocument();
    expect(
      within(screen.getByRole("article", { name: "Expenses" })).getByText("After refunds"),
    ).toBeInTheDocument();
    expect(
      within(screen.getByRole("article", { name: "Net" })).getByText("Income less expenses"),
    ).toBeInTheDocument();
    expect(screen.queryByText(/net cash flow/i)).not.toBeInTheDocument();
  });

  it("calls a card's debt an amount owed, and marks only an overdraft", async () => {
    stub(report, {
      ...summary,
      currencies: [
        {
          ...summary.currencies[0]!,
          accounts: [
            { id: "a1", name: "Current", type: "checking", balance: "-20", archivedAt: null },
            { id: "a2", name: "Visa", type: "credit_card", balance: "-713.6", archivedAt: null },
          ],
        },
      ],
    });
    renderOverview();
    const card = await screen.findByRole("link", { name: /Visa/ });
    expect(card).toHaveTextContent("Amount owed $713.60");
    expect(card.querySelector(".money-negative")).toBeNull();
    const overdrawn = screen.getByRole("link", { name: /Current/ });
    expect(overdrawn).toHaveTextContent("-$20.00");
    expect(overdrawn.querySelector(".money-negative")).not.toBeNull();
  });
});

describe("the Overview's spending", () => {
  const spent = (count: number) => ({
    ...summary,
    currencies: [
      {
        ...summary.currencies[0]!,
        spendingByCategory: [
          ...Array.from({ length: count }, (_, at) => ({
            categoryId: `dddddddd-${String(at).padStart(4, "0")}-4000-8000-000000000000`,
            category: `Category ${at + 1}`,
            amount: String(100 - at),
          })),
          { categoryId: null, category: "Uncategorized", amount: "5" },
        ],
      },
    ],
  });

  it("says how many categories it left out, what they come to and where they are", async () => {
    stub(report, spent(9));
    renderOverview();
    const more = await screen.findByRole("link", { name: "2 more categories" });
    expect(more).toHaveAttribute("href", "/reports/categories?start=2026-03-01&end=2026-03-31");
    // The eighth and the ninth, 93 and 92.
    expect(more.closest(".spending-row")).toHaveTextContent("$185.00");
    expect(screen.queryByText("Category 8")).not.toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Uncategorized" })).toHaveAttribute(
      "href",
      "/transactions?start=2026-03-01&end=2026-03-31&type=withdrawal&uncategorized=1",
    );
  });

  it("says nothing about more where there are none", async () => {
    stub(report, spent(7));
    renderOverview();
    expect(await screen.findByRole("link", { name: "Category 7" })).toBeInTheDocument();
    expect(screen.queryByText(/more categor/)).not.toBeInTheDocument();
  });
});

/**
 * The summary's one filter, which `get_financial_summary` took and no page
 * sent: an agent could count archived accounts on the Overview's figures and
 * a person could not. The box is the Reports page's, under the same name and
 * the same address key, so a link between the two keeps one meaning.
 */
describe("the Overview's archived accounts", () => {
  /** Every summary request the page made, as the URL it asked for. */
  function stubAndRecord(overview: Summary = summary) {
    const asked: URL[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = new URL(String(input), window.location.origin);
        if (url.pathname === "/api/v1/summary") {
          asked.push(url);
          return Response.json(overview);
        }
        if (url.pathname === "/api/v1/budget-report") return Response.json(report);
        // One put away, so a ledger showing nothing is not one with nothing in it.
        if (url.searchParams.get("includeArchived") === "true") return Response.json([{}]);
        return Response.json([]);
      }),
    );
    return asked;
  }

  it("leaves them out until the box is ticked, then asks for them and says so in the address", async () => {
    const asked = stubAndRecord();
    renderOverview();
    const box = await screen.findByRole("checkbox", { name: "Include archived accounts" });
    expect(box).not.toBeChecked();
    await waitFor(() => expect(asked).toHaveLength(1));
    expect(asked[0]!.searchParams.has("includeArchived")).toBe(false);

    fireEvent.click(box);
    await waitFor(() => expect(asked.at(-1)!.searchParams.get("includeArchived")).toBe("true"));
    expect(new URLSearchParams(window.location.search).get("archived")).toBe("1");
    expect(box).toBeChecked();
  });

  it("marks an archived account in the list it adds it to", async () => {
    stubAndRecord({
      ...summary,
      includesArchived: true,
      currencies: [
        {
          ...summary.currencies[0]!,
          accounts: [
            ...summary.currencies[0]!.accounts,
            {
              id: "a2",
              name: "Old card",
              type: "credit_card",
              balance: "0",
              archivedAt: "2026-02-01T00:00:00.000Z",
            },
          ],
        },
      ],
    });
    renderOverview();
    const row = await screen.findByRole("link", { name: /Old card/ });
    expect(row).toHaveTextContent("(archived)");
    expect(screen.getByRole("link", { name: /Current/ })).not.toHaveTextContent("(archived)");
  });

  it("names the box as a way out when every account is archived", async () => {
    stubAndRecord({ ...summary, currencies: [] });
    renderOverview();
    expect(
      await screen.findByRole("heading", { name: "No accounts in this view" }),
    ).toBeInTheDocument();
    expect(
      screen.getByText(/Turn on Include archived accounts to count any archived ones\./),
    ).toBeInTheDocument();
    // A link to a page is named as the page (`web.md` 16). It said "Create
    // account", which is the submit of the form it does not open.
    expect(screen.getByRole("link", { name: "Go to Accounts" })).toHaveAttribute(
      "href",
      "/accounts",
    );
    expect(screen.queryByRole("link", { name: "Create account" })).toBeNull();
  });
});

describe("the Overview's budget panel", () => {
  it("says nothing is budgeted rather than disappearing", async () => {
    stub(nothingBudgeted);
    renderOverview();
    expect(await screen.findByRole("heading", { name: "Budget" })).toBeInTheDocument();
    expect(screen.getByText(/No budget in this range/)).toBeInTheDocument();
  });

  it("says where the budgets are when none of them is monthly", async () => {
    stub({ ...nothingBudgeted, otherPeriodUnits: ["week", "year"] });
    renderOverview();
    const panel = await budgetPanel();
    expect(await within(panel).findByText("No monthly budget in this range")).toBeInTheDocument();
    expect(
      within(panel).getByText(/You have budgets set by the week and year/),
    ).toBeInTheDocument();
    const there = within(panel).getByRole("link", { name: "Show budgets by the week" });
    expect(there).toHaveAttribute("href", "/budgets?start=2026-03-01&end=2026-03-31&period=week");
  });

  it("opens a category on the month its figure is for, not on the whole range", async () => {
    stub(twoPeriods);
    renderOverview("?preset=year-to-date");
    const panel = await budgetPanel();
    const link = await within(panel).findByRole("link", { name: "Groceries" });
    const { searchParams } = new URL((link as HTMLAnchorElement).href);
    expect(Object.fromEntries(searchParams)).toEqual({
      start: "2026-03-01",
      end: "2026-03-31",
      preset: "custom",
    });
  });

  it("says which categories a group's spending is on", async () => {
    const group = "aaaaaaaa-1111-4111-8111-111111111111";
    stub(
      unspent,
      summary,
      [{}],
      [
        { id: rent, name: "Rent", kind: "expense", groupId: group, version: 1 },
        {
          id: groceries,
          name: "Phone",
          kind: "expense",
          groupId: group,
          // Put away, and what was spent on it still counts.
          archivedAt: "2026-01-01T00:00:00.000Z",
          version: 1,
        },
        { id: "c3", name: "Travel", kind: "expense", groupId: null, version: 1 },
      ],
    );
    renderOverview();
    const panel = await budgetPanel();
    expect(await within(panel).findByText("Rent, Phone")).toBeInTheDocument();
  });

  it("shows the period and what it stands at", async () => {
    stub();
    renderOverview();
    expect(await screen.findByRole("heading", { name: "Budget" })).toBeInTheDocument();
    await waitFor(() => expect(screen.getByText(/March 2026/)).toBeInTheDocument());
  });

  it("says which days the period is where months start on a day somebody chose", async () => {
    stub();
    renderOverview(undefined, [{ firstMonth: "2020-01-01", day: 25 }]);
    const panel = await budgetPanel();
    expect(await within(panel).findByText(/Feb 25 – Mar 24, 2026/)).toBeInTheDocument();
    expect(within(panel).queryByText(/March 2026/)).toBeNull();
  });

  it("breaks the period down by category, linked and with the range", async () => {
    stub();
    renderOverview();
    const panel = await budgetPanel();
    const groceries = await within(panel).findByRole("link", { name: "Groceries" });
    // The range travels, so the category page opens on the month just read.
    expect(groceries.getAttribute("href")).toContain("start=2026-03-01");
    expect(within(panel).getByRole("link", { name: "Rent" })).toBeInTheDocument();
    // Spent against the limit, both formatted as money.
    expect(within(panel).getByText(/\$245\.00 of \$200\.00/)).toBeInTheDocument();
  });

  it("shows a budget with nothing spent against it", async () => {
    // The panel is about budgets, not about spending: a category budgeted at
    // 500 and spent nothing on is exactly the row somebody opens this to see.
    stub(unspent);
    renderOverview();
    const panel = await budgetPanel();
    await within(panel).findByRole("link", { name: "Rent" });
    expect(within(panel).getByText(/\$0\.00 of \$500\.00/)).toBeInTheDocument();
  });

  it("shows a group that holds a budget, badged for how it is budgeted", async () => {
    stub(unspent);
    renderOverview();
    const panel = await budgetPanel();
    expect(await within(panel).findByText("Fixed costs")).toBeInTheDocument();
    // The badge is what says a group and its categories are not to be added.
    expect(within(panel).getByText("Own budget")).toBeInTheDocument();
    expect(within(panel).getByText(/\$500\.00 of \$800\.00/)).toBeInTheDocument();
  });

  it("caps nothing: every budget somebody set is shown", async () => {
    // Seven, because the cap that used to be here was six. A fixture with two
    // budgeted rows passes against the capped code as well as the uncapped, so
    // it proves nothing — which is what the first version of this did.
    stub(sevenBudgets);
    renderOverview();
    const panel = await budgetPanel();
    await within(panel).findByRole("link", { name: "Budget 1" });
    expect(within(panel).getByRole("link", { name: "Budget 7" })).toBeInTheDocument();
    expect(within(panel).queryByText(/more categor/i)).not.toBeInTheDocument();
  });

  it("shows a ledger budgeted only at the group level", async () => {
    stub(groupOnly);
    renderOverview();
    const panel = await budgetPanel();
    expect(await within(panel).findByText("Fixed costs")).toBeInTheDocument();
    expect(within(panel).queryByText(/No budget in this range/)).not.toBeInTheDocument();
    // The period line says what the group row does. It totaled the category
    // budgets alone, which here are none, and so had no figure to give at all.
    expect(
      within(panel).getByRole("img", { name: /^So far, \$500\.00 of \$800\.00/ }),
    ).toBeInTheDocument();
    expect(within(panel).queryByText(/of \$0\.00/)).not.toBeInTheDocument();
  });

  it("weighs a period only against what its budgets are about", async () => {
    // A hundred of March went on nothing anybody budgeted. Counted in, it made
    // a month 145 over that is 45 over, and a month exactly on budget over.
    stub();
    renderOverview();
    const panel = await budgetPanel();
    await within(panel).findByRole("link", { name: "Groceries" });
    expect(within(panel).getByText("$745.00 of $700.00")).toBeInTheDocument();
    expect(within(panel).queryByText(/\$845\.00/)).not.toBeInTheDocument();
    expect(within(panel).getByRole("img", { name: /^Over, \$745\.00 of \$700\.00/ })).toBeVisible();
  });

  it("leaves out a category nobody budgeted", async () => {
    // "Spending by category" above already reports it, and a row reading
    // "$100.00 of —" is a budget that does not exist.
    stub();
    renderOverview();
    const panel = await budgetPanel();
    await within(panel).findByRole("link", { name: "Groceries" });
    expect(within(panel).queryByText("Uncategorized")).not.toBeInTheDocument();
  });

  it("says which categories are over, in words as well as color", async () => {
    stub();
    renderOverview();
    const panel = await budgetPanel();
    await within(panel).findByRole("link", { name: "Groceries" });
    // Groceries spent 245 of 200. The bar's accessible name carries the same
    // judgement the badge does, so the state never reaches somebody as color
    // alone.
    expect(
      screen.getByRole("img", { name: /Groceries: Over, \$245\.00 of \$200\.00/ }),
    ).toBeInTheDocument();
    // Rent spent exactly its 500, which is neither over nor nearly there.
    expect(screen.getByRole("img", { name: /Rent: All spent/ })).toBeInTheDocument();
  });

  it("puts the category with most of its money gone first", async () => {
    // The cap is six; ordering the report's own way and taking the first six
    // could hide the one in trouble, so the order is most-consumed first.
    stub();
    renderOverview();
    const panel = await budgetPanel();
    await within(panel).findByRole("link", { name: "Groceries" });
    const names = within(panel)
      .getAllByRole("img")
      .map((bar) => bar.getAttribute("aria-label") ?? "")
      .filter((label) => /^(Groceries|Rent):/.test(label))
      .map((label) => label.split(":")[0]);
    expect(names).toEqual(["Groceries", "Rent"]);
  });

  it("says so when the figures could not be loaded", async () => {
    stub("error");
    renderOverview();
    expect(await screen.findByRole("heading", { name: "Budget" })).toBeInTheDocument();
    await waitFor(() =>
      expect(screen.getByText(/budget figures could not be loaded/)).toBeInTheDocument(),
    );
  });
});

describe("what the overview's budget panel leaves out", () => {
  it("measures a carrying category against what it may actually spend", async () => {
    // `remaining` is `available` minus spent, so the figure, the bar and the
    // badge all have to use `available`. Printing the bare limit beside a bar
    // drawn against `available` is one row disagreeing with itself.
    stub(carrying);
    renderOverview();
    const panel = await budgetPanel();
    await within(panel).findByRole("link", { name: "Groceries" });
    expect(within(panel).getByText(/\$120\.00 of \$250\.00/)).toBeInTheDocument();
    expect(within(panel).queryByText(/\$120\.00 of \$200\.00/)).not.toBeInTheDocument();
  });

  it("measures the period line against what the period may spend", async () => {
    // Same rule as the row beneath it: the figure, the bar and the badge take
    // one denominator. With $50 carried in, the line reads against $750 and
    // not against the $700 that was planned.
    stub(carrying);
    renderOverview();
    const panel = await budgetPanel();
    await within(panel).findByRole("link", { name: "Groceries" });
    expect(within(panel).getByText(/\$620\.00 of \$750\.00/)).toBeInTheDocument();
    expect(within(panel).queryByText(/\$620\.00 of \$700\.00/)).not.toBeInTheDocument();
  });

  it("breaks down only the period the range ends in", async () => {
    // A year of months would otherwise put seventy-two rows on a glance page,
    // per currency. The settled periods keep their one-line summary.
    stub(twoPeriods);
    renderOverview();
    const panel = await budgetPanel();
    await within(panel).findByText(/February 2026/);
    expect(within(panel).getByText(/March 2026/)).toBeInTheDocument();
    // One breakdown, not two.
    expect(within(panel).getAllByRole("link", { name: "Groceries" })).toHaveLength(1);
  });

  it("says when the carry was folded from as far back as it looks", async () => {
    // Once, however many currencies there are: it is one fold behind them all.
    stub(
      { ...report, rollover: { from: "2025-01-01", clipped: true } },
      {
        ...summary,
        currencies: [summary.currencies[0]!, { ...summary.currencies[0]!, currency: "EUR" }],
      },
    );
    renderOverview();
    await screen.findAllByRole("heading", { name: "Budget" });
    expect(await screen.findAllByText(/as far back as this looks/)).toHaveLength(1);
  });

  it("stays quiet when the carry reached the beginning", async () => {
    stub({ ...report, rollover: { from: "2026-01-01", clipped: false } });
    renderOverview();
    const panel = await budgetPanel();
    await within(panel).findByRole("link", { name: "Groceries" });
    expect(screen.queryByText(/as far back as this looks/)).not.toBeInTheDocument();
  });
});
