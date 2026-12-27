// @vitest-environment jsdom

import { QueryClientProvider } from "@tanstack/react-query";
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  ApiClientError,
  leftRowsOut,
  writeDidNotHappen,
  wroteInPart,
  type Account,
  type StagedTransaction,
  type Transaction,
} from "../src/client/api.js";
import { retainedIdempotencyKey } from "../src/client/idempotency.js";
import StagingPage from "../src/client/pages/StagingPage.js";
import { createQueryClient } from "../src/client/query-client.js";
import { BrowserRouter } from "../src/client/router.js";
import { TimezoneProvider } from "../src/client/timezone.js";
import { TransactionBrowser } from "../src/client/TransactionBrowser.js";

/**
 * A bulk write that stopped with some of it in.
 *
 * The one failure a page may not call "nothing was written", and the one whose
 * button has to send exactly what was sent before.
 */

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const checking: Account = {
  id: "11111111-1111-4111-8111-111111111111",
  name: "Checking",
  type: "checking",
  currency: "USD",
  openingDate: "2026-01-01",
  openingBalance: "0",
  version: 1,
  balance: "100",
  balancePresentation: { label: "Balance", amount: "100" },
};
const staged: StagedTransaction = {
  id: "22222222-2222-4222-8222-222222222222",
  draft: {
    type: "withdrawal",
    date: "2026-07-10",
    payee: "Market",
    amount: "5",
    fromAccountId: checking.id,
  },
  validationIssues: [],
  version: 1,
  status: "staged",
  createdAt: "2026-07-30T12:00:00.000Z",
};
const withdrawal: Transaction = {
  id: "44444444-4444-4444-8444-444444444444",
  type: "withdrawal",
  date: "2026-07-10",
  payee: "Market",
  description: "Food",
  sourceAccountId: checking.id,
  sourceAccount: { id: checking.id, name: checking.name, currency: checking.currency },
  sourceAmount: "12.34",
  sourceCurrency: "USD",
  version: 3,
  legs: [],
};

const STOPPED = "Something went wrong here. 500 of 1,100 are in. Try again to finish the rest.";
const LEFT_OUT = "1,099 of 1,100 were written. One could not be: It was changed since.";
const stopped = { written: 500, unwritten: 600 };
const leftOut = {
  written: 1_099,
  unwritten: 1,
  refused: [{ id: staged.id, code: "STALE_VERSION", message: "It was changed since." }],
};
const failure = (message: string, details: unknown, status: number) =>
  new Response(JSON.stringify({ error: { code: "CONFLICT", message, details } }), {
    status,
    headers: { "Content-Type": "application/json" },
  });

/** Answers the reads, and gives each write to `write` with what it was sent. */
function serve(
  write: (path: string, body: Record<string, unknown>) => Response,
  /** What the page asks before a commit, about rows with no category. */
  checked: (body: Record<string, unknown>) => Response = () =>
    Response.json({ valid: true, count: 1, items: [] }),
) {
  const reads: string[] = [];
  const page = (items: unknown[]) => ({
    items,
    nextCursor: null,
    page: 1,
    pageSize: 50,
    totalCount: items.length,
    totalPages: 1,
    cursorAvailable: false,
  });
  const answers: Record<string, unknown> = {
    "/api/v1/transactions": page([withdrawal]),
    "/api/v1/staged-transactions": page([staged]),
    "/api/v1/accounts": [checking],
    "/api/v1/import-batches": page([]),
  };
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input), window.location.origin);
      if (init?.method === "POST") {
        const body = JSON.parse(String(init.body)) as Record<string, unknown>;
        if (url.pathname.endsWith("/commit") && body.dryRun) return checked(body);
        return write(url.pathname, body);
      }
      reads.push(url.pathname);
      return new Response(JSON.stringify(answers[url.pathname] ?? []), {
        headers: { "Content-Type": "application/json" },
      });
    }),
  );
  return reads;
}

function open(page: "transactions" | "staged") {
  window.history.replaceState(
    null,
    "",
    page === "staged" ? "/staged" : "/transactions?start=2026-07-01&end=2026-07-31&preset=custom",
  );
  render(
    <QueryClientProvider client={createQueryClient()}>
      <TimezoneProvider timezone="UTC">
        <BrowserRouter>
          {page === "staged" ? (
            <StagingPage />
          ) : (
            <TransactionBrowser
              heading={{ kind: "section", title: "Transactions", description: "Every entry" }}
            />
          )}
        </BrowserRouter>
      </TimezoneProvider>
    </QueryClientProvider>,
  );
}

const refusal = (details?: unknown) => new ApiClientError("CONFLICT", "No.", details);

describe("telling how far a bulk write got", () => {
  it("knows a refusal, a write that stopped and one that left rows out apart", () => {
    const cases = [refusal(), refusal({ limit: 3 }), refusal(stopped), refusal(leftOut)];
    expect(cases.map(writeDidNotHappen)).toEqual([true, true, false, false]);
    expect(cases.map(wroteInPart)).toEqual([false, false, true, true]);
    expect(cases.map(leftRowsOut)).toEqual([false, false, false, true]);
    expect(writeDidNotHappen(new TypeError("Failed to fetch"))).toBe(false);
  });

  it("keeps a key for as long as the request is the same", () => {
    const keys = new Map<string, string>();
    const first = retainedIdempotencyKey(keys, { rows: [1, 2] });
    expect(retainedIdempotencyKey(keys, { rows: [1, 2] })).toBe(first);
    expect(retainedIdempotencyKey(keys, { rows: [1] })).not.toBe(first);
  });

  it("reads everything again after one that wrote some of it, and only then", async () => {
    const client = createQueryClient();
    const again = vi.spyOn(client, "invalidateQueries");
    const fail = (error: Error) =>
      client
        .getMutationCache()
        .build(client, { mutationFn: () => Promise.reject(error) })
        .execute(undefined)
        .catch(() => {});
    await fail(refusal());
    expect(again).not.toHaveBeenCalled();
    await fail(refusal(stopped));
    expect(again).toHaveBeenCalledOnce();
  });
});

describe("Transactions", () => {
  const editDescription = async () => {
    fireEvent.click(await screen.findByRole("checkbox", { name: /^Select transaction / }));
    fireEvent.click(screen.getByRole("button", { name: "Edit selected" }));
    const dialog = screen.getByRole("dialog", { name: "Edit selected transactions" });
    fireEvent.click(within(dialog).getByText("Change description"));
    fireEvent.change(within(dialog).getByLabelText("New description"), {
      target: { value: "Groceries" },
    });
    fireEvent.click(within(dialog).getByRole("button", { name: "Apply changes" }));
    return dialog;
  };

  it("finishes a mass edit that stopped under the key it began with", async () => {
    const sent: Record<string, unknown>[] = [];
    const reads = serve((_path, body) => {
      sent.push(body);
      return failure(STOPPED, stopped, 500);
    });
    open("transactions");
    const dialog = await editDescription();
    expect(await within(dialog).findByText(STOPPED)).toBeInTheDocument();
    await waitFor(() =>
      expect(reads.filter((path) => path === "/api/v1/transactions").length).toBeGreaterThan(1),
    );
    fireEvent.click(within(dialog).getByRole("button", { name: "Apply changes" }));
    await waitFor(() => expect(sent).toHaveLength(2));
    expect(sent[1]).toEqual(sent[0]);
  });

  it("closes a mass edit that left rows out, says so and lets the selection go", async () => {
    serve(() => failure(LEFT_OUT, leftOut, 409));
    open("transactions");
    await editDescription();
    expect(await screen.findByText(LEFT_OUT)).toBeInTheDocument();
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(screen.queryByText("1 transaction selected")).not.toBeInTheDocument();
  });
});

describe("Staged", () => {
  const commit = async () => {
    fireEvent.click(await screen.findByRole("checkbox", { name: /Market/ }));
    fireEvent.click(await screen.findByRole("button", { name: "Commit selected" }));
  };

  it("says how much of a commit is in, never that nothing was committed", async () => {
    const sent: Record<string, unknown>[] = [];
    const suggestedCategory = { id: staged.id, name: "Groceries", entryCount: 3 };
    serve(
      (_path, body) => {
        sent.push(body);
        return failure(STOPPED, stopped, 500);
      },
      // Once some are in, asking about them again is refused.
      () =>
        sent.length
          ? failure("That row is not waiting.", {}, 404)
          : Response.json({
              valid: true,
              count: 1,
              items: [{ stagedId: staged.id, suggestedCategory }],
            }),
    );
    open("staged");
    await commit();
    fireEvent.click(await screen.findByRole("button", { name: "Use it and commit" }));
    expect(await screen.findByText(STOPPED)).toBeInTheDocument();
    expect(screen.queryByText(/Nothing was committed/)).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Commit selected" }));
    await waitFor(() => expect(sent).toHaveLength(2));
    expect(sent[0]).toMatchObject({ suggestedCategories: { [staged.id]: staged.id } });
    expect(sent[1]).toEqual(sent[0]);
  });

  it("says a commit refused before it began wrote nothing", async () => {
    serve(() => failure("A row changed.", { ids: [] }, 409));
    open("staged");
    await commit();
    expect(await screen.findByText(/A row changed\. Nothing was committed\./)).toBeInTheDocument();
  });

  it("lets the selection go once every row it could write is in", async () => {
    serve(() => failure(LEFT_OUT, leftOut, 409));
    open("staged");
    await commit();
    expect(await screen.findByText(LEFT_OUT)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Commit selected" })).not.toBeInTheDocument();
  });
});
