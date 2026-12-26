// @vitest-environment jsdom

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  Account,
  Category,
  PaginatedPage,
  StagedBulkEditResult,
  StagedTransaction,
} from "../src/client/api.js";
import type { StagedDraft } from "../src/shared/domain.js";
import StagingPage from "../src/client/pages/StagingPage.js";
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
  balance: "0",
  balancePresentation: { label: "Balance", amount: "0" },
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

const euros: Account = {
  ...checking,
  id: "88888888-8888-4888-8888-888888888888",
  name: "Euro account",
  currency: "EUR",
};

const groceries: Category = {
  id: "33333333-3333-4333-8333-333333333333",
  name: "Groceries",
  kind: "expense",
  version: 1,
};

const archivedCategory: Category = {
  ...groceries,
  id: "44444444-4444-4444-8444-444444444440",
  name: "Old category",
  archivedAt: "2026-01-01T00:00:00.000Z",
};

function staged(
  id: string,
  draft: StagedDraft,
  version = 1,
  validationIssues: StagedTransaction["validationIssues"] = [],
): StagedTransaction {
  return {
    id,
    draft,
    validationIssues,
    importBatchId: null,
    version,
    status: "staged",
    createdAt: "2026-07-30T12:00:00.000Z",
  };
}

const withdrawal = staged(
  "44444444-4444-4444-8444-444444444444",
  {
    type: "withdrawal",
    date: "2026-07-30",
    payee: "Market",
    fromAccountId: checking.id,
    amount: "10.00",
  },
  3,
);

const deposit = staged(
  "55555555-5555-4555-8555-555555555555",
  {
    type: "deposit",
    date: "2026-07-29",
    payee: "Employer",
    toAccountId: checking.id,
    amount: "1000.00",
  },
  7,
);

const transfer = staged("66666666-6666-4666-8666-666666666666", {
  type: "transfer",
  date: "2026-07-28",
  payee: "To savings",
  fromAccountId: checking.id,
  toAccountId: savings.id,
  amount: "25.00",
});

// The row a parser could not read: it kept what it managed and nothing else.
const untyped = staged(
  "77777777-7777-4777-8777-777777777777",
  { date: "2026-07-27", payee: "Unreadable line" },
  2,
  [{ field: "type", message: "Type is required" }],
);

function queryClient() {
  return new QueryClient({
    defaultOptions: {
      queries: { retry: false, staleTime: Number.POSITIVE_INFINITY },
      mutations: { retry: false },
    },
  });
}

const jsonResponse = (value: unknown, status = 200) =>
  new Response(JSON.stringify(value), {
    status,
    headers: { "Content-Type": "application/json" },
  });

const bulkResult = (updatedCount: number): StagedBulkEditResult => ({
  dryRun: false,
  updatedCount,
  validCount: updatedCount,
  invalidCount: 0,
  items: [],
});

/** Serves one page of the queue and records every bulk-edit body sent. */
function stubQueue(
  rows: StagedTransaction[],
  onBulkEdit: () => Response = () => jsonResponse(bulkResult(rows.length)),
  onCommit: () => Response = () => new Response("Not found", { status: 404 }),
) {
  const bulkBodies: Record<string, unknown>[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input), window.location.origin);
      if (url.pathname === "/api/v1/staged-transactions") {
        const page: PaginatedPage<StagedTransaction> = {
          items: rows,
          nextCursor: null,
          page: 1,
          pageSize: rows.length,
          totalCount: rows.length,
          cursorAvailable: false,
          totalPages: 1,
        };
        return jsonResponse(page);
      }
      if (url.pathname === "/api/v1/staged-transactions/commit") return onCommit();
      if (url.pathname === "/api/v1/staged-transactions/bulk-edit") {
        bulkBodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
        return onBulkEdit();
      }
      if (url.pathname === "/api/v1/import-batches") {
        return jsonResponse({ items: [], nextCursor: null });
      }
      if (url.pathname === "/api/v1/accounts") {
        return jsonResponse([checking, savings, euros, archivedAccount]);
      }
      if (url.pathname === "/api/v1/categories") return jsonResponse([groceries, archivedCategory]);
      if (url.pathname === "/api/v1/payees/suggestions") return jsonResponse([]);
      return new Response("Not found", { status: 404 });
    }),
  );
  return bulkBodies;
}

function renderStaging(filter = "") {
  window.history.replaceState(null, "", `/staged?start=2026-07-01&end=2026-07-31${filter}`);
  render(
    <QueryClientProvider client={queryClient()}>
      <TimezoneProvider timezone="UTC">
        <BrowserRouter>
          <StagingPage />
        </BrowserRouter>
      </TimezoneProvider>
    </QueryClientProvider>,
  );
}

const select = (payee: string) =>
  fireEvent.click(screen.getByRole("checkbox", { name: new RegExp(`^Select ${payee}`) }));

async function openEditor() {
  fireEvent.click(screen.getByRole("button", { name: /Edit selected/ }));
  return screen.getByRole("dialog", { name: "Edit selected staged rows" });
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("editing staged rows in bulk", () => {
  it("sends only the fields that were switched on, with the versions they were read at", async () => {
    const bulkBodies = stubQueue([withdrawal, deposit]);
    renderStaging();
    expect(await screen.findByText("Market")).toBeInTheDocument();

    select("Market");
    select("Employer");
    const dialog = await openEditor();
    expect(within(dialog).getByText("2 selected staged rows will be edited.")).toBeInTheDocument();

    fireEvent.click(within(dialog).getByText("Change category"));
    fireEvent.change(within(dialog).getByLabelText("New category"), {
      target: { value: groceries.id },
    });
    fireEvent.click(within(dialog).getByRole("button", { name: "Apply changes" }));

    await waitFor(() => expect(bulkBodies).toHaveLength(1));
    expect(bulkBodies[0]).toMatchObject({
      selection: {
        mode: "ids",
        items: [
          { id: withdrawal.id, expectedVersion: 3 },
          { id: deposit.id, expectedVersion: 7 },
        ],
      },
      patch: { categoryId: groceries.id },
      dryRun: false,
    });
    // Date, payee, account, description, notes and type were never touched, so
    // none of them may appear: an absent key leaves the draft alone, and a
    // present one overwrites it.
    expect(Object.keys((bulkBodies[0] as { patch: object }).patch)).toEqual(["categoryId"]);
  });

  it("adds a tag by name, which nothing here has until the rows are committed", async () => {
    const bulkBodies = stubQueue([withdrawal, deposit]);
    renderStaging();
    expect(await screen.findByText("Market")).toBeInTheDocument();
    select("Market");
    const dialog = within(await openEditor());
    fireEvent.click(dialog.getByText("Add tags"));
    fireEvent.change(dialog.getByLabelText("Tag to add"), { target: { value: "Italy" } });
    fireEvent.click(dialog.getByRole("button", { name: "Apply changes" }));
    await waitFor(() => expect(bulkBodies).toHaveLength(1));
    expect(bulkBodies[0]!.patch).toEqual({ addTagNames: ["Italy"] });
  });

  it("represents an emptied field as an explicit clear", async () => {
    const bulkBodies = stubQueue([withdrawal]);
    renderStaging();
    expect(await screen.findByText("Market")).toBeInTheDocument();

    select("Market");
    const dialog = await openEditor();
    fireEvent.click(within(dialog).getByText("Change category"));
    fireEvent.click(within(dialog).getByText("Change notes"));
    fireEvent.click(within(dialog).getByRole("button", { name: "Apply changes" }));

    await waitFor(() => expect(bulkBodies).toHaveLength(1));
    expect((bulkBodies[0] as { patch: Record<string, unknown> }).patch).toEqual({
      categoryId: null,
      notes: null,
    });
  });

  // A transfer has two accounts, so there is no single one to move and no answer
  // for which side survives becoming a deposit.
  it("withholds account and type while a transfer is selected", async () => {
    stubQueue([withdrawal, transfer]);
    renderStaging();
    expect(await screen.findByText("To savings")).toBeInTheDocument();

    select("Market");
    select("To savings");
    const dialog = await openEditor();

    expect(within(dialog).getByText(/This selection contains 1 transfer\./)).toBeInTheDocument();
    expect(within(dialog).getByRole("checkbox", { name: "Change account" })).toBeDisabled();
    expect(within(dialog).getByRole("checkbox", { name: "Change type" })).toBeDisabled();
    // Everything they do share stays available.
    expect(within(dialog).getByRole("checkbox", { name: "Change payee" })).toBeEnabled();
  });

  it("says a new category is left off the transfers", async () => {
    stubQueue([withdrawal, transfer]);
    renderStaging();
    expect(await screen.findByText("To savings")).toBeInTheDocument();
    select("Market");
    select("To savings");
    const dialog = await openEditor();
    expect(within(dialog).queryByText(/filed under no category/)).toBeNull();
    fireEvent.click(within(dialog).getByText("Change category"));
    expect(within(dialog).getByText(/A transfer is filed under no category/)).toBeInTheDocument();
  });

  // 200 euros moved to a dollar account was 200 dollars, with nothing said.
  it("offers only accounts in the rows' own currency", async () => {
    stubQueue([withdrawal]);
    renderStaging();
    expect(await screen.findByText("Market")).toBeInTheDocument();
    select("Market");
    const dialog = await openEditor();
    fireEvent.click(within(dialog).getByText("Change account"));
    expect(within(dialog).getByRole("option", { name: /Savings/ })).toBeEnabled();
    expect(within(dialog).getByRole("option", { name: /Euro account/ })).toBeDisabled();
    expect(within(dialog).getByText(/Only accounts using USD are available/)).toBeInTheDocument();
  });

  it("changes no account across two currencies", async () => {
    stubQueue([
      withdrawal,
      { ...deposit, draft: { ...deposit.draft, toAccountId: euros.id } } as StagedTransaction,
    ]);
    renderStaging();
    expect(await screen.findByText("Market")).toBeInTheDocument();
    select("Market");
    select("Employer");
    const dialog = await openEditor();
    expect(within(dialog).getByRole("checkbox", { name: "Change account" })).toBeDisabled();
    expect(within(dialog).getByText(/in more than one currency/)).toBeInTheDocument();
  });

  it("will not set an account on a row that has no type until the type is set too", async () => {
    const bulkBodies = stubQueue([untyped]);
    renderStaging();
    expect(await screen.findByText("Unreadable line")).toBeInTheDocument();

    select("Unreadable line");
    const dialog = await openEditor();
    fireEvent.click(within(dialog).getByText("Change account"));
    fireEvent.change(within(dialog).getByLabelText("New account"), {
      target: { value: checking.id },
    });

    const apply = within(dialog).getByRole("button", { name: "Apply changes" });
    expect(apply).toBeDisabled();
    // The cause that applies, not the sentence about currencies: a row that
    // names no account has none.
    expect(apply).toHaveAccessibleDescription(
      "Some selected rows have no type yet. Turn on Change type to set an account on them.",
    );

    fireEvent.click(within(dialog).getByText("Change type"));
    fireEvent.change(within(dialog).getByLabelText("New transaction type"), {
      target: { value: "withdrawal" },
    });
    expect(apply).toBeEnabled();

    fireEvent.click(apply);
    await waitFor(() => expect(bulkBodies).toHaveLength(1));
    expect((bulkBodies[0] as { patch: Record<string, unknown> }).patch).toEqual({
      accountId: checking.id,
      type: "withdrawal",
    });
  });

  it("asks for an account when the field is on and none is chosen", async () => {
    stubQueue([withdrawal]);
    renderStaging();
    expect(await screen.findByText("Market")).toBeInTheDocument();

    select("Market");
    const dialog = await openEditor();
    fireEvent.click(within(dialog).getByText("Change account"));
    const apply = within(dialog).getByRole("button", { name: "Apply changes" });
    expect(apply).toBeDisabled();
    expect(apply).toHaveAccessibleDescription("Choose an account.");
  });

  it("refuses to submit nothing", async () => {
    stubQueue([withdrawal]);
    renderStaging();
    expect(await screen.findByText("Market")).toBeInTheDocument();

    select("Market");
    const dialog = await openEditor();
    expect(within(dialog).getByRole("button", { name: "Apply changes" })).toBeDisabled();
  });

  it("leaves an archived account or category out of the list", async () => {
    stubQueue([withdrawal]);
    renderStaging();
    expect(await screen.findByText("Market")).toBeInTheDocument();

    select("Market");
    const dialog = await openEditor();
    fireEvent.click(within(dialog).getByText("Change account"));
    const options = within(within(dialog).getByLabelText("New account")).getAllByRole("option");
    expect(options.map((option) => option.textContent)).toEqual([
      "Choose an account",
      "Checking (USD)",
      "Savings (USD)",
      "Euro account (EUR)",
    ]);

    fireEvent.click(within(dialog).getByText("Change category"));
    const filed = within(within(dialog).getByLabelText("New category")).getAllByRole("option");
    expect(filed.map((option) => option.textContent)).toEqual([
      "Uncategorized (clear)",
      "Groceries",
    ]);
  });

  it("says how the queue looks afterwards and drops the selection", async () => {
    stubQueue([withdrawal, deposit], () =>
      jsonResponse({
        dryRun: false,
        updatedCount: 2,
        validCount: 1,
        invalidCount: 1,
        items: [],
      } satisfies StagedBulkEditResult),
    );
    renderStaging();
    expect(await screen.findByText("Market")).toBeInTheDocument();

    select("Market");
    select("Employer");
    const dialog = await openEditor();
    fireEvent.click(within(dialog).getByText("Change payee"));
    fireEvent.change(within(dialog).getByLabelText("New payee"), {
      target: { value: "Corner Shop" },
    });
    fireEvent.click(within(dialog).getByRole("button", { name: "Apply changes" }));

    expect(
      await screen.findByText(
        "2 staged rows updated. 1 ready to commit, 1 still needing attention.",
      ),
    ).toBeInTheDocument();
    expect(screen.queryByText("2 staged transactions selected")).not.toBeInTheDocument();
  });

  // A row that moved underneath makes the whole request stale. Leaving the
  // captured versions on screen would fail every retry the same way.
  it("clears a stale selection and says to look again", async () => {
    stubQueue([withdrawal], () =>
      jsonResponse(
        {
          error: {
            code: "STALE_VERSION",
            message: "A staged transaction changed",
          },
        },
        409,
      ),
    );
    renderStaging();
    expect(await screen.findByText("Market")).toBeInTheDocument();

    select("Market");
    const dialog = await openEditor();
    fireEvent.click(within(dialog).getByText("Change payee"));
    fireEvent.change(within(dialog).getByLabelText("New payee"), {
      target: { value: "Corner Shop" },
    });
    fireEvent.click(within(dialog).getByRole("button", { name: "Apply changes" }));

    expect(
      await screen.findByText(
        "A selected row changed. Review the refreshed queue and select the rows again.",
      ),
    ).toBeInTheDocument();
    expect(screen.queryByText("1 staged transaction selected")).not.toBeInTheDocument();
  });
});

describe("committing staged rows in bulk", () => {
  /**
   * The selection holds each row as it was ticked, so after one refusal every
   * press and every new tick sent the version that had just been refused.
   */
  it("lets go of a selection that changed underneath, and reads the queue again", async () => {
    const changed = "A staged row changed since you selected it";
    stubQueue([withdrawal], undefined, () =>
      jsonResponse({ error: { code: "STALE_VERSION", message: changed } }, 409),
    );
    renderStaging();
    expect(await screen.findByText("Market")).toBeInTheDocument();
    select("Market");
    const reads = () =>
      vi
        .mocked(globalThis.fetch)
        .mock.calls.filter(([input]) => String(input).includes("/staged-transactions?")).length;
    const before = reads();
    fireEvent.click(screen.getByRole("button", { name: "Commit selected" }));
    expect(await screen.findByText(new RegExp(changed))).toBeInTheDocument();
    await waitFor(() =>
      expect(screen.getByRole("checkbox", { name: /^Select Market/ })).not.toBeChecked(),
    );
    await waitFor(() => expect(reads()).toBeGreaterThan(before));
  });
});

/**
 * A link can name a batch with nothing left to review. The filter showed "All
 * batches" over a queue it had narrowed to nothing.
 */
it("shows the batch a link asked for when the list has no such batch", async () => {
  stubQueue([]);
  renderStaging("&importBatchId=99999999-9999-4999-8999-999999999999");
  const filter = await screen.findByLabelText("Filter by import batch");
  expect(filter).toHaveValue("99999999-9999-4999-8999-999999999999");
  await waitFor(() => expect(filter).toHaveDisplayValue("A batch with nothing left in the queue"));
});
