// @vitest-environment jsdom

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Account } from "../src/client/api.js";
import TransferMatchesPage from "../src/client/pages/TransferMatchesPage.js";
import { BrowserRouter, Route, Routes } from "../src/client/router.js";
import { TimezoneProvider } from "../src/client/timezone.js";
import { UndoJoin } from "../src/client/TransferJoin.js";
import type { TransferHalf, TransferJoin, TransferMatch } from "../src/shared/domain.js";

const paid: TransferHalf = {
  kind: "staged",
  id: "staged-1",
  version: 2,
  type: "withdrawal",
  date: "2026-03-06",
  payee: "CARD PAYMENT",
  description: null,
  notes: null,
  accountId: "checking",
  accountName: "Checking",
  amount: "250",
  currency: "USD",
  splitTotal: null,
  categoryName: "Bills",
};
const arrived = (over: Partial<TransferMatch> = {}): TransferMatch => ({
  ...paid,
  id: "staged-2",
  version: 4,
  type: "deposit",
  date: "2026-03-09",
  payee: "PAYMENT RECEIVED",
  accountId: "card",
  accountName: "Card",
  categoryName: null,
  daysApart: 3,
  otherCurrency: false,
  declined: false,
  alsoFitsCount: 0,
  ...over,
});
const second = arrived({
  id: "staged-3",
  version: 1,
  payee: "THANK YOU",
  accountName: "Other card",
});

type Answer = { status?: number; body: unknown };

function show(
  matches: TransferMatch[],
  {
    queue = ["staged-1"],
    path = "/staged/transfers/staged-1",
    answer = () => ({ body: {} }),
    wider = [],
    accounts = [],
  }: {
    queue?: string[];
    path?: string;
    answer?: (sent: { path: string; body: unknown }[]) => Answer;
    wider?: TransferMatch[];
    accounts?: Partial<Account>[];
  } = {},
) {
  const sent: { path: string; body: unknown }[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input), window.location.origin);
      if (init?.method === "POST") {
        sent.push({ path: url.pathname, body: JSON.parse(String(init.body)) });
        const { status = 200, body } = answer(sent);
        return Response.json(body, { status });
      }
      if (url.pathname.endsWith("/transfer-matches")) {
        const asked = url.pathname.split("/").at(-2)!;
        return Response.json({
          half: { ...paid, id: asked },
          matches: url.searchParams.get("wider") ? [...matches, ...wider] : matches,
          matchesTruncated: false,
        });
      }
      if (url.pathname === "/api/v1/accounts") return Response.json(accounts);
      return Response.json({
        items: queue.map((id) => ({ id })),
        page: 1,
        pageSize: 200,
        totalCount: queue.length,
        cursorAvailable: false,
        totalPages: 1,
        nextCursor: null,
      });
    }),
  );
  window.history.replaceState(null, "", path);
  render(
    <QueryClientProvider
      client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
    >
      <TimezoneProvider timezone="UTC">
        <BrowserRouter>
          <Routes>
            <Route path="/staged/transfers" element={<TransferMatchesPage />} />
            <Route path="/staged/transfers/:id" element={<TransferMatchesPage />} />
          </Routes>
        </BrowserRouter>
      </TimezoneProvider>
    </QueryClientProvider>,
  );
  return sent;
}

const card = (payee: string) =>
  screen.findByRole("region", { name: new RegExp(`${payee} on .*possible other half`) });
const press = (within_: HTMLElement, name: string) =>
  fireEvent.click(within(within_).getByRole("button", { name }));

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  window.history.replaceState(null, "", "/");
});

describe("reviewing the possible halves of a transfer", () => {
  it("shows both rows as they arrived, signed, and every match with none picked", async () => {
    show([arrived({ alsoFitsCount: 1 }), second]);
    const opened = await screen.findByRole("region", { name: "The row you opened" });
    expect(opened).toHaveTextContent("−$250.00");
    expect(opened).toHaveTextContent("CategoryBills");
    const first = await card("PAYMENT RECEIVED");
    expect(first).toHaveTextContent("+$250.00");
    expect(first).toHaveTextContent("AccountCard");
    expect(first).toHaveTextContent(
      "3 days apart. It could as well be the other half of another row waiting here.",
    );
    expect(await card("THANK YOU")).toBeVisible();
    expect(screen.getAllByRole("button", { name: "Join as one transfer" })).toHaveLength(2);
  });

  it("joins the pair that was pressed, at the versions on screen, and moves on", async () => {
    const sent = show([arrived(), second], { queue: ["staged-1", "staged-2", "staged-4"] });
    press(await card("PAYMENT RECEIVED"), "Join as one transfer");
    // Past the other half as well, which is not half of anything now.
    await waitFor(() => expect(window.location.pathname).toBe("/staged/transfers/staged-4"));
    expect(
      await screen.findByText("CARD PAYMENT and PAYMENT RECEIVED are one transfer now."),
    ).toBeVisible();
    expect(sent).toEqual([
      {
        path: "/api/v1/transfer-joins",
        body: {
          stagedId: "staged-1",
          expectedVersion: 2,
          other: { kind: "staged", id: "staged-2", expectedVersion: 4 },
          allowDuplicate: false,
          idempotencyKey: expect.any(String),
        },
      },
    ]);
  });

  it("says the run is finished when the last pair is joined", async () => {
    show([arrived()], { queue: ["staged-1", "staged-2"] });
    press(await card("PAYMENT RECEIVED"), "Join as one transfer");
    const done = await screen.findByText(
      /CARD PAYMENT and PAYMENT RECEIVED are one transfer now\. Nothing else in the queue/,
    );
    expect(done.closest("[tabindex]")).toHaveFocus();
  });

  it("stays on the row while another match is left to answer for", async () => {
    const sent = show([arrived(), second], { queue: ["staged-1", "staged-4"] });
    press(await card("PAYMENT RECEIVED"), "Keep separate");
    await waitFor(() => expect(sent).toHaveLength(1));
    expect(sent[0]).toEqual({
      path: "/api/v1/transfer-joins:decline",
      body: { stagedId: "staged-1", other: { kind: "staged", id: "staged-2" } },
    });
    expect(window.location.pathname).toBe("/staged/transfers/staged-1");
    // The pair's own card goes, with the button that was pressed on it.
    const kept = await screen.findByText("CARD PAYMENT and PAYMENT RECEIVED are kept separate.");
    await waitFor(() => expect(kept.closest("[tabindex]")).toHaveFocus());
  });

  it("moves on when the only match is turned down", async () => {
    show([arrived()], { queue: ["staged-1", "staged-4"] });
    press(await card("PAYMENT RECEIVED"), "Keep separate");
    await waitFor(() => expect(window.location.pathname).toBe("/staged/transfers/staged-4"));
  });

  it("goes on to the record that was turned down, which may fit something else", async () => {
    show([arrived()], { queue: ["staged-1", "staged-2"] });
    press(await card("PAYMENT RECEIVED"), "Keep separate");
    await waitFor(() => expect(window.location.pathname).toBe("/staged/transfers/staged-2"));
  });

  it("asks again before joining into something that looks like it is here already", async () => {
    const sent = show([arrived()], {
      answer: (all) =>
        all.length > 1
          ? { body: {} }
          : { status: 409, body: { error: { code: "DUPLICATE", message: "Already here." } } },
    });
    press(await card("PAYMENT RECEIVED"), "Join as one transfer");
    expect(await screen.findByText("Already here.")).toBeVisible();
    press(await card("PAYMENT RECEIVED"), "Join anyway");
    await waitFor(() => expect(sent).toHaveLength(2));
    expect(sent.map(({ body }) => (body as { allowDuplicate: boolean }).allowDuplicate)).toEqual([
      false,
      true,
    ]);
  });

  it("says what joining does to a balance that was agreed, on the day the entry keeps", async () => {
    const reconciledTo = (date: string) => ({
      id: "checking",
      name: "Checking",
      type: "checking" as const,
      currency: "USD",
      reconciledTo: { date, balance: "900" },
    });
    // The row is dated the 6th and the entry the 9th, and the entry's day is
    // the one the transfer gets, so a statement of the 8th is not touched.
    const recorded = arrived({ kind: "committed" });
    show([recorded, second], { accounts: [reconciledTo("2026-03-31")] });
    await waitFor(async () =>
      expect(await card("PAYMENT RECEIVED")).toHaveTextContent(
        "You reconciled Checking to $900.00 on Mar 31, 2026. This takes $250.00 off what it held then.",
      ),
    );
    // Two rows still in the queue change nothing by being joined.
    expect(await card("THANK YOU")).not.toHaveTextContent("reconciled");
    cleanup();
    show([recorded], { accounts: [reconciledTo("2026-03-08")] });
    expect(await card("PAYMENT RECEIVED")).toHaveTextContent("Joining changes this entry");
    expect(screen.queryByText(/You reconciled/)).toBeNull();
  });

  it("shows other currencies and turned-down pairs only when somebody asks", async () => {
    show([], {
      wider: [
        arrived({ currency: "EUR", amount: "231.4", otherCurrency: true }),
        arrived({ id: "staged-5", payee: "NO", declined: true }),
      ],
    });
    expect(await screen.findByText("No other half to offer")).toBeVisible();
    fireEvent.click(
      screen.getByRole("button", { name: "Show other currencies and turned-down pairs" }),
    );
    expect(await card("PAYMENT RECEIVED")).toHaveTextContent(
      "It is in another currency, so only you can say whether the two belong together. Each keeps its own amount.",
    );
    expect(screen.getByRole("group", { name: "Possible other halves" })).toHaveFocus();
    const turnedDown = await card("NO");
    expect(turnedDown).toHaveTextContent("You have said these two are not a transfer.");
    expect(within(turnedDown).queryByRole("button", { name: "Keep separate" })).toBeNull();
    expect(within(turnedDown).getByRole("button", { name: "Join as one transfer" })).toBeEnabled();
  });

  it("says joining changes an entry that is in the books already", async () => {
    show([arrived({ kind: "committed" })]);
    expect(await card("PAYMENT RECEIVED")).toHaveTextContent(
      "Joining changes this entry in your books from what it is to a transfer.",
    );
  });

  it("says a payment stays the split it is, and joins the row to one part of it", async () => {
    show([arrived({ kind: "committed", splitTotal: "1896.2" })]);
    const match = await card("PAYMENT RECEIVED");
    expect(match).toHaveTextContent("SplitOne part of $1,896.20");
    expect(match).toHaveTextContent("Joining keeps the split as it is");
    expect(match).not.toHaveTextContent("to a transfer");
    press(match, "Join to this part");
    expect(
      await screen.findByText(/CARD PAYMENT and PAYMENT RECEIVED are joined now\./),
    ).toBeInTheDocument();
  });
});

describe("taking a joined transfer apart", () => {
  const join: TransferJoin = {
    id: "staged-2",
    transfer: { kind: "committed", id: "tx-1", version: 7 },
    from: paid,
    to: arrived(),
  };
  function Page() {
    const [joinId, setJoinId] = useState<string | null>(null);
    const [notice, setNotice] = useState<string | null>(null);
    return (
      <>
        <button onClick={() => setJoinId("staged-2")}>Open</button>
        <p>{notice}</p>
        <UndoJoin joinId={joinId} onClose={() => setJoinId(null)} onUndone={setNotice} />
      </>
    );
  }
  const open = (undo: Answer = { body: {} }) => {
    const sent: unknown[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        if (init?.method !== "DELETE") return Response.json(join);
        sent.push({ path: String(input), body: JSON.parse(String(init.body)) });
        return Response.json(undo.body, { status: undo.status ?? 200 });
      }),
    );
    render(
      <QueryClientProvider
        client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
      >
        <TimezoneProvider timezone="UTC">
          <Page />
        </TimezoneProvider>
      </QueryClientProvider>,
    );
    fireEvent.click(screen.getByRole("button", { name: "Open" }));
    return sent;
  };

  it("shows what each record said, and undoes it at the version it read", async () => {
    const sent = open();
    const dialog = await screen.findByRole("dialog", { name: "Take this transfer apart?" });
    expect(await within(dialog).findByText("CARD PAYMENT")).toBeVisible();
    expect(dialog).toHaveTextContent("Money out · −$250.00");
    expect(dialog).toHaveTextContent("Money in · +$250.00");
    expect(dialog).toHaveTextContent("The other stays in your books as it was before.");
    press(dialog, "Take it apart");
    expect(
      await screen.findByText("Transfer taken apart. One half is waiting in Staged again."),
    ).toBeVisible();
    expect(sent).toEqual([
      { path: "/api/v1/transfer-joins/staged-2", body: { expectedVersion: 7 } },
    ]);
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("stays open with the reason when it is refused", async () => {
    open({ status: 409, body: { error: { code: "CONFLICT", message: "Restore it first." } } });
    const dialog = await screen.findByRole("dialog", { name: "Take this transfer apart?" });
    await within(dialog).findByText("CARD PAYMENT");
    press(dialog, "Take it apart");
    expect(await within(dialog).findByText("Restore it first.")).toBeVisible();
  });
});
