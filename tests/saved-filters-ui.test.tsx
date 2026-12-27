// @vitest-environment jsdom

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Report, SavedFilter } from "../src/client/api.js";
import ReportsPage from "../src/client/pages/ReportsPage.js";
import TransactionsPage from "../src/client/pages/TransactionsPage.js";
import { BrowserRouter, Link, Route, Routes } from "../src/client/router.js";
import { useSearchAsRead } from "../src/client/SavedFilters.js";
import { TimezoneProvider } from "../src/client/timezone.js";
import { rangeForPresetOn } from "../src/shared/date-presets.js";
import { savedFilterSchemas, type SavedFilterFields } from "../src/shared/domain.js";
import { CALENDAR_MONTHS, type MonthStarts } from "../src/shared/periods.js";
import { todayIn } from "../src/shared/recurrence-dates.js";

/**
 * Filters saved by name and opened from an address, on Transactions and on
 * Reports, against a server that keeps them the way the real one does.
 */
const CHECKING = "11111111-1111-4111-8111-111111111111";
const SAVINGS = "22222222-2222-4222-8222-222222222222";
const accounts = [
  { id: CHECKING, name: "Checking", type: "checking", currency: "USD", archivedAt: null },
  { id: SAVINGS, name: "Savings", type: "savings", currency: "USD", archivedAt: null },
];

let kept: SavedFilter[] = [];
let sent: { method: string; path: string; body: Record<string, unknown> }[] = [];
let refuse: string | null = null;
let down = false;

/** What the sidebar, which is around the page and not on it, reads the address as. */
function AsRead() {
  return <output aria-label="As read">{useSearchAsRead()}</output>;
}

const filter = (of: Partial<SavedFilter> & { filters: SavedFilterFields }): SavedFilter => ({
  id: "f1",
  page: "transactions",
  name: "Mine",
  range: { start: null, end: null },
  missing: { accountIds: [], tagIds: [] },
  version: 1,
  ...of,
});

const report = (name: string): Report => ({
  report: name as Report["report"],
  range: { start: "2026-01-01", end: "2026-03-31" },
  asOf: "2026-03-31",
  bucket: "none",
  accumulation: "change",
  includesArchived: false,
  buckets: [{ start: "2026-01-01", end: "2026-03-31" }],
  currencies: [
    {
      currency: "USD",
      rows: [
        {
          key: "expense:uncategorized",
          label: "Uncategorized",
          kind: "expense",
          archived: false,
          values: ["1.00"],
          total: "1.00",
        },
      ],
      totals: ["1.00"],
    },
  ],
});

function answer(url: URL, init: RequestInit | undefined): Response {
  const method = init?.method ?? "GET";
  const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
  if (url.pathname.startsWith("/api/v1/saved-filters")) {
    if (method === "GET") {
      if (down) return Response.json({ error: { message: "Down for now" } }, { status: 500 });
      const page = url.searchParams.get("page");
      return Response.json({ items: kept.filter((one) => one.page === page), nextCursor: null });
    }
    sent.push({ method, path: url.pathname, body });
    if (refuse) {
      return Response.json({ error: { code: "DUPLICATE", message: refuse } }, { status: 409 });
    }
    if (method === "POST") {
      const page = body.page as SavedFilter["page"];
      const made = filter({
        id: `f${kept.length + 1}`,
        page,
        name: String(body.name),
        filters: savedFilterSchemas[page].parse(body.filters),
      });
      kept = [...kept, made];
      return Response.json(made, { status: 201 });
    }
    const id = url.pathname.split("/").at(-1);
    const held = kept.find((one) => one.id === id)!;
    if (method === "DELETE") {
      kept = kept.filter((one) => one.id !== id);
      return Response.json({ id, deleted: true });
    }
    const changed = {
      ...held,
      ...(body.name ? { name: String(body.name) } : {}),
      ...(body.filters ? { filters: savedFilterSchemas[held.page].parse(body.filters) } : {}),
      version: held.version + 1,
    };
    kept = kept.map((one) => (one.id === id ? changed : one));
    return Response.json(changed);
  }
  const [, name] = /^\/api\/v1\/reports\/([\w-]+)$/.exec(url.pathname) ?? [];
  if (name) return Response.json(report(name));
  if (url.pathname === "/api/v1/accounts") return Response.json(accounts);
  if (url.pathname === "/api/v1/transactions") {
    return Response.json({
      items: [],
      nextCursor: null,
      cursorAvailable: true,
      page: 1,
      pageSize: 50,
      totalCount: 0,
      totalPages: 1,
    });
  }
  return Response.json([]);
}

function open(path: string, monthStarts?: MonthStarts) {
  window.history.replaceState(null, "", path);
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) =>
      answer(new URL(String(input), window.location.origin), init),
    ),
  );
  render(
    <QueryClientProvider
      client={
        new QueryClient({
          defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
        })
      }
    >
      <TimezoneProvider timezone="UTC" monthStarts={monthStarts}>
        <BrowserRouter>
          <Routes>
            <Route path="/transactions" element={<TransactionsPage />} />
            <Route path="/reports" element={<ReportsPage />} />
            <Route path="/reports/:report" element={<ReportsPage />} />
          </Routes>
          <Link to="/transactions">Every transaction</Link>
          <AsRead />
        </BrowserRouter>
      </TimezoneProvider>
    </QueryClientProvider>,
  );
}

/** What each read of a list or a report asked for, oldest first. */
const asked = (path: string) =>
  (globalThis.fetch as ReturnType<typeof vi.fn>).mock.calls
    .map(([input]) => new URL(String(input), window.location.origin))
    .filter((url) => url.pathname === path)
    .map((url) => Object.fromEntries(url.searchParams));
const address = () => Object.fromEntries(new URLSearchParams(window.location.search));
const menu = () => screen.getByRole("button", { name: /^Saved filters/ });
const choose = (item: string) => {
  fireEvent.click(menu());
  fireEvent.click(screen.getByRole("button", { name: item }));
};
async function nameIt(name: string, submit: string) {
  const dialog = await screen.findByRole("dialog");
  fireEvent.change(within(dialog).getByLabelText("Name"), { target: { value: name } });
  fireEvent.click(within(dialog).getByRole("button", { name: submit }));
}

beforeEach(() => {
  kept = [];
  sent = [];
  refuse = null;
  down = false;
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  window.history.replaceState(null, "", "/");
});

const today = todayIn("UTC");

describe("saving what a page is narrowed to", () => {
  it("keeps every control the register has, and leaves the search out of the address", async () => {
    open("/transactions?preset=year-to-date");
    fireEvent.change(await screen.findByPlaceholderText(/^Search payee/), {
      target: { value: " Jane Doe " },
    });
    fireEvent.change(screen.getByLabelText("Filter by type"), { target: { value: "withdrawal" } });
    fireEvent.click(screen.getByRole("checkbox", { name: "Show deleted" }));
    fireEvent.click(screen.getByRole("button", { name: /^Filter by account/ }));
    fireEvent.click(await screen.findByRole("checkbox", { name: "Savings" }));
    choose("Save as a new filter");
    await nameIt("Paid to Jane", "Save filter");

    expect(await screen.findByText("Saved as “Paid to Jane”.")).toBeInTheDocument();
    expect(sent).toEqual([
      {
        method: "POST",
        path: "/api/v1/saved-filters",
        body: {
          page: "transactions",
          name: "Paid to Jane",
          filters: {
            preset: "year-to-date",
            search: "Jane Doe",
            type: "withdrawal",
            accountIds: [SAVINGS],
            includeDeleted: true,
          },
        },
      },
    ]);
    // Opened by its id alone from here on, with every control where it was.
    expect(address()).toEqual({ view: "f1" });
    expect(menu()).toHaveTextContent(/^Paid to Jane$/);
    expect(screen.getByPlaceholderText(/^Search payee/)).toHaveValue("Jane Doe");
    expect(screen.getByRole("checkbox", { name: "Show deleted" })).toBeChecked();
  });

  it("keeps the report, its grouping and its comparison", async () => {
    open(`/reports/categories?preset=last-year&accounts=${CHECKING}&bucket=quarter&compare=1`);
    await screen.findByRole("rowheader", { name: /^Uncategorized/ });
    choose("Save as a new filter");
    await nameIt("Last year", "Save filter");
    await screen.findByText("Saved as “Last year”.");
    expect(sent[0]!.body.filters).toEqual({
      report: "categories",
      preset: "last-year",
      accountIds: [CHECKING],
      bucket: "quarter",
      compare: "previous-year",
    });
    expect(window.location.pathname).toBe("/reports/categories");
    expect(address()).toEqual({ view: "f1" });
  });

  it.each(["/transactions", "/reports/categories"])(
    "keeps a range by its name on %s, whichever day the months in it start on",
    async (page) => {
      open(`${page}?preset=last-month`, [{ firstMonth: "2020-01-01", day: 25 }]);
      await screen.findByRole("button", { name: /^Saved filters/ });
      choose("Save as a new filter");
      await nameIt("Last month", "Save filter");
      await screen.findByText("Saved as “Last month”.");
      expect(sent[0]!.body.filters).toMatchObject({ preset: "last-month" });
      expect(sent[0]!.body.filters).not.toHaveProperty("start");
    },
  );

  it("says in the dialog why a name was refused, and keeps the dialog", async () => {
    refuse = "A filter called Mine already exists.";
    open("/transactions");
    await screen.findByPlaceholderText(/^Search payee/);
    choose("Save as a new filter");
    await nameIt("mine", "Save filter");
    const dialog = screen.getByRole("dialog");
    expect(await within(dialog).findByText(/already exists/)).toBeInTheDocument();
    expect(within(dialog).getByLabelText("Name")).toHaveValue("mine");
  });
});

describe("opening a saved filter", () => {
  it("reads the page as the filter says it, and leaves the address at its id", async () => {
    kept = [
      filter({
        filters: {
          preset: "this-month",
          search: "Rent",
          type: "withdrawal",
          accountIds: [CHECKING, SAVINGS],
          sort: "amount",
          direction: "asc",
        },
      }),
    ];
    open("/transactions?view=f1");
    expect(await screen.findByPlaceholderText(/^Search payee/)).toHaveValue("Rent");
    // Nothing was asked for before the filter was known, so the whole ledger
    // was never drawn under a filter's name.
    await waitFor(() => expect(asked("/api/v1/transactions").length).toBeGreaterThan(0));
    expect(asked("/api/v1/transactions")).toEqual([
      {
        ...rangeForPresetOn("this-month", today, CALENDAR_MONTHS),
        search: "Rent",
        type: "withdrawal",
        accountIds: `${CHECKING},${SAVINGS}`,
        page: "1",
        sort: "amount",
        direction: "asc",
      },
    ]);
    expect(address()).toEqual({ view: "f1" });
    expect(menu()).toHaveTextContent(/^Mine$/);
  });

  it("writes the address out once a control moves, and offers to keep the change", async () => {
    kept = [
      filter({
        page: "reports",
        filters: { report: "categories", preset: "this-month", accountIds: [CHECKING] },
      }),
    ];
    open("/reports/categories?view=f1");
    await screen.findByRole("rowheader", { name: /^Uncategorized/ });
    fireEvent.click(menu());
    expect(screen.queryByRole("button", { name: "Save changes" })).toBeNull();
    fireEvent.click(menu());

    fireEvent.change(screen.getByLabelText("Group by"), { target: { value: "month" } });
    await waitFor(() =>
      expect(address()).toEqual({
        view: "f1",
        preset: "this-month",
        accounts: CHECKING,
        bucket: "month",
      }),
    );
    expect(menu()).toHaveTextContent("Mine (changed)");
    choose("Save changes");
    expect(await screen.findByText("“Mine” now opens what is on this page.")).toBeInTheDocument();
    expect(sent.at(-1)).toMatchObject({
      method: "PUT",
      path: "/api/v1/saved-filters/f1",
      body: {
        expectedVersion: 1,
        filters: {
          report: "categories",
          preset: "this-month",
          accountIds: [CHECKING],
          bucket: "month",
        },
      },
    });
    expect(address()).toEqual({ view: "f1" });
    expect(menu()).toHaveTextContent(/^Mine$/);
  });

  /** A bookmark says one report and the filter has since been moved to another. */
  it("goes to the report the filter is on", async () => {
    kept = [filter({ page: "reports", filters: { report: "tags", preset: "all-time" } })];
    open("/reports/net-worth?view=f1");
    await screen.findByRole("heading", { name: "Tags" });
    expect(window.location.pathname).toBe("/reports/tags");
    expect(asked("/api/v1/reports/net-worth")).toEqual([]);
  });

  /** From there the filter is what the tab was opened from, and not what it shows. */
  it("lets somebody look at another report under the same choices", async () => {
    kept = [
      filter({
        page: "reports",
        filters: { report: "categories", preset: "all-time", accountIds: [CHECKING] },
      }),
    ];
    open("/reports/categories?view=f1");
    await screen.findByRole("rowheader", { name: /^Uncategorized/ });
    fireEvent.click(screen.getByRole("link", { name: "Income and expenses" }));
    await screen.findByRole("heading", { name: "Income and expenses" });
    await waitFor(() =>
      expect(asked("/api/v1/reports/income-expense")).toEqual([{ accountIds: CHECKING }]),
    );
    expect(menu()).toHaveTextContent("Mine (changed)");
  });

  it("puts every control back when the filter is left for the whole list", async () => {
    kept = [
      filter({
        filters: {
          preset: "all-time",
          search: "Rent",
          includeDeleted: true,
          sort: "amount",
          direction: "asc",
        },
      }),
    ];
    open("/transactions?view=f1");
    expect(await screen.findByPlaceholderText(/^Search payee/)).toHaveValue("Rent");
    fireEvent.click(screen.getByRole("link", { name: "Every transaction" }));
    await waitFor(() => expect(screen.getByPlaceholderText(/^Search payee/)).toHaveValue(""));
    expect(screen.getByRole("checkbox", { name: "Show deleted" })).not.toBeChecked();
    expect(menu()).toHaveTextContent(/^Saved filters$/);
    await waitFor(() => {
      const last = asked("/api/v1/transactions").at(-1);
      expect(last).toMatchObject({ sort: "date", direction: "desc" });
      expect(last).not.toHaveProperty("search");
    });
  });

  it("names what it names that is gone, and what to do about it", async () => {
    kept = [
      filter({
        filters: { preset: "all-time", accountIds: ["gone"] },
        missing: { accountIds: ["gone"], tagIds: ["t1", "t2"] },
      }),
    ];
    open("/transactions?view=f1");
    expect(
      await screen.findByText(/“Mine” still names one deleted account and two deleted tags/),
    ).toBeInTheDocument();
    // Still narrowed by it: without the account the list would be every entry.
    await waitFor(() =>
      expect(asked("/api/v1/transactions")[0]).toMatchObject({ accountId: "gone" }),
    );

    // The box goes with the account it was for, and focus would go with it.
    const trigger = screen.getByRole("button", { name: /^Filter by account/ });
    fireEvent.click(trigger);
    fireEvent.click(await screen.findByRole("checkbox", { name: "A deleted account" }));
    expect(trigger).toHaveFocus();
    expect(trigger).toHaveTextContent("All accounts");
  });

  it("does not say to untick an account where there is one to choose", async () => {
    kept = [
      filter({
        page: "reports",
        filters: { report: "account-statement", preset: "all-time", accountIds: ["gone"] },
        missing: { accountIds: ["gone"], tagIds: [] },
      }),
    ];
    open("/reports/account-statement?view=f1");
    expect(
      await screen.findByText(
        "“Mine” still names one deleted account. Choose another account, then choose Save changes under Saved filters.",
      ),
    ).toBeInTheDocument();
  });

  /**
   * The menu read the filters for itself, and mounting it after a read that had
   * failed read them again, which put the page back to waiting and took the
   * menu down. It went round for as long as the tab was open.
   */
  it.each(["/transactions", "/reports/categories"])(
    "says so once when the filters cannot be read, on %s",
    async (path) => {
      down = true;
      open(`${path}?view=f1`);
      expect(await screen.findByText(/saved filters did not load/i)).toBeInTheDocument();
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(asked("/api/v1/saved-filters")).toHaveLength(1);
      expect(menu()).toBeInTheDocument();
    },
  );

  it("is read by the links around the page as the range it shows", async () => {
    kept = [filter({ filters: { preset: "last-month", accountIds: [CHECKING] } })];
    open("/transactions?view=f1");
    await screen.findByPlaceholderText(/^Search payee/);
    const read = new URLSearchParams(screen.getByLabelText("As read").textContent);
    expect(read.get("preset")).toBe("last-month");
    expect(window.location.search).toBe("?view=f1");
  });

  it("says when the filter itself has been deleted", async () => {
    open("/transactions?view=f9");
    expect(await screen.findByText(/That saved filter has been deleted/)).toBeInTheDocument();
  });
});

describe("keeping saved filters", () => {
  it("renames one without touching what it holds", async () => {
    kept = [filter({ filters: { preset: "all-time", search: "Rent" } })];
    open("/transactions?view=f1");
    await screen.findByPlaceholderText(/^Search payee/);
    choose("Rename “Mine”");
    const dialog = await screen.findByRole("dialog", { name: "Rename this filter" });
    expect(within(dialog).getByLabelText("Name")).toHaveValue("Mine");
    await nameIt("Rent paid", "Rename filter");
    expect(await screen.findByText("“Mine” is now “Rent paid”.")).toBeInTheDocument();
    expect(sent.at(-1)!.body).toEqual({ name: "Rent paid", expectedVersion: 1 });
    expect(menu()).toHaveTextContent(/^Rent paid$/);
  });

  it("asks before deleting one, then shows the page without it", async () => {
    kept = [filter({ filters: { preset: "all-time", search: "Rent" } })];
    open("/transactions?view=f1");
    await screen.findByPlaceholderText(/^Search payee/);
    choose("Delete “Mine”");
    const dialog = await screen.findByRole("dialog", { name: "Delete this filter?" });
    expect(sent).toEqual([]);
    fireEvent.click(within(dialog).getByRole("button", { name: "Delete filter" }));
    const said = await screen.findByText("“Mine” deleted. Nothing it showed has changed.");
    expect(sent).toEqual([
      { method: "DELETE", path: "/api/v1/saved-filters/f1", body: { expectedVersion: 1 } },
    ]);
    expect(address()).toEqual({});
    expect(screen.getByPlaceholderText(/^Search payee/)).toHaveValue("");
    await waitFor(() => expect(said.closest('[tabindex="-1"]')).toHaveFocus());
    // The search box settles a moment after the list has gone back to every
    // entry, and what drops a selection then dropped this sentence with it.
    await waitFor(() => expect(asked("/api/v1/transactions").at(-1)).not.toHaveProperty("search"));
    expect(said).toBeInTheDocument();
    expect(screen.queryByText(/That saved filter has been deleted/)).toBeNull();
  });

  it("offers each page its own, as links that can be bookmarked", async () => {
    kept = [
      filter({ filters: { preset: "all-time" } }),
      filter({ id: "f2", page: "reports", name: "Figures", filters: { report: "tags" } }),
    ];
    open("/transactions");
    await screen.findByPlaceholderText(/^Search payee/);
    fireEvent.click(menu());
    const listed = await screen.findByRole("list", { name: "Saved filters" });
    expect(
      within(listed)
        .getAllByRole("link")
        .map((link) => [link.textContent, link.getAttribute("href")]),
    ).toEqual([["Mine", "/transactions?view=f1"]]);
  });
});
