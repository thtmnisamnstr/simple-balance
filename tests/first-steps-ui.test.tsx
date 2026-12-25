// @vitest-environment jsdom

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { STARTER_CATEGORIES } from "../src/client/StarterCategories.js";
import recorded from "../src/client/example-ledger.json";
import { detectedCurrency, detectedTimezone } from "../src/client/locale.js";
import { formatMoney } from "../src/client/money.js";
import CategoriesPage from "../src/client/pages/CategoriesPage.js";
import DashboardPage from "../src/client/pages/DashboardPage.js";
import ExamplePage from "../src/client/pages/ExamplePage.js";
import { BrowserRouter, Route, Routes } from "../src/client/router.js";
import { TimezoneProvider } from "../src/client/timezone.js";

/**
 * The first screen: three ways on from a ledger with nothing in it, the example
 * that can never be mixed with somebody's own books, and the starter categories
 * offered once.
 */

type Call = { method: string; path: string; body: unknown };

/** A server holding accounts and categories, and what the pages asked it. */
function server({
  accounts = [],
  categories = [],
  plans = [],
  answered = false,
  chosen = true,
  refuse = {},
}: {
  accounts?: { name: string; archivedAt: string | null }[];
  categories?: string[];
  plans?: unknown[];
  answered?: boolean;
  /** Whether their timezone and currency are settled. */
  chosen?: boolean;
  /** An answer per category name, handed out once each. */
  refuse?: Record<string, { status: number; code: string }>;
} = {}) {
  const state = { accounts: [...accounts], categories: [...categories], answered };
  const refusals = { ...refuse };
  const calls: Call[] = [];
  const session = () => ({
    preferences: { defaultCurrency: "USD", chosen, starterCategoriesAnswered: state.answered },
  });
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input), window.location.origin);
      const method = init?.method ?? "GET";
      const body = init?.body ? JSON.parse(String(init.body)) : undefined;
      calls.push({ method, path: url.pathname, body });
      if (url.pathname === "/api/v1/session") return Response.json(session());
      if (url.pathname === "/api/v1/preferences") {
        state.answered = true;
        return Response.json(session().preferences);
      }
      if (url.pathname === "/api/v1/accounts") {
        if (method === "POST") state.accounts.push({ name: body.name, archivedAt: null });
        const all = url.searchParams.get("includeArchived") === "true";
        return Response.json(
          state.accounts
            .filter((account) => all || !account.archivedAt)
            .map((account) => ({ id: account.name, type: "checking", ...account })),
        );
      }
      if (/^\/api\/v1\/categories(\/summaries)?$/.test(url.pathname)) {
        if (method === "POST") {
          const refusal = refusals[body.name];
          if (refusal) {
            delete refusals[body.name];
            return Response.json(
              { error: { code: refusal.code, message: `Refused ${body.name}.` } },
              { status: refusal.status },
            );
          }
          if (state.categories.includes(body.name)) {
            return Response.json(
              { error: { code: "DUPLICATE", message: `${body.name} is here.` } },
              { status: 409 },
            );
          }
          state.categories.push(body.name);
        }
        return Response.json(
          state.categories.map((name) => ({
            id: name,
            name,
            kind: "expense",
            groupId: null,
            archivedAt: null,
            version: 1,
            transactionCount: 0,
            stagedTransactionCount: 0,
            totalCount: 0,
          })),
        );
      }
      if (url.pathname === "/api/v1/summary") {
        const open = state.accounts.filter((account) => !account.archivedAt);
        return Response.json({
          range: { start: null, end: null },
          asOf: "2026-03-31",
          includesArchived: false,
          currencies: open.length
            ? [
                {
                  currency: "USD",
                  balance: "0",
                  deposits: "0",
                  withdrawals: "0",
                  netCashFlow: "0",
                  accounts: open.map((account) => ({
                    id: account.name,
                    type: "checking",
                    balance: "0",
                    ...account,
                  })),
                  spendingByCategory: [],
                },
              ]
            : [],
        });
      }
      if (url.pathname === "/api/v1/budget-report") return Response.json({ periods: [] });
      if (url.pathname === "/api/v1/budget-plans") return Response.json(plans);
      return Response.json([]);
    }),
  );
  return { calls, state, session };
}

function show(path: string, { session }: Pick<ReturnType<typeof server>, "session">) {
  window.history.replaceState(null, "", path);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  // The shell reads the session and every page finds it in the cache.
  client.setQueryData(["session"], session());
  function Shell() {
    return (
      <TimezoneProvider timezone="UTC">
        <BrowserRouter>
          <Routes>
            <Route path="/" element={<DashboardPage defaultCurrency="USD" />} />
            <Route path="/categories" element={<CategoriesPage />} />
            <Route path="/example" element={<ExamplePage />} />
          </Routes>
        </BrowserRouter>
      </TimezoneProvider>
    );
  }
  client.setQueryDefaults(["session"], {
    queryFn: async () => (await fetch("/api/v1/session")).json(),
  });
  return render(
    <QueryClientProvider client={client}>
      <Shell />
    </QueryClientProvider>,
  );
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const offer = () => screen.queryByRole("heading", { name: "Start with a few categories?" });

describe("an Overview with nothing in it", () => {
  it("offers three ways on, and says nothing about budgets", async () => {
    show("/", server());
    const steps = await screen.findByRole("region", { name: "Three ways to start" });
    expect(within(steps).getAllByRole("listitem")).toHaveLength(3);
    expect(within(steps).getByRole("link", { name: "Go to Import/Export" })).toHaveAttribute(
      "href",
      "/import",
    );
    expect(within(steps).getByRole("button", { name: "New account" })).toBeEnabled();
    expect(within(steps).getByRole("link", { name: "See example" })).toHaveAttribute(
      "href",
      "/example",
    );
    expect(steps).toHaveTextContent("No bank login, ever");
    expect(document.body).not.toHaveTextContent(/budget/i);
    // Nothing to narrow, so nothing to narrow it with.
    expect(screen.queryByRole("group", { name: "Overview options" })).toBeNull();
  });

  it("does not start somebody over whose accounts are all archived", async () => {
    show("/", server({ accounts: [{ name: "Old", archivedAt: "2025-01-01T00:00:00Z" }] }));
    expect(
      await screen.findByRole("heading", { name: "No accounts in this view" }),
    ).toBeInTheDocument();
    expect(screen.queryByText("Three ways to start")).toBeNull();
    expect(screen.getByRole("group", { name: "Overview options" })).toBeInTheDocument();
  });

  it("opens an account on the spot and hands the keyboard to the answer", async () => {
    show("/", server());
    fireEvent.click(await screen.findByRole("button", { name: "New account" }));
    fireEvent.change(screen.getByLabelText(/Account name/), { target: { value: "Checking" } });
    fireEvent.click(screen.getByRole("button", { name: "Create account" }));
    const done = await screen.findByText(/Your account is open\./);
    await waitFor(() => expect(done.closest('[role="status"]')).toHaveFocus());
    expect(screen.queryByText("Three ways to start")).toBeNull();
    // Nobody has budgeted anything, so the Overview still does not bring it up.
    expect(screen.queryByRole("heading", { name: "Budget" })).toBeNull();
  });
});

describe("the starter categories", () => {
  const open = [{ name: "Checking", archivedAt: null }];

  it("ticks nothing, and makes only what was chosen", async () => {
    const app = server({ accounts: open });
    show("/", app);
    await screen.findByRole("heading", { name: "Start with a few categories?" });
    const boxes = STARTER_CATEGORIES.map(({ name }) => screen.getByRole("checkbox", { name }));
    for (const box of boxes) expect(box).not.toBeChecked();
    expect(screen.getByRole("button", { name: /Add chosen categories/ })).toBeDisabled();

    fireEvent.click(screen.getByRole("checkbox", { name: "Groceries" }));
    fireEvent.click(screen.getByRole("checkbox", { name: "Paycheck" }));
    fireEvent.click(screen.getByRole("button", { name: /Add chosen categories/ }));
    const done = await screen.findByText("2 categories added.");
    expect(done.closest('[role="status"]')).toHaveFocus();
    expect(app.calls.filter(({ method }) => method !== "GET")).toEqual([
      {
        method: "POST",
        path: "/api/v1/categories",
        body: { name: "Groceries", kind: "expense" },
      },
      { method: "POST", path: "/api/v1/categories", body: { name: "Paycheck", kind: "income" } },
      {
        method: "PUT",
        path: "/api/v1/preferences",
        body: { starterCategoriesAnswered: true },
      },
    ]);
  });

  it("offers the browser's region before the answer settles it as UTC and dollars", async () => {
    const app = server({ accounts: open, chosen: false });
    show("/", app);
    fireEvent.click(await screen.findByRole("button", { name: "No thanks" }));
    await screen.findByText(/Nothing was added\./);
    expect(app.calls.filter(({ method }) => method === "PUT").map(({ body }) => body)).toEqual([
      { timezone: detectedTimezone(), defaultCurrency: detectedCurrency(), ifUnchosen: true },
      { starterCategoriesAnswered: true },
    ]);
  });

  it("takes no for an answer, once", async () => {
    const app = server({ accounts: open });
    const first = show("/", app);
    fireEvent.click(await screen.findByRole("button", { name: "No thanks" }));
    expect(await screen.findByText(/Nothing was added\./)).toBeInTheDocument();
    expect(app.state.categories).toEqual([]);
    first.unmount();
    show("/categories", app);
    expect(await screen.findByText(/Add one above/)).toBeInTheDocument();
    expect(offer()).toBeNull();
  });

  it("says why it stopped, and finishes the rest when it is pressed again", async () => {
    const app = server({
      accounts: open,
      categories: [],
      refuse: { Housing: { status: 503, code: "UNAVAILABLE" } },
    });
    show("/categories", app);
    await screen.findByRole("heading", { name: "Start with a few categories?" });
    fireEvent.click(screen.getByRole("button", { name: "Choose all" }));
    fireEvent.click(screen.getByRole("button", { name: /Add chosen categories/ }));
    expect(await screen.findByText("Refused Housing.")).toBeInTheDocument();
    expect(app.state.answered).toBe(false);
    // What it already made is not a reason to withdraw the offer half-way.
    await screen.findByRole("checkbox", { name: "Select Groceries for merging" });
    expect(offer()).toBeInTheDocument();

    app.calls.length = 0;
    fireEvent.click(screen.getByRole("button", { name: /Add chosen categories/ }));
    expect(await screen.findByText("12 categories added.")).toBeInTheDocument();
    expect(app.state.answered).toBe(true);
  });

  it("takes one that is already here for what was asked", async () => {
    const app = server({
      accounts: open,
      refuse: { Travel: { status: 409, code: "DUPLICATE" } },
    });
    show("/", app);
    fireEvent.click(await screen.findByRole("checkbox", { name: "Travel" }));
    fireEvent.click(screen.getByRole("button", { name: /Add chosen categories/ }));
    expect(
      await screen.findByText("You already have the categories you chose, so nothing was added."),
    ).toBeInTheDocument();
    expect(app.state.answered).toBe(true);
  });

  it("is not offered to somebody who has a category, or who has answered", async () => {
    for (const has of [{ categories: ["Rent"] }, { answered: true }]) {
      const app = server({ accounts: open, ...has });
      const page = show("/", app);
      await screen.findByRole("heading", { name: "Spending by category" });
      await waitFor(() => expect(app.calls.length).toBeGreaterThan(3));
      expect(offer()).toBeNull();
      page.unmount();
    }
  });
});

describe("the example ledger", () => {
  it("asks the server for nothing and offers nothing to press", () => {
    const { calls, session } = server();
    show("/example", { session });
    expect(screen.getByRole("heading", { name: "Example ledger" })).toBeInTheDocument();
    expect(calls).toEqual([]);
    const main = document.body;
    expect(within(main).queryAllByRole("button")).toEqual([]);
    expect(within(main).queryAllByRole("textbox")).toEqual([]);
    // The one link is the way back.
    expect(
      within(main)
        .getAllByRole("link")
        .map((link) => link.textContent?.trim()),
    ).toEqual(["Overview"]);
    expect(main).not.toHaveTextContent(/budget/i);
  });

  it("records no day that some months do not have", () => {
    const days = [...recorded.transactions, ...recorded.waiting].map(({ day }) => day);
    expect(Math.min(...days)).toBeGreaterThanOrEqual(1);
    expect(Math.max(...days)).toBeLessThanOrEqual(28);
  });

  it("shows every recorded row, in the month that just ended", () => {
    vi.useFakeTimers({ now: new Date("2027-03-01T09:00:00Z") });
    try {
      show("/example", server());
      const waiting = screen.getByRole("region", { name: /waiting to be checked/i });
      const latest = screen.getByRole("region", { name: "Example transactions" });
      expect(within(waiting).getAllByRole("row")).toHaveLength(recorded.waiting.length + 1);
      expect(within(latest).getAllByRole("row")).toHaveLength(recorded.transactions.length + 1);
      expect(within(latest).getAllByText("Feb 28, 2027").length).toBeGreaterThan(0);
      for (const { balance, currency } of recorded.currencies) {
        expect(
          screen.getByRole("heading", { name: `${formatMoney(balance, currency)} total` }),
        ).toBeInTheDocument();
      }
    } finally {
      vi.useRealTimers();
    }
  });
});
