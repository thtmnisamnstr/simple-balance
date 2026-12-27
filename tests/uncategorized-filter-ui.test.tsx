// @vitest-environment jsdom

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type { ReactElement } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Transaction } from "../src/client/api.js";
import { categoryOfRow, uncategorizedSearch } from "../src/client/narrowing.js";
import StagingPage from "../src/client/pages/StagingPage.js";
import { BrowserRouter, payeeDetailSearch, withoutListFilters } from "../src/client/router.js";
import { savedFilterSearch } from "../src/client/saved-view.js";
import { TimezoneProvider } from "../src/client/timezone.js";
import { TransactionBrowser } from "../src/client/TransactionBrowser.js";
import { CALENDAR_MONTHS } from "../src/shared/periods.js";

/**
 * What nobody has filed, on the two lists that hold it: the request, the
 * selection a mass edit would take, the address, and what a row says about why
 * it is there.
 */
const CHECKING = "11111111-1111-4111-8111-111111111111";
const GROCERIES = "22222222-2222-4222-8222-222222222222";
const accounts = [
  { id: CHECKING, name: "Checking", type: "checking", currency: "USD", archivedAt: null },
];
const share = (amount: string, category: { id: string; name: string } | null) => ({
  id: `leg-${amount}`,
  amount,
  categoryId: category?.id ?? null,
  category,
  tags: [],
});
const receipt = {
  id: "33333333-3333-4333-8333-333333333333",
  type: "withdrawal",
  date: "2026-07-03",
  payee: "Corner shop",
  sourceAccountId: CHECKING,
  sourceAccount: accounts[0],
  sourceAmount: "30.00",
  sourceCurrency: "USD",
  category: null,
  legs: [share("20.00", { id: GROCERIES, name: "Groceries" }), share("10.00", null)],
  tags: [],
  links: [],
  version: 1,
} as unknown as Transaction;

function open(page: ReactElement, path: string, items: unknown[] = []) {
  window.history.replaceState(null, "", path);
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input), window.location.origin);
      if (url.pathname === "/api/v1/accounts") return Response.json(accounts);
      if (url.pathname.endsWith("bulk-selection")) {
        posted.push(JSON.parse(String(init?.body)));
        return Response.json({ count: 60, fingerprint: "f", activeCount: 60, deletedCount: 0 });
      }
      if (url.pathname === "/api/v1/tags" || url.pathname === "/api/v1/import-batches") {
        return Response.json({ items: [], nextCursor: null });
      }
      if (url.pathname === "/api/v1/staged-transactions" && init?.method === "POST") {
        return Response.json(waiting, { status: 201 });
      }
      if (url.pathname.endsWith("transactions")) {
        return Response.json({
          items,
          nextCursor: null,
          cursorAvailable: true,
          page: 1,
          pageSize: 50,
          totalCount: items.length ? 60 : 0,
          totalPages: items.length ? 2 : 1,
        });
      }
      return Response.json([]);
    }),
  );
  render(
    <QueryClientProvider
      client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
    >
      <TimezoneProvider timezone="UTC">
        <BrowserRouter>{page}</BrowserRouter>
      </TimezoneProvider>
    </QueryClientProvider>,
  );
}
const waiting = {
  id: "77777777-7777-4777-8777-777777777777",
  status: "staged",
  version: 1,
  validationIssues: [],
  draft: { type: "withdrawal", date: "2026-07-20", payee: "Bakery", fromAccountId: CHECKING },
};
let posted: { filter: Record<string, unknown> }[] = [];
const figure = {
  side: "expense" as const,
  currency: "USD",
  countsArchived: false,
  everyAccount: accounts,
  today: "2026-08-14",
  monthStarts: CALENDAR_MONTHS,
};
const list = (props: Partial<Parameters<typeof TransactionBrowser>[0]> = {}) => (
  <TransactionBrowser
    heading={{ kind: "section", title: "Transactions", description: "For this test." }}
    {...props}
  />
);
const asked = (path: string) =>
  (globalThis.fetch as ReturnType<typeof vi.fn>).mock.calls
    .map(([input]) => new URL(String(input), window.location.origin))
    .filter((url) => url.pathname === path)
    .map((url) => url.searchParams);
const control = () => screen.findByRole("checkbox", { name: "Uncategorized only" });
const address = () => new URLSearchParams(window.location.search);

afterEach(() => {
  posted = [];
  cleanup();
  vi.unstubAllGlobals();
  window.history.replaceState(null, "", "/");
});

describe("the register, narrowed to what has no category", () => {
  it("is ticked in place, kept in the address, and named as the way out", async () => {
    open(list(), "/transactions?preset=all-time");
    expect(await control()).not.toBeChecked();
    await waitFor(() => expect(asked("/api/v1/transactions")).toHaveLength(1));
    expect(asked("/api/v1/transactions")[0]!.has("uncategorized")).toBe(false);
    fireEvent.click(await control());
    await waitFor(() =>
      expect(asked("/api/v1/transactions").at(-1)!.get("uncategorized")).toBe("true"),
    );
    expect(address().get("uncategorized")).toBe("1");
    expect(await screen.findByText(/Turn off Uncategorized only/)).toBeInTheDocument();
    fireEvent.click(await control());
    await waitFor(() => expect(address().has("uncategorized")).toBe(false));
  });

  it("opens from a figure's link on the same side and days, and selects the same rows", async () => {
    const search = uncategorizedSearch(
      "?preset=custom&start=2026-07-01&end=2026-07-31&view=a-report&name=Jane",
      { ...figure, today: "2026-08-14" },
    );
    open(list(), `/transactions?${search}`, [receipt]);
    expect(await control()).toBeChecked();
    expect(screen.getByRole("combobox", { name: "Filter by type" })).toHaveValue("withdrawal");
    await screen.findByText("Corner shop");
    expect(Object.fromEntries(asked("/api/v1/transactions")[0]!)).toMatchObject({
      start: "2026-07-01",
      end: "2026-07-31",
      type: "withdrawal",
      uncategorized: "true",
    });
    expect(address().has("view")).toBe(false);
    expect(address().has("name")).toBe(false);

    fireEvent.click(screen.getByRole("checkbox", { name: /^Select transaction Corner shop/ }));
    fireEvent.click(await screen.findByRole("button", { name: "Select all 60 matching" }));
    await waitFor(() => expect(posted).toHaveLength(1));
    expect(posted[0]!.filter).toMatchObject({ uncategorized: true, type: "withdrawal" });
  });

  /** The larger part is Groceries, which is not why the row is in this list. */
  it("names a split's unfiled part, and its largest one everywhere else", async () => {
    open(list(), "/transactions?preset=all-time", [receipt]);
    const row = async () => (await screen.findByText("Corner shop")).closest("tr")!;
    expect(within(await row()).getByRole("link", { name: "Groceries" })).toBeInTheDocument();
    fireEvent.click(await control());
    await waitFor(async () =>
      expect(within(await row()).getByText("Uncategorized")).toBeInTheDocument(),
    );
    expect(within(await row()).queryByText("Groceries")).toBeNull();
  });

  it("is not offered, or read, on a category's own page", async () => {
    open(list({ fixedCategoryId: GROCERIES }), "/categories/x?preset=all-time&uncategorized=1");
    await waitFor(() => expect(asked("/api/v1/transactions")).toHaveLength(1));
    expect(asked("/api/v1/transactions")[0]!.has("uncategorized")).toBe(false);
    expect(screen.queryByRole("checkbox", { name: "Uncategorized only" })).toBeNull();
  });

  it("does not follow somebody to the payee they open to see how it was filed", () => {
    const from = "?preset=all-time&accounts=a&type=withdrawal&uncategorized=1";
    expect(payeeDetailSearch(from, "Corner shop")).toBe(
      "preset=all-time&accounts=a&name=Corner+shop",
    );
    expect(withoutListFilters(from)).toBe("preset=all-time&accounts=a");
  });

  it("is in the address a saved filter is read as", () => {
    const params = new URLSearchParams(
      savedFilterSearch({
        id: "f",
        filters: { uncategorized: true, type: "deposit" },
      } as Parameters<typeof savedFilterSearch>[0]),
    );
    expect(params.get("uncategorized")).toBe("1");
    expect(params.get("type")).toBe("deposit");
  });
});

/**
 * The list a figure's link opens is not stopped at today, holds archived
 * accounts and is in every currency, and the figure is none of those.
 */
describe("what a figure called Uncategorized opens", () => {
  const today = "2026-08-14";
  const CARD = "44444444-4444-4444-8444-444444444444";
  const CLOSED = "55555555-5555-4555-8555-555555555555";
  const EUROS = "66666666-6666-4666-8666-666666666666";
  const account = (id: string, currency = "USD", archivedAt: string | null = null) => ({
    id,
    currency,
    archivedAt,
  });
  const live = [account(CHECKING), account(CARD)];
  const read = (search: string, over: Partial<Parameters<typeof uncategorizedSearch>[1]> = {}) =>
    Object.fromEntries(
      new URLSearchParams(
        uncategorizedSearch(search, { ...figure, everyAccount: live, today, ...over }),
      ),
    );

  it.each([
    ["last-month", "", {}],
    ["this-month", "", {}],
    ["all-time", "", { preset: "custom", start: "", end: today }],
    ["custom", "&start=2026-08-01&end=2026-08-31", { start: "2026-08-01", end: today }],
    ["custom", "&start=2026-08-01&end=", { start: "2026-08-01", end: today }],
    ["custom", "&start=2026-07-01&end=2026-07-31", { start: "2026-07-01", end: "2026-07-31" }],
  ])("ends today at the latest: %s%s", (preset, days, range) => {
    expect(read(`preset=${preset}${days}`)).toEqual({
      preset,
      type: "withdrawal",
      uncategorized: "1",
      ...range,
    });
  });

  it("names the accounts it counted, where they are not all of them", () => {
    const all = [...live, account(CLOSED, "USD", "2026-05-01T00:00:00Z"), account(EUROS, "EUR")];
    const accounts = (over: Parameters<typeof read>[1], search = "preset=this-month") =>
      read(search, { everyAccount: all, ...over }).accounts?.split(",");
    expect(accounts({ everyAccount: live })).toBeUndefined();
    expect(accounts({ countsArchived: false })).toEqual([CHECKING, CARD]);
    expect(accounts({ countsArchived: true })).toEqual([CHECKING, CARD, CLOSED]);
    expect(accounts({ currency: "EUR" })).toEqual([EUROS]);
    const chosen = `preset=this-month&accounts=${CARD},${CLOSED}`;
    expect(accounts({ countsArchived: false }, chosen)).toEqual([CARD]);
    expect(accounts({ countsArchived: true }, chosen)).toEqual([CARD, CLOSED]);
  });

  it("is on the side the figure is, and keeps the tags", () => {
    expect(read("preset=this-month&tags=t", { side: "income" })).toMatchObject({
      type: "deposit",
      tags: "t",
    });
  });

  it("is told from a category by the row's key", () => {
    expect(categoryOfRow(`expense:${GROCERIES}`)).toEqual({
      side: "expense",
      categoryId: GROCERIES,
    });
    expect(categoryOfRow("income:uncategorized")).toEqual({ side: "income", categoryId: null });
  });
});

describe("the queue, narrowed to what has no category", () => {
  it("is ticked in place and named as the way out", async () => {
    open(<StagingPage />, "/staged?preset=all-time");
    fireEvent.click(await control());
    await waitFor(() =>
      expect(
        asked("/api/v1/staged-transactions").some((sent) => sent.get("uncategorized") === "true"),
      ).toBe(true),
    );
    expect(await screen.findByText(/Turn off Uncategorized only/)).toBeInTheDocument();
  });

  it("opens as the address asks", async () => {
    open(<StagingPage />, "/staged?preset=all-time&uncategorized=1&type=withdrawal");
    expect(await control()).toBeChecked();
    expect(screen.getByRole("combobox", { name: "Filter by type" })).toHaveValue("withdrawal");
  });

  const NARROWED = `preset=all-time&type=withdrawal&uncategorized=1&accounts=${CHECKING}&tags=${GROCERIES}&status=valid`;

  it("opens narrowed as the list it was opened from", async () => {
    open(<StagingPage />, `/staged?${NARROWED}`);
    await waitFor(() =>
      expect(
        asked("/api/v1/staged-transactions").map((sent) => Object.fromEntries(sent)),
      ).toContainEqual(
        expect.objectContaining({
          type: "withdrawal",
          uncategorized: "true",
          accountId: CHECKING,
          tagIds: GROCERIES,
          validity: "valid",
        }),
      ),
    );
  });

  it("goes to a review with what brings it back narrowed the same way", async () => {
    open(<StagingPage />, `/staged?${NARROWED}`, [waiting]);
    const review = await screen.findByRole("link", { name: /possible duplicates/ });
    const kept = new URL((review as HTMLAnchorElement).href).searchParams;
    expect(Object.fromEntries(kept)).toEqual(Object.fromEntries(new URLSearchParams(NARROWED)));
  });

  it("lets go of the box to show a row it is hiding", async () => {
    open(<StagingPage />, "/staged?preset=custom&start=2026-07-01&end=2026-07-31&uncategorized=1");
    const add = () => screen.getAllByRole("button", { name: /Stage transaction/ })[0]!;
    await waitFor(() => expect(add()).toBeEnabled());
    fireEvent.click(add());
    const dialog = within(document.querySelector<HTMLElement>("dialog[open]")!);
    for (const [label, value] of [
      [/^Payee/, "Bakery"],
      [/^Amount/, "4"],
      [/^Date/, "2026-07-20"],
    ] as const) {
      fireEvent.change(dialog.getByLabelText(label), { target: { value } });
    }
    fireEvent.submit(dialog.getByLabelText(/^Payee/).closest("form")!);
    fireEvent.click(await screen.findByRole("link", { name: "Show that day" }));
    expect(await control()).not.toBeChecked();
  });
});
