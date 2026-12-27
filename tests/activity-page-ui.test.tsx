// @vitest-environment jsdom

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AuditEvent, Page } from "../src/client/api.js";
import { actorSources } from "../src/shared/domain.js";
import ActivityPage from "../src/client/pages/ActivityPage.js";
import { TimezoneProvider } from "../src/client/timezone.js";

/**
 * The history a person can read is the history an agent can read.
 *
 * The page fetched the latest hundred once and said so, while
 * `list_audit_events` walked the whole history with a cursor — an agent could
 * read further back into somebody's own record than they could. The page now
 * takes the same walk, and when the walk ends the button goes and focus lands
 * on the first row it brought in rather than on `<body>` (`web.md` 13.3).
 */
const event = (id: string, name: string): AuditEvent => ({
  id,
  actorSource: "web",
  entityType: "account",
  entityId: id,
  operation: "create",
  before: null,
  after: { name },
  createdAt: "2026-07-01T12:00:00.000Z",
});

const page = (items: AuditEvent[], nextCursor: string | null): Page<AuditEvent> => ({
  items,
  nextCursor,
});

function renderPage(pages: Record<string, Page<AuditEvent>>) {
  const asked: URL[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(String(input), window.location.origin);
      asked.push(url);
      return Response.json(pages[url.searchParams.get("cursor") ?? "first"]);
    }),
  );
  render(
    <QueryClientProvider
      client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
    >
      <TimezoneProvider timezone="UTC">
        <ActivityPage />
      </TimezoneProvider>
    </QueryClientProvider>,
  );
  return asked;
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("the activity history", () => {
  it("reads further back a hundred at a time, as far as the history goes", async () => {
    const asked = renderPage({
      first: page([event("a", "Checking"), event("b", "Savings")], "older"),
      older: page([event("c", "Old card")], null),
    });
    expect(await screen.findByText(/“Savings”/)).toBeInTheDocument();
    expect(asked[0]!.searchParams.get("limit")).toBe("100");

    fireEvent.click(screen.getByRole("button", { name: "Show older activity" }));

    const arrived = (await screen.findByText(/“Old card”/)).closest(".activity-row");
    expect(asked.at(-1)!.searchParams.get("cursor")).toBe("older");
    // The walk is over, so the button has gone, and focus is on the first row
    // it brought in rather than nowhere.
    await waitFor(() => expect(document.activeElement).toBe(arrived));
    expect(screen.queryByRole("button", { name: "Show older activity" })).toBeNull();
    // Nothing already read is lost or repeated.
    expect(screen.getAllByText(/“(Checking|Savings|Old card)”/)).toHaveLength(3);
  });

  it("offers nothing older when the first page is all there is", async () => {
    renderPage({ first: page([event("a", "Checking")], null) });
    expect(await screen.findByText(/“Checking”/)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Show older activity" })).toBeNull();
  });

  it("asks what a budget is for, and only where a budget is listed", async () => {
    const budget: AuditEvent = {
      ...event("b", ""),
      entityType: "budget_plan",
      operation: "budgetPlan.update",
      before: { categoryId: "c1" },
      after: { categoryId: "c1" },
    };
    const asked = renderPage({ first: page([event("a", "Checking")], null) });
    await screen.findByText(/“Checking”/);
    expect(asked.map((url) => url.pathname)).toEqual(["/api/v1/audit-events"]);
    cleanup();

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const { pathname } = new URL(String(input), window.location.origin);
        if (pathname === "/api/v1/audit-events") return Response.json(page([budget], null));
        return Response.json(
          pathname === "/api/v1/categories" ? [{ id: "c1", name: "Groceries" }] : [],
        );
      }),
    );
    render(
      <QueryClientProvider client={new QueryClient()}>
        <TimezoneProvider timezone="UTC">
          <ActivityPage />
        </TimezoneProvider>
      </QueryClientProvider>,
    );
    expect(await screen.findByText(/budget plan “Groceries” edited/i)).toBeInTheDocument();
  });

  it("asks which account a reconciliation is of, one put away too", async () => {
    const finished: AuditEvent = {
      ...event("r", ""),
      entityType: "reconciliation",
      operation: "finish",
      before: { accountId: "a1" },
      after: { accountId: "a1" },
    };
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const { pathname, searchParams } = new URL(String(input), window.location.origin);
        if (pathname === "/api/v1/audit-events") return Response.json(page([finished], null));
        const all = pathname === "/api/v1/accounts" && searchParams.get("includeArchived");
        return Response.json(all ? [{ id: "a1", name: "Old card" }] : []);
      }),
    );
    render(
      <QueryClientProvider client={new QueryClient()}>
        <TimezoneProvider timezone="UTC">
          <ActivityPage />
        </TimezoneProvider>
      </QueryClientProvider>,
    );
    expect(await screen.findByText(/reconciliation “Old card” finished/i)).toBeInTheDocument();
  });

  /** A write made on another page is on this one the moment it is opened. */
  it("reads again each time it is opened", async () => {
    const client = new QueryClient({ defaultOptions: { queries: { staleTime: 15_000 } } });
    const list = [event("a", "Checking")];
    const read = vi.fn(async () => Response.json(page([...list], null)));
    vi.stubGlobal("fetch", read);
    const open = () =>
      render(
        <QueryClientProvider client={client}>
          <TimezoneProvider timezone="UTC">
            <ActivityPage />
          </TimezoneProvider>
        </QueryClientProvider>,
      );
    open();
    await screen.findByText(/“Checking”/);
    cleanup();

    list.unshift(event("b", "Savings"));
    open();
    expect(await screen.findByText(/“Savings”/)).toBeInTheDocument();
    expect(read).toHaveBeenCalledTimes(2);
  });

  /**
   * A program over HTTP and an agent over MCP can hold one connection between
   * them, so the word is the only thing telling the two apart in the history.
   */
  it("says in a word who did each thing, for every way there is", async () => {
    renderPage({
      first: page(
        actorSources.map((source) => ({ ...event(source, source), actorSource: source })),
        null,
      ),
    });
    await screen.findByText(/“web”/);
    const words = [...document.querySelectorAll(".activity-row .badge")].map(
      (badge) => badge.textContent,
    );
    expect(words).toEqual(["Web", "Agent", "Scheduled", "Program"]);
  });
});
