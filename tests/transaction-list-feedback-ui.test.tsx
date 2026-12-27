// @vitest-environment jsdom

import { QueryClientProvider } from "@tanstack/react-query";
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type { ComponentProps } from "react";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { Account, Category, StagedTransaction, Transaction } from "../src/client/api.js";
import { createQueryClient } from "../src/client/query-client.js";
import { BrowserRouter } from "../src/client/router.js";
import { TimezoneProvider } from "../src/client/timezone.js";
import { TransactionBrowser } from "../src/client/TransactionBrowser.js";

/**
 * What the transaction list says after a press: about that press and no other,
 * once, and with a way on. Every case here was two notices about one thing, a
 * notice about something else, or none.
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
const groceries: Category = { id: id(2), name: "Groceries", kind: "expense", version: 1 };
const spent = (n: number, payee: string, over: Partial<Transaction> = {}): Transaction => ({
  id: id(n),
  type: "withdrawal",
  date: "2026-07-10",
  payee,
  description: null,
  categoryId: groceries.id,
  category: groceries,
  sourceAccountId: checking.id,
  sourceAccount: { id: checking.id, name: checking.name, currency: "USD" },
  sourceAmount: "12.34",
  sourceCurrency: "USD",
  version: 3,
  legs: [],
  ...over,
});
const market = spent(10, "Market");
const again = spent(11, "Market", { date: "2026-07-12", sourceAmount: "5" });
const waiting = (n: number, payee: string): StagedTransaction => ({
  id: id(n),
  draft: {
    type: "withdrawal",
    date: "2026-07-01",
    payee,
    fromAccountId: checking.id,
    categoryId: groceries.id,
    amount: "9",
  },
  version: 1,
  status: "staged",
  validationIssues: [],
  createdAt: "2026-07-01T00:00:00.000Z",
});

type Sent = { method: string; path: string; query: URLSearchParams; body: Record<string, unknown> };
type Answer = Response | Promise<Response> | undefined;
const refusal = (status: number, code: string, message: string, details?: unknown) =>
  Response.json({ error: { code, message, details } }, { status });

function open({
  items = () => [market, again],
  totalCount = 2,
  totalPages = 1,
  staged = [],
  accounts = [checking],
  answer,
  ...props
}: {
  items?: (page: number) => Transaction[];
  totalCount?: number;
  totalPages?: number;
  staged?: StagedTransaction[];
  accounts?: Account[];
  answer?: (request: Sent, soFar: number) => Answer;
} & Partial<ComponentProps<typeof TransactionBrowser>> = {}) {
  const sent: Sent[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input), window.location.origin);
      const request: Sent = {
        method: init?.method ?? "GET",
        path: url.pathname.replace("/api/v1", ""),
        query: url.searchParams,
        body: init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {},
      };
      const soFar = sent.filter((one) => one.path === request.path).length;
      sent.push(request);
      const answered = await answer?.(request, soFar);
      if (answered) return answered;
      if (request.method === "GET" && request.path === "/transactions") {
        const page = Number(url.searchParams.get("page") ?? 1);
        const shown = items(page);
        return Response.json({
          items: shown,
          nextCursor: null,
          page,
          pageSize: Math.max(1, Math.ceil(totalCount / totalPages)),
          totalCount,
          cursorAvailable: false,
          totalPages,
        });
      }
      if (request.path === "/staged-transactions") {
        return Response.json({ items: staged, nextCursor: null, totalCount: staged.length });
      }
      if (request.path === "/accounts") return Response.json(accounts);
      if (request.path === "/categories") return Response.json([groceries]);
      return Response.json([]);
    }),
  );
  window.history.replaceState(
    null,
    "",
    "/transactions?start=2026-07-01&end=2026-07-31&preset=custom",
  );
  // The app's own, because what it does with a refusal is part of what is said.
  const client = createQueryClient();
  client.setDefaultOptions({ queries: { retry: false, staleTime: Infinity } });
  render(
    <QueryClientProvider client={client}>
      <TimezoneProvider timezone="UTC">
        <BrowserRouter>
          <TransactionBrowser
            heading={{ kind: "section", title: "Transactions", description: "For this test." }}
            {...props}
          />
        </BrowserRouter>
      </TimezoneProvider>
    </QueryClientProvider>,
  );
  return { sent, to: (path: string) => sent.filter((one) => one.path === path) };
}

const button = (name: string | RegExp) => screen.getByRole("button", { name });
const press = (name: string | RegExp) => fireEvent.click(button(name));
const boxes = () => screen.findAllByRole("checkbox", { name: /^Select transaction / });
const tick = async (index: number) => fireEvent.click((await boxes())[index]!);
const inDialog = (name: string) => within(screen.getByRole("dialog", { name }));
const describeSelected = (words: string) => {
  press("Edit selected");
  const dialog = inDialog("Edit selected transactions");
  fireEvent.click(dialog.getByText("Change description"));
  fireEvent.change(dialog.getByLabelText("New description"), { target: { value: words } });
  fireEvent.click(dialog.getByRole("button", { name: "Apply changes" }));
  return dialog;
};
const changed = (updatedCount: number) =>
  Response.json({ updatedCount, selectionCount: updatedCount, items: [] });
/** A request the server is still at work on, and the end of it. */
const held = () => {
  let finish: (response: Response) => void = () => {};
  const response = new Promise<Response>((resolve) => {
    finish = resolve;
  });
  return { response, finish: (with_: Response) => finish(with_) };
};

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

describe("a row's own controls", () => {
  it("are named for the row, among others with the same payee", async () => {
    open();
    await boxes();
    for (const verb of ["Edit", "Delete", "Actions for"]) {
      const names = screen
        .getAllByRole("button", { name: new RegExp(`^${verb} Market`) })
        .map((one) => one.getAttribute("aria-label"));
      expect(names).toEqual([
        `${verb} Market, Jul 10, 2026, −$12.34`,
        `${verb} Market, Jul 12, 2026, −$5.00`,
      ]);
    }
  });

  it("wait for a delete that is under way, on every row", async () => {
    const { response, finish } = held();
    const { to } = open({
      answer: ({ path }) => (path.endsWith("/deleted") ? response : undefined),
    });
    await boxes();
    press(/^Delete Market, Jul 10/);
    fireEvent.click(
      inDialog("Delete this transaction?").getByRole("button", { name: "Delete transaction" }),
    );
    await waitFor(() => expect(button(/^Delete Market, Jul 10/)).toHaveAttribute("aria-disabled"));
    for (const name of [
      /^Delete Market, Jul 10/,
      /^Delete Market, Jul 12/,
      /^Edit Market, Jul 1/,
    ]) {
      for (const one of screen.getAllByRole("button", { name })) {
        expect(one).toHaveAttribute("aria-disabled", "true");
        fireEvent.click(one);
      }
    }
    expect(screen.queryAllByRole("dialog")).toEqual([]);
    finish(Response.json({ ...market, version: 4, deletedAt: "2026-07-13T00:00:00.000Z" }));
    expect(await screen.findByText(/^Deleted “Market”/)).toBeInTheDocument();
    expect(to(`/transactions/${market.id}/deleted`)).toHaveLength(1);
    expect(screen.queryByText(/was not deleted/)).toBeNull();
    await waitFor(() =>
      expect(button(/^Delete Market, Jul 12/)).not.toHaveAttribute("aria-disabled"),
    );
  });

  it("show the row as it is after one was refused because it had changed", async () => {
    const { to } = open({
      answer: ({ path }) =>
        path.endsWith("/deleted")
          ? refusal(409, "STALE_VERSION", "This changed while you were editing.")
          : undefined,
    });
    await boxes();
    press(/^Delete Market, Jul 10/);
    fireEvent.click(
      inDialog("Delete this transaction?").getByRole("button", { name: "Delete transaction" }),
    );
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "“Market” was not deleted. It changed after this list was read. The list now shows it as it is, so look at it there first.",
    );
    await waitFor(() => expect(to("/transactions").length).toBeGreaterThan(1));
  });
});

describe("a delete of several", () => {
  const removeSelected = async () => {
    await tick(0);
    press("Delete selected");
    fireEvent.click(
      inDialog("Delete these transactions?").getByRole("button", {
        name: /^Delete \d* ?transaction/,
      }),
    );
  };

  it("that met a change is said once, and not again after the next press", async () => {
    open({
      answer: ({ path }) =>
        path === "/transactions/bulk-delete"
          ? refusal(409, "STALE_VERSION", "Transaction changed; reload it and try again.")
          : path === "/transactions/bulk-edit"
            ? changed(1)
            : undefined,
    });
    await removeSelected();
    expect(await screen.findByText(/^A selected transaction changed\./)).toBeInTheDocument();
    expect(screen.queryByText(/reload it and try again/)).toBeNull();

    await tick(0);
    describeSelected("Later");
    expect(await screen.findByText("1 transaction updated.")).toBeInTheDocument();
    expect(screen.queryByText(/^A selected transaction changed\./)).toBeNull();
    expect(screen.queryByText(/reload it and try again/)).toBeNull();
  });

  it("is sent again as itself when its answer was lost", async () => {
    const { to } = open({
      answer: ({ path }, soFar) => {
        if (path !== "/transactions/bulk-delete") return undefined;
        if (soFar === 0) throw new TypeError("Failed to fetch");
        return changed(1);
      },
    });
    await removeSelected();
    expect(await screen.findByText(/this may not have been saved/)).toBeInTheDocument();
    press("Delete selected");
    fireEvent.click(
      inDialog("Delete these transactions?").getByRole("button", {
        name: /^Delete \d* ?transaction/,
      }),
    );
    expect(await screen.findByText("Deleted 1 transaction.")).toBeInTheDocument();
    const [first, second] = to("/transactions/bulk-delete").map((one) => one.body.idempotencyKey);
    expect(first).toBeTruthy();
    expect(second).toBe(first);
  });
});

describe("an edit of several", () => {
  it("is sent again as itself when its answer was lost, and as another once it is changed", async () => {
    const { to } = open({
      answer: ({ path }, soFar) => {
        if (path !== "/transactions/bulk-edit") return undefined;
        if (soFar < 2) throw new TypeError("Failed to fetch");
        return changed(1);
      },
    });
    await tick(0);
    const dialog = describeSelected("One");
    await dialog.findByText(/this may not have been saved/);
    const apply = () => fireEvent.click(dialog.getByRole("button", { name: "Apply changes" }));
    apply();
    await waitFor(() => expect(to("/transactions/bulk-edit")).toHaveLength(2));
    await waitFor(() =>
      expect(dialog.getByRole("button", { name: "Apply changes" })).not.toHaveAttribute(
        "aria-disabled",
      ),
    );
    fireEvent.change(dialog.getByLabelText("New description"), { target: { value: "Two" } });
    apply();
    await waitFor(() => expect(to("/transactions/bulk-edit")).toHaveLength(3));
    const [first, second, third] = to("/transactions/bulk-edit").map(
      (one) => one.body.idempotencyKey,
    );
    expect(second).toBe(first);
    expect(third).not.toBe(first);
  });

  it("names the rows that look alike above the button that lets them", async () => {
    open({
      answer: ({ path, body }) =>
        path !== "/transactions/bulk-edit"
          ? undefined
          : body.allowDuplicates
            ? changed(2)
            : refusal(409, "DUPLICATE", "Two selected transactions appear to be duplicates", {
                rows: [
                  {
                    id: market.id,
                    date: "2026-07-10",
                    payee: "Market",
                    amount: "12.34",
                    currency: "USD",
                  },
                  {
                    id: again.id,
                    date: "2026-07-12",
                    payee: "Market",
                    amount: "5",
                    currency: "USD",
                  },
                ],
              }),
    });
    await tick(0);
    await tick(1);
    const dialog = describeSelected("Same");
    const alert = await dialog.findByRole("alert");
    expect(
      within(alert)
        .getAllByRole("listitem")
        .map((row) => row.textContent),
    ).toEqual(["Market, Jul 10, 2026, $12.34", "Market, Jul 12, 2026, $5.00"]);
    const anyway = within(alert).getByRole("button", { name: "Apply anyway" });
    expect(anyway.closest(".alert-action")).not.toBeNull();
    fireEvent.click(anyway);
    expect(await screen.findByText("2 transactions updated.")).toBeInTheDocument();
  });

  it("goes on with a row its own Edit changed after it was ticked", async () => {
    let current = market;
    const { to } = open({
      items: () => [current, again],
      answer: ({ method, path, body }) => {
        if (method === "PUT" && path === `/transactions/${market.id}`) {
          current = { ...market, payee: "Farm shop", version: 4 };
          return Response.json(current);
        }
        return path === "/transactions/bulk-edit" && body ? changed(2) : undefined;
      },
    });
    await tick(0);
    await tick(1);
    press(/^Edit Market, Jul 10/);
    const dialog = inDialog("Edit transaction");
    fireEvent.change(dialog.getByLabelText("Payee"), { target: { value: "Farm shop" } });
    fireEvent.click(dialog.getByRole("button", { name: "Save changes" }));
    await screen.findByRole("button", { name: /^Edit Farm shop/ });
    expect(screen.getByText("2 transactions selected")).toBeInTheDocument();
    describeSelected("Both");
    await waitFor(() => expect(to("/transactions/bulk-edit")).toHaveLength(1));
    expect(to("/transactions/bulk-edit")[0]!.body.selection).toEqual({
      mode: "ids",
      items: expect.arrayContaining([
        { id: market.id, expectedVersion: 4 },
        { id: again.id, expectedVersion: 3 },
      ]),
    });
  });

  it("says every field that rows from another page close", async () => {
    open({
      items: (page) => [spent(20 + page, `Shop ${page}`)],
      totalCount: 2,
      totalPages: 2,
    });
    await tick(0);
    press("Next page");
    await screen.findByRole("link", { name: "Shop 2" });
    await tick(0);
    press("Edit selected");
    const dialog = inDialog("Edit selected transactions");
    expect(
      dialog.getByText(/so Category, Account and Type cannot be changed here/),
    ).toBeInTheDocument();
    for (const field of ["Change category", "Change account", "Change type"]) {
      expect(dialog.getByRole("checkbox", { name: field })).toBeDisabled();
    }
  });
});

describe("a selection of everything that matches", () => {
  const preview = (over: object = {}) =>
    Response.json({
      count: 3,
      fingerprint: "a".repeat(64),
      activeCount: 3,
      deletedCount: 0,
      transferCount: 0,
      splitCount: 0,
      currencies: ["USD"],
      frozenCount: 0,
      frozenAccounts: [],
      ...over,
    });
  const selectAll = async () => {
    await tick(0);
    press("Select all 3 matching");
  };

  it("says that it could not be counted, and counts again", async () => {
    let away = true;
    open({
      totalCount: 3,
      totalPages: 2,
      answer: ({ path }) =>
        path !== "/transactions/bulk-selection"
          ? undefined
          : away
            ? refusal(503, "UNAVAILABLE", "The server is busy.")
            : preview(),
    });
    await selectAll();
    expect(
      await screen.findByText(/^Your count of matching transactions did not load/),
    ).toBeInTheDocument();
    for (const name of ["Delete selected", "Edit selected"]) {
      expect(button(name)).toHaveAccessibleDescription(
        "The matching transactions could not be counted.",
      );
    }
    expect(screen.queryByText("Wait for the selection to be counted.")).toBeNull();
    away = false;
    press("Try again");
    expect(
      await screen.findByText("3 transactions matching this view selected"),
    ).toBeInTheDocument();
    expect(button("Delete selected")).toBeEnabled();
  });

  it("names the frozen accounts in it, on a page or not, once for both buttons", async () => {
    open({
      totalCount: 3,
      totalPages: 2,
      answer: ({ path }) =>
        path === "/transactions/bulk-selection"
          ? preview({
              frozenCount: 2,
              frozenAccounts: [
                { id: id(3), name: "Old card" },
                { id: id(4), name: "Savings" },
              ],
            })
          : undefined,
    });
    await selectAll();
    const [reason, ...others] = await screen.findAllByText(
      /^"Old card" and "Savings" are frozen\..* Take the transactions on them out of the selection, and the rest can go through\.$/,
    );
    expect(others).toEqual([]);
    expect(screen.getByText("2 on a frozen account")).toBeInTheDocument();
    for (const name of ["Delete selected", "Edit selected"]) {
      expect(button(name)).toBeDisabled();
      expect(button(name)).toHaveAttribute("aria-describedby", reason!.id);
    }
  });
});

describe("what waits in the queue, above what is in the books", () => {
  it("follows the order asked for, is counted apart, and is on the first page only", async () => {
    const { to } = open({
      items: (page) => [spent(20 + page, `Shop ${page}`)],
      totalCount: 2,
      totalPages: 2,
      staged: [waiting(30, "Waiting one"), waiting(31, "Waiting two")],
      includeStaged: true,
      fixedCategoryId: groceries.id,
    });
    expect(
      await screen.findByRole("rowheader", { name: "2 staged transactions, not in the books yet" }),
    ).toHaveAttribute("scope", "rowgroup");
    fireEvent.click(
      within(screen.getByRole("columnheader", { name: /^Amount/ })).getByRole("button"),
    );
    await waitFor(() => {
      const { query } = to("/staged-transactions").at(-1)!;
      expect([query.get("sort"), query.get("direction")]).toEqual(["amount", "desc"]);
    });
    await waitFor(() => expect(button("Next page")).toBeEnabled());
    press("Next page");
    await screen.findByRole("link", { name: "Shop 2" });
    expect(screen.queryByText("Waiting one")).toBeNull();
    expect(screen.queryByText(/not in the books yet/)).toBeNull();
  });
});

describe("the file it exports", () => {
  it("says that no deleted entry goes in one, while they are on the page", async () => {
    vi.stubGlobal(
      "URL",
      Object.assign(URL, { createObjectURL: () => "blob:", revokeObjectURL: () => {} }),
    );
    const { to } = open({
      answer: ({ path }) => (path === "/csv/export" ? new Response("Date") : undefined),
    });
    await boxes();
    const said = "Deleted transactions are left out of the file.";
    expect(screen.queryByText(said)).toBeNull();
    fireEvent.click(screen.getByRole("checkbox", { name: "Show deleted" }));
    expect(await screen.findByText(said)).toBeInTheDocument();
    expect(button(/Export CSV/)).toHaveAccessibleDescription(said);
    press(/Export CSV/);
    await waitFor(() => expect(to("/csv/export")).toHaveLength(1));
    expect(to("/csv/export")[0]!.query.has("includeDeleted")).toBe(false);
  });
});

describe("an entry added from the list", () => {
  const add = async (date: string) => {
    await boxes();
    await waitFor(() => expect(button(/Add transaction/)).toBeEnabled());
    press(/Add transaction/);
    const dialog = inDialog("Add a transaction");
    fireEvent.change(dialog.getByLabelText("Payee"), { target: { value: "Bakery" } });
    fireEvent.change(dialog.getByLabelText("Amount (USD)"), { target: { value: "4" } });
    fireEvent.change(dialog.getByLabelText("Date"), { target: { value: date } });
    fireEvent.click(dialog.getByRole("button", { name: /Commit transaction/ }));
  };
  const saves = (date: string): Parameters<typeof open>[0] => ({
    answer: ({ method, path }) =>
      method === "POST" && path === "/transactions"
        ? Response.json(spent(40, "Bakery", { date }))
        : undefined,
  });

  it("is said to have been, where the list shows it", async () => {
    open(saves("2026-07-20"));
    await add("2026-07-20");
    const said = await screen.findByText("Added “Bakery”, Jul 20, 2026.");
    await waitFor(() => expect(said.closest("[role=status]")).toHaveFocus());
    expect(within(said).queryByRole("link")).toBeNull();
  });

  it("is said to be outside the dates, with a way to it, where it is", async () => {
    open(saves("2026-08-03"));
    await add("2026-08-03");
    const said = await screen.findByText(
      /^Added “Bakery”, Aug 3, 2026\. It is outside the dates shown here\./,
    );
    const link = within(said).getByRole("link", { name: "Show that day" });
    expect(link).toHaveAttribute(
      "href",
      "/transactions?preset=custom&start=2026-08-03&end=2026-08-03",
    );
  });

  it("is said to be missing from a template's list, where it was not made from it", async () => {
    open({ ...saves("2026-07-20"), fixedTemplateId: id(5) });
    await add("2026-07-20");
    expect(
      await screen.findByText(/^Added “Bakery”, Jul 20, 2026\. This list does not show it\./),
    ).toBeInTheDocument();
  });
});

describe("an entry edited from the list", () => {
  const mortgage: Account = { ...checking, id: id(3), name: "Mortgage", type: "loan" };
  const part = (n: number, over: Partial<Transaction["legs"][number]>) => ({
    id: id(n),
    categoryId: null,
    category: null,
    accountId: null,
    account: null,
    amount: "6.17",
    note: null,
    ...over,
  });
  const principal = part(61, { accountId: mortgage.id, account: mortgage });
  const split = (...legs: Transaction["legs"]) =>
    spent(60, "Lender", { categoryId: null, category: null, legs });
  const interest = part(62, { categoryId: groceries.id, category: groceries });
  /** Opens the entry the list has, and saves it with the server answering this one. */
  const save = async (
    before: Transaction,
    after: Transaction,
    props: Partial<ComponentProps<typeof TransactionBrowser>> = {},
  ) => {
    const { to } = open({
      items: () => [before],
      totalCount: 1,
      accounts: [checking, mortgage],
      answer: ({ method, path }) =>
        method === "PUT" && path === `/transactions/${before.id}`
          ? Response.json({ ...after, version: 4 })
          : undefined,
      ...props,
    });
    await boxes();
    if (!props.fixedAccountId) {
      fireEvent.click(screen.getByRole("checkbox", { name: "Uncategorized only" }));
    }
    press(new RegExp(`^Edit ${before.payee}`));
    const dialog = inDialog("Edit transaction");
    fireEvent.change(dialog.getByLabelText("Payee"), { target: { value: `${before.payee}.` } });
    fireEvent.click(dialog.getByRole("button", { name: "Save changes" }));
    await waitFor(() => expect(to(`/transactions/${before.id}`)).toHaveLength(1));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  };
  const gone = () => screen.queryByText(/This list does not show it/);

  it("is still on the page of an account one of its parts is in", async () => {
    const payment = split(interest, principal);
    await save(payment, payment, { fixedAccountId: mortgage.id });
    expect(gone()).toBeNull();
  });

  it.each([
    ["a part moved to an account", split(interest, principal)],
    [
      "a balance adjustment",
      spent(60, "Lender", { categoryId: null, category: null, adjustment: true }),
    ],
  ])("has left the uncategorized ones as %s", async (_what, after) => {
    await save(split(interest, part(61, {})), after);
    expect(gone()).toBeInTheDocument();
  });
});

describe("rows still here from the last answer", () => {
  it("are marked as such while the next is on its way", async () => {
    const { response, finish } = held();
    open({
      answer: ({ path, query }) =>
        path === "/transactions" && query.get("search") ? response : undefined,
    });
    await boxes();
    const table = screen.getByRole("region", { name: "Transactions" });
    expect(table).toHaveAttribute("aria-busy", "false");
    fireEvent.change(screen.getByRole("searchbox"), { target: { value: "Farm" } });
    await waitFor(() => expect(table).toHaveAttribute("aria-busy", "true"));
    expect(screen.getByText("Updating…")).toBeInTheDocument();
    finish(
      Response.json({
        items: [spent(50, "Farm shop")],
        nextCursor: null,
        page: 1,
        pageSize: 50,
        totalCount: 1,
        cursorAvailable: true,
        totalPages: 1,
      }),
    );
    await screen.findByRole("link", { name: "Farm shop" });
    expect(screen.queryByText("Updating…")).toBeNull();
  });
});
