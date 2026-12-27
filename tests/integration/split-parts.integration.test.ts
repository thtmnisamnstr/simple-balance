import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { ZodError } from "zod";
import type { Actor } from "../../src/shared/domain.js";
import { getDb } from "../../src/server/db/client.js";
import { user } from "../../src/server/db/schema.js";
import {
  createAccount,
  listAccounts,
  setAccountArchived,
} from "../../src/server/services/accounts.js";
import { createCategory, mergeCategories } from "../../src/server/services/categories.js";
import {
  bulkEditTransactions,
  createTransaction,
  getTransaction,
  listTransactions,
  setTransactionDeleted,
  updateTransaction,
} from "../../src/server/services/transactions.js";
import { createStage, listStages } from "../../src/server/services/staging.js";
import { scratchDatabase } from "./support/scratch-database.js";

const integration = describe.skipIf(!process.env.TEST_DATABASE_URL);
const database = scratchDatabase("split_parts");

/**
 * A part of a split that lands in another of the person's own accounts: a loan
 * payment, a paycheck with a retirement contribution, a purchase with cash back.
 *
 * One person's ledger for each test, holding the loan of the published guide:
 * $300,000 at 6.5% over thirty years, $1,896.20 a month, of which the first
 * month's interest is $1,625.00.
 */
let actor: Actor;
let checking: string;
let mortgage: string;
let retirement: string;
let euros: string;
let interest: string;
let salary: string;
let groceries: string;

type Draft = Parameters<typeof createTransaction>[1];
const key = () => randomUUID();

const person = async (): Promise<Actor> => {
  const id = randomUUID();
  await getDb()
    .insert(user)
    .values({ id, name: id, email: `${id}@example.com`, emailVerified: true });
  return { userId: id, source: "web" };
};

const account = async (name: string, type: string, openingBalance: string, currency = "USD") =>
  (
    await createAccount(actor, {
      name,
      type,
      currency,
      openingDate: "2026-01-01",
      openingBalance,
    } as Parameters<typeof createAccount>[1])
  ).id;

const payment = (extra: Record<string, unknown> = {}) =>
  ({
    type: "withdrawal",
    date: "2026-03-01",
    payee: "Home Loan Servicing",
    fromAccountId: checking,
    amount: "1896.20",
    legs: [
      { accountId: mortgage, amount: "271.20" },
      { categoryId: interest, amount: "1625.00" },
    ],
    ...extra,
  }) as unknown as Draft;

const paycheck = (extra: Record<string, unknown> = {}) =>
  ({
    type: "deposit",
    date: "2026-03-05",
    payee: "Employer",
    toAccountId: checking,
    amount: "2000.00",
    legs: [
      { categoryId: salary, amount: "2300.00" },
      { accountId: retirement, amount: "-300.00" },
    ],
    ...extra,
  }) as unknown as Draft;

const enter = (draft: Draft, allowDuplicate = false) =>
  createTransaction(actor, draft, key(), allowDuplicate);
const edit = (row: { id: string; version: number }, draft: Draft, allowDuplicate = false) =>
  updateTransaction(actor, row.id, {
    expectedVersion: row.version,
    draft,
    allowDuplicate,
  } as Parameters<typeof updateTransaction>[2]);

const balances = async () => {
  const rows = await listAccounts(actor);
  return Object.fromEntries(rows.map((row) => [row.name, row.balance]));
};
/** What one entry has posted to each account it touches, netted, the zeros left out. */
const posted = async (id: string) => {
  const { rows } = await getDb().execute(sql`
    select coalesce(a.system_kind::text, a.name) as name, sum(p.amount)::text as amount
    from posting p join ledger_account a on a.user_id = p.user_id and a.id = p.account_id
    where p.transaction_id = ${id}::uuid group by 1 having sum(p.amount) <> 0
  `);
  return Object.fromEntries(
    (rows as { name: string; amount: string }[]).map((row) => [row.name, Number(row.amount)]),
  );
};
const refusal = async (work: Promise<unknown>) => {
  const error = await work.then(
    () => undefined,
    (thrown: unknown) =>
      thrown as Error & {
        details?: { field?: string };
        issues?: { path: (string | number)[]; message: string }[];
      },
  );
  if (!error) throw new Error("It was allowed");
  const issue = error.issues?.[0];
  return {
    message: issue?.message ?? error.message,
    field: issue?.path.join(".") ?? error.details?.field,
  };
};

integration("a part of a split that lands in an account", () => {
  beforeAll(database.create);
  afterAll(database.drop);
  beforeEach(async () => {
    actor = await person();
    checking = await account("Checking", "checking", "10000");
    mortgage = await account("Mortgage", "loan", "-300000");
    retirement = await account("401(k)", "investment", "0");
    euros = await account("Euros", "checking", "100", "EUR");
    interest = (await createCategory(actor, { name: "Interest", kind: "expense" })).id;
    salary = (await createCategory(actor, { name: "Salary", kind: "income" })).id;
    groceries = (await createCategory(actor, { name: "Groceries", kind: "expense" })).id;
  });

  it("takes the principal off the loan and counts only the interest as spending", async () => {
    const entry = await enter(payment());
    expect(await posted(entry.id)).toEqual({ Checking: -1896.2, Mortgage: 271.2, expense: 1625 });
    expect(await balances()).toMatchObject({ Checking: "8103.8", Mortgage: "-299728.8" });
    expect(entry.legs).toMatchObject([
      { accountId: mortgage, account: { id: mortgage, name: "Mortgage" }, categoryId: null },
      { accountId: null, account: null, category: { name: "Interest" } },
    ]);
  });

  it("puts a contribution held back from a paycheck into the account it went to", async () => {
    const entry = await enter(paycheck());
    expect(await posted(entry.id)).toEqual({ Checking: 2000, income: -2300, "401(k)": 300 });
    expect(await balances()).toMatchObject({ Checking: "12000", "401(k)": "300" });
  });

  it("is neither income nor spending where every part is in an account", async () => {
    const entry = await enter(
      payment({
        legs: [
          { accountId: mortgage, amount: "1000" },
          { accountId: retirement, amount: "896.20" },
        ],
      }),
    );
    expect(await posted(entry.id)).toEqual({ Checking: -1896.2, Mortgage: 1000, "401(k)": 896.2 });
    // And it opened no counter-account to say so.
    const { rows } = await getDb().execute(sql`
      select system_kind::text as kind from ledger_account
      where user_id = ${actor.userId} and system_kind is not null
    `);
    expect((rows as { kind: string }[]).map((row) => row.kind)).not.toContain("expense");
  });

  it("lets two parts name the same account", async () => {
    const entry = await enter(
      payment({
        legs: [
          { accountId: mortgage, amount: "271.20", note: "Principal" },
          { accountId: mortgage, amount: "100", note: "Extra" },
          { categoryId: interest, amount: "1525.00" },
        ],
      }),
    );
    expect(await posted(entry.id)).toMatchObject({ Mortgage: 371.2 });
    expect(entry.legs).toHaveLength(3);
  });

  it("refuses a part that could not be one, naming it", async () => {
    const other = actor;
    actor = await person();
    const theirs = await account("Somebody else's", "loan", "0");
    actor = other;
    const withPart = (part: Record<string, unknown>) =>
      refusal(enter(payment({ legs: [{ categoryId: interest, amount: "1625.00" }, part] })));

    expect(
      await withPart({ accountId: mortgage, categoryId: groceries, amount: "271.20" }),
    ).toMatchObject({ field: expect.stringMatching(/^legs\.1\.(accountId|categoryId)$/) });
    expect(await withPart({ accountId: checking, amount: "271.20" })).toMatchObject({
      field: "legs.1.accountId",
    });
    expect(await withPart({ accountId: theirs, amount: "271.20" })).toMatchObject({
      field: "legs.1.accountId",
    });
    expect(await withPart({ accountId: randomUUID(), amount: "271.20" })).toMatchObject({
      field: "legs.1.accountId",
    });
    const currency = await withPart({ accountId: euros, amount: "271.20" });
    expect(currency.field).toBe("legs.1.accountId");
    expect(currency.message).toContain('"Euros" is in EUR and this transaction is in USD');
    // Only money that goes the other way to an account can be taken off.
    expect(
      await refusal(
        enter(
          payment({
            legs: [
              { categoryId: interest, amount: "2000" },
              { categoryId: groceries, amount: "-103.80" },
            ],
          }),
        ),
      ),
    ).toMatchObject({ field: "legs.1.amount" });
  });

  it("refuses a counter-account, which nobody can see to choose", async () => {
    await enter(payment());
    const { rows } = await getDb().execute(sql`
      select id from ledger_account
      where user_id = ${actor.userId} and system_kind = 'expense'
    `);
    const counter = (rows[0] as { id: string }).id;
    expect(
      await refusal(
        enter(
          payment({
            date: "2026-04-01",
            legs: [
              { accountId: counter, amount: "271.20" },
              { categoryId: interest, amount: "1625.00" },
            ],
          }),
        ),
      ),
    ).toMatchObject({ field: "legs.0.accountId" });
  });

  it("moves a correction between the parts without rewriting what was posted", async () => {
    const entry = await enter(payment());
    const [principal, cost] = entry.legs!;
    const updated = await edit(
      entry,
      payment({
        legs: [
          { id: principal!.id, accountId: mortgage, amount: "272.20" },
          { id: cost!.id, categoryId: interest, amount: "1624.00" },
        ],
      }),
    );
    expect(await posted(entry.id)).toEqual({ Checking: -1896.2, Mortgage: 272.2, expense: 1624 });
    const { rows } = await getDb().execute(sql`
      select count(*)::int as n from posting where transaction_id = ${entry.id}::uuid
    `);
    expect((rows[0] as { n: number }).n).toBe(5);

    // Sent again as it stands, it writes nothing at all.
    const same = await edit(
      updated,
      payment({
        legs: [
          { id: principal!.id, accountId: mortgage, amount: "272.2" },
          { id: cost!.id, categoryId: interest, amount: "1624" },
        ],
      }),
    );
    expect(same.version).toBe(updated.version);
  });

  it("gives the money back to the category when a part stops being an account's", async () => {
    const entry = await enter(payment());
    const [principal, cost] = entry.legs!;
    await edit(
      entry,
      payment({
        legs: [
          { id: principal!.id, categoryId: groceries, amount: "271.20" },
          { id: cost!.id, categoryId: interest, amount: "1625" },
        ],
      }),
    );
    expect(await posted(entry.id)).toEqual({ Checking: -1896.2, expense: 1896.2 });
    expect(await balances()).toMatchObject({ Mortgage: "-300000" });
  });

  it("lets go of the account when the part is dropped, so the account can be deleted", async () => {
    const entry = await enter(payment());
    await edit(entry, payment({ legs: undefined, categoryId: interest }));
    const { rows } = await getDb().execute(sql`
      select count(*)::int as n from transaction_leg
      where transaction_id = ${entry.id}::uuid and (account_id is not null or amount <> 0)
    `);
    expect((rows[0] as { n: number }).n).toBe(0);
    expect(await balances()).toMatchObject({ Mortgage: "-300000" });
  });

  it("keeps the account of a part sent by something that has never heard of one", async () => {
    const entry = await enter(
      payment({
        legs: [
          { accountId: mortgage, amount: "271.20", externalId: "LOAN-1" },
          { categoryId: interest, amount: "1625.00" },
        ],
      }),
    );
    // A client from before this sends back the parts it was given, less the field
    // it does not know, with something of its own changed.
    const [principal, cost] = entry.legs!;
    const kept = await edit(
      entry,
      payment({
        description: "Payment 1",
        legs: [
          { id: principal!.id, categoryId: null, amount: "271.20" },
          { id: cost!.id, categoryId: interest, amount: "1625.00" },
        ],
      }),
    );
    expect(kept.legs![0]).toMatchObject({ accountId: mortgage, externalId: "LOAN-1" });
    expect(await posted(entry.id)).toMatchObject({ Mortgage: 271.2, expense: 1625 });

    const cleared = await edit(
      kept,
      payment({
        description: "Payment 1",
        legs: [
          { id: principal!.id, accountId: null, amount: "271.20" },
          { id: cost!.id, categoryId: interest, amount: "1625.00" },
        ],
      }),
    );
    expect(cleared.legs![0]).toMatchObject({ accountId: null, externalId: null });
    expect(await posted(entry.id)).toEqual({ Checking: -1896.2, expense: 1896.2 });
  });

  it("keeps it for a part that runs against the entry, and refuses that sign on any other", async () => {
    const entry = await enter(paycheck());
    const [pay, pension] = entry.legs!;
    const sent = (part: Record<string, unknown>) =>
      paycheck({
        description: "January",
        legs: [
          { id: pay!.id, categoryId: salary, amount: "2300.00" },
          { amount: "-300.00", ...part },
        ],
      });
    const kept = await edit(entry, sent({ id: pension!.id, externalId: "PEN-1" }));
    expect(kept.legs![1]).toMatchObject({
      accountId: retirement,
      amount: "-300",
      externalId: "PEN-1",
    });
    expect(await posted(entry.id)).toEqual({ Checking: 2000, "401(k)": 300, income: -2300 });
    for (const [part, field] of [
      [{}, "draft.legs.1.amount"],
      [{ id: pension!.id, accountId: null }, "draft.legs.1.amount"],
      [{ id: pension!.id, categoryId: salary }, "draft.legs.1.amount"],
      [{ id: randomUUID() }, "legs.1.amount"],
    ] as const) {
      const refused = await edit(kept, sent(part)).catch((error: unknown) => error);
      expect(refused).toBeInstanceOf(ZodError);
      expect((refused as ZodError).issues.map(({ path }) => path.join("."))).toEqual([field]);
    }
  });

  it("takes the principal off again when the payment is deleted, and back when restored", async () => {
    const entry = await enter(payment());
    const gone = await setTransactionDeleted(actor, entry.id, entry.version, true);
    expect(await posted(entry.id)).toEqual({});
    expect(await balances()).toMatchObject({ Checking: "10000", Mortgage: "-300000" });
    await setTransactionDeleted(actor, entry.id, gone.version, false);
    expect(await posted(entry.id)).toEqual({ Checking: -1896.2, Mortgage: 271.2, expense: 1625 });
  });

  it("is a refund by its categories alone, beside money that came back from the loan", async () => {
    const back = (legs: Record<string, unknown>[]) =>
      paycheck({ payee: "Home Loan Servicing", amount: "371.20", legs });
    const entry = await enter(
      back([
        { accountId: mortgage, amount: "271.20" },
        { categoryId: interest, amount: "100.00" },
      ]),
    );
    const refunded = { Checking: 371.2, Mortgage: -271.2, expense: -100 };
    expect(await posted(entry.id)).toEqual(refunded);
    const gone = await setTransactionDeleted(actor, entry.id, entry.version, true);
    expect(await posted(entry.id)).toEqual({});
    const here = await setTransactionDeleted(actor, entry.id, gone.version, false);
    expect(await posted(entry.id)).toEqual(refunded);
    // Filed under nothing it is what came in, and the loan's part is as it was.
    const [principal, cost] = entry.legs!;
    await edit(
      here,
      back([
        { id: principal!.id, accountId: mortgage, amount: "271.20" },
        { id: cost!.id, categoryId: null, amount: "100.00" },
      ]),
    );
    expect(await posted(entry.id)).toEqual({ Checking: 371.2, Mortgage: -271.2, income: -100 });
  });

  it("moves the payment to another account and leaves the loan as it was", async () => {
    const savings = await account("Savings", "savings", "5000");
    const entry = await enter(payment());
    const [principal, cost] = entry.legs!;
    const legs = [
      { id: principal!.id, accountId: mortgage, amount: "271.20" },
      { id: cost!.id, categoryId: interest, amount: "1625.00" },
    ];
    const moved = await edit(entry, payment({ fromAccountId: savings, legs }));
    expect(await posted(entry.id)).toEqual({ Savings: -1896.2, Mortgage: 271.2, expense: 1625 });

    const refused = await refusal(edit(moved, payment({ fromAccountId: euros, legs })));
    expect(refused.field).toBe("legs.0.accountId");
    expect(refused.message).toContain('"Mortgage" is in USD and this transaction is in EUR');
    expect(await refusal(edit(moved, payment({ fromAccountId: mortgage, legs })))).toMatchObject({
      field: "draft.legs.0.accountId",
    });
  });

  it("holds an archived account to the rule it holds an entry's own to", async () => {
    const entry = await enter(payment());
    const loan = (await listAccounts(actor)).find((row) => row.id === mortgage)!;
    await setAccountArchived(actor, mortgage, loan.version, true);
    expect(await refusal(enter(payment({ date: "2026-04-01" })))).toMatchObject({
      field: "legs.0.accountId",
    });
    // The one already there may still have its note put right, as one on an
    // archived account of its own may.
    const [principal, cost] = entry.legs!;
    const legs = [
      { id: principal!.id, accountId: mortgage, amount: "271.20", note: "Principal" },
      { id: cost!.id, categoryId: interest, amount: "1625.00" },
    ];
    await edit(entry, payment({ legs }));
  });

  it("lists the payment under both accounts, at what each of them saw", async () => {
    const entry = await enter(payment());
    const contribution = await enter(paycheck());
    const under = async (accountId: string, more = {}) =>
      (await listTransactions(actor, { accountId, ...more })).items.map((row) => row.id);
    expect(await under(mortgage)).toEqual([entry.id]);
    expect(await under(retirement)).toEqual([contribution.id]);
    expect(await under(checking)).toHaveLength(2);

    // $371.20 to the loan is less than the $1,000 transfer below, though the
    // payment it is part of is more.
    const transfer = await enter({
      type: "transfer",
      date: "2026-03-20",
      payee: "Extra principal",
      fromAccountId: checking,
      toAccountId: mortgage,
      sourceAmount: "1000",
    } as Draft);
    expect(await under(mortgage, { sort: "amount", direction: "desc" })).toEqual([
      transfer.id,
      entry.id,
    ]);
    const some = await listTransactions(actor, { accountIds: [mortgage, retirement] });
    expect(some.items).toHaveLength(3);
  });

  it("does not call a part in an account unfiled", async () => {
    const whole = await enter(
      payment({
        date: "2026-04-01",
        legs: [
          { accountId: mortgage, amount: "1000" },
          { accountId: retirement, amount: "896.20" },
        ],
      }),
    );
    const filed = await enter(payment());
    const partly = await enter(
      payment({
        date: "2026-05-01",
        legs: [
          { accountId: mortgage, amount: "271.20" },
          { categoryId: null, amount: "1625.00" },
        ],
      }),
    );
    const { items } = await listTransactions(actor, { uncategorized: true });
    expect(items.map((row) => row.id)).toEqual([partly.id]);
    expect(items.map((row) => row.id)).not.toContain(whole.id);
    expect(items.map((row) => row.id)).not.toContain(filed.id);
  });

  it("does not call a waiting part unfiled while its account is still to be chosen", async () => {
    const waiting = (legs: Record<string, unknown>[]) =>
      createStage(actor, {
        draft: payment({ legs }),
        idempotencyKey: key(),
      } as unknown as Parameters<typeof createStage>[1]);
    await waiting([
      { accountId: "", amount: "271.20" },
      { categoryId: interest, amount: "1625.00" },
    ]);
    const unfiled = await waiting([{ accountId: "", amount: "271.20" }, { amount: "1625.00" }]);
    const { items } = await listStages(actor, { uncategorized: true });
    expect(items.map((row) => row.id)).toEqual([unfiled.id]);
  });

  it("sorts a waiting split by its largest category, however large its other parts are", async () => {
    const [apples, bananas, cherries] = await Promise.all(
      ["Apples", "Bananas", "Cherries"].map(
        async (name) => (await createCategory(actor, { name, kind: "expense" })).id,
      ),
    );
    const waiting = async (payee: string, extra: Record<string, unknown>) =>
      (
        await createStage(actor, {
          draft: payment({ payee, amount: "100", ...extra }),
          idempotencyKey: key(),
        } as unknown as Parameters<typeof createStage>[1])
      ).id;
    const third = await waiting("Third", { legs: undefined, categoryId: cherries });
    const second = await waiting("Second", {
      legs: [
        { accountId: "", amount: "90" },
        { categoryId: bananas, amount: "10" },
      ],
    });
    const first = await waiting("First", {
      legs: [
        { accountId: mortgage, amount: "90" },
        { categoryId: apples, amount: "10" },
      ],
    });
    const { items } = await listStages(actor, { sort: "category", direction: "asc" });
    expect(items.map((row) => row.id)).toEqual([first, second, third]);
  });

  it("writes one entry for a request sent twice, one after the other or together", async () => {
    const once = key();
    const send = () => createTransaction(actor, payment(), once);
    const first = await send();
    expect((await send()).id).toBe(first.id);
    const twice = key();
    const later = payment({ date: "2026-04-01" });
    const [a, b] = await Promise.all([
      createTransaction(actor, later, twice),
      createTransaction(actor, later, twice),
    ]);
    expect(a.id).toBe(b.id);
    expect(await balances()).toMatchObject({ Mortgage: "-299457.6" });
  });

  it("does not deadlock when two accounts each hold a part of the other's entries", async () => {
    const into = (from: string, to: string, day: number) =>
      enter(
        payment({
          date: `2026-05-${String(day).padStart(2, "0")}`,
          payee: `Payee ${from} ${day}`,
          fromAccountId: from,
          amount: "30",
          legs: [
            { accountId: to, amount: "10" },
            { categoryId: groceries, amount: "20" },
          ],
        }),
      );
    const work = Array.from({ length: 12 }, (_, index) => [
      into(checking, retirement, index + 1),
      into(retirement, checking, index + 1),
    ]).flat();
    await expect(Promise.all(work)).resolves.toHaveLength(24);
    // Each paid out twelve times thirty and was paid twelve times ten.
    expect(await balances()).toMatchObject({ Checking: "9760", "401(k)": "-240" });
  });

  it("lets one of two changes made together through, and refuses the other", async () => {
    const entry = await enter(payment());
    const settled = await Promise.allSettled(
      ["Refinanced", "Escrow included"].map((notes) =>
        edit(entry, payment({ notes, legs: payment().legs })),
      ),
    );
    expect(settled.map(({ status }) => status).sort()).toEqual(["fulfilled", "rejected"]);
    expect(settled.find(({ status }) => status === "rejected")).toMatchObject({
      reason: { code: "STALE_VERSION" },
    });
    expect(await posted(entry.id)).toMatchObject({ Checking: -1896.2, Mortgage: 271.2 });
  });

  it("refuses a mass edit of a category or a type, as it refuses any split", async () => {
    const entry = await enter(payment());
    const bulk = (patch: Record<string, unknown>) =>
      bulkEditTransactions(actor, {
        selection: { mode: "ids", items: [{ id: entry.id, expectedVersion: entry.version }] },
        patch,
        idempotencyKey: key(),
      } as Parameters<typeof bulkEditTransactions>[1]);
    await expect(bulk({ categoryId: groceries })).rejects.toThrow(/split/i);
    await expect(bulk({ accountId: mortgage })).rejects.toThrow(/already in that account/);
    await bulk({ payee: "Lender" });
    expect((await getTransaction(actor, entry.id)).legs).toMatchObject([
      { accountId: mortgage },
      { categoryId: interest },
    ]);
    expect(await posted(entry.id)).toMatchObject({ Mortgage: 271.2 });
  });

  it("keeps the part when its other category is merged away", async () => {
    const entry = await enter(payment());
    const cost = await createCategory(actor, { name: "Loan interest", kind: "expense" });
    const old = await createCategory(actor, { name: "Unused", kind: "expense" });
    const from = (await getTransaction(actor, entry.id)).legs![1]!.categoryId!;
    await mergeCategories(actor, {
      sourceCategoryIds: [from, old.id],
      targetCategoryId: cost.id,
      targetExpectedVersion: cost.version,
      expectedVersions: { [from]: 1, [old.id]: old.version },
    });
    expect((await getTransaction(actor, entry.id)).legs).toMatchObject([
      { accountId: mortgage, categoryId: null },
      { categoryId: cost.id },
    ]);
  });
});
