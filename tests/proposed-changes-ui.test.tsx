// @vitest-environment jsdom

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ProposalDetail, ProposalSummary } from "../src/shared/domain.js";
import StagingPage from "../src/client/pages/StagingPage.js";
import { BrowserRouter } from "../src/client/router.js";
import { TimezoneProvider } from "../src/client/timezone.js";

const edit: ProposalSummary = {
  id: "11111111-1111-4111-8111-111111111111",
  kind: "update_transaction",
  note: "The receipt says eleven.",
  createdAt: "2026-04-01T12:00:00.000Z",
  subject: "Market",
  transactionCount: 1,
  clientId: "agent-1",
  clientName: "Kitchen agent",
};
const editDetail: ProposalDetail = {
  ...edit,
  stale: false,
  transactionsTruncated: false,
  merge: null,
  join: null,
  transactions: [
    {
      id: "22222222-2222-4222-8222-222222222222",
      date: "2026-03-01",
      type: "withdrawal",
      payee: "Market",
      amount: "10",
      currency: "USD",
      stale: false,
      changes: [
        {
          field: "date",
          before: [{ text: "2026-03-01" }],
          after: [{ text: "2026-03-02" }],
        },
        {
          field: "amount",
          before: [{ amount: "10", currency: "USD" }],
          after: [{ amount: "11", currency: "USD" }],
        },
        { field: "category", before: [], after: [{ text: "Treats", isNew: true }] },
        {
          field: "split",
          before: [
            { text: "Food", amount: "4", currency: "USD" },
            { amount: "6", currency: "USD" },
          ],
          after: [],
        },
      ],
    },
  ],
};
const merge: ProposalSummary = {
  id: "33333333-3333-4333-8333-333333333333",
  kind: "merge_payees",
  note: null,
  createdAt: "2026-04-02T12:00:00.000Z",
  subject: "Market",
  transactionCount: null,
  clientId: "agent-1",
  clientName: "Kitchen agent",
};
const mergeDetail: ProposalDetail = {
  ...merge,
  stale: false,
  transactionsTruncated: false,
  join: null,
  transactions: [],
  merge: {
    target: "Market",
    sources: [
      { name: "MARKET ST", transactionCount: 1 },
      { name: "Mkt", transactionCount: 1200 },
    ],
  },
};

const BARE = {
  "/api/v1/accounts": true,
  "/api/v1/categories": true,
  "/api/v1/payees/suggestions": true,
};
const EMPTY = {
  items: [],
  nextCursor: null,
  page: 1,
  pageSize: 50,
  totalCount: 0,
  cursorAvailable: false,
  totalPages: 1,
};
type Answer = { status?: number; body: unknown };

function show(
  details: ProposalDetail[],
  answer: (request: Request) => Answer = () => ({ body: {} }),
) {
  const waiting = [...details];
  const read: string[] = [];
  const sent: { method: string; path: string; type: string | null; body: unknown }[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(new URL(String(input), window.location.origin), init);
      const { pathname } = new URL(request.url);
      const reply = ({ status = 200, body }: Answer) =>
        new Response(JSON.stringify(body), {
          status,
          headers: { "Content-Type": "application/json" },
        });
      if (request.method === "GET") {
        read.push(pathname);
        if (pathname === "/api/v1/proposals") {
          return reply({ body: { items: waiting, nextCursor: null } });
        }
        const proposal = waiting.find((one) => pathname.endsWith(one.id));
        // The rest of the page, which is a queue with nothing in it.
        return reply({ body: proposal ?? (pathname in BARE ? [] : { ...EMPTY }) });
      }
      sent.push({
        method: request.method,
        path: pathname,
        type: request.headers.get("content-type"),
        body: await request.clone().json(),
      });
      const answered = answer(request);
      if ((answered.status ?? 200) < 400) waiting.shift();
      return reply(answered);
    }),
  );
  render(
    <QueryClientProvider
      client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
    >
      <TimezoneProvider timezone="UTC">
        <BrowserRouter>
          <StagingPage />
        </BrowserRouter>
      </TimezoneProvider>
    </QueryClientProvider>,
  );
  return { read, sent };
}

const open = async (headline: string) => {
  fireEvent.click(
    await screen.findByRole("button", {
      name: "Review change",
      description: new RegExp(headline),
    }),
  );
  return screen.findByRole("dialog", { name: headline });
};

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("the changes an agent proposed", () => {
  it("takes up no room when there are none", async () => {
    const { read } = show([]);
    await waitFor(() => expect(read).toContain("/api/v1/proposals"));
    expect(screen.queryByRole("region", { name: "Proposed changes" })).toBeNull();
  });

  it("says what each would do and why, and shows every field before and after", async () => {
    show([editDetail, mergeDetail]);
    const region = await screen.findByRole("region", { name: "Proposed changes" });
    expect(region).toHaveTextContent(
      "Edit transaction “Market”Kitchen agent · The receipt says eleven.",
    );
    expect(region).toHaveTextContent("Merge payees into “Market”");

    const dialog = await open("Edit transaction “Market”");
    const fields = (await within(dialog).findAllByRole("term")).map((term) => [
      term.textContent,
      term.nextElementSibling?.textContent,
    ]);
    expect(fields).toEqual([
      ["Date", "Mar 1, 2026becomesMar 2, 2026"],
      ["Amount", "$10.00becomes$11.00"],
      ["Category", "NonebecomesTreats (new)"],
      ["Split", "Food $4.00, $6.00becomesNone"],
    ]);
  });

  it("says what a merge takes away before it is committed", async () => {
    show([mergeDetail]);
    const dialog = await open("Merge payees into “Market”");
    expect(await within(dialog).findByText("MARKET ST")).toBeVisible();
    expect(dialog).toHaveTextContent("Mkt · 1,200 transactions");
    expect(dialog).toHaveTextContent("these names are gone afterward. There is no undo.");
  });

  it("shows both records a proposed transfer would join, and says where it went", async () => {
    const half = {
      kind: "staged",
      version: 1,
      date: "2026-03-06",
      description: null,
      notes: null,
      amount: "250",
      currency: "USD",
      categoryName: null,
      splitTotal: null,
    } as const;
    show(
      [
        {
          id: "44444444-4444-4444-8444-444444444444",
          kind: "join_transfer",
          note: null,
          createdAt: "2026-04-02T12:00:00.000Z",
          subject: "CARD PAYMENT",
          transactionCount: null,
          clientId: "agent-1",
          clientName: "Kitchen agent",
          stale: false,
          transactionsTruncated: false,
          transactions: [],
          merge: null,
          join: {
            from: {
              ...half,
              id: "55555555-5555-4555-8555-555555555555",
              type: "withdrawal",
              payee: "CARD PAYMENT",
              accountId: "66666666-6666-4666-8666-666666666666",
              accountName: "Checking",
            },
            to: null,
          },
        },
      ],
      () => ({
        body: {
          id: "44444444-4444-4444-8444-444444444444",
          kind: "join_transfer",
          updatedTransactionCount: 0,
          updatedStagedTransactionCount: 2,
        },
      }),
    );
    const dialog = await open("Join “CARD PAYMENT” as a transfer");
    expect(await within(dialog).findByText(/Money out/)).toHaveTextContent("Money out · −$250.00");
    expect(dialog).toHaveTextContent("Money inThis record has changed or is not here anymore.");
    fireEvent.click(within(dialog).getByRole("button", { name: "Commit change" }));
    await screen.findByText("Joined as one transfer, still waiting below.");
  });

  it("commits the one on screen, says what changed and hands it focus", async () => {
    const { sent } = show([editDetail], () => ({
      body: {
        id: edit.id,
        kind: edit.kind,
        updatedTransactionCount: 1,
        updatedStagedTransactionCount: 0,
      },
    }));
    const dialog = await open("Edit transaction “Market”");
    await within(dialog).findByText("Amount");
    fireEvent.click(within(dialog).getByRole("button", { name: "Commit change" }));
    const outcome = await screen.findByText("Proposed change committed. 1 transaction changed.");
    expect(sent).toEqual([
      {
        method: "POST",
        path: "/api/v1/proposals:commit",
        type: "application/json",
        body: { id: edit.id, allowDuplicate: false, idempotencyKey: expect.any(String) },
      },
    ]);
    expect(outcome.closest("[tabindex]")).toHaveFocus();
    await waitFor(() =>
      expect(screen.queryByRole("region", { name: "Proposed changes" })).toBeNull(),
    );
  });

  it("says what it does to a balance somebody agreed, before and after", async () => {
    const said =
      "You reconciled Checking to 940 USD on 2026-11-30. This takes 1 USD off what it held then.";
    show([{ ...editDetail, warnings: [said] }], () => ({
      body: {
        id: edit.id,
        kind: edit.kind,
        updatedTransactionCount: 1,
        updatedStagedTransactionCount: 0,
        warnings: [said],
      },
    }));
    const dialog = await open("Edit transaction “Market”");
    expect(await within(dialog).findByText(said)).toBeVisible();
    fireEvent.click(within(dialog).getByRole("button", { name: "Commit change" }));
    await screen.findByText(`Proposed change committed. 1 transaction changed. ${said}`);
  });

  it("leaves another one open that was opened while the first was being committed", async () => {
    show([editDetail, mergeDetail], () => ({
      body: {
        id: edit.id,
        kind: edit.kind,
        updatedTransactionCount: 1,
        updatedStagedTransactionCount: 0,
      },
    }));
    const answered = vi.mocked(fetch).getMockImplementation()!;
    let finish = () => {};
    const held = new Promise<void>((resolve) => (finish = resolve));
    vi.mocked(fetch).mockImplementation(async (input, init) => {
      if (init?.method === "POST") await held;
      return answered(input, init);
    });
    const dialog = await open("Edit transaction “Market”");
    await within(dialog).findByText("Amount");
    fireEvent.click(within(dialog).getByRole("button", { name: "Commit change" }));
    fireEvent.click(within(dialog).getByRole("button", { name: /^(Cancel|Close)/ }));
    await open("Merge payees into “Market”");
    finish();
    await screen.findByText("Proposed change committed. 1 transaction changed.");
    expect(screen.getByRole("dialog", { name: "Merge payees into “Market”" })).toBeVisible();
  });

  it("offers to commit a possible duplicate anyway, once it has been told", async () => {
    const { sent } = show([editDetail], (request) =>
      sent.length > 1
        ? {
            body: {
              id: edit.id,
              kind: edit.kind,
              updatedTransactionCount: 1,
              updatedStagedTransactionCount: 0,
            },
          }
        : {
            status: 409,
            body: { error: { code: "DUPLICATE", message: `Already here. ${request.method}` } },
          },
    );
    const dialog = await open("Edit transaction “Market”");
    await within(dialog).findByText("Amount");
    fireEvent.click(within(dialog).getByRole("button", { name: "Commit change" }));
    fireEvent.click(await within(dialog).findByRole("button", { name: "Commit anyway" }));
    await screen.findByText("Proposed change committed. 1 transaction changed.");
    expect(sent.map(({ body }) => (body as { allowDuplicate: boolean }).allowDuplicate)).toEqual([
      false,
      true,
    ]);
  });

  it("cannot commit one that is out of date, and says why", async () => {
    show([{ ...editDetail, stale: true }]);
    const dialog = await open("Edit transaction “Market”");
    await within(dialog).findByText("Something it names has changed since it was proposed.");
    expect(within(dialog).getByRole("button", { name: "Commit change" })).toBeDisabled();
    expect(within(dialog).getByRole("button", { name: "Discard change" })).toBeEnabled();
  });

  it("discards one, and says nothing changed", async () => {
    const { read, sent } = show([editDetail]);
    const dialog = await open("Edit transaction “Market”");
    fireEvent.click(within(dialog).getByRole("button", { name: "Discard change" }));
    await screen.findByText("Proposed change discarded. Nothing in your books changed.");
    // The route answers 415 to a request that names no content type.
    expect(sent).toMatchObject([
      { method: "DELETE", path: `/api/v1/proposals/${edit.id}`, type: "application/json" },
    ]);
    // The list is read again and the one that is gone is not, which would be a 404.
    await waitFor(() =>
      expect(read.filter((path) => path === "/api/v1/proposals")).toHaveLength(2),
    );
    expect(read.filter((path) => path.endsWith(edit.id))).toHaveLength(1);
  });
});
