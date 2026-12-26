// @vitest-environment jsdom

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { TransactionBrowser } from "../src/client/TransactionBrowser.js";
import { BrowserRouter } from "../src/client/router.js";
import { TimezoneProvider } from "../src/client/timezone.js";

/**
 * The register on several accounts at once, from its address: the list, what
 * it exports and what a mass edit would take are all the same rows.
 */
const CHECKING = "11111111-1111-4111-8111-111111111111";
const SAVINGS = "22222222-2222-4222-8222-222222222222";
const accounts = [
  { id: CHECKING, name: "Checking", type: "checking", currency: "USD", archivedAt: null },
  { id: SAVINGS, name: "Savings", type: "savings", currency: "USD", archivedAt: null },
];

const CLOSED = "44444444-4444-4444-8444-444444444444";
const closed = { ...accounts[0]!, id: CLOSED, name: "Old card", archivedAt: "2026-01-01" };

const LISBON = "33333333-3333-4333-8333-333333333333";
let tags = [{ id: LISBON, name: "Lisbon", version: 1 }];

function open(path: string, props: Partial<Parameters<typeof TransactionBrowser>[0]> = {}) {
  window.history.replaceState(null, "", path);
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(String(input), window.location.origin);
      if (url.pathname === "/api/v1/accounts") {
        const every = url.searchParams.get("includeArchived") === "true";
        return Response.json(every ? [...accounts, closed] : accounts);
      }
      if (url.pathname === "/api/v1/tags") return Response.json({ items: tags, nextCursor: null });
      if (url.pathname === "/api/v1/csv/export") return new Response("date\r\n");
      if (url.pathname.endsWith("transactions")) {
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
    }),
  );
  render(
    <QueryClientProvider
      client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
    >
      <TimezoneProvider timezone="UTC">
        <BrowserRouter>
          <TransactionBrowser
            heading={{ kind: "section", title: "Transactions", description: "For this test." }}
            {...props}
          />
        </BrowserRouter>
      </TimezoneProvider>
    </QueryClientProvider>,
  );
}
const asked = (path: string) =>
  (globalThis.fetch as ReturnType<typeof vi.fn>).mock.calls
    .map(([input]) => new URL(String(input), window.location.origin))
    .filter((url) => url.pathname === path)
    .map((url) => url.searchParams);

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  window.history.replaceState(null, "", "/");
});

describe("the register on some of the accounts", () => {
  it("lists the accounts in the address, and exports the same ones", async () => {
    URL.createObjectURL = vi.fn(() => "blob:export");
    URL.revokeObjectURL = vi.fn();
    vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => undefined);
    open(`/transactions?preset=all-time&accounts=${CHECKING},${SAVINGS}&tags=t1`);
    await waitFor(() => expect(asked("/api/v1/transactions")).toHaveLength(1));
    const [listed] = asked("/api/v1/transactions");
    expect(listed!.get("accountIds")).toBe(`${CHECKING},${SAVINGS}`);
    expect(listed!.get("tagIds")).toBe("t1");

    fireEvent.click(screen.getByRole("button", { name: /Export CSV/ }));
    await waitFor(() => expect(asked("/api/v1/csv/export")).toHaveLength(1));
    const [exported] = asked("/api/v1/csv/export");
    expect(exported!.get("accountIds")).toBe(`${CHECKING},${SAVINGS}`);
    expect(exported!.get("tagIds")).toBe("t1");
  });

  it("puts what is ticked in the address, and says how to see the rest", async () => {
    open("/transactions?preset=all-time");
    fireEvent.click(await screen.findByRole("button", { name: /^Filter by account/ }));
    fireEvent.click(await screen.findByRole("checkbox", { name: "Savings" }));
    // By the name a 0.2.2 server knows, which drops the other and lists everything.
    await waitFor(() =>
      expect(asked("/api/v1/transactions").at(-1)!.get("accountId")).toBe(SAVINGS),
    );
    expect(new URLSearchParams(window.location.search).get("accounts")).toBe(SAVINGS);
    expect(await screen.findByText(/Clear the account filter/)).toBeInTheDocument();
  });

  // Its entries are in the list, so it is one of the accounts they can be on.
  it("offers an archived account too, and says that it is one", async () => {
    open("/transactions?preset=all-time");
    fireEvent.click(await screen.findByRole("button", { name: /^Filter by account/ }));
    fireEvent.click(await screen.findByRole("checkbox", { name: /Old card\s*\(archived\)/ }));
    await waitFor(() =>
      expect(asked("/api/v1/transactions").at(-1)!.get("accountId")).toBe(CLOSED),
    );
  });

  /**
   * An account's own page may be reached from a report on other accounts, with
   * their ids still in the address, and it is about the one account.
   */
  it("ignores them on the page of one account", async () => {
    open(`/accounts/${CHECKING}?preset=all-time&accounts=${SAVINGS}`, {
      fixedAccountId: CHECKING,
    });
    await waitFor(() => expect(asked("/api/v1/transactions")).toHaveLength(1));
    const [listed] = asked("/api/v1/transactions");
    expect(listed!.get("accountId")).toBe(CHECKING);
    expect(listed!.has("accountIds")).toBe(false);
    expect(screen.queryByRole("button", { name: /^Filter by account/ })).toBeNull();
  });

  it("narrows to tags the same way, and not on a tag's own page", async () => {
    open("/transactions?preset=all-time");
    fireEvent.click(await screen.findByRole("button", { name: /^Filter by tag/ }));
    fireEvent.click(await screen.findByRole("checkbox", { name: "Lisbon" }));
    await waitFor(() => expect(asked("/api/v1/transactions").at(-1)!.get("tagIds")).toBe(LISBON));
    expect(new URLSearchParams(window.location.search).get("tags")).toBe(LISBON);
    expect(await screen.findByText(/Clear the tag filter/)).toBeInTheDocument();
    cleanup();

    open(`/tags/${LISBON}?preset=all-time&tags=${SAVINGS}`, {
      fixedTagId: LISBON,
      includeStaged: true,
    });
    await waitFor(() => expect(asked("/api/v1/staged-transactions")).toHaveLength(1));
    for (const list of ["/api/v1/transactions", "/api/v1/staged-transactions"]) {
      expect(asked(list).map((sent) => sent.get("tagIds"))).toEqual([LISBON]);
    }
    expect(screen.queryByRole("button", { name: /^Filter by tag/ })).toBeNull();
    expect(screen.queryByText(/clear the tag filter/i)).toBeNull();
  });

  it("offers no tags to somebody who has none", async () => {
    tags = [];
    open("/transactions?preset=all-time");
    await waitFor(() => expect(asked("/api/v1/tags")).toHaveLength(1));
    await screen.findByRole("button", { name: /^Filter by account/ });
    expect(screen.queryByRole("button", { name: /^Filter by tag/ })).toBeNull();
  });

  it("offers no saved filters on a page about something else", async () => {
    open("/categories/c1?preset=all-time", { fixedCategoryId: "c1" });
    await waitFor(() => expect(asked("/api/v1/transactions")).toHaveLength(1));
    expect(screen.queryByRole("button", { name: /^Saved filters/ })).toBeNull();
  });
});
