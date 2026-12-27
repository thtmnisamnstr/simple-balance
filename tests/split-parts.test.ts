import { describe, expect, it } from "vitest";
import type { Account, Transaction } from "../src/client/api.js";
import {
  movedOn,
  movedParts,
  partAmount,
  partFields,
  partProblem,
  splitInWords,
  splitRemainder,
  withRest,
} from "../src/client/split-parts.js";
import { openedAccounts, withOpenedAccounts } from "../src/client/CsvAccounts.js";
import { splitWithInterest } from "../src/client/SplitAccounts.js";
import {
  recurrenceShapeFromDraft,
  stagedMovedOn,
  stagedMovedParts,
  summarizeStagedDraft,
  templateDraftFromDraft,
  type TransactionFormLeg,
} from "../src/client/staged-draft.js";
import { tagChoice } from "../src/client/tag-choice.js";

const mortgage = "11111111-1111-4111-8111-111111111111";
const checking = "22222222-2222-4222-8222-222222222222";
const interest = "33333333-3333-4333-8333-333333333333";
const euros = "44444444-4444-4444-8444-444444444444";

const accounts = [
  { id: mortgage, name: "Mortgage", currency: "USD" },
  { id: checking, name: "Checking", currency: "USD" },
  { id: euros, name: "Girokonto", currency: "EUR" },
] as Account[];

let keys = 0;
const part = (stored: Record<string, unknown>, about: Partial<TransactionFormLeg> = {}) =>
  ({
    id: "",
    formKey: `k${(keys += 1)}`,
    categoryId: "",
    categoryName: "",
    note: "",
    tags: tagChoice(),
    ...partFields(stored),
    ...about,
  }) satisfies TransactionFormLeg;

describe("a part of a split that is in an account", () => {
  it("is a plain figure and a direction on the form, and signed text on the wire", () => {
    const pension = partFields({ accountId: mortgage, amount: "-300", externalId: "R1" });
    expect(pension).toEqual({
      accountId: mortgage,
      against: true,
      externalId: "R1",
      amount: "300",
    });
    expect(partAmount(pension)).toBe("-300");
    expect(partAmount({ ...pension, against: false })).toBe("300");
  });

  it("leaves a category's part as it is, whatever is stored with it", () => {
    expect(partFields({ amount: "12.5", externalId: "R1" })).toEqual({
      accountId: null,
      against: false,
      externalId: "",
      amount: "12.5",
    });
    // Nothing to be against: the sign of a file's own figure is the file's.
    expect(partAmount(partFields({ amount: "-5" }))).toBe("-5");
  });

  it("keeps an account nobody has chosen apart from no account at all", () => {
    expect(partFields({ accountId: "", amount: "-5" })).toMatchObject({
      accountId: "",
      against: true,
      amount: "5",
    });
  });

  it("is taken from the total the way it ran", () => {
    const salary = partFields({ amount: "2300" });
    const pension = partFields({ accountId: mortgage, amount: "-300" });
    expect(splitRemainder("2000", [salary, pension])).toBe("0");
    expect(splitRemainder("2000", [salary, { ...pension, against: false }])).toBe("-600");
  });

  it("takes what the others leave, and nothing where they leave nothing", () => {
    const principal = { ...partFields({ accountId: mortgage }), takesRest: true };
    const rest = (total: string, amount: string) =>
      withRest(total, [partFields({ amount }), principal])[1]!.amount;
    expect(rest("1896.20", "1625")).toBe("271.2");
    expect(rest("1896.20", "1624.87")).toBe("271.33");
    expect(rest("1896.20", "1900")).toBe("");
    expect(rest("1896.20", "16.")).toBe("");
  });
});

describe("a part an account cannot take", () => {
  const to = (accountId: string) => [
    partFields({ amount: "1" }),
    partFields({ accountId, amount: "1" }),
  ];

  it("is the account the entry is on, or one in another currency", () => {
    expect(partProblem(to(mortgage), accounts, checking)).toBeUndefined();
    expect(partProblem(to(""), accounts, checking)).toBeUndefined();
    expect(partProblem(to(checking), accounts, checking)).toMatch(/already on/);
    expect(partProblem(to(euros), accounts, checking)).toBe(
      'The part for "Girokonto" is in EUR and this transaction is in USD. A split has one currency, so choose another account for that part or record it as a transfer.',
    );
  });

  it("is said of nothing while the entry's own account is still to be chosen", () => {
    expect(partProblem(to(euros), accounts, "")).toBeUndefined();
  });
});

describe("a split in words", () => {
  const entry = (type: Transaction["type"], ...legs: object[]) =>
    ({ type, legs }) as unknown as Transaction;
  const inInterest = { accountId: null, amount: "1625", category: { name: "Interest" } };
  const inMortgage = (amount: string) => ({
    accountId: mortgage,
    amount,
    account: { name: "Mortgage" },
    category: null,
  });

  it("says where each part went, and which way", () => {
    expect(
      splitInWords(movedParts(entry("withdrawal", inMortgage("271.2"), inInterest)), "USD"),
    ).toBe("$271.20 to Mortgage, $1,625.00 Interest");
    expect(splitInWords(movedParts(entry("deposit", inInterest, inMortgage("-300"))), "USD")).toBe(
      "$1,625.00 Interest, $300.00 to Mortgage",
    );
    expect(splitInWords(movedParts(entry("deposit", inMortgage("50"))), "USD")).toBe(
      "$50.00 from Mortgage",
    );
  });

  it("says nothing of a split that is categories alone, which its badge says", () => {
    expect(movedParts(entry("withdrawal", inInterest, inInterest))).toEqual([]);
    // As a 0.2.2 server sends one, with no account to say.
    expect(movedParts(entry("withdrawal", { amount: "1", category: null }))).toEqual([]);
  });

  it("counts the parts past the third", () => {
    const parts = movedParts(
      entry("withdrawal", inMortgage("1"), inInterest, inInterest, inInterest, inInterest),
    );
    expect(splitInWords(parts, "USD")).toMatch(/and 2 more$/);
  });

  it("says the same of a row still waiting, from what its draft holds", () => {
    const draft = {
      type: "withdrawal",
      legs: [
        { accountId: mortgage, amount: "271.2" },
        { categoryId: interest, amount: "1625" },
        { accountId: "", amount: "-5" },
        { categoryName: "Tax" },
      ],
    };
    const names = (id: string) => (id === interest ? "Interest" : undefined);
    expect(splitInWords(stagedMovedParts(draft, accounts, names).slice(0, 2), "USD")).toBe(
      "$271.20 to Mortgage, $1,625.00 Interest",
    );
    expect(splitInWords(stagedMovedParts(draft, accounts, names).slice(2), "USD")).toBe(
      "$5.00 from an account not chosen yet, Tax",
    );
    expect(summarizeStagedDraft(draft as never, accounts).amount).toBeDefined();
  });

  it("names an account a dry run would open, which has no id yet", () => {
    const draft = {
      type: "withdrawal",
      legs: [
        { accountName: "Car loan", amount: "271.20" },
        { categoryId: interest, amount: "1625.00" },
      ],
    };
    const opened = openedAccounts([
      { action: "create", key: "car loan", name: "Car loan", type: "loan", currency: "USD" },
    ]);
    const parts = stagedMovedParts(withOpenedAccounts(draft), opened, () => "Interest");
    expect(splitInWords(parts, "USD")).toBe("$271.20 to Car loan, $1,625.00 Interest");
  });

  it("is the sum of an account's own parts on that account's list", () => {
    const legs = [
      { accountId: mortgage, amount: "271.2" },
      { accountId: mortgage, amount: "100" },
      { accountId: null, amount: "1625" },
    ];
    expect(movedOn(mortgage, "withdrawal", legs)).toEqual({ amount: "371.2", arrived: true });
    expect(movedOn(mortgage, "deposit", legs)).toEqual({ amount: "371.2", arrived: false });
    expect(movedOn(checking, "withdrawal", legs)).toBeNull();
    expect(movedOn(undefined, "withdrawal", legs)).toBeNull();
    expect(
      stagedMovedOn(mortgage, { type: "deposit", legs: [{ accountId: mortgage, amount: "-300" }] }),
    ).toEqual({
      amount: "300",
      arrived: true,
    });
  });
});

describe("a month's interest filled into a split", () => {
  const blank = () => part({});
  const fill = (legs: TransactionFormLeg[], principal: TransactionFormLeg, extras: string | null) =>
    withRest(
      "1896.20",
      splitWithInterest(legs, principal.formKey, { interest: "1625.00", extras, blank: blank() }),
    ).map((leg) => [leg.accountId ? "loan" : leg.categoryName, leg.amount]);

  it("goes in the only category there is, and the principal takes the rest", () => {
    const loan = part({ accountId: mortgage });
    expect(fill([part({ amount: "1896.20" }), loan], loan, null)).toEqual([
      ["", "1625.00"],
      ["loan", "271.2"],
    ]);
  });

  it("goes in the part named for it, before one that is blank", () => {
    const loan = part({ accountId: mortgage, amount: "270" });
    const legs = [
      part({}, { categoryName: "Property tax" }),
      part({ amount: "1626.2" }, { categoryName: "Mortgage interest" }),
      loan,
    ];
    expect(fill(legs, loan, null)[1]).toEqual(["Mortgage interest", "1625.00"]);
  });

  it("goes in the one still blank, before the nearest amount", () => {
    const loan = part({ accountId: mortgage });
    const legs = [
      part({ amount: "100" }, { categoryName: "Fees" }),
      part({}, { categoryName: "Housing" }),
      loan,
    ];
    expect(fill(legs, loan, null)).toEqual([
      ["Fees", "100"],
      ["Housing", "1625.00"],
      ["loan", "171.2"],
    ]);
  });

  it("goes in the nearest amount where nothing is blank or named for it", () => {
    const loan = part({ accountId: mortgage, amount: "270" });
    const legs = [
      part({ amount: "450" }, { categoryName: "Tax" }),
      part({ amount: "1600" }, { categoryName: "Loan cost" }),
      loan,
    ];
    expect(fill(legs, loan, null)).toEqual([
      ["Tax", "450"],
      ["Loan cost", "1625.00"],
      ["loan", ""],
    ]);
  });

  it("makes the parts that are not there", () => {
    const loan = part({ accountId: mortgage });
    expect(fill([loan, part({ accountId: checking })], loan, "50")).toEqual([
      ["", "1625.00"],
      ["loan", "221.2"],
      ["loan", ""],
      ["", "50"],
    ]);
  });
});

describe("a part in an account carried to a template or a schedule", () => {
  const draft = {
    type: "deposit" as const,
    payee: "Employer",
    toAccountId: checking,
    amount: "2000",
    legs: [
      part({ amount: "2300" }, { categoryId: interest }),
      part({ accountId: mortgage, amount: "-300", externalId: "R1" }),
    ],
  };
  const carried = [
    { categoryId: interest, amount: "2300" },
    { accountId: mortgage, amount: "-300" },
  ];

  it("keeps its account and its direction, and leaves its bank's reference behind", () => {
    expect(templateDraftFromDraft(draft).legs).toEqual(carried);
    expect(recurrenceShapeFromDraft(draft).legs).toEqual(carried);
  });

  it("keeps a part left blank beside it, so what is left is not a transfer in disguise", () => {
    const template = templateDraftFromDraft({ ...draft, legs: [part({}), draft.legs[1]!] });
    expect(template.legs).toEqual([{}, carried[1]]);
  });
});
