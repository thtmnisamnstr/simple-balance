// @vitest-environment jsdom

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Account, StagedTransaction, Transaction } from "../src/client/api.js";
import { AccountForm, TransactionForm } from "../src/client/forms.js";
import StagingPage from "../src/client/pages/StagingPage.js";
import { BrowserRouter } from "../src/client/router.js";
import { TimezoneProvider } from "../src/client/timezone.js";
import { TransactionBrowser } from "../src/client/TransactionBrowser.js";

/**
 * A change to a day somebody has reconciled says so and goes through. The words
 * are held in `agreed-balances.test.ts`; what is held here is that each way of
 * changing the books says them, and that a change that moves nothing does not.
 */
const checking: Account = {
  id: "11111111-1111-4111-8111-111111111111",
  name: "Checking",
  type: "checking",
  currency: "USD",
  openingDate: "2026-01-01",
  openingBalance: "1000",
  version: 1,
  balance: "900",
  balancePresentation: { label: "Balance", amount: "900" },
  reconciledTo: { date: "2026-07-31", balance: "900" },
};
const savings: Account = {
  ...checking,
  id: "22222222-2222-4222-8222-222222222222",
  name: "Savings",
  reconciledTo: null,
};
const ON_CHECKING = "You reconciled Checking to $900.00 on Jul 31, 2026.";
const spent: Transaction = {
  id: "44444444-4444-4444-8444-444444444444",
  type: "withdrawal",
  date: "2026-07-10",
  payee: "Market",
  description: null,
  sourceAccountId: checking.id,
  sourceAccount: { id: checking.id, name: checking.name, currency: "USD" },
  sourceAmount: "40",
  sourceCurrency: "USD",
  version: 3,
  legs: [],
};
const later: Transaction = {
  ...spent,
  id: "55555555-5555-4555-8555-555555555555",
  payee: "Kiosk",
  date: "2026-08-03",
};

type Sent = { method: string; path: string; body: Record<string, unknown> };

function show(node: ReactNode, answers: Record<string, unknown> = {}, address = "/transactions") {
  const sent: Sent[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const { pathname, search } = new URL(String(input), window.location.origin);
      const path = pathname.replace("/api/v1", "");
      if (init?.method && init.method !== "GET") {
        const body = JSON.parse(String(init.body)) as Record<string, unknown>;
        sent.push({ method: init.method, path, body });
      }
      if (path + search in answers) return Response.json(answers[path + search]);
      if (path in answers) return Response.json(answers[path]);
      if (path === "/accounts") return Response.json([checking, savings]);
      return Response.json([]);
    }),
  );
  window.history.replaceState(null, "", address);
  render(
    <QueryClientProvider
      client={
        new QueryClient({
          defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
        })
      }
    >
      <TimezoneProvider timezone="UTC">
        <BrowserRouter>{node}</BrowserRouter>
      </TimezoneProvider>
    </QueryClientProvider>,
  );
  return { sent };
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  window.history.replaceState(null, "", "/");
});

const type = (label: RegExp, value: string) =>
  fireEvent.change(
    screen.getByLabelText(label, { selector: "input:not([type=radio]), select, textarea" }),
    { target: { value } },
  );

describe("the transaction form", () => {
  const form = (transaction?: Transaction) => (
    <TransactionForm
      accounts={[checking, savings]}
      categories={[]}
      onDone={() => {}}
      {...(transaction ? { transaction } : {})}
    />
  );

  it("says what a new entry does to it, and nothing for a day after it", () => {
    show(form());
    type(/^Date/, "2026-07-31");
    type(/^Amount/, "12.50");
    expect(
      screen.getByText(`${ON_CHECKING} This takes $12.50 off what it held then.`),
    ).toBeInTheDocument();
    type(/^Date/, "2026-08-01");
    expect(screen.queryByText(/You reconciled/)).toBeNull();
    type(/^Date/, "2026-07-31");
    fireEvent.change(screen.getByLabelText("Account"), { target: { value: savings.id } });
    expect(screen.queryByText(/You reconciled/)).toBeNull();
  });

  it("says the difference an edit makes, and nothing for one that moves no money", () => {
    show(form(spent));
    type(/^Payee/, "Greengrocer");
    type(/^Date/, "2026-07-11");
    expect(screen.queryByText(/You reconciled/)).toBeNull();
    type(/^Amount/, "60");
    expect(
      screen.getByText(`${ON_CHECKING} This takes $20.00 off what it held then.`),
    ).toBeInTheDocument();
    type(/^Amount/, "40");
    fireEvent.change(screen.getByLabelText("Account"), { target: { value: savings.id } });
    expect(
      screen.getByText(`${ON_CHECKING} This adds $40.00 to what it held then.`),
    ).toBeInTheDocument();
  });

  it("says what an edit does to a statement the entry is ticked on, though it is dated after", () => {
    const ticked = { ...later, countedIn: [{ accountId: checking.id, statement: true }] };
    show(form(ticked));
    type(/^Date/, "2026-08-04");
    expect(screen.queryByText(/You reconciled/)).toBeNull();
    type(/^Amount/, "45");
    expect(
      screen.getByText(`${ON_CHECKING} This takes $5.00 off what it held then.`),
    ).toBeInTheDocument();
  });

  it("says nothing of a set balance's own day, but for an entry that balance had", () => {
    const wallet = {
      ...savings,
      balanceSetTo: { date: "2026-07-31", balance: "80" },
    };
    const ON_SAVINGS = "You set the balance of Savings to $80.00 on Jul 31, 2026.";
    const on = (transaction?: Transaction) => {
      cleanup();
      show(
        <TransactionForm
          accounts={[wallet]}
          categories={[]}
          onDone={() => {}}
          {...(transaction ? { transaction } : {})}
        />,
      );
    };
    on();
    fireEvent.change(screen.getByLabelText("Account"), { target: { value: wallet.id } });
    type(/^Amount/, "12.50");
    type(/^Date/, "2026-07-31");
    expect(screen.queryByText(/You set/)).toBeNull();
    type(/^Date/, "2026-07-30");
    expect(
      screen.getByText(`${ON_SAVINGS} This takes $12.50 off what it held then.`),
    ).toBeInTheDocument();

    const lunch = {
      ...spent,
      date: "2026-07-31",
      sourceAccountId: wallet.id,
      sourceAccount: { id: wallet.id, name: wallet.name, currency: "USD" },
    };
    on(lunch);
    type(/^Amount/, "42");
    expect(
      screen.getByText(`${ON_SAVINGS} This takes $2.00 off what it held then.`),
    ).toBeInTheDocument();
    on({ ...lunch, countedIn: [{ accountId: wallet.id, stated: false }] });
    type(/^Amount/, "42");
    expect(screen.queryByText(/You set/)).toBeNull();
  });

  it("says nothing of a deleted entry, which holds nothing to change", () => {
    show(form({ ...spent, deletedAt: "2026-08-02T00:00:00.000Z" }));
    type(/^Amount/, "60");
    expect(screen.queryByText(/You reconciled/)).toBeNull();
  });

  it("marks an entry as an adjustment, until a category says what it was", async () => {
    const { sent } = show(form(), { "/transactions": { id: "made" } });
    type(/^Date/, "2026-08-05");
    type(/^Payee/, "Bank");
    type(/^Amount/, "3");
    const box = screen.getByRole("checkbox", { name: /^Balance adjustment/ });
    expect(box).not.toBeChecked();
    fireEvent.click(box);
    fireEvent.click(screen.getByRole("button", { name: "Commit transaction" }));
    await waitFor(() => expect(sent).toHaveLength(1));
    expect(sent[0]!.body.draft).toMatchObject({ adjustment: true, amount: "3" });
  });

  it("does not send the marker for an entry that never had one", async () => {
    const { sent } = show(form(spent), { [`/transactions/${spent.id}`]: spent });
    type(/^Payee/, "Greengrocer");
    fireEvent.click(screen.getByRole("button", { name: /^Save/ }));
    await waitFor(() => expect(sent).toHaveLength(1));
    expect(sent[0]!.body.draft).not.toHaveProperty("adjustment");
  });

  it("keeps the marker of one that is filed, and has no box while it is", async () => {
    const fees = { id: "33333333-3333-4333-8333-333333333333", name: "Fees", kind: "expense" };
    const filed = { ...spent, adjustment: true, categoryId: fees.id, category: fees };
    const { sent } = show(form(filed as unknown as Transaction), {
      [`/transactions/${spent.id}`]: spent,
    });
    expect(screen.queryByRole("checkbox", { name: /^Balance adjustment/ })).toBeNull();
    type(/^Payee/, "Greengrocer");
    fireEvent.click(screen.getByRole("button", { name: /^Save/ }));
    await waitFor(() => expect(sent).toHaveLength(1));
    expect(sent[0]!.body.draft).toMatchObject({ adjustment: true, categoryId: fees.id });
  });
});

describe("the account form", () => {
  it("says what another opening balance does to it, a debt as a debt", () => {
    const card: Account = {
      ...checking,
      type: "credit_card",
      openingBalance: "-500",
      reconciledTo: { date: "2026-07-31", balance: "-540" },
    };
    show(<AccountForm account={card} defaultCurrency="USD" onDone={() => {}} />);
    expect(screen.queryByText(/You reconciled/)).toBeNull();
    type(/^Starting amount/, "450");
    expect(
      screen.getByText(
        "You reconciled Checking to $540.00 owed on Jul 31, 2026. This takes $50.00 off what was owed then.",
      ),
    ).toBeInTheDocument();
  });
});

describe("the transactions list", () => {
  const pageOf = (items: unknown[]) => ({
    items,
    nextCursor: null,
    page: 1,
    pageSize: 50,
    totalCount: items.length,
    cursorAvailable: false,
    totalPages: 1,
  });
  const list = (items: Transaction[], answers: Record<string, unknown> = {}) =>
    show(
      <TransactionBrowser
        heading={{ kind: "section", title: "Transactions", description: "For this test." }}
      />,
      { "/transactions": pageOf(items), ...answers },
      "/transactions?start=2026-07-01&end=2026-08-31&preset=custom",
    );
  const press = async (name: string | RegExp) =>
    fireEvent.click(await screen.findByRole("button", { name }));

  it("says it before one entry is deleted, and only of the one that reaches it", async () => {
    list([spent, later]);
    await press(/^Delete.*Market/);
    const asked = await screen.findByRole("dialog");
    await waitFor(() =>
      expect(asked).toHaveTextContent(`${ON_CHECKING} This adds $40.00 to what it held then.`),
    );
    fireEvent.click(within(asked).getByRole("button", { name: "Cancel" }));
    await press(/^Delete.*Kiosk/);
    expect(await screen.findByRole("dialog")).not.toHaveTextContent("You reconciled");
  });

  it("says it before one ticked on a statement from after its day is deleted, alone or in a set", async () => {
    list([{ ...later, countedIn: [{ accountId: checking.id, statement: true }] }]);
    await press(/^Delete.*Kiosk/);
    const asked = await screen.findByRole("dialog");
    await waitFor(() =>
      expect(asked).toHaveTextContent(`${ON_CHECKING} This adds $40.00 to what it held then.`),
    );
    fireEvent.click(within(asked).getByRole("button", { name: "Cancel" }));
    fireEvent.click(screen.getByRole("checkbox", { name: /^Select transaction Kiosk/ }));
    await press("Delete selected");
    expect(await screen.findByRole("dialog")).toHaveTextContent(
      `${ON_CHECKING} This changes what it held then.`,
    );
  });

  it("says it of an account that is archived, and holds the entry to that account in the form", async () => {
    const closed = { ...checking, archivedAt: "2026-08-20T00:00:00.000Z", balance: "0" };
    list([spent], {
      "/accounts": [savings],
      "/accounts?includeArchived=true": [savings, closed],
    });
    await press(/^Edit.*Market/);
    const form = await screen.findByRole("dialog", { name: "Edit transaction" });
    await waitFor(() => expect(within(form).getByLabelText("Account")).toHaveValue(checking.id));
    type(/^Amount/, "60");
    expect(form).toHaveTextContent(`${ON_CHECKING} This takes $20.00 off what it held then.`);
    cleanup();

    list([spent], {
      "/accounts": [savings],
      "/accounts?includeArchived=true": [savings, closed],
    });
    await press(/^Delete.*Market/);
    const asked = await screen.findByRole("dialog");
    await waitFor(() =>
      expect(asked).toHaveTextContent(`${ON_CHECKING} This adds $40.00 to what it held then.`),
    );
  });

  it("asks before one is restored only where that changes it", async () => {
    const deletedAt = "2026-08-04T00:00:00.000Z";
    const { sent } = list([
      { ...spent, deletedAt },
      { ...later, deletedAt },
    ]);
    // The accounts say which balances there are to change.
    await waitFor(() => expect(screen.getAllByText("Checking").length).toBeGreaterThan(0));
    await press(/^Restore.*Kiosk/);
    await waitFor(() => expect(sent).toHaveLength(1));
    expect(screen.queryByRole("dialog")).toBeNull();
    await press(/^Restore.*Market/);
    const asked = await screen.findByRole("dialog", { name: "Restore this transaction?" });
    expect(asked).toHaveTextContent(`${ON_CHECKING} This takes $40.00 off what it held then.`);
    expect(sent).toHaveLength(1);
    fireEvent.click(within(asked).getByRole("button", { name: "Restore transaction" }));
    await waitFor(() => expect(sent).toHaveLength(2));
  });

  it("says it of the rows chosen for a mass change, and stops once the change does not reach", async () => {
    list([spent, later]);
    fireEvent.click(await screen.findByRole("checkbox", { name: /^Select transaction Market/ }));
    await press("Edit selected");
    const dialog = await screen.findByRole("dialog", { name: "Edit selected transactions" });
    fireEvent.click(within(dialog).getByText("Change date"));
    const date = within(dialog).getByLabelText("New date");
    fireEvent.change(date, { target: { value: "2026-08-20" } });
    expect(
      within(dialog).getByText(`${ON_CHECKING} This changes what it held then.`),
    ).toBeInTheDocument();
    fireEvent.change(date, { target: { value: "2026-07-20" } });
    expect(within(dialog).queryByText(/You reconciled/)).toBeNull();
  });

  it("goes by the server's days for a selection this page has not loaded", async () => {
    list([later], {
      "/transactions": { ...pageOf([later]), totalCount: 300, totalPages: 6 },
      "/transactions/bulk-selection": {
        count: 300,
        fingerprint: "a".repeat(64),
        activeCount: 300,
        deletedCount: 0,
        transferCount: 0,
        splitCount: 0,
        currencies: ["USD"],
        frozenCount: 0,
        frozenAccounts: [],
        accountDates: [{ accountId: checking.id, earliest: "2026-07-02", latest: "2026-08-03" }],
      },
    });
    fireEvent.click(
      await screen.findByRole("checkbox", { name: "Select all transactions on this page" }),
    );
    await press("Select all 300 matching");
    await screen.findByText("300 transactions matching this view selected");
    await press("Delete selected");
    expect(await screen.findByRole("dialog")).toHaveTextContent(
      `${ON_CHECKING} This changes what it held then.`,
    );
  });
});

describe("the queue", () => {
  const waiting = (id: string, date: string, payee: string): StagedTransaction => ({
    id,
    draft: {
      type: "withdrawal",
      date,
      payee,
      description: null,
      fromAccountId: checking.id,
      amount: "10",
    },
    validationIssues: [],
    importBatchId: null,
    version: 1,
    status: "staged",
    createdAt: "2026-08-04T12:00:00.000Z",
  });

  it("says it in the notice once a row is in the books, which it was not before", async () => {
    const rows = [
      waiting("66666666-6666-4666-8666-666666666666", "2026-07-30", "Baker"),
      waiting("77777777-7777-4777-8777-777777777777", "2026-08-02", "Florist"),
    ];
    show(
      <StagingPage />,
      {
        "/staged-transactions": {
          items: rows,
          nextCursor: null,
          page: 1,
          pageSize: 50,
          totalCount: 2,
          cursorAvailable: false,
          totalPages: 1,
        },
        // Asked first what it would be filed under, and then to commit it.
        "/staged-transactions/commit": { items: [], committed: [] },
        "/import-batches": { items: [], nextCursor: null },
        "/tags": { items: [], nextCursor: null },
      },
      "/staged?start=2026-07-01&end=2026-08-31",
    );
    fireEvent.click(await screen.findByRole("button", { name: /^Commit.*Baker/ }));
    expect(await screen.findByText(/^Baker committed\./)).toHaveTextContent(
      `Baker committed. ${ON_CHECKING} This changes what it held then.`,
    );
    fireEvent.click(await screen.findByRole("button", { name: /^Commit.*Florist/ }));
    expect(await screen.findByText(/^Florist committed\./)).not.toHaveTextContent("You reconciled");
  });
});
