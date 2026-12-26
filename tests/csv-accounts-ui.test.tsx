// @vitest-environment jsdom

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Account, CsvPreview } from "../src/client/api.js";
import ImportPage from "../src/client/pages/ImportPage.js";
import { BrowserRouter } from "../src/client/router.js";
import type { CsvFileAccount } from "../src/shared/csv.js";

const account = (id: string, name: string, currency = "USD"): Account => ({
  id,
  name,
  type: "checking",
  currency,
  openingDate: "2026-01-01",
  openingBalance: "0",
  version: 1,
  balance: "0",
  balancePresentation: { label: "Balance", amount: "0" },
});
const checking = account("11111111-1111-4111-8111-111111111111", "Checking");
const euros = account("22222222-2222-4222-8222-222222222222", "Euros", "EUR");

const named = (inputName: string, rest: Partial<CsvFileAccount> = {}): CsvFileAccount => ({
  inputName,
  rowCount: 2,
  currencies: [],
  resolution: "undecided",
  accountId: null,
  resolvedName: null,
  message: `No account here is called "${inputName}".`,
  ...rest,
});
const matched = named("Checking", {
  resolution: "existing",
  accountId: checking.id,
  resolvedName: "Checking",
  message: null,
});

const file: CsvPreview = {
  delimiter: ",",
  headers: ["Date", "Payee", "Amount", "Account", "Konto"],
  rows: [{ Date: "2026-03-01", Payee: "Shop", Amount: "-5", Account: "Checking", Konto: "x" }],
  errors: [],
  simpleBalanceExport: false,
  suggestedMapping: { date: "Date", payee: "Payee", amount: "Amount" },
  accountColumn: "Account",
  accounts: [matched, named("Brokerage")],
  rowsWithoutAccount: 0,
};

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

type Body = Record<string, unknown>;

/** Choose a file and answer for it; `previews` answers a second column. */
async function open(
  preview: CsvPreview,
  {
    accounts = [checking, euros],
    stage = {},
    previews = {},
    cutShort,
  }: {
    accounts?: Account[];
    stage?: Body;
    previews?: Record<string, CsvPreview>;
    /** The account a first stage had opened by the time it failed. */
    cutShort?: Account;
  } = {},
) {
  const sent: { preview: Body[]; stage: Body[] } = { preview: [], stage: [] };
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const { pathname } = new URL(String(input), window.location.origin);
      const body = init?.body ? (JSON.parse(String(init.body)) as Body) : {};
      if (pathname === "/api/v1/accounts") return Response.json(accounts);
      if (pathname === "/api/v1/categories") return Response.json([]);
      if (pathname === "/api/v1/csv/preview") {
        sent.preview.push(body);
        return Response.json(previews[String(body.accountColumn)] ?? preview);
      }
      if (pathname === "/api/v1/csv/stage") {
        sent.stage.push(body);
        if (cutShort && sent.stage.length === 1) {
          accounts.push(cutShort);
          return Response.json(
            { error: { code: "PARTLY_DONE", message: "Stage the same file again to finish." } },
            { status: 500 },
          );
        }
        return Response.json({
          rowCount: 2,
          validCount: 2,
          invalidCount: 0,
          skippedCount: 0,
          sample: [],
          referenceResolution: { accounts: [], categories: [], payees: [] },
          ...stage,
        });
      }
      return new Response("Not found", { status: 404 });
    }),
  );
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const { container } = render(
    <QueryClientProvider client={client}>
      <BrowserRouter>
        <ImportPage defaultCurrency="CAD" />
      </BrowserRouter>
    </QueryClientProvider>,
  );
  await screen.findByRole("heading", { name: "Choose a file" });
  const chooseFile = (name = "bank.csv") =>
    fireEvent.change(container.querySelector('input[type="file"]')!, {
      target: { files: [new File(["the file"], name, { type: "text/csv" })] },
    });
  chooseFile();
  await screen.findByRole("heading", { name: /Map the columns|Check the accounts/ });
  return { ...sent, client, chooseFile };
}

const dryRun = () => screen.getByRole("button", { name: "Dry run" });
const choose = (label: string, value: string) =>
  fireEvent.change(screen.getByLabelText(label), { target: { value } });

describe("a CSV whose rows name their own accounts", () => {
  it("shows what each name lands in, and waits for the ones that match nothing", async () => {
    const sent = await open(file);
    expect(screen.getByLabelText("Account column")).toHaveValue("Account");
    expect(screen.getByLabelText('"Checking" goes to')).toHaveValue(checking.id);
    const brokerage = screen.getByLabelText('"Brokerage" goes to');
    expect(brokerage).toHaveValue("");
    expect(brokerage).toHaveAccessibleDescription('2 rows. No account here is called "Brokerage".');
    // Every row has one, so nothing asks for an account for the rest.
    expect(screen.queryByLabelText("Account")).toBeNull();
    expect(dryRun()).toHaveAccessibleDescription('Choose where "Brokerage" goes.');

    choose('"Brokerage" goes to', "leave_staged");
    fireEvent.click(dryRun());
    await waitFor(() => expect(sent.stage).toHaveLength(1));
    expect(sent.stage[0]).toMatchObject({
      accountColumn: "Account",
      accountDecisions: [{ key: "Brokerage", action: "leave_staged" }],
    });
    expect(sent.stage[0]).not.toHaveProperty("defaultAccountId");
    // The preview's own reading, so nothing was sent twice to learn the names.
    expect(sent.preview).toEqual([{ csv: "the file" }]);
  });

  it("opens an account, asking only what the file does not say", async () => {
    const sent = await open(file, {
      stage: {
        importBatchId: "33333333-3333-4333-8333-333333333333",
        referenceResolution: {
          accounts: [
            matched,
            named("Brokerage", { resolution: "new", accountId: euros.id, message: null }),
          ],
          categories: [],
          payees: [],
        },
      },
    });
    choose('"Brokerage" goes to', "create");
    expect(screen.getByRole("group", { name: 'New account for "Brokerage"' })).toBeVisible();
    expect(screen.getByLabelText("Account name")).toHaveValue("Brokerage");
    expect(screen.getByLabelText("Currency")).toHaveValue("CAD");
    // The one thing no file states, so it is never chosen for anybody.
    expect(dryRun()).toHaveAccessibleDescription('Choose a type for the new account "Brokerage".');
    choose("Account type", "investment");
    fireEvent.click(screen.getByRole("button", { name: /Stage all rows/ }));
    await waitFor(() => expect(sent.stage).toHaveLength(1));
    expect(sent.stage[0]!.accountDecisions).toEqual([
      {
        key: "Brokerage",
        action: "create",
        name: "Brokerage",
        type: "investment",
        currency: "CAD",
      },
    ]);
    expect(await screen.findByText(/Accounts: 1 matched, 1 new, and 0 to choose/)).toBeVisible();
    // Spent: pressed again, it goes to the account that was opened.
    await waitFor(() => expect(screen.getByLabelText('"Brokerage" goes to')).toHaveValue(euros.id));
  });

  it("reads the file again for another column, and not at all for none", async () => {
    const sent = await open(file, {
      previews: { Konto: { ...file, accountColumn: "Konto", accounts: [named("x")] } },
    });
    choose("Account column", "Konto");
    expect(await screen.findByLabelText('"x" goes to')).toBeVisible();
    expect(screen.queryByLabelText('"Checking" goes to')).toBeNull();
    expect(sent.preview.at(-1)).toEqual({ csv: "the file", accountColumn: "Konto" });

    choose("Account column", "");
    expect(screen.queryByRole("group", { name: "Accounts in the file" })).toBeNull();
    choose("Account", checking.id);
    fireEvent.click(dryRun());
    await waitFor(() => expect(sent.stage).toHaveLength(1));
    expect(sent.stage[0]).toMatchObject({ defaultAccountId: checking.id });
    expect(sent.stage[0]).not.toHaveProperty("accountColumn");
    expect(sent.stage[0]).not.toHaveProperty("accountDecisions");
    expect(sent.preview).toHaveLength(2);
  });

  it("offers only accounts in the currency the file states", async () => {
    await open({ ...file, accounts: [named("Trip", { currencies: ["EUR"] })] });
    const options = within(screen.getByLabelText('"Trip" goes to'))
      .getAllByRole("option")
      .map((option) => option.textContent);
    expect(options).toEqual([
      "Choose an account",
      "Euros (EUR)",
      "Create a new account",
      "Decide in Staged",
    ]);
    choose('"Trip" goes to', "create");
    expect(within(screen.getByLabelText("Currency")).getAllByRole("option")).toHaveLength(1);
  });

  it("asks where rows naming no account go, and lets them wait in Staged", async () => {
    const sent = await open({ ...file, accounts: [matched], rowsWithoutAccount: 3 });
    const rest = screen.getByLabelText("Account for 3 rows naming none");
    expect(rest).toHaveValue("");
    fireEvent.click(dryRun());
    await waitFor(() => expect(sent.stage).toHaveLength(1));
    expect(sent.stage[0]).not.toHaveProperty("defaultAccountId");
  });

  it("names the account a dry run would open on its rows", async () => {
    await open(file, {
      stage: {
        sample: [
          {
            draft: {
              type: "withdrawal",
              date: "2026-03-01",
              payee: "Shop",
              amount: "5",
              fromAccountName: "Brokerage",
            },
            issues: [],
          },
        ],
      },
    });
    choose('"Brokerage" goes to', "create");
    choose("Account type", "investment");
    fireEvent.click(dryRun());
    const table = await screen.findByRole("table", { name: /as the import will read them/ });
    expect(within(table).getByRole("cell", { name: "Brokerage" })).toBeVisible();
    expect(within(table).getByRole("cell", { name: /5\.00/ })).toBeVisible();
  });

  it("links to no rows when another file already brought them all", async () => {
    await open(
      { ...file, accounts: [matched] },
      { stage: { rowCount: 0, validCount: 0, skippedCount: 2, importBatchId: "batch" } },
    );
    fireEvent.click(screen.getByRole("button", { name: /Stage all rows/ }));
    expect(await screen.findByText(/2 transfers left out/)).toBeVisible();
    expect(screen.queryByRole("link", { name: /Review these/ })).toBeNull();
    expect(screen.queryByText(/dry run\./)).toBeNull();
  });

  it("imports into a ledger with no account at all", async () => {
    const sent = await open({ ...file, accounts: [named("Brokerage")] }, { accounts: [] });
    // Nothing to choose between, so the one thing asked is what no file says.
    expect(screen.getByLabelText('"Brokerage" goes to')).toHaveValue("create");
    expect(screen.getByLabelText("Account name")).toHaveValue("Brokerage");
    expect(screen.getByLabelText("Currency")).toHaveValue("CAD");
    expect(dryRun()).toHaveAccessibleDescription('Choose a type for the new account "Brokerage".');
    choose("Account type", "investment");
    fireEvent.click(dryRun());
    await waitFor(() => expect(sent.stage).toHaveLength(1));
    expect(sent.stage[0]!.accountDecisions).toEqual([
      {
        key: "Brokerage",
        action: "create",
        name: "Brokerage",
        type: "investment",
        currency: "CAD",
      },
    ]);
  });

  const unnamed: CsvPreview = {
    ...file,
    headers: ["Date", "Payee", "Amount"],
    accountColumn: null,
    accounts: [],
  };

  it("opens an account for a file that names none, where none is here", async () => {
    const opened = {
      ...named(""),
      resolution: "new" as const,
      accountId: checking.id,
      resolvedName: "First Bank",
    };
    const sent = await open(unnamed, {
      accounts: [],
      stage: {
        importBatchId: "batch",
        referenceResolution: { accounts: [opened], categories: [], payees: [] },
      },
    });
    expect(screen.queryByText(/no account here to import into/)).toBeNull();
    expect(screen.getByLabelText("Account")).toHaveValue("create");
    expect(screen.getByRole("group", { name: "New account for this file" })).toBeVisible();
    expect(dryRun()).toHaveAccessibleDescription("Name the new account.");
    choose("Account name", "First Bank");
    expect(dryRun()).toHaveAccessibleDescription("Choose a type for the new account.");
    choose("Account type", "checking");
    fireEvent.click(screen.getByRole("button", { name: /Stage all rows/ }));
    await waitFor(() => expect(sent.stage).toHaveLength(1));
    expect(sent.stage[0]).toMatchObject({
      newAccount: { name: "First Bank", type: "checking", currency: "CAD" },
    });
    expect(sent.stage[0]).not.toHaveProperty("defaultAccountId");
    // It is here now, so pressing again must not ask for a second.
    await waitFor(() =>
      expect(screen.queryByRole("group", { name: "New account for this file" })).toBeNull(),
    );
  });

  it("sends the same request again once the account it opened is here", async () => {
    const { stage, client } = await open(unnamed, { accounts: [], cutShort: checking });
    choose("Account name", "First Bank");
    choose("Account type", "checking");
    fireEvent.click(screen.getByRole("button", { name: /Stage all rows/ }));
    expect(await screen.findByText(/Stage the same file again/)).toBeVisible();
    await client.refetchQueries({ queryKey: ["accounts"] });
    expect(await screen.findByRole("option", { name: "Checking (USD)" })).toBeInTheDocument();
    expect(screen.getByLabelText("Account")).toHaveValue("create");
    fireEvent.click(screen.getByRole("button", { name: /Stage all rows/ }));
    await waitFor(() => expect(stage).toHaveLength(2));
    expect(stage[1]).toEqual(stage[0]);
  });

  it("describes the new account again for another file", async () => {
    const { chooseFile } = await open(unnamed, { accounts: [] });
    choose("Account name", "First Bank");
    choose("Account type", "checking");
    expect(dryRun()).toBeEnabled();
    chooseFile("another.csv");
    expect(await screen.findByText(/another\.csv/)).toBeVisible();
    await waitFor(() => expect(dryRun()).toHaveAccessibleDescription("Name the new account."));
  });

  it("offers a new account beside the ones here, and picks none", async () => {
    const sent = await open(unnamed);
    const account = screen.getByLabelText("Account");
    expect(account).toHaveValue("");
    expect(
      within(account)
        .getAllByRole("option")
        .map((option) => option.textContent),
    ).toEqual(["Choose an account", "Checking (USD)", "Euros (EUR)", "Create a new account"]);
    expect(dryRun()).toHaveAccessibleDescription("Choose the account to post the rows to.");
    choose("Account", euros.id);
    fireEvent.click(dryRun());
    await waitFor(() => expect(sent.stage).toHaveLength(1));
    expect(sent.stage[0]).toMatchObject({ defaultAccountId: euros.id });
    expect(sent.stage[0]).not.toHaveProperty("newAccount");
  });

  it("offers none of it to a server that cannot read accounts", async () => {
    const { accountColumn: _, accounts: __, rowsWithoutAccount: ___, ...old } = file;
    const sent = await open(old, { accounts: [checking] });
    expect(screen.queryByLabelText("Account column")).toBeNull();
    expect(screen.getByLabelText("Account")).toHaveValue(checking.id);
    fireEvent.click(dryRun());
    await waitFor(() => expect(sent.stage).toHaveLength(1));
    expect(sent.stage[0]).not.toHaveProperty("accountColumn");
  });
});
