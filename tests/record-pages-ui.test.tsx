// @vitest-environment jsdom

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type { ComponentType } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Session } from "../src/client/api.js";
import AccountDetailPage from "../src/client/pages/AccountDetailPage.js";
import AccountsPage from "../src/client/pages/AccountsPage.js";
import ActivityPage from "../src/client/pages/ActivityPage.js";
import CategoriesPage from "../src/client/pages/CategoriesPage.js";
import CategoryDetailPage from "../src/client/pages/CategoryDetailPage.js";
import DuplicateReviewPage from "../src/client/pages/DuplicateReviewPage.js";
import PayeesPage from "../src/client/pages/PayeesPage.js";
import RecurrencesPage from "../src/client/pages/RecurrencesPage.js";
import StagingPage from "../src/client/pages/StagingPage.js";
import TagDetailPage from "../src/client/pages/TagDetailPage.js";
import TagsPage from "../src/client/pages/TagsPage.js";
import TemplateDetailPage from "../src/client/pages/TemplateDetailPage.js";
import TemplatesPage from "../src/client/pages/TemplatesPage.js";
import TransactionsPage from "../src/client/pages/TransactionsPage.js";
import { BrowserRouter, Route, Routes } from "../src/client/router.js";
import { TimezoneProvider } from "../src/client/timezone.js";

const session = {
  user: { id: "someone", email: "someone@example.com", emailVerified: true },
  preferences: { defaultCurrency: "USD", timezone: "UTC", chosen: true },
} as unknown as Session;

/**
 * A page about one record, before it has the record and when it never will, and
 * the pages that list them when there are none.
 */
const ID = "44444444-4444-4444-8444-444444444444";
const noRows = {
  items: [],
  nextCursor: null,
  page: 1,
  pageSize: 50,
  totalCount: 0,
  totalPages: 1,
  cursorAvailable: true,
};
const PAGED = new Set(
  [
    "transactions",
    "staged-transactions",
    "tags",
    "tags/summaries",
    "audit-events",
    "import-batches",
    "proposals",
    "recurrences",
  ].map((list) => `/api/v1/${list}`),
);
type Answer = Response | Promise<Response>;

function open(
  Page: ComponentType,
  path: string,
  address: string,
  answer: (url: URL) => Answer | undefined = () => undefined,
) {
  window.history.replaceState(null, "", address);
  const asked: string[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(String(input), window.location.origin);
      asked.push(`${url.pathname}${url.search}`);
      const own = answer(url);
      if (own) return own;
      return Response.json(PAGED.has(url.pathname) ? noRows : []);
    }),
  );
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <TimezoneProvider timezone="UTC">
        <BrowserRouter>
          <Routes>
            <Route path={path} element={<Page />} />
          </Routes>
        </BrowserRouter>
      </TimezoneProvider>
    </QueryClientProvider>,
  );
  return { asked, client };
}
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  window.history.replaceState(null, "", "/");
});

const RECORDS = [
  ["account", AccountDetailPage, "accounts/:accountId", "/accounts", "Accounts"],
  ["category", CategoryDetailPage, "categories/:categoryId", "/categories", "Categories"],
  ["template", TemplateDetailPage, "templates/:templateId", "/transaction-templates", "Templates"],
  ["tag", TagDetailPage, "tags/:tagId", "/tags", "Tags"],
] as const;

describe.each(RECORDS)("a page about one %s", (what, Page, path, resource, list) => {
  const at = (id: string) => `/${path.replace(/:\w+/, id)}`;
  const nowhere = new RegExp(`This address does not lead to one of your ${list.toLowerCase()}`);

  it("says an address cut short leads nowhere, and asks nothing about it", async () => {
    const { asked } = open(Page, `/${path}`, at("4444-44"));
    expect(await screen.findByText(nowhere)).toBeInTheDocument();
    expect(screen.getByRole("link", { name: `Open ${list}` })).toHaveAttribute(
      "href",
      `/${path.split("/")[0]}`,
    );
    expect(asked.filter((one) => one.startsWith(`/api/v1${resource}/4444`))).toEqual([]);
  });

  // What an agent is told to do with an id is no help to somebody with a link.
  it("says the same of one that has gone, in no words meant for a program", async () => {
    open(Page, `/${path}`, at(ID), (url) =>
      url.pathname === `/api/v1${resource}/${ID}`
        ? Response.json(
            { error: { code: "NOT_FOUND", message: "Use an id returned by a list or a create." } },
            { status: 404 },
          )
        : undefined,
    );
    expect(await screen.findByText(nowhere)).toBeInTheDocument();
    expect(screen.queryByText(/returned by a list/)).toBeNull();
  });

  it("starts its list with the record and not after it", async () => {
    // A tag's name is read with every other tag's.
    const own = [`/api/v1${resource}/${ID}`, "/api/v1/tags/summaries"];
    const { asked } = open(Page, `/${path}`, at(ID), (url) =>
      own.includes(url.pathname) ? new Promise<Response>(() => {}) : undefined,
    );
    await waitFor(() =>
      expect(asked.some((one) => one.startsWith("/api/v1/transactions?"))).toBe(true),
    );
    // Named while it is on its way, so the page is never blank under a title.
    expect(screen.getByRole("heading", { level: 1 })).toHaveTextContent(new RegExp(what, "i"));
  });
});

describe("the headings of a page with nothing on it", () => {
  it.each([
    ["Accounts", () => <AccountsPage session={session} />],
    ["Activity", ActivityPage],
    ["Categories", CategoriesPage],
    ["Duplicate review", DuplicateReviewPage],
    ["Payees", PayeesPage],
    ["Recurring transactions", RecurrencesPage],
    ["Staged transactions", StagingPage],
    ["Tags", TagsPage],
    ["Templates", TemplatesPage],
  ] as const)("%s skips no level on the way to the empty one", async (_name, Page) => {
    open(Page, "/", "/");
    await waitFor(() => expect(document.querySelector(".empty-state")).not.toBeNull());
    const levels = screen
      .getAllByRole("heading")
      .map((heading) => Number(heading.tagName.slice(1)));
    const skipped = levels.filter((level, index) => level > (levels[index - 1] ?? 0) + 1);
    expect(skipped, `levels in order: ${levels.join(", ")}`).toEqual([]);
  });
});

/**
 * Figures from the last answer stand while the next is on its way. Unmarked,
 * the balance somebody had just corrected read as a fix that had not worked.
 */
describe("an account's figures while they are read again", () => {
  it("are marked as such, and so is its register", async () => {
    let hold = false;
    const { client } = open(
      AccountDetailPage,
      "/accounts/:accountId",
      `/accounts/${ID}`,
      ({ pathname }) => {
        if (pathname === `/api/v1/accounts/${ID}`) {
          return Response.json({
            id: ID,
            name: "Checking",
            type: "checking",
            currency: "USD",
            openingDate: "2026-01-01",
          });
        }
        if (hold) return new Promise<Response>(() => {});
        const figure = { balance: "10", balancePresentation: { label: "Balance", amount: "10" } };
        if (pathname.endsWith("/balances")) {
          return Response.json({
            opening: figure,
            current: figure,
            ending: figure,
            range: { today: "2026-07-01" },
          });
        }
        if (pathname.endsWith("/reconciliations")) return Response.json(noRows);
        if (!pathname.endsWith("/register")) return undefined;
        return Response.json({
          asOf: "2026-07-01",
          openingBalance: "0",
          closingBalance: "10",
          entries: [],
        });
      },
    );
    const figures = await screen.findByRole("region", { name: "Account balances" });
    fireEvent.click(screen.getByRole("button", { name: /Show register/ }));
    const register = await waitFor(() => {
      const found = document.querySelector(".register-body");
      expect(found).not.toBeNull();
      return found!;
    });
    await waitFor(() => expect(figures).toHaveAttribute("aria-busy", "false"));
    expect(register).toHaveAttribute("aria-busy", "false");
    hold = true;
    void client.invalidateQueries();
    await waitFor(() => expect(figures).toHaveAttribute("aria-busy", "true"));
    expect(register).toHaveAttribute("aria-busy", "true");
    expect(within(register as HTMLElement).getByText(/Updating/)).toBeInTheDocument();
  });
});

describe("dates in an address that no calendar has", () => {
  it("are left out and said to have been, both of them", async () => {
    const { asked } = open(
      TransactionsPage,
      "/transactions",
      "/transactions?start=2026-13-45&end=2026-07-31&preset=custom",
    );
    expect(
      await screen.findByText(/The dates in this address could not be read, so they were left out/),
    ).toBeInTheDocument();
    await waitFor(() => expect(asked.some((one) => one.includes("/transactions?"))).toBe(true));
    expect(asked.filter((one) => /2026-13-45|end=2026-07-31/.test(one))).toEqual([]);
  });
});
