import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Actor } from "../../src/shared/domain.js";
import { getDb } from "../../src/server/db/client.js";
import { user } from "../../src/server/db/schema.js";
import { createAccount } from "../../src/server/services/accounts.js";
import { createCategory } from "../../src/server/services/categories.js";
import {
  commitStages,
  createStage,
  getStagedDuplicateReview,
  listStages,
  previewBulkStageSelection,
} from "../../src/server/services/staging.js";
import { createTransaction } from "../../src/server/services/transactions.js";
import { scratchDatabase } from "./support/scratch-database.js";

const connection = process.env.TEST_DATABASE_URL;
const integration = describe.skipIf(!connection);
const database = scratchDatabase("staged_duplicates");
const actor: Actor = { userId: "staged-dup-user", source: "web" };

let keySeed = 0;
const nextKey = () => `dup-${String((keySeed += 1)).padStart(6, "0")}`;

let checkingId = "";
let cardId = "";
let foodId = "";
let funId = "";
let committedId = "";

const stage = async (draft: Record<string, unknown>) =>
  createStage(actor, { draft, idempotencyKey: nextKey() });

const commit = (rows: { id: string; version: number }[]) =>
  commitStages(actor, {
    stagedIds: rows.map((row) => row.id),
    expectedVersions: Object.fromEntries(rows.map((row) => [row.id, row.version])),
    idempotencyKey: nextKey(),
  });

const flagged = async () => {
  const page = await listStages(actor, { limit: 100 });
  return Object.fromEntries(
    page.items.map((row) => [
      String((row.draft as { payee?: unknown }).payee),
      row.likelyDuplicateOfId,
    ]),
  );
};

integration("a staged row that looks like a committed transaction", () => {
  beforeAll(async () => {
    await database.create();
    await getDb().insert(user).values({
      id: actor.userId,
      name: "Staged Duplicates",
      email: "staged-dup@example.com",
      emailVerified: true,
    });
    checkingId = (
      await createAccount(actor, {
        name: "Checking",
        type: "checking",
        currency: "USD",
        openingDate: "2026-01-01",
        openingBalance: "5000",
      })
    ).id;
    cardId = (
      await createAccount(actor, {
        name: "Card",
        type: "credit_card",
        currency: "USD",
        openingDate: "2026-01-01",
        openingBalance: "0",
      })
    ).id;
    foodId = (await createCategory(actor, { name: "Food", kind: "expense" })).id;
    funId = (await createCategory(actor, { name: "Fun", kind: "expense" })).id;

    committedId = (
      await createTransaction(
        actor,
        {
          type: "withdrawal",
          date: "2026-03-10",
          payee: "SQ *BLUE BOTTLE",
          amount: "42.50",
          fromAccountId: checkingId,
          categoryId: foodId,
        } as never,
        nextKey(),
      )
    ).id;
  });

  afterAll(async () => {
    await database.drop();
  });

  /**
   * The pair this exists for. `findDuplicate`, which the commit guard uses,
   * wants the same day and the same payee, and a real import has neither: the
   * bank posts when it settles and names the merchant its own way.
   */
  it("finds it across a different payee, a different category and a few days", async () => {
    await stage({
      type: "withdrawal",
      date: "2026-03-12",
      payee: "Blue Bottle Coffee",
      amount: "42.50",
      fromAccountId: checkingId,
      categoryId: funId,
    });
    expect((await flagged())["Blue Bottle Coffee"]).toBe(committedId);
  });

  it("stops at the edge of the window rather than a little past it", async () => {
    await stage({
      type: "withdrawal",
      date: "2026-03-13",
      payee: "Three days out",
      amount: "42.50",
      fromAccountId: checkingId,
    });
    await stage({
      type: "withdrawal",
      date: "2026-03-14",
      payee: "Four days out",
      amount: "42.50",
      fromAccountId: checkingId,
    });
    const rows = await flagged();
    expect(rows["Three days out"]).toBe(committedId);
    expect(rows["Four days out"]).toBeNull();
  });

  it("keeps two unrelated spends of the same size apart", async () => {
    await stage({
      type: "withdrawal",
      date: "2026-03-10",
      payee: "Other account",
      amount: "42.50",
      fromAccountId: cardId,
    });
    await stage({
      type: "withdrawal",
      date: "2026-03-10",
      payee: "Other amount",
      amount: "42.51",
      fromAccountId: checkingId,
    });
    await stage({
      type: "deposit",
      date: "2026-03-10",
      payee: "Other direction",
      amount: "42.50",
      toAccountId: checkingId,
    });
    const rows = await flagged();
    expect(rows["Other account"]).toBeNull();
    expect(rows["Other amount"]).toBeNull();
    expect(rows["Other direction"]).toBeNull();
  });

  /**
   * A row whose draft holds whatever a CSV put in the date column is exactly the
   * row somebody is in the queue to fix. The date cast would raise on it, which
   * is why the comparison sits behind a `case` rather than an `and`.
   */
  it("reads a queue holding drafts it cannot parse", async () => {
    await stage({
      type: "withdrawal",
      date: "not-a-date",
      payee: "Bad date",
      amount: "42.50",
      fromAccountId: checkingId,
    });
    await stage({
      type: "withdrawal",
      payee: "No date",
      amount: "42.50",
      fromAccountId: checkingId,
    });
    await stage({
      type: "withdrawal",
      date: "2026-03-10",
      payee: "Bad amount",
      amount: "42x50",
      fromAccountId: checkingId,
    });
    const rows = await flagged();
    expect(rows["Bad date"]).toBeNull();
    expect(rows["No date"]).toBeNull();
    expect(rows["Bad amount"]).toBeNull();
  });

  it("offers them all under the one duplicate filter", async () => {
    const page = await listStages(actor, { limit: 100, validity: "duplicate" });
    const payees = page.items.map((row) => (row.draft as { payee?: unknown }).payee);
    expect(payees).toContain("Blue Bottle Coffee");
    expect(payees).toContain("Three days out");
    expect(payees).not.toContain("Four days out");
    expect(page.totalCount).toBe(payees.length);
  });

  it("stops flagging once the committed transaction is deleted", async () => {
    const { setTransactionDeleted, getTransaction } =
      await import("../../src/server/services/transactions.js");
    const current = await getTransaction(actor, committedId);
    await setTransactionDeleted(actor, committedId, current.version, true, true);
    try {
      expect((await flagged())["Blue Bottle Coffee"]).toBeNull();
    } finally {
      const deleted = await getTransaction(actor, committedId);
      await setTransactionDeleted(actor, committedId, deleted.version, false, true);
    }
  });

  /**
   * Which side is which. A committed transaction is second whatever its date,
   * because it is the one already in the books and the staged row is the one
   * still up for a decision.
   */
  it("puts the committed transaction second", async () => {
    const page = await listStages(actor, { limit: 100 });
    const subject = page.items.find(
      (row) => (row.draft as { payee?: unknown }).payee === "Blue Bottle Coffee",
    )!;
    const review = await getStagedDuplicateReview(actor, subject.id);
    expect(review.first.kind).toBe("staged");
    expect(review.first.staged?.id).toBe(subject.id);
    expect(review.second?.kind).toBe("committed");
    expect(review.second?.committed?.id).toBe(committedId);
    expect(review.second?.staged).toBeNull();
    expect(review.first.committed).toBeNull();
  });

  it("puts the older row second when both sides are staged", async () => {
    const older = await stage({
      type: "withdrawal",
      date: "2026-05-01",
      payee: "Twice entered",
      amount: "88.00",
      fromAccountId: checkingId,
    });
    const newer = await stage({
      type: "withdrawal",
      date: "2026-05-01",
      payee: "Twice entered",
      amount: "88.00",
      fromAccountId: checkingId,
    });

    const fromNewer = await getStagedDuplicateReview(actor, newer.id);
    expect(fromNewer.first.staged?.id).toBe(newer.id);
    expect(fromNewer.second?.kind).toBe("staged");
    expect(fromNewer.second?.staged?.id).toBe(older.id);

    // Opened from either side, the older row is still the one underneath.
    const fromOlder = await getStagedDuplicateReview(actor, older.id);
    expect(fromOlder.first.staged?.id).toBe(newer.id);
    expect(fromOlder.second?.staged?.id).toBe(older.id);
  });

  /**
   * One bank's OFX gives a line a reference and its CSV of the same month does
   * not. The commit refuses the second of the two either way, so both have to
   * say so while they wait: the badge compared the one key each row keeps, and
   * those are different keys for the same line.
   */
  it("badges both copies of a line one file gave a reference and the other did not", async () => {
    const line = {
      type: "withdrawal",
      date: "2026-05-04",
      payee: "Harbor Water",
      amount: "61.18",
      fromAccountId: checkingId,
    };
    const fromOfx = await stage({ ...line, externalId: "OFX-90210" });
    const fromCsv = await stage(line);

    const waiting = await listStages(actor, { limit: 100, payee: "Harbor Water" });
    expect(waiting.items.map((row) => row.repeatsStagedRow)).toEqual([true, true]);
    const found = await listStages(actor, { limit: 100, validity: "duplicate" });
    expect(found.items.map((row) => row.id)).toEqual(
      expect.arrayContaining([fromOfx.id, fromCsv.id]),
    );
    expect((await getStagedDuplicateReview(actor, fromCsv.id)).second?.staged?.id).toBe(fromOfx.id);
    await expect(commit([fromOfx, fromCsv])).rejects.toMatchObject({ code: "DUPLICATE" });
  });

  /**
   * A transfer repeats the payment that is half of it. The row read Ready, and
   * committing it beside the transfer was refused.
   */
  it("badges a payment beside the waiting transfer it is half of", async () => {
    const moved = { date: "2026-05-06", payee: "Card payment", fromAccountId: checkingId };
    const transfer = await stage({
      ...moved,
      type: "transfer",
      toAccountId: cardId,
      sourceAmount: "175.00",
    });
    const payment = await stage({ ...moved, type: "withdrawal", amount: "175.00" });
    // The same money the same day to somebody else is two payments.
    const other = await stage({
      ...moved,
      type: "withdrawal",
      payee: "Somebody else",
      amount: "175.00",
    });

    const waiting = await listStages(actor, { limit: 100, start: "2026-05-06", end: "2026-05-06" });
    expect(Object.fromEntries(waiting.items.map((row) => [row.id, row.repeatsStagedRow]))).toEqual({
      [transfer.id]: true,
      [payment.id]: true,
      [other.id]: false,
    });
    const ready = await listStages(actor, { limit: 100, validity: "valid" });
    expect(ready.items.map((row) => row.id)).toContain(other.id);
    expect(ready.items.map((row) => row.id)).not.toContain(payment.id);
    await expect(commit([transfer, payment])).rejects.toMatchObject({ code: "DUPLICATE" });
  });

  /**
   * Compared a row at a time, every waiting row read every entry near its date
   * again: a queue of 13,800 beside 200,000 entries took over a minute, on a
   * connection somebody else was waiting for. This is 60 million of those
   * comparisons, which takes minutes that way and about a second as one query.
   * Nothing is analyzed first, because right after an import nothing has been.
   */
  it("finds them in a long queue beside a long ledger", async () => {
    const busy: Actor = { userId: "staged-dup-busy", source: "web" };
    await getDb().insert(user).values({
      id: busy.userId,
      name: "Busy",
      email: "staged-dup-busy@example.com",
      emailVerified: true,
    });
    const account = await createAccount(busy, {
      name: "Everyday",
      type: "checking",
      currency: "USD",
      openingDate: "2026-01-01",
      openingBalance: "0",
    });
    // Straight into the tables, because what is measured is the reading of them.
    await getDb().execute(sql`
      insert into ledger_transaction
        (user_id, type, date, payee, source_account_id, source_amount, source_currency)
      select ${busy.userId}, 'withdrawal', date '2026-04-01' + n % 3, 'Shop ' || n,
        ${account.id}::uuid, n + 0.25, 'USD'
      from generate_series(1, 30000) n
    `);
    await getDb().execute(sql`
      insert into staged_transaction (user_id, draft)
      select ${busy.userId}, jsonb_build_object('type', 'withdrawal', 'date', '2026-04-02',
        'payee', 'Bank ' || n, 'fromAccountId', ${account.id}::text,
        'amount', (case when n <= 5 then n + 0.25 else n + 0.5 end)::text)
      from generate_series(1, 2000) n
    `);
    const found = await listStages(busy, { validity: "duplicate" });
    expect(found.totalCount).toBe(5);
  }, 30_000);

  // Compared with the books as it is staged, and not again until its commit was
  // refused: committing the first of two took the mark off the second.
  it("badges a row whose bank reference reached the books after it", async () => {
    const line = {
      type: "withdrawal",
      date: "2026-05-20",
      payee: "Tide Power",
      amount: "71.40",
      fromAccountId: checkingId,
      externalId: "LATE-1",
    };
    const first = await stage(line);
    const second = await stage({ ...line, date: "2026-06-20", payee: "Tide", amount: "70.00" });
    const selected = () =>
      previewBulkStageSelection(actor, {
        filter: { validity: "duplicate", search: "Tide" },
        excludedIds: [],
      });
    expect(await selected()).toMatchObject({ count: 2, duplicateCount: 2 });
    const { committed } = (await commit([first])) as { committed: { transactionId: string }[] };
    const [waiting] = (await listStages(actor, { limit: 100, search: "Tide" })).items;
    expect(waiting).toMatchObject({
      id: second.id,
      likelyDuplicateOfId: committed[0]!.transactionId,
    });
    expect(await selected()).toMatchObject({ count: 1, duplicateCount: 1 });
    expect((await getStagedDuplicateReview(actor, second.id)).second?.committed?.id).toBe(
      committed[0]!.transactionId,
    );
    await expect(commit([second])).rejects.toMatchObject({ code: "DUPLICATE" });
  });

  it("badges a transfer by the reference of the bank it reached", async () => {
    const waiting = await stage({
      type: "transfer",
      date: "2026-05-22",
      payee: "Sweep out",
      fromAccountId: checkingId,
      toAccountId: cardId,
      sourceAmount: "33.10",
      externalId: "SWEEP-OUT",
      destinationExternalId: "SWEEP-IN",
    });
    const marked = async () =>
      (await listStages(actor, { limit: 100, validity: "duplicate" })).items.find(
        (row) => row.id === waiting.id,
      )?.likelyDuplicateOfId;
    expect(await marked()).toBeUndefined();
    const entry = await createTransaction(
      actor,
      {
        type: "deposit",
        date: "2026-06-30",
        payee: "Sweep in",
        amount: "33.00",
        toAccountId: cardId,
        externalId: "SWEEP-IN",
      } as never,
      nextKey(),
    );
    expect(await marked()).toBe(entry.id);
  });

  it("runs its queries without compiling them first", async () => {
    const { rows } = await getDb().execute<{ jit: string }>(sql`show jit`);
    expect(rows).toEqual([{ jit: "off" }]);
  });

  it("offers no second side once nothing matches the row", async () => {
    const alone = await stage({
      type: "withdrawal",
      date: "2026-06-01",
      payee: "Only one of these",
      amount: "123.45",
      fromAccountId: checkingId,
    });
    const review = await getStagedDuplicateReview(actor, alone.id);
    expect(review.first.staged?.id).toBe(alone.id);
    expect(review.second).toBeNull();
  });

  it("refuses to review a row that has left the queue", async () => {
    const { deleteStages } = await import("../../src/server/services/staging.js");
    const doomed = await stage({
      type: "withdrawal",
      date: "2026-07-01",
      payee: "About to go",
      amount: "9.99",
      fromAccountId: checkingId,
    });
    await deleteStages(actor, {
      stagedIds: [doomed.id],
      expectedVersions: { [doomed.id]: doomed.version },
    });
    await expect(getStagedDuplicateReview(actor, doomed.id)).rejects.toThrow(/not found/i);
  });

  it("sorts the amount column on a queue holding an unparseable amount", async () => {
    const page = await listStages(actor, {
      limit: 100,
      sort: "amount",
      direction: "desc",
    });
    expect(page.items.length).toBeGreaterThan(0);
  });

  it.each([
    ["a day that month does not have", "2026-02-30"],
    ["a month that does not exist", "2026-13-01"],
    ["the year before year one", "0000-01-01"],
    ["digits that are not a date at all", "9999-99-99"],
  ])("still lists the queue holding %s", async (_label, date) => {
    const row = await stage({
      type: "withdrawal",
      date,
      payee: "Impossible day",
      amount: "200",
      fromAccountId: checkingId,
    });
    expect(row.validationIssues.some((issue) => issue.field === "date")).toBe(true);

    for (const sort of ["date", "amount", "status"] as const) {
      const page = await listStages(actor, { limit: 100, sort });
      expect(page.items.map((item) => item.id)).toContain(row.id);
    }
    for (const validity of ["invalid", "duplicate"] as const) {
      await expect(listStages(actor, { limit: 100, validity })).resolves.toBeDefined();
    }
    const review = await getStagedDuplicateReview(actor, row.id);
    expect(review.second).toBeNull();
  });

  it("still lists the queue holding an amount too long for numeric", async () => {
    const row = await stage({
      type: "withdrawal",
      date: "2026-07-04",
      payee: "Too many digits",
      amount: "9".repeat(200_000),
      fromAccountId: checkingId,
    });
    expect(row.validationIssues.some((issue) => issue.field === "amount")).toBe(true);

    const page = await listStages(actor, { limit: 100, sort: "amount" });
    expect(page.items.map((item) => item.id)).toContain(row.id);
  });

  /**
   * The badge, the `duplicate` filter and the Status ordering are three readings
   * of one question, and they disagreed: a row flagged only because something
   * already committed looks like the same money sorted in among the rows that are
   * ready to go, so ordering by Status put the very rows the badge was drawing
   * attention to at the bottom.
   */
  it("sorts a row the badge calls a possible repeat above the ready ones", async () => {
    const page = await listStages(actor, {
      limit: 100,
      sort: "status",
      direction: "asc",
    });
    const ranked = (row: (typeof page.items)[number]) =>
      row.duplicateOfId !== null ||
      row.repeatsStagedRow === true ||
      row.likelyDuplicateOfId !== null;

    // The fixture has at least one of each, or this proves nothing.
    expect(page.items.some(ranked)).toBe(true);
    expect(page.items.some((row) => !ranked(row) && !row.validationIssues.length)).toBe(true);

    const rank = page.items.map((row) => (row.validationIssues.length ? 0 : ranked(row) ? 1 : 2));
    expect(rank).toEqual([...rank].sort((left, right) => left - right));
  });

  /**
   * A transfer states its amount as `sourceAmount`, which is what the queue
   * shows for one, so ordering on `amount` alone left every transfer with no
   * value to sort by and sent them all to one end.
   */
  it("orders a transfer by the amount the queue shows for it", async () => {
    await stage({
      type: "transfer",
      date: "2026-06-01",
      payee: "Sweep",
      fromAccountId: checkingId,
      toAccountId: cardId,
      sourceAmount: "77.00",
    });

    const page = await listStages(actor, {
      limit: 100,
      sort: "amount",
      direction: "asc",
    });
    const shown = page.items
      .map((row) => {
        const draft = row.draft as {
          type?: string;
          amount?: string;
          sourceAmount?: string;
        };
        return draft.type === "transfer" ? draft.sourceAmount : draft.amount;
      })
      .filter(
        (value): value is string => typeof value === "string" && Number.isFinite(Number(value)),
      )
      .map(Number);

    expect(shown).toEqual([...shown].sort((left, right) => left - right));
    expect(shown).toContain(77);
  });
});
