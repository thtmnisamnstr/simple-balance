// @vitest-environment jsdom

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  Account,
  BudgetPlan,
  Recurrence,
  StagedTransaction,
  Transaction,
  TransactionTemplate,
} from "../src/client/api.js";
import { BudgetEditDialog } from "../src/client/BudgetEditDialog.js";
import { AccountForm, RecurrenceForm, TemplateForm, TransactionForm } from "../src/client/forms.js";
import { TimezoneProvider } from "../src/client/timezone.js";

/**
 * Saving a form whose record has changed since it opened.
 *
 * Every press was sent with the version the form opened on, so the second was
 * refused as the first had been, and so was every one after it: what somebody
 * had typed was on screen with no way to save it. A save whose answer was lost
 * ended in the same place, told that somebody else had changed it.
 */

const at = "2026-01-01T00:00:00.000Z";
const id = "99999999-9999-4999-8999-999999999999";
const checking: Account = {
  id: "11111111-1111-4111-8111-111111111111",
  name: "Checking",
  type: "checking",
  currency: "USD",
  openingDate: "2026-01-01",
  openingBalance: "0",
  notes: null,
  institution: null,
  inBudget: true,
  version: 1,
  balance: "0",
  balancePresentation: { label: "Balance", amount: "0" },
};
const entry: Transaction = {
  id,
  type: "withdrawal",
  date: "2026-07-31",
  payee: "Market",
  description: null,
  categoryId: null,
  notes: null,
  tags: [],
  links: [],
  sourceAccountId: checking.id,
  sourceAccount: { id: checking.id, name: checking.name, currency: "USD" },
  sourceAmount: "10",
  sourceCurrency: "USD",
  legs: [],
  version: 3,
};
const shape = { type: "withdrawal", payee: "Market", fromAccountId: checking.id, amount: "10.00" };
const waiting = {
  id,
  status: "staged",
  validationIssues: [],
  version: 3,
  createdAt: at,
  draft: { ...shape, date: "2026-07-31" },
} as unknown as StagedTransaction;
const template = {
  id,
  name: "Shop",
  draft: shape,
  notification: null,
  version: 3,
  createdAt: at,
  updatedAt: at,
} as unknown as TransactionTemplate;
const recurrence = {
  id,
  name: "Shop",
  shape,
  frequency: "monthly",
  interval: 1,
  anchorDate: "2026-08-01",
  monthPolicy: "last_day",
  weekendPolicy: "allow",
  positionOrdinal: null,
  positionWeekday: null,
  proposesFrom: "2026-08-01",
  lastOccurrenceDate: null,
  notifyOnCreate: false,
  version: 3,
} as unknown as Recurrence;
const plan = {
  id,
  targetName: "Food",
  currency: "USD",
  periodUnit: "month",
  amount: "100",
  amountRule: "fixed",
  activeFrom: "2026-01-01",
  activeTo: null,
  rollover: false,
  rolloverCap: null,
  priority: 0,
  targetAmount: null,
  targetDate: null,
  lookbackPeriods: null,
  percentOfPrevious: null,
  percentOfIncome: null,
  version: 3,
} as unknown as BudgetPlan;

type Row = { id: string; version: number };

/**
 * A record the server holds, saved over as the services do: the version must be
 * the one it has, and a save that changes nothing answers with it as it is.
 */
function serverHolding<T extends Row>(path: string, held: T, take: (row: T, body: never) => T) {
  const server = { row: held, sent: [] as { expectedVersion: number }[], loseAnswer: false };
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: string, init?: RequestInit) => {
      const url = new URL(String(input), window.location.origin);
      if (url.pathname === "/api/v1/tags") return Response.json({ items: [], nextCursor: null });
      if (url.pathname !== path) return Response.json([]);
      if (init?.method !== "PUT") return Response.json(server.row);
      const body = JSON.parse(String(init.body));
      server.sent.push(body);
      if (body.expectedVersion !== server.row.version) {
        const message =
          "This changed while you were editing it. Reload to see the current version.";
        return Response.json({ error: { code: "STALE_VERSION", message } }, { status: 409 });
      }
      const next = take(server.row, body as never);
      if (JSON.stringify(next) !== JSON.stringify(server.row)) {
        server.row = { ...next, version: server.row.version + 1 };
      }
      if (server.loseAnswer) {
        server.loseAnswer = false;
        throw new TypeError("Failed to fetch");
      }
      return Response.json(server.row);
    }),
  );
  return server;
}

function mount(node: React.ReactNode) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  client.setQueryData(["transaction-templates"], []);
  return render(
    <QueryClientProvider client={client}>
      <TimezoneProvider timezone="UTC">{node}</TimezoneProvider>
    </QueryClientProvider>,
  );
}

const save = () => fireEvent.submit(document.querySelector("form")!);
const said = async () => (await screen.findByRole("alert")).textContent;
const type = (label: RegExp, value: string) =>
  fireEvent.change(screen.getByLabelText(label), { target: { value } });

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const draftNotes = <T extends Row>(row: T, { draft }: { draft: Record<string, string> }) => ({
  ...row,
  notes: draft.notes,
  payee: draft.payee,
  sourceAmount: draft.amount,
});
const lists = { accounts: [checking], categories: [] };
const done = vi.fn();
const forms = [
  {
    of: "a transaction",
    path: `/api/v1/transactions/${id}`,
    row: entry as Row,
    take: draftNotes as never,
    form: <TransactionForm {...lists} transaction={entry} onDone={done} />,
    field: /^Notes/,
    read: (row: never) => (row as Transaction).notes,
    word: "notes",
    change: (row: never) => ({ ...(row as Transaction), notes: "By somebody else" }),
    elsewhere: (row: never) => ({ ...(row as Transaction), joinId: "elsewhere" }),
  },
  {
    of: "a staged row",
    path: `/api/v1/staged-transactions/${id}`,
    row: waiting as Row,
    take: ((row: StagedTransaction, { draft }: { draft: StagedTransaction["draft"] }) => ({
      ...row,
      draft,
    })) as never,
    form: <TransactionForm {...lists} staged={waiting} onDone={done} />,
    field: /^Notes/,
    read: (row: never) => (row as StagedTransaction).draft.notes,
    word: "notes",
    change: (row: never) => ({
      ...(row as StagedTransaction),
      draft: { ...waiting.draft, notes: "By somebody else" },
    }),
    elsewhere: (row: never) => ({ ...(row as StagedTransaction), possibleTransfer: true }),
  },
  {
    of: "a template",
    path: `/api/v1/transaction-templates/${id}`,
    row: template as Row,
    take: ((row: TransactionTemplate, body: object) => ({ ...row, ...body })) as never,
    form: <TemplateForm {...lists} template={template} onDone={done} />,
    field: /^Notes/,
    read: (row: never) => (row as TransactionTemplate).draft.notes,
    word: "notes",
    change: (row: never) => ({
      ...(row as TransactionTemplate),
      draft: { ...template.draft, notes: "By somebody else" },
    }),
    elsewhere: (row: never) => ({ ...(row as TransactionTemplate), transactionCount: 4 }),
  },
  {
    of: "a recurrence",
    path: `/api/v1/recurrences/${id}`,
    row: recurrence as Row,
    take: ((row: Recurrence, { schedule, ...body }: { schedule: object }) => ({
      ...row,
      ...body,
      ...schedule,
    })) as never,
    form: <RecurrenceForm {...lists} recurrence={recurrence} onDone={done} />,
    field: /^Notes/,
    read: (row: never) => (row as Recurrence).shape.notes,
    word: "notes",
    change: (row: never) => ({
      ...(row as Recurrence),
      shape: { ...recurrence.shape, notes: "By somebody else" },
    }),
    elsewhere: (row: never) => ({ ...(row as Recurrence), lastOccurrenceDate: "2026-08-01" }),
  },
  {
    of: "an account",
    path: `/api/v1/accounts/${checking.id}`,
    row: checking as Row,
    take: ((row: Account, body: object) => ({ ...row, ...body })) as never,
    form: <AccountForm account={checking} defaultCurrency="USD" onDone={done} />,
    field: /^Notes/,
    read: (row: never) => (row as Account).notes,
    word: "notes",
    change: (row: never) => ({ ...(row as Account), notes: "By somebody else" }),
    elsewhere: (row: never) => ({ ...(row as Account), active: false }),
  },
  {
    of: "a budget",
    path: `/api/v1/budget-plans/${id}`,
    row: plan as Row,
    take: ((row: BudgetPlan, body: object) => ({ ...row, ...body })) as never,
    form: <BudgetEditDialog plan={plan} entries={[]} onClose={vi.fn()} onSaved={done} />,
    field: /^End date|^Last day|^Until|^Ends/,
    read: (row: never) => (row as BudgetPlan).activeTo,
    word: "end date",
    change: (row: never) => ({ ...(row as BudgetPlan), activeTo: "2027-01-31" }),
    elsewhere: (row: never) => ({ ...(row as BudgetPlan), priority: 2 }),
  },
];

describe.each(forms)("saving $of", ({ path, row, take, form, field, read, word, ...one }) => {
  const typed = word === "end date" ? "2027-06-30" : "Typed for a while";
  // A budget ends with a month, so the day typed is sent as the month it is in.
  const kept = word === "end date" ? "2027-06-01" : typed;
  const open = () => {
    done.mockClear();
    const server = serverHolding(path, row, take);
    mount(form);
    type(field, typed);
    return server;
  };

  it("is done on the next press where the answer to the last was lost", async () => {
    const server = open();
    server.loseAnswer = true;
    save();
    expect(await said()).toContain("may not have been saved");
    expect(read(server.row as never)).toBe(kept);
    save();
    await waitFor(() => expect(done).toHaveBeenCalled());
    expect(server.row.version).toBe(row.version + 1);
  });

  it("says what changed somewhere else, and saves over it when asked again", async () => {
    const server = open();
    server.row = { ...one.change(server.row as never), version: row.version + 1 };
    save();
    expect(await said()).toContain(`The ${word} of this changed while you were editing it.`);
    expect(screen.getByLabelText(field)).toHaveValue(typed);
    expect(done).not.toHaveBeenCalled();
    expect(read(server.row as never)).not.toBe(kept);
    save();
    await waitFor(() => expect(done).toHaveBeenCalled());
    expect(read(server.row as never)).toBe(kept);
  });

  it("asks nothing where what changed is nothing this would replace", async () => {
    const server = open();
    server.row = { ...one.elsewhere(server.row as never), version: row.version + 1 };
    save();
    await waitFor(() => expect(done).toHaveBeenCalled());
    expect(read(server.row as never)).toBe(kept);
    expect(server.sent.map(({ expectedVersion }) => expectedVersion)).toEqual([
      row.version,
      row.version + 1,
    ]);
  });
});

it("says an entry was deleted in the meantime rather than saving over it", async () => {
  done.mockClear();
  const server = serverHolding(`/api/v1/transactions/${id}`, entry, draftNotes as never);
  mount(<TransactionForm {...lists} transaction={entry} onDone={done} />);
  type(/^Notes/, "Typed for a while");
  server.row = { ...entry, deletedAt: at, version: 4 };
  save();
  expect(await said()).toContain("This was deleted while you were editing it.");
  save();
  await waitFor(() => expect(done).toHaveBeenCalled());
});
