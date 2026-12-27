import { describe, expect, it } from "vitest";
import type { TransactionDraft } from "../src/shared/domain.js";
import { LEDGER_RAW_FIGURES } from "../src/shared/ledger-file-import.js";
import {
  accountDatesIn,
  type AgreedAccount,
  agreedAccountsSentence,
  agreedBalanceChanges,
  agreedBalancesAmong,
  agreedBalanceSentence,
  looksLikeWrongSign,
  movementsOf,
} from "../src/shared/reconciliation.js";

const checking: AgreedAccount = {
  id: "checking",
  name: "Checking",
  type: "checking",
  currency: "USD",
  reconciledTo: { date: "2026-11-30", balance: "940" },
};
const card: AgreedAccount = {
  id: "card",
  name: "Card",
  type: "credit_card",
  currency: "USD",
  reconciledTo: { date: "2026-10-31", balance: "-500" },
};
const wallet: AgreedAccount = {
  id: "wallet",
  name: "Wallet",
  type: "cash",
  currency: "EUR",
  balanceSetTo: { date: "2026-12-10", balance: "35" },
};
const accounts = [checking, card, wallet];

const entry = (over: Record<string, unknown>) =>
  ({
    type: "withdrawal",
    date: "2026-11-05",
    payee: "Grocer",
    description: null,
    amount: "40",
    fromAccountId: "checking",
    ...over,
  }) as TransactionDraft;
const said = (before: TransactionDraft | null, after: TransactionDraft | null) =>
  agreedBalanceChanges(
    accounts,
    before ? movementsOf(before) : [],
    after ? movementsOf(after) : [],
  ).map((changed) => agreedBalanceSentence(changed, LEDGER_RAW_FIGURES));

/** The form says it before a save and the server in its answer, from here. */
describe("what one change does to a balance somebody agreed", () => {
  it("says by how much, in what the account is", () => {
    expect(said(entry({}), entry({ amount: "60" }))).toEqual([
      "You reconciled Checking to 940 USD on 2026-11-30. This takes 20 USD off what it held then.",
    ]);
    expect(said(entry({}), null)).toEqual([
      "You reconciled Checking to 940 USD on 2026-11-30. This adds 40 USD to what it held then.",
    ]);
  });

  it("speaks of what is owed on a card, and in credit where nothing is", () => {
    const spent = entry({ fromAccountId: "card", date: "2026-10-31" });
    expect(said(null, spent)).toEqual([
      "You reconciled Card to 500 USD owed on 2026-10-31. This adds 40 USD to what was owed then.",
    ]);
    const paid = { ...card, reconciledTo: { date: "2026-10-31", balance: "12" } };
    const [changed] = agreedBalanceChanges([paid], movementsOf(spent), []);
    expect(agreedBalanceSentence(changed!, LEDGER_RAW_FIGURES)).toBe(
      "You reconciled Card to 12 USD in credit on 2026-10-31. This takes 40 USD off what was owed then.",
    );
  });

  it("names both accounts of a transfer, each in what reached it", () => {
    const converted = entry({
      type: "transfer",
      fromAccountId: "checking",
      toAccountId: "wallet",
      sourceAmount: "40",
      destinationAmount: "35",
    });
    expect(said(null, converted)).toEqual([
      "You reconciled Checking to 940 USD on 2026-11-30. This takes 40 USD off what it held then.",
      "You set the balance of Wallet to 35 EUR on 2026-12-10. This adds 35 EUR to what it held then.",
    ]);
  });

  it("names an account a part of a split is in, for that part alone", () => {
    const loan = { ...card, id: "loan", name: "Loan", type: "loan" as const };
    const about = (before: TransactionDraft | null, after: TransactionDraft | null) =>
      agreedBalanceChanges(
        [checking, loan],
        before ? movementsOf(before) : [],
        after ? movementsOf(after) : [],
      ).map((changed) => agreedBalanceSentence(changed, LEDGER_RAW_FIGURES));
    const payment = (principal: string, interest: string, over = {}) =>
      entry({
        date: "2026-10-05",
        legs: [
          { accountId: "loan", amount: principal },
          { categoryId: "c1", amount: interest },
          // Whose account somebody has yet to choose.
          { accountId: "", amount: "0" },
        ],
        ...over,
      });
    expect(about(payment("30", "10"), payment("31", "9"))).toEqual([
      "You reconciled Loan to 500 USD owed on 2026-10-31. This takes 1 USD off what was owed then.",
    ]);
    expect(about(payment("30", "10"), null)).toHaveLength(2);
    // Money that came in with some of it from the loan, and pay with some put on it.
    const received = (amount: string) =>
      payment(amount, "10", {
        type: "deposit",
        fromAccountId: undefined,
        toAccountId: "savings",
      });
    expect(about(null, received("30"))).toEqual([
      "You reconciled Loan to 500 USD owed on 2026-10-31. This adds 30 USD to what was owed then.",
    ]);
    expect(about(null, received("-30"))).toEqual([
      "You reconciled Loan to 500 USD owed on 2026-10-31. This takes 30 USD off what was owed then.",
    ]);
  });

  it("says nothing where the balance on that day is what it was", () => {
    const others = { payee: "Greengrocer", categoryId: "c1", notes: "Apples", date: "2026-11-30" };
    expect(said(entry({}), entry(others))).toEqual([]);
    expect(said(null, entry({ date: "2026-12-01" }))).toEqual([]);
    expect(said(null, entry({ fromAccountId: "never-agreed" }))).toEqual([]);
  });

  it("says an account once, for the statement rather than the balance set since", () => {
    const both = { ...checking, balanceSetTo: { date: "2026-12-10", balance: "900" } };
    const changed = (date: string) =>
      agreedBalanceChanges([both], [], movementsOf(entry({ date }))).map(({ kind }) => kind);
    expect(changed("2026-11-05")).toEqual(["statement"]);
    expect(changed("2026-12-05")).toEqual(["stated"]);
  });
});

describe("what a change to many entries does to them", () => {
  const spans = accountDatesIn([
    entry({}),
    entry({ date: "2026-12-04" }),
    entry({ type: "transfer", toAccountId: "card", sourceAmount: "5", date: "2026-11-20" }),
  ]);
  const reached = (patch: Parameters<typeof agreedBalancesAmong>[2]) =>
    agreedBalancesAmong(accounts, spans, patch).map(({ account }) => account.id);

  it("keeps the first and last day on each account", () => {
    expect(spans).toEqual([
      { accountId: "checking", earliest: "2026-11-05", latest: "2026-12-04" },
      { accountId: "card", earliest: "2026-11-20", latest: "2026-11-20" },
    ]);
  });

  it.each<[string, Parameters<typeof agreedBalancesAmong>[2], string[]]>([
    ["deleting them, or adding them", null, ["checking"]],
    ["a new category alone", {}, []],
    ["a day after everything agreed", { date: "2026-12-20" }, ["checking"]],
    ["a day before it, for the one that was not", { date: "2026-10-01" }, ["checking", "card"]],
    ["another account, on both", { accountId: "wallet" }, ["checking", "wallet"]],
    ["the other direction", { type: "deposit" }, ["checking"]],
  ])("reaches what %s would change", (_, patch, expected) => {
    expect(reached(patch)).toEqual(expected);
  });

  it("leaves the parts of a split where they are when the entries change account", () => {
    const parts = accountDatesIn([
      entry({ legs: [{ accountId: "card", amount: "30" }, { amount: "10" }], date: "2026-10-09" }),
      entry({ fromAccountId: "card", date: "2026-10-02", amount: "4" }),
    ]);
    expect(parts).toEqual([
      { accountId: "checking", earliest: "2026-10-09", latest: "2026-10-09" },
      { accountId: "card", earliest: "2026-10-09", latest: "2026-10-09", part: true },
      { accountId: "card", earliest: "2026-10-02", latest: "2026-10-02" },
    ]);
    const reachedBy = (patch: Parameters<typeof agreedBalancesAmong>[2], among = parts) =>
      agreedBalancesAmong(accounts, among, patch).map(({ account }) => account.id);
    expect(reachedBy({ accountId: "wallet" }, parts.slice(0, 2))).toEqual(["checking", "wallet"]);
    expect(reachedBy({ date: "2026-12-20" }, parts.slice(0, 2))).toEqual(["checking", "card"]);
    expect(reachedBy(null, parts.slice(0, 2))).toEqual(["checking", "card"]);
    // One that is on the account itself does leave it.
    expect(reachedBy({ accountId: "wallet" })).toEqual(["checking", "card", "wallet"]);
  });

  it("does not speak of a day every one was already up to", () => {
    const early = accountDatesIn([entry({}), entry({ date: "2026-11-09" })]);
    expect(agreedBalancesAmong(accounts, early, { date: "2026-11-02" })).toEqual([]);
  });

  it("is one sentence however many there are", () => {
    const some = agreedBalancesAmong(accounts, spans, { date: "2026-10-01" });
    expect(agreedAccountsSentence(some, LEDGER_RAW_FIGURES)).toBe(
      "You reconciled Checking to 940 USD on 2026-11-30 and reconciled Card to 500 USD owed on 2026-10-31. This changes what they held then.",
    );
    expect(agreedAccountsSentence([], LEDGER_RAW_FIGURES)).toBeNull();
  });
});

describe("a balance typed with the wrong sign", () => {
  it.each([
    ["500", "-500", true],
    ["500", "-480", true],
    ["500", "-300", false],
    ["-500", "-500", false],
    ["0", "0", false],
    ["0.0000000000000001", "-0.0000000000000001", true],
  ])("%s against %s in the books: %s", (statement, book, wrong) => {
    expect(looksLikeWrongSign(statement, book)).toBe(wrong);
  });
});
