// @vitest-environment jsdom

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Account, StagedTransaction, Transaction } from "../src/client/api.js";
import { TransactionForm } from "../src/client/forms.js";
import { TimezoneProvider } from "../src/client/timezone.js";

/**
 * Correcting what the bank calls an entry.
 *
 * It is what an import of the same statement finds the entry by. An agent could
 * change it and a person could not see it, so a wrong one stayed wrong.
 */
const account = (n: number, name: string): Account => ({
  id: `${String(n).repeat(8)}-1111-4111-8111-111111111111`,
  name,
  type: "checking",
  currency: "USD",
  openingDate: "2026-01-01",
  openingBalance: "0",
  version: 1,
  balance: "0",
  balancePresentation: { label: "Balance", amount: "0" },
});
const checking = account(1, "Checking");
const savings = account(2, "Savings");
const withdrawal: Transaction = {
  id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
  type: "withdrawal",
  date: "2026-07-01",
  payee: "Bakery",
  description: null,
  sourceAccountId: checking.id,
  sourceAmount: "4",
  sourceCurrency: "USD",
  externalId: "FIT-1",
  legs: [],
  version: 3,
};
const transfer: Transaction = {
  ...withdrawal,
  type: "transfer",
  destinationAccountId: savings.id,
  destinationAmount: "4",
  destinationCurrency: "USD",
  destinationExternalId: "FIT-2",
};

function open(
  editing: { transaction?: Transaction; staged?: StagedTransaction },
  answer = () => Response.json({ id: withdrawal.id }),
) {
  const sent: Record<string, unknown>[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      if (!init?.body) return Response.json([]);
      sent.push((JSON.parse(String(init.body)) as { draft: Record<string, unknown> }).draft);
      return answer();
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
        <TransactionForm
          accounts={[checking, savings]}
          categories={[]}
          {...editing}
          onDone={() => {}}
        />
      </TimezoneProvider>
    </QueryClientProvider>,
  );
  const save = async () => {
    const before = sent.length;
    fireEvent.submit(document.querySelector("form")!);
    await waitFor(() => expect(sent.length).toBe(before + 1));
    return sent.at(-1)!;
  };
  return { save };
}
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});
const type = (label: string, value: string) =>
  fireEvent.change(screen.getByLabelText(label), { target: { value } });

describe("the bank reference in the edit form", () => {
  it("is shown, with what it is for, and can be changed or taken off", async () => {
    const { save } = open({ transaction: withdrawal });
    const reference = screen.getByLabelText("Bank reference");
    expect(reference).toHaveValue("FIT-1");
    expect(reference).toHaveAccessibleDescription(
      "Optional. What the bank calls this line. If it is imported again, this is how it is found.",
    );
    type("Bank reference", " FIT-9 ");
    expect(await save()).toMatchObject({ externalId: "FIT-9" });
    type("Bank reference", "");
    expect(await save()).toMatchObject({ externalId: null });
  });

  it("is each bank's own on a transfer, and the second goes only when it changed", async () => {
    const { save } = open({ transaction: transfer });
    expect(screen.getByLabelText("From account’s bank reference")).toHaveValue("FIT-1");
    expect(screen.getByLabelText("To account’s bank reference")).toHaveValue("FIT-2");
    type("Description", "Moved to savings");
    const untouched = await save();
    // Left out it would be cleared, where the second would be kept.
    expect(untouched).toMatchObject({ externalId: "FIT-1" });
    expect(untouched).not.toHaveProperty("destinationExternalId");
    type("To account’s bank reference", "");
    expect(await save()).toMatchObject({ externalId: "FIT-1", destinationExternalId: null });
  });

  it("is on a waiting row too, and not on a new entry", async () => {
    const { save } = open({
      staged: {
        id: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
        version: 1,
        status: "staged",
        validationIssues: [],
        createdAt: "2026-07-01T00:00:00.000Z",
        draft: {
          type: "withdrawal",
          date: "2026-07-01",
          payee: "Bakery",
          fromAccountId: checking.id,
          amount: "4",
          externalId: "FIT-1",
        },
      },
    });
    type("Bank reference", "FIT-9");
    expect(await save()).toMatchObject({ externalId: "FIT-9" });
    cleanup();
    open({});
    expect(screen.queryByLabelText(/bank reference/i)).toBeNull();
  });

  it("says on the field that another entry has it, and lets it be kept", async () => {
    const message =
      "Another transaction already has this bank reference, so this looks like the same money twice. Check that they are two transactions before keeping both.";
    const { save } = open({ transaction: withdrawal }, () =>
      Response.json(
        {
          error: {
            code: "DUPLICATE",
            message,
            details: { duplicateOfId: transfer.id, field: "externalId" },
          },
        },
        { status: 409 },
      ),
    );
    type("Bank reference", "FIT-2");
    await save();
    await waitFor(() =>
      expect(screen.getByLabelText("Bank reference")).toHaveAttribute("aria-invalid", "true"),
    );
    expect(screen.getByLabelText("Bank reference")).toHaveAccessibleDescription(
      expect.stringContaining(message),
    );
    expect(screen.getByRole("button", { name: "Commit anyway" })).toBeInTheDocument();
  });
});
