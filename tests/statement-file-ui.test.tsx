// @vitest-environment jsdom

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Account } from "../src/client/api.js";
import ImportPage from "../src/client/pages/ImportPage.js";
import { BrowserRouter } from "../src/client/router.js";
import type { StatementPreview } from "../src/shared/statement-file.js";

const account = (id: string, name: string, over: Partial<Account> = {}): Account => ({
  id,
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
const checking = account("11111111-1111-4111-8111-111111111111", "Checking");
const old = account("33333333-3333-4333-8333-333333333333", "Old savings", {
  archivedAt: "2026-03-01T12:00:00.000Z",
});

const QIF = "!Type:Bank\nD01/02/2026\nT-5.00\nPShop\n^\n";
const OFX = "OFXHEADER:100\nDATA:OFXSGML\n\n<OFX></OFX>\n";

const preview = (over: Partial<StatementPreview> = {}): StatementPreview => ({
  format: "ofx",
  rowCount: 2,
  rows: [
    { account: "1234", date: "20260102", amount: "-5.00", payee: "Shop" },
    { account: "1234", date: "20260103", amount: "9.00", payee: "Work" },
  ],
  accounts: [
    {
      inputName: "1234",
      rowCount: 2,
      currencies: ["USD"],
      resolution: "undecided",
      accountId: null,
      resolvedName: null,
      message: 'No account here is called "1234".',
      openingBalance: null,
    },
  ],
  rowsWithoutAccount: 0,
  leftOut: [],
  dateFormats: [],
  decimalSeparators: [],
  dateExample: null,
  amountExample: null,
  ...over,
});
/** A QIF that names no account and whose dates read two ways. */
const ambiguous = preview({
  format: "qif",
  accounts: [],
  rowsWithoutAccount: 2,
  dateFormats: ["MDY", "DMY"],
  dateExample: "01/02/2026",
});

const saved: string[] = [];

beforeEach(() => {
  saved.length = 0;
  Object.defineProperty(URL, "createObjectURL", {
    configurable: true,
    value: vi.fn(() => "blob:statement"),
  });
  Object.defineProperty(URL, "revokeObjectURL", { configurable: true, value: vi.fn() });
  vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (
    this: HTMLAnchorElement,
  ) {
    saved.push(this.download);
  });
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  delete (URL as { createObjectURL?: unknown }).createObjectURL;
  delete (URL as { revokeObjectURL?: unknown }).revokeObjectURL;
});

type Sent = { path: string; query: Record<string, string>; body?: Record<string, unknown> };

function renderPage(
  read: StatementPreview = preview(),
  answer: () => Response = () =>
    new Response(QIF, {
      headers: { "Content-Disposition": 'attachment; filename="simple-balance-2026-10-25.qif"' },
    }),
) {
  const sent: Sent[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input), window.location.origin);
      const query = Object.fromEntries(url.searchParams);
      const body = init?.body
        ? { body: JSON.parse(String(init.body)) as Record<string, unknown> }
        : {};
      if (url.pathname === "/api/v1/accounts") {
        return Response.json(query["includeArchived"] === "true" ? [checking, old] : [checking]);
      }
      if (url.pathname === "/api/v1/categories") return Response.json([]);
      sent.push({ path: url.pathname, query, ...body });
      if (url.pathname === "/api/v1/statement-file:preview") return Response.json(read);
      if (url.pathname === "/api/v1/statement-file:stage") {
        return Response.json({
          fileName: "bank.ofx",
          rowCount: read.rowCount,
          validCount: read.rowCount,
          invalidCount: 0,
          skippedCount: 0,
          sample: [],
          referenceResolution: { accounts: [], categories: [], payees: [] },
          endsEarly: read.endsEarly,
        });
      }
      if (url.pathname === "/api/v1/statement-file") return answer();
      return new Response("Not found", { status: 404 });
    }),
  );
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  render(
    <QueryClientProvider client={client}>
      <BrowserRouter>
        <ImportPage defaultCurrency="USD" />
      </BrowserRouter>
    </QueryClientProvider>,
  );
  return sent;
}

const importSection = () => screen.getByRole("region", { name: "Import a CSV or bank file" });

async function chooseFile(contents: string | Uint8Array<ArrayBuffer>, name: string) {
  await screen.findByRole("heading", { name: "Choose a file" });
  fireEvent.change(importSection().querySelector('input[type="file"]')!, {
    target: { files: [new File([contents], name)] },
  });
}

const dryRun = () => screen.getByRole("button", { name: "Dry run" });

describe("choosing a bank's file", () => {
  it("is told from a CSV by what it holds, and has nothing to map", async () => {
    const sent = renderPage();
    await chooseFile(OFX, "statement.csv");
    expect(await screen.findByRole("heading", { name: "Check the accounts" })).toBeVisible();
    expect(sent).toEqual([
      { path: "/api/v1/statement-file:preview", query: {}, body: { file: OFX } },
    ]);
    expect(importSection()).toHaveTextContent("Read as OFX, with 2 rows");
    expect(screen.queryByLabelText(/^Payee/)).toBeNull();
    expect(screen.getByRole("cell", { name: "Shop" })).toBeVisible();
  });

  it("asks where an account it does not know goes, and sends only the answer", async () => {
    const sent = renderPage();
    await chooseFile(OFX, "bank.ofx");
    await screen.findByRole("heading", { name: "Check the accounts" });
    expect(dryRun()).toHaveAccessibleDescription('Choose where "1234" goes.');
    fireEvent.change(within(importSection()).getByLabelText(/1234/), {
      target: { value: checking.id },
    });
    fireEvent.click(dryRun());
    await waitFor(() => expect(sent).toHaveLength(2));
    expect(sent[1]).toMatchObject({
      path: "/api/v1/statement-file:stage",
      body: {
        file: OFX,
        fileName: "bank.ofx",
        dryRun: true,
        accountDecisions: [{ key: "1234", action: "match", id: checking.id }],
      },
    });
    for (const field of ["csv", "mapping", "dateFormat", "decimalSeparator"]) {
      expect(sent[1]!.body).not.toHaveProperty(field);
    }
  });

  it("says a file ends early where it is chosen, and again once it is staged", async () => {
    const said = "This file ends early, so download it again if anything is missing.";
    renderPage(preview({ endsEarly: true }));
    await chooseFile(OFX, "bank.ofx");
    await screen.findByRole("heading", { name: "Check the accounts" });
    expect(within(importSection()).getAllByText(said)).toHaveLength(1);
    fireEvent.change(within(importSection()).getByLabelText(/1234/), {
      target: { value: checking.id },
    });
    fireEvent.click(dryRun());
    const answer = await screen.findByText(/needing attention/);
    expect(answer).toHaveTextContent(`out of 2 rows. ${said} Nothing was changed`);
  });

  it("shows what is in a split, the account a part of it names included", async () => {
    const parts = [
      { category: "Interest", amount: "-200.00", note: "" },
      { account: "Loan", amount: "-100.00", note: "Principal" },
      { category: "", amount: "-5.00", note: "" },
    ];
    renderPage(
      preview({
        format: "qif",
        rowCount: 2,
        rows: [
          { date: "2026-01-02", amount: "-305.00", payee: "Bank", split: JSON.stringify(parts) },
          { date: "2026-01-03", amount: "9.00", payee: "Work", category: "Salary" },
        ],
      }),
    );
    await chooseFile(QIF, "books.qif");
    const table = await screen.findByRole("region", { name: "Preview of the file being imported" });
    expect(within(table).getByRole("columnheader", { name: "Split" })).toBeVisible();
    expect(
      within(table).getByRole("cell", {
        name: "Interest -200.00, Loan -100.00, Uncategorized -5.00",
      }),
    ).toBeVisible();
  });

  it("asks which way an ambiguous date runs before anything is staged", async () => {
    const sent = renderPage(ambiguous);
    await chooseFile(QIF, "money.qif");
    const dates = await screen.findByLabelText(/^Date format/);
    expect(dates).toHaveValue("");
    expect(dates).toHaveAccessibleDescription(/"01\/02\/2026" can be read more than one way/);
    expect(screen.queryByLabelText(/^Decimal separator/)).toBeNull();
    fireEvent.click(dryRun());
    expect(sent).toHaveLength(1);
    fireEvent.change(dates, { target: { value: "DMY" } });
    fireEvent.click(dryRun());
    await waitFor(() => expect(sent).toHaveLength(2));
    expect(sent[1]!.body).toMatchObject({ dateFormat: "DMY", defaultAccountId: checking.id });
    expect(sent[1]!.body).not.toHaveProperty("decimalSeparator");
  });

  it("says what the file holds that stays out", async () => {
    renderPage(
      preview({
        leftOut: [
          { kind: "investment", account: "Brokerage", count: 4 },
          { kind: "pending", account: "1234", count: 1 },
        ],
      }),
    );
    await chooseFile(OFX, "bank.ofx");
    expect(
      await screen.findByText(/The investment accounts in this file are left out/),
    ).toHaveTextContent("1 pending transaction is left out");
  });

  it("reads a file older banks write in Windows-1252", async () => {
    const sent = renderPage();
    const bytes = Uint8Array.from([...`${OFX}Caf`].map((one) => one.charCodeAt(0)).concat(0xe9));
    await chooseFile(bytes, "bank.ofx");
    await screen.findByRole("heading", { name: "Check the accounts" });
    expect(sent[0]!.body).toEqual({ file: `${OFX}Café` });
  });

  it("names what to download instead of a PDF, and sends nothing", async () => {
    const sent = renderPage();
    await chooseFile("%PDF-1.7\n", "statement.pdf");
    expect(await within(importSection()).findByRole("alert")).toHaveTextContent("This is a PDF");
    expect(sent).toEqual([]);
  });
});

describe("the export for another program", () => {
  const section = () => screen.getByRole("region", { name: "Export for another finance program" });
  const choose = (name: RegExp | string) =>
    fireEvent.click(within(section()).getByRole("radio", { name }));
  const save = () =>
    fireEvent.click(within(section()).getByRole("button", { name: "Export file" }));

  it("asks for every account as QIF, saved under the server's name", async () => {
    const sent = renderPage();
    save();
    await waitFor(() => expect(saved).toEqual(["simple-balance-2026-10-25.qif"]));
    expect(sent).toEqual([
      { path: "/api/v1/statement-file", query: { format: "qif", dateFormat: "MDY" } },
    ]);
  });

  it("asks for a date order only of a QIF, and a Quicken ID only of a QFX", async () => {
    const sent = renderPage();
    choose(/^QFX/);
    expect(within(section()).queryByLabelText(/^Dates in the file/)).toBeNull();
    fireEvent.change(within(section()).getByLabelText(/^Quicken bank ID/), {
      target: { value: "3000" },
    });
    save();
    await waitFor(() => expect(sent).toHaveLength(1));
    expect(sent[0]!.query).toEqual({ format: "qfx", quickenBankId: "3000" });
    choose(/^OFX/);
    save();
    await waitFor(() => expect(sent).toHaveLength(2));
    expect(sent[1]!.query).toEqual({ format: "ofx" });
  });

  it("sends the accounts ticked, archived ones among them, and the dates", async () => {
    const sent = renderPage();
    choose("Some accounts");
    fireEvent.click(await within(section()).findByRole("checkbox", { name: /Old savings/ }));
    choose("Date range");
    fireEvent.change(within(section()).getByLabelText(/^Start date/), {
      target: { value: "2026-02-01" },
    });
    fireEvent.change(within(section()).getByLabelText(/^End date/), {
      target: { value: "2026-02-28" },
    });
    save();
    await waitFor(() => expect(sent).toHaveLength(1));
    expect(sent[0]!.query).toEqual({
      format: "qif",
      dateFormat: "MDY",
      accountIds: old.id,
      start: "2026-02-01",
      end: "2026-02-28",
    });
  });

  it("refuses a range that ends before it starts beside the date, without asking", async () => {
    const sent = renderPage();
    choose("Date range");
    fireEvent.change(within(section()).getByLabelText(/^Start date/), {
      target: { value: "2026-03-01" },
    });
    fireEvent.change(within(section()).getByLabelText(/^End date/), {
      target: { value: "2026-02-01" },
    });
    save();
    await waitFor(() =>
      expect(within(section()).getByLabelText(/^End date/)).toHaveAttribute("aria-invalid", "true"),
    );
    expect(sent).toEqual([]);
    expect(saved).toEqual([]);
  });

  it("shows the server's refusal", async () => {
    const message = "Euros holds more than two decimals.";
    renderPage(preview(), () =>
      Response.json({ error: { code: "VALIDATION_ERROR", message } }, { status: 422 }),
    );
    save();
    expect(await within(section()).findByRole("alert")).toHaveTextContent(message);
    expect(saved).toEqual([]);
  });
});
