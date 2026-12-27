import { randomUUID } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { Actor } from "../../src/shared/domain.js";
import { getDb } from "../../src/server/db/client.js";
import { stagedTransactions, user } from "../../src/server/db/schema.js";
import { createAccount, listAccounts } from "../../src/server/services/accounts.js";
import { createCategory } from "../../src/server/services/categories.js";
import {
  commitStages,
  createStage,
  getStage,
  getStagedDuplicateReview,
  listStages,
  updateStage,
} from "../../src/server/services/staging.js";
import {
  bulkEditTransactions,
  createTransaction,
  getTransaction,
  setTransactionDeleted,
  updateTransaction,
} from "../../src/server/services/transactions.js";
import {
  declineTransfer,
  getTransferJoin,
  getTransferMatches,
  joinTransfer,
  undoTransferJoin,
} from "../../src/server/services/transfer-matches.js";
import { scratchDatabase } from "./support/scratch-database.js";

const integration = describe.skipIf(!process.env.TEST_DATABASE_URL);
const database = scratchDatabase("split_part_joins");

/**
 * A loan payment as two banks have it: the checking account's statement shows
 * $1,896.20 leaving, and the lender's shows $271.20 arriving, which is one part
 * of the same payment and not a second one.
 */
let actor: Actor;
let checking: string;
let mortgage: string;
let retirement: string;
let interest: string;
let salary: string;

type Row = { id: string; version: number };
type Draft = Parameters<typeof createTransaction>[1];
const key = () => randomUUID();

const account = async (name: string, type: string, openingBalance: string) =>
  (
    await createAccount(actor, {
      name,
      type,
      currency: "USD",
      openingDate: "2026-01-01",
      openingBalance,
    } as Parameters<typeof createAccount>[1])
  ).id;

const payment = (extra: Record<string, unknown> = {}) => ({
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
});
/** The lender's own line for the principal, days later and in its own words. */
const received = (extra: Record<string, unknown> = {}) => ({
  type: "deposit",
  date: "2026-03-03",
  payee: "PAYMENT RECEIVED - PRINCIPAL",
  toAccountId: mortgage,
  amount: "271.20",
  ...extra,
});
const enter = (draft: Record<string, unknown>, allowDuplicate = false) =>
  createTransaction(actor, draft as unknown as Draft, key(), allowDuplicate);
const stage = async (draft: Record<string, unknown>) =>
  (await createStage(actor, { idempotencyKey: key(), draft })) as unknown as Row;
const commit = async (...rows: Row[]) =>
  (await commitStages(actor, {
    stagedIds: rows.map(({ id }) => id),
    expectedVersions: Object.fromEntries(rows.map(({ id, version }) => [id, version])),
    idempotencyKey: key(),
  })) as { committed: { stagedId: string; transactionId: string }[] };
const queued = async (validity: string) =>
  (await listStages(actor, { limit: 200, validity })).items.map((row) => row.id).sort();
/** The entry a row's badge names, which is on the list and worked out as it is read. */
const likely = async (id: string) =>
  (await listStages(actor, { limit: 200 })).items.find((row) => row.id === id)!.likelyDuplicateOfId;
const matches = async (id: string) => (await getTransferMatches(actor, id, {})).matches;
const join = (row: Row, other: Row, kind: "staged" | "committed", extra = {}) =>
  joinTransfer(actor, {
    stagedId: row.id,
    expectedVersion: row.version,
    other: { kind, id: other.id, expectedVersion: other.version },
    idempotencyKey: key(),
    ...extra,
  });
const statusOf = async (id: string) =>
  (await getDb().select().from(stagedTransactions).where(eq(stagedTransactions.id, id)))[0]!;
const balances = async () =>
  Object.fromEntries((await listAccounts(actor)).map((row) => [row.name, row.balance]));
const postings = async (id: string) => {
  const { rows } = await getDb().execute(sql`
    select count(*)::int as n from posting where transaction_id = ${id}::uuid
  `);
  return (rows[0] as { n: number }).n;
};

integration("the other account's own line for a part of a split", () => {
  beforeAll(database.create);
  afterAll(database.drop);
  beforeEach(async () => {
    const id = randomUUID();
    await getDb()
      .insert(user)
      .values({ id, name: id, email: `${id}@example.com`, emailVerified: true });
    actor = { userId: id, source: "web" };
    checking = await account("Checking", "checking", "10000");
    mortgage = await account("Mortgage", "loan", "-300000");
    retirement = await account("401(k)", "investment", "0");
    interest = (await createCategory(actor, { name: "Interest", kind: "expense" })).id;
    salary = (await createCategory(actor, { name: "Salary", kind: "income" })).id;
  });

  it("matches the paying bank's one line with the payment as a whole", async () => {
    const entry = await enter(payment());
    // The bank says one amount and knows of no parts.
    const line = await stage(payment({ legs: undefined }));
    expect((await getStage(actor, line.id)).duplicateOfId).toBe(entry.id);
    await expect(commit(line)).rejects.toMatchObject({ code: "DUPLICATE" });
  });

  it("knows the lender's line for a payment in the books, by day and payee or near it", async () => {
    const entry = await enter(payment());
    const alike = await stage(received({ date: "2026-03-01", payee: "Home Loan Servicing" }));
    expect((await getStage(actor, alike.id)).duplicateOfId).toBe(entry.id);
    await expect(commit(alike)).rejects.toMatchObject({ code: "DUPLICATE" });

    const worded = await stage(received());
    expect(await queued("duplicate")).toEqual([alike.id, worded.id].sort());
    expect(await likely(worded.id)).toBe(entry.id);
    const review = await getStagedDuplicateReview(actor, worded.id);
    expect(review.second).toMatchObject({ kind: "committed", committed: { id: entry.id } });

    // Another amount, or money going the other way, is another line.
    const more = await stage(received({ amount: "300" }));
    const out = await stage({
      type: "withdrawal",
      date: "2026-03-03",
      payee: "PAYMENT RECEIVED - PRINCIPAL",
      fromAccountId: mortgage,
      amount: "271.20",
    });
    expect(await queued("duplicate")).not.toContain(more.id);
    expect(await queued("duplicate")).not.toContain(out.id);
  });

  it("refuses the payment again where the lender's line went in first", async () => {
    const line = await enter(received({ date: "2026-03-01", payee: "Home Loan Servicing" }));
    await expect(enter(payment())).rejects.toMatchObject({
      code: "DUPLICATE",
      details: { duplicateOfId: line.id },
    });
    const waiting = await stage(payment());
    expect(await queued("duplicate")).toEqual([waiting.id]);
    // And where both wait, neither goes in with the other.
    const again = await stage(
      received({ date: "2026-04-01", payee: "Home Loan Servicing", amount: "272.67" }),
    );
    const april = await stage(
      payment({
        date: "2026-04-01",
        legs: [
          { accountId: mortgage, amount: "272.67" },
          { categoryId: interest, amount: "1623.53" },
        ],
      }),
    );
    expect(await queued("duplicate")).toEqual([waiting.id, again.id, april.id].sort());
    await expect(commit(again, april)).rejects.toMatchObject({ code: "DUPLICATE" });
  });

  it("compares one line for several parts with all of them together", async () => {
    const entry = await enter(
      payment({
        legs: [
          { accountId: mortgage, amount: "271.20" },
          { accountId: mortgage, amount: "100.00", note: "Extra" },
          { categoryId: interest, amount: "1525.00" },
        ],
      }),
    );
    const sum = await stage(received({ amount: "371.20" }));
    const one = await stage(received({ amount: "100.00" }));
    expect(await likely(sum.id)).toBe(entry.id);
    expect(await likely(one.id)).toBe(entry.id);
    expect(await matches(sum.id)).toMatchObject([{ id: entry.id, amount: "371.2" }]);
    expect(await matches(one.id)).toMatchObject([{ id: entry.id, amount: "100" }]);
  });

  it("does not take two payments with the same principal for one", async () => {
    await enter(payment({ payee: "Home Loan Servicing", date: "2026-03-01" }));
    const other = await enter(
      payment({
        payee: "Home Loan Servicing",
        amount: "1000",
        legs: [
          { accountId: mortgage, amount: "271.20" },
          { categoryId: interest, amount: "728.80" },
        ],
      }),
    );
    expect(other.id).toBeTruthy();
  });

  it("knows a transfer between the same two accounts for the part that says the same", async () => {
    const principal = (extra: Record<string, unknown> = {}) => ({
      type: "transfer",
      date: "2026-03-01",
      payee: "Home Loan Servicing",
      fromAccountId: checking,
      toAccountId: mortgage,
      sourceAmount: "271.20",
      ...extra,
    });
    const entry = await enter(payment());
    const alike = await stage(principal());
    expect((await getStage(actor, alike.id)).duplicateOfId).toBe(entry.id);
    await expect(commit(alike)).rejects.toMatchObject({ code: "DUPLICATE" });
    const worded = await stage(principal({ date: "2026-03-03", payee: "Principal" }));
    expect(await likely(worded.id)).toBe(entry.id);

    // Paid from somewhere else, or another amount, it is money of its own.
    const others = [
      await stage(principal({ fromAccountId: retirement })),
      await stage(principal({ sourceAmount: "300" })),
      await stage(principal({ fromAccountId: mortgage, toAccountId: checking })),
    ];
    for (const { id } of others) expect(await likely(id)).toBeNull();
    expect(await queued("duplicate")).toEqual([alike.id, worded.id].sort());
    expect((await commit(...others)).committed).toHaveLength(3);
  });

  it("refuses a payment whose part went in first as a transfer, from either way about", async () => {
    const out = await enter({
      type: "transfer",
      date: "2026-03-01",
      payee: "Employer",
      fromAccountId: checking,
      toAccountId: retirement,
      sourceAmount: "300",
    });
    const pay = {
      type: "deposit",
      date: "2026-03-01",
      payee: "Employer",
      toAccountId: checking,
      amount: "2000",
      legs: [
        { categoryId: salary, amount: "2300" },
        { accountId: retirement, amount: "-300" },
      ],
    };
    await expect(enter(pay)).rejects.toMatchObject({
      code: "DUPLICATE",
      details: { duplicateOfId: out.id },
    });
    const waiting = await stage(pay);
    expect(await queued("duplicate")).toEqual([waiting.id]);
    // Money the pension paid out arrives as part of a deposit.
    const drawn = {
      ...pay,
      date: "2026-04-01",
      legs: [
        { categoryId: salary, amount: "1700" },
        { accountId: retirement, amount: "300" },
      ],
    };
    const [both, part] = [
      await stage(drawn),
      await stage({
        type: "transfer",
        date: "2026-04-01",
        payee: "Employer",
        fromAccountId: retirement,
        toAccountId: checking,
        sourceAmount: "300",
      }),
    ];
    expect(await queued("duplicate")).toEqual([waiting.id, both.id, part.id].sort());
    await expect(commit(both, part)).rejects.toMatchObject({ code: "DUPLICATE" });
    // An entry already here is asked again when an edit makes it that payment.
    const plain = await enter({ ...pay, amount: "2300", legs: undefined, categoryId: salary });
    await expect(
      updateTransaction(actor, plain.id, {
        expectedVersion: plain.version,
        draft: { ...pay, amount: "2000" },
      } as never),
    ).rejects.toMatchObject({ code: "DUPLICATE" });
  });

  it("offers the line as the part it is, and joining keeps the payment", async () => {
    const entry = await enter(payment());
    const line = await stage(received({ externalId: "LENDER-77" }));
    expect(await queued("transfer")).toEqual([line.id]);
    const [match] = await matches(line.id);
    expect(match).toMatchObject({
      kind: "committed",
      id: entry.id,
      type: "withdrawal",
      amount: "271.2",
      splitTotal: "1896.2",
      accountName: "Checking",
      daysApart: 2,
    });

    const before = await postings(entry.id);
    const joined = await join(line, entry, "committed");
    expect(joined).toMatchObject({
      transfer: { kind: "committed", id: entry.id },
      from: { accountName: "Checking", amount: "271.2", splitTotal: "1896.2" },
      to: { accountName: "Mortgage", amount: "271.2", splitTotal: null },
    });
    const kept = await getTransaction(actor, entry.id);
    expect(kept).toMatchObject({ type: "withdrawal", sourceAmount: "1896.2", payee: entry.payee });
    expect(kept.legs).toMatchObject([
      { accountId: mortgage, externalId: "LENDER-77" },
      { categoryId: interest },
    ]);
    // Nothing about the money changed.
    expect(await postings(entry.id)).toBe(before);
    expect(await balances()).toMatchObject({ Mortgage: "-299728.8", Checking: "8103.8" });
    expect((await statusOf(line.id)).status).toBe("joined");

    // The lender's statement again: by its reference, and by how it reads.
    const again = await stage(received({ externalId: "LENDER-77", amount: "271.20" }));
    expect((await getStage(actor, again.id)).duplicateOfId).toBe(entry.id);
    const worded = await stage(received());
    expect((await getStage(actor, worded.id)).duplicateOfId).toBe(entry.id);
    expect(await matches(worded.id)).toEqual([]);
    expect(await queued("transfer")).toEqual([]);
  });

  it("gives the line back when the join is undone, and leaves the payment as it was", async () => {
    const entry = await enter(payment());
    const line = await stage(received({ externalId: "LENDER-77" }));
    const joined = await join(line, entry, "committed");
    const edited = await updateTransaction(actor, entry.id, {
      expectedVersion: joined.transfer.version,
      draft: {
        ...payment({ description: "March" }),
        legs: (await getTransaction(actor, entry.id)).legs!.map(
          ({ id, categoryId, accountId, amount }) => ({ id, categoryId, accountId, amount }),
        ),
      },
    } as Parameters<typeof updateTransaction>[2]);
    expect(edited.legs![0]!.externalId).toBe("LENDER-77");

    await undoTransferJoin(actor, line.id, edited.version);
    const back = await getStage(actor, line.id);
    expect(back).toMatchObject({ status: "staged", draft: { externalId: "LENDER-77" } });
    const kept = await getTransaction(actor, entry.id);
    // What was changed since stays changed: only the reference goes.
    expect(kept).toMatchObject({ description: "March", sourceAmount: "1896.2" });
    expect(kept.legs![0]).toMatchObject({ accountId: mortgage, externalId: null });
    expect(await queued("transfer")).toEqual([line.id]);
    await expect(getTransferJoin(actor, line.id)).rejects.toMatchObject({ code: "NOT_FOUND" });
  });

  it("joins a line to a payment still waiting, and both go into the books as one", async () => {
    const split = await stage(payment());
    const line = await stage(received({ externalId: "LENDER-77" }));
    expect(await queued("transfer")).toEqual([split.id, line.id].sort());
    expect(await matches(split.id)).toMatchObject([
      { kind: "staged", id: line.id, type: "deposit", amount: "271.2", splitTotal: null },
    ]);
    // From the split's own row this time, which is the one that is kept.
    const joined = await join(split, line, "staged");
    expect(joined.transfer).toMatchObject({ kind: "staged", id: split.id });
    expect((await statusOf(line.id)).joinedIntoId).toBe(split.id);
    expect(await queued("transfer")).toEqual([]);

    const { committed } = await commit({ id: split.id, version: joined.transfer.version });
    const entry = await getTransaction(actor, committed[0]!.transactionId);
    expect(entry.legs![0]).toMatchObject({ accountId: mortgage, externalId: "LENDER-77" });
    expect(await balances()).toMatchObject({ Mortgage: "-299728.8" });
    expect((await statusOf(line.id)).committedTransactionId).toBe(entry.id);
    await undoTransferJoin(actor, line.id, entry.version);
    expect((await statusOf(line.id)).status).toBe("staged");
  });

  it("refuses an edit that would leave the joined line on no record", async () => {
    const entry = await enter(payment());
    const line = await stage(received());
    const joined = await join(line, entry, "committed");
    const legs = (await getTransaction(actor, entry.id)).legs!;
    const change = (draft: Record<string, unknown>) =>
      updateTransaction(actor, entry.id, {
        expectedVersion: joined.transfer.version,
        draft: { ...payment(), ...draft },
      } as Parameters<typeof updateTransaction>[2]);
    await expect(change({ legs: undefined, categoryId: interest })).rejects.toMatchObject({
      code: "CONFLICT",
      details: { joinId: line.id },
    });
    await expect(
      change({
        legs: [
          { id: legs[0]!.id, accountId: retirement, amount: "271.20" },
          { id: legs[1]!.id, categoryId: interest, amount: "1625" },
        ],
      }),
    ).rejects.toMatchObject({ code: "CONFLICT" });
    // Another figure for the same part is a correction, and the line is still in it.
    await change({
      legs: [
        { id: legs[0]!.id, accountId: mortgage, amount: "270.20" },
        { id: legs[1]!.id, categoryId: interest, amount: "1626" },
      ],
    });
  });

  it("keeps the line where the payment is made a transfer to the same loan", async () => {
    const entry = await enter(payment());
    const line = await stage(received());
    const joined = await join(line, entry, "committed");
    const changed = await updateTransaction(actor, entry.id, {
      expectedVersion: joined.transfer.version,
      draft: {
        type: "transfer",
        date: "2026-03-01",
        payee: "Home Loan Servicing",
        fromAccountId: checking,
        toAccountId: mortgage,
        sourceAmount: "1896.20",
      },
    } as Parameters<typeof updateTransaction>[2]);
    expect(await getTransferJoin(actor, line.id)).toMatchObject({
      from: { type: "withdrawal", accountName: "Checking" },
      to: { type: "deposit", accountName: "Mortgage" },
    });
    await undoTransferJoin(actor, line.id, changed.version);
    expect((await statusOf(line.id)).status).toBe("staged");
  });

  it("keeps a half joined into a transfer that is later split up", async () => {
    const left = await stage(payment({ legs: undefined }));
    const arrived = await stage(received({ amount: "1896.20" }));
    const joined = await join(left, arrived, "staged");
    const { committed } = await commit({
      id: joined.transfer.id,
      version: joined.transfer.version,
    });
    const id = committed[0]!.transactionId;
    // The transfer was the whole payment, and some of it was interest.
    const split = await updateTransaction(actor, id, {
      expectedVersion: 1,
      draft: payment(),
    } as unknown as Parameters<typeof updateTransaction>[2]);
    expect(split.type).toBe("withdrawal");
    expect(await balances()).toMatchObject({ Mortgage: "-299728.8" });
    await expect(
      updateTransaction(actor, id, {
        expectedVersion: split.version,
        draft: payment({ legs: undefined, categoryId: interest }),
      } as unknown as Parameters<typeof updateTransaction>[2]),
    ).rejects.toMatchObject({ code: "CONFLICT" });
  });

  it("offers a payslip's contribution to the account it was paid into", async () => {
    const paycheck = {
      type: "deposit",
      date: "2026-03-05",
      payee: "Employer",
      toAccountId: checking,
      amount: "2000.00",
      legs: [
        { categoryId: salary, amount: "2300.00" },
        { accountId: retirement, amount: "-300.00" },
      ],
    };
    const entry = await enter(paycheck);
    const contribution = await stage({
      type: "deposit",
      date: "2026-03-06",
      payee: "Employee contribution",
      toAccountId: retirement,
      amount: "300.00",
    });
    expect(await matches(contribution.id)).toMatchObject([
      { id: entry.id, amount: "300", splitTotal: "2000", type: "withdrawal" },
    ]);
    await join(contribution, entry, "committed");
    expect(await balances()).toMatchObject({ "401(k)": "300", Checking: "12000" });
  });

  it("never offers the payment as a whole, or a part that is not that line's", async () => {
    await enter(payment());
    const savings = await account("Savings", "savings", "0");
    const whole = await stage({
      type: "deposit",
      date: "2026-03-02",
      payee: "Transfer in",
      toAccountId: savings,
      amount: "1896.20",
    });
    const part = await stage({
      type: "deposit",
      date: "2026-03-02",
      payee: "Transfer in",
      toAccountId: savings,
      amount: "271.20",
    });
    expect(await matches(whole.id)).toEqual([]);
    expect(await matches(part.id)).toEqual([]);
    expect(await queued("transfer")).toEqual([]);
  });

  it("says what stands in the way of joining two that do not fit", async () => {
    const entry = await enter(payment());
    const wrong = await stage(received({ amount: "300" }));
    await expect(join(wrong, entry, "committed")).rejects.toThrow(/another amount/);
    const elsewhere = await stage(received({ toAccountId: retirement }));
    await expect(join(elsewhere, entry, "committed")).rejects.toThrow(/no part in that account/);
    const both = await stage(payment({ payee: "Other lender" }));
    await expect(join(both, entry, "committed")).rejects.toThrow(/split/);
    // A line already in the books would have to be taken out of them to be joined.
    const recorded = await enter(received({ date: "2026-05-01", amount: "80" }), true);
    const waiting = await stage(
      payment({
        date: "2026-05-01",
        amount: "100",
        legs: [
          { accountId: mortgage, amount: "80" },
          { categoryId: interest, amount: "20" },
        ],
      }),
    );
    await expect(join(waiting, recorded, "committed")).rejects.toThrow(
      /in the books already.*Delete the transaction, or take the part out/,
    );

    const line = await stage(received());
    await join(line, entry, "committed");
    const again = await stage(received({ date: "2026-03-04" }));
    const now = await getTransaction(actor, entry.id);
    await expect(join(again, now, "committed", { allowDuplicate: true })).rejects.toThrow(
      /has this account's line already/,
    );
  });

  it("takes a line for each of two parts in one account", async () => {
    const legs = [
      { accountId: mortgage, amount: "271.20" },
      { accountId: mortgage, amount: "100.00" },
      { categoryId: interest, amount: "1525.00" },
    ];
    const entry = await enter(payment({ legs }));
    const principal = await stage(received({ externalId: "LN-1" }));
    await join(principal, entry, "committed", { allowDuplicate: true });
    const extra = await stage(received({ amount: "100", externalId: "LN-2" }));
    await join(extra, await getTransaction(actor, entry.id), "committed", {
      allowDuplicate: true,
    });
    expect((await getTransaction(actor, entry.id)).legs).toMatchObject([
      { amount: "271.2", externalId: "LN-1" },
      { amount: "100", externalId: "LN-2" },
      { categoryId: interest, externalId: null },
    ]);
  });

  const partsOf = (...amounts: string[]) =>
    payment({
      amount: String(amounts.reduce((total, amount) => total + Number(amount), 50)),
      legs: [
        ...amounts.map((amount) => ({ accountId: mortgage, amount })),
        { categoryId: interest, amount: "50" },
      ],
    });
  const lineOf = (amount: string) => stage(received({ amount, externalId: `LN-${amount}` }));
  const offered = async (line: Row) => (await matches(line.id)).length;
  const now = (entry: Row) => getTransaction(actor, entry.id);
  const TAKEN = /has this account's line already/;

  it.each([
    ["the line for all of them", "160", "100"],
    ["the line for one of them", "100", "160"],
  ])("takes no more lines for one account's parts after %s", async (_which, first, second) => {
    const entry = await enter(partsOf("100", "60"));
    const [taken, left] = [await lineOf(first), await lineOf(second)];
    expect([await offered(taken), await offered(left)]).toEqual([1, 1]);
    await join(taken, entry, "committed");
    expect(await offered(left)).toBe(0);
    await expect(join(left, await now(entry), "committed")).rejects.toThrow(TAKEN);
  });

  it("takes a line for each of two parts of one amount, and no third", async () => {
    const entry = await enter(partsOf("50", "50"));
    const [first, second, third] = [
      await stage(received({ amount: "50", externalId: "LN-1" })),
      await stage(received({ amount: "50", externalId: "LN-2", date: "2026-03-04" })),
      await stage(received({ amount: "50", externalId: "LN-3", date: "2026-03-05" })),
    ];
    await join(first, entry, "committed");
    expect(await offered(second)).toBe(1);
    await join(second, await now(entry), "committed");
    expect((await now(entry)).legs.map(({ externalId }) => externalId)).toEqual([
      "LN-1",
      "LN-2",
      null,
    ]);
    expect(await offered(third)).toBe(0);
    await expect(join(third, await now(entry), "committed")).rejects.toThrow(TAKEN);
    await undoTransferJoin(actor, first.id, (await now(entry)).version);
    expect((await now(entry)).legs.map(({ externalId }) => externalId)).toEqual([
      null,
      "LN-2",
      null,
    ]);
  });

  it("keeps the part a line went into, whatever other part is in that account", async () => {
    const entry = await enter(partsOf("100", "60"));
    await join(await lineOf("100"), entry, "committed");
    const joined = await now(entry);
    const [hundred, sixty, rest] = joined.legs.map(({ id, accountId, categoryId, amount }) => ({
      id,
      amount,
      ...(accountId ? { accountId } : { categoryId }),
    }));
    const edit = (total: string, legs: unknown[]) =>
      updateTransaction(actor, entry.id, {
        expectedVersion: joined.version,
        draft: payment({ amount: total, legs }) as unknown as Draft,
        allowDuplicate: false,
      });
    for (const kept of [sixty, { accountId: mortgage, amount: "60" }]) {
      await expect(edit("110", [kept, rest])).rejects.toThrow(/would leave that line out/);
    }
    const after = await edit("140", [{ ...hundred, amount: "90" }, rest]);
    expect(after.legs).toMatchObject([
      { amount: "90", externalId: "LN-100" },
      { categoryId: interest },
    ]);
  });

  it("keeps a waiting split's part the same way, where no part has an id", async () => {
    const split = await stage(partsOf("100", "60"));
    await join(await lineOf("100"), split, "staged");
    const row = await getStage(actor, split.id);
    const edit = (total: string, ...amounts: string[]) =>
      updateStage(actor, split.id, {
        expectedVersion: row.version,
        draft: { ...partsOf(...amounts), amount: total },
      } as Parameters<typeof updateStage>[2]);
    await expect(edit("110", "60")).rejects.toThrow(/would leave that line out/);
    expect((await edit("150", "100")).draft).toMatchObject({ amount: "150" });
  });

  it("answers a retry with the join it made, and remembers a pair turned down", async () => {
    const entry = await enter(payment());
    const line = await stage(received());
    await declineTransfer(actor, {
      stagedId: line.id,
      other: { kind: "committed", id: entry.id },
    });
    expect(await matches(line.id)).toEqual([]);
    expect(await queued("transfer")).toEqual([]);
    expect((await getTransferMatches(actor, line.id, { wider: "true" })).matches).toMatchObject([
      { id: entry.id, declined: true },
    ]);

    const idempotencyKey = key();
    const first = await join(line, entry, "committed", { idempotencyKey });
    expect(await join(line, entry, "committed", { idempotencyKey })).toEqual(first);
    await expect(join(line, entry, "committed")).rejects.toMatchObject({ code: "NOT_FOUND" });
  });

  it("follows the payment when it is deleted and restored", async () => {
    const entry = await enter(payment());
    const line = await stage(received({ externalId: "LENDER-77" }));
    const joined = await join(line, entry, "committed");
    const gone = await setTransactionDeleted(actor, entry.id, joined.transfer.version, true);
    await expect(undoTransferJoin(actor, line.id, gone.version)).rejects.toMatchObject({
      code: "CONFLICT",
    });
    const again = await stage(received({ externalId: "LENDER-77" }));
    expect((await getStage(actor, again.id)).duplicateOfId).toBeNull();
    const back = await setTransactionDeleted(actor, entry.id, gone.version, false);
    expect(back.legs![0]!.externalId).toBe("LENDER-77");
  });

  it("holds a mass edit to the lender's line as well", async () => {
    // Two entries that a new date and payee would make one line of one account.
    const entry = await enter(payment());
    const line = await enter(received(), true);
    const bulk = (items: Row[]) =>
      bulkEditTransactions(actor, {
        selection: {
          mode: "ids",
          items: items.map(({ id, version }) => ({ id, expectedVersion: version })),
        },
        patch: { date: "2026-03-01", payee: "Home Loan Servicing" },
        idempotencyKey: key(),
      } as Parameters<typeof bulkEditTransactions>[1]);
    await expect(bulk([line])).rejects.toMatchObject({ code: "DUPLICATE" });
    expect((await getTransaction(actor, entry.id)).version).toBe(1);
  });

  it.each([
    ["the payment", true],
    ["the lender's line", false],
  ])("finds the two of them in one request with %s first", async (_which, paymentFirst) => {
    // Rows are read in the order of their ids, which are random.
    const inOrder = async (make: (draft: Record<string, unknown>) => Promise<Row>) => {
      for (;;) {
        const pair = [await make(payment()), await make(received())] as const;
        if (pair[0].id < pair[1].id === paymentFirst) return [...pair];
      }
    };
    const waiting = await inOrder((draft) => stage({ ...draft, date: "2026-03-01", payee: "HLS" }));
    await expect(commit(...waiting)).rejects.toMatchObject({ code: "DUPLICATE" });
    const recorded = await inOrder((draft) => enter({ ...draft, payee: randomUUID() }));
    await expect(
      bulkEditTransactions(actor, {
        selection: {
          mode: "ids",
          items: recorded.map(({ id, version }) => ({ id, expectedVersion: version })),
        },
        patch: { date: "2026-04-01", payee: "HLS" },
        idempotencyKey: key(),
      } as Parameters<typeof bulkEditTransactions>[1]),
    ).rejects.toMatchObject({ code: "DUPLICATE" });
  });

  it.each([
    ["no payee", { payee: "" }, { payee: "" }],
    ["no date", { date: "" }, { date: null }],
    ["no total", { amount: "" }, { splitTotal: null }],
  ])("takes a line back out of a waiting split left with %s", async (_what, change, said) => {
    const split = await stage(payment());
    const line = await stage(received({ externalId: "LN-1" }));
    await join(line, split, "staged");
    const { version, draft } = await getStage(actor, split.id);
    expect(draft).toMatchObject({ legs: [{ externalId: "LN-1" }, {}] });
    const edited = await updateStage(actor, split.id, {
      expectedVersion: version,
      draft: { ...(draft as Draft), ...change },
    } as Parameters<typeof updateStage>[2]);
    expect(edited.validationIssues).not.toEqual([]);

    const { from, transfer } = await getTransferJoin(actor, line.id);
    expect(from).toEqual({
      type: "withdrawal",
      amount: "271.2",
      accountName: "Checking",
      currency: "USD",
      payee: "Home Loan Servicing",
      date: "2026-03-01",
      description: null,
      notes: null,
      categoryName: null,
      splitTotal: "1896.2",
      ...said,
    });
    await undoTransferJoin(actor, line.id, transfer.version);
    const apart = (await getStage(actor, split.id)).draft as Draft & { legs: unknown[] };
    expect(apart).toMatchObject(change);
    expect(JSON.stringify(apart.legs)).not.toContain("LN-1");
    expect((await getStage(actor, line.id)).status).toBe("staged");
  });

  it("holds a waiting split to the same rule about the line that went into it", async () => {
    const split = await stage(payment());
    const line = await stage(received());
    const joined = await join(line, split, "staged");
    await expect(
      updateStage(actor, split.id, {
        expectedVersion: joined.transfer.version,
        draft: payment({ legs: undefined, categoryId: interest }),
      }),
    ).rejects.toMatchObject({ code: "CONFLICT" });
  });
});
