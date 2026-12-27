// @vitest-environment jsdom

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  Account,
  Category,
  PaginatedPage,
  Transaction,
  TransactionBulkEditResult,
  TransactionBulkSelectionPreview,
} from "../src/client/api.js";
import { TransactionBrowser } from "../src/client/TransactionBrowser.js";
import { BrowserRouter } from "../src/client/router.js";
import { TimezoneProvider } from "../src/client/timezone.js";

const checking: Account = {
  id: "11111111-1111-4111-8111-111111111111",
  name: "Checking",
  type: "checking",
  currency: "USD",
  openingDate: "2026-01-01",
  openingBalance: "0",
  version: 1,
  balance: "100",
  balancePresentation: { label: "Balance", amount: "100" },
};

const savings: Account = {
  ...checking,
  id: "22222222-2222-4222-8222-222222222222",
  name: "Savings",
};

const archivedAccount: Account = {
  ...checking,
  id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
  name: "Old account",
  archivedAt: "2026-01-01T00:00:00.000Z",
};

const groceries: Category = {
  id: "33333333-3333-4333-8333-333333333333",
  name: "Groceries",
  kind: "expense",
  version: 1,
};

const archivedCategory: Category = {
  ...groceries,
  id: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
  name: "Old category",
  archivedAt: "2026-01-01T00:00:00.000Z",
};

const allMatchingFingerprint = "a".repeat(64);
const afterExclusionFingerprint = "b".repeat(64);

const withdrawal: Transaction = {
  id: "44444444-4444-4444-8444-444444444444",
  type: "withdrawal",
  date: "2026-07-10",
  payee: "Market",
  description: "Food",
  categoryId: groceries.id,
  category: groceries,
  sourceAccountId: checking.id,
  sourceAccount: {
    id: checking.id,
    name: checking.name,
    currency: checking.currency,
  },
  sourceAmount: "12.34",
  sourceCurrency: "USD",
  version: 3,
  legs: [],
};

const deposit: Transaction = {
  id: "55555555-5555-4555-8555-555555555555",
  type: "deposit",
  date: "2026-07-11",
  payee: "Employer",
  description: null,
  destinationAccountId: checking.id,
  destinationAccount: {
    id: checking.id,
    name: checking.name,
    currency: checking.currency,
  },
  destinationAmount: "1000",
  destinationCurrency: "USD",
  version: 7,
  legs: [],
};

const transfer: Transaction = {
  id: "66666666-6666-4666-8666-666666666666",
  type: "transfer",
  date: "2026-07-12",
  payee: "Savings transfer",
  description: null,
  sourceAccountId: checking.id,
  destinationAccountId: savings.id,
  sourceAccount: {
    id: checking.id,
    name: checking.name,
    currency: checking.currency,
  },
  destinationAccount: {
    id: savings.id,
    name: savings.name,
    currency: savings.currency,
  },
  sourceAmount: "25",
  destinationAmount: "25",
  sourceCurrency: "USD",
  destinationCurrency: "USD",
  version: 2,
  legs: [],
};

function queryClient() {
  return new QueryClient({
    defaultOptions: {
      queries: { retry: false, staleTime: Number.POSITIVE_INFINITY },
      mutations: { retry: false },
    },
  });
}

function jsonResponse(value: unknown, status = 200) {
  return new Response(JSON.stringify(value), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function successfulBulkResult(updatedCount = 1): TransactionBulkEditResult {
  return {
    updatedCount,
    selectionCount: updatedCount,
    selectionFingerprint: "c".repeat(64),
    activeCount: updatedCount,
    deletedCount: 0,
    transferCount: 0,
    splitCount: 0,
    currencies: ["USD"],
    itemsTruncated: false,
    dryRun: false,
    items: [],
  };
}

const heading = {
  kind: "section",
  title: "Transactions",
  description: "For this test.",
} as const;

function renderBrowser(props: Partial<React.ComponentProps<typeof TransactionBrowser>> = {}) {
  window.history.replaceState(
    null,
    "",
    "/transactions?start=2026-07-01&end=2026-07-31&preset=custom",
  );
  const client = queryClient();
  render(
    <QueryClientProvider client={client}>
      <TimezoneProvider timezone="UTC">
        <BrowserRouter>
          <TransactionBrowser heading={heading} {...props} />
        </BrowserRouter>
      </TimezoneProvider>
    </QueryClientProvider>,
  );
  return client;
}

function baseFetch(
  onRequest?: (url: URL, init?: RequestInit) => Response | Promise<Response> | undefined,
) {
  return vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input), window.location.origin);
    const custom = await onRequest?.(url, init);
    if (custom) return custom;
    if (url.pathname === "/api/v1/transactions") {
      const page: PaginatedPage<Transaction> = {
        items: [withdrawal, deposit],
        nextCursor: null,
        page: 1,
        pageSize: 2,
        totalCount: 3,
        cursorAvailable: false,
        totalPages: 2,
      };
      return jsonResponse(page);
    }
    if (url.pathname === "/api/v1/accounts") {
      return jsonResponse([checking, savings, archivedAccount]);
    }
    if (url.pathname === "/api/v1/categories") {
      return jsonResponse([groceries, archivedCategory]);
    }
    if (url.pathname === "/api/v1/payees/suggestions") {
      return jsonResponse([]);
    }
    return new Response("Not found", { status: 404 });
  });
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("transaction mass selection", () => {
  it("supports row, loaded-page, and snapshotted all-filter selection in an account view", async () => {
    const previewBodies: Record<string, unknown>[] = [];
    const bulkBodies: Record<string, unknown>[] = [];
    vi.stubGlobal(
      "fetch",
      baseFetch((url, init) => {
        if (url.pathname === "/api/v1/transactions/bulk-selection") {
          const body = JSON.parse(String(init?.body)) as {
            excludedIds: string[];
          };
          previewBodies.push(body as unknown as Record<string, unknown>);
          const preview: TransactionBulkSelectionPreview = body.excludedIds.length
            ? {
                count: 1,
                fingerprint: afterExclusionFingerprint,
                activeCount: 1,
                deletedCount: 0,
                transferCount: 0,
                splitCount: 0,
                currencies: ["USD"],
                frozenCount: 0,
                frozenAccounts: [],
                accountDates: [],
              }
            : {
                count: 2,
                fingerprint: allMatchingFingerprint,
                activeCount: 2,
                deletedCount: 0,
                transferCount: 0,
                splitCount: 0,
                currencies: ["USD"],
                frozenCount: 0,
                frozenAccounts: [],
                accountDates: [],
              };
          return jsonResponse(preview);
        }
        if (url.pathname === "/api/v1/transactions/bulk-edit") {
          bulkBodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
          return jsonResponse(successfulBulkResult(1));
        }
        return undefined;
      }),
    );

    renderBrowser({ fixedAccountId: checking.id, showDateRange: false });

    const header = await screen.findByRole("checkbox", {
      name: "Select all transactions on this page",
    });
    const rows = screen.getAllByRole("checkbox", {
      name: /Select transaction /,
    });
    fireEvent.click(rows[0]!);
    expect(header).toHaveProperty("indeterminate", true);

    fireEvent.click(header);
    expect(rows[0]).toBeChecked();
    expect(rows[1]).toBeChecked();
    expect(screen.getByText("2 transactions selected")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Select all 3 matching" }));
    expect(
      await screen.findByText("2 transactions matching this view selected"),
    ).toBeInTheDocument();
    expect(previewBodies[0]).toMatchObject({
      filter: {
        start: "2026-07-01",
        end: "2026-07-31",
        accountId: checking.id,
        includeDeleted: false,
      },
      excludedIds: [],
    });

    fireEvent.click(rows[0]!);
    expect(rows[0]).not.toBeChecked();
    expect(header).toHaveProperty("indeterminate", true);
    expect(
      await screen.findByText("1 transaction matching this view selected"),
    ).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Edit selected" }));
    const dialog = screen.getByRole("dialog", { name: "Edit selected transactions" });
    fireEvent.click(within(dialog).getByText("Change date"));
    fireEvent.change(within(dialog).getByLabelText("New date"), {
      target: { value: "2026-07-20" },
    });
    fireEvent.click(within(dialog).getByRole("button", { name: "Apply changes" }));

    await waitFor(() => expect(bulkBodies).toHaveLength(1));
    expect(bulkBodies[0]).toMatchObject({
      selection: {
        mode: "filter",
        filter: {
          accountId: checking.id,
          start: "2026-07-01",
          end: "2026-07-31",
          includeDeleted: false,
        },
        excludedIds: [withdrawal.id],
        expectedCount: 1,
        expectedFingerprint: afterExclusionFingerprint,
      },
      patch: { date: "2026-07-20" },
      allowDuplicates: false,
      dryRun: false,
    });
  });

  it("sends only enabled fields and represents intentional clears as null", async () => {
    const bulkBodies: Record<string, unknown>[] = [];
    vi.stubGlobal(
      "fetch",
      baseFetch((url, init) => {
        if (url.pathname === "/api/v1/transactions/bulk-edit") {
          bulkBodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
          return jsonResponse(successfulBulkResult(2));
        }
        return undefined;
      }),
    );
    renderBrowser();

    const header = await screen.findByRole("checkbox", {
      name: "Select all transactions on this page",
    });
    fireEvent.click(header);
    fireEvent.click(screen.getByRole("button", { name: "Edit selected" }));
    const dialog = screen.getByRole("dialog", { name: "Edit selected transactions" });

    for (const label of [
      "Change date",
      "Change payee",
      "Change category",
      "Change account",
      "Change description",
      "Change notes",
      "Change type",
    ]) {
      fireEvent.click(within(dialog).getByText(label));
    }
    fireEvent.change(within(dialog).getByLabelText("New date"), {
      target: { value: "2026-07-25" },
    });
    fireEvent.change(within(dialog).getByLabelText("New payee"), {
      target: { value: "  New Payee  " },
    });
    fireEvent.change(within(dialog).getByLabelText("New account"), {
      target: { value: savings.id },
    });
    fireEvent.change(within(dialog).getByLabelText("New transaction type"), {
      target: { value: "deposit" },
    });
    expect(within(dialog).queryByRole("option", { name: /Old account/ })).not.toBeInTheDocument();
    expect(within(dialog).queryByRole("option", { name: "Old category" })).not.toBeInTheDocument();
    fireEvent.click(within(dialog).getByRole("button", { name: "Apply changes" }));

    await waitFor(() => expect(bulkBodies).toHaveLength(1));
    expect(bulkBodies[0]).toMatchObject({
      selection: {
        mode: "ids",
        items: [
          { id: withdrawal.id, expectedVersion: withdrawal.version },
          { id: deposit.id, expectedVersion: deposit.version },
        ],
      },
      patch: {
        date: "2026-07-25",
        payee: "New Payee",
        categoryId: null,
        accountId: savings.id,
        description: null,
        notes: null,
        type: "deposit",
      },
    });
    expect(String(bulkBodies[0]?.idempotencyKey)).toHaveLength(36);
  });

  it("adds and removes tags, and waits until each one can be named", async () => {
    const bulkBodies: Record<string, unknown>[] = [];
    const work = { id: "99999999-9999-4999-8999-999999999999", name: "Work", version: 1 };
    vi.stubGlobal(
      "fetch",
      baseFetch((url, init) => {
        if (url.pathname === "/api/v1/tags")
          return jsonResponse({ items: [work], nextCursor: null });
        if (url.pathname === "/api/v1/transactions/bulk-edit") {
          bulkBodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
          return jsonResponse(successfulBulkResult(2));
        }
        return undefined;
      }),
    );
    renderBrowser();

    fireEvent.click(
      await screen.findByRole("checkbox", { name: "Select all transactions on this page" }),
    );
    fireEvent.click(screen.getByRole("button", { name: "Edit selected" }));
    const dialog = within(screen.getByRole("dialog", { name: "Edit selected transactions" }));
    const apply = dialog.getByRole("button", { name: "Apply changes" });
    fireEvent.click(dialog.getByText("Add tags"));
    expect(apply).toHaveAccessibleDescription("Type a tag to add.");
    fireEvent.change(dialog.getByLabelText("Tag to add"), { target: { value: "Italy, WORK" } });

    fireEvent.click(dialog.getByText("Remove tags"));
    fireEvent.change(dialog.getByLabelText("Tag to remove"), { target: { value: "Wrok" } });
    expect(apply).toBeDisabled();
    expect(apply).toHaveAccessibleDescription("There is no tag called “Wrok”.");
    fireEvent.change(dialog.getByLabelText("Tag to remove"), { target: { value: "work" } });
    fireEvent.click(apply);

    await waitFor(() => expect(bulkBodies).toHaveLength(1));
    expect(bulkBodies[0]!.patch).toEqual({
      addTagIds: [work.id],
      addTagNames: ["Italy"],
      removeTagIds: [work.id],
    });
  });

  it("keeps common edits available but disables account and type for transfers", async () => {
    vi.stubGlobal(
      "fetch",
      baseFetch((url) => {
        if (url.pathname === "/api/v1/transactions") {
          return jsonResponse({
            items: [transfer],
            nextCursor: null,
            page: 1,
            pageSize: 1,
            totalCount: 1,
            cursorAvailable: false,
            totalPages: 1,
          });
        }
        return undefined;
      }),
    );
    renderBrowser();

    fireEvent.click(
      (
        await screen.findAllByRole("checkbox", {
          name: /Select transaction /,
        })
      )[0]!,
    );
    fireEvent.click(screen.getByRole("button", { name: "Edit selected" }));
    const dialog = screen.getByRole("dialog", { name: "Edit selected transactions" });

    expect(within(dialog).getByLabelText("Change account")).toBeDisabled();
    expect(within(dialog).getByLabelText("Change type")).toBeDisabled();
    expect(within(dialog).getByLabelText("Change date")).toBeEnabled();
    expect(
      within(dialog).getByText(/common details, but Account and Type are unavailable/),
    ).toBeInTheDocument();
  });

  it("bulk deletes the selection with the same id and version contract", async () => {
    const deleteBodies: Record<string, unknown>[] = [];
    vi.stubGlobal(
      "fetch",
      baseFetch((url, init) => {
        if (url.pathname === "/api/v1/transactions/bulk-delete") {
          deleteBodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
          return jsonResponse(successfulBulkResult());
        }
        return undefined;
      }),
    );
    renderBrowser();

    fireEvent.click((await screen.findAllByRole("checkbox", { name: /Select transaction / }))[0]!);
    fireEvent.click(screen.getByRole("button", { name: "Delete selected" }));

    // The confirmation is the app's own dialog, so it is on the page and has to
    // be answered the way a person would. Row actions are also called "Delete",
    // so the click is scoped to the dialog.
    const confirmation = await screen.findByRole("dialog", {
      name: /Delete these transactions/,
    });
    fireEvent.click(within(confirmation).getByRole("button", { name: "Delete transactions" }));

    await waitFor(() => expect(deleteBodies).toHaveLength(1));
    const body = deleteBodies[0]!;
    expect(body.selection).toMatchObject({
      mode: "ids",
      items: [{ id: withdrawal.id, expectedVersion: withdrawal.version }],
    });
    expect(body.dryRun).toBe(false);
    expect(typeof body.idempotencyKey).toBe("string");
  });

  it("does not delete when the confirmation is dismissed", async () => {
    const deleteBodies: unknown[] = [];
    vi.stubGlobal(
      "fetch",
      baseFetch((url) => {
        if (url.pathname === "/api/v1/transactions/bulk-delete") {
          deleteBodies.push(1);
          return jsonResponse(successfulBulkResult());
        }
        return undefined;
      }),
    );
    renderBrowser();

    fireEvent.click((await screen.findAllByRole("checkbox", { name: /Select transaction / }))[0]!);
    fireEvent.click(screen.getByRole("button", { name: "Delete selected" }));
    const confirmation = await screen.findByRole("dialog", {
      name: /Delete these transactions/,
    });
    fireEvent.click(within(confirmation).getByRole("button", { name: "Cancel" }));

    expect(deleteBodies).toHaveLength(0);
  });

  it("keeps the version captured at selection time after a background refetch", async () => {
    let listRequests = 0;
    const bulkBodies: Record<string, unknown>[] = [];
    vi.stubGlobal(
      "fetch",
      baseFetch((url, init) => {
        if (url.pathname === "/api/v1/transactions") {
          listRequests += 1;
          return jsonResponse({
            items: [
              listRequests === 1 ? withdrawal : { ...withdrawal, version: withdrawal.version + 1 },
            ],
            nextCursor: null,
            page: 1,
            pageSize: 1,
            totalCount: 2,
            cursorAvailable: false,
            totalPages: 2,
          });
        }
        if (url.pathname === "/api/v1/transactions/bulk-edit") {
          bulkBodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
          return jsonResponse(successfulBulkResult());
        }
        return undefined;
      }),
    );
    const client = renderBrowser();

    fireEvent.click(
      (
        await screen.findAllByRole("checkbox", {
          name: /Select transaction /,
        })
      )[0]!,
    );
    await client.invalidateQueries({ queryKey: ["transactions"] });
    await waitFor(() => expect(listRequests).toBeGreaterThanOrEqual(2));

    fireEvent.click(screen.getByRole("button", { name: "Edit selected" }));
    const dialog = screen.getByRole("dialog", { name: "Edit selected transactions" });
    fireEvent.click(within(dialog).getByText("Change description"));
    fireEvent.change(within(dialog).getByLabelText("New description"), {
      target: { value: "Version-safe edit" },
    });
    fireEvent.click(within(dialog).getByRole("button", { name: "Apply changes" }));

    await waitFor(() => expect(bulkBodies).toHaveLength(1));
    expect(bulkBodies[0]).toMatchObject({
      selection: {
        mode: "ids",
        items: [{ id: withdrawal.id, expectedVersion: withdrawal.version }],
      },
    });
  });

  /**
   * Allowing the duplicates is another request, so it has another key: under the
   * first one's, a server that had already answered it would refuse the second.
   */
  it("sends Apply anyway under a key of its own", async () => {
    const bulkBodies: Record<string, unknown>[] = [];
    vi.stubGlobal(
      "fetch",
      baseFetch((url, init) => {
        if (url.pathname === "/api/v1/transactions/bulk-edit") {
          const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
          bulkBodies.push(body);
          if (!body.allowDuplicates) {
            return jsonResponse(
              {
                error: {
                  code: "DUPLICATE",
                  message: "These changes may create duplicate transactions.",
                },
              },
              409,
            );
          }
          return jsonResponse(successfulBulkResult());
        }
        return undefined;
      }),
    );
    renderBrowser();

    const row = (
      await screen.findAllByRole("checkbox", {
        name: /Select transaction /,
      })
    )[0]!;
    fireEvent.click(row);
    fireEvent.click(screen.getByRole("button", { name: "Edit selected" }));
    const dialog = screen.getByRole("dialog", { name: "Edit selected transactions" });
    fireEvent.click(within(dialog).getByText("Change description"));
    fireEvent.change(within(dialog).getByLabelText("New description"), {
      target: { value: "Potential duplicate" },
    });
    fireEvent.click(within(dialog).getByRole("button", { name: "Apply changes" }));

    const applyAnyway = await within(dialog).findByRole("button", {
      name: "Apply anyway",
    });
    fireEvent.click(applyAnyway);
    await waitFor(() => expect(bulkBodies).toHaveLength(2));
    expect(bulkBodies.map((body) => body.allowDuplicates)).toEqual([false, true]);
    expect(bulkBodies[0]?.idempotencyKey).not.toBe(bulkBodies[1]?.idempotencyKey);
  });

  it("refreshes a stale all-filter snapshot before allowing a retry", async () => {
    let previewRequests = 0;
    const bulkBodies: Record<string, unknown>[] = [];
    vi.stubGlobal(
      "fetch",
      baseFetch((url, init) => {
        if (url.pathname === "/api/v1/transactions/bulk-selection") {
          previewRequests += 1;
          return jsonResponse({
            count: previewRequests === 1 ? 2 : 3,
            fingerprint: previewRequests === 1 ? "d".repeat(64) : "e".repeat(64),
            activeCount: previewRequests === 1 ? 2 : 3,
            deletedCount: 0,
            transferCount: 0,
            splitCount: 0,
            currencies: ["USD"],
            frozenCount: 0,
            frozenAccounts: [],
            accountDates: [],
          } satisfies TransactionBulkSelectionPreview);
        }
        if (url.pathname === "/api/v1/transactions/bulk-edit") {
          const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
          bulkBodies.push(body);
          if (bulkBodies.length === 1) {
            return jsonResponse(
              {
                error: {
                  code: "STALE_VERSION",
                  message: "The selection changed.",
                },
              },
              409,
            );
          }
          return jsonResponse(successfulBulkResult(3));
        }
        return undefined;
      }),
    );
    renderBrowser();

    fireEvent.click(
      await screen.findByRole("checkbox", {
        name: "Select all transactions on this page",
      }),
    );
    fireEvent.click(screen.getByRole("button", { name: "Select all 3 matching" }));
    await screen.findByText("2 transactions matching this view selected");
    fireEvent.click(screen.getByRole("button", { name: "Edit selected" }));
    const dialog = screen.getByRole("dialog", { name: "Edit selected transactions" });
    fireEvent.click(within(dialog).getByText("Change description"));
    fireEvent.change(within(dialog).getByLabelText("New description"), {
      target: { value: "Snapshot retry" },
    });
    fireEvent.click(within(dialog).getByRole("button", { name: "Apply changes" }));

    expect(
      await within(dialog).findByText(/matching transaction set changed/i),
    ).toBeInTheDocument();
    await within(dialog).findByText("3 transactions matching this view will be edited.");
    fireEvent.click(within(dialog).getByRole("button", { name: "Apply changes" }));

    await waitFor(() => expect(bulkBodies).toHaveLength(2));
    expect(bulkBodies[0]).toMatchObject({
      selection: { expectedFingerprint: "d".repeat(64), expectedCount: 2 },
    });
    expect(bulkBodies[1]).toMatchObject({
      selection: { expectedFingerprint: "e".repeat(64), expectedCount: 3 },
    });
    // The rows were read again, so it is a different request, and the server
    // refuses a key that arrives with one.
    expect(bulkBodies[1]?.idempotencyKey).not.toBe(bulkBodies[0]?.idempotencyKey);
  });

  it("clears an explicit stale selection so old versions cannot be retried", async () => {
    vi.stubGlobal(
      "fetch",
      baseFetch((url) => {
        if (url.pathname === "/api/v1/transactions/bulk-edit") {
          return jsonResponse(
            {
              error: {
                code: "STALE_VERSION",
                message: "The selected transaction changed.",
              },
            },
            409,
          );
        }
        return undefined;
      }),
    );
    renderBrowser();

    const row = (
      await screen.findAllByRole("checkbox", {
        name: /Select transaction /,
      })
    )[0]!;
    fireEvent.click(row);
    fireEvent.click(screen.getByRole("button", { name: "Edit selected" }));
    const dialog = screen.getByRole("dialog", { name: "Edit selected transactions" });
    fireEvent.click(within(dialog).getByText("Change description"));
    fireEvent.change(within(dialog).getByLabelText("New description"), {
      target: { value: "Will be stale" },
    });
    fireEvent.click(within(dialog).getByRole("button", { name: "Apply changes" }));

    expect(
      await screen.findByText(/review the refreshed list and select the transactions again/i),
    ).toBeInTheDocument();
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(row).not.toBeChecked();
  });

  // The reset that clears a selection keys off the filter fingerprint, and the
  // function it calls first has to keep the same identity between renders. Were
  // it rebuilt each time, the effect would read every render as a new filter,
  // write a fresh empty selection, and go round again — a screen that never
  // settles and a checkbox that will not stay ticked.
  it("keeps a selection across renders that leave the filter alone", async () => {
    vi.stubGlobal("fetch", baseFetch());
    renderBrowser({ fixedAccountId: checking.id, showDateRange: false });

    const rows = await screen.findAllByRole("checkbox", {
      name: /Select transaction /,
    });
    fireEvent.click(rows[0]!);
    fireEvent.click(rows[1]!);
    expect(screen.getByText("2 transactions selected")).toBeInTheDocument();

    // Opening and closing the mass editor renders repeatedly and changes no
    // filter, so the selection it is about has to survive it.
    fireEvent.click(screen.getByRole("button", { name: "Edit selected" }));
    const dialog = await screen.findByRole("dialog", {
      name: "Edit selected transactions",
    });
    expect(screen.getByText("2 transactions selected")).toBeInTheDocument();
    fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
    expect(screen.getByText("2 transactions selected")).toBeInTheDocument();

    // And a filter that really does move still drops it, because a selection
    // made against one view means nothing against another.
    fireEvent.change(screen.getByLabelText("Filter by type"), {
      target: { value: "deposit" },
    });
    await waitFor(() => expect(screen.queryByText(/transactions selected/)).toBeNull());
  });
});
