/** Billing on, for this file only, so that a lapsed plan can freeze an account. */
const billingEnvironment = {
  SB_BILLING_ENABLED: "true",
  STRIPE_SECRET_KEY: "sk_test_report_narrowing",
  STRIPE_PUBLISHABLE_KEY: "pk_test_report_narrowing",
  STRIPE_WEBHOOK_SECRET: "whsec_report_narrowing",
  STRIPE_PRICE_MONTHLY_ID: "price_monthly",
  STRIPE_PRICE_YEARLY_ID: "price_yearly",
} as const;
const originalEnvironment = Object.fromEntries(
  Object.keys(billingEnvironment).map((key) => [key, process.env[key]]),
);
Object.assign(process.env, billingEnvironment);

import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  flowReportNames,
  isFlowReport,
  reportBuckets,
  reportNames,
  type Actor,
} from "../../src/shared/domain.js";
import { getDb } from "../../src/server/db/client.js";
import { billingOverrides, user } from "../../src/server/db/schema.js";
import { getAccountStatement } from "../../src/server/services/account-statement.js";
import {
  createAccount,
  getAccount,
  listAccounts,
  setAccountArchived,
} from "../../src/server/services/accounts.js";
import { createCategory } from "../../src/server/services/categories.js";
import { canonicalDecimal, decimal } from "../../src/server/services/helpers.js";
import { getReportEntries } from "../../src/server/services/report-entries.js";
import { getAccountRegister, getReport } from "../../src/server/services/reports.js";
import {
  createTransaction,
  setTransactionDeleted,
  updateTransaction,
} from "../../src/server/services/transactions.js";
import { scratchDatabase } from "./support/scratch-database.js";

const connection = process.env.TEST_DATABASE_URL;
const integration = describe.skipIf(!connection);
const database = scratchDatabase("report_narrowing");
const actor: Actor = { userId: "narrowing-user", source: "web" };
const stranger: Actor = { userId: "narrowing-stranger", source: "web" };

/** Leap years on neither side, and a today with something dated after it. */
const TODAY = "2026-06-15";
const at = (day: string) => vi.setSystemTime(new Date(`${day}T12:00:00Z`));

let keySeed = 0;
const nextKey = () => `narrowing-${String((keySeed += 1)).padStart(6, "0")}`;

const accounts: Record<string, string> = {};
const categories: Record<string, string> = {};
const tags: Record<string, string> = {};
const entries: Record<string, { id: string; version: number }> = {};

type Report = Awaited<ReturnType<typeof getReport>>;
type Line = Record<string, unknown>;

const sum = (values: readonly string[]) =>
  canonicalDecimal(values.reduce((total, value) => total.plus(value), decimal("0")));
const plus = (left: string | undefined, right: string | undefined) =>
  canonicalDecimal(decimal(left ?? "0").plus(right ?? "0"));

async function record(name: string, draft: Line) {
  const { type, from, to, category, legs, ...rest } = draft as {
    type: string;
    from?: string;
    to?: string;
    category?: string;
    legs?: { category?: string; amount: string }[];
  } & Line;
  const made = await createTransaction(
    actor,
    {
      type,
      payee: name,
      ...rest,
      ...(from ? { fromAccountId: accounts[from] } : {}),
      ...(to ? { toAccountId: accounts[to] } : {}),
      ...(category ? { categoryId: categories[category] } : {}),
      ...(legs
        ? {
            legs: legs.map((leg) => ({
              amount: leg.amount,
              ...(leg.category ? { categoryId: categories[leg.category] } : {}),
            })),
          }
        : {}),
    } as never,
    nextKey(),
  );
  entries[name] = { id: made.id, version: made.version };
  return made;
}

const paid = async (until: Date | null) => {
  await getDb().delete(billingOverrides).where(eq(billingOverrides.userId, actor.userId));
  if (until) {
    await getDb().insert(billingOverrides).values({
      userId: actor.userId,
      plan: "plus",
      expiresAt: until,
      reason: "report-narrowing fixture",
      operator: "test",
    });
  }
};

/** Every row of a report as key to values, currencies kept apart, and rows of nothing left out. */
function matrix(report: Report, pick: "values" | "previousValues" = "values") {
  const cells = new Map<string, string[]>();
  for (const { currency, rows } of report.currencies) {
    for (const row of rows) {
      const values = row[pick] ?? [];
      if (values.some((value) => value !== "0")) cells.set(`${currency} ${row.key}`, values);
    }
  }
  return Object.fromEntries([...cells].sort(([left], [right]) => left.localeCompare(right)));
}

function added(reports: readonly Report[], pick: "values" | "previousValues" = "values") {
  const cells: Record<string, string[]> = {};
  for (const report of reports) {
    for (const [key, values] of Object.entries(matrix(report, pick))) {
      cells[key] = values.map((value, index) => plus(cells[key]?.[index], value));
    }
  }
  return Object.fromEntries(
    Object.entries(cells)
      .filter(([, values]) => values.some((value) => value !== "0"))
      .sort(([left], [right]) => left.localeCompare(right)),
  );
}

const run = (query: Line, includeArchived = false) => getReport(actor, query, includeArchived);
const rowOf = (report: Report, key: string, currency = "USD") =>
  report.currencies
    .find((entry) => entry.currency === currency)
    ?.rows.find((row) => row.key === key);

integration("reports of some of the accounts", () => {
  beforeAll(async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    at(TODAY);
    await database.create();
    await getDb()
      .insert(user)
      .values(
        [actor, stranger].map(({ userId }) => ({
          id: userId,
          name: userId,
          email: `${userId}@example.com`,
          emailVerified: true,
        })),
      );
    await paid(new Date("2099-01-01"));
    for (const [name, type, currency, openingDate, openingBalance] of [
      ["Checking", "checking", "USD", "2025-01-01", "1000"],
      ["Savings", "savings", "USD", "2025-01-01", "500"],
      ["Card", "credit_card", "USD", "2025-01-01", "-120.5"],
      ["Euro", "checking", "EUR", "2025-03-01", "200"],
      ["Broker", "investment", "USD", "2025-01-01", "0"],
      ["Old", "checking", "USD", "2025-01-01", "300"],
    ] as const) {
      const account = await createAccount(actor, {
        name,
        type,
        currency,
        openingDate,
        openingBalance,
      });
      accounts[name] = account.id;
    }
    for (const [name, kind] of [
      ["Food", "expense"],
      ["Household", "expense"],
      ["Travel", "expense"],
      ["Salary", "income"],
    ] as const) {
      categories[name] = (await createCategory(actor, { name, kind })).id;
    }

    for (const [name, date, amount] of [
      ["Pay 2025", "2025-02-28", "2900"],
      ["Pay", "2026-02-27", "3000"],
      ["Pay after today", "2026-07-31", "3000"],
    ] as const) {
      await record(name, { type: "deposit", date, amount, to: "Checking", category: "Salary" });
    }
    await record("Grocer 2025", {
      type: "withdrawal",
      date: "2025-02-10",
      amount: "80.10",
      from: "Checking",
      category: "Food",
    });
    await record("Trip 2025", {
      type: "withdrawal",
      date: "2025-04-04",
      amount: "640",
      from: "Card",
      category: "Travel",
    });
    await record("Grocer", {
      type: "withdrawal",
      date: "2026-02-10",
      amount: "95.25",
      from: "Card",
      category: "Food",
    });
    await record("Hardware shop", {
      type: "withdrawal",
      date: "2026-03-05",
      amount: "150",
      from: "Checking",
      legs: [
        { category: "Food", amount: "90" },
        { category: "Household", amount: "40" },
        { amount: "20" },
      ],
    });
    await record("Grocer refund", {
      type: "deposit",
      date: "2026-03-09",
      amount: "12.25",
      to: "Card",
      category: "Food",
    });
    await record("Unfiled", {
      type: "withdrawal",
      date: "2026-04-01",
      amount: "33.33",
      from: "Savings",
    });
    await record("To savings", {
      type: "transfer",
      date: "2026-03-01",
      from: "Checking",
      to: "Savings",
      sourceAmount: "250",
    });
    await record("Pay the card", {
      type: "transfer",
      date: "2026-04-20",
      from: "Checking",
      to: "Card",
      sourceAmount: "100",
    });
    await record("Invest", {
      type: "transfer",
      date: "2026-04-21",
      from: "Savings",
      to: "Broker",
      sourceAmount: "75",
    });
    await record("Euros", {
      type: "transfer",
      date: "2026-05-02",
      from: "Checking",
      to: "Euro",
      sourceAmount: "110",
      destinationAmount: "100",
    });
    await record("Hotel", {
      type: "withdrawal",
      date: "2026-05-03",
      amount: "61",
      from: "Euro",
      category: "Travel",
    });
    await record("Old shop", {
      type: "withdrawal",
      date: "2025-05-05",
      amount: "44",
      from: "Old",
      category: "Household",
    });
    await record("Old to savings", {
      type: "transfer",
      date: "2026-01-05",
      from: "Old",
      to: "Savings",
      sourceAmount: "56",
    });

    // Moved to another account and another month since it was written, so the
    // postings it left behind are still there and come to nothing.
    const moved = await record("Written on the wrong account", {
      type: "withdrawal",
      date: "2026-01-20",
      amount: "17",
      from: "Checking",
      category: "Food",
    });
    const corrected = await updateTransaction(actor, moved.id, {
      expectedVersion: moved.version,
      draft: {
        type: "withdrawal",
        date: "2026-02-20",
        payee: "Moved",
        amount: "18",
        fromAccountId: accounts.Savings,
        categoryId: categories.Household,
      },
    });
    entries.Moved = { id: corrected.id, version: corrected.version };
    const gone = await record("Deleted", {
      type: "withdrawal",
      date: "2026-03-03",
      amount: "999",
      from: "Checking",
      category: "Food",
    });
    await setTransactionDeleted(actor, gone.id, gone.version, true);

    const old = await getAccount(actor, accounts.Old!);
    await setAccountArchived(actor, old.id, old.version, true);
    // The plan lapses with five accounts live, so two of them freeze.
    await paid(null);

    for (const name of ["Work", "Lisbon", "Unused"]) {
      const made = await getDb().execute(sql`
        insert into tag (user_id, name, normalized_name)
        values (${actor.userId}, ${name}, ${name.toLowerCase()}) returning id
      `);
      tags[name] = String(made.rows[0]!.id);
    }
    const tagged = (name: string, ...given: string[]) =>
      getDb().execute(sql`
        update ledger_transaction set tag_ids = array[${sql.join(
          given.map((tag) => sql`${tags[tag]}::uuid`),
          sql`, `,
        )}] where user_id = ${actor.userId} and id = ${entries[name]!.id}::uuid
      `);
    await tagged("Trip 2025", "Lisbon");
    await tagged("Hotel", "Lisbon", "Work");
    await tagged("Hardware shop", "Work");
    await tagged("Pay", "Work");
    // The part for the house carries the entry's own tag again and one more.
    await getDb().execute(sql`
      update transaction_leg
      set tag_ids = array[${tags.Work}::uuid, ${tags.Lisbon}::uuid]
      where user_id = ${actor.userId}
        and transaction_id = ${entries["Hardware shop"]!.id}::uuid
        and category_id = ${categories.Household}::uuid
    `);
  });

  afterAll(async () => {
    vi.useRealTimers();
    await database.drop();
    for (const [key, value] of Object.entries(originalEnvironment)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  it("starts from a ledger with an archived account and frozen ones", async () => {
    const listed = await listAccounts(actor, undefined, true);
    expect(listed.filter((account) => account.frozen).map(({ name }) => name).length).toBe(2);
    expect(listed.filter((account) => account.archivedAt).map(({ name }) => name)).toEqual(["Old"]);
  });

  const partitions = () => {
    const { Checking, Savings, Card, Euro, Broker, Old } = accounts as Record<string, string>;
    return {
      "one account at a time": Object.values(accounts).map((id) => [id]),
      "two halves": [
        [Checking!, Euro!, Old!],
        [Savings!, Card!, Broker!],
      ],
    };
  };

  for (const report of reportNames) {
    it(`adds the parts of ${report} up to the whole, at every bucket`, async () => {
      let compared = 0;
      for (const bucket of reportBuckets) {
        for (const includeArchived of [false, true]) {
          for (const range of [{}, { start: "2026-02-10", end: "2026-12-31" }]) {
            const query = { report, bucket, ...range };
            const whole = await run(query, includeArchived);
            for (const [how, parts] of Object.entries(partitions())) {
              const reports = await Promise.all(
                parts.map((accountIds) => run({ ...query, accountIds }, includeArchived)),
              );
              const label = `${report} by ${bucket}, ${how}, archived ${includeArchived}`;
              for (const part of reports) expect(part.buckets, label).toEqual(whole.buckets);
              expect(added(reports), label).toEqual(matrix(whole));
              for (const { currency, totals } of whole.currencies) {
                const parted = reports.flatMap(
                  (part) =>
                    part.currencies.find((entry) => entry.currency === currency)?.totals ?? [],
                );
                expect(
                  totals.map((_, column) =>
                    sum(parted.filter((__, index) => index % totals.length === column)),
                  ),
                  label,
                ).toEqual(totals);
              }
              compared += Object.keys(matrix(whole)).length;
            }
          }
        }
      }
      expect(compared).toBeGreaterThan(0);
    });
  }

  it("totals zero in every currency of a chosen trial balance, and names the other side", async () => {
    const report = await run({ report: "trial-balance", accountIds: [accounts.Checking] });
    for (const { totals } of report.currencies) {
      expect(totals.every((total) => total === "0")).toBe(true);
    }
    // 250 to savings and 100 to the card. The 110 that became euros settles
    // through currency exchange, which is a row of its own.
    expect(rowOf(report, "transfers")).toMatchObject({
      label: "Transfers with other accounts",
      total: "350",
    });
    expect(report.currencies.map(({ currency }) => currency)).toEqual(["USD"]);

    const both = await run({
      report: "trial-balance",
      accountIds: [accounts.Checking, accounts.Savings, accounts.Card],
    });
    // 75 to the broker, and 56 from the old account the other way.
    expect(rowOf(both, "transfers")?.total).toBe("19");
    expect(rowOf(await run({ report: "trial-balance" }), "transfers")).toBeUndefined();
  });

  it("counts an entry where it is now and nowhere it has been", async () => {
    const on = async (name: string) =>
      rowOf(
        await run({ report: "categories", start: "2026-01-01", accountIds: [accounts[name]] }),
        `expense:${categories.Household}`,
      )?.total;
    expect(await on("Savings")).toBe("18");
    expect(await on("Checking")).toBe("40");
  });

  it("refuses an account that is not here, and one of the server's own", async () => {
    const [equity] = (
      await getDb().execute(sql`
        select id from ledger_account
        where user_id = ${actor.userId} and system_kind = 'equity' limit 1
      `)
    ).rows;
    for (const id of ["0b0f3f1e-0000-4000-8000-000000000001", String(equity!.id)]) {
      await expect(
        run({ report: "net-worth", accountIds: [accounts.Checking, id] }),
      ).rejects.toMatchObject({ code: "NOT_FOUND", details: { missing: { accountIds: [id] } } });
    }
    // Somebody else's is answered as one that is nowhere.
    await expect(
      getReport(stranger, { report: "net-worth", accountIds: [accounts.Checking] }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
  });

  describe("by tag", () => {
    const year = { start: "2026-01-01", end: TODAY };

    it("counts an entry's tag on every part of it, and one on both once", async () => {
      const report = await run({ report: "tags", ...year });
      const usd = report.currencies.find(({ currency }) => currency === "USD")!;
      expect(Object.fromEntries(usd.rows.map((row) => [row.label, row.total]))).toEqual({
        "Work (income)": "3000",
        // All 150 of the split, although 40 of it says so twice.
        "Work (expense)": "150",
        Lisbon: "40",
        // 95.25 - 12.25 refunded, 33.33 with no category and 18.
        "No tag": "134.33",
      });
      expect(usd.rows.at(-1)?.label).toBe("No tag");
      expect(usd.totals).toEqual([]);
    });

    it("narrows income and spending to the entries that carry one", async () => {
      const spent = await run({
        report: "income-expense",
        bucket: "none",
        ...year,
        tagIds: [tags.Lisbon],
      });
      // The house part of the split and nothing else of it.
      expect(rowOf(spent, "expense")?.total).toBe("-40");
      expect(rowOf(spent, "expense", "EUR")?.total).toBe("-61");
      expect(rowOf(spent, "income")).toBeUndefined();

      const either = await run({
        report: "categories",
        ...year,
        tagIds: [tags.Lisbon, tags.Work],
        accountIds: [accounts.Checking],
      });
      expect(rowOf(either, `expense:${categories.Food}`)?.total).toBe("90");
      expect(rowOf(either, `expense:${categories.Household}`)?.total).toBe("40");
      expect(
        (await run({ report: "categories", ...year, tagIds: [tags.Unused] })).currencies,
      ).toEqual([]);
    });

    it("is refused, with the reason, on a report of what accounts hold", async () => {
      for (const report of reportNames.filter((name) => !isFlowReport(name))) {
        await expect(run({ report, tagIds: [tags.Work] }), report).rejects.toMatchObject({
          code: "VALIDATION_ERROR",
          message: expect.stringContaining("a tag is on an entry"),
        });
      }
    });
  });

  describe("beside the year before", () => {
    it("sets every column beside the same days a year earlier", async () => {
      for (const report of reportNames) {
        for (const bucket of ["none", "month", "quarter", "year"] as const) {
          const asked = { report, bucket, start: "2026-02-01", end: "2026-05-31" };
          const both = await run({ ...asked, compare: "previous-year" });
          const then = await run({ report, bucket, start: "2025-02-01", end: "2025-05-31" });
          const now = await run(asked);
          const label = `${report} by ${bucket}`;
          expect(matrix(both), label).toEqual(matrix(now));
          expect(matrix(both, "previousValues"), label).toEqual(matrix(then));
          expect(both.previousBuckets, label).toEqual(then.buckets);
          expect(both.previousBuckets, label).toHaveLength(both.buckets.length);
        }
      }
    });

    it("keeps a row either year has, at nothing on the other side", async () => {
      const report = await run({
        report: "categories",
        start: "2026-02-01",
        end: "2026-04-30",
        compare: "previous-year",
      });
      expect(rowOf(report, `expense:${categories.Travel}`)).toMatchObject({
        total: "0",
        previousTotal: "640",
      });
      expect(rowOf(report, `expense:${categories.Household}`)).toMatchObject({
        total: "58",
        previousTotal: "0",
      });
      const [usd] = report.currencies;
      expect(usd!.previousTotals).toHaveLength(1);
    });

    it("says nothing of it when it was not asked for", async () => {
      const report = await run({ report: "categories" });
      expect(report).not.toHaveProperty("previousBuckets");
      expect(report.currencies[0]).not.toHaveProperty("previousTotals");
      expect(report.currencies[0]!.rows[0]).not.toHaveProperty("previousValues");
    });

    it("is refused by the week, which falls on other days", async () => {
      await expect(
        run({ report: "categories", bucket: "week", compare: "previous-year" }),
      ).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
    });
  });

  describe("the entries behind a figure", () => {
    it("add up to it, on every row, however the report was narrowed", async () => {
      let checked = 0;
      for (const report of flowReportNames) {
        for (const narrowed of [
          {},
          { accountIds: [accounts.Checking, accounts.Euro] },
          { tagIds: [tags.Work] },
          { accountIds: [accounts.Checking], tagIds: [tags.Lisbon] },
        ]) {
          for (const includeArchived of [false, true]) {
            const query = { start: "2025-01-01", report, ...narrowed };
            const figures = await run({ ...query, bucket: "none" }, includeArchived);
            for (const { currency, rows } of figures.currencies) {
              for (const row of rows) {
                const behind = await getReportEntries(
                  actor,
                  { ...query, row: row.key, currency },
                  includeArchived,
                );
                expect(
                  sum(behind.entries.map((entry) => entry.amount)),
                  `${report} ${currency} ${row.label}`,
                ).toBe(row.total);
                expect(new Set(behind.entries.map((entry) => entry.row))).toEqual(
                  new Set([row.key]),
                );
                checked += 1;
              }
            }
          }
        }
      }
      expect(checked).toBeGreaterThan(30);
    });

    it("list a corrected entry once, a deleted one never and none after today", async () => {
      const { entries: listed, asOf } = await getReportEntries(actor, {
        report: "income-expense",
        start: "2026-01-01",
      });
      expect(asOf).toBe(TODAY);
      expect(listed.filter(({ payee }) => payee === "Moved")).toEqual([
        expect.objectContaining({ date: "2026-02-20", amount: "-18", accountName: "Savings" }),
      ]);
      const payees = listed.map(({ payee }) => payee);
      expect(payees).not.toContain("Deleted");
      expect(payees).not.toContain("Pay after today");
      expect(listed.map(({ date }) => date)).toEqual(listed.map(({ date }) => date).sort());
    });

    it("name the part of a split and what it is filed under", async () => {
      const { entries: listed } = await getReportEntries(actor, {
        report: "categories",
        start: "2026-03-05",
        end: "2026-03-05",
      });
      expect(listed.map(({ rowLabel, amount }) => [rowLabel, amount])).toEqual([
        ["Food", "90"],
        ["Household", "40"],
        ["Uncategorized", "20"],
      ]);
      expect(new Set(listed.map(({ legId }) => legId)).size).toBe(3);
    });

    it("refuse a row from another report rather than answering with nothing", async () => {
      for (const [report, row] of [
        ["income-expense", `expense:${categories.Food}`],
        ["categories", "expense:untagged"],
        ["tags", "expense:uncategorized"],
      ]) {
        await expect(getReportEntries(actor, { report, row }), row).rejects.toMatchObject({
          code: "VALIDATION_ERROR",
        });
      }
      await expect(
        getReportEntries(actor, { report: "categories", row: `expense:${"-".repeat(36)}` }),
      ).rejects.toThrow(/named by its key/);
    });

    it("refuse a range of more than the limit, with both numbers", async () => {
      await expect(
        getReportEntries(actor, { report: "categories" }, false, 3),
      ).rejects.toMatchObject({ details: { limit: 3, entryCount: expect.any(Number) } });
    });

    it("are only ever this person's own", async () => {
      expect((await getReportEntries(stranger, { report: "categories" })).entries).toEqual([]);
    });
  });

  describe("an account statement", () => {
    const statement = (name: string, range: Line = {}, limit?: number) =>
      getAccountStatement(actor, accounts[name]!, range, limit);

    it("adds up, and agrees with the register, on every account and window", async () => {
      for (const name of Object.keys(accounts)) {
        for (const range of [
          {},
          { start: "2025-01-02" },
          { start: "2026-02-01", end: "2026-03-31" },
          { start: "2026-06-15", end: "2026-12-31" },
          { start: "2027-01-01", end: "2027-12-31" },
        ]) {
          const read = await statement(name, range);
          const register = await getAccountRegister(actor, accounts[name]!, range);
          const label = `${name} ${JSON.stringify(range)}`;
          expect(read.openingBalance, label).toBe(register.openingBalance);
          expect(read.closingBalance, label).toBe(register.closingBalance);
          expect(read.asOf, label).toBe(register.asOf);
          expect(
            sum([
              read.openingBalance,
              read.openedWith,
              read.moneyIn,
              canonicalDecimal(decimal(read.moneyOut).negated()),
              read.closedOut,
            ]),
            label,
          ).toBe(read.closingBalance);
        }
      }
    });

    it("lists what happened between, with the balance after each", async () => {
      const read = await statement("Checking", { start: "2026-03-01", end: "2026-04-30" });
      expect(
        read.entries.map(({ date, payee, categories: filed, otherAccount, amount }) => [
          date,
          payee,
          filed,
          otherAccount,
          amount,
        ]),
      ).toEqual([
        ["2026-03-01", "To savings", [], "Savings", "-250"],
        ["2026-03-05", "Hardware shop", ["Food", "Household"], null, "-150"],
        ["2026-04-20", "Pay the card", [], "Card", "-100"],
      ]);
      expect(read).toMatchObject({ moneyIn: "0", moneyOut: "500", openedWith: "0" });
      expect(read.entries.at(-1)!.balance).toBe(read.closingBalance);
    });

    it("lists a corrected entry once, on the account and day it is on now", async () => {
      const payees = async (name: string) =>
        (await statement(name)).entries.map(({ payee }) => payee);
      expect(await payees("Checking")).not.toContain("Moved");
      expect(await payees("Checking")).not.toContain("Deleted");
      expect((await payees("Savings")).filter((payee) => payee === "Moved")).toHaveLength(1);
    });

    it("keeps opening and archiving an account out of money in and out", async () => {
      const read = await statement("Old");
      expect(read).toMatchObject({
        openingBalance: "0",
        openedWith: "300",
        moneyIn: "0",
        moneyOut: "100",
        closedOut: "-200",
        closingBalance: "0",
      });
      expect(read.entries.map(({ origin }) => origin)).toEqual([
        "opening",
        "transaction",
        "transaction",
        "closing",
      ]);
    });

    it("refuses more than its limit, and an account that is not theirs", async () => {
      await expect(statement("Checking", {}, 2)).rejects.toMatchObject({
        details: { limit: 2, entryCount: 8 },
      });
      await expect(getAccountStatement(stranger, accounts.Checking!, {})).rejects.toMatchObject({
        code: "NOT_FOUND",
      });
    });
  });
});
