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

  it("has of a set balance's own day what was in the books when it was set", () => {
    const [day, before, after] = ["2026-12-10", "2026-12-09", "2026-12-11"];
    const cash = (date: string, amount = "10") => entry({ fromAccountId: "wallet", date, amount });
    const change = (
      was: TransactionDraft | null,
      is: TransactionDraft | null,
      ...there: { stated: boolean }[]
    ) => {
      const on = there.map((said) => ({ accountId: "wallet", ...said }));
      return agreedBalanceChanges(
        [wallet],
        was ? movementsOf(was, on) : [],
        is ? movementsOf(is, on) : [],
      )[0]?.change;
    };
    expect(change(null, cash(day)), "spent later that day").toBeUndefined();
    expect(change(null, cash(before)), "the day before").toBe("-10");
    expect(change(cash(day), cash(day, "15")), "one it had").toBe("-5");
    expect(change(cash(day), null)).toBe("10");
    expect(change(cash(before), cash(day)), "one it had, moved onto its day").toBeUndefined();
    expect(change(cash(day), cash(after))).toBe("10");
    expect(change(cash(after), cash(day)), "one it had not, moved onto its day").toBeUndefined();
    // What the read of an entry says, where its day does not.
    const [had, hadNot] = [{ stated: true }, { stated: false }];
    expect(change(cash(day), cash(day, "15"), hadNot)).toBeUndefined();
    expect(change(cash(day), null, hadNot)).toBeUndefined();
    expect(change(cash(day), cash(before), hadNot)).toBe("-10");
    expect(change(cash(before), cash(day), hadNot)).toBe("10");
    expect(change(cash(after), cash(day), had)).toBe("-10");
    expect(change(null, cash(day), had), "restored").toBe("-10");
    // Moved here from another account, it is new to this one.
    expect(change(entry({ date: day }), cash(day))).toBeUndefined();
  });

  it("counts an entry ticked on a statement whatever its day", () => {
    const on = [{ accountId: "checking", statement: true }];
    const late = (over = {}) => entry({ date: "2026-12-02", ...over });
    const change = (was: TransactionDraft | null, is: TransactionDraft | null, there = on) =>
      agreedBalanceChanges(
        [checking, wallet],
        was ? movementsOf(was, there) : [],
        is ? movementsOf(is, there) : [],
      ).map((changed) => `${changed.account.id} ${changed.change}`);
    expect(change(late(), late({ amount: "45" }))).toEqual(["checking -5"]);
    expect(change(late(), null)).toEqual(["checking 40"]);
    expect(change(null, late())).toEqual(["checking -40"]);
    expect(change(late(), late({ fromAccountId: "wallet" }))).toEqual([
      "checking 40",
      "wallet -40",
    ]);
    expect(change(late(), late({ date: "2026-12-04", payee: "Corner Shop" }))).toEqual([]);
    expect(change(late(), late({ amount: "45" }), [])).toEqual([]);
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
  const inTheBooks = (...drafts: TransactionDraft[]) => accountDatesIn(drafts, []);
  const spans = inTheBooks(
    entry({}),
    entry({ date: "2026-12-04" }),
    entry({ type: "transfer", toAccountId: "card", sourceAmount: "5", date: "2026-11-20" }),
  );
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
    const parts = inTheBooks(
      entry({ legs: [{ accountId: "card", amount: "30" }, { amount: "10" }], date: "2026-10-09" }),
      entry({ fromAccountId: "card", date: "2026-10-02", amount: "4" }),
    );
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
    const early = inTheBooks(entry({}), entry({ date: "2026-11-09" }));
    expect(agreedBalancesAmong(accounts, early, { date: "2026-11-02" })).toEqual([]);
  });

  it("reaches a set balance's own day only for the entries it had", () => {
    const [day, before, after] = ["2026-12-10", "2026-12-09", "2026-12-11"];
    const reachedBy = (
      stated: boolean,
      date: string,
      patch: Parameters<typeof agreedBalancesAmong>[2],
    ) =>
      agreedBalancesAmong(
        [wallet],
        [{ accountId: "wallet", earliest: date, latest: date, countedIn: { stated } }],
        patch,
      ).length === 1;
    expect(reachedBy(true, day, null)).toBe(true);
    expect(reachedBy(false, day, null)).toBe(false);
    expect(reachedBy(false, before, null)).toBe(true);
    // One it had stays in it on any day up to its own, and one it had not is in it from the day before.
    expect(reachedBy(true, before, { date: day })).toBe(false);
    expect(reachedBy(true, after, { date: day })).toBe(true);
    expect(reachedBy(false, before, { date: day })).toBe(true);
    expect(reachedBy(false, day, { date: before })).toBe(true);
    expect(reachedBy(false, after, { date: day })).toBe(false);
    expect(reachedBy(true, day, { type: "deposit" })).toBe(true);
    expect(reachedBy(false, day, { type: "deposit" })).toBe(false);
    // New ones, on their own account or moved to it, came after.
    const cash = (date: string) => entry({ fromAccountId: "wallet", date });
    expect(agreedBalancesAmong([wallet], accountDatesIn([cash(day)]), null)).toEqual([]);
    expect(agreedBalancesAmong([wallet], accountDatesIn([cash(before)]), null)).toHaveLength(1);
    const elsewhere = inTheBooks(entry({ date: day }));
    expect(agreedBalancesAmong([wallet], elsewhere, { accountId: "wallet" })).toEqual([]);
  });

  it("reaches a statement through entries ticked on it from after its day", () => {
    const late = { accountId: "checking", earliest: "2026-12-02", latest: "2026-12-03" };
    const ticked = [{ ...late, countedIn: { statement: true } }];
    const reachedBy = (patch: Parameters<typeof agreedBalancesAmong>[2], among = ticked) =>
      agreedBalancesAmong([checking], among, patch).length === 1;
    expect(reachedBy(null)).toBe(true);
    expect(reachedBy({ type: "deposit" })).toBe(true);
    expect(reachedBy({ accountId: "wallet" })).toBe(true);
    expect(reachedBy({ date: "2026-12-04" })).toBe(false);
    expect(reachedBy({})).toBe(false);
    expect(agreedBalancesAmong([checking], [late], null)).toEqual([]);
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
