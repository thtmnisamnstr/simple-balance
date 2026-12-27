// @vitest-environment jsdom

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { BudgetSuggestion, BudgetSuggestions } from "../src/client/api.js";
import BudgetSetUpPage from "../src/client/pages/BudgetSetUpPage.js";
import { BrowserRouter } from "../src/client/router.js";
import { TimezoneProvider } from "../src/client/timezone.js";
import type { MonthStarts } from "../src/shared/periods.js";

const groceries = "11111111-1111-4111-8111-111111111111";
const insurance = "22222222-2222-4222-8222-222222222222";
const rent = "33333333-3333-4333-8333-333333333333";
const hobbies = "44444444-4444-4444-8444-444444444444";

const suggestion = (over: Partial<BudgetSuggestion>): BudgetSuggestion => ({
  categoryId: groceries,
  category: "Groceries",
  currency: "USD",
  average: "412.5",
  highest: {
    amount: "655",
    periodStart: "2026-12-01",
    start: "2026-12-01",
    end: "2026-12-31",
  },
  monthsWithSpending: 12,
  monthly: { amount: "412.5" },
  fund: null,
  budgets: [],
  coveredBy: null,
  ...over,
});

const history = (over: Partial<BudgetSuggestions> = {}): BudgetSuggestions => ({
  months: 12,
  start: "2026-01-01",
  end: "2026-12-31",
  startsIn: { periodStart: "2027-01-01", start: "2027-01-01", end: "2027-01-31" },
  firstMonthEnds: null,
  suggestions: [
    suggestion({
      categoryId: rent,
      category: "Rent",
      average: "1900",
      budgets: [{ id: "rent-plan", periodUnit: "month", activeFrom: "2026-01-01" }],
    }),
    suggestion({}),
    suggestion({
      categoryId: insurance,
      category: "Insurance",
      average: "125",
      highest: {
        amount: "750",
        periodStart: "2026-08-01",
        start: "2026-08-01",
        end: "2026-08-31",
      },
      monthsWithSpending: 2,
      monthly: { amount: "125" },
      fund: {
        activeFrom: "2027-01-01",
        targetAmount: "750",
        targetDate: "2027-02-14",
        targetRepeatMonths: 6,
      },
    }),
  ],
  uncategorized: [],
  ...over,
});

type Write = { path: string; body: { budgets: object[]; idempotencyKey: string } };

function serve(
  data: BudgetSuggestions,
  write?: (sent: Write) => Response | Promise<Response>,
  client = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  }),
  monthStarts?: MonthStarts,
) {
  const writes: Write[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const { pathname } = new URL(String(input), window.location.origin);
      if ((init?.method ?? "GET") === "GET") return Response.json(data);
      const sent = { path: pathname, body: JSON.parse(String(init!.body)) };
      writes.push(sent);
      return (await write?.(sent)) ?? Response.json({ budgets: sent.body.budgets });
    }),
  );
  window.history.replaceState(null, "", "/budgets/set-up");
  render(
    <QueryClientProvider client={client}>
      <TimezoneProvider timezone="UTC" monthStarts={monthStarts}>
        <BrowserRouter>
          <BudgetSetUpPage />
        </BrowserRouter>
      </TimezoneProvider>
    </QueryClientProvider>,
  );
  return writes;
}

const rowFor = (category: string) =>
  within(screen.getByRole("rowheader", { name: new RegExp(`^${category}`) }).closest("tr")!);
const choose = (category: string) =>
  fireEvent.click(screen.getByRole("checkbox", { name: `Set a budget for ${category}, USD` }));

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  window.history.replaceState(null, "", "/");
});

describe("setting budgets from what was spent", () => {
  it("chooses nothing and writes nothing until it is asked to", async () => {
    const writes = serve(history());
    await screen.findByRole("table");
    for (const box of screen.getAllByRole("checkbox")) expect(box).not.toBeChecked();
    expect(screen.getByRole("button", { name: "Save budgets" })).toBeDisabled();
    expect(screen.getByText("Check at least one category first.")).toBeInTheDocument();
    expect(writes).toEqual([]);
  });

  it("puts the average, the highest month and how often side by side, and says what an average hides", async () => {
    serve(history());
    await screen.findByRole("table");
    const cells = rowFor("Groceries").getAllByRole("cell");
    expect(cells.map((cell) => cell.textContent)).toEqual([
      "",
      "$412.50",
      "$655.00 in December 2026",
      "12 of 12",
      "Every month",
      "",
    ]);
    expect(
      screen.getByText(
        /your last 12 finished months, January 2026 to December 2026\. A month with nothing spent counts as zero, .* One large purchase raises an average too/,
      ),
    ).toHaveTextContent(/Each budget starts in January 2027\.$/);
  });

  it("offers saving up first for a bill that comes a few times a year, and either way", async () => {
    const writes = serve(history());
    await screen.findByRole("table");
    const row = rowFor("Insurance");
    const way = row.getByRole("combobox", { name: "How to budget for Insurance, USD" });
    expect(way).toHaveValue("fund");
    expect(row.getByRole("textbox", { name: "Save up for Insurance (USD)" })).toHaveValue("750.00");
    expect(row.getByRole("textbox")).toHaveAccessibleDescription(
      "By Feb 14, 2027, and every 6 months after.",
    );
    fireEvent.change(way, { target: { value: "monthly" } });
    expect(row.getByRole("textbox", { name: "Every month for Insurance (USD)" })).toHaveValue(
      "125.00",
    );
    // Deciding how is deciding to.
    expect(row.getByRole("checkbox")).toBeChecked();
    fireEvent.change(way, { target: { value: "fund" } });
    fireEvent.click(screen.getByRole("button", { name: "Save 1 budget" }));
    await waitFor(() => expect(writes).toHaveLength(1));
    expect(writes[0]).toMatchObject({
      path: "/api/v1/budget-plans:bulkCreate",
      body: {
        budgets: [
          {
            categoryId: insurance,
            currency: "USD",
            periodUnit: "month",
            activeFrom: "2027-01-01",
            amount: "0",
            rollover: true,
            targetAmount: "750.00",
            targetDate: "2027-02-14",
            targetRepeatMonths: 6,
          },
        ],
      },
    });
  });

  it("starts a fund the month after when this month's bill is paid, and says so", async () => {
    const paid = history();
    paid.suggestions[2]!.fund = {
      activeFrom: "2027-02-01",
      targetAmount: "750",
      targetDate: "2027-07-09",
      targetRepeatMonths: 6,
    };
    const writes = serve(paid);
    await screen.findByRole("table");
    expect(rowFor("Insurance").getByRole("textbox")).toHaveAccessibleDescription(
      "By Jul 9, 2027, and every 6 months after. Starts in February 2027.",
    );
    expect(screen.getByText(/your last 12 finished months/)).toHaveTextContent(
      /Each budget starts in January 2027, unless its own line says another month\.$/,
    );
    choose("Groceries");
    choose("Insurance");
    fireEvent.click(screen.getByRole("button", { name: "Save 2 budgets" }));
    expect(
      await screen.findByText(/2 budgets set, from January 2027 and February 2027\./),
    ).toBeInTheDocument();
    expect(writes[0]!.body.budgets).toMatchObject([
      { categoryId: groceries, activeFrom: "2027-01-01" },
      { categoryId: insurance, activeFrom: "2027-02-01" },
    ]);
  });

  it("sends every one that was chosen in one request, with the amount somebody typed", async () => {
    const writes = serve(history());
    await screen.findByRole("table");
    fireEvent.change(rowFor("Groceries").getByRole("textbox"), { target: { value: "450" } });
    choose("Insurance");
    fireEvent.click(screen.getByRole("button", { name: "Save 2 budgets" }));
    expect(await screen.findByText(/2 budgets set, from January 2027\./)).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "See them on Budgets" })).toHaveAttribute(
      "href",
      "/budgets",
    );
    expect(writes).toHaveLength(1);
    expect(writes[0]!.body.budgets).toHaveLength(2);
    expect(writes[0]!.body.budgets[0]).toEqual({
      categoryId: groceries,
      currency: "USD",
      periodUnit: "month",
      activeFrom: "2027-01-01",
      amount: "450",
    });
  });

  it("leaves Budgets nothing to say there are none by, once there are some", async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const read = ["budgets", "plans"];
    client.setQueryData(read, []);
    serve(history(), undefined, client);
    await screen.findByRole("table");
    choose("Insurance");
    expect(client.getQueryData(read)).toEqual([]);
    fireEvent.click(screen.getByRole("button", { name: "Save 1 budget" }));
    await screen.findByText(/1 budget set, from/);
    expect(client.getQueryData(read)).toBeUndefined();
  });

  it("sends a second press after a lost answer under the key of the first", async () => {
    let lost = true;
    const writes = serve(history(), () => {
      if (!lost) return Response.json({ budgets: [{}] });
      lost = false;
      return Promise.reject(new TypeError("Failed to fetch"));
    });
    await screen.findByRole("table");
    choose("Groceries");
    fireEvent.click(screen.getByRole("button", { name: "Save 1 budget" }));
    await screen.findByRole("alert");
    fireEvent.click(screen.getByRole("button", { name: "Save 1 budget" }));
    await waitFor(() => expect(writes).toHaveLength(2));
    expect(writes[1]!.body).toEqual(writes[0]!.body);
  });

  it("says which one was refused, on the page and on its row, and keeps what was chosen", async () => {
    serve(history(), () =>
      Response.json(
        {
          error: {
            code: "CONFLICT",
            message: "Nothing was saved, because of budget 2 of 2. There is one here already.",
            details: { index: 1 },
          },
        },
        { status: 409 },
      ),
    );
    await screen.findByRole("table");
    choose("Groceries");
    choose("Insurance");
    fireEvent.click(screen.getByRole("button", { name: "Save 2 budgets" }));
    expect(await screen.findByText(/That one is Insurance, USD\./)).toHaveTextContent(
      /^Nothing was saved/,
    );
    expect(rowFor("Insurance").getByText(/There is one here already/)).toBeInTheDocument();
    expect(rowFor("Groceries").queryByText(/There is one here already/)).toBeNull();
    expect(rowFor("Insurance").getByRole("checkbox")).toBeChecked();
  });

  it("offers nothing for what has a budget, and puts it under what has none", async () => {
    serve(history());
    await screen.findByRole("table");
    const names = screen.getAllByRole("rowheader").map((name) => name.textContent);
    expect(names).toEqual(["Groceries", "Insurance", "Rent Has a budget"]);
    const row = rowFor("Rent");
    expect(row.queryByRole("checkbox")).toBeNull();
    expect(row.queryByRole("textbox")).toBeNull();
    expect(row.getByText("Budgeted already: every month from January 2026.")).toBeInTheDocument();
  });

  it("does not choose at once what a group's budget counts already", async () => {
    serve(
      history({
        suggestions: [
          suggestion({}),
          suggestion({ categoryId: insurance, category: "Insurance" }),
          suggestion({
            categoryId: hobbies,
            category: "Hobbies",
            coveredBy: { groupId: "group", name: "Lifestyle" },
          }),
        ],
      }),
    );
    fireEvent.click(
      await screen.findByRole("checkbox", { name: "Choose the 2 that no budget counts yet" }),
    );
    expect(rowFor("Hobbies").getByRole("checkbox")).not.toBeChecked();
    expect(
      rowFor("Hobbies").getByText("The budget of the group Lifestyle counts it already."),
    ).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Save 2 budgets" })).toBeEnabled();
  });

  it("has a table for each currency, and says what no budget can be about yet", async () => {
    serve(
      history({
        suggestions: [suggestion({}), suggestion({ currency: "EUR", average: "50" })],
        uncategorized: [{ currency: "USD", average: "81.25" }],
      }),
    );
    expect(await screen.findAllByRole("table")).toHaveLength(2);
    expect(screen.getByRole("link", { name: /^\$81\.25 a month/ }).getAttribute("href")).toMatch(
      /start=2026-01-01/,
    );
  });
});

describe("somebody whose months start on the 25th", () => {
  const own: MonthStarts = [{ firstMonth: "2020-01-01", day: 25 }];
  const december = { periodStart: "2026-12-01", start: "2026-11-25", end: "2026-12-24" };
  const paidOnThe25th = (over: Partial<BudgetSuggestions> = {}) =>
    history({
      start: "2025-12-25",
      end: "2026-12-24",
      startsIn: { periodStart: "2027-01-01", start: "2026-12-25", end: "2027-01-24" },
      suggestions: [
        suggestion({ highest: { amount: "655", ...december } }),
        suggestion({
          categoryId: rent,
          category: "Rent",
          budgets: [{ id: "rent-plan", periodUnit: "month", activeFrom: "2026-01-01" }],
        }),
      ],
      ...over,
    });

  it("is told their months by the days in them, and sends the one it starts in", async () => {
    const writes = serve(paidOnThe25th(), undefined, undefined, own);
    await screen.findByRole("table");
    expect(
      screen.getByText(/your last 12 finished months, Dec 25, 2025 to Dec 24, 2026\./),
    ).toHaveTextContent(/Each budget starts in the month of Dec 25, 2026 – Jan 24, 2027\.$/);
    expect(
      rowFor("Groceries").getByText((_, cell) =>
        /^\$[\d.,]+ in Nov 25 – Dec 24, 2026$/.test(cell?.textContent ?? ""),
      ),
    ).toBeInTheDocument();
    expect(
      rowFor("Rent").getByText("Budgeted already: every month from Dec 25, 2025."),
    ).toBeInTheDocument();
    choose("Groceries");
    fireEvent.click(screen.getByRole("button", { name: "Save 1 budget" }));
    expect(await screen.findByText(/1 budget set, from Dec 25, 2026\./)).toBeInTheDocument();
    expect(writes[0]!.body.budgets).toEqual([
      expect.objectContaining({ categoryId: groceries, activeFrom: "2027-01-01" }),
    ]);
  });

  it("is told of one finished month by its days, where nothing in it was filed", async () => {
    serve(
      paidOnThe25th({ months: 1, start: "2026-11-25", suggestions: [] }),
      undefined,
      undefined,
      own,
    );
    expect(
      await screen.findByText(
        /Nothing in your one finished month, Nov 25 – Dec 24, 2026 was filed under one/,
      ),
    ).toBeInTheDocument();
  });
});

describe("a ledger with nothing to go by", () => {
  it("says when the first month ends, and that one can be set without waiting", async () => {
    serve(
      history({ months: 0, start: null, end: null, firstMonthEnds: "2027-01-31", suggestions: [] }),
    );
    expect(await screen.findByRole("heading", { name: "No month has finished yet" })).toBeVisible();
    expect(screen.getByText(/your first one ends on Jan 31, 2027/)).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Set budgets yourself" })).toHaveAttribute(
      "href",
      "/budgets",
    );
  });

  it("says to add something where there is nothing at all", async () => {
    serve(history({ months: 0, start: null, end: null, suggestions: [] }));
    expect(await screen.findByRole("heading", { name: "Nothing to go by yet" })).toBeVisible();
  });

  it("says what to do about spending that is all filed under nothing", async () => {
    serve(history({ suggestions: [], uncategorized: [{ currency: "USD", average: "300" }] }));
    expect(
      await screen.findByRole("heading", { name: "No spending is filed under a category" }),
    ).toBeVisible();
    expect(screen.getByRole("link", { name: /^\$300\.00 a month/ })).toBeInTheDocument();
  });

  it("says it did not load, and not that there is nothing", async () => {
    vi.stubGlobal("fetch", vi.fn());
    const failing = history();
    serve(failing);
    cleanup();
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        Response.json({ error: { code: "INTERNAL", message: "It broke." } }, { status: 500 }),
      ),
    );
    render(
      <QueryClientProvider
        client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
      >
        <BrowserRouter>
          <BudgetSetUpPage />
        </BrowserRouter>
      </QueryClientProvider>,
    );
    expect(await screen.findByRole("alert")).toHaveTextContent("It broke.");
    expect(screen.queryByRole("heading", { level: 2 })).toBeNull();
  });
});
