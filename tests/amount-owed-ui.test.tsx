// @vitest-environment jsdom

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import type { ReactElement } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Account, AccountStatement, Session } from "../src/client/api.js";
import AccountDetailPage from "../src/client/pages/AccountDetailPage.js";
import AccountsPage from "../src/client/pages/AccountsPage.js";
import ReportsPage from "../src/client/pages/ReportsPage.js";
import { balanceInWords } from "../src/client/money.js";
import { BrowserRouter, Route, Routes } from "../src/client/router.js";
import { TimezoneProvider } from "../src/client/timezone.js";
import "./support/dialog.js";

/**
 * One debt, said one way.
 *
 * A card with $713.60 on it read "Amount owed $713.60" on Accounts and
 * "-$713.60" on the page its card opens, in the question that archives it and
 * on its statement, so the same money looked like an overdraft in three of the
 * four places somebody meets it.
 */
const CARD = "11111111-1111-4111-8111-111111111111";
const visa: Account = {
  id: CARD,
  name: "Visa",
  type: "credit_card",
  currency: "USD",
  openingDate: "2026-01-01",
  openingBalance: "0",
  version: 1,
  archivedAt: null,
  inBudget: false,
  balance: "-713.60",
  balancePresentation: { label: "Amount owed", amount: "713.60" },
};
const view = { balance: visa.balance, balancePresentation: visa.balancePresentation };
const statement: AccountStatement = {
  accountId: CARD,
  accountName: "Visa",
  type: "credit_card",
  currency: "USD",
  archivedAt: null,
  range: { start: "2026-01-01", end: "2026-01-31" },
  asOf: "2026-01-31",
  openingBalance: "0",
  openedWith: "0",
  moneyIn: "0",
  moneyOut: "713.60",
  closedOut: "0",
  closingBalance: "-713.60",
  entries: [
    {
      transactionId: "t1",
      origin: "transaction",
      date: "2026-01-05",
      payee: "Airline",
      description: null,
      categories: ["Travel"],
      otherAccount: null,
      partAccounts: [],
      amount: "-713.60",
      balance: "-713.60",
    },
  ],
};

function show(address: string, page: ReactElement, path: string, reply = statement) {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL) => {
      const { pathname } = new URL(String(input), window.location.origin);
      if (pathname === "/api/v1/accounts") return Response.json([visa]);
      if (pathname === `/api/v1/accounts/${CARD}`) return Response.json(visa);
      if (pathname.endsWith("/balances"))
        return Response.json({
          accountId: CARD,
          currency: "USD",
          range: { start: null, end: null, today: "2026-01-31" },
          beginning: view,
          ending: view,
          current: view,
          future: view,
        });
      if (pathname.endsWith("/register"))
        return Response.json({
          ...reply,
          entries: [
            {
              postingId: "p1",
              transactionId: "t1",
              date: "2026-01-05",
              amount: "-713.60",
              balanceBefore: "0",
              balanceAfter: "-713.60",
              origin: "transaction",
            },
          ],
        });
      if (pathname.endsWith("/statement")) return Response.json(reply);
      if (pathname.endsWith("/reconciliations"))
        return Response.json({ items: [], totalCount: 0, offer: null });
      if (pathname === "/api/v1/saved-filters" || pathname === "/api/v1/tags")
        return Response.json({ items: [], nextCursor: null });
      return Response.json([]);
    }),
  );
  window.history.replaceState(null, "", address);
  render(
    <QueryClientProvider
      client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
    >
      <TimezoneProvider timezone="UTC">
        <BrowserRouter>
          <Routes>
            <Route path={path} element={page} />
          </Routes>
        </BrowserRouter>
      </TimezoneProvider>
    </QueryClientProvider>,
  );
}

const session = {
  user: { id: "u1", name: "Ada", email: "ada@example.com" },
  preferences: { userId: "u1", timezone: "UTC", defaultCurrency: "USD", chosen: true },
  auth: { localEnabled: true, googleEnabled: false },
} as unknown as Session;

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  window.history.replaceState(null, "", "/");
});

describe("a debt in a sentence", () => {
  it("is owed, in credit when overpaid, and a balance on any other account", () => {
    expect(balanceInWords("credit_card", "-713.6", "USD")).toBe("$713.60 owed");
    expect(balanceInWords("credit_card", "0", "USD")).toBe("$0.00 owed");
    expect(balanceInWords("loan", "12", "USD")).toBe("$12.00 in credit");
    // An overdraft is not a debt somebody took out: the minus is the news.
    expect(balanceInWords("checking", "-20", "USD")).toBe("-$20.00");
  });

  it("closes the register", async () => {
    show(`/accounts/${CARD}`, <AccountDetailPage />, "/accounts/:accountId");
    fireEvent.click(await screen.findByRole("button", { name: "Show register" }));
    const note = await screen.findByText(/^Opening \$/);
    expect(note).toHaveTextContent("Opening $0.00 owed, closing $713.60 owed, as of Jan 31, 2026.");
    // The columns under it stay signed, so it says which way the sign runs.
    expect(note).toHaveTextContent("Money owed is a balance below zero in the columns below.");
  });

  it("is what archiving the account says it will post out", async () => {
    show("/accounts", <AccountsPage session={session} />, "/accounts");
    fireEvent.click(await screen.findByRole("button", { name: "Actions for Visa" }));
    fireEvent.click(screen.getByRole("button", { name: "Archive" }));
    const asked = await screen.findByRole("dialog", { name: "Archive this account?" });
    expect(asked).toHaveTextContent("“Visa” has an amount owed of $713.60");
    expect(asked).not.toHaveTextContent("-$713.60");
  });

  it("opens and closes a statement, whose running balance is not marked as an overdraft", async () => {
    show(`/reports/account-statement?accounts=${CARD}`, <ReportsPage />, "/reports/:report");
    const sums = async () =>
      [...(await screen.findAllByRole("definition"))].map((sum) => sum.textContent);
    expect(await sums()).toEqual(["$0.00 owed", "$0.00", "$713.60", "$713.60 owed"]);
    const cells = within(screen.getByRole("row", { name: /Airline/ })).getAllByRole("cell");
    expect(cells.at(-1)).toHaveTextContent("-$713.60");
    expect(cells.at(-1)).not.toHaveClass("money-negative");
    // The entry is still money going out.
    expect(cells.at(-2)).toHaveClass("money-negative");
  });
});

describe("a statement for days that are still to come", () => {
  it("does not end before it starts, and says why it is empty", async () => {
    show(
      `/reports/account-statement?accounts=${CARD}&preset=custom&start=2027-01-01&end=2027-03-31`,
      <ReportsPage />,
      "/reports/:report",
      { ...statement, range: { start: "2027-01-01", end: "2027-03-31" }, entries: [] },
    );
    expect(await screen.findByText("From Jan 1, 2027, in USD")).toBeInTheDocument();
    expect(screen.getByText(/A report stops at today, Jan 31, 2026/)).toBeInTheDocument();
  });
});

/** Chosen in the edit form and said nowhere else, so the figure it changes on Budgets had no reason. */
describe("an account left out of the budget", () => {
  it("says so on its card and on its own page", async () => {
    show("/accounts", <AccountsPage session={session} />, "/accounts");
    expect(await screen.findByText("Not in the budget")).toBeInTheDocument();
    cleanup();
    show(`/accounts/${CARD}`, <AccountDetailPage />, "/accounts/:accountId");
    expect(await screen.findByText("Not in the budget")).toBeInTheDocument();
  });
});
