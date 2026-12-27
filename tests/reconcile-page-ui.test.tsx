// @vitest-environment jsdom

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Account } from "../src/client/api.js";
import ReconcilePage from "../src/client/pages/ReconcilePage.js";
import { BrowserRouter, Route, Routes } from "../src/client/router.js";
import { TimezoneProvider } from "../src/client/timezone.js";
import { subtractDecimalText, sumDecimalText } from "../src/shared/amounts.js";
import { TICKS_CHANGED } from "../src/shared/reconciliation.js";
import type {
  ReconciliationDetail,
  ReconciliationEntry,
  StatementOffer,
} from "../src/shared/reconciliation.js";

/**
 * Working through a statement, against a server that keeps the ticks and works
 * the difference out from them, so that what is asserted is what the page does
 * with an answer and not what it was handed.
 */
const uuidOf = (n: number) => `${String(n).repeat(8)}-1111-4111-8111-111111111111`;
const checking: Account = {
  id: uuidOf(1),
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
const card: Account = { ...checking, id: uuidOf(2), name: "Card", type: "credit_card" };
const recordId = uuidOf(5);

const entry = (n: number, over: Partial<ReconciliationEntry> = {}): ReconciliationEntry => ({
  transactionId: uuidOf(n),
  date: "2026-11-05",
  type: "withdrawal",
  payee: `Shop ${n}`,
  description: null,
  amount: "-40",
  ticked: false,
  afterStatement: false,
  adjustment: false,
  inFile: null,
  ...over,
});

const record = (over: Partial<ReconciliationDetail> = {}): ReconciliationDetail => ({
  id: recordId,
  accountId: checking.id,
  kind: "statement",
  statementDate: "2026-11-30",
  statementBalance: "940",
  finishedAt: null,
  adjustmentId: null,
  bookBalance: "1000",
  difference: "-60",
  version: 1,
  createdAt: "2026-12-01T09:00:00.000Z",
  updatedAt: "2026-12-01T09:00:00.000Z",
  accountName: "Checking",
  accountType: "checking",
  currency: "USD",
  counts: { ticked: 0, unticked: 2, notInFile: 0 },
  imported: null,
  waiting: { count: 0, rows: [] },
  thrownOut: { count: 0, rows: [] },
  changes: { count: 0, rows: [], fromTicks: "0" },
  ...over,
});

type Sent = { method: string; path: string; body: Record<string, unknown> };

function open({
  account = checking,
  detail = null,
  entries = [entry(6), entry(7, { amount: "-20", date: "2026-11-20" })],
  offer = null,
  address = `/accounts/${account.id}/reconcile`,
  refuse,
}: {
  account?: Account;
  detail?: ReconciliationDetail | null;
  entries?: ReconciliationEntry[];
  offer?: StatementOffer | null;
  address?: string;
  /** An answer to give instead, for as long as it returns one, or a wait. */
  refuse?: (sent: Sent) => Response | undefined | Promise<void>;
} = {}) {
  let held = detail;
  let list = entries;
  const sent: Sent[] = [];
  /** The record as the server would work it out from what is ticked now. */
  const settled = () => {
    if (held && !held.finishedAt) {
      const bookBalance = sumDecimalText([
        "1000",
        ...list.filter((one) => one.ticked).map((one) => one.amount),
      ]);
      const ticked = list.filter((one) => one.ticked).length;
      held = {
        ...held,
        bookBalance,
        difference: subtractDecimalText(held.statementBalance, bookBalance),
        counts: { ...held.counts, ticked, unticked: list.length - ticked },
      };
    }
    return held;
  };
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input), window.location.origin);
      const path = url.pathname.replace("/api/v1", "");
      const method = init?.method ?? "GET";
      const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
      const request = { method, path, body };
      if (method !== "GET") sent.push(request);
      const refused = await refuse?.(request);
      if (refused) return refused;
      if (path === "/accounts") return Response.json([account]);
      if (path === `/accounts/${account.id}`) return Response.json(account);
      if (path === `/accounts/${account.id}/reconciliations`) {
        if (method === "POST") held = record({ ...(body as object), accountId: account.id });
        const items = held ? [settled()] : [];
        return method === "POST"
          ? Response.json(held, { status: 201 })
          : Response.json({ items, page: 1, totalPages: 1, totalCount: items.length, offer });
      }
      if (path === `/reconciliations/${recordId}/entries`) {
        if (method === "PUT") {
          const ids = body.transactionIds as string[] | undefined;
          list = list.map((one) =>
            !ids || ids.includes(one.transactionId)
              ? { ...one, ticked: body.ticked as boolean }
              : one,
          );
          return Response.json(settled());
        }
        const ticked = url.searchParams.get("ticked");
        const items = list.filter((one) => ticked === null || String(one.ticked) === ticked);
        return Response.json({ items, page: 1, totalPages: 1, totalCount: items.length });
      }
      if (path === `/reconciliations/${recordId}/finished`) {
        held = { ...settled()!, version: 2 };
        held =
          method === "POST"
            ? {
                ...held,
                finishedAt: "2026-12-01T10:00:00.000Z",
                bookBalance: held.statementBalance,
                difference: "0",
              }
            : { ...held, finishedAt: null };
        return Response.json(settled());
      }
      if (path === `/reconciliations/${recordId}`) {
        if (method === "DELETE") {
          held = null;
          return Response.json({ id: recordId, deleted: true });
        }
        if (method === "PUT") {
          const { expectedVersion: _, ...changes } = body;
          held = { ...held!, ...changes, version: held!.version + 1 };
        }
        return held
          ? Response.json(settled())
          : Response.json(
              { error: { code: "NOT_FOUND", message: "That reconciliation was not found." } },
              { status: 404 },
            );
      }
      return Response.json([]);
    }),
  );
  window.history.replaceState(null, "", address);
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
            <Route path="/accounts/:accountId/reconcile" element={<ReconcilePage />} />
            <Route
              path="/accounts/:accountId/reconcile/:reconciliationId"
              element={<ReconcilePage />}
            />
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

const button = (name: string | RegExp) => screen.findByRole("button", { name });
const box = (n: number) =>
  screen.findByRole<HTMLInputElement>("checkbox", { name: new RegExp(`^Shop ${n}, `) });
const refusedAs = (message: string, status = 409) =>
  Response.json({ error: { code: "CONFLICT", message } }, { status });

describe("starting a reconciliation", () => {
  it("says what it is for and what it asks first, and speaks of ticks once there are some", async () => {
    open();
    await button("Start reconciliation");
    expect(screen.getByText(/^Check this account against a statement/)).toHaveTextContent(
      "Enter its date and its balance, then tick the entries that are on it.",
    );
    fireEvent.change(screen.getByLabelText(/^Statement date/), { target: { value: "2026-11-30" } });
    fireEvent.change(screen.getByLabelText(/^Balance/), { target: { value: "940" } });
    fireEvent.click(await button("Start reconciliation"));
    await button("Finish reconciliation");
    expect(screen.getByText(/^Tick the entries your statement has/)).toBeInTheDocument();
  });

  it("offers the balance a file gave and says which day the file gives for it", async () => {
    const { sent } = open({
      offer: {
        balance: "940",
        date: "2026-12-03",
        entriesThrough: "2026-11-30",
        fileName: "november.ofx",
      },
    });
    expect(
      await screen.findByText(/Your bank’s file says \$940\.00 on Dec 3, 2026/),
    ).toHaveTextContent(
      "(november.ofx). Its last entry is dated Nov 30, 2026, so that is what the account held when the file was made.",
    );
    fireEvent.click(await button("Use this balance"));
    expect(screen.getByLabelText(/^Statement date/)).toHaveValue("2026-12-03");
    expect(screen.getByLabelText(/^Balance/)).toHaveValue("940");
    fireEvent.click(await button("Start reconciliation"));
    await button("Finish reconciliation");
    expect(sent[0]).toMatchObject({
      method: "POST",
      path: `/accounts/${checking.id}/reconciliations`,
      body: { statementDate: "2026-12-03", statementBalance: "940" },
    });
  });

  it("takes a card's balance as what is owed, and sends it as the books keep it", async () => {
    const { sent } = open({ account: card });
    fireEvent.change(await screen.findByLabelText(/^Statement date/), {
      target: { value: "2026-11-30" },
    });
    fireEvent.change(screen.getByLabelText(/^You owe/), { target: { value: "500" } });
    fireEvent.click(await button("Start reconciliation"));
    await waitFor(() => expect(sent).toHaveLength(1));
    expect(sent[0]!.body).toEqual({ statementDate: "2026-11-30", statementBalance: "-500" });
  });

  it("is not offered on an account put away, which says how to bring it back", async () => {
    open({ account: { ...checking, archivedAt: "2026-12-01T00:00:00.000Z" } });
    expect(await screen.findByText(/This account is archived/)).toHaveTextContent(
      "This account is archived, so it cannot be reconciled. Restore it from Accounts first.",
    );
    expect(screen.queryByText(/^Tick the entries/)).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Start reconciliation" })).toBeNull();
  });
});

describe("ticking a statement off", () => {
  it("shows what is left to find with every tick", async () => {
    const { sent } = open({ detail: record() });
    expect(await screen.findByText("$60.00 left to find")).toBeInTheDocument();
    fireEvent.click(await box(6));
    expect(await screen.findByText("$20.00 left to find")).toBeInTheDocument();
    expect(sent.at(-1)).toMatchObject({
      method: "PUT",
      body: { ticked: true, transactionIds: [uuidOf(6)] },
    });
    fireEvent.click(await box(7));
    expect(await screen.findByText("Nothing left to find")).toBeInTheDocument();
    fireEvent.click(await box(7));
    expect(await screen.findByText("$20.00 left to find")).toBeInTheDocument();
  });

  it("leaves a row where it is under a view it no longer belongs to", async () => {
    open({ detail: record() });
    await box(6);
    fireEvent.change(screen.getByLabelText("Entries to show"), { target: { value: "unticked" } });
    fireEvent.click(await box(6));
    await screen.findByText("$20.00 left to find");
    expect(await box(6)).toBeChecked();
    fireEvent.change(screen.getByLabelText("Entries to show"), { target: { value: "ticked" } });
    await waitFor(() => expect(screen.queryByRole("checkbox", { name: /^Shop 7, / })).toBeNull());
  });

  it("puts a refused tick back and says why", async () => {
    open({
      detail: record(),
      refuse: ({ method, path }) =>
        method === "PUT" && path.endsWith("/entries")
          ? refusedAs("That reconciliation is finished. Reopen it to change its ticks.")
          : undefined,
    });
    fireEvent.click(await box(6));
    expect(await screen.findByText(/Reopen it to change its ticks/)).toBeInTheDocument();
    await waitFor(async () => expect(await box(6)).not.toBeChecked());
    expect(screen.getByText("$60.00 left to find")).toBeInTheDocument();
  });

  it("keeps a box as it was pressed while everything was being ticked", async () => {
    let letGo = () => {};
    const waiting = new Promise<void>((resolve) => {
      letGo = resolve;
    });
    const { sent } = open({
      detail: record(),
      entries: [entry(6, { ticked: true }), entry(7, { amount: "-20" })],
      refuse: ({ method, body }) => (method === "PUT" && body.all ? waiting : undefined),
    });
    await screen.findByText("$20.00 left to find");
    fireEvent.click(await button(/^Tick everything/));
    fireEvent.click(await box(6));
    letGo();
    await waitFor(() => expect(sent).toHaveLength(2));
    expect(sent[1]!.body).toEqual({ ticked: false, transactionIds: [uuidOf(6)] });
    // The server has 7 and not 6, and so do the boxes.
    expect(await screen.findByText("$40.00 left to find")).toBeInTheDocument();
    expect(await box(7)).toBeChecked();
    expect(await box(6)).not.toBeChecked();
  });

  it("lists what a file has and the books do not, and marks what no file has", async () => {
    const row = { id: uuidOf(8), date: "2026-11-09", payee: "Gym", amount: "-25", type: null };
    open({
      detail: record({
        imported: { from: "2026-11-01", through: "2026-11-20" },
        waiting: { count: 6, rows: [row] },
        thrownOut: { count: 1, rows: [{ ...row, id: uuidOf(9), payee: "Kiosk" }] },
      }),
      entries: [entry(6, { inFile: false }), entry(7, { inFile: true, afterStatement: true })],
    });
    const panel = await screen.findByRole("region", { name: "In a file and not in your books" });
    expect(panel).toHaveTextContent("6 rows are waiting for review.");
    expect(panel).toHaveTextContent(/Gym.*Nov 9, 2026 · −\$25\.00/);
    expect(panel).toHaveTextContent("And 1 more.");
    expect(panel).toHaveTextContent("1 row was deleted, or moved to another account.");
    expect(panel).toHaveTextContent("The files imported for this account stop at Nov 20, 2026");
    expect(within(panel).getByRole("link", { name: "Go to Staged" })).toHaveAttribute(
      "href",
      expect.stringContaining(`accounts=${checking.id}`),
    );
    const cells = await screen.findAllByRole("row");
    expect(cells.find((line) => line.textContent.includes("Shop 6"))).toHaveTextContent(
      "Not in an imported file",
    );
    expect(cells.find((line) => line.textContent.includes("Shop 7"))).toHaveTextContent(
      "After the statement",
    );
  });

  it("says it cannot know what is missing where no file was ever imported", async () => {
    open({ detail: record() });
    expect(
      await screen.findByText(/No bank file has been imported for this account/),
    ).toBeVisible();
    const views = within(await screen.findByLabelText("Entries to show")).getAllByRole("option");
    expect(views.map((view) => view.textContent)).toEqual(["All entries", "Not ticked", "Ticked"]);
  });

  it("asks about a sign that looks wrong and changes it in one press", async () => {
    const { sent } = open({ detail: record({ statementBalance: "-1000" }), entries: [] });
    const asked = await screen.findByRole("region", { name: "Check the sign" });
    expect(asked).toHaveTextContent("Did the statement say $1,000.00?");
    fireEvent.click(within(asked).getByRole("button", { name: "Change sign" }));
    expect(await screen.findByText("Nothing left to find")).toBeInTheDocument();
    expect(sent.at(-1)).toMatchObject({
      method: "PUT",
      path: `/reconciliations/${recordId}`,
      body: { expectedVersion: 1, statementBalance: "1000" },
    });
    expect(screen.queryByRole("region", { name: "Check the sign" })).toBeNull();
  });

  it("says which part of the statement somebody else changed before it saves over it", async () => {
    let elsewhere = true;
    const { sent } = open({
      detail: record(),
      refuse: ({ method, path }) => {
        if (!elsewhere || path !== `/reconciliations/${recordId}`) return undefined;
        if (method === "PUT") {
          return Response.json(
            { error: { code: "STALE_VERSION", message: "It changed." } },
            { status: 409 },
          );
        }
        return sent.length
          ? Response.json(record({ version: 2, statementBalance: "950" }))
          : undefined;
      },
    });
    fireEvent.click(await button("Change statement"));
    const dialog = await screen.findByRole("dialog");
    fireEvent.change(within(dialog).getByLabelText(/^Balance/), {
      target: { value: "945" },
    });
    fireEvent.click(within(dialog).getByRole("button", { name: "Save statement" }));
    expect(await within(dialog).findByRole("alert")).toHaveTextContent(
      "The statement balance of this changed while you were editing it.",
    );
    elsewhere = false;
    fireEvent.click(within(dialog).getByRole("button", { name: "Save statement" }));
    await waitFor(() => expect(sent).toHaveLength(2));
    expect(sent.map(({ body }) => body.expectedVersion)).toEqual([1, 2]);
    expect(sent[1]!.body.statementBalance).toBe("945");
  });

  it("keeps the page when the entries do not load, and says so", async () => {
    open({
      detail: record(),
      refuse: ({ method, path }) =>
        method === "GET" && path.endsWith("/entries")
          ? Response.json({ error: { code: "INTERNAL", message: "No" } }, { status: 400 })
          : undefined,
    });
    expect(await screen.findByText(/Your entries did not load/)).toBeInTheDocument();
    expect(screen.getByText("$60.00 left to find")).toBeInTheDocument();
    expect(screen.queryByText("Nothing to tick")).toBeNull();
  });
});

describe("finishing a reconciliation", () => {
  const ticked = [entry(6, { ticked: true }), entry(7, { ticked: true, amount: "-20" })];

  it("goes through at once where nothing is left, and records nothing", async () => {
    const { sent } = open({ detail: record(), entries: ticked });
    await screen.findByText("Nothing left to find");
    fireEvent.click(await button("Finish reconciliation"));
    const said = await screen.findByText(/Checking is reconciled to \$940\.00 on Nov 30, 2026\./);
    expect(said).not.toHaveTextContent("adjustment");
    expect(sent.at(-1)!.body).toMatchObject({ expectedVersion: 1, difference: "0", adjust: false });
    // It stays on the page as what it is now, with nothing left to tick.
    expect(await screen.findByRole("heading", { level: 1 })).toHaveTextContent(
      "Statement of Nov 30, 2026",
    );
    expect(screen.queryByRole("checkbox")).toBeNull();
  });

  it("asks before it records the difference, saying what is unexplained and what it writes", async () => {
    const { sent } = open({
      detail: record({
        imported: { from: "2026-11-01", through: "2026-11-30" },
        waiting: { count: 1, rows: [] },
        counts: { ticked: 0, unticked: 0, notInFile: 1 },
      }),
    });
    fireEvent.click(await box(6));
    await screen.findByText("$20.00 left to find");
    fireEvent.click(await button("Finish reconciliation"));
    const asked = await screen.findByRole("dialog", { name: "Finish with a balance adjustment" });
    expect(sent.filter(({ path }) => path.endsWith("/finished"))).toEqual([]);
    expect(asked).toHaveTextContent("The statement says $20.00 less than what is ticked.");
    expect(
      within(asked)
        .getAllByRole("listitem")
        .map((item) => item.textContent),
    ).toEqual([
      "1 entry up to that day not ticked",
      "1 row waiting in Staged",
      "1 entry that no imported file has",
    ]);
    expect(asked).toHaveTextContent(
      "Finishing records a balance adjustment of −$20.00 on Checking, dated Nov 30, 2026. It counts as neither income nor spending until you file it under a category. Nothing already in your books is changed.",
    );
    fireEvent.click(within(asked).getByRole("button", { name: "Record adjustment" }));
    expect(await screen.findByText(/A balance adjustment was recorded/)).toBeInTheDocument();
    expect(sent.at(-1)!.body).toMatchObject({ difference: "-20", adjust: true });
  });

  it("sends the same key again after an answer that never came", async () => {
    let failures = 1;
    const { sent } = open({
      detail: record(),
      entries: ticked,
      refuse: ({ path }) => {
        if (path.endsWith("/finished") && failures > 0) {
          failures -= 1;
          return Response.json({ error: { code: "INTERNAL", message: "Gone" } }, { status: 502 });
        }
        return undefined;
      },
    });
    await screen.findByText("Nothing left to find");
    fireEvent.click(await button("Finish reconciliation"));
    await screen.findByRole("alert");
    fireEvent.click(await button("Finish reconciliation"));
    await screen.findByText(/Checking is reconciled/);
    const keys = sent
      .filter(({ path }) => path.endsWith("/finished"))
      .map(({ body }) => body.idempotencyKey);
    expect(keys).toHaveLength(2);
    expect(keys[0]).toBe(keys[1]);
  });
});

describe("a finished reconciliation", () => {
  const finished = (over: Partial<ReconciliationDetail> = {}) =>
    record({
      finishedAt: "2026-12-01T10:00:00.000Z",
      bookBalance: "940",
      difference: "0",
      version: 2,
      ...over,
    });
  const address = `/accounts/${checking.id}/reconcile/${recordId}`;
  const out = finished({
    bookBalance: "920",
    difference: "20",
    adjustmentId: uuidOf(9),
    changes: {
      count: 3,
      fromTicks: "0",
      rows: [
        {
          transactionId: uuidOf(6),
          payee: "Grocer",
          was: { date: "2026-11-05", amount: "-40" },
          is: { date: "2026-11-05", amount: "-60" },
        },
        {
          transactionId: uuidOf(7),
          payee: "Kiosk",
          was: { date: "2026-11-20", amount: "-20" },
          is: null,
        },
      ],
    },
  });

  it("says by how much it is out and what each entry was and is", async () => {
    open({ detail: out, address });
    const panel = await screen.findByRole("region", { name: "What has changed since" });
    expect(panel).toHaveTextContent(
      "You reconciled Checking to $940.00 on Nov 30, 2026. The entries you ticked for it now come to $920.00.",
    );
    expect(
      within(panel)
        .getAllByRole("listitem")
        .map((item) => item.textContent),
    ).toEqual([
      "Grocer−$40.00 on Nov 5, 2026 then, and −$60.00 on Nov 5, 2026 now",
      "Kiosk−$20.00 on Nov 20, 2026 then, and not on this account now",
      "And 1 more.",
    ]);
    expect(screen.getByText("Out by $20.00")).toBeInTheDocument();
  });

  it("says what to do where the ticks of an earlier one went, and offers no adjustment for them", async () => {
    open({ detail: { ...out, changes: { count: 0, rows: [], fromTicks: "-20" } }, address });
    expect(await screen.findByText(TICKS_CHANGED)).toBeInTheDocument();
    expect(await button("Reopen reconciliation")).toBeEnabled();
    expect(screen.queryByRole("button", { name: "Bring adjustment into line" })).toBeNull();
    expect(screen.queryByText(/changes its balance adjustment by/)).toBeNull();
  });

  it("says it cannot name what changed where neither an entry nor a tick did", async () => {
    open({ detail: { ...out, changes: { count: 0, rows: [], fromTicks: "0" } }, address });
    expect(await screen.findByText(/^No one entry explains the difference/)).toBeVisible();
    expect(await button("Bring adjustment into line")).toBeEnabled();
  });

  it("brings its adjustment into line by the difference on screen", async () => {
    const { sent } = open({
      detail: out,
      address,
      refuse: ({ path }) =>
        path.endsWith("/adjustment")
          ? Response.json({ ...finished(), warnings: ["This adds 20 USD to a later one."] })
          : undefined,
    });
    expect(await screen.findByText(/changes its balance adjustment by \$20\.00/)).toBeVisible();
    fireEvent.click(await button("Bring adjustment into line"));
    expect(
      await screen.findByText(
        "Checking comes to $940.00 on Nov 30, 2026 again. This adds 20 USD to a later one.",
      ),
    ).toBeInTheDocument();
    expect(sent.at(-1)).toMatchObject({
      method: "PUT",
      body: { expectedVersion: 2, difference: "20" },
    });
  });

  it("offers only a reopening where it recorded no adjustment", async () => {
    const { sent } = open({ detail: { ...out, adjustmentId: null }, address });
    fireEvent.click(await button("Reopen reconciliation"));
    expect(screen.queryByRole("button", { name: "Bring adjustment into line" })).toBeNull();
    expect(await screen.findByText(/^Reopened\./)).toBeInTheDocument();
    expect(sent.at(-1)).toMatchObject({ method: "DELETE", body: { expectedVersion: 2 } });
    expect(await button("Finish reconciliation")).toBeEnabled();
  });

  it("is read and not changed on a frozen account", async () => {
    open({ detail: out, address, account: { ...checking, frozen: true } });
    await screen.findByRole("region", { name: "What has changed since" });
    expect(screen.getByRole("link", { name: "Go to Accounts" })).toBeInTheDocument();
    for (const name of ["Reopen reconciliation", "Bring adjustment into line"]) {
      expect(screen.queryByRole("button", { name })).toBeNull();
    }
  });

  it("is not at the address of another account", async () => {
    open({ detail: finished({ accountId: card.id }), address });
    expect(await screen.findByText(/This address does not lead to one/)).toBeInTheDocument();
  });
});

describe("throwing one away", () => {
  it.each([
    ["the account's own address", `/accounts/${checking.id}/reconcile`],
    ["its own address", `/accounts/${checking.id}/reconcile/${recordId}`],
  ])("asks first, and goes back to where one is started, from %s", async (_, address) => {
    const { sent } = open({ detail: record(), address });
    fireEvent.click(await button("Discard reconciliation"));
    const asked = await screen.findByRole("dialog", { name: "Discard this reconciliation?" });
    expect(asked).toHaveTextContent("Your entries stay as they are. This cannot be undone.");
    fireEvent.click(within(asked).getByRole("button", { name: "Discard reconciliation" }));
    expect(await screen.findByText(/was discarded/)).toHaveTextContent(
      "The reconciliation to Nov 30, 2026 was discarded.",
    );
    expect(await button("Start reconciliation")).toBeEnabled();
    expect(sent.at(-1)).toMatchObject({ method: "DELETE", body: { expectedVersion: 1 } });
    expect(window.location.pathname).toBe(`/accounts/${checking.id}/reconcile`);
  });
});
