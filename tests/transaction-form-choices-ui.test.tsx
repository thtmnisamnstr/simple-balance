// @vitest-environment jsdom

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Account, TransactionTemplate } from "../src/client/api.js";
import { TransactionForm } from "../src/client/forms.js";
import { TimezoneProvider } from "../src/client/timezone.js";

/**
 * What the transaction form chooses for somebody, and what it leaves to them.
 *
 * Choosing on their behalf after they had cleared a field, or an account the
 * ledger would then refuse, posted money where nobody had said to put it or
 * refused it after the whole form was filled in.
 */
const account = (n: number, name: string, over: Partial<Account> = {}): Account => ({
  id: `${String(n).repeat(8)}-1111-4111-8111-111111111111`,
  name,
  type: "checking",
  currency: "USD",
  openingDate: "2026-01-01",
  openingBalance: "0",
  version: 1,
  balance: "0",
  balancePresentation: { label: "Balance", amount: "0" },
  ...over,
});
const checking = account(1, "Checking");
const savings = account(2, "Savings");
const frozen = account(3, "Old card", { active: false, frozen: true });
const onFrozen: TransactionTemplate = {
  id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
  name: "Card payment",
  draft: { type: "withdrawal", payee: "Bank", fromAccountId: frozen.id },
  notification: null,
  version: 1,
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
};

function open({
  accounts = [checking, savings, frozen],
  save = () => Response.json({ id: "created" }, { status: 201 }),
}: { accounts?: Account[]; save?: (soFar: number) => Response } = {}) {
  const asked: URL[] = [];
  const sent: Record<string, unknown>[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input), window.location.origin);
      asked.push(url);
      if (url.pathname === "/api/v1/transactions") {
        sent.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
        return save(sent.length - 1);
      }
      if (url.pathname === "/api/v1/transaction-templates") return Response.json([onFrozen]);
      return Response.json([]);
    }),
  );
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  const tree = (current: Account[]) => (
    <QueryClientProvider client={client}>
      <TimezoneProvider timezone="UTC">
        <TransactionForm accounts={current} categories={[]} onDone={() => {}} />
      </TimezoneProvider>
    </QueryClientProvider>
  );
  const view = render(tree(accounts));
  return { asked, sent, show: (current: Account[]) => view.rerender(tree(current)) };
}
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const field = (label: string | RegExp) =>
  screen.getByLabelText<HTMLSelectElement>(label, { selector: "input, select, textarea" });
const offered = (label: string | RegExp) =>
  within(field(label))
    .getAllByRole<HTMLOptionElement>("option")
    .filter((option) => option.value)
    .map((option) => option.textContent?.split(" ")[0]);
const type = (label: string | RegExp, value: string) =>
  fireEvent.change(field(label), { target: { value } });

describe("the account an entry is on", () => {
  it("is the first one until it is cleared, and then is nobody's but the person's", async () => {
    const { show } = open({ accounts: [] });
    show([checking, savings]);
    await waitFor(() => expect(field("Account")).toHaveValue(checking.id));
    type("Account", "");
    expect(field("Account")).toHaveValue("");
    // Nor when the list is read again, which it is while the form is open.
    show([{ ...checking }, { ...savings }]);
    expect(field("Account")).toHaveValue("");
    expect(field("Account")).toBeInvalid();
  });

  it("is not the frozen one a template names, and the form says so", async () => {
    open();
    fireEvent.change(await screen.findByLabelText(/^Start from a template/), {
      target: { value: onFrozen.id },
    });
    expect(field(/^Payee/)).toHaveValue("Bank");
    expect(field("Account")).toHaveValue(checking.id);
    expect(
      screen.getByText("“Old card” is frozen, so this template's account was left out."),
    ).toBeInTheDocument();
    expect(screen.queryByText(/no longer available/)).toBeNull();
  });
});

describe("the two accounts of a transfer", () => {
  it("are never the same one", () => {
    open();
    fireEvent.click(screen.getByRole("radio", { name: /Transfer/ }));
    expect(field("From account")).toHaveValue(checking.id);
    expect(field("To account")).toHaveValue(savings.id);
    expect(offered("To account")).toEqual(["Savings"]);
    type("From account", savings.id);
    expect(field("To account")).toHaveValue("");
    expect(offered("To account")).toEqual(["Checking"]);
  });

  it("are pointed at where the server refuses them", async () => {
    open({
      save: () =>
        Response.json(
          {
            error: {
              code: "VALIDATION_ERROR",
              message: "Transfer accounts must be different",
              details: { field: "toAccountId" },
            },
          },
          { status: 422 },
        ),
    });
    fireEvent.click(screen.getByRole("radio", { name: /Transfer/ }));
    type(/^Payee/, "Sweep");
    type(/^Amount/, "5");
    fireEvent.submit(field(/^Payee/).closest("form")!);
    await waitFor(() => expect(field("To account")).toHaveAttribute("aria-invalid", "true"));
    expect(field("To account")).toHaveAccessibleDescription(/Transfer accounts must be different/);
  });
});

/** The most the server takes, as a payee and as a search for one. */
const MAX_PAYEE_LENGTH = 160;

describe("suggesting a payee", () => {
  it("asks nothing for more than a payee can be", async () => {
    const { asked } = open();
    const searches = () =>
      asked
        .filter((url) => url.pathname === "/api/v1/payees/suggestions")
        .map((url) => url.searchParams.get("search")?.length ?? 0);
    fireEvent.focus(field(/^Payee/));
    type(/^Payee/, "x".repeat(MAX_PAYEE_LENGTH));
    await waitFor(() => expect(Math.max(0, ...searches())).toBe(MAX_PAYEE_LENGTH));
    type(/^Payee/, "x".repeat(MAX_PAYEE_LENGTH + 10));
    await new Promise((settled) => setTimeout(settled, 600));
    expect(Math.max(0, ...searches())).toBe(MAX_PAYEE_LENGTH);
  });
});

describe("an entry whose answer was lost", () => {
  it("is the same entry sent again, until something in it changes", async () => {
    const { sent } = open({
      save: () => {
        throw new TypeError("Failed to fetch");
      },
    });
    type(/^Payee/, "Bakery");
    type(/^Amount/, "4");
    const form = field(/^Payee/).closest("form")!;
    for (const [times, amount] of [
      [1, "4"],
      [2, "4"],
      [3, "5"],
    ] as const) {
      type(/^Amount/, amount);
      fireEvent.submit(form);
      await waitFor(() => expect(sent).toHaveLength(times));
      expect(await screen.findByText(/may not have been saved/)).toBeInTheDocument();
      await waitFor(() =>
        expect(screen.getByRole("button", { name: /Commit/ })).not.toHaveAttribute("aria-disabled"),
      );
    }
    const [first, second, third] = sent.map((one) => one.idempotencyKey);
    expect(second).toBe(first);
    expect(third).not.toBe(first);
  });
});

describe("an entry said to be a second one on purpose", () => {
  it("is that entry, and not whatever the form is changed to say next", async () => {
    const { sent } = open({
      save: (soFar) => {
        if (soFar === 1) throw new TypeError("Failed to fetch");
        return Response.json(
          { error: { code: "DUPLICATE", message: "This transaction appears to be a duplicate" } },
          { status: 409 },
        );
      },
    });
    type(/^Payee/, "Bakery");
    type(/^Amount/, "4");
    const form = field(/^Payee/).closest("form")!;
    fireEvent.submit(form);
    fireEvent.click(await screen.findByRole("button", { name: "Commit anyway" }));
    expect(await screen.findByText(/may not have been saved/)).toBeInTheDocument();
    // Sent again as it was, it is still allowed, under the key it went out with.
    fireEvent.submit(form);
    await waitFor(() => expect(sent).toHaveLength(3));
    expect(sent[2]).toEqual(sent[1]);
    await waitFor(() =>
      expect(screen.getByRole("button", { name: /^Commit transaction/ })).not.toHaveAttribute(
        "aria-disabled",
      ),
    );
    type(/^Amount/, "5");
    fireEvent.submit(form);
    await waitFor(() => expect(sent).toHaveLength(4));
    expect(sent.map((one) => one.allowDuplicate)).toEqual([false, true, true, false]);
    // And that one is asked about in its turn.
    expect(await screen.findByRole("button", { name: "Commit anyway" })).toBeInTheDocument();
  });
});
