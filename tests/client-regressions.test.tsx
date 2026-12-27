// @vitest-environment jsdom

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  Account,
  Category,
  ImportBatchSummary,
  Page,
  PaginatedPage,
  StagedTransaction,
  Transaction,
} from "../src/client/api.js";
import { TransactionBrowser } from "../src/client/TransactionBrowser.js";
import { AccountForm, TransactionForm, draftFromTransaction } from "../src/client/forms.js";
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

const groceriesCategory: Category = {
  id: "22222222-2222-4222-8222-222222222222",
  name: "Groceries",
  kind: "expense",
  version: 1,
};

const groceryTransaction: Transaction = {
  id: "33333333-3333-4333-8333-333333333333",
  type: "withdrawal",
  date: "2026-07-30",
  payee: "Acme Market",
  description: null,
  categoryId: groceriesCategory.id,
  category: groceriesCategory,
  sourceAccountId: checkingAccount.id,
  sourceAccount: {
    id: checkingAccount.id,
    name: checkingAccount.name,
    currency: checkingAccount.currency,
  },
  sourceAmount: "12.34",
  sourceCurrency: "USD",
  version: 1,
  legs: [],
};

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe("account opening balances", () => {
  it("round-trips a positive liability credit without changing its sign", async () => {
    const card: Account = {
      ...checkingAccount,
      id: "22222222-2222-4222-8222-222222222222",
      name: "Credit card",
      type: "credit_card",
      openingBalance: "42.50",
      balance: "42.50",
      balancePresentation: { label: "Credit balance", amount: "42.50" },
    };
    let requestBody: Record<string, unknown> | undefined;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
        requestBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
        return new Response(JSON.stringify(card), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }),
    );

    const client = queryClient();
    client.setQueryData(["accounts"], [card]);
    const { container } = render(
      <QueryClientProvider client={client}>
        <TimezoneProvider timezone="UTC">
          <AccountForm account={card} defaultCurrency="USD" onDone={() => undefined} />
        </TimezoneProvider>
      </QueryClientProvider>,
    );

    expect(screen.getByLabelText("Starting balance type")).toHaveValue("credit");
    expect(screen.getByLabelText(/^Starting amount/)).toHaveValue("42.50");
    fireEvent.submit(container.querySelector("form")!);

    await waitFor(() => {
      expect(requestBody?.openingBalance).toBe("42.50");
    });
  });

  it("preserves an amount owed when changing a liability into an asset", async () => {
    const card: Account = {
      ...checkingAccount,
      id: "33333333-3333-4333-8333-333333333333",
      name: "Credit card",
      type: "credit_card",
      openingBalance: "-500",
      balance: "-500",
      balancePresentation: { label: "Amount owed", amount: "500" },
    };
    let requestBody: Record<string, unknown> | undefined;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
        requestBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
        return new Response(JSON.stringify({ ...card, type: "checking", openingBalance: "-500" }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }),
    );

    const client = queryClient();
    client.setQueryData(["accounts"], [card]);
    const { container } = render(
      <QueryClientProvider client={client}>
        <TimezoneProvider timezone="UTC">
          <AccountForm account={card} defaultCurrency="USD" onDone={() => undefined} />
        </TimezoneProvider>
      </QueryClientProvider>,
    );

    const form = within(container);
    expect(form.getByLabelText(/^Starting amount/)).toHaveValue("500.00");
    fireEvent.change(form.getByLabelText("Account type"), {
      target: { value: "checking" },
    });
    expect(form.getByLabelText(/^Opening balance/)).toHaveValue("-500.00");
    fireEvent.submit(container.querySelector("form")!);

    await waitFor(() => {
      expect(requestBody?.openingBalance).toBe("-500.00");
    });
  });
});

describe("a new account's balance", () => {
  it("keeps its sign and its question when the type changes under it", () => {
    render(
      <QueryClientProvider client={queryClient()}>
        <TimezoneProvider timezone="UTC">
          <AccountForm defaultCurrency="USD" onDone={() => undefined} />
        </TimezoneProvider>
      </QueryClientProvider>,
    );
    const typed = screen.getByLabelText(/^Opening balance/);
    fireEvent.change(typed, { target: { value: "-1,234" } });
    fireEvent.blur(typed);
    fireEvent.change(screen.getByLabelText("Account type"), { target: { value: "credit_card" } });
    const amount = screen.getByLabelText(/^Starting amount/);
    expect(amount).toHaveValue("-1,234");
    expect(amount).toBeInvalid();
    expect(screen.getByRole("button", { name: "Use -1234.00" })).toBeInTheDocument();
  });
});

describe("an edit form's amounts", () => {
  it("open at the currency's decimals rather than the stored scale", () => {
    // The opening balance arrives at the column's full scale and a
    // transaction's amount arrives canonical, so the two edit forms opened on
    // "3250.000000000000000000" and on "12.5".
    const client = queryClient();
    client.setQueryData(["accounts"], []);
    render(
      <QueryClientProvider client={client}>
        <TimezoneProvider timezone="UTC">
          <AccountForm
            account={{ ...checkingAccount, openingBalance: "3250.000000000000000000" }}
            defaultCurrency="USD"
            onDone={() => undefined}
          />
        </TimezoneProvider>
      </QueryClientProvider>,
    );
    expect(screen.getByLabelText(/^Opening balance/)).toHaveValue("3250.00");

    const draft = draftFromTransaction({
      ...groceryTransaction,
      sourceAmount: "12.5",
      legs: [
        { id: "a", categoryId: groceriesCategory.id, amount: "10", note: null },
        { id: "b", categoryId: groceriesCategory.id, amount: "2.5", note: null },
      ],
    } as Transaction);
    expect(draft).toMatchObject({
      amount: "12.50",
      legs: [{ amount: "10.00" }, { amount: "2.50" }],
    });
  });
});

describe("what the form does not show survives an edit", () => {
  // The reference a row arrived with from a bank file is what stops a second
  // import of the same statement bringing it back in as a new transaction.
  // Nothing on the form shows it, so losing it here is invisible until the
  // duplicate appears months later.
  it("sends the import reference and the template back when a committed row is edited", async () => {
    let requestBody: { draft?: Record<string, unknown> } | undefined;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = new URL(String(input), window.location.origin);
        if (url.pathname.startsWith("/api/v1/transactions/")) {
          requestBody = JSON.parse(String(init?.body));
          return new Response(JSON.stringify(groceryTransaction), {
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

    const client = queryClient();
    client.setQueryData(["payees", "suggestions", ""], []);
    render(
      <QueryClientProvider client={client}>
        <TransactionForm
          accounts={[checkingAccount]}
          categories={[groceriesCategory]}
          transaction={{
            ...groceryTransaction,
            externalId: "STMT-4021-88",
            templateId: "77777777-7777-4777-8777-777777777777",
          }}
          onDone={() => undefined}
        />
      </QueryClientProvider>,
    );

    fireEvent.change(screen.getByLabelText("Payee"), {
      target: { value: "Acme Markets" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Save changes" }));

    await waitFor(() => expect(requestBody).toBeDefined());
    // Which template it was made from is not on the form either, and a save
    // that left it out took it off.
    expect(requestBody?.draft).toMatchObject({
      externalId: "STMT-4021-88",
      templateId: "77777777-7777-4777-8777-777777777777",
    });
  });
});

describe("editing a transfer between two accounts in one currency", () => {
  const savingsAccount = {
    ...checkingAccount,
    id: "44444444-4444-4444-8444-444444444444",
    name: "Savings",
  };
  const eurAccount = {
    ...checkingAccount,
    id: "55555555-5555-4555-8555-555555555555",
    name: "Euro Savings",
    currency: "EUR",
  };
  const sameCurrencyTransfer = {
    ...groceryTransaction,
    type: "transfer" as const,
    payee: "Move",
    categoryId: null,
    category: null,
    sourceAccountId: checkingAccount.id,
    destinationAccountId: savingsAccount.id,
    sourceAmount: "100.00",
    destinationAmount: "100.00",
    sourceCurrency: "USD",
    destinationCurrency: "USD",
  };

  const renderTransfer = (
    onBody: (body: { draft?: Record<string, unknown> }) => void,
    accounts = [checkingAccount, savingsAccount, eurAccount],
  ) => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = new URL(String(input), window.location.origin);
        if (url.pathname.startsWith("/api/v1/transactions/")) {
          onBody(JSON.parse(String(init?.body)));
          return new Response(JSON.stringify(sameCurrencyTransfer), {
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
    const client = queryClient();
    client.setQueryData(["payees", "suggestions", ""], []);
    return render(
      <QueryClientProvider client={client}>
        <TransactionForm
          accounts={accounts}
          categories={[groceriesCategory]}
          transaction={sameCurrencyTransfer as never}
          onDone={() => undefined}
        />
      </QueryClientProvider>,
    );
  };

  // With both sides in one currency there is no "Amount received" field, so the
  // stored value sat in state where nothing could reach it and went out with
  // every save. The server's zero-sum check then refused every edit of the
  // amount, and the number could never be changed at all.
  it("does not send a received amount the form never showed", async () => {
    let body: { draft?: Record<string, unknown> } | undefined;
    renderTransfer((next) => (body = next));

    fireEvent.change(screen.getByLabelText(/Amount sent|^Amount/), {
      target: { value: "120.00" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Save changes" }));

    await waitFor(() => expect(body).toBeDefined());
    expect(body?.draft).toMatchObject({ sourceAmount: "120.00" });
    expect(body?.draft).not.toHaveProperty("destinationAmount");
  });

  // A transfer may carry a category and the picker is never rendered for one,
  // so an edit that never touched it must not clear it. Nothing on screen would
  // say it had gone.
  it("keeps a category the form does not render", async () => {
    let body: { draft?: Record<string, unknown> } | undefined;
    const categorized = {
      ...sameCurrencyTransfer,
      categoryId: groceriesCategory.id,
      category: groceriesCategory,
    };
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = new URL(String(input), window.location.origin);
        if (url.pathname.startsWith("/api/v1/transactions/")) {
          body = JSON.parse(String(init?.body));
          return new Response(JSON.stringify(categorized), {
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
    const client = queryClient();
    client.setQueryData(["payees", "suggestions", ""], []);
    render(
      <QueryClientProvider client={client}>
        <TransactionForm
          accounts={[checkingAccount, savingsAccount, eurAccount]}
          categories={[groceriesCategory]}
          transaction={categorized as never}
          onDone={() => undefined}
        />
      </QueryClientProvider>,
    );

    expect(screen.queryByPlaceholderText("Type to search or add")).toBeNull();
    fireEvent.change(screen.getByLabelText("Payee"), {
      target: { value: "Move again" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Save changes" }));

    await waitFor(() => expect(body).toBeDefined());
    expect(body?.draft).toMatchObject({ categoryId: groceriesCategory.id });
  });

  // A received amount that differs from the sent amount is a real rate, and for
  // a row restored from a CSV it is the only copy of it in the app. Only an
  // echo of the sent amount, which a same-currency transfer always carries, is
  // safe to forget.
  it("keeps a received amount that is a real rate", async () => {
    renderTransfer(() => undefined, [checkingAccount, savingsAccount, eurAccount]);
    fireEvent.change(screen.getByLabelText(/Amount sent|^Amount/), {
      target: { value: "100.00" },
    });
    fireEvent.change(screen.getByLabelText("To account"), {
      target: { value: eurAccount.id },
    });
    fireEvent.change(screen.getByLabelText(/Amount received/), {
      target: { value: "92.00" },
    });
    fireEvent.change(screen.getByLabelText("From account"), {
      target: { value: savingsAccount.id },
    });
    expect((screen.getByLabelText(/Amount received/) as HTMLInputElement).value).toBe("92.00");
  });

  it("forgets it when the pair is changed to one currency", async () => {
    renderTransfer(() => undefined);
    fireEvent.change(screen.getByLabelText("To account"), {
      target: { value: eurAccount.id },
    });
    const received = screen.getByLabelText(/Amount received/);
    expect((received as HTMLInputElement).value).toBe("");
  });

  it("forgets it as well where the amount sent was changed first", async () => {
    renderTransfer(() => undefined);
    fireEvent.change(screen.getByLabelText(/Amount sent|^Amount/), {
      target: { value: "150.00" },
    });
    fireEvent.change(screen.getByLabelText("To account"), {
      target: { value: eurAccount.id },
    });
    expect(screen.getByLabelText(/Amount received/)).toHaveValue("");
  });
});

describe("configured timezone defaults", () => {
  it("uses the ledger timezone for a new transaction date", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-08-01T06:30:00.000Z"));
    const client = queryClient();
    client.setQueryData(["payees", "suggestions", ""], []);

    render(
      <QueryClientProvider client={client}>
        <TimezoneProvider timezone="America/Los_Angeles">
          <TransactionForm accounts={[checkingAccount]} categories={[]} onDone={() => undefined} />
        </TimezoneProvider>
      </QueryClientProvider>,
    );

    expect(screen.getByLabelText("Date")).toHaveValue("2026-07-31");
  });
});

describe("transaction payee and category entry", () => {
  it("requires payee, leaves description optional, and canonicalizes suggestions on create", async () => {
    let requestBody: Record<string, unknown> | undefined;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = new URL(String(input), window.location.origin);
        if (url.pathname === "/api/v1/transactions") {
          requestBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
          return new Response(JSON.stringify(groceryTransaction), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        }
        return new Response("Not found", { status: 404 });
      }),
    );

    const client = queryClient();
    client.setQueryData(["payees", "suggestions", ""], ["Acme Market"]);
    client.setQueryData(["payees", "suggestions", "acme market"], ["Acme Market"]);
    const onDone = vi.fn();
    const { container } = render(
      <QueryClientProvider client={client}>
        <TimezoneProvider timezone="UTC">
          <TransactionForm
            accounts={[checkingAccount]}
            categories={[groceriesCategory]}
            onDone={onDone}
          />
        </TimezoneProvider>
      </QueryClientProvider>,
    );
    const form = within(container);
    const payee = form.getByLabelText("Payee");
    const description = form.getByLabelText(/Description/);

    expect(payee).toBeRequired();
    expect(description).not.toBeRequired();
    expect(
      payee.compareDocumentPosition(description) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();

    fireEvent.change(payee, { target: { value: "acme market" } });
    fireEvent.change(form.getByRole("combobox", { name: "Category" }), {
      target: { value: "groceries" },
    });
    fireEvent.change(form.getByLabelText("Amount (USD)"), {
      target: { value: "12.34" },
    });

    // Left as typed until the field is left, so a name that goes on past a
    // known one can be finished.
    expect(payee).toHaveValue("acme market");
    fireEvent.blur(payee);
    fireEvent.blur(form.getByRole("combobox", { name: "Category" }));
    await waitFor(() => {
      expect(payee).toHaveValue("Acme Market");
      expect(form.getByRole("combobox", { name: "Category" })).toHaveValue("Groceries");
    });
    fireEvent.submit(container.querySelector("form")!);

    await waitFor(() => expect(onDone).toHaveBeenCalledTimes(1));
    expect(requestBody).toMatchObject({
      draft: {
        payee: "Acme Market",
        description: null,
        categoryId: groceriesCategory.id,
      },
    });
  });

  it("canonicalizes case-insensitive payee and category suggestions on edit", async () => {
    let requestUrl: URL | undefined;
    let requestBody: Record<string, unknown> | undefined;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = new URL(String(input), window.location.origin);
        // The save itself, not whichever request happens to be last. Saving
        // invalidates the payee and category lists, so a suggestions refetch
        // lands after the PUT and used to be what this read.
        if (init?.method) {
          requestUrl = url;
          requestBody = JSON.parse(String(init.body)) as Record<string, unknown>;
        }
        if (url.pathname === "/api/v1/payees/suggestions") {
          return new Response(JSON.stringify(["Acme Market"]), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        }
        return new Response(JSON.stringify(groceryTransaction), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }),
    );

    const client = queryClient();
    client.setQueryData(["payees", "suggestions", "acme market"], ["Acme Market"]);
    const onDone = vi.fn();
    const { container } = render(
      <QueryClientProvider client={client}>
        <TimezoneProvider timezone="UTC">
          <TransactionForm
            accounts={[checkingAccount]}
            categories={[groceriesCategory]}
            transaction={groceryTransaction}
            onDone={onDone}
          />
        </TimezoneProvider>
      </QueryClientProvider>,
    );
    const form = within(container);
    const payee = form.getByLabelText("Payee");
    const category = form.getByRole("combobox", { name: "Category" });

    fireEvent.change(payee, { target: { value: "acme market" } });
    fireEvent.blur(payee);
    fireEvent.change(category, { target: { value: "groceries" } });
    fireEvent.blur(category);
    await waitFor(() => {
      expect(payee).toHaveValue("Acme Market");
      expect(category).toHaveValue("Groceries");
    });
    fireEvent.submit(container.querySelector("form")!);

    await waitFor(() => expect(onDone).toHaveBeenCalledTimes(1));
    expect(requestUrl?.pathname).toBe(`/api/v1/transactions/${groceryTransaction.id}`);
    expect(requestBody).toMatchObject({
      expectedVersion: groceryTransaction.version,
      draft: {
        payee: "Acme Market",
        description: null,
        categoryId: groceriesCategory.id,
      },
    });
  });
});

describe("transaction drill-down links", () => {
  it("links payees and categories while preserving the active date filters", async () => {
    window.history.replaceState(
      null,
      "",
      "/transactions?start=2026-07-01&end=2026-07-31&preset=custom",
    );
    const transaction = {
      ...groceryTransaction,
      payee: "Save 50%_Market / North",
    };
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = new URL(String(input), window.location.origin);
        if (url.pathname === "/api/v1/transactions") {
          const page: Page<Transaction> = {
            items: [transaction],
            nextCursor: null,
          };
          return new Response(JSON.stringify(page), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        }
        if (url.pathname === "/api/v1/accounts") {
          return new Response(JSON.stringify([checkingAccount]), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        }
        if (url.pathname === "/api/v1/categories") {
          return new Response(JSON.stringify([groceriesCategory]), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        }
        return new Response("Not found", { status: 404 });
      }),
    );

    render(
      <QueryClientProvider client={queryClient()}>
        <TimezoneProvider timezone="UTC">
          <BrowserRouter>
            <TransactionBrowser
              heading={{ kind: "section", title: "Transactions", description: "For this test." }}
            />
          </BrowserRouter>
        </TimezoneProvider>
      </QueryClientProvider>,
    );

    const payeeLink = await screen.findByRole("link", {
      name: transaction.payee,
    });
    const categoryLink = screen.getByRole("link", {
      name: groceriesCategory.name,
    });
    const payeeUrl = new URL(payeeLink.getAttribute("href")!, window.location.origin);
    const categoryUrl = new URL(categoryLink.getAttribute("href")!, window.location.origin);

    expect(payeeUrl.pathname).toBe("/payees/transactions");
    expect(payeeUrl.searchParams.get("name")).toBe(transaction.payee);
    expect(categoryUrl.pathname).toBe(`/categories/${groceriesCategory.id}`);
    for (const url of [payeeUrl, categoryUrl]) {
      expect(url.searchParams.get("start")).toBe("2026-07-01");
      expect(url.searchParams.get("end")).toBe("2026-07-31");
      expect(url.searchParams.get("preset")).toBe("custom");
    }
  });
});

/**
 * The clone path: a copy lands on the QUEUE, prefilled, minus the three things
 * a copy must not carry. Leg ids belong to the source's legs, a link is the
 * receipt for the one purchase, and the
 * externalId is a bank file's identity for one real row — a copy carrying it
 * would be swallowed by the next import as already-seen, which is why a
 * template refuses one too.
 */
describe("cloning a transaction to the staged queue", () => {
  it("prefills the stage form and posts a draft without the externalId", async () => {
    let staged: { draft?: Record<string, unknown> } | undefined;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = new URL(String(input), window.location.origin);
        const json = (body: unknown) =>
          new Response(JSON.stringify(body), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        if (url.pathname === "/api/v1/staged-transactions" && init?.method !== "GET") {
          if (init?.body) {
            staged = JSON.parse(String(init.body)) as { draft?: Record<string, unknown> };
            return json({});
          }
        }
        if (url.pathname === "/api/v1/transactions") {
          return json({
            items: [
              {
                ...groceryTransaction,
                externalId: "STMT-4021-88",
                links: ["https://files.example.com/receipt-88"],
                tags: [{ id: "00000000-0000-4000-8000-0000000000a1", name: "Italy trip" }],
              },
            ],
            nextCursor: null,
            page: 1,
            pageSize: 50,
            totalCount: 1,
            cursorAvailable: true,
            totalPages: 1,
          });
        }
        if (url.pathname === "/api/v1/staged-transactions") {
          return json({
            items: [],
            nextCursor: null,
            page: 1,
            pageSize: 50,
            totalCount: 0,
            cursorAvailable: false,
            totalPages: 1,
          });
        }
        if (url.pathname === "/api/v1/accounts") return json([checkingAccount]);
        if (url.pathname === "/api/v1/categories") return json([groceriesCategory]);
        if (url.pathname === "/api/v1/payees/suggestions") return json([]);
        return json([]);
      }),
    );

    window.history.replaceState(null, "", "/transactions?start=2026-07-01&end=2026-07-31");
    render(
      <QueryClientProvider client={queryClient()}>
        <TimezoneProvider timezone="UTC">
          <BrowserRouter>
            <TransactionBrowser
              heading={{ kind: "section", title: "Transactions", description: "For this test." }}
            />
          </BrowserRouter>
        </TimezoneProvider>
      </QueryClientProvider>,
    );

    const menu = await screen.findByRole("button", { name: /^Actions for Acme Market,/ });
    fireEvent.click(menu);
    fireEvent.click(
      within(menu.closest("tr")!).getByRole("button", { name: /clone transaction/i }),
    );
    const dialog = await screen.findByRole("dialog", { name: "Stage a transaction" });
    // Prefilled with the source's values, offered as a staging.
    expect(within(dialog).getByLabelText("Payee")).toHaveValue("Acme Market");
    fireEvent.click(within(dialog).getByRole("button", { name: "Stage transaction" }));

    await waitFor(() => expect(staged).toBeDefined());
    expect(staged!.draft).toMatchObject({
      type: "withdrawal",
      date: "2026-07-30",
      payee: "Acme Market",
      amount: "12.34",
      categoryId: groceriesCategory.id,
    });
    expect(staged!.draft).toMatchObject({ tagIds: ["00000000-0000-4000-8000-0000000000a1"] });
    // What belongs to the one entry, and a copy must not carry.
    expect(staged!.draft).toMatchObject({ externalId: null });
    expect(staged!.draft!["links"] ?? []).toEqual([]);
  });
});

describe("browser mutation idempotency", () => {
  it("reuses the direct-create key when a lost response is retried", async () => {
    const requestBodies: Record<string, unknown>[] = [];
    let transactionAttempts = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = new URL(String(input), window.location.origin);
        if (url.pathname === "/api/v1/payees/suggestions") {
          return new Response("[]", {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        }
        if (url.pathname === "/api/v1/transactions") {
          requestBodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
          transactionAttempts += 1;
          if (transactionAttempts === 1) {
            throw new TypeError("Response was lost");
          }
          return new Response(JSON.stringify({ id: "created" }), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        }
        return new Response("Not found", { status: 404 });
      }),
    );

    const onDone = vi.fn();
    const { container } = render(
      <QueryClientProvider client={queryClient()}>
        <TimezoneProvider timezone="UTC">
          <TransactionForm accounts={[checkingAccount]} categories={[]} onDone={onDone} />
        </TimezoneProvider>
      </QueryClientProvider>,
    );
    const form = within(container);
    fireEvent.change(form.getByLabelText("Payee"), {
      target: { value: "Idempotent retry" },
    });
    fireEvent.change(form.getByLabelText("Amount (USD)"), {
      target: { value: "12.34" },
    });
    fireEvent.submit(container.querySelector("form")!);
    expect(
      await form.findByText(/could not be reached, so this may not have been saved/),
    ).toBeVisible();

    fireEvent.submit(container.querySelector("form")!);
    await waitFor(() => expect(onDone).toHaveBeenCalledTimes(1));
    expect(requestBodies).toHaveLength(2);
    expect(requestBodies[0]?.idempotencyKey).toBe(requestBodies[1]?.idempotencyKey);
  });
});

function staged(id: string, description: string, importBatchId: string): StagedTransaction {
  return {
    id,
    draft: {
      type: "withdrawal",
      date: "2026-07-30",
      payee: description,
      description: null,
      fromAccountId: checkingAccount.id,
      amount: "10.00",
    },
    validationIssues: [],
    importBatchId,
    version: 1,
    status: "staged",
    createdAt: "2026-07-30T12:00:00.000Z",
  };
}

/**
 * The queue's Type filter, which the server honored from 0.1.0 and the browser
 * could not send until now.
 *
 * `stageListQuerySchema` inherits `type` from the listing schema and
 * `stageFilterConditions` applies it, so `?type=transfer` worked for an agent
 * while the page held no state that produced it: the one list of transactions
 * in the product with no way to ask for its transfers, beside four detail pages
 * and two template lists that all had one. `tests/mcp-parity.test.ts` now
 * compares a route's request schema against the page's request object for the
 * class; this covers the control itself, which that comparison cannot see.
 *
 * Both halves of the wiring, because either alone is a half-connected filter:
 * the request that goes out, and the empty screen that has to name the control
 * as a way out of itself.
 */
describe("staged queue type filter", () => {
  it("sends the chosen type and names itself as the way out of an empty queue", async () => {
    window.history.replaceState(null, "", "/staged?start=2026-07-01&end=2026-07-31");
    const requestedTypes: (string | null)[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = new URL(String(input), window.location.origin);
        if (url.pathname === "/api/v1/staged-transactions") {
          requestedTypes.push(url.searchParams.get("type"));
          const page: PaginatedPage<StagedTransaction> = {
            items: [],
            nextCursor: null,
            page: 1,
            pageSize: 25,
            totalCount: 0,
            cursorAvailable: false,
            totalPages: 1,
          };
          return new Response(JSON.stringify(page), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        }
        if (url.pathname === "/api/v1/accounts") {
          return new Response(JSON.stringify([checkingAccount]), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        }
        if (url.pathname === "/api/v1/import-batches") {
          const page: Page<ImportBatchSummary> = { items: [], nextCursor: null };
          return new Response(JSON.stringify(page), {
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

    render(
      <QueryClientProvider client={queryClient()}>
        <TimezoneProvider timezone="UTC">
          <BrowserRouter>
            <StagingPage />
          </BrowserRouter>
        </TimezoneProvider>
      </QueryClientProvider>,
    );

    // An empty queue nobody has narrowed says so, rather than blaming a filter
    // — and says it of the range in view, because a row dated outside July is
    // hidden by the range and "Nothing staged" would be false about it.
    expect(await screen.findByText("Nothing staged in this range")).toBeInTheDocument();
    expect(
      screen.getByText(/Widen the date range to see rows dated outside it/),
    ).toBeInTheDocument();
    expect(requestedTypes.every((type) => type === null)).toBe(true);

    fireEvent.change(screen.getByLabelText("Filter by type"), {
      target: { value: "transfer" },
    });

    await waitFor(() => expect(requestedTypes).toContain("transfer"));
    expect(await screen.findByText("Nothing here matches those filters")).toBeInTheDocument();
    expect(screen.getByText(/clear the type filter/i)).toBeInTheDocument();
  });
});

describe("staged queue pagination", () => {
  it("keeps initial requests and rendering bounded, then loads more on demand", async () => {
    window.history.replaceState(null, "", "/staged?start=2026-07-01&end=2026-07-31");
    const first = staged(
      "33333333-3333-4333-8333-333333333333",
      "First page",
      "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
    );
    const second = staged(
      "44444444-4444-4444-8444-444444444444",
      "Second page",
      "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
    );
    const requestedStageCursors: (string | null)[] = [];
    const requestedBatchCursors: (string | null)[] = [];
    const firstBatch: ImportBatchSummary = {
      id: first.importBatchId!,
      fileName: "first.csv",
      rowCount: 1,
      stagedCount: 1,
      createdAt: "2026-07-30T12:00:00.000Z",
    };
    const secondBatch: ImportBatchSummary = {
      id: second.importBatchId!,
      fileName: "second.csv",
      rowCount: 1,
      stagedCount: 1,
      createdAt: "2026-07-29T12:00:00.000Z",
    };
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = new URL(String(input), window.location.origin);
        if (url.pathname === "/api/v1/staged-transactions") {
          const requested = url.searchParams.get("page");
          requestedStageCursors.push(requested);
          const page: PaginatedPage<StagedTransaction> = {
            items: requested === "2" ? [second] : [first],
            nextCursor: null,
            page: requested === "2" ? 2 : 1,
            pageSize: 1,
            totalCount: 2,
            cursorAvailable: false,
            totalPages: 2,
          };
          return new Response(JSON.stringify(page), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        }
        if (url.pathname === "/api/v1/import-batches") {
          const cursor = url.searchParams.get("cursor");
          requestedBatchCursors.push(cursor);
          const page: Page<ImportBatchSummary> = cursor
            ? { items: [secondBatch], nextCursor: null }
            : { items: [firstBatch], nextCursor: "older-batch" };
          return new Response(JSON.stringify(page), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        }
        if (url.pathname === "/api/v1/accounts") {
          return new Response(JSON.stringify([checkingAccount]), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        }
        if (url.pathname === "/api/v1/categories") {
          return new Response("[]", {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        }
        return new Response("Not found", { status: 404 });
      }),
    );

    render(
      <QueryClientProvider client={queryClient()}>
        <TimezoneProvider timezone="UTC">
          <BrowserRouter>
            <StagingPage />
          </BrowserRouter>
        </TimezoneProvider>
      </QueryClientProvider>,
    );

    expect(await screen.findByText("First page")).toBeInTheDocument();
    expect(screen.queryByText("Second page")).not.toBeInTheDocument();
    expect(
      screen.getByRole("option", { name: /^first\.csv · Jul 30, 2026, .+ · 1 of 1 rows staged$/ }),
    ).toBeInTheDocument();
    expect(
      screen.queryByRole("option", { name: /^second\.csv · .+ · 1 of 1 rows staged$/ }),
    ).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Load older batches" }));
    expect(
      await screen.findByRole("option", { name: /^second\.csv · .+ · 1 of 1 rows staged$/ }),
    ).toBeInTheDocument();
    expect(requestedBatchCursors.filter((cursor) => cursor === "older-batch")).toHaveLength(1);

    fireEvent.click(screen.getByRole("button", { name: "Page 2" }));
    expect(await screen.findByText("Second page")).toBeInTheDocument();
    expect(screen.queryByText("First page")).not.toBeInTheDocument();
    expect(requestedStageCursors.filter((cursor) => cursor === "2")).toHaveLength(1);

    fireEvent.click(
      screen.getByRole("checkbox", {
        name: "Select all staged transactions on this page",
      }),
    );
    expect(screen.getByText("1 staged transaction selected")).toBeInTheDocument();
  });

  /**
   * `web.md` 12.3: a dead control says why. A staged row with an issue had its
   * Commit disabled and nothing pointing at the reason, while the status cell
   * beside it already showed the issue.
   */
  it("says why a row with an issue cannot be committed", async () => {
    window.history.replaceState(null, "", "/staged?start=2026-07-01&end=2026-07-31");
    const row = {
      ...staged(
        "66666666-6666-4666-8666-666666666666",
        "Needs an account",
        "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
      ),
      validationIssues: [
        { field: "draft.fromAccountId", message: "Choose the account the money comes from" },
      ],
    };
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = new URL(String(input), window.location.origin);
        if (url.pathname === "/api/v1/staged-transactions") {
          return Response.json({ items: [row], nextCursor: null });
        }
        if (url.pathname === "/api/v1/accounts") return Response.json([checkingAccount]);
        return Response.json(
          url.pathname === "/api/v1/import-batches" ? { items: [], nextCursor: null } : [],
        );
      }),
    );
    render(
      <QueryClientProvider client={queryClient()}>
        <TimezoneProvider timezone="UTC">
          <BrowserRouter>
            <StagingPage />
          </BrowserRouter>
        </TimezoneProvider>
      </QueryClientProvider>,
    );
    const commit = await screen.findByRole("button", { name: /^Commit (?!selected)/ });
    expect(commit).toBeDisabled();
    expect(commit).toHaveAccessibleDescription("Choose the account the money comes from");
  });

  it("reuses a staged-commit key when a lost response is retried", async () => {
    window.history.replaceState(null, "", "/staged?start=2026-07-01&end=2026-07-31");
    const row = staged(
      "55555555-5555-4555-8555-555555555555",
      "Retry staged commit",
      "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
    );
    const commitBodies: Record<string, unknown>[] = [];
    let commitAttempts = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = new URL(String(input), window.location.origin);
        if (url.pathname === "/api/v1/staged-transactions/commit" && init?.method === "POST") {
          const body = JSON.parse(String(init.body)) as Record<string, unknown>;
          // What the page asks first, about a row with no category.
          if (body.dryRun) return Response.json({ valid: true, count: 1, items: [] });
          commitBodies.push(body);
          commitAttempts += 1;
          if (commitAttempts === 1) throw new TypeError("Commit response lost");
          return new Response(
            JSON.stringify({
              committed: [{ stagedId: row.id, transactionId: "committed" }],
            }),
            {
              status: 200,
              headers: { "Content-Type": "application/json" },
            },
          );
        }
        if (url.pathname === "/api/v1/staged-transactions") {
          return new Response(JSON.stringify({ items: [row], nextCursor: null }), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        }
        if (url.pathname === "/api/v1/import-batches") {
          return new Response(JSON.stringify({ items: [], nextCursor: null }), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        }
        if (url.pathname === "/api/v1/accounts") {
          return new Response(JSON.stringify([checkingAccount]), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        }
        if (url.pathname === "/api/v1/categories") {
          return new Response("[]", {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        }
        return new Response("Not found", { status: 404 });
      }),
    );

    const { container } = render(
      <QueryClientProvider client={queryClient()}>
        <TimezoneProvider timezone="UTC">
          <BrowserRouter>
            <StagingPage />
          </BrowserRouter>
        </TimezoneProvider>
      </QueryClientProvider>,
    );
    const page = within(container);
    const commitButton = await page.findByRole("button", {
      name: /^Commit (?!selected)/,
    });
    fireEvent.click(commitButton);
    // The sentence alone, with nothing appended. A refusal earns "Nothing was
    // committed."; a connection that died does not, because the commit may well
    // have landed — which is the whole reason the key below is retained.
    expect(
      await page.findByText(
        "The server could not be reached, so this may not have been saved. Check your connection and try again.",
      ),
    ).toBeInTheDocument();
    fireEvent.click(commitButton);

    await waitFor(() => expect(commitBodies).toHaveLength(2));
    expect(commitBodies[0]?.idempotencyKey).toBe(commitBodies[1]?.idempotencyKey);
  });
});
