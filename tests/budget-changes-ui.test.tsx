// @vitest-environment jsdom

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  BudgetEntry,
  BudgetMove,
  BudgetPlan,
  BudgetReport,
  ScheduledSpending,
  Session,
} from "../src/client/api.js";
import BudgetsPage from "../src/client/pages/BudgetsPage.js";
import { BrowserRouter, Route, Routes } from "../src/client/router.js";
import { TimezoneProvider } from "../src/client/timezone.js";
import type { MonthStarts } from "../src/shared/periods.js";

const groceries = "11111111-1111-4111-8111-111111111111";
const dining = "22222222-2222-4222-8222-222222222222";
const gym = "33333333-3333-4333-8333-333333333333";
const household = "44444444-4444-4444-8444-444444444444";

const row = (over: object) => ({
  limit: "400",
  actual: "190",
  remaining: "210",
  source: "plan",
  carriedIn: null,
  available: null,
  carriedOut: null,
  priority: 0,
  funded: null,
  goal: null,
  ...over,
});

const period = (periodStart: string, end: string, over: object = {}) => ({
  periodStart,
  start: periodStart,
  end,
  partial: end > "2026-11-20",
  currency: "USD",
  budgeted: "600",
  spent: "400",
  carriedIn: "0",
  available: "600",
  againstBudget: null,
  income: "0",
  unfunded: null,
  toAssign: null,
  perimeter: "0",
  groups: [],
  rows: [
    row({ categoryId: groceries, category: "Groceries" }),
    row({
      categoryId: dining,
      category: "Dining",
      limit: "200",
      actual: "215.5",
      remaining: "-15.5",
    }),
    row({ categoryId: null, category: "Uncategorized", limit: null, remaining: null }),
  ],
  ...over,
});

const reportOf = (...periods: object[]) =>
  ({
    periodUnit: "month",
    start: "2026-10-01",
    asOf: "2026-11-20",
    otherPeriodUnits: [],
    rollover: null,
    periods,
  }) as unknown as BudgetReport;
const twoMonths = reportOf(period("2026-10-01", "2026-10-31"), period("2026-11-01", "2026-11-30"));

const plan = (over: Partial<BudgetPlan> = {}) =>
  ({
    id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
    categoryId: groceries,
    groupId: null,
    targetName: "Groceries",
    currency: "USD",
    periodUnit: "month",
    amount: "400",
    activeFrom: "2026-01-01",
    activeTo: null,
    rollover: false,
    rolloverCap: null,
    targetAmount: null,
    targetDate: null,
    targetRepeatMonths: null,
    lookbackPeriods: null,
    percentOfPrevious: null,
    percentOfIncome: null,
    priority: 0,
    amountRule: "fixed",
    version: 4,
    ...over,
  }) as BudgetPlan;

const entry = (periodStart: string, amount: string) =>
  ({
    id: `entry-${periodStart}`,
    categoryId: groceries,
    groupId: null,
    targetName: "Groceries",
    currency: "USD",
    periodUnit: "month",
    periodStart,
    amount,
    version: 1,
  }) as BudgetEntry;

const moved = (over: Partial<BudgetMove> = {}): BudgetMove => ({
  id: "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
  periodUnit: "month",
  periodStart: "2026-11-01",
  currency: "USD",
  amount: "50",
  from: { categoryId: groceries, groupId: null, name: "Groceries", before: "400", after: "350" },
  to: { categoryId: dining, groupId: null, name: "Dining", before: "200", after: "250" },
  movedBack: false,
  movedAt: "2026-11-20T12:00:00.000Z",
  ...over,
});

type Write = { method: string; path: string; body: Record<string, unknown> };

function serve(over: {
  report?: BudgetReport;
  plans?: BudgetPlan[];
  /** What a budget says when it is read again by its id. */
  now?: () => BudgetPlan;
  entries?: BudgetEntry[];
  moves?: BudgetMove[];
  scheduled?: ScheduledSpending;
  write?: (sent: Write) => Response;
  monthStarts?: MonthStarts;
  /** The range the page is opened on. */
  search?: string;
  /** What the page asks the report for. */
  asked?: (query: URLSearchParams) => void;
  /** And what it asks for the moves under it. */
  movesAsked?: (query: URLSearchParams) => void;
}) {
  const writes: Write[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input), window.location.origin);
      const path = url.pathname.replace("/api/v1/", "");
      const method = init?.method ?? "GET";
      if (method !== "GET") {
        const sent = { method, path, body: JSON.parse(String(init!.body)) };
        writes.push(sent);
        return over.write?.(sent) ?? Response.json({ ...plan(), ...sent.body, id: "new" });
      }
      if (path === "budget-report") over.asked?.(url.searchParams);
      if (path === "budget-moves") over.movesAsked?.(url.searchParams);
      const answers: Record<string, unknown> = {
        "budget-report": over.report ?? twoMonths,
        "budget-plans": over.plans ?? [plan()],
        "budget-entries": over.entries ?? [],
        "budget-moves": { items: over.moves ?? [], nextCursor: null },
        "scheduled-spending": over.scheduled ?? [],
        categories: [
          { id: groceries, name: "Groceries", kind: "expense", archivedAt: null, version: 1 },
          { id: dining, name: "Dining", kind: "expense", archivedAt: null, version: 1 },
        ],
      };
      if (over.now && path === `budget-plans/${plan().id}`) return Response.json(over.now());
      return Response.json(answers[path] ?? []);
    }),
  );
  const search = over.search ?? "start=2026-10-01&end=2026-12-31&preset=custom";
  window.history.replaceState(null, "", `/budgets?${search}`);
  render(
    <QueryClientProvider
      client={
        new QueryClient({
          defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
        })
      }
    >
      <TimezoneProvider timezone="UTC" monthStarts={over.monthStarts}>
        <BrowserRouter>
          <Routes>
            <Route
              path="/budgets"
              element={
                <BudgetsPage
                  session={
                    {
                      user: { id: "u1", name: "Test", email: "test@example.com" },
                      preferences: { timezone: "UTC", defaultCurrency: "USD" },
                    } as unknown as Session
                  }
                />
              }
            />
          </Routes>
        </BrowserRouter>
      </TimezoneProvider>
    </QueryClientProvider>,
  );
  return writes;
}

const press = (name: string | RegExp, on: ReturnType<typeof within> | typeof screen = screen) =>
  fireEvent.click(on.getByRole("button", { name }));

/** Opens one row's menu and hands back the row it is in. */
async function rowOf(name: string, when = "November 2026") {
  const trigger = await screen.findByRole("button", {
    name: `Actions for ${name} in ${when}, USD`,
  });
  fireEvent.click(trigger);
  return within(trigger.closest("tr")!);
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-11-20T15:00:00Z"));
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  window.history.replaceState(null, "", "/");
});

describe("what comes first on the page", () => {
  const headings = () =>
    screen.getAllByRole("heading", { level: 2 }).map((heading) => heading.textContent);

  it("is the month under way once there is a budget, and the form after every month", async () => {
    serve({});
    await screen.findByRole("heading", { name: /November 2026/ });
    const order = headings();
    const at = (text: RegExp) => order.findIndex((one) => text.test(one ?? ""));
    expect(at(/November 2026/)).toBeLessThan(at(/October 2026/));
    expect(at(/October 2026/)).toBeLessThan(at(/^Set a budget/));
    press("New budget");
    expect(screen.getByRole("combobox", { name: /^Category or group/ })).toHaveFocus();
  });

  it("is the form while nothing is budgeted, and the way to have it filled in", async () => {
    serve({ plans: [] });
    await screen.findByRole("heading", { name: /November 2026/ });
    const order = headings();
    expect(order.findIndex((one) => one?.startsWith("Set a budget"))).toBeLessThan(
      order.findIndex((one) => /November 2026/.test(one ?? "")),
    );
    expect(screen.queryByRole("button", { name: "New budget" })).toBeNull();
    for (const link of screen.getAllByRole("link", { name: /Set up from what you spent/ })) {
      expect(link.getAttribute("href")).toMatch(/^\/budgets\/set-up/);
    }
  });
});

describe("changing a budget from one month on", () => {
  const edit = async () => {
    press(/Actions for Groceries, /);
    press("Edit");
    return within(await screen.findByRole("dialog", { name: "Budget for Groceries" }));
  };

  it("starts in the month under way unless somebody says otherwise", async () => {
    const writes = serve({});
    await screen.findByRole("button", { name: /Actions for Groceries, / });
    const dialog = await edit();
    const from = dialog.getByLabelText(/^Change it from/);
    expect(from).toHaveValue("2026-11-01");
    const offered = within(from)
      .getAllByRole("option")
      .map((one) => one.textContent);
    expect(offered[0]).toBe("November 2026 on");
    expect(offered).toHaveLength(13);
    expect(offered.at(-1)).toBe("Every month it covers, finished ones too");
    expect(offered.join()).not.toContain("October 2026");
    fireEvent.change(dialog.getByLabelText(/^Amount/), { target: { value: "450.00" } });
    press("Save budget");
    await waitFor(() => expect(writes).toHaveLength(1));
    expect(writes[0]).toMatchObject({ method: "PUT", path: `budget-plans/${plan().id}` });
    expect(writes[0]!.body).toEqual({
      amount: "450.00",
      appliesFrom: "2026-11-01",
      expectedVersion: 4,
    });
    expect(await screen.findByText(/Groceries changes from November 2026 on/)).toBeInTheDocument();
  });

  it("is said to have changed when it is sent again, and is not quietly sent a third time", async () => {
    // The answer to the first one was lost, so the budget has been ended and
    // the amount on it is still the one it always had.
    const stale = () =>
      Response.json(
        {
          error: {
            code: "STALE_VERSION",
            message: "This changed while you were editing it. Reload to see the current version.",
            details: { currentVersion: 5 },
          },
        },
        { status: 409 },
      );
    const writes = serve({
      now: () => plan({ activeTo: "2026-10-01", version: 5 }),
      write: stale,
    });
    await screen.findByRole("button", { name: /Actions for Groceries, / });
    const dialog = await edit();
    fireEvent.change(dialog.getByLabelText(/^Amount/), { target: { value: "450.00" } });
    press("Save budget");
    expect(
      await dialog.findByText(/The end date of this changed while you were editing it/),
    ).toBeInTheDocument();
    expect(writes.map(({ body }) => body.expectedVersion)).toEqual([4]);
  });

  it("changes all of it when that is what was asked for", async () => {
    const writes = serve({});
    await screen.findByRole("button", { name: /Actions for Groceries, / });
    const dialog = await edit();
    fireEvent.change(dialog.getByLabelText(/^Amount/), { target: { value: "450.00" } });
    fireEvent.change(dialog.getByLabelText(/^Change it from/), { target: { value: "" } });
    expect(dialog.getByText(/Finished months change too/)).toBeInTheDocument();
    press("Save budget");
    await waitFor(() => expect(writes).toHaveLength(1));
    expect(writes[0]!.body).toEqual({ amount: "450.00", expectedVersion: 4 });
  });

  it("does not cut a budget in two to give it an end", async () => {
    const writes = serve({});
    await screen.findByRole("button", { name: /Actions for Groceries, / });
    const dialog = await edit();
    fireEvent.change(dialog.getByLabelText(/^Ends after/), { target: { value: "2027-03-31" } });
    press("Save budget");
    await waitFor(() => expect(writes).toHaveLength(1));
    expect(writes[0]!.body).toEqual({ activeTo: "2027-03-01", expectedVersion: 4 });
  });

  it("names the amounts set for one month that stay as they are", async () => {
    serve({ entries: [entry("2026-10-01", "300"), entry("2026-12-01", "550")] });
    await screen.findByRole("button", { name: /Actions for Groceries, / });
    const dialog = await edit();
    expect(
      dialog.getByText("December 2026 keeps the amount set for it alone, $550.00."),
    ).toBeInTheDocument();
    fireEvent.change(dialog.getByLabelText(/^Change it from/), { target: { value: "" } });
    expect(
      dialog.getByText(
        "These keep the amounts set for them alone: October 2026 ($300.00) and December 2026 ($550.00).",
      ),
    ).toBeInTheDocument();
  });

  it("asks nothing where the budget has no month behind it to leave alone and one ahead", async () => {
    serve({ plans: [plan({ activeFrom: "2026-01-01", activeTo: "2026-06-01" })] });
    await screen.findByRole("button", { name: /Actions for Groceries, / });
    expect((await edit()).queryByLabelText(/^Change it from/)).toBeNull();
  });

  it("is offered beside one month's own amount, for the month under way and no finished one", async () => {
    const writes = serve({});
    press("Set amount", await rowOf("Groceries", "October 2026"));
    let dialog = within(screen.getByRole("dialog", { name: "Groceries, October 2026" }));
    expect(dialog.queryByRole("radio")).toBeNull();
    press("Cancel", dialog);

    press("Set amount", await rowOf("Groceries"));
    dialog = within(screen.getByRole("dialog", { name: "Groceries, November 2026" }));
    expect(dialog.getByRole("radio", { name: "Only November 2026" })).toBeChecked();
    fireEvent.click(dialog.getByRole("radio", { name: "From November 2026 on" }));
    fireEvent.change(dialog.getByLabelText(/^Amount/), { target: { value: "425.00" } });
    press("Save amount", dialog);
    await waitFor(() => expect(writes).toHaveLength(1));
    expect(writes[0]).toEqual({
      method: "PUT",
      path: `budget-plans/${plan().id}`,
      body: { amount: "425.00", appliesFrom: "2026-11-01", expectedVersion: 4 },
    });
    const said = await screen.findByText("Groceries is $425.00 every month from November 2026 on.");
    expect(said.closest(".alert")).toHaveFocus();
  });

  /** "Groceries is $425.00 every month" stood over a November somebody had since made $300. */
  it("takes down what the last change said once one month's own amount is saved", async () => {
    const writes = serve({});
    press("Set amount", await rowOf("Groceries"));
    let dialog = within(screen.getByRole("dialog", { name: "Groceries, November 2026" }));
    fireEvent.click(dialog.getByRole("radio", { name: "From November 2026 on" }));
    fireEvent.change(dialog.getByLabelText(/^Amount/), { target: { value: "425.00" } });
    press("Save amount", dialog);
    await screen.findByText(/^Groceries is \$425\.00 every month/);

    press("Set amount", await rowOf("Groceries"));
    dialog = within(screen.getByRole("dialog", { name: "Groceries, November 2026" }));
    fireEvent.change(dialog.getByLabelText(/^Amount/), { target: { value: "300.00" } });
    press("Save override", dialog);
    await waitFor(() => expect(writes).toHaveLength(2));
    expect(screen.queryByText(/^Groceries is \$425\.00 every month/)).toBeNull();
  });

  it("is not offered for a budget that works its amount out", async () => {
    serve({ plans: [plan({ amountRule: "trailing_average", lookbackPeriods: 3 })] });
    press("Set amount", await rowOf("Groceries"));
    const dialog = within(screen.getByRole("dialog", { name: "Groceries, November 2026" }));
    expect(dialog.queryByRole("radio")).toBeNull();
  });
});

describe("moving an amount between two budgets", () => {
  const dialogOf = () =>
    within(screen.getByRole("dialog", { name: "Move an amount in November 2026" }));

  it("says what each side becomes before anything is written, and sends one request", async () => {
    const writes = serve({ write: () => Response.json(moved(), { status: 201 }) });
    press("Move some to another budget", await rowOf("Groceries"));
    const dialog = dialogOf();
    expect(dialog.getByLabelText(/^Take it from/)).toHaveValue(`category:${groceries}`);
    fireEvent.change(dialog.getByLabelText(/^Give it to/), {
      target: { value: `category:${dining}` },
    });
    fireEvent.change(dialog.getByLabelText(/^Amount/), { target: { value: "50.00" } });
    expect(
      dialog.getByText(
        "Groceries goes from $400.00 to $350.00, and Dining from $200.00 to $250.00. The two still add up to the same amount for November 2026.",
      ),
    ).toBeInTheDocument();
    expect(writes).toEqual([]);
    press("Move amount", dialog);
    await waitFor(() => expect(writes).toHaveLength(1));
    expect(writes[0]).toMatchObject({
      method: "POST",
      path: "budget-moves",
      body: {
        fromCategoryId: groceries,
        toCategoryId: dining,
        currency: "USD",
        periodUnit: "month",
        periodStart: "2026-11-01",
        amount: "50.00",
        idempotencyKey: expect.any(String),
      },
    });
    const said = await screen.findByText(/\$50\.00 moved from Groceries to Dining/);
    expect(said.closest(".alert")).toHaveFocus();
  });

  it("starts from the overspending where a budget is over, asking only where it comes from", async () => {
    serve({});
    press("Cover it from another budget", await rowOf("Dining"));
    const dialog = dialogOf();
    expect(dialog.getByLabelText(/^Give it to/)).toHaveValue(`category:${dining}`);
    expect(dialog.getByLabelText(/^Take it from/)).toHaveValue("");
    expect(dialog.getByLabelText(/^Amount/)).toHaveValue("15.50");
  });

  it("says before it is made that more is moved than is left, and refuses more than is planned", async () => {
    serve({});
    press("Move some to another budget", await rowOf("Groceries"));
    const dialog = dialogOf();
    fireEvent.change(dialog.getByLabelText(/^Give it to/), {
      target: { value: `category:${dining}` },
    });
    const type = (value: string) =>
      fireEvent.change(dialog.getByLabelText(/^Amount/), { target: { value } });
    type("210.00");
    expect(dialog.queryByText(/leaves it/)).toBeNull();
    type("260.00");
    expect(
      dialog.getByText("Groceries has $210.00 left, so this leaves it $50.00 over."),
    ).toBeInTheDocument();
    type("400.01");
    expect(
      dialog.getByText("Groceries plans $400.00, and this is more than that."),
    ).toBeInTheDocument();
    expect(dialog.queryByText(/The two still add up/)).toBeNull();
  });

  it("never has one budget on both sides", async () => {
    serve({});
    press("Move some to another budget", await rowOf("Groceries"));
    const dialog = dialogOf();
    fireEvent.change(dialog.getByLabelText(/^Give it to/), {
      target: { value: `category:${groceries}` },
    });
    expect(dialog.getByLabelText(/^Take it from/)).toHaveValue("");
  });

  it("sends a press after a lost answer under the same key, and the next move under another", async () => {
    let answers = 0;
    const writes = serve({
      write: () => {
        answers += 1;
        if (answers === 1) throw new TypeError("Failed to fetch");
        return Response.json(moved(), { status: 201 });
      },
    });
    const start = async () => {
      press("Move some to another budget", await rowOf("Groceries"));
      const dialog = dialogOf();
      fireEvent.change(dialog.getByLabelText(/^Give it to/), {
        target: { value: `category:${dining}` },
      });
      fireEvent.change(dialog.getByLabelText(/^Amount/), { target: { value: "50.00" } });
      press("Move amount", dialog);
      return dialog;
    };
    const dialog = await start();
    await dialog.findByRole("alert");
    press("Move amount", dialog);
    await waitFor(() => expect(writes).toHaveLength(2));
    expect(writes[1]!.body.idempotencyKey).toBe(writes[0]!.body.idempotencyKey);
    await screen.findByText(/\$50\.00 moved from Groceries/);
    await start();
    await waitFor(() => expect(writes).toHaveLength(3));
    expect(writes[2]!.body.idempotencyKey).not.toBe(writes[0]!.body.idempotencyKey);
  });

  it("offers a group that holds its own budget and not one that adds up its categories", async () => {
    const group = (groupId: string, name: string, policy: string) => row({ groupId, name, policy });
    serve({
      report: reportOf(
        period("2026-11-01", "2026-11-30", {
          groups: [
            group(household, "Household", "standalone"),
            group("leisure", "Leisure", "sum_of_children"),
          ],
        }),
      ),
    });
    press("Move some to another budget", await rowOf("Household"));
    const offered = within(dialogOf().getByLabelText(/^Give it to/))
      .getAllByRole("option")
      .map((one) => one.textContent);
    expect(offered).toEqual(["Choose a budget", "Household (group)", "Groceries", "Dining"]);
  });

  it("says why a row with no budget has nothing to move", async () => {
    serve({
      report: reportOf(
        period("2026-11-01", "2026-11-30", {
          rows: [
            row({ categoryId: groceries, category: "Groceries" }),
            row({ categoryId: gym, category: "Gym", limit: null, remaining: null, source: "none" }),
          ],
        }),
      ),
    });
    const unbudgeted = await rowOf("Gym");
    const move = unbudgeted.getByRole("button", { name: "Move some to another budget" });
    expect(move).toBeDisabled();
    expect(move).toHaveAccessibleDescription("It has no budget here. Set an amount first.");
    const alone = await rowOf("Groceries");
    expect(
      alone.getByRole("button", { name: "Move some to another budget" }),
    ).toHaveAccessibleDescription("There is no other budget here to move it to or from.");
  });

  it("lists what was moved, and moves it back once", async () => {
    const writes = serve({
      moves: [moved(), moved({ id: "back", movedBack: true, amount: "20" })],
      write: () => Response.json(moved({ movedBack: true })),
    });
    const list = within(
      await screen.findByRole("table", { name: "Amounts moved from one budget to another" }),
    );
    expect(list.getByText("Moved back")).toBeInTheDocument();
    expect(list.getAllByRole("button")).toHaveLength(1);
    press("Move it back: $50.00 from Dining to Groceries, November 2026", list);
    await waitFor(() =>
      expect(writes).toEqual([{ method: "DELETE", path: `budget-moves/${moved().id}`, body: {} }]),
    );
    const said = await screen.findByText(
      "$50.00 moved back from Dining to Groceries for November 2026.",
    );
    expect(said.closest(".alert")).toHaveFocus();
  });
});

describe("once somebody's months start on the 25th", () => {
  const monthStarts: MonthStarts = [{ firstMonth: "2020-01-01", day: 25 }];
  // The months kept under October and November, and the days those are.
  const payday = reportOf(
    period("2026-10-01", "2026-10-24", { start: "2026-09-25" }),
    period("2026-11-01", "2026-11-24", { start: "2026-10-25" }),
  );
  const november = "the month of Oct 25 – Nov 24, 2026";
  const some = { monthStarts, report: payday };
  const edit = async (over: Partial<BudgetPlan> = {}) => {
    const writes = serve({ ...some, plans: [plan(over)] });
    await screen.findByRole("button", { name: /Actions for Groceries, / });
    press(/Actions for Groceries, /);
    press("Edit");
    const dialog = within(await screen.findByRole("dialog", { name: "Budget for Groceries" }));
    return { writes, dialog };
  };

  it.each(["the first", "one more"])(
    "sends %s budget by the months its days are in",
    async (nth) => {
      const writes = serve({ ...some, plans: nth === "the first" ? [] : [plan()] });
      await screen.findByRole("heading", { name: /Oct 25 – Nov 24, 2026/ });
      const form = within(screen.getByRole("button", { name: "Set budget" }).closest("form")!);
      const type = (label: RegExp, value: string) =>
        fireEvent.change(form.getByLabelText(label), { target: { value } });
      type(/^Category or group/, `category:${dining}`);
      type(/^Saving up for/, "90.00");
      type(/^Starting/, "2026-11-25");
      type(/^Ends after/, "2027-01-25");
      // The first of a month is a day here, in the month that began on the 25th.
      type(/^Needed by/, "2027-01-01");
      press("Set budget");
      await waitFor(() => expect(writes).toHaveLength(1));
      expect(writes[0]!.body).toMatchObject({
        activeFrom: "2026-12-01",
        activeTo: "2027-02-01",
        targetDate: "2026-12-25",
      });
      expect(
        await screen.findByText(/^Budgeting .* every month, from Nov 25, 2026\.$/),
      ).toBeVisible();
    },
  );

  it("asks for all time from the day its first budget starts, and no more than is drawn", async () => {
    const from: (string | null)[] = [];
    const all = {
      ...some,
      monthStarts: [{ firstMonth: "1900-01-01", day: 25 }],
      search: "preset=all-time",
      asked: (query: URLSearchParams) => from.push(query.get("start")),
    };
    serve(all);
    await waitFor(() => expect(from.at(-1)).toBe("2025-12-25"));
    cleanup();
    // Six hundred months, which is the most a report will draw.
    serve({ ...all, plans: [plan({ activeFrom: "1950-01-01" })] });
    await waitFor(() => expect(from.at(-1)).toBe("1976-11-25"));
  });

  it("offers a change from the day a month starts, and shows the last day it runs", async () => {
    const { writes, dialog } = await edit({ activeTo: "2027-02-01" });
    expect(dialog.getByLabelText(/^Ends after/)).toHaveValue("2027-02-24");
    const from = dialog.getByLabelText(/^Change it from/);
    expect(
      within(from)
        .getAllByRole("option")
        .map((one) => one.textContent)
        .slice(0, 2),
    ).toEqual(["Oct 25, 2026 on", "Nov 25, 2026 on"]);
    fireEvent.change(from, { target: { value: "2026-12-01" } });
    fireEvent.change(dialog.getByLabelText(/^Amount/), { target: { value: "450.00" } });
    press("Save budget");
    await waitFor(() => expect(writes).toHaveLength(1));
    expect(writes[0]!.body).toEqual({
      amount: "450.00",
      appliesFrom: "2026-12-01",
      expectedVersion: 4,
    });
    expect(
      await screen.findByText(/^Groceries changes from Nov 25, 2026 on\. Every month before/),
    ).toBeInTheDocument();
  });

  it("ends a budget with the month its last day is in, and a fund by the day it is needed", async () => {
    const { writes, dialog } = await edit({
      amountRule: "sinking_fund",
      rollover: true,
      targetAmount: "90",
      targetDate: "2027-01-01",
    });
    const needed = dialog.getByLabelText(/^Needed by/);
    expect(needed).toHaveValue("2026-12-25");
    fireEvent.change(needed, { target: { value: "2027-02-01" } });
    fireEvent.change(dialog.getByLabelText(/^Ends after/), { target: { value: "2027-02-25" } });
    fireEvent.change(dialog.getByLabelText(/^Change it from/), { target: { value: "" } });
    press("Save budget");
    await waitFor(() => expect(writes).toHaveLength(1));
    expect(writes[0]!.body).toEqual({
      activeTo: "2027-03-01",
      targetAmount: "90.00",
      targetDate: "2027-01-25",
      expectedVersion: 4,
    });
  });

  it("gives a fund an end without cutting it in two", async () => {
    const { writes, dialog } = await edit({
      amountRule: "sinking_fund",
      rollover: true,
      targetAmount: "90",
      targetDate: "2027-01-01",
    });
    fireEvent.change(dialog.getByLabelText(/^Ends after/), { target: { value: "2027-02-24" } });
    press("Save budget");
    await waitFor(() => expect(writes).toHaveLength(1));
    expect(writes[0]!.body).toEqual({ activeTo: "2027-02-01", expectedVersion: 4 });
  });

  it("offers the month that has begun a week before the calendar's does", async () => {
    vi.setSystemTime(new Date("2026-11-26T15:00:00Z"));
    const { writes, dialog } = await edit();
    const from = dialog.getByLabelText(/^Change it from/);
    expect(within(from).getAllByRole("option")[0]).toHaveTextContent("Nov 25, 2026 on");
    fireEvent.change(dialog.getByLabelText(/^Amount/), { target: { value: "450.00" } });
    press("Save budget");
    await waitFor(() => expect(writes).toHaveLength(1));
    expect(writes[0]!.body).toMatchObject({ appliesFrom: "2026-12-01" });
  });

  it("is not told that somebody else made the change it made itself", async () => {
    // Saved, and the answer to it was lost, so what is read back is this
    // change: the same months, by the days a form shows for them.
    const fund = { amountRule: "sinking_fund", rollover: true, targetAmount: "90" } as const;
    const writes = serve({
      ...some,
      monthStarts: [{ firstMonth: "2020-01-01", day: 10 }],
      plans: [plan({ ...fund, targetDate: "2027-01-01" })],
      now: () => plan({ ...fund, activeTo: "2027-02-01", targetDate: "2027-02-01", version: 5 }),
      write: () =>
        Response.json(
          { error: { code: "STALE_VERSION", message: "Changed.", details: {} } },
          { status: 409 },
        ),
    });
    await screen.findByRole("button", { name: /Actions for Groceries, / });
    press(/Actions for Groceries, /);
    press("Edit");
    const dialog = within(await screen.findByRole("dialog", { name: "Budget for Groceries" }));
    const type = (label: RegExp, value: string) =>
      fireEvent.change(dialog.getByLabelText(label), { target: { value } });
    type(/^Change it from/, "");
    type(/^Ends after/, "2027-02-28");
    type(/^Needed by/, "2027-03-05");
    press("Save budget");
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(writes).toHaveLength(1);
  });

  it("saves an amount over an end somebody else moved, which it says nothing about", async () => {
    const writes = serve({
      ...some,
      monthStarts: [{ firstMonth: "2020-01-01", day: 10 }],
      plans: [plan({ activeTo: "2027-02-01" })],
      now: () => plan({ activeTo: "2027-06-01", version: 5 }),
      write: ({ body }) =>
        body.expectedVersion === 5
          ? Response.json({ ...plan(), ...body })
          : Response.json(
              { error: { code: "STALE_VERSION", message: "Changed.", details: {} } },
              { status: 409 },
            ),
    });
    await screen.findByRole("button", { name: /Actions for Groceries, / });
    press(/Actions for Groceries, /);
    press("Edit");
    const dialog = within(await screen.findByRole("dialog", { name: "Budget for Groceries" }));
    fireEvent.change(dialog.getByLabelText(/^Change it from/), { target: { value: "" } });
    fireEvent.change(dialog.getByLabelText(/^Amount/), { target: { value: "450.00" } });
    press("Save budget");
    await waitFor(() =>
      expect(writes.map(({ body }) => body)).toEqual([
        { amount: "450.00", expectedVersion: 4 },
        { amount: "450.00", expectedVersion: 5 },
      ]),
    );
  });

  it("asks whether an amount is for one month or from its first day on", async () => {
    const writes = serve({ ...some, entries: [entry("2026-12-01", "550")] });
    press("Set amount", await rowOf("Groceries", "Oct 25 – Nov 24, 2026"));
    const dialog = within(screen.getByRole("dialog", { name: "Groceries, Oct 25 – Nov 24, 2026" }));
    expect(dialog.getByRole("radio", { name: `Only ${november}` })).toBeChecked();
    fireEvent.click(dialog.getByRole("radio", { name: "From Oct 25, 2026 on" }));
    expect(dialog.getByText(/^The month of Nov 25 – Dec 24, 2026 keeps/)).toBeInTheDocument();
    fireEvent.change(dialog.getByLabelText(/^Amount/), { target: { value: "425.00" } });
    press("Save amount", dialog);
    await waitFor(() => expect(writes).toHaveLength(1));
    expect(writes[0]!.body).toMatchObject({ appliesFrom: "2026-11-01" });
    expect(
      await screen.findByText("Groceries is $425.00 every month from Oct 25, 2026 on."),
    ).toBeInTheDocument();
  });

  it("offers no change from a month that is over, a week before the calendar's is", async () => {
    vi.setSystemTime(new Date("2026-11-26T15:00:00Z"));
    serve(some);
    press("Set amount", await rowOf("Groceries", "Oct 25 – Nov 24, 2026"));
    const dialog = within(screen.getByRole("dialog", { name: "Groceries, Oct 25 – Nov 24, 2026" }));
    expect(dialog.queryByRole("radio")).toBeNull();
  });

  it("moves an amount for the month of the row it was started from", async () => {
    const read: (string | null)[] = [];
    const writes = serve({
      ...some,
      movesAsked: (query) => read.push(query.get("start")),
      write: () => Response.json(moved(), { status: 201 }),
    });
    press("Move some to another budget", await rowOf("Groceries", "Oct 25 – Nov 24, 2026"));
    const dialog = within(screen.getByRole("dialog", { name: `Move an amount in ${november}` }));
    fireEvent.change(dialog.getByLabelText(/^Give it to/), {
      target: { value: `category:${dining}` },
    });
    fireEvent.change(dialog.getByLabelText(/^Amount/), { target: { value: "50.00" } });
    press("Move amount", dialog);
    await waitFor(() => expect(writes).toHaveLength(1));
    expect(writes[0]!.body).toMatchObject({ periodStart: "2026-11-01" });
    expect(
      await screen.findByText(new RegExp(`moved from Groceries to Dining for ${november}\\.`)),
    ).toBeInTheDocument();
    // The moves under the report begin where the first of its months does.
    expect(read.at(-1)).toBe("2026-09-25");
  });

  it("names the amounts kept, and a move, by their days", async () => {
    serve({
      ...some,
      entries: [entry("2026-12-01", "550")],
      moves: [moved()],
      write: () => Response.json(moved({ movedBack: true })),
    });
    const list = within(
      await screen.findByRole("table", { name: "Amounts moved from one budget to another" }),
    );
    press("Move it back: $50.00 from Dining to Groceries, Oct 25 – Nov 24, 2026", list);
    expect(
      await screen.findByText(`$50.00 moved back from Dining to Groceries for ${november}.`),
    ).toBeInTheDocument();
    press("Move some to another budget", await rowOf("Groceries", "Oct 25 – Nov 24, 2026"));
    const dialog = within(screen.getByRole("dialog", { name: `Move an amount in ${november}` }));
    press("Cancel", dialog);
    press(/Actions for Groceries, /);
    press("Edit");
    expect(
      await screen.findByText(
        "The month of Nov 25 – Dec 24, 2026 keeps the amount set for it alone, $550.00.",
      ),
    ).toBeInTheDocument();
  });

  it("says how far a fund has got, and by which days it is needed", async () => {
    const goal = {
      targetAmount: "600",
      dueDate: "2027-01-28",
      repeatMonths: null,
      nextDueDate: null,
      saved: "100",
      periodsLeft: 3,
      perPeriod: "150",
      paid: null,
      previous: null,
    };
    const rows = [row({ categoryId: groceries, category: "Groceries", limit: "100", goal })];
    serve({
      ...some,
      report: reportOf(period("2026-11-01", "2026-11-24", { start: "2026-10-25", rows })),
    });
    expect(
      await screen.findByText(/reaches it by the month of Jan 25 – Feb 24, 2027\./),
    ).toBeInTheDocument();
  });

  it("says when each standing budget runs, and the months set by hand", async () => {
    serve({
      ...some,
      plans: [
        plan(),
        plan({ id: "b", targetName: "Dining", activeTo: "2026-12-01" }),
        plan({ id: "c", targetName: "Gym", activeFrom: "2026-12-01", activeTo: "2026-12-01" }),
        plan({
          id: "d",
          targetName: "Trip",
          amountRule: "sinking_fund",
          rollover: true,
          targetAmount: "90",
          targetDate: "2027-02-01",
        }),
      ],
      entries: [entry("2026-12-01", "550")],
    });
    await screen.findByRole("button", {
      name: /^Actions for Gym, .* Nov 25 – Dec 24, 2026 only$/,
    });
    screen.getByRole("button", {
      name: "Remove the override for Groceries in Nov 25 – Dec 24, 2026, USD",
    });
    const text = (region: string) =>
      screen.getByRole("region", { name: region }).textContent!.replaceAll("\u00a0", " ");
    expect(text("Standing budgets")).toContain("Dec 25, 2025 onward");
    expect(text("Standing budgets")).toContain("Dec 25, 2025 to Dec 24, 2026");
    expect(text("Standing budgets")).toContain("Nov 25 – Dec 24, 2026 only");
    expect(text("Standing budgets")).toContain("Saving $90.00 by Jan 25 – Feb 24, 2027");
    expect(text("Amounts set for one period")).toContain("Nov 25 – Dec 24, 2026");
  });
});

describe("what is still to come", () => {
  const some = { datedEntries: 0, occurrences: 1 };
  const scheduled: ScheduledSpending = {
    periodUnit: "month",
    periodStart: "2026-11-01",
    start: "2026-11-01",
    end: "2026-11-30",
    from: "2026-11-20",
    categories: [
      { categoryId: groceries, category: "Groceries", currency: "USD", amount: "90", ...some },
      { categoryId: gym, category: "Gym", currency: "USD", amount: "25", ...some },
    ],
    groups: [],
    withoutAmount: [
      { recurrenceId: "water", name: "Water bill", date: "2026-11-24" },
      { recurrenceId: "water", name: "Water bill", date: "2026-11-29" },
    ],
  };

  it("is beside what is left of the month under way, and changes no figure", async () => {
    serve({ scheduled });
    const words = await screen.findAllByText(
      /^\$210\.00 left, \$90\.00 still to come, \$120\.00 after that\.$/,
      { selector: "p" },
    );
    // Once, on November: October is over and nothing in it is still to come.
    expect(words).toHaveLength(1);
    // On a line of its own under the figures, and named for them, because a
    // screen reader comes to it as a row by itself.
    const line = words[0]!.closest("tr")!;
    expect(line).toHaveTextContent(/^Groceries: \$210\.00 left/);
    const cells = [...line.previousElementSibling!.querySelectorAll("td")].map((one) =>
      one.textContent?.trim(),
    );
    expect(cells.slice(0, 3)).toEqual(["$400.00", "$190.00", "$210.00"]);
    expect(line.previousElementSibling!.querySelector("th")).toHaveTextContent("Groceries");
    expect(line.querySelector("td")!.colSpan).toBe(
      line.previousElementSibling!.querySelectorAll("th, td").length,
    );
  });

  it("says it has not happened, and names what has no row and what says no amount", async () => {
    serve({ scheduled });
    const note = await screen.findByText(/None of it has happened, so it is in no figure here/);
    expect(note).toHaveTextContent("With no budget and nothing spent yet: Gym, $25.00.");
    expect(note).toHaveTextContent(
      "These say no amount, so they are left out: Water bill, due Nov 24, 2026. Give them one.",
    );
  });

  it("is not set against what was left of a range that stopped before today", async () => {
    serve({ scheduled, report: { ...twoMonths, asOf: "2026-11-10" } });
    await screen.findByRole("heading", { name: /November 2026/ });
    await waitFor(() => expect(screen.queryByText(/still to come/)).toBeNull());
  });
});
