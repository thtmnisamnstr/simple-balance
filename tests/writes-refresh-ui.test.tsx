// @vitest-environment jsdom

import { type QueryClient, QueryClientProvider, type QueryKey } from "@tanstack/react-query";
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { Account, Recurrence, StagedTransaction, Transaction } from "../src/client/api.js";
import { AccountForm, TransactionForm } from "../src/client/forms.js";
import CategoriesPage from "../src/client/pages/CategoriesPage.js";
import PayeesPage from "../src/client/pages/PayeesPage.js";
import RecurrencesPage from "../src/client/pages/RecurrencesPage.js";
import StagingPage from "../src/client/pages/StagingPage.js";
import { createQueryClient } from "../src/client/query-client.js";
import { BrowserRouter } from "../src/client/router.js";
import { TimezoneProvider } from "../src/client/timezone.js";
import { TransactionBrowser } from "../src/client/TransactionBrowser.js";

/**
 * What a write reads again. A list on another page is kept for some seconds, so
 * one that is left alone shows what was there before the write to whoever goes
 * straight to it, and one on the same page goes on showing it.
 */
const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const checking: Account = {
  id: id(1),
  name: "Checking",
  type: "checking",
  currency: "USD",
  openingDate: "2026-01-01",
  openingBalance: "0",
  version: 1,
  balance: "100",
  balancePresentation: { label: "Balance", amount: "100" },
};
const category = (n: number, name: string) => ({
  id: id(n),
  name,
  kind: "expense",
  version: 1,
  transactionCount: 1,
  stagedTransactionCount: 0,
  totalCount: 1,
});
const payee = (name: string) => ({
  name,
  normalizedName: name.toLowerCase(),
  transactionCount: 1,
  stagedTransactionCount: 0,
  totalCount: 1,
});
const waiting: StagedTransaction = {
  id: id(30),
  draft: {
    type: "withdrawal",
    date: "2026-07-10",
    payee: "Hotel",
    fromAccountId: checking.id,
    categoryId: id(2),
    amount: "9",
    tagNames: ["Lisbon"],
  },
  version: 1,
  status: "staged",
  validationIssues: [],
  createdAt: "2026-07-10T00:00:00.000Z",
};
const spent: Transaction = {
  id: id(10),
  type: "withdrawal",
  date: "2026-07-10",
  payee: "Market",
  description: null,
  sourceAccountId: checking.id,
  sourceAccount: { id: checking.id, name: checking.name, currency: "USD" },
  sourceAmount: "12.34",
  sourceCurrency: "USD",
  version: 3,
  legs: [],
};
const rent: Recurrence = {
  id: id(40),
  name: "Rent",
  shape: {
    type: "withdrawal",
    payee: "Landlord",
    fromAccountId: checking.id,
    amount: "900",
    description: null,
    categoryId: null,
    categoryName: null,
    notes: null,
  },
  frequency: "monthly",
  interval: 1,
  anchorDate: "2026-08-01",
  monthPolicy: "last_day",
  weekendPolicy: "allow",
  positionOrdinal: null,
  positionWeekday: null,
  notifyOnCreate: false,
  proposesFrom: "2026-08-01",
  lastOccurrenceDate: "2026-08-01",
  nextOccurrenceDate: "2026-09-01",
  nextOccurrence: { occurrenceDate: "2026-09-01", postedDate: "2026-09-01" },
  overdue: false,
  proposedCount: 0,
  committedCount: 0,
  discardedCount: 0,
  version: 3,
  createdAt: "2026-08-01T00:00:00.000Z",
  updatedAt: "2026-08-01T00:00:00.000Z",
};
const page = (items: unknown[]) => ({
  items,
  nextCursor: null,
  page: 1,
  pageSize: 50,
  totalCount: items.length,
  totalPages: 1,
  cursorAvailable: false,
});
const answers: Record<string, unknown> = {
  "/accounts": [checking],
  "/transactions": page([spent]),
  "/staged-transactions": page([waiting]),
  "/categories": [category(2, "Groceries")],
  "/categories/summaries": [category(2, "Groceries"), category(3, "Grocery")],
  "/categories/duplicates": [],
  "/category-groups": [
    { id: id(5), name: "Home", policy: "standalone", categoryCount: 2, version: 1 },
  ],
  "/payees": [payee("Market"), payee("Markt")],
  "/payees/duplicates": [],
  "/payees/suggestions": [],
  "/transaction-templates": [],
  "/recurrences": { items: [rent] },
  "/categories/merge": {
    targetCategory: category(2, "Groceries"),
    mergedSourceCategoryIds: [id(3)],
    updatedTransactionCount: 1,
    updatedStagedTransactionCount: 0,
  },
  "/payees/merge": {
    targetPayee: "Market",
    mergedSourcePayees: ["Markt"],
    updatedTransactionCount: 1,
    updatedStagedTransactionCount: 0,
  },
};

const BEFORE = Date.now() - 1000;
let client: QueryClient;
/** Whether what was read for a key before the write has been marked as old, or read again. */
const readAgain = (key: QueryKey) => {
  const state = client.getQueryState(key);
  return state === undefined || state.isInvalidated || state.dataUpdatedAt !== BEFORE;
};

/** Opens a page with these read a second ago, as they are for somebody who has just been there. */
function open(element: ReactNode, ...read: string[]) {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL) => {
      const { pathname } = new URL(String(input), window.location.origin);
      return Response.json(answers[pathname.replace("/api/v1", "")] ?? page([]));
    }),
  );
  window.history.replaceState(null, "", "/?preset=all-time");
  client = createQueryClient();
  for (const name of read) client.setQueryData([name, "elsewhere"], [], { updatedAt: BEFORE });
  render(
    <QueryClientProvider client={client}>
      <TimezoneProvider timezone="UTC">
        <BrowserRouter>{element}</BrowserRouter>
      </TimezoneProvider>
    </QueryClientProvider>,
  );
}
const press = async (name: string | RegExp) =>
  fireEvent.click(await screen.findByRole("button", { name }));
const confirm = async (dialog: string | RegExp, name: string | RegExp) =>
  fireEvent.click(
    within(await screen.findByRole("dialog", { name: dialog })).getByRole("button", { name }),
  );
const merge = async (keep: string, value: string, names: string[]) => {
  for (const name of names) {
    fireEvent.click(await screen.findByRole("checkbox", { name: `Select ${name} for merging` }));
  }
  fireEvent.change(screen.getByRole("combobox", { name: keep }), { target: { value } });
  await press("Merge");
};
const isOld = (...names: string[]) =>
  waitFor(() =>
    expect(
      names.filter((name) => !readAgain([name, "elsewhere"])),
      "still as they were",
    ).toEqual([]),
  );

beforeAll(() => {
  HTMLDialogElement.prototype.showModal ??= function (this: HTMLDialogElement) {
    this.setAttribute("open", "");
  };
  HTMLDialogElement.prototype.close ??= function (this: HTMLDialogElement) {
    this.removeAttribute("open");
  };
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("what is read again after", () => {
  it("merging categories, which empties groups and rewrites what names one", async () => {
    const changed = ["category-groups", "transaction-templates", "recurrences", "budgets"];
    open(<CategoriesPage />, ...changed);
    await merge("Category to keep", id(2), ["Groceries", "Grocery"]);
    await confirm(/Merge these categories/, "Merge categories");
    await isOld(...changed);
  });

  it("deleting a group, whose budget goes with it", async () => {
    open(<CategoriesPage />, "budgets", "forecast");
    await press("Delete the group Home");
    await confirm("Delete this group?", "Delete group");
    await isOld("budgets", "forecast");
  });

  it("merging payees, which rewrites what names one", async () => {
    open(<PayeesPage />, "transaction-templates", "recurrences");
    await merge("Payee to keep", "Market", ["Market", "Markt"]);
    await confirm(/Merge these payees/, "Merge payees");
    await isOld("transaction-templates", "recurrences");
  });

  it("deleting a recurring transaction, which the forecast no longer counts", async () => {
    open(<RecurrencesPage />, "forecast");
    await press("Actions for Rent");
    await press("Delete");
    await confirm(/Delete this recurring transaction/, "Delete recurring transaction");
    await isOld("forecast");
  });

  it("changing a recurring transaction, which moves what is still to come", async () => {
    open(<RecurrencesPage />, "forecast");
    await press("Actions for Rent");
    await press("Edit");
    fireEvent.change(await screen.findByRole("textbox", { name: /^Amount/ }), {
      target: { value: "950" },
    });
    await press(/^Save/);
    await isOld("forecast");
  });

  it("adding an entry, which its template counts", async () => {
    open(
      <TransactionForm accounts={[checking]} categories={[]} onDone={() => {}} />,
      "transaction-templates",
    );
    fireEvent.change(screen.getByLabelText(/^Payee/), { target: { value: "Bakery" } });
    fireEvent.change(screen.getByLabelText(/^Amount/), { target: { value: "4" } });
    await press(/^Commit transaction/);
    await isOld("transaction-templates");
  });

  it("committing a waiting row, which can make a tag and is what a schedule proposed", async () => {
    const changed = ["tags", "payees", "recurrences", "transaction-templates"];
    open(<StagingPage />, ...changed);
    await press(/^Commit Hotel/);
    await isOld(...changed);
  });

  it("deleting an entry, which every count beside a name leaves out", async () => {
    const changed = ["categories", "tags", "payees", "transaction-templates"];
    open(
      <TransactionBrowser heading={{ kind: "section", title: "All", description: "" }} />,
      ...changed,
    );
    await press(/^Delete Market/);
    await confirm("Delete this transaction?", "Delete transaction");
    await isOld(...changed);
  });

  it("renaming an account, whose name is on its entries", async () => {
    open(
      <AccountForm account={checking} defaultCurrency="USD" onDone={() => {}} />,
      "transactions",
    );
    fireEvent.change(await screen.findByLabelText(/^Name|^Account name/), {
      target: { value: "Everyday" },
    });
    await press(/^Save/);
    await isOld("transactions");
  });
});
