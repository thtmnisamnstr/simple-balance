// @vitest-environment jsdom

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Account } from "../src/client/api.js";
import AccountDetailPage from "../src/client/pages/AccountDetailPage.js";
import { BrowserRouter, Route, Routes } from "../src/client/router.js";
import { TimezoneProvider } from "../src/client/timezone.js";
import type { Reconciliation } from "../src/shared/reconciliation.js";

/** What an account's own page says about being checked against its bank, and setting its balance. */
const accountId = "11111111-1111-4111-8111-111111111111";
const checking: Account = {
  id: accountId,
  name: "Checking",
  type: "checking",
  currency: "USD",
  openingDate: "2026-01-01",
  openingBalance: "1000",
  version: 1,
  archivedAt: null,
  balance: "940",
  balancePresentation: { label: "Balance", amount: "940" },
};
const side = (balance: string) => ({
  balance,
  balancePresentation: { label: "Balance", amount: balance },
});
const recordOf = (n: number, over: Partial<Reconciliation> = {}): Reconciliation => ({
  id: `${String(n).repeat(8)}-1111-4111-8111-111111111111`,
  accountId,
  kind: "statement",
  statementDate: `2026-0${n}-28`,
  statementBalance: "940",
  finishedAt: "2026-09-01T10:00:00.000Z",
  adjustmentId: null,
  bookBalance: "940",
  difference: "0",
  version: 2,
  createdAt: "2026-09-01T09:00:00.000Z",
  updatedAt: "2026-09-01T10:00:00.000Z",
  ...over,
});

function open(
  over: Partial<Account> = {},
  records: Reconciliation[] = [],
  save: (body: Record<string, unknown>) => Response = (body) =>
    Response.json(
      recordOf(8, {
        kind: "stated",
        statementDate: String(body.date),
        statementBalance: String(body.balance),
        adjustmentId: "99999999-1111-4111-8111-111111111111",
      }),
      { status: 201 },
    ),
) {
  const sent: Record<string, unknown>[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const { pathname, searchParams } = new URL(String(input), window.location.origin);
      if (pathname.endsWith("/stated-balances")) {
        const body = JSON.parse(String(init!.body)) as Record<string, unknown>;
        sent.push(body);
        return save(body);
      }
      if (pathname.endsWith("/balances")) {
        const end = searchParams.get("end");
        return Response.json({
          accountId,
          currency: "USD",
          range: { start: null, end, today: "2026-08-21" },
          beginning: side("1000"),
          ending: side(over.type === "credit_card" ? "-500" : "940"),
          current: side("940"),
          future: side("940"),
        });
      }
      if (pathname.endsWith("/reconciliations")) {
        return Response.json({
          items: records,
          page: 1,
          totalPages: 1,
          totalCount: records.length,
          offer: null,
        });
      }
      const [, id] = /^\/api\/v1\/reconciliations\/([^/]+)$/.exec(pathname) ?? [];
      if (id) {
        const found = records.find((record) => record.id === id)!;
        return Response.json({ ...found, changes: { count: 0, rows: [], fromTicks: "0" } });
      }
      if (pathname === `/api/v1/accounts/${accountId}`) {
        return Response.json({ ...checking, ...over });
      }
      return Response.json([]);
    }),
  );
  window.history.replaceState(null, "", `/accounts/${accountId}`);
  render(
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
            <Route path="*" element={<p>Elsewhere</p>} />
          </Routes>
        </BrowserRouter>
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

const fact = async (label: string) => (await screen.findByText(label)).nextElementSibling;

describe("when an account was last agreed", () => {
  it("is a date and how many entries are left to check", async () => {
    open({
      reconciledTo: { date: "2026-07-31", balance: "940" },
      balanceSetTo: { date: "2026-08-10", balance: "920" },
      unreconciledCount: 1,
    });
    expect(await fact("Reconciled to")).toHaveTextContent(
      "Jul 31, 2026. 1 entry is left to check.",
    );
    expect(await fact("Balance set")).toHaveTextContent("To $920.00 on Aug 10, 2026");
  });

  it("says when none is left, and nothing at all of an account nobody has reconciled", async () => {
    open({ reconciledTo: { date: "2026-07-31", balance: "940" }, unreconciledCount: 0 });
    expect(await fact("Reconciled to")).toHaveTextContent("No entry since is left to check.");
    cleanup();
    open({ reconciledTo: null, balanceSetTo: null, unreconciledCount: null });
    await screen.findByRole("heading", { name: "Checking" });
    expect(screen.queryByText("Reconciled to")).toBeNull();
    expect(screen.queryByRole("heading", { name: "Reconciliations" })).toBeNull();
  });
});

describe("the reconciliations of an account", () => {
  it("lists each with what it comes to now, and begins with the earliest that is out", async () => {
    open({ reconciledTo: { date: "2026-08-28", balance: "940" } }, [
      recordOf(9, { finishedAt: null, difference: "-3" }),
      recordOf(8, { difference: "20", bookBalance: "920" }),
      recordOf(7, { difference: "20", bookBalance: "920" }),
      recordOf(6, { kind: "stated" }),
    ]);
    const table = await screen.findByRole("table", { name: /^Reconciliations of Checking/ });
    const rows = within(table)
      .getAllByRole("row")
      .slice(1)
      .map((row) => row.textContent);
    expect(rows).toEqual([
      "Sep 28, 2026Statement$940.00OpenContinue",
      "Aug 28, 2026Statement$940.00Out by $20.00View",
      "Jul 28, 2026Statement$940.00Out by $20.00View",
      "Jun 28, 2026Balance you set$940.00AgreesView",
    ]);
    expect(screen.getByText(/You reconciled Checking to/)).toHaveTextContent("on Jul 28, 2026.");
    expect(screen.getByText(/2 of these are out\./)).toBeInTheDocument();
    expect(within(table).getByRole("link", { name: /^Continue/ })).toHaveAttribute(
      "href",
      `/accounts/${accountId}/reconcile`,
    );
  });

  it("puts focus on the list when the button that showed the rest of it goes", async () => {
    open(
      { reconciledTo: { date: "2026-07-31", balance: "940" }, unreconciledCount: 0 },
      Array.from({ length: 8 }, (_, one) => recordOf(8 - one)),
    );
    fireEvent.click(await screen.findByRole("button", { name: "Show all 8" }));
    const list = screen.getByRole("region", { name: "Reconciliations of Checking" });
    expect(within(list).getAllByRole("link", { name: /^View/ })).toHaveLength(8);
    expect(list).toHaveFocus();
  });

  it("offers no change on an account put away", async () => {
    open({ archivedAt: "2026-08-20T00:00:00.000Z" }, [recordOf(7, { difference: "20" })]);
    await screen.findByRole("table", { name: /^Reconciliations of Checking/ });
    for (const name of ["Reopen reconciliation", "Update balance"]) {
      expect(screen.queryByRole("button", { name })).toBeNull();
    }
    expect(screen.queryByRole("link", { name: "Reconcile account" })).toBeNull();
  });
});

describe("setting a balance", () => {
  const start = async () => {
    fireEvent.click(await screen.findByRole("button", { name: "Update balance" }));
    return screen.findByRole("dialog", { name: "Update balance" });
  };

  it("says what the books have and the entry it will write, before it writes it", async () => {
    const { sent } = open();
    const dialog = await start();
    expect(await within(dialog).findByText(/^Your books say \$940\.00/)).toHaveTextContent(
      "An entry for the difference makes them agree, and nothing already in them is changed.",
    );
    fireEvent.change(within(dialog).getByLabelText(/^Day/), { target: { value: "2026-08-15" } });
    fireEvent.change(within(dialog).getByLabelText(/^Balance/), { target: { value: "900" } });
    expect(await within(dialog).findByText(/Saving records/)).toHaveTextContent(
      "Saving records a balance adjustment of −$40.00 on Checking, dated Aug 15, 2026. It counts as neither income nor spending until you file it under a category.",
    );
    fireEvent.change(within(dialog).getByLabelText(/^Balance/), { target: { value: "940.00" } });
    expect(within(dialog).getByText(/^Your books say/)).toHaveTextContent(
      "That is the same, so no entry is recorded.",
    );
    fireEvent.change(within(dialog).getByLabelText(/^Balance/), { target: { value: "900" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Update balance" }));
    expect(await screen.findByText(/^Checking is set to/)).toHaveTextContent(
      "Checking is set to $900.00 on Aug 15, 2026. A balance adjustment was recorded for the difference.",
    );
    expect(sent).toEqual([
      { balance: "900", date: "2026-08-15", idempotencyKey: expect.any(String) },
    ]);
  });

  it("warns where the day is before the last statement", async () => {
    open({ reconciledTo: { date: "2026-08-20", balance: "940" } });
    const dialog = await start();
    fireEvent.change(within(dialog).getByLabelText(/^Day/), { target: { value: "2026-08-15" } });
    fireEvent.change(within(dialog).getByLabelText(/^Balance/), { target: { value: "900" } });
    expect(
      await within(dialog).findByText(
        "You reconciled Checking to $940.00 on Aug 20, 2026. This takes $40.00 off what it held then.",
      ),
    ).toBeInTheDocument();
  });

  it("asks what is owed on a card, and sends a debt as the books keep one", async () => {
    const { sent } = open({ type: "credit_card" });
    const dialog = await start();
    expect(await within(dialog).findByText(/^Your books say/)).toHaveTextContent("$500.00 owed");
    fireEvent.change(within(dialog).getByLabelText(/^You owe/), { target: { value: "450" } });
    expect(within(dialog).getByText(/Saving records/)).toHaveTextContent("+$50.00");
    fireEvent.click(within(dialog).getByRole("button", { name: "Update balance" }));
    await waitFor(() => expect(sent).toHaveLength(1));
    expect(sent[0]).toMatchObject({ balance: "-450" });
  });

  it("keeps what was typed when it is refused, and sends the same key again", async () => {
    let refused = false;
    const { sent } = open({}, [], () => {
      const first = !refused;
      refused = true;
      return first
        ? Response.json({ error: { code: "INTERNAL", message: "Not now" } }, { status: 502 })
        : Response.json(recordOf(8, { kind: "stated" }), { status: 201 });
    });
    const dialog = await start();
    fireEvent.change(within(dialog).getByLabelText(/^Balance/), { target: { value: "900" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Update balance" }));
    await within(dialog).findByRole("alert");
    expect(within(dialog).getByLabelText(/^Balance/)).toHaveValue("900");
    fireEvent.click(within(dialog).getByRole("button", { name: "Update balance" }));
    await waitFor(() => expect(sent).toHaveLength(2));
    expect(sent[0]!.idempotencyKey).toBe(sent[1]!.idempotencyKey);
  });
});
