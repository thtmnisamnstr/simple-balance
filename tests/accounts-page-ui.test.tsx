// @vitest-environment jsdom

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Account, PaginatedPage, Session, StagedTransaction } from "../src/client/api.js";
import AccountsPage from "../src/client/pages/AccountsPage.js";
import StagingPage from "../src/client/pages/StagingPage.js";
import { BrowserRouter } from "../src/client/router.js";
import { TimezoneProvider } from "../src/client/timezone.js";
import { accountInUseRefusal, type Entitlement, MAX_FREE_ACCOUNTS } from "../src/shared/domain.js";
import "./support/dialog.js";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  window.history.replaceState(null, "", "/");
});

const account = (id: string, name: string, over: Partial<Account> = {}): Account => ({
  id,
  name,
  type: "checking",
  currency: "USD",
  openingDate: "2026-01-01",
  openingBalance: "0",
  archivedAt: null,
  version: 1,
  balance: "0",
  balancePresentation: { label: "Balance", amount: "0" },
  active: true,
  frozen: false,
  ...over,
});

const limited: Entitlement = {
  billing: true,
  plan: "free",
  accountLimit: MAX_FREE_ACCOUNTS,
  source: "free",
};

const sessionWith = (entitlement: Entitlement, accountsUsed: number | null) =>
  ({
    user: { id: "u1", name: "Ada", email: "ada@example.com" },
    preferences: { userId: "u1", timezone: "UTC", defaultCurrency: "USD", chosen: true },
    auth: {},
    plan: { entitlement, accountsUsed },
  }) as unknown as Session;

type Refusal = { code: string; message: string; details?: unknown };

/**
 * The page over a list that can change behind it, with every write refused.
 * `asked` is what was read since the last look, which is how a page is seen to
 * read again.
 */
async function open(
  list: Account[],
  {
    refusal,
    session = sessionWith({ billing: false }, null),
  }: { refusal?: Refusal; session?: Session } = {},
) {
  const state = { list, asked: [] as string[], written: [] as unknown[] };
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input), window.location.origin);
      if (init?.method && init.method !== "GET") {
        state.written.push(JSON.parse(String(init.body)));
        return refusal
          ? Response.json({ error: refusal }, { status: 409 })
          : Response.json(state.list[0]);
      }
      state.asked.push(url.pathname);
      return Response.json(url.pathname === "/api/v1/session" ? session : state.list);
    }),
  );
  const client = new QueryClient({
    defaultOptions: {
      queries: { retry: false, staleTime: Number.POSITIVE_INFINITY },
      mutations: { retry: false },
    },
  });
  const invalidated: unknown[] = [];
  const invalidate = client.invalidateQueries.bind(client);
  vi.spyOn(client, "invalidateQueries").mockImplementation((filters, options) => {
    invalidated.push(filters?.queryKey?.[0]);
    return invalidate(filters, options);
  });
  render(
    <QueryClientProvider client={client}>
      <TimezoneProvider timezone="UTC">
        <BrowserRouter>
          <AccountsPage session={session} />
        </BrowserRouter>
      </TimezoneProvider>
    </QueryClientProvider>,
  );
  await screen.findByLabelText(`Actions for ${list[0]!.name}`);
  return { state, invalidated };
}

const press = (accountName: string, item: string) => {
  const menu = screen.getByLabelText(`Actions for ${accountName}`).closest("details")!;
  fireEvent.click(within(menu).getByRole("button", { name: item, hidden: true }));
};

const stale: Refusal = {
  code: "STALE_VERSION",
  message: "This record changed since you opened it.",
  details: { currentVersion: 2 },
};

it("puts each account under the heading of its type", async () => {
  await open([account("a", "Everyday")]);
  expect(screen.getByRole("heading", { level: 2, name: /Checking/ })).toBeInTheDocument();
  expect(screen.getByRole("heading", { level: 3, name: "Everyday" })).toBeInTheDocument();
});

/**
 * Another tab or an agent got there first. The page read nothing after being
 * refused, so every press went on sending the version it had already lost with.
 */
describe("after a refusal", () => {
  it("archives with the version there is now, on the second press", async () => {
    const { state, invalidated } = await open([account("a", "Everyday")], { refusal: stale });
    state.list = [account("a", "Everyday", { version: 2 })];
    press("Everyday", "Archive");
    await screen.findByText(/“Everyday” was not archived/);
    await waitFor(() => expect(invalidated).toEqual(["accounts", "session"]));
    await waitFor(() => {
      press("Everyday", "Archive");
      expect(state.written.at(-1)).toMatchObject({ expectedVersion: 2 });
    });
  });

  it("reopens Edit on what the account says now", async () => {
    const { state, invalidated } = await open([account("a", "Everyday", { notes: "Old note" })], {
      refusal: stale,
    });
    state.list = [account("a", "Everyday", { version: 2, notes: "New note" })];
    press("Everyday", "Edit");
    let dialog = screen.getByRole("dialog", { name: "Edit account" });
    fireEvent.submit(dialog.querySelector("form")!);
    await waitFor(() => expect(invalidated).toEqual(["accounts", "session"]));
    fireEvent.click(within(dialog).getByRole("button", { name: /Close/ }));

    await waitFor(() => {
      press("Everyday", "Edit");
      dialog = screen.getByRole("dialog", { name: "Edit account" });
      expect(within(dialog).getByLabelText(/Notes/)).toHaveValue("New note");
    });
  });
});

describe("what still names an account", () => {
  const search = "?accounts=a&preset=all-time";

  it("is linked from a refused archive, over every date", async () => {
    await open([account("a", "Everyday")], {
      refusal: {
        code: "CONFLICT",
        message: "2 staged rows name this account.",
        details: { stagedTransactionCount: 2 },
      },
    });
    press("Everyday", "Archive");
    const alert = (await screen.findByText(/“Everyday” was not archived/)).closest("[role]")!;
    const links = within(alert as HTMLElement).getAllByRole("link");
    expect(links.map((link) => [link.textContent, link.getAttribute("href")])).toEqual([
      ["Staged", `/staged${search}`],
    ]);
  });

  it("is linked from a refused delete, each kind to its own page", async () => {
    const used = {
      transactionCount: 1,
      stagedTransactionCount: 1,
      postingCount: 2,
      recurrenceCount: 1,
      templateCount: 1,
    };
    await open([account("a", "Everyday")], {
      refusal: { code: "CONFLICT", message: accountInUseRefusal(used), details: used },
    });
    press("Everyday", "Delete if unused");
    const dialog = screen.getByRole("dialog", { name: "Delete this account?" });
    expect(dialog).toHaveTextContent(
      "If a transaction, a staged row, a recurring transaction or a template names “Everyday”, this is refused",
    );
    fireEvent.click(within(dialog).getByRole("button", { name: "Delete account" }));

    const alert = (await screen.findByText(/“Everyday” was not deleted/)).closest("[role]")!;
    const links = within(alert as HTMLElement).getAllByRole("link");
    expect(links.map((link) => [link.textContent, link.getAttribute("href")])).toEqual([
      ["Transactions", `/transactions${search}`],
      ["Staged", `/staged${search}`],
      ["Recurring", "/recurrences"],
      ["Templates", "/templates"],
    ]);
  });

  it("is what Staged then lists", async () => {
    const asked: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = new URL(String(input), window.location.origin);
        if (url.pathname === "/api/v1/staged-transactions") asked.push(url.search);
        const empty: PaginatedPage<StagedTransaction> = {
          items: [],
          nextCursor: null,
          page: 1,
          pageSize: 0,
          totalCount: 0,
          cursorAvailable: false,
          totalPages: 1,
        };
        return Response.json(
          /staged-transactions|import-batches|proposals/.test(url.pathname) ? empty : [],
        );
      }),
    );
    window.history.replaceState(null, "", `/staged${search}`);
    render(
      <QueryClientProvider client={new QueryClient()}>
        <TimezoneProvider timezone="UTC">
          <BrowserRouter>
            <StagingPage />
          </BrowserRouter>
        </TimezoneProvider>
      </QueryClientProvider>,
    );
    await waitFor(() => expect(asked.some((query) => query.includes("accountId=a"))).toBe(true));
  });
});

/**
 * Somebody archiving a frozen account to free a place moved its balance out of
 * the totals and freed nothing, and the dialog had said neither.
 */
describe("what archiving and restoring do to the plan's places", () => {
  const held = { balance: "25", balancePresentation: { label: "Balance", amount: "25" } };
  const list = [
    account("a", "Everyday", held),
    account("b", "Joint", { ...held, frozen: true, active: false }),
    account("c", "Cash"),
    account("d", "Old savings", { archivedAt: "2026-02-01T00:00:00.000Z" }),
  ];

  it.each([
    ["Everyday", /It is in use, so archiving it frees its place\./],
    ["Joint", /It is frozen and holds no place, so archiving it frees none\./],
  ])("says what archiving %s frees", async (name, said) => {
    await open(list, { session: sessionWith(limited, 2) });
    press(name, "Archive");
    expect(screen.getByRole("dialog", { name: "Archive this account?" })).toHaveTextContent(said);
  });

  it("says that restoring takes one", async () => {
    await open(list, { session: sessionWith(limited, 2) });
    press("Old savings", "Restore");
    expect(screen.getByRole("dialog", { name: "Restore this account?" })).toHaveTextContent(
      "It takes one of the three places on your plan, and 2 of them are in use now.",
    );
  });

  it("says nothing of places where no plan limits them", async () => {
    await open(list);
    press("Everyday", "Archive");
    const dialog = screen.getByRole("dialog", { name: "Archive this account?" });
    expect(dialog).toHaveTextContent(/Restoring the account posts it back/);
    expect(dialog).not.toHaveTextContent(/place/);
  });
});

it("puts a refused currency beside the currency, not only at the top of the form", async () => {
  // Beside the field, the balance had already been relabeled in the new
  // currency with nothing near it saying that it was refused.
  const message = "Currency cannot change after the account is in use.";
  await open([account("a", "Everyday")], {
    refusal: { code: "CONFLICT", message, details: [{ path: ["currency"], message }] },
  });
  press("Everyday", "Edit");
  const dialog = screen.getByRole("dialog", { name: "Edit account" });
  fireEvent.submit(dialog.querySelector("form")!);
  const currency = within(dialog).getByLabelText(/Currency or crypto asset/);
  await waitFor(() =>
    expect(currency).toHaveAccessibleDescription(expect.stringContaining(message)),
  );
});
