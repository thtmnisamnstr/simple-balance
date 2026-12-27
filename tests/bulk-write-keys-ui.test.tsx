// @vitest-environment jsdom

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type { ComponentType } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import CategoriesPage from "../src/client/pages/CategoriesPage.js";
import PayeesPage from "../src/client/pages/PayeesPage.js";
import StagingPage from "../src/client/pages/StagingPage.js";
import TagsPage from "../src/client/pages/TagsPage.js";
import TemplatesPage from "../src/client/pages/TemplatesPage.js";
import { BrowserRouter } from "../src/client/router.js";
import { TimezoneProvider } from "../src/client/timezone.js";

/**
 * A write over several things whose answer was lost may have happened. Pressed
 * again it goes under the key it went under, which is how the server knows it
 * for the same one, and with anything about it changed it is another. The
 * transaction list and form hold this in their own files.
 */
const NAMES = ["Alpha", "Beta", "Gamma"];
const named = NAMES.map((name, index) => ({
  id: `${index + 1}`.repeat(8) + "-1111-4111-8111-111111111111",
  name,
  normalizedName: name.toLowerCase(),
  kind: "expense",
  version: index + 1,
  transactionCount: 1,
  stagedTransactionCount: 0,
  totalCount: 1,
}));
const templates = named.map(({ id, name, version }) => ({
  id,
  name,
  version,
  notification: null,
  draft: { type: "withdrawal", payee: name },
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
}));
const rows = named.map(({ id, name, version }) => ({
  id,
  version,
  status: "staged",
  importBatchId: null,
  validationIssues: [],
  createdAt: "2026-01-01T00:00:00.000Z",
  draft: { type: "withdrawal", payee: name, date: "2026-01-02", amount: "5.00" },
}));
const page = (items: unknown[]) => ({
  items,
  nextCursor: null,
  page: 1,
  pageSize: 50,
  totalCount: items.length,
  totalPages: 1,
  cursorAvailable: false,
});
const ANSWERS: Record<string, unknown> = {
  "/api/v1/categories/summaries": named,
  "/api/v1/tags/summaries": page(named),
  "/api/v1/tags": page(named),
  "/api/v1/payees": named,
  "/api/v1/transaction-templates": templates,
  "/api/v1/staged-transactions": page(rows),
  "/api/v1/import-batches": page([]),
  "/api/v1/proposals": page([]),
};

/** Every write is sent and none is ever answered. */
function open(Page: ComponentType) {
  window.history.replaceState(null, "", "/?preset=all-time");
  const keys: string[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      if (init?.body) {
        keys.push((JSON.parse(String(init.body)) as { idempotencyKey: string }).idempotencyKey);
        throw new TypeError("Failed to fetch");
      }
      return Response.json(ANSWERS[new URL(String(input), window.location.origin).pathname] ?? []);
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
        <BrowserRouter>
          <Page />
        </BrowserRouter>
      </TimezoneProvider>
    </QueryClientProvider>,
  );
  return keys;
}
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  window.history.replaceState(null, "", "/");
});

const press = (name: string | RegExp) => fireEvent.click(screen.getByRole("button", { name }));
const dialog = () => within(document.querySelector("dialog[open]") as HTMLElement);
const set = (label: string, value: string) =>
  fireEvent.change(screen.getByLabelText(label, { selector: "input, select" }), {
    target: { value },
  });
const tick = async (label: string) => fireEvent.click(await screen.findByLabelText(label));

const merging = (what: string, plural: string) => ({
  start: async () => {
    await tick("Select Alpha for merging");
    await tick("Select Beta for merging");
    const keep = screen.getByLabelText<HTMLSelectElement>(`${what} to keep`);
    fireEvent.change(keep, { target: { value: keep.options[1]!.value } });
  },
  send: () => {
    press("Merge");
    fireEvent.click(dialog().getByRole("button", { name: `Merge ${plural}` }));
  },
  change: () => tick("Select Gamma for merging"),
});

describe.each([
  ["merging categories", CategoriesPage, merging("Category", "categories")],
  ["merging payees", PayeesPage, merging("Payee", "payees")],
  ["merging tags", TagsPage, merging("Tag", "tags")],
  [
    "editing templates",
    TemplatesPage,
    {
      start: async () => {
        await tick("Select Alpha");
        press(/Edit selected/);
        fireEvent.change(dialog().getByLabelText("Payee", { selector: "select" }), {
          target: { value: "set" },
        });
        set("New payee", "One");
      },
      send: () => fireEvent.click(dialog().getByRole("button", { name: "Apply changes" })),
      change: async () => set("New payee", "Two"),
    },
  ],
  [
    "deleting templates",
    TemplatesPage,
    {
      start: () => tick("Select Alpha"),
      send: () => {
        press(/Delete selected/);
        fireEvent.click(dialog().getByRole("button", { name: "Delete templates" }));
      },
      change: () => tick("Select Beta"),
    },
  ],
  [
    "editing staged rows",
    StagingPage,
    {
      start: async () => {
        fireEvent.click(await screen.findByRole("checkbox", { name: /^Select Alpha/ }));
        press(/Edit selected/);
        fireEvent.click(dialog().getByText("Change payee"));
        set("New payee", "One");
      },
      send: () => fireEvent.click(dialog().getByRole("button", { name: "Apply changes" })),
      change: async () => set("New payee", "Two"),
    },
  ],
] as const)("%s", (_what, Page, { start, send, change }) => {
  it("goes again as itself when its answer was lost, and as another once it is changed", async () => {
    const keys = open(Page);
    await start();
    // Each says it failed before the next press is one anybody could make.
    const sent = async (count: number) => {
      await waitFor(() => {
        expect(keys).toHaveLength(count);
        expect(document.querySelector("[aria-busy='true'], button[aria-disabled]")).toBeNull();
      });
      expect(screen.getAllByRole("alert").length).toBeGreaterThan(0);
    };
    send();
    await sent(1);
    send();
    await sent(2);
    await change();
    send();
    await sent(3);
    expect(keys[0]).toBeTruthy();
    expect(keys[1]).toBe(keys[0]);
    expect(keys[2]).not.toBe(keys[0]);
  });
});
