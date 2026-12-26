// @vitest-environment jsdom

import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Account, CsvPreview } from "../src/client/api.js";
import ImportPage from "../src/client/pages/ImportPage.js";
import { BrowserRouter } from "../src/client/router.js";
import {
  csvStatusValues,
  findCsvTable,
  readCsvLayout,
  suggestCsvLayout,
} from "../src/server/csv-layout.js";
import { readCsv } from "../src/server/csv-worker.js";
import type { CsvMapping, CsvRememberedLayout } from "../src/shared/csv.js";

const account = (id: string, name: string): Account => ({
  id,
  name,
  type: "checking",
  currency: "USD",
  openingDate: "2026-01-01",
  openingBalance: "0",
  version: 1,
  balance: "0",
  balancePresentation: { label: "Balance", amount: "0" },
});
const checking = account("11111111-1111-4111-8111-111111111111", "Checking");
const card = account("22222222-2222-4222-8222-222222222222", "Card");
const savings = account("33333333-3333-4333-8333-333333333333", "Savings");

type Body = Record<string, unknown> & { mapping?: Partial<CsvMapping> };

/** The preview the server would give, worked out by the functions that work it out there. */
function previewOf(file: string, asked?: Partial<CsvMapping>): CsvPreview {
  const { csv, delimiter, linesAbove } = findCsvTable(file);
  const { headers, rows, ...parsed } = readCsv({ csv, delimiter, maxRows: 100 });
  const { program, mapping: suggested, feeColumn } = suggestCsvLayout(headers, rows);
  const mapping = asked ?? suggested;
  return {
    delimiter: parsed.delimiter,
    headers,
    rows,
    errors: [],
    simpleBalanceExport: false,
    suggestedMapping: suggested,
    linesAbove,
    program: program && { id: program.id, name: program.name, leavesOut: program.leavesOut },
    readsItself: program?.id === "firefly",
    ...readCsvLayout(rows, mapping),
    statusValues: mapping.status ? csvStatusValues(rows, mapping.status, mapping.statusMoved) : [],
    feeColumn,
    remembered: [],
    accountColumn: null,
    accounts: [],
    rowsWithoutAccount: 0,
  };
}

function open(
  file: string,
  {
    accounts = [checking],
    remembered = [],
    result = {},
    refuse,
  }: {
    accounts?: Account[];
    remembered?: CsvRememberedLayout[];
    result?: Record<string, unknown>;
    /** How every reading after the first is refused, until it is cleared. */
    refuse?: { status: number; code: string };
  } = {},
) {
  const answering = { refuse };
  const sent: { previews: Body[]; stages: Body[] } = { previews: [], stages: [] };
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const { pathname } = new URL(String(input), window.location.origin);
      const body = init?.body ? (JSON.parse(String(init.body)) as Body) : {};
      if (pathname === "/api/v1/accounts") return Response.json(accounts);
      if (pathname === "/api/v1/categories") return Response.json([]);
      if (pathname === "/api/v1/csv/preview") {
        sent.previews.push(body);
        if (answering.refuse && body.mapping) {
          const { status, code } = answering.refuse;
          return Response.json({ error: { code, message: "Refused." } }, { status });
        }
        return Response.json({ ...previewOf(String(body.csv), body.mapping), remembered });
      }
      if (pathname === "/api/v1/csv/stage") {
        sent.stages.push(body);
        return Response.json({
          rowCount: 1,
          validCount: 1,
          invalidCount: 0,
          sample: [],
          referenceResolution: { categories: [], payees: [] },
          ...result,
        });
      }
      return new Response("Not found", { status: 404 });
    }),
  );
  const { container } = render(
    <QueryClientProvider
      client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
    >
      <BrowserRouter>
        <ImportPage defaultCurrency="USD" />
      </BrowserRouter>
    </QueryClientProvider>,
  );
  const choose = async () => {
    await screen.findByRole("heading", { name: "Choose a file" });
    const chosen = new File([file], "bank.csv", { type: "text/csv" });
    Object.defineProperty(chosen, "arrayBuffer", {
      value: async () => new TextEncoder().encode(file).buffer,
    });
    fireEvent.change(container.querySelector('input[type="file"]')!, {
      target: { files: [chosen] },
    });
    await screen.findByText(/^Detected a/);
  };
  return { sent, choose, answering };
}

const lines = (...rows: string[]) => rows.join("\n");
const pick = (label: string, value: string) =>
  fireEvent.change(screen.getByLabelText(label), { target: { value } });
const dryRun = () => screen.getByRole("button", { name: "Dry run" });
const run = async () => {
  await waitFor(() => expect(dryRun()).not.toHaveAttribute("aria-disabled"));
  fireEvent.click(dryRun());
};

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("how a file's dates and amounts are read", () => {
  it("finds a column of tags, and reads another when it is chosen", async () => {
    const { sent, choose } = open(
      lines("Date,Payee,Amount,Tags,Labels", '2026-04-25,Shop,-1.00,"Italy, Work",Trip'),
    );
    await choose();
    expect(screen.getByLabelText("Tags")).toHaveValue("Tags");
    pick("Tags", "Labels");
    await run();
    await waitFor(() => expect(sent.stages).toHaveLength(1));
    expect(sent.stages[0]!.mapping).toMatchObject({ tags: "Labels" });
  });

  it("asks nothing when the file settles both", async () => {
    const { sent, choose } = open(lines("Date;Payee;Amount", "25/04/2026;Shop;-1.234,50"));
    await choose();
    expect(screen.queryByLabelText("Date format")).toBeNull();
    await run();
    await waitFor(() => expect(sent.stages).toHaveLength(1));
    expect(sent.stages[0]).toMatchObject({ dateFormat: "DMY", decimalSeparator: "," });
  });

  it("asks which way a date goes when it reads two, and waits for the answer", async () => {
    const { sent, choose } = open(lines("Date,Payee,Amount", "03/04/2026,Shop,-5.00"));
    await choose();
    const format = screen.getByLabelText("Date format");
    expect(format).toHaveValue("");
    expect(format).toHaveAccessibleDescription(/"03\/04\/2026" can be read more than one way/);
    expect(within(format).getAllByRole("option")).toHaveLength(3);
    expect(dryRun()).toHaveAccessibleDescription("Choose how the file writes its dates.");
    pick("Date format", "DMY");
    await run();
    await waitFor(() => expect(sent.stages[0]).toMatchObject({ dateFormat: "DMY" }));
  });

  it("asks again about another column, and forgets an answer it settles", async () => {
    const { sent, choose } = open(
      lines("Date,Settled,Payee,Amount", "03/04/2026,2026-04-05,Shop,-5.00"),
    );
    await choose();
    pick("Date format", "MDY");
    pick("Date", "Settled");
    await waitFor(() => expect(screen.queryByLabelText("Date format")).toBeNull());
    expect(sent.previews.at(-1)).toMatchObject({ mapping: { date: "Settled" } });
    await run();
    await waitFor(() => expect(sent.stages[0]).toMatchObject({ dateFormat: "YMD" }));
  });

  it("says so when nothing tells money in from money out", async () => {
    const { sent, choose } = open(lines("Date,Payee,Amount", "2026-04-03,Shop,5.00"));
    await choose();
    const way = screen.getByLabelText("An amount without a minus is");
    // Nobody has said, so neither answer is standing there already.
    expect(way).toHaveValue("");
    expect(way).toHaveAccessibleDescription(/does not say which way the money went/);
    expect(dryRun()).toHaveAccessibleDescription(
      "Say whether the amounts are money in or money out.",
    );
    pick("An amount without a minus is", "out");
    await run();
    await waitFor(() =>
      expect(sent.stages[0]).toMatchObject({ mapping: { positiveAmount: "out" } }),
    );
  });
});

describe("what a file has besides its columns", () => {
  it("shows what the bank put above the headings", async () => {
    const { choose } = open(
      lines("Account 1234", "", "Date,Payee,Amount", "2026-04-03,Shop,-5.00"),
    );
    await choose();
    const above = screen.getByRole("region", { name: /The headings are on line 3/ });
    expect(above).toHaveTextContent("Account 1234");
  });

  it("lists what a status column holds, with what moved already ticked", async () => {
    const { sent, choose } = open(
      lines(
        "Date,Payee,Amount,Status",
        "2026-04-03,Shop,-5.00,Completed",
        "2026-04-04,Shop,-6.00,Completed",
        "2026-04-05,Hotel,-90.00,Pending",
        "2026-04-06,Taxi,-9.00,Settling",
      ),
      { result: { leftOut: { notMoved: 1, openingBalances: 0, notEntries: 2 } } },
    );
    await choose();
    const box = (name: string) => screen.getByRole("checkbox", { name });
    expect(box("Completed (2 rows)")).toBeChecked();
    expect(box("Settling (1 row)")).toBeChecked();
    expect(box("Pending (1 row)")).not.toBeChecked();
    fireEvent.click(box("Settling (1 row)"));
    await waitFor(() => expect(box("Settling (1 row)")).not.toBeChecked());
    await run();
    await waitFor(() =>
      expect(sent.stages[0]).toMatchObject({
        mapping: { status: "Status", statusMoved: ["Completed"] },
      }),
    );
    expect(await screen.findByText(/1 row was left out by its status/)).toHaveTextContent(
      "2 rows were left out for having neither a date nor an amount.",
    );
  });

  it("starts a status column chosen by hand from the same reading", async () => {
    const { sent, choose } = open(
      lines(
        "Date,Payee,Amount,Progress",
        "2026-04-03,Shop,-5.00,Done",
        "2026-04-05,Hotel,-90.00,Pending",
      ),
    );
    await choose();
    const more = screen.getByRole("button", { name: "Show less usual columns" });
    expect(more).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByLabelText("Status")).toBeNull();
    fireEvent.click(more);
    pick("Status", "Progress");
    expect(await screen.findByRole("checkbox", { name: "Done (1 row)" })).toBeChecked();
    expect(screen.getByRole("checkbox", { name: "Pending (1 row)" })).not.toBeChecked();
    await run();
    await waitFor(() =>
      expect(sent.stages[0]).toMatchObject({ mapping: { statusMoved: ["Done"] } }),
    );
    // Unmapping the last of them leaves the control being used where it is.
    pick("Status", "");
    expect(screen.getByLabelText("Status")).toBeVisible();
  });

  it("ticks nothing another status column held, and waits for something this one does", async () => {
    const { choose } = open(
      lines(
        "Date,Payee,Amount,Status,Cleared",
        "2026-04-03,Shop,-5.00,Completed,yes",
        "2026-04-05,Hotel,-90.00,Pending,no",
      ),
    );
    await choose();
    expect(screen.getByRole("checkbox", { name: "Completed (1 row)" })).toBeChecked();
    pick("Status", "Cleared");
    expect(screen.queryByRole("checkbox", { name: "Completed (1 row)" })).toBeNull();
    for (const box of await screen.findAllByRole("checkbox", { name: /^(yes|no) / })) {
      if ((box as HTMLInputElement).checked) fireEvent.click(box);
    }
    await waitFor(() =>
      expect(dryRun()).toHaveAccessibleDescription(
        "Choose which rows to bring in by their status.",
      ),
    );
  });

  it("points at a column of fees, and asks where they go once it is chosen", async () => {
    const { sent, choose } = open(
      lines("Date,Payee,Amount,Fee", "2026-04-03,Client,25.00,-1.03", "2026-04-04,Shop,-5.00,"),
    );
    await choose();
    const fee = screen.getByLabelText("Fee");
    expect(fee).toHaveValue("");
    expect(fee).toHaveAccessibleDescription(/"Fee" has fees in it/);
    pick("Fee", "Fee");
    await waitFor(() =>
      expect(dryRun()).toHaveAccessibleDescription("Choose a category for the fees."),
    );
    pick("Category for the fees", "Card fees");
    await run();
    await waitFor(() =>
      expect(sent.stages[0]).toMatchObject({ mapping: { fee: "Fee", feeCategory: "Card fees" } }),
    );
  });

  it("maps nothing for a file from Firefly III, and says what is not in it", async () => {
    const { sent, choose } = open(
      lines(
        "user_id,journal_id,type,amount,date,source_name,source_type,destination_name,destination_type",
        "1,1,Withdrawal,-5.00,2026-04-03T00:00:00+02:00,Checking,Asset account,Shop,Expense account",
      ),
    );
    await choose();
    expect(screen.getByText(/This is an export from Firefly III/)).toHaveTextContent(/attachments/);
    expect(screen.queryByLabelText("Payee")).toBeNull();
    expect(screen.queryByLabelText("Account column")).toBeNull();
    await run();
    await waitFor(() => expect(sent.stages).toHaveLength(1));
    expect(sent.stages[0]).not.toHaveProperty("mapping");
    expect(sent.stages[0]).not.toHaveProperty("dateFormat");
  });
});

describe("the columns used last time", () => {
  const file = lines("When,Who,What,How much", "03/04/2026,Shop,Food,5.00");
  const layout = (
    { id }: Account,
    payee: string,
    dateFormat: "MDY" | "DMY",
  ): CsvRememberedLayout => ({
    accountId: id,
    accountColumn: null,
    mapping: { date: "When", payee, amount: "How much" },
    dateFormat,
    decimalSeparator: ".",
    usedAt: "2026-04-01T00:00:00.000Z",
  });
  const remembered = [layout(card, "Who", "DMY"), layout(checking, "What", "MDY")];
  const note = /columns you used for the last/;
  const accounts = [checking, card, savings];

  it("are each account's own, and never another's", async () => {
    const { sent, choose } = open(file, { accounts, remembered });
    await choose();
    // Nobody has said which account, so nobody's columns are used yet.
    expect(screen.queryByText(note)).toBeNull();
    expect(screen.getByLabelText("Date")).toHaveValue("");
    pick("Account", card.id);
    expect(screen.getByText(note)).toHaveTextContent("for the last Card file");
    expect(screen.getByLabelText("Payee")).toHaveValue("Who");
    expect(await screen.findByLabelText("Date format")).toHaveValue("DMY");
    pick("Account", savings.id);
    expect(screen.queryByText(note)).toBeNull();
    expect(screen.getByLabelText("Date")).toHaveValue("");
    pick("Account", checking.id);
    expect(screen.getByLabelText("Payee")).toHaveValue("What");
    pick("An amount without a minus is", "out");
    await run();
    await waitFor(() =>
      expect(sent.stages[0]).toMatchObject({ mapping: { payee: "What" }, dateFormat: "MDY" }),
    );
  });

  it("are used at once where there is one account to choose", async () => {
    const { choose } = open(file, { remembered });
    await choose();
    expect(screen.getByText(note)).toHaveTextContent("for the last Checking file");
    expect(screen.getByLabelText("Payee")).toHaveValue("What");
  });

  it("can be guessed again, which keeps focus and outlasts another account", async () => {
    const { choose } = open(file, { accounts, remembered });
    await choose();
    pick("Account", card.id);
    fireEvent.click(screen.getByRole("button", { name: "Guess them again" }));
    expect(screen.queryByText(note)).toBeNull();
    expect(screen.getByLabelText("Date")).toHaveValue("");
    await waitFor(() =>
      expect(document.activeElement).toHaveTextContent("guessed from the headings again"),
    );
    pick("Account", checking.id);
    expect(screen.getByLabelText("Date")).toHaveValue("");
  });

  it("give way to a date order somebody has said", async () => {
    const { choose } = open(file, { accounts, remembered });
    await choose();
    pick("Account", card.id);
    await screen.findByLabelText("Date format");
    pick("Date format", "MDY");
    pick("Account", checking.id);
    expect(screen.getByLabelText("Date format")).toHaveValue("MDY");
    expect(screen.getByLabelText("Payee")).toHaveValue("Who");
  });

  it("give way to a column somebody has changed", async () => {
    const { choose } = open(file, { accounts, remembered });
    await choose();
    pick("Account", card.id);
    expect(screen.getByText(note)).toBeInTheDocument();
    pick("Payee", "What");
    expect(screen.queryByText(note)).toBeNull();
    pick("Account", savings.id);
    expect(screen.getByLabelText("Payee")).toHaveValue("What");
  });
});

describe("a file that could not be read again", () => {
  const file = lines("Date,Settled,Payee,Amount", "2026-04-03,2026-04-05,Shop,-5.00");

  it("offers the same reading again when the column is not what was wrong", async () => {
    const page = open(file, { refuse: { status: 503, code: "DATABASE_BUSY" } });
    await page.choose();
    pick("Date", "Settled");
    await waitFor(() =>
      expect(dryRun()).toHaveAccessibleDescription("The file could not be read. Try again."),
    );
    page.answering.refuse = undefined;
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    await waitFor(() => expect(dryRun()).not.toHaveAttribute("aria-disabled"));
  });

  it("asks for another column when it is", async () => {
    const { choose } = open(file, { refuse: { status: 400, code: "VALIDATION_ERROR" } });
    await choose();
    pick("Date", "Settled");
    await waitFor(() => expect(dryRun()).toHaveAccessibleDescription("Choose another column."));
    expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
  });
});
