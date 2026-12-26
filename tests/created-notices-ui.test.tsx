// @vitest-environment jsdom

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Session } from "../src/client/api.js";
import AccountsPage from "../src/client/pages/AccountsPage.js";
import DashboardPage from "../src/client/pages/DashboardPage.js";
import RecurrencesPage from "../src/client/pages/RecurrencesPage.js";
import StagingPage from "../src/client/pages/StagingPage.js";
import TemplatesPage from "../src/client/pages/TemplatesPage.js";
import { BrowserRouter } from "../src/client/router.js";
import { TimezoneProvider } from "../src/client/timezone.js";

/**
 * What a page says of a thing its own dialog saved. It said nothing, so one the
 * list was filtered away from looked like one that had not been saved, and
 * people entered it again.
 */
const checking = {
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
const NEW = "99999999-9999-4999-8999-999999999999";
const session = {
  user: { id: "someone", email: "someone@example.com", emailVerified: true },
  preferences: { defaultCurrency: "USD", timezone: "UTC", chosen: true },
} as unknown as Session;
const paged = (items: unknown[]) => ({
  items,
  nextCursor: null,
  page: 1,
  pageSize: 50,
  totalCount: items.length,
  totalPages: 1,
  cursorAvailable: false,
});

const sent: { path: string; body: Record<string, unknown> }[] = [];

/** Keeps what is written and lists it from then on, as the server does. */
function open(page: ReactNode, address = "/") {
  window.history.replaceState(null, "", address);
  sent.length = 0;
  const kept: Record<string, unknown[]> = {
    "/accounts": [checking],
    "/transaction-templates": [],
    "/recurrences": [],
    "/staged-transactions": [],
  };
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const path = new URL(String(input), window.location.origin).pathname.replace("/api/v1", "");
      if (init?.body) {
        const body = JSON.parse(String(init.body)) as Record<string, unknown>;
        sent.push({ path, body });
        if (path === `/staged-transactions/${NEW}`) {
          const [row] = kept["/staged-transactions"] as Record<string, unknown>[];
          return Response.json(Object.assign(row!, { draft: body.draft, version: 2 }));
        }
        if (path === "/staged-transactions/commit") {
          return Response.json({ items: [{ stagedId: NEW, suggestedCategory: null }] });
        }
        const draft = (body.draft ?? body) as Record<string, unknown>;
        const saved = {
          ...checking,
          id: NEW,
          status: "staged",
          validationIssues: [],
          legs: [],
          notification: null,
          frequency: "monthly",
          interval: 1,
          anchorDate: "2026-08-01",
          monthPolicy: "last_day",
          weekendPolicy: "allow",
          nextOccurrenceDate: "2026-08-01",
          nextOccurrence: { occurrenceDate: "2026-08-01", postedDate: "2026-08-01" },
          proposesFrom: "2026-07-01",
          lastOccurrenceDate: null,
          createdAt: "2026-01-01T00:00:00.000Z",
          // An entry in the books is its fields; a row in the queue holds them.
          ...(path === "/transactions" ? draft : body),
        };
        kept[path]?.push(saved);
        return Response.json(saved);
      }
      if (path === "/recurrences") return Response.json({ today: "2026-07-01", items: kept[path] });
      if (path === "/staged-transactions" || path === "/import-batches" || path === "/proposals") {
        return Response.json(paged(kept[path] ?? []));
      }
      if (path === "/summary") return Response.json({ currencies: [], accounts: [] });
      if (path === "/budget-report") return Response.json({ periods: [] });
      return Response.json(kept[path] ?? []);
    }),
  );
  render(
    <QueryClientProvider
      client={
        new QueryClient({
          defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
        })
      }
    >
      <TimezoneProvider timezone="UTC">
        <BrowserRouter>{page}</BrowserRouter>
      </TimezoneProvider>
    </QueryClientProvider>,
  );
}
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  window.history.replaceState(null, "", "/");
});

const dialog = () => within(document.querySelector("dialog[open]") as HTMLElement);
/** Once it can be pressed: a form needs the accounts before it can open. */
const press = async (name: RegExp) => {
  await waitFor(() => expect(screen.getAllByRole("button", { name })[0]).toBeEnabled());
  fireEvent.click(screen.getAllByRole("button", { name })[0]!);
};
const type = (label: RegExp | string, value: string) =>
  fireEvent.change(dialog().getAllByLabelText(label)[0]!, { target: { value } });
const save = () => fireEvent.submit(document.querySelector("dialog[open] form")!);

describe("something added from a page that lists it", () => {
  it.each([
    [
      "account",
      <AccountsPage key="page" session={session} />,
      "Search accounts",
      /New account/,
      () => type("Account name", "Holiday"),
      "“Holiday” added.",
    ],
    [
      "template",
      <TemplatesPage key="page" />,
      "Search templates",
      /New template/,
      () => type(/Template name/, "Holiday"),
      "Template “Holiday” added.",
    ],
    [
      "recurring transaction",
      <RecurrencesPage key="page" />,
      "Search recurring transactions",
      /New recurring/,
      () => {
        type(/^Name/, "Holiday");
        type("Payee", "Hotel");
        type(/^Account$/, checking.id);
      },
      "Recurring transaction “Holiday” added.",
    ],
  ] as const)("says the %s was, and shows it where the search leaves it out", async (...one) => {
    const [, page, search, add, fill, said] = one;
    open(page);
    await press(add);
    fill();
    save();
    const told = await screen.findByText(said);
    await waitFor(() => expect(told.closest("[role=status]")).toHaveFocus());

    fireEvent.change(await screen.findByLabelText(search), {
      target: { value: "nothing like it" },
    });
    await press(add);
    fill();
    save();
    const hidden = await screen.findByText(/The search or filter above leaves it out\./);
    fireEvent.click(within(hidden).getByRole("button", { name: "Show it" }));
    expect(screen.getByLabelText(search)).toHaveValue("");
    expect(screen.queryByText(/leaves it out/)).toBeNull();
  });
});

describe("a transaction added from a page that lists none", () => {
  it("is said to be in Transactions, with the way there", async () => {
    open(<DashboardPage defaultCurrency="USD" />);
    await press(/Add transaction/);
    type("Payee", "Bakery");
    type("Amount (USD)", "4");
    type("Date", "2026-07-20");
    save();
    const told = await screen.findByText(/^Added “Bakery”, Jul 20, 2026\. It is in Transactions\./);
    expect(within(told).getByRole("link", { name: "Show that day" })).toHaveAttribute(
      "href",
      "/transactions?preset=custom&start=2026-07-20&end=2026-07-20",
    );
  });
});

describe("the queue", () => {
  const stage = async (payee: string, date: string) => {
    await press(/Stage transaction/);
    type("Payee", payee);
    type("Amount (USD)", "4");
    type("Date", date);
    save();
  };

  it("says where a row outside its dates is", async () => {
    open(<StagingPage />, "/staged?preset=custom&start=2026-07-01&end=2026-07-31");
    await stage("Bakery", "2026-08-03");
    expect(await screen.findByText(/^Staged “Bakery”, Aug 3, 2026\./)).toBeInTheDocument();
  });

  it("says one thing at a time, and names a row's controls for the row", async () => {
    open(<StagingPage />, "/staged?preset=custom&start=2026-07-01&end=2026-07-31");
    await stage("Bakery", "2026-07-20");
    expect(await screen.findByText("Staged “Bakery”, Jul 20, 2026.")).toBeInTheDocument();
    fireEvent.click(
      await screen.findByRole("button", { name: "Commit Bakery, Jul 20, 2026, −$4.00" }),
    );
    expect(await screen.findByText("Bakery committed.")).toBeInTheDocument();
    expect(screen.queryByText(/^Staged “Bakery”/)).toBeNull();
  });

  it("goes on with a ticked row that its own Edit changed", async () => {
    open(<StagingPage />, "/staged?preset=custom&start=2026-07-01&end=2026-07-31");
    await stage("Bakery", "2026-07-20");
    fireEvent.click(await screen.findByRole("checkbox", { name: /^Select Bakery/ }));
    await press(/^Edit Bakery/);
    type("Payee", "Bakery and cafe");
    save();
    await screen.findByRole("checkbox", { name: /^Select Bakery and cafe/ });
    expect(screen.getByRole("checkbox", { name: /^Select Bakery and cafe/ })).toBeChecked();
    await press(/^Commit selected/);
    await waitFor(() =>
      expect(sent.filter(({ path }) => path.endsWith("/commit")).at(-1)?.body).toMatchObject({
        stagedIds: [NEW],
        expectedVersions: { [NEW]: 2 },
      }),
    );
  });
});
