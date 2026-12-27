// @vitest-environment jsdom

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AccountStatement, Report, ReportEntries } from "../src/client/api.js";
import ReportsPage from "../src/client/pages/ReportsPage.js";
import { BrowserRouter, Route, Routes } from "../src/client/router.js";
import { TimezoneProvider } from "../src/client/timezone.js";
import { savedReportViews } from "../src/shared/domain.js";

/**
 * What the reports gained in 0.2.3: a set of accounts, the year before in
 * columns of its own, the entries behind a figure, a file of what is on
 * screen, a year summary and an account statement.
 */
const CHECKING = "11111111-1111-4111-8111-111111111111";
const SAVINGS = "22222222-2222-4222-8222-222222222222";
const RENT = "33333333-3333-4333-8333-333333333333";
const accounts = [
  { id: CHECKING, name: "Checking", currency: "USD", archivedAt: null },
  { id: SAVINGS, name: "Savings", currency: "USD", archivedAt: "2026-02-01T00:00:00.000Z" },
];

const row = (key: string, label: string, kind: string, total: string, previousTotal: string) => ({
  key,
  label,
  kind,
  archived: false,
  values: [total],
  total,
  previousValues: [previousTotal],
  previousTotal,
});

function reportFor(name: string, compared: boolean): Report {
  const rows =
    name === "trial-balance"
      ? [
          row(CHECKING, "Checking", "checking", "10.00", "0"),
          row("transfers", "Transfers with other accounts", "transfers", "-10.00", "0"),
        ]
      : [
          row(`expense:${RENT}`, "Rent", "expense", "900.00", "800.00"),
          row(
            name === "tags" ? "expense:untagged" : "expense:uncategorized",
            "Uncategorized",
            "expense",
            "5.00",
            "0",
          ),
          row("income:pay", "Pay", "income", "2000.00", "1500.00"),
        ];
  return {
    report: name as Report["report"],
    range: { start: "2026-01-01", end: "2026-03-31" },
    asOf: "2026-03-31",
    bucket: "none",
    accumulation: name === "trial-balance" ? "historical" : "change",
    includesArchived: false,
    buckets: [{ start: "2026-01-01", end: "2026-03-31" }],
    ...(compared ? { previousBuckets: [{ start: "2025-01-01", end: "2025-03-31" }] } : {}),
    currencies: [
      {
        currency: "USD",
        rows,
        totals: name === "tags" ? [] : ["2905.00"],
        ...(compared ? { previousTotals: ["2300.00"] } : {}),
      },
    ],
  };
}

const entries: ReportEntries = {
  report: "categories",
  range: { start: "2026-01-01", end: "2026-03-31" },
  asOf: "2026-03-31",
  includesArchived: false,
  entries: [
    {
      transactionId: "t1",
      legId: null,
      date: "2026-01-02",
      payee: "Landlord",
      description: "January",
      accountId: CHECKING,
      accountName: "Checking",
      row: `expense:${RENT}`,
      rowLabel: "Rent",
      currency: "USD",
      amount: "900.00",
    },
  ],
};

const statement: AccountStatement = {
  accountId: CHECKING,
  accountName: "Checking",
  type: "checking",
  currency: "USD",
  archivedAt: null,
  range: { start: "2026-01-01", end: "2026-01-31" },
  asOf: "2026-01-31",
  openingBalance: "100.00",
  openedWith: "0",
  moneyIn: "50.00",
  moneyOut: "30.00",
  closedOut: "0",
  closingBalance: "120.00",
  entries: [
    {
      transactionId: "t1",
      origin: "transaction",
      date: "2026-01-05",
      payee: "Employer",
      description: null,
      categories: [],
      otherAccount: null,
      partAccounts: [],
      amount: "50.00",
      balance: "150.00",
    },
    {
      transactionId: "t2",
      origin: "transaction",
      date: "2026-01-09",
      payee: "Transfer",
      description: null,
      categories: [],
      otherAccount: "Savings",
      partAccounts: [],
      amount: "-30.00",
      balance: "120.00",
    },
  ],
};

const tags = [
  { id: RENT, name: "Flat", version: 1 },
  { id: SAVINGS, name: "Work", version: 1 },
];
let entriesReply: () => Response = () => Response.json(entries);
let accountsReply: () => Response = () => Response.json(accounts);

function open(path: string) {
  window.history.replaceState(null, "", path);
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(String(input), window.location.origin);
      const [, report, behind] =
        /^\/api\/v1\/reports\/([\w-]+)(\/entries)?$/.exec(url.pathname) ?? [];
      if (behind) return entriesReply();
      if (report) return Response.json(reportFor(report, url.searchParams.has("compare")));
      if (url.pathname.endsWith("/statement")) return Response.json(statement);
      if (url.pathname === "/api/v1/accounts") return accountsReply();
      if (url.pathname === "/api/v1/tags") return Response.json({ items: tags, nextCursor: null });
      if (url.pathname === "/api/v1/saved-filters")
        return Response.json({ items: [], nextCursor: null });
      throw new Error(`Nothing answers ${url.pathname}`);
    }),
  );
  render(
    <QueryClientProvider
      client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
    >
      <TimezoneProvider timezone="UTC">
        <BrowserRouter>
          <Routes>
            <Route path="/reports/:report" element={<ReportsPage />} />
          </Routes>
        </BrowserRouter>
      </TimezoneProvider>
    </QueryClientProvider>,
  );
}
const asked = (path: string) =>
  (globalThis.fetch as ReturnType<typeof vi.fn>).mock.calls
    .map(([input]) => new URL(String(input), window.location.origin))
    .filter((url) => url.pathname === path)
    .map((url) => Object.fromEntries(url.searchParams));

/** An item in the menu at the end of one row. */
const press = (row: string, item: string) => {
  const line = screen.getByRole("rowheader", { name: row }).closest("tr")!;
  fireEvent.click(within(line).getByRole("button", { name: item }));
};

/** The text of the file the page hands over, and the name it is given. */
async function downloaded(press: () => void) {
  let file: Blob | undefined;
  let name = "";
  URL.createObjectURL = vi.fn((blob: Blob) => {
    file = blob;
    return "blob:report";
  });
  URL.revokeObjectURL = vi.fn();
  vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (
    this: HTMLAnchorElement,
  ) {
    name = this.download;
  });
  press();
  return { name, text: await file!.text() };
}

afterEach(() => {
  cleanup();
  entriesReply = () => Response.json(entries);
  accountsReply = () => Response.json(accounts);
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  window.history.replaceState(null, "", "/");
});

describe("a report on some of the accounts", () => {
  it("asks for the accounts in the address, and says which there are", async () => {
    open(`/reports/categories?preset=all-time&accounts=${CHECKING},${SAVINGS}`);
    await screen.findByRole("rowheader", { name: "Rent (expense)" });
    expect(asked("/api/v1/reports/categories")).toEqual([{ accountIds: `${CHECKING},${SAVINGS}` }]);
    await waitFor(() =>
      expect(screen.getByRole("button", { name: /^Filter by account/ })).toHaveTextContent(
        "2 accounts",
      ),
    );
  });

  it("keeps the choice in the address, so every report and the entries behind them share it", async () => {
    open("/reports/categories?preset=all-time");
    await screen.findByRole("rowheader", { name: "Rent (expense)" });
    fireEvent.click(screen.getByRole("button", { name: /^Filter by account/ }));
    fireEvent.click(await screen.findByRole("checkbox", { name: "Checking" }));
    await waitFor(() =>
      expect(new URLSearchParams(window.location.search).get("accounts")).toBe(CHECKING),
    );
    for (const link of within(screen.getByRole("navigation", { name: "Reports" })).getAllByRole(
      "link",
    )) {
      expect(new URL(link.getAttribute("href")!, "http://x").searchParams.get("accounts")).toBe(
        CHECKING,
      );
    }
    // The category's own page reads the same key, so what it lists is what the
    // figure counted.
    expect(await screen.findByRole("link", { name: "Rent" })).toHaveAttribute(
      "href",
      expect.stringContaining(`accounts=${CHECKING}`),
    );
  });

  it("offers every report the server has, and the two pages beside them", async () => {
    open("/reports/categories");
    const tabs = within(await screen.findByRole("navigation", { name: "Reports" }));
    expect(tabs.getAllByRole("link").map((link) => link.getAttribute("href"))).toEqual(
      savedReportViews.map((view) => `/reports/${view}`),
    );
  });

  it("says what the row for the accounts left out is, and links it nowhere", async () => {
    open(`/reports/trial-balance?accounts=${CHECKING}`);
    expect(
      await screen.findByRole("rowheader", { name: "Transfers with other accounts" }),
    ).toBeInTheDocument();
    expect(screen.queryByRole("link", { name: "Transfers with other accounts" })).toBeNull();
    expect(screen.getByRole("link", { name: "Checking" })).toBeInTheDocument();
    expect(screen.getByText(/the total still comes to zero/)).toBeInTheDocument();
  });

  it("narrows to a tag the reports whose figures are entries, and offers it on no other", async () => {
    open("/reports/categories?preset=all-time");
    await screen.findByRole("rowheader", { name: "Rent (expense)" });
    fireEvent.click(await screen.findByRole("button", { name: /^Filter by tag/ }));
    fireEvent.click(screen.getByRole("checkbox", { name: "Work" }));
    await waitFor(() =>
      expect(asked("/api/v1/reports/categories").at(-1)).toEqual({ tagIds: SAVINGS }),
    );
    cleanup();

    open(`/reports/trial-balance?preset=all-time&tags=${SAVINGS}`);
    await screen.findByRole("rowheader", { name: "Checking" });
    await screen.findByRole("button", { name: /^Filter by account/ });
    expect(screen.queryByRole("button", { name: /^Filter by tag/ })).toBeNull();
    expect(asked("/api/v1/reports/trial-balance")).toEqual([{}]);
  });

  /**
   * Narrowed to another tag, a tag's figure is what carries both, and nothing a
   * page can be asked for lists that.
   */
  it("links a tag to its page where that lists what the figure counted", async () => {
    open("/reports/tags?preset=all-time");
    const pageOf = async () =>
      within(await screen.findByRole("rowheader", { name: "Rent (expense)" })).queryByRole("link");
    expect(await pageOf()).toHaveAttribute("href", expect.stringContaining(`/tags/${RENT}?`));
    expect(screen.queryByRole("link", { name: "Uncategorized" })).toBeNull();
    cleanup();
    open(`/reports/tags?preset=all-time&tags=${RENT},${SAVINGS}`);
    expect(await pageOf()).not.toBeNull();
    cleanup();
    open(`/reports/tags?preset=all-time&tags=${SAVINGS}`);
    expect(await pageOf()).toBeNull();
  });

  it.each(["categories", "year-summary"])(
    "opens the entries nobody has filed from their row on %s",
    async (report) => {
      open(`/reports/${report}?preset=last-year&accounts=${SAVINGS}`);
      const row = await screen.findByRole("rowheader", { name: /^Uncategorized/ });
      expect(within(row).getByRole("link")).toHaveAttribute(
        "href",
        `/transactions?preset=last-year&accounts=${SAVINGS}&type=withdrawal&uncategorized=1`,
      );
    },
  );

  it("draws no total under tags, and says why", async () => {
    open("/reports/tags");
    await screen.findByRole("rowheader", { name: "Rent (expense)" });
    expect(document.querySelector("tfoot")).toBeNull();
    expect(screen.getByText(/An entry with two tags is counted under both/)).toBeInTheDocument();
  });

  it("does not send tags to a report about balances, which would refuse them", async () => {
    open("/reports/trial-balance?preset=all-time&tags=t1");
    await screen.findByRole("rowheader", { name: "Checking" });
    expect(asked("/api/v1/reports/trial-balance")).toEqual([{}]);
    cleanup();
    open("/reports/categories?preset=all-time&tags=t1");
    await screen.findByRole("rowheader", { name: "Rent (expense)" });
    expect(asked("/api/v1/reports/categories")).toEqual([{ tagIds: "t1" }]);
  });
});

describe("the year before", () => {
  it("is a column of its own beside each column, and not another line of text in one", async () => {
    open("/reports/categories?preset=all-time");
    await screen.findByRole("rowheader", { name: "Rent (expense)" });
    expect(screen.getAllByRole("columnheader")).toHaveLength(4);
    fireEvent.click(screen.getByRole("checkbox", { name: "Compare with the year before" }));
    await waitFor(() => expect(screen.getAllByRole("columnheader")).toHaveLength(6));
    expect(
      screen
        .getAllByRole("columnheader")
        .slice(1, 5)
        .map((cell) => cell.textContent),
    ).toEqual([
      "Jan 1, 2026 – Mar 31, 2026",
      "Jan 1, 2025 – Mar 31, 2025 (year before)",
      "Total",
      "Total (year before)",
    ]);
    const rent = screen.getByRole("rowheader", { name: "Rent (expense)" }).closest("tr")!;
    expect(
      within(rent)
        .getAllByRole("cell")
        .slice(0, 4)
        .map((cell) => cell.textContent),
    ).toEqual(["$900.00", "$800.00", "$900.00", "$800.00"]);
    expect(new URLSearchParams(window.location.search).get("compare")).toBe("1");
  });

  it("is withheld by week with the reason, and never sent", async () => {
    open("/reports/categories?preset=all-time&bucket=week&compare=1");
    await screen.findByRole("rowheader", { name: "Rent (expense)" });
    const box = screen.getByRole("checkbox", { name: /Compare with the year before/ });
    expect(box).toBeDisabled();
    expect(box).not.toBeChecked();
    expect(box).toHaveAccessibleDescription(/not by week/);
    expect(asked("/api/v1/reports/categories")).toEqual([{ bucket: "week" }]);
  });
});

describe("the entries behind a figure", () => {
  it("are asked for by the row, narrowed as the report is", async () => {
    open(`/reports/categories?preset=all-time&accounts=${CHECKING}`);
    await screen.findByRole("rowheader", { name: "Rent (expense)" });
    press("Rent (expense)", "Show entries");
    const dialog = await screen.findByRole("dialog", { name: "Entries behind Rent" });
    expect(await within(dialog).findByRole("rowheader", { name: /Landlord/ })).toBeInTheDocument();
    expect(dialog).toHaveTextContent("They add up to $900.00, the figure on the report.");
    expect(asked("/api/v1/reports/categories/entries")).toEqual([
      { accountIds: CHECKING, row: `expense:${RENT}`, currency: "USD" },
    ]);
  });

  it("say so when there are more than will be listed", async () => {
    entriesReply = () =>
      Response.json(
        {
          error: {
            code: "VALIDATION_ERROR",
            message: "There are 10,001 entries behind that. Ask for a shorter range.",
          },
        },
        { status: 422 },
      );
    open("/reports/categories");
    await screen.findByRole("rowheader", { name: "Rent (expense)" });
    press("Rent (expense)", "Show entries");
    expect(await screen.findByText(/Ask for a shorter range/)).toBeInTheDocument();
  });
});

describe("downloading a report", () => {
  it("hands over what is on screen, without the category left out of it", async () => {
    open("/reports/categories");
    await screen.findByRole("rowheader", { name: "Rent (expense)" });
    press("Rent (expense)", "Exclude from this view");
    const { name, text } = await downloaded(() =>
      fireEvent.click(screen.getByRole("button", { name: "Download CSV" })),
    );
    expect(name).toBe("categories-2026-03-31.csv");
    const lines = text.split("\r\n");
    const drawn = [...document.querySelectorAll("tbody tr, tfoot tr")].map(
      (line) => line.querySelector("th")!.textContent,
    );
    expect(drawn).toEqual([
      "Uncategorized (expense)",
      "Pay (income)",
      "Total income",
      "Total spending",
    ]);
    expect(lines.slice(1).map((line) => line.split(",")[1])).toEqual(drawn);
    expect(lines.slice(-2)).toEqual(["USD,Total income,2000,2000", "USD,Total spending,5,5"]);
  });
});

describe("the year summary", () => {
  it("sets income over spending with what is left, and says it is not tax advice", async () => {
    open("/reports/year-summary?preset=custom&start=2025-04-06&end=2026-04-05");
    await screen.findByRole("rowheader", { name: "Rent" });
    expect(asked("/api/v1/reports/categories")).toEqual([
      { start: "2025-04-06", end: "2026-04-05", bucket: "none" },
    ]);
    const names = [...document.querySelectorAll("tbody th, tfoot th")].map(
      (cell) => cell.textContent,
    );
    expect(names).toEqual([
      "Income",
      "Pay",
      "Total income",
      "Spending",
      "Rent",
      "Uncategorized",
      "Total spending",
      "Income less spending",
    ]);
    const left = screen.getByRole("rowheader", { name: "Income less spending" }).closest("tr")!;
    expect(within(left).getByRole("cell")).toHaveTextContent("$1,095.00");
    expect(screen.getByText(/This isn’t tax advice/)).toBeInTheDocument();
    expect(asked("/api/v1/reports/categories/entries")).toEqual([]);
  });

  it("lists the entries behind every figure when asked, on the page and in the file", async () => {
    open("/reports/year-summary?preset=all-time");
    await screen.findByRole("rowheader", { name: "Rent" });
    fireEvent.click(screen.getByRole("checkbox", { name: "List the entries behind each figure" }));
    expect(
      await screen.findByRole("rowheader", { name: /Landlord\s*January/ }),
    ).toBeInTheDocument();
    // Every row's, in one request, because the page lists every row's.
    expect(asked("/api/v1/reports/categories/entries")).toEqual([{}]);
    const { text } = await downloaded(() =>
      fireEvent.click(screen.getByRole("button", { name: "Download CSV" })),
    );
    expect(text).toContain("USD,Spending,Rent,2026-01-02,Landlord,January,Checking,900.00");
  });

  /** The bars that chose them are not printed, and on paper two accounts look like all of them. */
  it("says in words which accounts it is about", async () => {
    open(`/reports/year-summary?accounts=${CHECKING},${SAVINGS}`);
    expect(
      await screen.findByText(/Only these accounts are counted: Checking, Savings\./),
    ).toBeInTheDocument();
    cleanup();
    open("/reports/year-summary");
    await screen.findByText(/This isn’t tax advice/);
    expect(screen.queryByText(/Only these accounts/)).toBeNull();
  });

  it("names the tags it is narrowed to, because the bar that shows them is not printed", async () => {
    open(`/reports/year-summary?tags=${RENT},${SAVINGS}`);
    expect(
      await screen.findByText(/Only entries with any of these tags are counted: Flat, Work\./),
    ).toBeInTheDocument();
  });

  it("will not print before it can name the accounts it counts", async () => {
    let arrive: (reply: Response) => void = () => undefined;
    accountsReply = () => new Promise<Response>((resolve) => (arrive = resolve)) as never;
    open(`/reports/year-summary?accounts=${CHECKING}`);
    await screen.findByRole("rowheader", { name: "Rent" });
    expect(screen.getByRole("button", { name: "Print" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Download CSV" })).toBeDisabled();
    arrive(Response.json(accounts));
    await waitFor(() => expect(screen.getByRole("button", { name: "Print" })).toBeEnabled());
    expect(screen.getByText(/Only these accounts are counted: Checking\./)).toBeInTheDocument();
  });

  /** Paper without them looks just like paper nobody asked to have them on. */
  it("will not print or download while the entries are on their way", async () => {
    let arrive: (reply: Response) => void = () => undefined;
    entriesReply = () => new Promise<Response>((resolve) => (arrive = resolve)) as never;
    open("/reports/year-summary");
    await screen.findByRole("rowheader", { name: "Rent" });
    expect(screen.getByRole("button", { name: "Print" })).toBeEnabled();
    fireEvent.click(screen.getByRole("checkbox", { name: "List the entries behind each figure" }));
    await screen.findByText("Loading the entries…");
    expect(screen.getByRole("button", { name: "Print" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Download CSV" })).toBeDisabled();
    arrive(Response.json(entries));
    await waitFor(() => expect(screen.getByRole("button", { name: "Print" })).toBeEnabled());
  });
});

describe("an account statement", () => {
  it("asks which account when the address names none, or several", async () => {
    open(`/reports/account-statement?accounts=${CHECKING},${SAVINGS}`);
    expect(
      await screen.findByRole("heading", { level: 2, name: "Choose an account" }),
    ).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Print" })).toBeDisabled();
    expect(asked(`/api/v1/accounts/${CHECKING}/statement`)).toEqual([]);
  });

  it("opens and closes with the balances, and says one after every entry", async () => {
    open("/reports/account-statement?preset=custom&start=2026-01-01&end=2026-01-31");
    fireEvent.change(await screen.findByLabelText("Account on the statement"), {
      target: { value: "" },
    });
    await screen.findByRole("option", { name: "Savings (archived)" });
    fireEvent.change(screen.getByLabelText("Account on the statement"), {
      target: { value: CHECKING },
    });
    expect(await screen.findByRole("heading", { name: "Checking" })).toBeInTheDocument();
    expect(asked(`/api/v1/accounts/${CHECKING}/statement`)).toEqual([
      { start: "2026-01-01", end: "2026-01-31" },
    ]);
    const sums = [...document.querySelectorAll(".statement-sums > div")].map((sum) => [
      sum.querySelector("dt")!.textContent,
      sum.querySelector("dd")!.textContent,
    ]);
    expect(sums).toEqual([
      ["Opening balance", "$100.00"],
      ["Money in", "$50.00"],
      ["Money out", "$30.00"],
      ["Closing balance", "$120.00"],
    ]);
    const lines = screen.getAllByRole("row").map((line) => line.textContent);
    expect(lines.slice(1)).toEqual([
      "EmployerJan 5, 2026Uncategorized$50.00$150.00",
      "TransferJan 9, 2026To Savings-$30.00$120.00",
    ]);
    expect(screen.getByText("Jan 1, 2026 to Jan 31, 2026, in USD")).toBeInTheDocument();
  });
});
