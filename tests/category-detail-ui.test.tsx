// @vitest-environment jsdom

import { QueryClientProvider } from "@tanstack/react-query";
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Report, Transaction } from "../src/client/api.js";
import CategoryDetailPage from "../src/client/pages/CategoryDetailPage.js";
import { createQueryClient } from "../src/client/query-client.js";
import { BrowserRouter, Route, Routes } from "../src/client/router.js";
import { TimezoneProvider } from "../src/client/timezone.js";

const CATEGORY = "33333333-3333-4333-8333-333333333333";
const ACCOUNT = "11111111-1111-4111-8111-111111111111";
/** The day every figure stops at, which the server decides and reports. */
const AS_OF = "2026-07-20";

/** A categories report holding these totals, keyed the way the server keys them. */
function reportOf(rows: { side: "income" | "expense"; total: string }[], asOf = AS_OF) {
  return {
    asOf,
    currencies: [
      {
        currency: "USD",
        rows: rows.map(({ side, total }) => ({ key: `${side}:${CATEGORY}`, total })),
      },
    ],
  } as unknown as Report;
}

type Answer = { ranged: () => Report; ever: () => Report | null };

function renderPage(
  { ranged, ever }: Answer,
  {
    kind = "expense",
    search = "preset=custom&start=2026-07-01&end=2026-07-31",
    items = () => [] as Transaction[],
    onDelete = () => {},
  } = {},
) {
  window.history.replaceState(null, "", `/categories/${CATEGORY}?${search}`);
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(String(input), window.location.origin);
      if (url.pathname === `/api/v1/categories/${CATEGORY}`) {
        return Response.json({ id: CATEGORY, name: "Groceries", kind, version: 1 });
      }
      if (url.pathname === "/api/v1/reports/categories") {
        // The list under the figures holds what an archived account did, so the
        // figures have to as well.
        expect(url.searchParams.get("includeArchived")).toBe("true");
        const answer = url.searchParams.has("start") ? ranged() : ever();
        return answer
          ? Response.json(answer)
          : Response.json(
              { error: { code: "INTERNAL_ERROR", message: "The report could not be read." } },
              { status: 500 },
            );
      }
      if (url.pathname.endsWith("/deleted")) {
        onDelete();
        return Response.json({});
      }
      if (url.pathname === "/api/v1/transactions") {
        return Response.json({
          items: items(),
          nextCursor: null,
          page: 1,
          pageSize: 50,
          totalCount: items().length,
          totalPages: 1,
          cursorAvailable: true,
        });
      }
      return Response.json([]);
    }),
  );
  // The application's own client, freshness window included, because what
  // refreshes a figure and what does not is one of the things under test.
  const client = createQueryClient();
  client.setDefaultOptions({ queries: { ...client.getDefaultOptions().queries, retry: false } });
  render(
    <QueryClientProvider client={client}>
      <TimezoneProvider timezone="UTC">
        <BrowserRouter>
          <Routes>
            <Route path="/categories/:categoryId" element={<CategoryDetailPage />} />
          </Routes>
        </BrowserRouter>
      </TimezoneProvider>
    </QueryClientProvider>,
  );
}

const always = (report: Report) => () => report;
const spent = (total: string) => always(reportOf([{ side: "expense", total }]));

beforeEach(() => {
  HTMLDialogElement.prototype.showModal ??= function showModal(this: HTMLDialogElement) {
    this.setAttribute("open", "");
  };
  HTMLDialogElement.prototype.close ??= function close(this: HTMLDialogElement) {
    this.removeAttribute("open");
  };
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("a category's figures", () => {
  /**
   * `common.md`: "Zero is a value." A figure the page could not load is not
   * zero, and the category detail rendered a failed report as $0.00 — and an
   * all-time read that failed on its own showed $0.00 with no alert at all.
   */
  it("says a figure did not load rather than calling it zero", async () => {
    renderPage({ ranged: spent("42.50"), ever: () => null });
    expect(await screen.findByText(/The report could not be read\./)).toBeInTheDocument();
    const allTime = screen.getByRole("article", { name: "All time" });
    expect(allTime).toHaveTextContent("—");
    expect(allTime).not.toHaveTextContent("$0.00");
  });

  it("shows what did load", async () => {
    renderPage({ ranged: spent("42.50"), ever: spent("90.00") });
    expect(await screen.findByRole("article", { name: "In this range" })).toHaveTextContent(
      "$42.50",
    );
    expect(await screen.findByRole("article", { name: "All time" })).toHaveTextContent("$90.00");
  });

  it("says the day each figure goes up to, and that the list goes past it", async () => {
    // The list under these holds next month's rent and the figures do not. The
    // notes read "between the two dates above" and "every transaction ever".
    renderPage({ ranged: spent("42.50"), ever: spent("90.00") });
    for (const name of ["In this range", "All time"]) {
      expect(await screen.findByRole("article", { name })).toHaveTextContent(
        "Dated up to Jul 20, 2026",
      );
    }
    expect(
      screen.getByText(/Any entry dated after Jul 20, 2026 is listed below and not counted yet/),
    ).toBeInTheDocument();
  });

  it("does not mention later entries under a range that cannot hold one", async () => {
    renderPage(
      {
        ranged: always(reportOf([{ side: "expense", total: "5" }], "2026-06-30")),
        ever: spent("90"),
      },
      { search: "preset=custom&start=2026-06-01&end=2026-06-30" },
    );
    expect(await screen.findByRole("article", { name: "In this range" })).toHaveTextContent(
      "Dated up to Jun 30, 2026",
    );
    expect(screen.queryByText(/not counted yet/)).not.toBeInTheDocument();
  });

  it("keeps income and spending apart, each named", async () => {
    // Both arrive as magnitudes, so the sum of them was a figure about nothing:
    // $100 out and $40 in read as $140.
    const both = reportOf([
      { side: "income", total: "40" },
      { side: "expense", total: "100" },
    ]);
    renderPage({ ranged: always(both), ever: always(both) }, { kind: "both" });
    expect(
      await screen.findByRole("article", { name: "Spending, in this range" }),
    ).toHaveTextContent("$100.00");
    expect(screen.getByRole("article", { name: "Income, in this range" })).toHaveTextContent(
      "$40.00",
    );
    expect(await screen.findByRole("article", { name: "Spending, all time" })).toHaveTextContent(
      "$100.00",
    );
    expect(screen.queryByText("$140.00")).not.toBeInTheDocument();
  });

  it("names the side of a category that covers both and has only used one", async () => {
    renderPage({ ranged: spent("42.50"), ever: spent("42.50") }, { kind: "both" });
    expect(
      await screen.findByRole("article", { name: "Spending, in this range" }),
    ).toBeInTheDocument();
  });

  /**
   * A split is listed under each category its parts are in. The amount was
   * already this category's part and the name beside it was the biggest part's,
   * so a $30 Household line sat on the Groceries page as "Household $12.50".
   */
  it("names a split by the part this page is about", async () => {
    const leg = (id: string, categoryId: string, name: string, amount: string) => ({
      id,
      categoryId,
      category: { id: categoryId, name, kind: "expense" },
      amount,
      note: null,
    });
    const market = {
      id: "44444444-4444-4444-8444-000000000002",
      type: "withdrawal",
      date: "2026-07-10",
      payee: "Market",
      description: null,
      sourceAccountId: ACCOUNT,
      sourceAccount: { id: ACCOUNT, name: "Checking", currency: "USD" },
      sourceAmount: "42.50",
      sourceCurrency: "USD",
      version: 3,
      legs: [
        leg("leg-1", "55555555-5555-4555-8555-555555555555", "Household", "30.00"),
        leg("leg-2", CATEGORY, "Groceries", "12.50"),
      ],
    } as unknown as Transaction;
    renderPage({ ranged: spent("12.50"), ever: spent("12.50") }, { items: () => [market] });
    const row = within(await screen.findByRole("row", { name: /Market/ }));
    expect(row.getByRole("link", { name: "Groceries" })).toBeInTheDocument();
    expect(row.getByText("Split · 2")).toBeInTheDocument();
    expect(row.queryByText("Household")).not.toBeInTheDocument();
    expect(row.getByText(/12\.50/)).toBeInTheDocument();
  });

  it("follows an entry deleted from the list on the same page", async () => {
    let deleted = false;
    const market = {
      id: "44444444-4444-4444-8444-000000000001",
      type: "withdrawal",
      date: "2026-07-10",
      payee: "Market",
      description: null,
      sourceAccountId: ACCOUNT,
      sourceAccount: { id: ACCOUNT, name: "Checking", currency: "USD" },
      sourceAmount: "12.50",
      sourceCurrency: "USD",
      version: 3,
      legs: [],
    } as unknown as Transaction;
    const now = () => reportOf([{ side: "expense", total: deleted ? "30.00" : "42.50" }]);
    renderPage(
      { ranged: now, ever: now },
      {
        items: () => (deleted ? [] : [market]),
        onDelete: () => {
          deleted = true;
        },
      },
    );
    expect(await screen.findByRole("article", { name: "In this range" })).toHaveTextContent(
      "$42.50",
    );
    fireEvent.click((await screen.findAllByRole("button", { name: /^Delete / }))[0]!);
    fireEvent.click(
      within(screen.getByRole("dialog", { name: "Delete this transaction?" })).getByRole("button", {
        name: "Delete transaction",
      }),
    );
    for (const name of ["In this range", "All time"]) {
      await waitFor(() =>
        expect(screen.getByRole("article", { name })).toHaveTextContent("$30.00"),
      );
    }
  });
});
