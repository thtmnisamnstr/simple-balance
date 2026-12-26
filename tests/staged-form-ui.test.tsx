// @vitest-environment jsdom

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Account, PaginatedPage, StagedTransaction } from "../src/client/api.js";
import { TransactionForm } from "../src/client/forms.js";
import StagingPage from "../src/client/pages/StagingPage.js";
import { BrowserRouter } from "../src/client/router.js";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const account: Account = {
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
  ...account,
  id: "55555555-5555-4555-8555-555555555555",
  name: "Savings",
};

const malformedStage: StagedTransaction = {
  id: "22222222-2222-4222-8222-222222222222",
  draft: {
    type: { nested: "withdrawal" },
    date: ["2026-07-30"],
    description: { text: "Groceries" },
    payee: ["Market"],
    categoryId: { id: "category" },
    notes: { unsafe: true },
    fromAccountId: ["account"],
    amount: { value: "12.34" },
  },
  validationIssues: [{ field: "draft", message: "Malformed draft" }],
  version: 1,
  status: "staged",
  createdAt: "2026-07-30T12:00:00.000Z",
};

/**
 * An agent may stage a row naming its category by name and no id, and a CSV
 * import defers the name the same way when the token may only stage. Opening
 * such a row to review it and pressing Save used to write null over the name,
 * and the row then committed uncategorized.
 */
describe("a staged row filed by category name", () => {
  const namedStage: StagedTransaction = {
    id: "33333333-3333-4333-8333-333333333333",
    draft: {
      type: "withdrawal",
      date: "2026-07-30",
      payee: "Market",
      description: null,
      notes: null,
      fromAccountId: account.id,
      amount: "12.34",
      categoryName: "Groceries",
    },
    validationIssues: [],
    version: 1,
    status: "staged",
    createdAt: "2026-07-30T12:00:00.000Z",
  };

  const renderStaged = (
    staged: StagedTransaction,
    onBody: (body: { draft?: Record<string, unknown> }) => void,
  ) => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = new URL(String(input), window.location.origin);
        if (url.pathname.startsWith("/api/v1/staged-transactions/")) {
          onBody(JSON.parse(String(init?.body)));
          return new Response(JSON.stringify(staged), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        }
        return new Response("[]", {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }),
    );
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
    });
    client.setQueryData(["payees", "suggestions", ""], []);
    return render(
      <QueryClientProvider client={client}>
        <TransactionForm
          accounts={[account, savings]}
          categories={[]}
          staged={staged}
          onDone={() => undefined}
        />
      </QueryClientProvider>,
    );
  };

  /**
   * The row as it arrived, which `list_staged_transactions` always returned to
   * an agent and the browser never showed a person. A recurrence's name is the
   * one key left out, because the row already says which recurrence made it.
   */
  it("shows what the row was read from, as text", () => {
    renderStaged(
      {
        ...namedStage,
        rawData: {
          Description: "ACME*STORE 1234 <b>bold</b>",
          Amount: "-12.34",
          recurrence: {
            recurrenceId: "44444444-4444-4444-8444-444444444444",
            recurrenceName: "Rent",
            occurrenceDate: "2026-07-01",
          },
        },
      },
      () => undefined,
    );
    const arrived = screen.getByRole("region", { name: "As it arrived" });
    expect(arrived).toHaveTextContent("DescriptionACME*STORE 1234 <b>bold</b>");
    expect(arrived).toHaveTextContent("Amount-12.34");
    expect(arrived).not.toHaveTextContent("Rent");
    expect(arrived.querySelector("b")).toBeNull();
  });

  it("shows no such section for a row that arrived with nothing", () => {
    renderStaged(namedStage, () => undefined);
    expect(screen.queryByRole("region", { name: "As it arrived" })).toBeNull();
  });

  it("shows the name in the picker", () => {
    renderStaged(namedStage, () => undefined);
    expect(screen.getByPlaceholderText("Type to search or add")).toHaveValue("Groceries");
  });

  it("sends it back on save rather than clearing it", async () => {
    let body: { draft?: Record<string, unknown> } | undefined;
    renderStaged(namedStage, (next) => (body = next));
    fireEvent.click(screen.getByRole("button", { name: "Save changes" }));
    await waitFor(() => expect(body).toBeDefined());
    expect(body?.draft).toMatchObject({ categoryName: "Groceries" });
  });

  // A transfer may carry a category — it has no counter-account side, so the
  // picker is not rendered — and what the row arrived saying is kept. "Not
  // shown" is not a reason to erase it, which is what a CSV round trip of a
  // categorized transfer depends on.
  it("keeps the category the row arrived with when it is made a transfer", async () => {
    let body: { draft?: Record<string, unknown> } | undefined;
    renderStaged(namedStage, (next) => (body = next));
    fireEvent.click(screen.getByRole("radio", { name: /Transfer/ }));
    expect(screen.queryByPlaceholderText("Type to search or add")).toBeNull();
    fireEvent.change(screen.getByLabelText("To account"), { target: { value: savings.id } });
    fireEvent.click(screen.getByRole("button", { name: "Save changes" }));
    await waitFor(() => expect(body).toBeDefined());
    expect(body?.draft).toMatchObject({ categoryName: "Groceries" });
  });

  // A name typed into the picker and then hidden by a type change is the other
  // case, and it must not create a category on save: nothing on screen says it
  // is still there.
  it("drops a name typed into a picker the type change then hid", async () => {
    let body: { draft?: Record<string, unknown> } | undefined;
    const uncategorized = {
      ...namedStage,
      draft: { ...(namedStage.draft as object), categoryName: undefined },
    } as StagedTransaction;
    renderStaged(uncategorized, (next) => (body = next));
    fireEvent.change(screen.getByPlaceholderText("Type to search or add"), {
      target: { value: "Typed By Hand" },
    });
    fireEvent.click(screen.getByRole("radio", { name: /Transfer/ }));
    fireEvent.change(screen.getByLabelText("To account"), { target: { value: savings.id } });
    fireEvent.click(screen.getByRole("button", { name: "Save changes" }));
    await waitFor(() => expect(body).toBeDefined());
    expect(body?.draft).toMatchObject({ categoryId: null, categoryName: null });
  });

  /**
   * The first account in the list was filled in for a row that named none, so
   * opening one to fix its payee and pressing Save filed it against an account
   * nobody chose, under the words "Ready to commit".
   */
  it("leaves the account empty on a row that names none", async () => {
    let body: { draft?: Record<string, unknown> } | undefined;
    renderStaged(
      {
        ...namedStage,
        draft: { ...(namedStage.draft as object), fromAccountId: undefined },
      } as StagedTransaction,
      (next) => (body = next),
    );
    const picker = screen.getByLabelText("Account");
    expect(picker).toHaveValue("");
    expect(picker).toBeRequired();
    // And a blank is refused rather than sent.
    fireEvent.click(screen.getByRole("button", { name: "Save changes" }));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(body).toBeUndefined();
  });

  it("keeps the account chosen when the kind of entry changes", () => {
    renderStaged(
      {
        ...namedStage,
        draft: { ...(namedStage.draft as object), fromAccountId: savings.id },
      } as StagedTransaction,
      () => undefined,
    );
    expect(screen.getByLabelText("Account")).toHaveValue(savings.id);
    fireEvent.click(screen.getByRole("radio", { name: /Deposit/ }));
    expect(screen.getByLabelText("Account")).toHaveValue(savings.id);
    fireEvent.click(screen.getByRole("radio", { name: /Withdrawal/ }));
    expect(screen.getByLabelText("Account")).toHaveValue(savings.id);
  });
});

describe("staged transaction editor", () => {
  it("renders malformed object and array fields as safe empty inputs", () => {
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    queryClient.setQueryData(["payees", "suggestions", ""], []);

    const { container } = render(
      <QueryClientProvider client={queryClient}>
        <TransactionForm
          accounts={[account]}
          categories={[]}
          staged={malformedStage}
          onDone={() => undefined}
        />
      </QueryClientProvider>,
    );

    expect(screen.getByLabelText("Date")).toHaveValue("");
    expect(screen.getByLabelText(/Description/)).toHaveValue("");
    expect(screen.getByLabelText("Payee")).toHaveValue("");
    // No currency, because the row names no account that has one.
    expect(screen.getByLabelText("Amount")).toHaveValue("");
    expect(container.querySelector("textarea")).toHaveValue("");
  });

  it("renders a malformed staged row without passing unknown values to React", () => {
    window.history.replaceState(null, "", "/staged?start=2026-07-01&end=2026-07-30");
    const queryClient = new QueryClient({
      defaultOptions: {
        queries: { retry: false, staleTime: Number.POSITIVE_INFINITY },
      },
    });
    const page: PaginatedPage<StagedTransaction> = {
      items: [malformedStage],
      nextCursor: null,
      page: 1,
      pageSize: 100,
      totalCount: 1,
      cursorAvailable: false,
      totalPages: 1,
    };
    queryClient.setQueryData(["import-batches", "active"], {
      pages: [{ items: [], nextCursor: null }],
      pageParams: [undefined],
    });
    queryClient.setQueryData(
      [
        "staged",
        {
          search: undefined,
          validity: undefined,
          accountId: undefined,
          importBatchId: undefined,
          start: "2026-07-01",
          end: "2026-07-30",
          limit: "100",
        },
        1,
        { field: "date", direction: "desc" },
      ],
      page,
    );
    queryClient.setQueryData(["accounts"], [account]);
    queryClient.setQueryData(["categories"], []);

    render(
      <QueryClientProvider client={queryClient}>
        <BrowserRouter>
          <StagingPage />
        </BrowserRouter>
      </QueryClientProvider>,
    );

    expect(screen.getByText("Incomplete row")).toBeInTheDocument();
    expect(screen.getByText("Unknown type")).toBeInTheDocument();
    expect(screen.getByText("Unknown account")).toBeInTheDocument();
  });
});
