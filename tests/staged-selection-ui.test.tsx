// @vitest-environment jsdom

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Account, PaginatedPage, StagedTransaction } from "../src/client/api.js";
import StagingPage from "../src/client/pages/StagingPage.js";
import { BrowserRouter } from "../src/client/router.js";
import { TimezoneProvider } from "../src/client/timezone.js";

function queryClient() {
  return new QueryClient({
    defaultOptions: {
      queries: { retry: false, staleTime: Number.POSITIVE_INFINITY },
      mutations: { retry: false },
    },
  });
}

const checkingAccount: Account = {
  id: "11111111-1111-4111-8111-111111111111",
  name: "Checking",
  type: "checking",
  currency: "USD",
  openingDate: "2026-01-01",
  openingBalance: "0",
  version: 1,
  balance: "0",
  balancePresentation: { label: "Balance", amount: "0" },
};

function staged(id: string, payee: string): StagedTransaction {
  return {
    id,
    draft: {
      type: "withdrawal",
      date: "2026-07-30",
      payee,
      description: null,
      fromAccountId: checkingAccount.id,
      amount: "10.00",
    },
    validationIssues: [],
    importBatchId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
    version: 1,
    status: "staged",
    createdAt: "2026-07-30T12:00:00.000Z",
  };
}

const LISBON = "66666666-6666-4666-8666-666666666666";
const pageOne = [
  staged("33333333-3333-4333-8333-333333333333", "Visible one"),
  staged("44444444-4444-4444-8444-444444444444", "Visible two"),
];
const pageTwo = [staged("55555555-5555-4555-8555-555555555555", "Offscreen")];

/** Serves a two-page staged queue and records which pages were fetched. */
function stubStagedQueue(duplicates: string[] = []) {
  const stageCursors: (string | null)[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(String(input), window.location.origin);
      const json = (body: unknown) =>
        new Response(JSON.stringify(body), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      if (
        url.pathname === "/api/v1/staged-transactions" &&
        url.searchParams.get("validity") === "duplicate"
      ) {
        return json({
          items: duplicates.map((id) => ({ ...pageOne[0]!, id })),
          nextCursor: null,
          page: 1,
          pageSize: 200,
          totalCount: duplicates.length,
          cursorAvailable: false,
          totalPages: 1,
        } satisfies PaginatedPage<StagedTransaction>);
      }
      if (url.pathname === "/api/v1/staged-transactions") {
        const requested = url.searchParams.get("page");
        stageCursors.push(requested);
        const second = requested === "2";
        const page: PaginatedPage<StagedTransaction> = {
          items: second ? pageTwo : pageOne,
          nextCursor: null,
          page: second ? 2 : 1,
          pageSize: 2,
          totalCount: 3,
          cursorAvailable: false,
          totalPages: 2,
        };
        return json(page);
      }
      if (url.pathname === "/api/v1/import-batches") {
        return json({ items: [], nextCursor: null });
      }
      if (url.pathname === "/api/v1/accounts") return json([checkingAccount]);
      if (url.pathname === "/api/v1/categories") return json([]);
      if (url.pathname === "/api/v1/tags") {
        return json({ items: [{ id: LISBON, name: "Lisbon", version: 1 }], nextCursor: null });
      }
      return new Response("Not found", { status: 404 });
    }),
  );
  return stageCursors;
}

function renderStaging(path = "/staged?start=2026-07-01&end=2026-07-31") {
  window.history.replaceState(null, "", path);
  return render(
    <QueryClientProvider client={queryClient()}>
      <TimezoneProvider timezone="UTC">
        <BrowserRouter>
          <StagingPage />
        </BrowserRouter>
      </TimezoneProvider>
    </QueryClientProvider>,
  );
}

const pageCheckbox = () =>
  screen.getByRole("checkbox", {
    name: "Select all staged transactions on this page",
  }) as HTMLInputElement;
const rowCheckbox = (payee: string) =>
  screen.getByRole("checkbox", { name: new RegExp(`^Select ${payee}`) });
const selectAllMatching = () => screen.queryByRole("button", { name: "Select all 3 matching" });

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

/**
 * A comparison was reachable only by clicking the badge on one flagged row, so
 * working through a dozen of them meant going back to the list and finding the
 * next badge every time. The list offers the whole run instead.
 */
describe("getting to the duplicate comparisons", () => {
  it("offers the run, and says how much of it there is", async () => {
    stubStagedQueue(["dup-1", "dup-2", "dup-3", "dup-4"]);
    renderStaging();
    await screen.findByText("Visible one");

    const start = await screen.findByRole("link", {
      name: /review 4 possible duplicates/i,
    });
    // No row named, so the run starts at the first one that needs looking at,
    // and it carries the range the list was on.
    expect(start).toHaveAttribute("href", "/staged/duplicates?start=2026-07-01&end=2026-07-31");
  });

  it("tells the run which list to come back to", async () => {
    stubStagedQueue(["dup-1", "dup-2"]);
    renderStaging("/staged?preset=last-month&importBatchId=batch-1");
    await screen.findByText("Visible one");
    expect(await screen.findByRole("link", { name: /review 2 possible/i })).toHaveAttribute(
      "href",
      "/staged/duplicates?preset=last-month&importBatchId=batch-1",
    );
  });

  it("says one duplicate rather than one duplicates", async () => {
    stubStagedQueue(["dup-1"]);
    renderStaging();
    await screen.findByText("Visible one");

    expect(
      await screen.findByRole("link", { name: /review 1 possible duplicate$/i }),
    ).toBeInTheDocument();
  });

  it("offers nothing when nothing looks like a copy", async () => {
    stubStagedQueue([]);
    renderStaging();
    await screen.findByText("Visible one");

    await vi.waitFor(() =>
      expect(screen.queryByRole("link", { name: /possible duplicate/i })).toBeNull(),
    );
  });
});

describe("staged transaction selection", () => {
  it("shows the mixed state while only part of the page is selected", async () => {
    stubStagedQueue();
    renderStaging();
    expect(await screen.findByText("Visible one")).toBeInTheDocument();

    expect(pageCheckbox().checked).toBe(false);
    expect(pageCheckbox().indeterminate).toBe(false);

    fireEvent.click(rowCheckbox("Visible one"));
    expect(screen.getByText("1 staged transaction selected")).toBeInTheDocument();
    expect(pageCheckbox().checked).toBe(false);
    expect(pageCheckbox().indeterminate).toBe(true);

    fireEvent.click(rowCheckbox("Visible two"));
    expect(pageCheckbox().checked).toBe(true);
    expect(pageCheckbox().indeterminate).toBe(false);
  });

  it("selects only the rows on the page without fetching the rest", async () => {
    const stageCursors = stubStagedQueue();
    renderStaging();
    expect(await screen.findByText("Visible one")).toBeInTheDocument();

    fireEvent.click(pageCheckbox());

    expect(screen.getByText("2 staged transactions selected")).toBeInTheDocument();
    expect(screen.queryByText("Offscreen")).not.toBeInTheDocument();
    expect(stageCursors.filter((requested) => requested === "2")).toHaveLength(0);
  });

  it("offers whole-list selection whenever the list runs past the page", async () => {
    stubStagedQueue();
    renderStaging();
    expect(await screen.findByText("Visible one")).toBeInTheDocument();

    // Nothing is selected yet, so the bulk bar is hidden entirely.
    expect(selectAllMatching()).not.toBeInTheDocument();

    fireEvent.click(rowCheckbox("Visible one"));
    // A partial page selection can still be widened to the whole list.
    expect(selectAllMatching()).toBeInTheDocument();
  });

  it("extends the selection across every remaining page", async () => {
    const stageCursors = stubStagedQueue();
    renderStaging();
    expect(await screen.findByText("Visible one")).toBeInTheDocument();

    fireEvent.click(pageCheckbox());
    fireEvent.click(selectAllMatching()!);

    expect(
      await screen.findByText("3 of 3 matching staged transactions selected"),
    ).toBeInTheDocument();
    // The page on screen never moves, so the offscreen row stays offscreen.
    expect(screen.queryByText("Offscreen")).not.toBeInTheDocument();
    expect(stageCursors.filter((requested) => requested === "2")).toHaveLength(1);
    // Everything matching is already held, so the escalation is withdrawn.
    expect(selectAllMatching()).not.toBeInTheDocument();
  });

  it("keeps rows selected on other pages when paging", async () => {
    stubStagedQueue();
    renderStaging();
    expect(await screen.findByText("Visible one")).toBeInTheDocument();

    fireEvent.click(pageCheckbox());
    expect(screen.getByText("2 staged transactions selected")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Page 2" }));
    expect(await screen.findByText("Offscreen")).toBeInTheDocument();

    // The two rows from page one are still selected even though they are gone.
    expect(screen.getByText("2 staged transactions selected")).toBeInTheDocument();
    expect(pageCheckbox().checked).toBe(false);
    expect(pageCheckbox().indeterminate).toBe(false);
  });

  it("clears the selection", async () => {
    stubStagedQueue();
    renderStaging();
    expect(await screen.findByText("Visible one")).toBeInTheDocument();

    fireEvent.click(pageCheckbox());
    expect(screen.getByText("2 staged transactions selected")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Clear selection" }));

    expect(screen.queryByText("2 staged transactions selected")).not.toBeInTheDocument();
    expect(pageCheckbox().checked).toBe(false);
    expect(pageCheckbox().indeterminate).toBe(false);
  });

  it("narrows by accounts and tags, as Transactions does", async () => {
    stubStagedQueue();
    renderStaging();
    await screen.findByText("Visible one");
    for (const [filter, name] of [
      [/^Filter by account/, "Checking"],
      [/^Filter by tag/, "Lisbon"],
    ] as const) {
      fireEvent.click(await screen.findByRole("button", { name: filter }));
      fireEvent.click(await screen.findByRole("checkbox", { name }));
    }
    await waitFor(() => {
      const [last] = (globalThis.fetch as ReturnType<typeof vi.fn>).mock.calls
        .map(([input]) => new URL(String(input), window.location.origin).searchParams)
        .filter((sent) => sent.has("tagIds"));
      expect(last?.get("tagIds")).toBe(LISBON);
      // One account goes under the name 0.2.2 reads as well.
      expect(last?.get("accountId")).toBe(checkingAccount.id);
    });
  });
});

/**
 * A queue that rows leave, as they do: a commit or a delete takes the rows it
 * names, and one naming a row that has gone is refused, whatever else it names.
 */
function stubLeavingQueue(rows: StagedTransaction[]) {
  let waiting = rows;
  const asked: { stagedIds: string[]; allowDuplicates?: boolean }[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input), window.location.origin);
      const json = (body: unknown, status = 200) =>
        new Response(JSON.stringify(body), {
          status,
          headers: { "Content-Type": "application/json" },
        });
      if (init?.method === "POST") {
        const { stagedIds, dryRun, allowDuplicates } = JSON.parse(String(init.body)) as {
          stagedIds: string[];
          dryRun?: boolean;
          allowDuplicates?: boolean;
        };
        // Whether a category is suggested for any of them, which writes nothing.
        if (dryRun) return json({ items: [] });
        asked.push({ stagedIds, allowDuplicates });
        if (stagedIds.some((id) => !waiting.some((row) => row.id === id))) {
          return json(
            {
              error: {
                code: "NOT_FOUND",
                message: "One or more of those staged rows were not found.",
                details: { stagedIds },
              },
            },
            404,
          );
        }
        waiting = waiting.filter((row) => !stagedIds.includes(row.id));
        return json({ deletedIds: stagedIds });
      }
      if (url.pathname === "/api/v1/staged-transactions") {
        const of = url.searchParams.get("type");
        const items =
          url.searchParams.get("validity") === "duplicate"
            ? []
            : waiting.filter((row) => !of || row.draft.type === of);
        return json({
          items,
          nextCursor: null,
          page: 1,
          pageSize: 200,
          totalCount: items.length,
          cursorAvailable: false,
          totalPages: 1,
        } satisfies PaginatedPage<StagedTransaction>);
      }
      if (url.pathname === "/api/v1/accounts") return json([checkingAccount]);
      if (url.pathname === "/api/v1/categories") return json([]);
      return json({ items: [], nextCursor: null });
    }),
  );
  return asked;
}

describe("a selected row that leaves the queue by its own button", () => {
  it.each([
    ["Commit", async () => undefined],
    [
      "Delete",
      async () => fireEvent.click(await screen.findByRole("button", { name: "Delete staged row" })),
    ],
  ])("is not in the selection after %s", async (press, confirm) => {
    const asked = stubLeavingQueue(pageOne);
    renderStaging();
    await screen.findByText("Visible one");
    fireEvent.click(pageCheckbox());

    fireEvent.click(screen.getByRole("button", { name: new RegExp(`^${press} Visible one`) }));
    await confirm();
    await waitFor(() => expect(screen.queryByText("Visible one")).toBeNull());
    expect(screen.getByText("1 staged transaction selected")).toBeInTheDocument();

    // Every press after it named the row that had gone, and was refused.
    fireEvent.click(screen.getByRole("button", { name: "Commit selected" }));
    await waitFor(() => expect(asked).toHaveLength(2));
    expect(asked[1]!.stagedIds).toEqual([pageOne[1]!.id]);
  });
});

describe("a possible duplicate taken out of the selection", () => {
  it("takes the answer given for it along", async () => {
    const [copy, other] = pageOne as [StagedTransaction, StagedTransaction];
    const asked = stubLeavingQueue([{ ...copy, repeatsStagedRow: true }, other]);
    renderStaging();
    await screen.findByText("Visible one");
    fireEvent.click(pageCheckbox());
    fireEvent.click(screen.getByRole("checkbox", { name: "Commit possible duplicates" }));
    fireEvent.click(rowCheckbox("Visible one"));
    expect(screen.queryByRole("checkbox", { name: "Commit possible duplicates" })).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Commit selected" }));
    await waitFor(() => expect(asked).toHaveLength(1));
    expect(asked[0]).toEqual({ stagedIds: [other.id], allowDuplicates: false });
  });
});

/**
 * Taking every matching row walks the queue a page at a time, and there is time
 * to do something else while it does.
 */
describe("selecting every matching row while something else is pressed", () => {
  const walking = async () => {
    stubStagedQueue();
    const answer = globalThis.fetch;
    let letGo = () => {};
    const held = new Promise<void>((resolve) => {
      letGo = resolve;
    });
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const { searchParams } = new URL(String(input), window.location.origin);
        if (searchParams.get("page") === "2" && !searchParams.get("type")) await held;
        return answer(input, init);
      }),
    );
    renderStaging();
    await screen.findByText("Visible one");
    fireEvent.click(pageCheckbox());
    fireEvent.click(selectAllMatching()!);
    await waitFor(() =>
      expect(vi.mocked(fetch).mock.calls.some(([input]) => String(input).includes("page=2"))).toBe(
        true,
      ),
    );
    return async () => {
      letGo();
      await held;
      await new Promise((resolve) => setTimeout(resolve, 20));
    };
  };

  it("does not select the last filter's rows under the next one", async () => {
    const finish = await walking();
    fireEvent.change(screen.getByRole("combobox", { name: "Filter by type" }), {
      target: { value: "withdrawal" },
    });
    await waitFor(() => expect(screen.queryByText(/transactions selected$/)).toBeNull());
    await finish();
    expect(screen.queryByText(/transactions selected$/)).toBeNull();
  });

  it("does not select what was cleared", async () => {
    const finish = await walking();
    fireEvent.click(screen.getByRole("button", { name: "Clear selection" }));
    await finish();
    expect(screen.queryByText(/transactions selected$/)).toBeNull();
  });
});
