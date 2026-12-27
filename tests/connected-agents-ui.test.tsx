// @vitest-environment jsdom

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type { ReactElement } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ConnectedApp } from "../src/client/api.js";
import { ActivityList } from "../src/client/ActivityList.js";
import { ConnectedAgents } from "../src/client/ConnectedAgents.js";
import ActivityPage from "../src/client/pages/ActivityPage.js";
import AgentPage from "../src/client/pages/AgentPage.js";
import StagingPage from "../src/client/pages/StagingPage.js";
import TransactionsPage from "../src/client/pages/TransactionsPage.js";
import { createQueryClient } from "../src/client/query-client.js";
import { BrowserRouter, Route, Routes } from "../src/client/router.js";
import { TimezoneProvider } from "../src/client/timezone.js";

/**
 * What a person sees of the agents they let in: the address to give one, what
 * each may do, and one agent's own page.
 */

const kitchen: ConnectedApp = {
  clientId: "agent-1",
  name: "Kitchen agent",
  scopes: ["offline_access", "ledger:read", "ledger:stage"],
  authorizedAt: "2026-07-01T12:00:00.000Z",
  lastIssuedAt: "2026-07-30T12:00:00.000Z",
  expiresAt: "2026-10-28T12:00:00.000Z",
  activeTokenCount: 1,
  hasLiveAccess: true,
};
const ADDRESS = "https://books.example/mcp";
const account = {
  id: "11111111-1111-4111-8111-111111111111",
  name: "Checking",
  type: "checking",
  currency: "USD",
  version: 1,
  archivedAt: null,
};
const event = (id: string, more: Record<string, unknown> = {}) => ({
  id,
  entityType: "staged_transaction",
  entityId: id,
  operation: "create",
  actorSource: "mcp",
  clientId: kitchen.clientId,
  clientName: kitchen.name,
  before: null,
  after: { draft: { payee: `Shop ${id}` } },
  createdAt: "2026-07-30T12:00:00.000Z",
  ...more,
});
const staged = {
  id: "33333333-3333-4333-8333-333333333333",
  draft: {
    type: "withdrawal",
    date: "2026-07-30",
    payee: "Corner shop",
    fromAccountId: account.id,
    amount: "12.50",
  },
  validationIssues: [],
  importBatchId: null,
  version: 1,
  status: "staged",
  createdAt: "2026-07-30T12:00:00.000Z",
};
const entry = {
  id: "66666666-6666-4666-8666-666666666666",
  type: "withdrawal",
  date: "2026-07-30",
  payee: "Corner shop",
  sourceAccountId: account.id,
  sourceAccount: account,
  sourceAmount: "12.50",
  sourceCurrency: "USD",
  category: null,
  legs: [],
  deletedAt: "2026-07-31T12:00:00.000Z",
  version: 2,
};
const proposal = (clientId: string, note: string) => ({
  id: `44444444-4444-4444-8444-${clientId === kitchen.clientId ? "444444444444" : "555555555555"}`,
  kind: "bulk_delete_transactions",
  note,
  subject: null,
  transactionCount: 1,
  clientId,
  clientName: clientId,
  createdAt: "2026-07-30T12:00:00.000Z",
});

function show(
  path: string,
  page: ReactElement,
  { apps = [kitchen], waiting = true }: { apps?: ConnectedApp[]; waiting?: boolean } = {},
) {
  let connected = [...apps];
  const asked: { method: string; url: URL }[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input), window.location.origin);
      const method = init?.method ?? "GET";
      asked.push({ method, url });
      const items = (all: unknown[]) =>
        Response.json({
          items: all,
          nextCursor: null,
          page: 1,
          totalPages: 1,
          totalCount: all.length,
        });
      if (method === "DELETE") {
        connected = [];
        return Response.json({ clientId: kitchen.clientId, revokedTokenCount: 2 });
      }
      switch (url.pathname) {
        case "/api/auth/.well-known/oauth-protected-resource":
          return Response.json({ resource: ADDRESS });
        case "/api/v1/connected-apps":
          return Response.json(connected);
        case "/api/v1/accounts":
          return Response.json([account]);
        case "/api/v1/categories":
          return Response.json([]);
        case "/api/v1/tags":
          return items([]);
        case "/api/v1/audit-events":
          return items([event("a"), event("b", { clientId: "gone", clientName: null })]);
        case "/api/v1/staged-transactions":
          return items(waiting && !url.searchParams.has("validity") ? [staged] : []);
        case "/api/v1/transactions":
          return items([entry]);
        case "/api/v1/proposals":
          return items(
            waiting
              ? [proposal(kitchen.clientId, "Entered twice."), proposal("agent-2", "Not hers.")]
              : [],
          );
        default:
          return items([]);
      }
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
            <Route path={path.split("?")[0]!.replace(/agent-1$/, ":clientId")} element={page} />
          </Routes>
        </BrowserRouter>
      </TimezoneProvider>
    </QueryClientProvider>,
  );
  return asked;
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  Reflect.deleteProperty(navigator, "clipboard");
  window.history.replaceState(null, "", "/");
});

const clipboard = (writeText: (text: string) => Promise<void>) =>
  Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });

describe("the agents in Settings", () => {
  it("shows the address the server gives an agent, and copies it", async () => {
    const writeText = vi.fn(async () => undefined);
    clipboard(writeText);
    show("/settings", <ConnectedAgents />);
    expect(await screen.findByLabelText("Address to connect")).toHaveValue(ADDRESS);
    fireEvent.click(screen.getByRole("button", { name: "Copy address" }));
    expect(await screen.findByText("Copied.")).toBeInTheDocument();
    expect(writeText).toHaveBeenCalledWith(ADDRESS);
  });

  /** A browser has no clipboard for a page over plain HTTP on a home network. */
  it("selects the address where there is no clipboard to put it on", async () => {
    show("/settings", <ConnectedAgents />);
    const address = await screen.findByLabelText<HTMLInputElement>("Address to connect");
    fireEvent.click(screen.getByRole("button", { name: "Copy address" }));
    expect(await screen.findByText(/Copy it with your keyboard/)).toBeInTheDocument();
    expect(address.selectionStart).toBe(0);
    expect(address.selectionEnd).toBe(ADDRESS.length);
  });

  it("says what each level allows, and which to start with", async () => {
    show("/settings", <ConnectedAgents />);
    await screen.findByRole("link", { name: kitchen.name });
    const levels = screen.getAllByRole("term").map((term) => term.textContent);
    expect(levels).toEqual(["Read only", "Read and propose", "Read, propose and write"]);
    const start = screen
      .getAllByRole("definition")
      .filter((each) => /Start here/.test(each.textContent));
    expect(start).toHaveLength(1);
    expect(start[0]).toHaveTextContent(/^Put transactions and changes in your staged queue/);
  });

  it("names each agent's level, links to its page, and ends its access", async () => {
    const asked = show("/settings", <ConnectedAgents />);
    const link = await screen.findByRole("link", { name: kitchen.name });
    expect(link).toHaveAttribute("href", "/settings/agents/agent-1");
    expect(link.closest(".connected-app")).toHaveTextContent(/Read and propose · last token/);
    fireEvent.click(screen.getByRole("button", { name: "Revoke Kitchen agent" }));
    fireEvent.click(
      within(await screen.findByRole("dialog")).getByRole("button", { name: "Revoke access" }),
    );
    const done = await screen.findByText(/can no longer reach this ledger/);
    expect(done.closest('[role="status"]')).toHaveFocus();
    expect(
      asked.some(({ method, url }) => method === "DELETE" && url.pathname.endsWith("agent-1")),
    ).toBe(true);
    expect(await screen.findByText("Nothing is connected")).toBeInTheDocument();
  });
});

describe("an agent's own page", () => {
  const open = (options?: Parameters<typeof show>[2]) =>
    show("/settings/agents/agent-1", <AgentPage />, options);

  it("lists what it is waiting on and what it did, and nobody else's", async () => {
    const asked = open();
    expect(await screen.findByRole("heading", { name: kitchen.name, level: 1 })).toBeVisible();
    expect(screen.getByText(/Signed in until Oct 28, 2026/)).toHaveTextContent(
      /longer each time it is used/,
    );
    expect(await screen.findByText("Entered twice.")).toBeInTheDocument();
    expect(screen.queryByText("Not hers.")).toBeNull();
    const row = screen.getByText("Corner shop").closest(".record-row")!;
    await waitFor(() => expect(row).toHaveTextContent(/Checking.*−\$12\.50/));
    const review = screen.getByRole("link", { name: "Review 2 in Staged" });
    expect(review).toHaveAttribute("href", "/staged?clientId=agent-1&preset=all-time");
    // Its own name on every line would repeat the title.
    const line = (await screen.findByText(/“Shop a”/)).closest(".activity-row")!;
    expect(within(line as HTMLElement).queryByRole("link")).toBeNull();
    for (const path of ["/api/v1/audit-events", "/api/v1/staged-transactions"]) {
      const calls = asked.filter(({ url }) => url.pathname === path);
      expect(calls.length, path).toBeGreaterThan(0);
      for (const { url } of calls) expect(url.searchParams.get("clientId")).toBe("agent-1");
    }
  });

  it("still answers for one whose access has ended, by the name its history has", async () => {
    open({ apps: [], waiting: false });
    expect(await screen.findByRole("heading", { name: kitchen.name, level: 1 })).toBeVisible();
    expect(screen.getByText("It has no access to this ledger.")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Revoke access" })).toBeNull();
    expect(await screen.findByText("Nothing is waiting")).toBeInTheDocument();
    expect(await screen.findByText(/“Shop a”/)).toBeInTheDocument();
  });

  it("says what it was told about the person, which its level does not", async () => {
    open({ apps: [{ ...kitchen, scopes: [...kitchen.scopes, "openid", "profile", "email"] }] });
    expect(
      await screen.findByText(/It can see your name and your email address\./),
    ).toBeInTheDocument();
    cleanup();
    open({ apps: [{ ...kitchen, scopes: ["openid", "ledger:read"] }] });
    expect(await screen.findByText(/^Read only\. Approved/)).toBeInTheDocument();
  });

  it("does not promise a longer sign-in to one that cannot renew", async () => {
    open({ apps: [{ ...kitchen, scopes: ["ledger:read"] }] });
    expect(await screen.findByText(/then it has to ask you again/)).toBeInTheDocument();
  });
});

describe("an agent's name where its work is listed", () => {
  it("is on each line of the history, and leads to its page", async () => {
    show("/activity", <ActivityPage />);
    const link = await screen.findByRole("link", { name: kitchen.name });
    expect(link).toHaveAttribute("href", "/settings/agents/agent-1");
    // The agent chose it, and one written right to left would turn the date
    // beside it around.
    expect(link.querySelector("bdi")).toHaveTextContent(kitchen.name);
    expect(screen.getByRole("link", { name: "An unnamed agent" })).toBeInTheDocument();
  });

  it("narrows the queue to one agent's rows and changes, until it is asked for everything", async () => {
    const asked = show("/staged?clientId=agent-1&preset=all-time", <StagingPage />);
    const everything = await screen.findByRole("button", { name: /Showing one agent/ });
    expect(await screen.findByText(/Entered twice\./)).toBeInTheDocument();
    expect(screen.queryByText(/Not hers\./)).toBeNull();
    const lists = () =>
      asked.filter(
        ({ url }) =>
          url.pathname === "/api/v1/staged-transactions" && !url.searchParams.has("validity"),
      );
    expect(lists().at(-1)!.url.searchParams.get("clientId")).toBe("agent-1");
    fireEvent.click(everything);
    expect(await screen.findByText(/Not hers\./)).toBeInTheDocument();
    await waitFor(() => expect(lists().at(-1)!.url.searchParams.has("clientId")).toBe(false));
  });

  it("is in the history of one transaction, a deleted one included", async () => {
    const asked = show("/transactions?preset=all-time&deleted=true", <TransactionsPage />);
    fireEvent.click(await screen.findByLabelText(/^Actions for Corner shop,/));
    fireEvent.click(screen.getByRole("button", { name: "View history" }));
    const history = await screen.findByRole("dialog", { name: "Transaction history" });
    expect(await within(history).findByRole("link", { name: kitchen.name })).toBeInTheDocument();
    const [read] = asked.filter(({ url }) => url.pathname === "/api/v1/audit-events");
    expect(read!.url.searchParams.get("transactionId")).toBe(entry.id);
  });

  /** One agent's history from a server answering with this, read as the app reads it. */
  const opened = (items: unknown[]) => {
    const fetched = vi.fn(async () => Response.json({ items, nextCursor: null }));
    vi.stubGlobal("fetch", fetched);
    const queries = createQueryClient();
    const open = () =>
      render(
        <QueryClientProvider client={queries}>
          <TimezoneProvider timezone="UTC">
            <BrowserRouter>
              <ActivityList clientId={kitchen.clientId} empty="Nothing" />
            </BrowserRouter>
          </TimezoneProvider>
        </QueryClientProvider>,
      );
    return { fetched, open };
  };

  it("is read again each time it is opened, because anything done since is in it", async () => {
    const { fetched, open } = opened([event("a")]);
    open();
    expect(await screen.findByText(/Shop a/)).toBeInTheDocument();
    cleanup();
    open();
    await waitFor(() => expect(fetched).toHaveBeenCalledTimes(2));
  });

  // 0.2.2 ignores the filter and answers with the whole ledger's history.
  it("is not taken from a server that cannot say whose it is", async () => {
    const { clientName: _named, ...unnamed } = event("a");
    opened([unnamed]).open();
    expect(
      await screen.findByText(/The server is being updated/, {}, { timeout: 9_000 }),
    ).toBeInTheDocument();
    expect(screen.queryByText(/Shop a/)).toBeNull();
  }, 10_000);
});
