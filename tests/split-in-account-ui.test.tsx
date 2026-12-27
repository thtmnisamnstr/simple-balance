// @vitest-environment jsdom

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { ReactElement } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Account, Category, Loan, Transaction } from "../src/client/api.js";
import { AccountForm, RecurrenceForm, TemplateForm, TransactionForm } from "../src/client/forms.js";
import { LoanOutlook } from "../src/client/Loan.js";
import { BrowserRouter } from "../src/client/router.js";
import { TimezoneProvider } from "../src/client/timezone.js";

const account = (id: string, name: string, more: Partial<Account> = {}): Account => ({
  id: `${id.repeat(8)}-1111-4111-8111-111111111111`,
  name,
  type: "checking",
  currency: "USD",
  openingDate: "2026-01-01",
  openingBalance: "0",
  version: 1,
  balance: "0",
  balancePresentation: { label: "Balance", amount: "0" },
  ...more,
});
const checking = account("1", "Checking");
const pension = account("2", "401(k)");
const euros = account("3", "Girokonto", { currency: "EUR" });
const mortgage = account("4", "Mortgage", {
  type: "loan",
  interestRate: "6.5",
  loanPayment: "1896.2",
  loanPaymentExtras: null,
  interestCompounding: "monthly",
});
const everything = [checking, pension, euros, mortgage];

const category = (id: string, name: string, kind: Category["kind"]): Category => ({
  id: `${id.repeat(8)}-2222-4222-8222-222222222222`,
  name,
  kind,
  version: 1,
});
const salary = category("5", "Salary", "income");
const interest = category("6", "Mortgage interest", "expense");
const tax = category("7", "Property tax", "expense");
const categories = [salary, interest, tax];

const loan: Loan = {
  accountId: mortgage.id,
  accountName: "Mortgage",
  currency: "USD",
  interestRate: "6.5",
  loanPayment: "1896.2",
  loanPaymentExtras: null,
  interestCompounding: "monthly",
  asOf: "2026-02-01",
  owed: "300000",
  projection: {
    status: "projected",
    monthsLeft: 360,
    endsIn: "2056-02",
    lastPayment: "1900.94",
    interestLeft: "382633.47",
    interestDue: null,
  },
  withExtra: {
    extra: "100",
    status: "projected",
    monthsLeft: 316,
    endsIn: "2052-06",
    lastPayment: "900",
    interestLeft: "324000",
    interestDue: null,
  },
  next: { date: "2026-02-01", owed: "300000", interest: "1625", principal: "271.2" },
  alreadyPaidOn: null,
  lastRecordedOn: "2026-01-15",
  noneForAMonth: false,
  recorded: null,
};

/** Every write the page makes, and one answer for every loan it asks about. */
function serve(answer: Loan | Response = loan) {
  const sent: { path: string; body: Record<string, unknown> }[] = [];
  const asked: string[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input), window.location.origin);
      if (init?.body) {
        sent.push({ path: url.pathname, body: JSON.parse(String(init.body)) });
        return Response.json({ id: crypto.randomUUID() });
      }
      if (url.pathname.endsWith("/loan")) {
        asked.push(`${url.pathname}${url.search}`);
        return answer instanceof Response ? answer.clone() : Response.json(answer);
      }
      if (url.pathname === "/api/v1/tags") return Response.json({ items: [], nextCursor: null });
      return Response.json([]);
    }),
  );
  return { sent, asked };
}

function show(form: ReactElement, templates: unknown[] = []) {
  const client = new QueryClient({
    defaultOptions: {
      queries: { retry: false, staleTime: Number.POSITIVE_INFINITY },
      mutations: { retry: false },
    },
  });
  client.setQueryData(["transaction-templates"], templates);
  return render(
    <BrowserRouter>
      <QueryClientProvider client={client}>
        <TimezoneProvider timezone="UTC">{form}</TimezoneProvider>
      </QueryClientProvider>
    </BrowserRouter>,
  );
}

type FormProps = Partial<Parameters<typeof TransactionForm>[0]>;
const showEntry = (props: FormProps = {}, templates: unknown[] = []) =>
  show(
    <TransactionForm
      accounts={everything}
      categories={categories}
      onDone={vi.fn()}
      initialAccountId={checking.id}
      {...props}
    />,
    templates,
  );

const field = (label: RegExp | string) => screen.getByLabelText<HTMLInputElement>(label);
const type = (label: RegExp | string, value: string) =>
  fireEvent.change(field(label), { target: { value } });
const choose = (part: number, option: string) => {
  const select = field(`Account for part ${part}`) as unknown as HTMLSelectElement;
  const found = [...select.options].find((one) => one.textContent === option);
  expect(found, [...select.options].map((one) => one.textContent).join(", ")).toBeDefined();
  fireEvent.change(select, { target: { value: found!.value } });
};
const chosen = (part: number) => {
  const select = field(`Account for part ${part}`) as unknown as HTMLSelectElement;
  return select.selectedOptions[0]?.textContent;
};
const press = (name: string | RegExp) => fireEvent.click(screen.getByRole("button", { name }));
const legsOf = (body: Record<string, unknown> | undefined, at: "draft" | "shape" = "draft") =>
  (body![at] as { legs: Record<string, unknown>[] }).legs;

const committed = (legs: object[], more: Partial<Transaction> = {}): Transaction =>
  ({
    id: "88888888-3333-4333-8333-333333333333",
    type: "withdrawal",
    date: "2026-02-01",
    payee: "Harbor Bank",
    categoryId: null,
    category: null,
    sourceAccountId: checking.id,
    sourceAccount: { id: checking.id, name: "Checking", currency: "USD" },
    sourceAmount: "1896.2",
    sourceCurrency: "USD",
    legs,
    version: 3,
    ...more,
  }) as Transaction;
const interestLeg = {
  id: "aaaaaaaa-4444-4444-8444-444444444444",
  categoryId: interest.id,
  category: interest,
  accountId: null,
  account: null,
  externalId: null,
  amount: "1625",
  note: null,
};
const principalLeg = {
  id: "bbbbbbbb-4444-4444-8444-444444444444",
  categoryId: null,
  category: null,
  accountId: mortgage.id,
  account: { id: mortgage.id, name: "Mortgage", currency: "USD" },
  externalId: "LN-1",
  amount: "271.2",
  note: null,
};

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("putting part of an entry in another account", () => {
  it("is not offered to somebody with nowhere else to put it", () => {
    serve();
    showEntry({ accounts: [checking, euros] });
    expect(screen.getByText("Split across categories")).toBeInTheDocument();
    expect(screen.queryByText("Put part in another account")).not.toBeInTheDocument();
  });

  it("puts the cursor in the part a press made, or beside the one it took away", () => {
    serve();
    showEntry();
    press("Put part in another account");
    expect(field("Account for part 2")).toHaveFocus();
    press("Add category");
    press("Remove part 2");
    expect(field("Category 2")).toHaveFocus();
    press("Remove category 2");
    expect(screen.getByRole("combobox", { name: "Category" })).toHaveFocus();
    press("Split across categories");
    expect(field("Category 2")).toHaveFocus();
  });

  it("takes a pension out of pay as a positive amount that went to it", async () => {
    const { sent } = serve();
    showEntry({ initialType: "deposit" });
    type("Payee", "Employer");
    type("Amount (USD)", "2000");
    press("Put part in another account");
    type("Category 1", "Salary");
    type("Amount for category 1 (USD)", "2300");
    choose(2, "To 401(k)");
    type("Amount for part 2 (USD)", "300");
    expect(screen.getByText("The split adds up.")).toBeInTheDocument();
    press("Commit transaction");
    await waitFor(() => expect(sent).toHaveLength(1));
    expect(legsOf(sent[0]!.body)).toEqual([
      { categoryId: salary.id, categoryName: null, amount: "2300", note: null },
      { accountId: pension.id, externalId: null, amount: "-300", note: null },
    ]);
  });

  it("turns each part round with the entry, so that the split still adds up", () => {
    serve();
    showEntry();
    type("Amount (USD)", "100");
    press("Put part in another account");
    choose(2, "To 401(k)");
    type("Amount for category 1 (USD)", "80");
    type("Amount for part 2 (USD)", "20");
    fireEvent.click(screen.getByRole("radio", { name: /deposit/i }));
    expect(chosen(2)).toBe("From 401(k)");
    expect(screen.getByText("The split adds up.")).toBeInTheDocument();
  });

  it("says so when the account the entry is on changes to one a part is in", () => {
    serve();
    showEntry();
    type("Amount (USD)", "100");
    press("Put part in another account");
    type("Amount for category 1 (USD)", "80");
    choose(2, "To 401(k)");
    type("Amount for part 2 (USD)", "20");
    fireEvent.change(field("Account"), { target: { value: pension.id } });
    expect(
      screen.getByText(
        "This part names the account the transaction is already on. Choose another account.",
      ),
    ).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Commit transaction" })).toBeDisabled();
    fireEvent.change(field("Account"), { target: { value: euros.id } });
    expect(
      screen.getByText(/The part for "401\(k\)" is in USD and this transaction is in EUR/),
    ).toBeInTheDocument();
  });

  it("says what a part does to a balance somebody agreed on the account it is in", () => {
    serve();
    const agreed = { ...mortgage, reconciledTo: { date: "2026-02-28", balance: "-299728.8" } };
    showEntry({
      accounts: [checking, pension, agreed],
      transaction: committed([interestLeg, principalLeg]),
    });
    const said = () => screen.queryByText(/^You reconciled/)?.textContent ?? null;
    expect(said()).toBeNull();
    type("Amount for part 2 (USD)", "281.2");
    type("Amount for category 1 (USD)", "1615");
    expect(said()).toBe(
      "You reconciled Mortgage to $299,728.80 owed on Feb 28, 2026. This takes $10.00 off what was owed then.",
    );
    // Halfway through typing it is an account with nothing from this entry.
    type("Amount for part 2 (USD)", "");
    expect(said()).toMatch(/This adds \$271\.20 to what was owed then\.$/);
    choose(2, "To 401(k)");
    type("Amount for part 2 (USD)", "281.2");
    expect(said()).toMatch(/This adds \$271\.20 to what was owed then\.$/);
  });

  it("takes the marker of a balance adjustment off one that comes to only move money", async () => {
    const { sent } = serve();
    const adjusting = committed([interestLeg, principalLeg], { adjustment: true });
    showEntry({ transaction: adjusting });
    press("Save changes");
    await waitFor(() => expect(sent).toHaveLength(1));
    expect(sent[0]!.body.draft).toMatchObject({ adjustment: true });
    cleanup();

    showEntry({
      transaction: committed(
        [
          principalLeg,
          { ...principalLeg, id: interestLeg.id, accountId: pension.id, amount: "1625" },
        ],
        { adjustment: true },
      ),
    });
    press("Save changes");
    await waitFor(() => expect(sent).toHaveLength(2));
    expect(sent[1]!.body.draft).not.toHaveProperty("adjustment");
  });

  it("sends a stored split back as it was, with each account's own bank reference", async () => {
    const { sent } = serve();
    showEntry({ transaction: committed([interestLeg, principalLeg]) });
    expect(chosen(2)).toBe("To Mortgage");
    expect(field(/^Mortgage’s bank reference/)).toHaveValue("LN-1");
    type(/^Mortgage’s bank reference/, "LN-2");
    press("Save changes");
    await waitFor(() => expect(sent).toHaveLength(1));
    expect(legsOf(sent[0]!.body)).toEqual([
      {
        id: interestLeg.id,
        categoryId: interest.id,
        categoryName: null,
        amount: "1625.00",
        note: null,
      },
      {
        id: principalLeg.id,
        accountId: mortgage.id,
        externalId: "LN-2",
        amount: "271.20",
        note: null,
      },
    ]);
  });

  it("says a stored part filed under nothing is in no account either", async () => {
    const { sent } = serve();
    showEntry({
      transaction: committed([
        { ...interestLeg, categoryId: null, category: null },
        { ...principalLeg, amount: "271.2" },
      ]),
    });
    press("Save changes");
    await waitFor(() => expect(sent).toHaveLength(1));
    expect(legsOf(sent[0]!.body)[0]).toMatchObject({
      id: interestLeg.id,
      categoryId: null,
      accountId: null,
    });
  });

  it("leaves the bank's references behind when an entry is cloned", async () => {
    const { sent } = serve();
    showEntry({
      clone: {
        type: "withdrawal",
        date: "2026-02-01",
        payee: "Harbor Bank",
        fromAccountId: checking.id,
        amount: "1896.2",
        legs: [
          { id: interestLeg.id, categoryId: interest.id, amount: "1625" },
          { id: principalLeg.id, accountId: mortgage.id, externalId: "LN-1", amount: "271.2" },
        ],
      },
    });
    press("Commit transaction");
    await waitFor(() => expect(sent).toHaveLength(1));
    const [, part] = legsOf(sent[0]!.body);
    expect(part).toMatchObject({ accountId: mortgage.id, externalId: null });
    expect(part).not.toHaveProperty("id");
  });

  it("says which way a part went whose account a file named and nothing here answers to", () => {
    serve();
    showEntry({
      staged: {
        id: "99999999-3333-4333-8333-333333333333",
        version: 1,
        validationIssues: [],
        draft: {
          type: "deposit",
          payee: "Employer",
          toAccountId: checking.id,
          amount: "2000",
          legs: [
            { categoryId: salary.id, amount: "2300" },
            { accountId: "", amount: "-300" },
          ],
        },
      } as unknown as FormProps["staged"],
    });
    expect(chosen(2)).toBe("To an account not chosen yet");
    expect(field("Account for part 2")).toBeInvalid();
    expect(field("Amount for part 2 (USD)")).toHaveValue("300");
    expect(field(/^Part 2’s bank reference/)).toBeInTheDocument();
  });

  it("says a part is in a frozen account, and keeps it chosen", () => {
    serve();
    showEntry({
      accounts: [checking, { ...mortgage, frozen: true }],
      transaction: committed([interestLeg, principalLeg]),
    });
    expect(chosen(2)).toBe("To Mortgage");
    expect(
      screen.getByText(/“Mortgage” is frozen, so nothing on it can be committed/),
    ).toBeInTheDocument();
  });

  it("leaves out a template's part whose account is gone, and says so", () => {
    serve();
    showEntry({}, [
      {
        id: "t1",
        name: "Loan",
        version: 1,
        draft: {
          type: "withdrawal",
          payee: "Harbor Bank",
          amount: "1896.2",
          legs: [
            { categoryId: interest.id, amount: "1625" },
            { accountId: "77777777-9999-4999-8999-999999999999", amount: "271.2" },
          ],
        },
      },
    ]);
    fireEvent.change(field(/Start from a template/), { target: { value: "t1" } });
    expect(screen.getByText(/This template's account is no longer available/)).toBeInTheDocument();
    expect(field("Account for part 2")).toBeInvalid();
    expect(field("Amount for part 2 (USD)")).toHaveValue("271.2");
  });
});

describe("a month's interest offered in the form", () => {
  const lastMonth = {
    id: "99999999-3333-4333-8333-333333333333",
    version: 1,
    validationIssues: [],
    draft: {
      type: "withdrawal",
      date: "2026-03-01",
      payee: "Harbor Bank",
      fromAccountId: checking.id,
      amount: "1896.2",
      legs: [
        { categoryId: tax.id, amount: "0.2" },
        { categoryId: interest.id, amount: "1624.8" },
        { accountId: mortgage.id, amount: "271.2" },
      ],
    },
  } as unknown as FormProps["staged"];
  const offered = () => screen.findByText(/^Interest about/);

  it("puts a proposed row's figures right, and lets them be put right again", async () => {
    const { asked } = serve();
    showEntry({ staged: lastMonth });
    expect(await offered()).toHaveTextContent(
      "Interest about $1,625.00, from 6.5% on $300,000.00. Your statement has the exact figure.",
    );
    expect(asked).toEqual([`/api/v1/accounts/${mortgage.id}/loan?date=2026-03-01`]);
    press("Fill in interest");
    expect(field("Amount for category 1 (USD)")).toHaveValue("0.2");
    expect(field("Amount for category 2 (USD)")).toHaveValue("1625.00");
    expect(field("Amount for category 2 (USD)")).toHaveFocus();
    expect(field("Amount for part 3 (USD)")).toHaveValue("271");
    expect(screen.queryByText(/^Interest about/)).not.toBeInTheDocument();

    type("Amount for category 2 (USD)", "1620");
    expect(field("Amount for part 3 (USD)")).toHaveValue("276");
    // The lender's own figure went in, and is not to be offered away again.
    expect(screen.queryByText(/^Interest about/)).not.toBeInTheDocument();
    // Paid more than was asked, so more of it is principal.
    type("Amount (USD)", "1996.2");
    expect(field("Amount for part 3 (USD)")).toHaveValue("376");
    // Typed by hand, it is somebody's own figure and nothing moves it.
    type("Amount for part 3 (USD)", "300");
    type("Amount for category 2 (USD)", "1625");
    expect(field("Amount for part 3 (USD)")).toHaveValue("300");
  });

  it("puts what is collected with the payment in a part of its own", async () => {
    serve({ ...loan, loanPaymentExtras: "450" });
    showEntry();
    type("Date", "2026-02-01");
    type("Amount (USD)", "2346.20");
    press("Put part in another account");
    choose(2, "To Mortgage");
    expect(await offered()).toHaveTextContent(/and \$450\.00 for taxes, insurance and fees/);
    press("Fill in both");
    expect(field("Amount for category 1 (USD)")).toHaveValue("1625.00");
    expect(field("Amount for part 2 (USD)")).toHaveValue("271.2");
    expect(field("Amount for category 3 (USD)")).toHaveValue("450.00");
    expect(screen.getByText("The split adds up.")).toBeInTheDocument();
  });

  it("leaves out what is collected with it where another part has an amount already", async () => {
    serve({ ...loan, loanPaymentExtras: "450" });
    showEntry();
    type("Date", "2026-02-01");
    type("Amount (USD)", "2346.20");
    press("Split across categories");
    type("Amount for category 1 (USD)", "");
    type("Amount for category 2 (USD)", "440");
    press("Put part in another account");
    choose(3, "To Mortgage");
    expect(await offered()).not.toHaveTextContent(/taxes/);
    press("Fill in interest");
    expect(field("Amount for category 1 (USD)")).toHaveValue("1625.00");
    expect(field("Amount for category 2 (USD)")).toHaveValue("440");
    expect(field("Amount for part 3 (USD)")).toHaveValue("281.2");
  });

  it("asks about a payment that is here without counting it, and says nothing while it adds up", async () => {
    const { asked } = serve();
    // What the lender printed, which is not what the rate comes to.
    const entry = committed([
      { ...interestLeg, amount: "1624.5" },
      { ...principalLeg, amount: "271.7" },
    ]);
    showEntry({ transaction: entry });
    await waitFor(() =>
      expect(asked).toEqual([
        `/api/v1/accounts/${mortgage.id}/loan?date=2026-02-01&exceptTransactionId=${entry.id}`,
      ]),
    );
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(screen.queryByText(/^Interest about/)).not.toBeInTheDocument();
    type("Amount for category 1 (USD)", "1600");
    expect(await offered()).toBeInTheDocument();
  });

  it.each([
    ["the server has no answer", new Response("{}", { status: 500 }), "1896.20"],
    ["nothing is owed that day", { ...loan, next: null }, "1896.20"],
    ["the payment is less than the interest", loan, "1000"],
    [
      "the loan charges none",
      { ...loan, interestRate: "0", next: { ...loan.next!, interest: "0", principal: "1896.2" } },
      "1896.20",
    ],
  ])("offers nothing when %s", async (_why, answer, total) => {
    const { asked } = serve(answer);
    showEntry();
    type("Amount (USD)", total);
    press("Put part in another account");
    choose(2, "To Mortgage");
    await waitFor(() => expect(asked).toHaveLength(1));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(screen.queryByText(/^Interest about/)).not.toBeInTheDocument();
  });

  it("says why it offers none for a second payment in one month, until the split adds up", async () => {
    serve({ ...loan, next: null, alreadyPaidOn: "2026-02-01" });
    showEntry();
    type("Date", "2026-02-15");
    type("Amount (USD)", "500");
    press("Put part in another account");
    choose(2, "To Mortgage");
    const why = await screen.findByText(
      "No interest is offered here, because a payment on Feb 1, 2026 already lowered this loan in the same month.",
    );
    expect(screen.queryByRole("button", { name: "Fill in interest" })).not.toBeInTheDocument();
    type("Amount for category 1 (USD)", "0.01");
    type("Amount for part 2 (USD)", "499.99");
    expect(why).not.toBeInTheDocument();
  });

  it("asks nothing where one payment is on two loans, which have an interest each", async () => {
    const { asked } = serve();
    showEntry({ accounts: [checking, mortgage, { ...mortgage, id: pension.id, name: "Car" }] });
    type("Amount (USD)", "2000");
    press("Put part in another account");
    press("Put part in another account");
    choose(2, "To Mortgage");
    expect(await offered()).toBeInTheDocument();
    choose(3, "To Car");
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(screen.queryByText(/^Interest about/)).not.toBeInTheDocument();
    expect(asked).toHaveLength(1);
  });

  it("asks nothing about money that came out of the loan, or a loan with no rate", () => {
    const { asked } = serve();
    showEntry({
      accounts: [
        checking,
        mortgage,
        { ...mortgage, id: pension.id, name: "Car", interestRate: null },
      ],
    });
    type("Amount (USD)", "100");
    press("Put part in another account");
    choose(2, "From Mortgage");
    choose(2, "To Car");
    expect(asked).toEqual([]);
  });
});

describe("a part in an account on a template and a schedule", () => {
  it("is kept by a template with no amount, unless it runs against the entry", async () => {
    const { sent } = serve();
    show(<TemplateForm accounts={everything} categories={categories} onDone={vi.fn()} />);
    type(/^Template name/, "Loan");
    press("Put part in another account");
    choose(2, "To Mortgage · USD");
    expect(field("Amount for part 2")).not.toBeRequired();
    expect(screen.getByText(/Used for a deposit, “To” becomes “From”/)).toBeInTheDocument();
    choose(2, "From Mortgage · USD");
    expect(field("Amount for part 2")).toBeRequired();
    choose(2, "To Mortgage · USD");
    press("Save as template");
    await waitFor(() => expect(sent).toHaveLength(1));
    expect(legsOf(sent[0]!.body)).toEqual([{}, { accountId: mortgage.id }]);
  });

  it("completes a schedule's split, which a part with no account does not", async () => {
    const { sent } = serve();
    show(
      <RecurrenceForm
        accounts={everything}
        categories={categories}
        initialShape={{
          type: "withdrawal",
          payee: "Harbor Bank",
          fromAccountId: checking.id,
          amount: "1896.2",
          legs: [
            { categoryId: interest.id, amount: "1625" },
            { accountId: mortgage.id, amount: "271.2" },
          ],
        }}
        onDone={vi.fn()}
      />,
    );
    type("Name", "Loan");
    const save = screen.getByRole("button", { name: "Create recurring transaction" });
    expect(save).toBeEnabled();
    fireEvent.change(field("Account for part 2"), { target: { value: "" } });
    expect(save).toBeDisabled();
    choose(2, "To Mortgage");
    fireEvent.click(save);
    await waitFor(() => expect(sent).toHaveLength(1));
    expect(legsOf(sent[0]!.body, "shape")).toEqual([
      { categoryId: interest.id, amount: "1625" },
      { accountId: mortgage.id, amount: "271.2" },
    ]);
  });
});

describe("a loan's rate and payment in the account form", () => {
  it("are asked of a loan alone, and added up as the bank shows them", async () => {
    const { sent } = serve();
    show(<AccountForm defaultCurrency="USD" onDone={vi.fn()} />);
    type("Account name", "Mortgage");
    expect(screen.queryByLabelText(/Yearly interest rate/)).not.toBeInTheDocument();
    fireEvent.change(field("Account type"), { target: { value: "loan" } });
    type(/Yearly interest rate/, "6.5");
    type(/^Principal and interest/, "1896.20");
    expect(screen.queryByText(/a month in all/)).not.toBeInTheDocument();
    type(/^Taxes, insurance and fees/, "450");
    expect(screen.getByText(/\$2,346\.20 a month in all/)).toBeInTheDocument();
    fireEvent.click(field(/compounded twice a year/));
    press("Create account");
    await waitFor(() => expect(sent).toHaveLength(1));
    expect(sent[0]!.body).toMatchObject({
      type: "loan",
      interestRate: "6.5",
      loanPayment: "1896.20",
      loanPaymentExtras: "450",
      interestCompounding: "twice_yearly",
    });
  });

  it("are taken off by emptying them, and not sent for another kind of account", async () => {
    const { sent } = serve();
    show(<AccountForm account={mortgage} defaultCurrency="USD" onDone={vi.fn()} />);
    type(/^Principal and interest/, "");
    press("Save account");
    await waitFor(() => expect(sent).toHaveLength(1));
    expect(sent[0]!.body).toMatchObject({ interestRate: "6.5", loanPayment: null });
    fireEvent.change(field("Account type"), { target: { value: "other_liability" } });
    press("Save account");
    await waitFor(() => expect(sent).toHaveLength(2));
    expect(sent[1]!.body).not.toHaveProperty("interestRate");
    expect(sent[1]!.body).not.toHaveProperty("loanPayment");
  });
});

describe("when a loan ends, on its page", () => {
  const outlook = (answer: Loan | Response, about: Partial<Account> = {}) => {
    serve(answer);
    return show(<LoanOutlook account={{ ...mortgage, ...about }} />);
  };

  it("says the month, what it was worked out from, and what a little more would do", async () => {
    outlook(loan);
    expect(
      await screen.findByText(
        "Paid off about February 2056, if you keep paying $1,896.20 a month and the rate stays 6.5%.",
      ),
    ).toBeInTheDocument();
    expect(screen.getByText(/\$300,000\.00 owed on/)).toBeInTheDocument();
    expect(screen.getByText("About $382,633.47")).toBeInTheDocument();
    expect(
      screen.getByText(
        "With $100.00 more a month, paid off about June 2052 and about $58,633.47 less interest",
      ),
    ).toBeInTheDocument();
    expect(screen.queryByText(/Nothing has been paid off/)).not.toBeInTheDocument();
  });

  it("says nothing of paying more where there is no interest to save", async () => {
    outlook({
      ...loan,
      interestRate: "0",
      projection: { ...loan.projection!, interestLeft: "0" },
      withExtra: { ...loan.withExtra!, interestLeft: "0" },
    });
    expect(await screen.findByText("About $0.00")).toBeInTheDocument();
    expect(screen.queryByText("Paying more")).not.toBeInTheDocument();
  });

  it("says why there is no end where the payment does not reach one", async () => {
    const stuck = { ...loan.projection!, endsIn: null, interestLeft: null, monthsLeft: null };
    outlook({
      ...loan,
      withExtra: null,
      projection: { ...stuck, status: "payment_too_small", interestDue: "1950" },
    });
    expect(
      await screen.findByText(/does not cover the interest, about \$1,950\.00 a month/),
    ).toBeInTheDocument();
    cleanup();
    outlook({ ...loan, withExtra: null, projection: { ...stuck, status: "too_long" } });
    expect(await screen.findByText(/more than 300 years/)).toBeInTheDocument();
    cleanup();
    outlook({ ...loan, owed: "0", withExtra: null, projection: { ...stuck, status: "paid_off" } });
    expect(await screen.findByText("Nothing is owed on this loan.")).toBeInTheDocument();
    expect(screen.queryByText("Worked out from")).not.toBeInTheDocument();
  });

  it("says what is missing, and where to add it unless nothing can be", async () => {
    const bare = { ...loan, projection: null, withExtra: null, loanPayment: null };
    outlook(bare);
    expect(await screen.findByRole("link", { name: "Accounts" })).toHaveAttribute(
      "href",
      "/accounts",
    );
    cleanup();
    outlook(bare, { frozen: true });
    expect(await screen.findByText(/no interest rate and payment saved/)).toBeInTheDocument();
    expect(screen.queryByRole("link", { name: "Accounts" })).not.toBeInTheDocument();
  });

  it("says when nothing was recorded lately, and when what was is far from the terms", async () => {
    outlook({
      ...loan,
      noneForAMonth: true,
      recorded: { months: 3, principal: "2163.6", expectedPrincipal: "818", difference: "more" },
    });
    expect(
      await screen.findByText(/Nothing has been paid off this loan here since/),
    ).toBeInTheDocument();
    expect(
      screen.getByText(
        /\$2,163\.60 came off this loan\. These figures expect \$818\.00\. If that was one extra payment, it is counted already\./,
      ),
    ).toBeInTheDocument();
    cleanup();
    outlook({
      ...loan,
      recorded: { months: 2, principal: "100", expectedPrincipal: "545", difference: "less" },
    });
    expect(
      await screen.findByText(/may include taxes or insurance, or the rate may be wrong/),
    ).toBeInTheDocument();
  });

  it("says the figures did not load, and nothing in their place", async () => {
    outlook(new Response("{}", { status: 500 }));
    expect(await screen.findByText(/Your loan figures did not load/)).toBeInTheDocument();
    expect(screen.queryByText(/Paid off about/)).not.toBeInTheDocument();
  });
});
