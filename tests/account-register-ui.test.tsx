// @vitest-environment jsdom

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Account, AccountBalanceSnapshot, AccountRegister } from "../src/client/api.js";
import AccountDetailPage from "../src/client/pages/AccountDetailPage.js";
import { BrowserRouter, Route, Routes } from "../src/client/router.js";
import { TimezoneProvider } from "../src/client/timezone.js";
import { frozenAccountRefusal, MAX_FREE_ACCOUNTS } from "../src/shared/domain.js";

const accountId = "11111111-1111-4111-8111-111111111111";

const account: Account = {
  id: accountId,
  name: "Checking",
  type: "checking",
  currency: "USD",
  openingDate: "2026-01-01",
  openingBalance: "1000",
  version: 1,
  archivedAt: null,
  balance: "900",
  balancePresentation: { label: "Balance", amount: "900" },
};

const balances: AccountBalanceSnapshot = {
  accountId,
  currency: "USD",
  range: { start: null, end: null, today: "2026-08-21" },
  beginning: { balance: "1000", balancePresentation: { label: "Balance", amount: "1000" } },
  ending: { balance: "900", balancePresentation: { label: "Balance", amount: "900" } },
  current: { balance: "900", balancePresentation: { label: "Balance", amount: "900" } },
  future: { balance: "900", balancePresentation: { label: "Balance", amount: "900" } },
};

const register: AccountRegister = {
  accountId,
  accountName: "Checking",
  type: "checking",
  currency: "USD",
  archivedAt: null,
  range: { start: null, end: null },
  asOf: "2026-08-21",
  openingBalance: "0",
  closingBalance: "900",
  entries: [
    {
      postingId: "p1",
      transactionId: null,
      date: "2026-01-01",
      payee: null,
      amount: "1000",
      balanceBefore: "0",
      balanceAfter: "1000",
      origin: "opening",
    },
    {
      postingId: "p2",
      transactionId: "22222222-2222-4222-8222-222222222222",
      date: "2026-02-01",
      payee: "Corner shop",
      amount: "-100",
      balanceBefore: "1000",
      balanceAfter: "900",
      origin: "transaction",
    },
  ],
};

/** A range the register's own `asOf` is inside, whatever month this runs in. */
const PAST_RANGE = "?preset=custom&start=2026-08-01&end=2026-08-31";

/** Counted so the test can prove the register is not fetched until it is asked for. */
let registerRequests = 0;

function stub(registerPayload: AccountRegister | "error" = register) {
  registerRequests = 0;
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(String(input), window.location.origin);
      if (url.pathname.endsWith("/register")) {
        registerRequests += 1;
        if (registerPayload === "error") {
          return Response.json(
            { error: { code: "VALIDATION_ERROR", message: "That range holds too many postings" } },
            { status: 400 },
          );
        }
        return Response.json(registerPayload);
      }
      if (url.pathname.endsWith("/balances")) return Response.json(balances);
      if (url.pathname.endsWith("/reconciliations")) {
        return Response.json({ items: [], totalCount: 0, offer: null });
      }
      if (url.pathname === `/api/v1/accounts/${accountId}`) return Response.json(account);
      return Response.json([]);
    }),
  );
}

function renderPage(search = "") {
  window.history.replaceState(null, "", `/accounts/${accountId}${search}`);
  return render(
    <QueryClientProvider
      client={
        new QueryClient({
          defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
        })
      }
    >
      <TimezoneProvider timezone="UTC">
        <BrowserRouter>
          <Routes>
            <Route path="/accounts/:accountId" element={<AccountDetailPage />} />
          </Routes>
        </BrowserRouter>
      </TimezoneProvider>
    </QueryClientProvider>,
  );
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  window.history.replaceState(null, "", "/");
});

/**
 * The register was reachable over the API and MCP and nowhere in the browser, so
 * an agent could answer "which row did this balance go wrong on" and the person
 * whose ledger it is could not.
 */
describe("an account's register", () => {
  it("is not fetched until it is asked for", async () => {
    stub();
    renderPage();
    await screen.findByRole("heading", { name: "Register" });

    expect(registerRequests).toBe(0);

    fireEvent.click(screen.getByRole("button", { name: "Show register" }));

    expect(await screen.findByRole("rowheader", { name: "Feb 1, 2026" })).toBeInTheDocument();
    expect(registerRequests).toBe(1);
  });

  it("shows every posting with the balance before and after it", async () => {
    stub();
    renderPage();
    await screen.findByRole("heading", { name: "Register" });
    fireEvent.click(screen.getByRole("button", { name: "Show register" }));

    const row = await screen.findByRole("row", { name: /Feb 1, 2026/ });
    const cells = within(row)
      .getAllByRole("cell")
      .map((cell) => cell.textContent);
    // Entry, amount, before, after — the balance either side of the row is the
    // whole reason the register exists, and the payee is which entry it was.
    expect(cells).toEqual(["Corner shop", "-$100.00", "$1,000.00", "$900.00"]);

    expect(
      within(await screen.findByRole("row", { name: /Jan 1, 2026/ })).getByText("Opening balance"),
    ).toBeInTheDocument();
  });

  it("names the range it is reporting for", async () => {
    stub();
    renderPage();
    await screen.findByRole("heading", { name: "Register" });
    fireEvent.click(screen.getByRole("button", { name: "Show register" }));

    expect(await screen.findByText(/Opening \$0\.00, closing \$900\.00/)).toBeInTheDocument();
    expect(screen.getByText(/as of Aug 21, 2026/)).toBeInTheDocument();
  });

  /**
   * The link used to carry `transactionId`, which is not a filter the
   * transactions list has: it was silently ignored and the row landed on the
   * unfiltered list, one click away from being no help at all. Then it carried
   * `accountId`, which the server takes and the page never read from its
   * address, to the same end. `accounts` and a one-day range are what it reads,
   * and `tests/transaction-account-filter-ui.test.tsx` opens a list with them.
   */
  it("links a posting to a list that is actually narrowed to it", async () => {
    stub();
    renderPage();
    await screen.findByRole("heading", { name: "Register" });
    fireEvent.click(screen.getByRole("button", { name: "Show register" }));

    const link = await screen.findByRole("link", {
      name: "Corner shop: transactions on Feb 1, 2026 in Checking",
    });
    const href = link.getAttribute("href")!;
    const asked = new URL(href, window.location.origin).searchParams;
    expect(asked.get("accounts")).toBe(accountId);
    expect(asked.get("start")).toBe("2026-02-01");
    expect(asked.get("end")).toBe("2026-02-01");
    // Without this the range bar recomputes the month from its preset and
    // widens the range straight back out.
    expect(asked.get("preset")).toBe("custom");
    expect(href).not.toContain("transactionId");
  });

  /** A statement reads the account from `accounts`, and this page may have been reached with others there. */
  it("opens a statement of this account over the same days", async () => {
    stub();
    renderPage("?preset=custom&start=2026-02-01&end=2026-02-28&accounts=another&view=f1");
    const link = await screen.findByRole("link", { name: "Show statement" });
    const { pathname, searchParams } = new URL(link.getAttribute("href")!, window.location.origin);
    expect(pathname).toBe("/reports/account-statement");
    expect(Object.fromEntries(searchParams)).toEqual({
      preset: "custom",
      start: "2026-02-01",
      end: "2026-02-28",
      accounts: accountId,
    });
  });

  it("hides again without losing the page", async () => {
    stub();
    renderPage();
    await screen.findByRole("heading", { name: "Register" });
    fireEvent.click(screen.getByRole("button", { name: "Show register" }));
    await screen.findByRole("rowheader", { name: "Feb 1, 2026" });

    fireEvent.click(screen.getByRole("button", { name: "Hide register" }));

    expect(screen.queryByRole("rowheader", { name: "Feb 1, 2026" })).toBeNull();
    expect(screen.getByRole("heading", { name: "Checking" })).toBeInTheDocument();
  });

  it("says what went wrong rather than showing an empty table", async () => {
    stub("error");
    renderPage();
    await screen.findByRole("heading", { name: "Register" });
    fireEvent.click(screen.getByRole("button", { name: "Show register" }));

    expect(await screen.findByText(/That range holds too many postings/)).toBeInTheDocument();
    expect(screen.queryByRole("table")).toBeNull();
  });

  /**
   * Two empty screens, not one.
   *
   * `web.md` 12.1: "nothing yet" and "nothing matching" are different sentences
   * with different next actions, and collapsing them is the most common way a
   * list lies to somebody. This register said "No postings in this range" to a
   * person looking at a brand-new account, telling them to adjust a range that
   * was never the problem.
   *
   * The opening balance is what tells the two apart: it is what the account held
   * before the range began, so a non-zero one means the postings exist and are
   * outside the window.
   */
  it("says the postings are outside the range when the account was not empty before it", async () => {
    stub({ ...register, entries: [], openingBalance: "900", closingBalance: "900" });
    renderPage(PAST_RANGE);
    await screen.findByRole("heading", { name: "Register" });
    fireEvent.click(screen.getByRole("button", { name: "Show register" }));

    expect(
      await screen.findByRole("heading", { name: "No postings in this range" }),
    ).toBeInTheDocument();
    expect(screen.getByText(/widen the dates/i)).toBeInTheDocument();
  });

  /**
   * An empty register with nothing before it is "nothing yet" only when the
   * range hides nothing. A zero opening balance does not mean no postings: an
   * archived account closes to zero, a card paid off sits at zero, and a
   * posting after the range is in no opening balance at all — so a bounded
   * range says what it can know.
   */
  it("says nothing has posted in this range when a range is set", async () => {
    stub({ ...register, entries: [], openingBalance: "0", closingBalance: "0" });
    renderPage(PAST_RANGE);
    await screen.findByRole("heading", { name: "Register" });
    fireEvent.click(screen.getByRole("button", { name: "Show register" }));

    expect(
      await screen.findByRole("heading", { name: "Nothing posted to this account in this range" }),
    ).toBeInTheDocument();
    expect(
      screen.queryByRole("heading", { name: "Nothing posted to this account yet" }),
    ).toBeNull();
  });

  /**
   * The list above it shows what is dated in the range, and the register said
   * there was nothing in it and to widen the dates.
   */
  it("says the register stops at today when the range has not started", async () => {
    stub({ ...register, entries: [], openingBalance: "900", closingBalance: "900" });
    renderPage("?preset=custom&start=2026-11-01&end=2026-11-30");
    await screen.findByRole("heading", { name: "Register" });
    fireEvent.click(screen.getByRole("button", { name: "Show register" }));

    expect(
      await screen.findByRole("heading", { name: "Nothing has moved in this range yet" }),
    ).toBeInTheDocument();
    expect(screen.getByText(/The register stops at today, Aug 21, 2026/)).toBeInTheDocument();
    expect(screen.queryByText(/widen the dates/i)).toBeNull();
  });

  /**
   * Postings are never edited, so one line of a statement is several rows once
   * it has been put right. Under one label nobody could tell which was which.
   */
  it("says which rows put right, took out or put back what was there", async () => {
    const row = (postingId: string, over: Partial<AccountRegister["entries"][number]>) => ({
      ...register.entries[1]!,
      postingId,
      ...over,
    });
    stub({
      ...register,
      entries: [
        row("o1", { origin: "opening", payee: null, transactionId: null }),
        row("o2", {
          origin: "opening",
          payee: null,
          transactionId: null,
          adjustment: "correction",
        }),
        row("t1", {}),
        row("t2", { adjustment: "correction" }),
        row("t3", { adjustment: "reversal" }),
        row("t4", { adjustment: "restore" }),
        row("c1", { origin: "closing", payee: null, transactionId: null }),
        row("c2", {
          origin: "closing",
          payee: null,
          transactionId: null,
          adjustment: "reversal",
        }),
      ],
    });
    renderPage();
    await screen.findByRole("heading", { name: "Register" });
    fireEvent.click(screen.getByRole("button", { name: "Show register" }));

    const table = await screen.findByRole("table", { name: /in date order/ });
    const said = within(table)
      .getAllByRole("row")
      .slice(1)
      .map((line) => within(line).getAllByRole("cell")[0]!.textContent);
    expect(said).toEqual([
      "Opening balance",
      "Opening balance (correction)",
      "Corner shop",
      "Corner shop (correction)",
      "Corner shop (deleted)",
      "Corner shop (restored)",
      "Closing balance",
      "Restored from the archive",
    ]);
  });

  it("says nothing has posted yet when the range hides nothing", async () => {
    stub({ ...register, entries: [], openingBalance: "0", closingBalance: "0" });
    renderPage("?preset=all-time");
    await screen.findByRole("heading", { name: "Register" });
    fireEvent.click(screen.getByRole("button", { name: "Show register" }));

    expect(
      await screen.findByRole("heading", { name: "Nothing posted to this account yet" }),
    ).toBeInTheDocument();
    // And it does not tell them to change a range that is not the problem.
    expect(screen.queryByText(/widen the dates/i)).toBeNull();
  });
});

/**
 * Edit was the only place an account's notes could be read, and a frozen
 * account's Edit is gray.
 */
describe("an account's own page", () => {
  async function open(over: Partial<Account>) {
    stub();
    vi.mocked(fetch).mockImplementation(async (input) => {
      const { pathname } = new URL(String(input), window.location.origin);
      if (pathname.endsWith("/balances")) return Response.json(balances);
      if (pathname.endsWith("/reconciliations")) {
        return Response.json({ items: [], totalCount: 0, offer: null });
      }
      if (pathname === `/api/v1/accounts/${accountId}`)
        return Response.json({ ...account, ...over });
      return Response.json([]);
    });
    renderPage();
    await screen.findByRole("heading", { name: "Checking" });
  }

  it("shows the notes and the opening date", async () => {
    await open({ notes: "Card ends 4412.\nClose in March.", frozen: true });
    expect(screen.getByText("Opening date").nextElementSibling).toHaveTextContent("Jan 1, 2026");
    expect(screen.getByText("Notes").nextElementSibling).toHaveTextContent(
      "Card ends 4412. Close in March.",
    );
  });

  it("leaves the notes out where there are none", async () => {
    await open({});
    expect(screen.queryByText("Notes")).toBeNull();
  });

  /** With entries on it, the page said this with a badge and a gray button. */
  it("says in a sentence why nothing can change, and where the way back is", async () => {
    await open({ frozen: true });
    const why = screen.getByText(
      (_, element) =>
        element?.tagName === "P" &&
        Boolean(
          element.textContent?.startsWith(frozenAccountRefusal(MAX_FREE_ACCOUNTS, "Checking")),
        ),
    );
    expect(within(why).getByRole("link", { name: "Go to Accounts" })).toHaveAttribute(
      "href",
      "/accounts",
    );
    cleanup();

    await open({ archivedAt: "2026-02-01T00:00:00.000Z" });
    const away = screen.getByText(/This account is archived/);
    expect(away).toHaveTextContent(
      "This account is archived, so nothing can be added to it or changed. Restore it from Accounts first.",
    );
    // The list hides archived accounts unless it is asked for them.
    expect(within(away).getByRole("link", { name: "Accounts" })).toHaveAttribute(
      "href",
      "/accounts?archived=1",
    );
    cleanup();

    await open({});
    expect(screen.queryByRole("link", { name: "Accounts" })).toBeNull();
  });
});
