import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { Actor } from "../../src/shared/domain.js";
import { getDb } from "../../src/server/db/client.js";
import { user } from "../../src/server/db/schema.js";
import { createAccount, listAccounts } from "../../src/server/services/accounts.js";
import { createCategory } from "../../src/server/services/categories.js";
import { canonicalDecimal, decimal } from "../../src/server/services/helpers.js";
import { getReport } from "../../src/server/services/reports.js";
import {
  commitStages,
  createStage,
  listStages,
  updateStage,
} from "../../src/server/services/staging.js";
import { getSummary } from "../../src/server/services/summary.js";
import {
  createTransaction,
  getTransaction,
  setTransactionDeleted,
  updateTransaction,
} from "../../src/server/services/transactions.js";
import { scratchDatabase } from "./support/scratch-database.js";

const integration = describe.skipIf(!process.env.TEST_DATABASE_URL);
const database = scratchDatabase("split_part_adjustments");
const key = () => randomUUID();

/**
 * An entry that makes a balance right, whose missing money turns out to have
 * gone to an account. The marker is for money nobody can explain, so what is
 * left of a split counts as it does in any other, and one that only moved money
 * has nothing to mark.
 */
let actor: Actor;
let accounts: Record<string, string>;
let categories: Record<string, string>;

type Extra = Record<string, unknown>;
const adjusting = (extra: Extra = {}) => ({
  type: "withdrawal",
  date: "2026-03-31",
  payee: "Balance adjustment",
  fromAccountId: accounts.Checking,
  amount: "500",
  ...extra,
});
const enter = (draft: Extra) =>
  createTransaction(
    actor,
    draft as unknown as Parameters<typeof createTransaction>[1],
    key(),
    true,
  );
const edit = async (id: string, draft: Extra) =>
  updateTransaction(actor, id, {
    expectedVersion: (await getTransaction(actor, id)).version,
    allowDuplicate: true,
    draft,
  } as unknown as Parameters<typeof updateTransaction>[2]);
/** What one entry has on each account now, a counter-account by its kind. */
const posted = async (id: string) => {
  const { rows } = await getDb().execute<{ name: string; amount: string }>(sql`
    select coalesce(a.system_kind::text, a.name) as name, sum(p.amount)::text as amount
    from posting p join ledger_account a on a.user_id = p.user_id and a.id = p.account_id
    where p.user_id = ${actor.userId} and p.transaction_id = ${id}::uuid
    group by 1 having sum(p.amount) <> 0
  `);
  return Object.fromEntries(rows.map(({ name, amount }) => [name, Number(amount)]));
};
const refusal = (work: Promise<unknown>) =>
  work.then(
    () => "It was allowed",
    (error: { issues?: { path: (string | number)[]; message: string }[]; message: string }) => {
      const [issue] = error.issues ?? [];
      return issue ? `${issue.path.join(".")}: ${issue.message}` : error.message;
    },
  );
const REFUSED =
  "Every part of this split is in an account, so none of it is unexplained and it cannot be a balance adjustment";

integration("a balance adjustment with a part in an account", () => {
  beforeAll(async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-04-15T12:00:00Z"));
    await database.create();
  }, 60_000);
  afterAll(async () => {
    vi.useRealTimers();
    await database.drop();
  }, 60_000);
  beforeEach(async () => {
    const id = randomUUID();
    await getDb()
      .insert(user)
      .values({ id, name: id, email: `${id}@example.com`, emailVerified: true });
    actor = { userId: id, source: "web" };
    accounts = {};
    for (const [name, type, currency, openingBalance] of [
      ["Checking", "checking", "USD", "10000"],
      ["Cash", "cash", "USD", "100"],
      ["Savings", "savings", "USD", "2000"],
      ["Mortgage", "loan", "USD", "-300000"],
      ["Pension", "investment", "USD", "0"],
      ["Euros", "checking", "EUR", "400"],
    ] as const) {
      accounts[name] = (
        await createAccount(actor, {
          name,
          type,
          currency,
          openingDate: "2026-01-01",
          openingBalance,
        })
      ).id;
    }
    categories = {};
    for (const [name, kind] of [
      ["Interest", "expense"],
      ["Food", "expense"],
      ["Salary", "income"],
    ] as const) {
      categories[name] = (await createCategory(actor, { name, kind })).id;
    }
  });

  it("is filed once it is split, and is one again once it is not", async () => {
    const entry = await enter(adjusting({ adjustment: true }));
    expect(await posted(entry.id)).toEqual({ Checking: -500, adjustment: 500 });

    // 300 of it was a transfer nobody recorded. The rest is somebody's to file.
    const legs = [{ accountId: accounts.Savings, amount: "300" }, { amount: "200" }];
    const split = await edit(entry.id, adjusting({ legs }));
    expect(split.adjustment).toBe(true);
    expect(await posted(entry.id)).toEqual({ Checking: -500, Savings: 300, expense: 200 });

    await edit(entry.id, adjusting({ legs: undefined }));
    expect(await posted(entry.id)).toEqual({ Checking: -500, adjustment: 500 });
    expect((await getTransaction(actor, entry.id)).adjustment).toBe(true);

    const gone = await setTransactionDeleted(
      actor,
      entry.id,
      (await getTransaction(actor, entry.id)).version,
      true,
    );
    expect(await posted(entry.id)).toEqual({});
    await setTransactionDeleted(actor, entry.id, gone.version, false);
    expect(await posted(entry.id)).toEqual({ Checking: -500, adjustment: 500 });
  });

  it("cannot be one that only moves money", async () => {
    const legs = [
      { accountId: accounts.Savings, amount: "300" },
      { accountId: accounts.Mortgage, amount: "200" },
    ];
    expect(await refusal(enter(adjusting({ legs, adjustment: true })))).toBe(
      `adjustment: ${REFUSED}`,
    );

    // A client that says nothing of the marker is told nothing of it either.
    const entry = await enter(adjusting({ adjustment: true }));
    const moved = await edit(entry.id, adjusting({ legs }));
    expect(moved.adjustment).toBe(false);
    expect(await posted(entry.id)).toEqual({ Checking: -500, Savings: 300, Mortgage: 200 });
    // The parts' own ids and nothing of their accounts, as a client from before
    // accounts in a split sends them back.
    const before = await enter(adjusting({ date: "2026-03-30", adjustment: true }));
    const parts = [legs[0], { amount: "200" }];
    const kept = await edit(before.id, adjusting({ date: "2026-03-30", legs: parts }));
    const sent = kept.legs.map(({ id, amount }) => ({ id, amount }));
    const again = await edit(
      before.id,
      adjusting({ date: "2026-03-30", notes: "Seen", legs: sent }),
    );
    expect(again).toMatchObject({ adjustment: true, notes: "Seen" });
    // Sent once more it changes nothing, and says nothing of what it left out.
    const once = again.legs.map(({ id, amount }) => ({ id, amount }));
    expect(
      await edit(before.id, adjusting({ date: "2026-03-30", notes: "Seen", legs: once })),
    ).toMatchObject({ version: again.version });
    expect(await posted(before.id)).toEqual({ Checking: -500, Savings: 300, expense: 200 });
  });

  it("says so of a row in the queue, which is kept to be put right", async () => {
    const legs = [
      { accountId: accounts.Savings, amount: "300" },
      { accountId: accounts.Mortgage, amount: "200" },
    ];
    await createStage(actor, { idempotencyKey: key(), draft: adjusting({ adjustment: true }) });
    const [row] = (await listStages(actor, {})).items;
    await updateStage(actor, row!.id, {
      expectedVersion: row!.version,
      draft: adjusting({ legs, adjustment: true }),
    } as unknown as Parameters<typeof updateStage>[2]);
    const [held] = (await listStages(actor, {})).items;
    expect(held!.validationIssues).toMatchObject([{ field: "adjustment", message: REFUSED }]);
    await updateStage(actor, held!.id, {
      expectedVersion: held!.version,
      draft: adjusting({ legs, adjustment: false }),
    } as unknown as Parameters<typeof updateStage>[2]);
    const [ready] = (await listStages(actor, {})).items;
    expect(ready!.validationIssues).toEqual([]);
    const { committed } = (await commitStages(actor, {
      stagedIds: [ready!.id],
      expectedVersions: { [ready!.id]: ready!.version },
      idempotencyKey: key(),
    })) as { committed: { transactionId: string }[] };
    expect(await posted(committed[0]!.transactionId)).toEqual({
      Checking: -500,
      Savings: 300,
      Mortgage: 200,
    });
  });

  it("adds every line of a cash flow up to what the cash accounts moved", async () => {
    const { Checking, Cash, Savings, Mortgage, Pension, Euros } = accounts;
    const { Interest, Food, Salary } = categories;
    let day = 0;
    const on = (draft: Extra) =>
      enter({
        date: `2026-03-${String((day += 1)).padStart(2, "0")}`,
        payee: `Kind ${day}`,
        ...draft,
      });
    const out = (amount: string, extra: Extra) =>
      on({ type: "withdrawal", fromAccountId: Checking, amount, ...extra });
    const into = (amount: string, extra: Extra) =>
      on({ type: "deposit", toAccountId: Checking, amount, ...extra });
    const move = (to: string | undefined, sourceAmount: string, extra: Extra = {}) =>
      on({ type: "transfer", fromAccountId: Checking, toAccountId: to, sourceAmount, ...extra });

    await into("2500", { categoryId: Salary });
    await out("40", { categoryId: Food });
    await into("5", { categoryId: Food }); // A refund.
    await out("3", {}); // Filed under nothing.
    await out("60", { legs: [{ categoryId: Food, amount: "50" }, { amount: "10" }] });
    await move(Savings, "700");
    await move(Mortgage, "100");
    await move(Pension, "20");
    await move(Euros, "110", { destinationAmount: "100" });
    await out("7", { adjustment: true });
    await into("4", { adjustment: true });
    await out("6", { adjustment: true, categoryId: Food });
    await out("9", {
      adjustment: true,
      legs: [{ accountId: Savings, amount: "8" }, { amount: "1" }],
    });
    // A loan payment, cash back, pay with a contribution taken out, a withdrawal
    // that only moves money, and one that came in part from savings.
    const loan = await out("1896.20", {
      legs: [
        { accountId: Mortgage, amount: "271.20" },
        { categoryId: Interest, amount: "1625" },
      ],
    });
    await out("90", {
      legs: [
        { categoryId: Food, amount: "50" },
        { accountId: Cash, amount: "40" },
      ],
    });
    await into("1700", {
      legs: [
        { categoryId: Salary, amount: "2000" },
        { accountId: Pension, amount: "-300" },
      ],
    });
    await out("130", {
      legs: [
        { accountId: Mortgage, amount: "70" },
        { accountId: Savings, amount: "60" },
      ],
    });
    await out("15", {
      legs: [
        { categoryId: Food, amount: "25" },
        { accountId: Savings, amount: "-10" },
      ],
    });
    const voided = await out("44", {
      legs: [
        { accountId: Mortgage, amount: "4" },
        { categoryId: Food, amount: "40" },
      ],
    });
    await setTransactionDeleted(actor, voided.id, voided.version, true);
    // Corrected onto another day of the month, so it has postings on both.
    await edit(loan.id, {
      type: "withdrawal",
      date: "2026-03-28",
      payee: loan.payee,
      fromAccountId: Checking,
      amount: "1896.20",
      legs: [
        { accountId: Mortgage, amount: "272.67" },
        { categoryId: Interest, amount: "1623.53" },
      ],
    });

    const march = { start: "2026-03-01", end: "2026-03-31" };
    const lines = async (accountIds?: string[], report = "cash-flow") => {
      const { currencies } = await getReport(actor, { report, ...march, accountIds });
      return Object.fromEntries(
        currencies.map(({ currency, rows }) => [
          currency,
          Object.fromEntries(rows.map((row) => [row.key, row.total])),
        ]),
      );
    };
    const whole = await lines([Checking!, Cash!, Savings!, Euros!]);
    expect(whole.USD).toEqual({
      // 2500 - 40 + 5 - 3 - 60 - 6 - 1 - 1623.53 - 50 + 2000 - 25
      operating: "2696.47",
      adjustment: "-3",
      financing: "-442.67",
      investing: "-320",
      exchange: "-110",
      internal: "0",
    });
    expect(whole.EUR).toEqual({ exchange: "100" });

    const sum = (values: readonly string[]) =>
      canonicalDecimal(values.reduce((all, value) => all.plus(value), decimal("0")));
    const opened: Record<string, string> = {
      Checking: "10000",
      Cash: "100",
      Savings: "2000",
      Euros: "400",
    };
    const held = await listAccounts(actor);
    let apart = decimal("0");
    for (const [name, opening] of Object.entries(opened)) {
      const { currency, balance } = held.find((account) => account.name === name)!;
      const moved = canonicalDecimal(decimal(balance).minus(opening));
      const shown = sum(Object.values((await lines([accounts[name]!]))[currency] ?? {}));
      expect(shown, name).toBe(moved);
      if (currency === "USD") apart = apart.plus(moved);
    }
    expect(sum(Object.values(whole.USD!))).toBe(canonicalDecimal(apart));

    // The other reports and the summary say the same of the same month.
    expect(await lines(undefined, "income-expense")).toMatchObject({
      USD: { income: "4500", expense: "-1803.53" },
    });
    expect((await getSummary(actor, march)).currencies[0]).toMatchObject({
      deposits: "4500",
      withdrawals: "1803.53",
    });
    const trial = await getReport(actor, { report: "trial-balance", ...march });
    for (const { totals } of trial.currencies) {
      expect(totals.every((total) => total === "0")).toBe(true);
    }
  });
});
