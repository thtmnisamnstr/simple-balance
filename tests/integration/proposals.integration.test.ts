import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { MAX_PROPOSAL_ROWS, MAX_PROPOSALS, type Actor } from "../../src/shared/domain.js";
import { getDb } from "../../src/server/db/client.js";
import { user } from "../../src/server/db/schema.js";
import { createAccount } from "../../src/server/services/accounts.js";
import {
  createCategory,
  listCategories,
  updateCategory,
} from "../../src/server/services/categories.js";
import {
  commitProposal,
  createProposal,
  discardProposal,
  getProposal,
  listProposals,
} from "../../src/server/services/proposals.js";
import { setStatedBalance } from "../../src/server/services/reconciliations.js";
import { createStage } from "../../src/server/services/staging.js";
import {
  createTransaction,
  getBulkTransactionSelection,
  getTransaction,
  setTransactionDeleted,
  updateTransaction,
} from "../../src/server/services/transactions.js";
import { scratchDatabase } from "./support/scratch-database.js";

const integration = describe.skipIf(!process.env.TEST_DATABASE_URL);
const database = scratchDatabase("proposals");

let owner: Actor;
let agent: Actor;
let checking: string;
let savings: string;
let food: string;
let salary: string;

const person = async () => {
  const id = randomUUID();
  await getDb()
    .insert(user)
    .values({ id, name: id, email: `${id}@example.com`, emailVerified: true });
  return id;
};

const spend = async (payee: string, amount = "10.00", extra: Record<string, unknown> = {}) =>
  createTransaction(
    owner,
    {
      type: "withdrawal",
      date: "2026-03-01",
      payee,
      description: null,
      fromAccountId: checking,
      amount,
      ...extra,
    },
    randomUUID(),
  );

const ids = (...rows: { id: string; version: number }[]) => ({
  mode: "ids" as const,
  items: rows.map(({ id, version }) => ({ id, expectedVersion: version })),
});

const propose = (change: Record<string, unknown>) =>
  createProposal(agent, { idempotencyKey: randomUUID(), ...change });

const waiting = async (actor: Actor) => (await listProposals(actor)).items;

const commit = (id: string, extra: Record<string, unknown> = {}) =>
  commitProposal(owner, { id, idempotencyKey: randomUUID(), ...extra });

/** Everything of somebody's but the proposals, the history and the answers kept for a retry. */
const books = async () => {
  const tables = ["ledger_transaction", "transaction_leg", "posting", "category", "ledger_account"];
  const read = [];
  for (const table of tables) {
    const { rows } = await getDb().execute(
      sql`select * from ${sql.identifier(table)} where user_id = ${owner.userId} order by id`,
    );
    read.push(rows);
  }
  return read;
};

const history = async (entityType: string) =>
  (
    await getDb().execute(sql`
      select operation, actor_source, entity_id from audit_event
       where user_id = ${owner.userId} and entity_type = ${entityType} order by created_at, id`)
  ).rows as { operation: string; actor_source: string; entity_id: string }[];

integration("a change proposed for somebody to decide", () => {
  beforeAll(async () => {
    // One connection, so anything here that asked the pool from inside its own
    // transaction would wait for itself.
    process.env.DATABASE_POOL_SIZE = "1";
    await database.create();
  });
  afterAll(async () => {
    delete process.env.DATABASE_POOL_SIZE;
    await database.drop();
  });
  beforeEach(async () => {
    const userId = await person();
    owner = { userId, source: "web" };
    agent = { userId, source: "mcp", clientId: "proposing-agent" };
    const account = async (name: string, currency = "USD") =>
      (
        await createAccount(owner, {
          name,
          type: "checking",
          currency,
          openingDate: "2025-01-01",
          openingBalance: "1000",
        })
      ).id;
    checking = await account("Checking");
    savings = await account("Savings");
    food = (await createCategory(owner, { name: "Food", kind: "expense" })).id;
    salary = (await createCategory(owner, { name: "Salary", kind: "income" })).id;
  });

  type Kind = {
    kind: string;
    /** The proposal, what committing it writes, and what is then true of the books. */
    ready: () => Promise<{
      change: Record<string, unknown>;
      subject: string | null;
      transactions: number | null;
      written: number;
      after: () => Promise<void>;
    }>;
  };
  const kinds: Kind[] = [
    {
      kind: "update_transaction",
      ready: async () => {
        const row = await spend("Corner shop");
        return {
          change: {
            transactionId: row.id,
            expectedVersion: row.version,
            draft: {
              type: "withdrawal",
              date: "2026-03-02",
              payee: "corner  SHOP",
              fromAccountId: checking,
              amount: "12.50",
              categoryName: "food",
            },
          },
          subject: "Corner shop",
          transactions: 1,
          written: 1,
          after: async () => {
            expect(await getTransaction(owner, row.id)).toMatchObject({
              date: "2026-03-02",
              payee: "Corner shop",
              sourceAmount: "12.5",
              categoryId: food,
              version: row.version + 1,
            });
          },
        };
      },
    },
    {
      kind: "bulk_edit_transactions",
      ready: async () => {
        const rows = [await spend("One"), await spend("Two", "11"), await spend("Three", "12")];
        return {
          change: { selection: ids(...rows), patch: { categoryId: food } },
          subject: null,
          transactions: 3,
          written: 3,
          after: async () => {
            for (const row of rows) {
              expect((await getTransaction(owner, row.id)).categoryId).toBe(food);
            }
          },
        };
      },
    },
    {
      kind: "bulk_delete_transactions",
      ready: async () => {
        const rows = [await spend("One"), await spend("Two", "11")];
        return {
          change: { selection: ids(...rows) },
          subject: null,
          transactions: 2,
          written: 2,
          after: async () => {
            for (const row of rows) {
              expect((await getTransaction(owner, row.id)).deletedAt).not.toBeNull();
            }
          },
        };
      },
    },
    {
      kind: "merge_categories",
      ready: async () => {
        const groceries = await createCategory(owner, { name: "Groceries", kind: "expense" });
        const row = await spend("Market", "20", { categoryId: groceries.id });
        return {
          change: {
            sourceCategoryIds: [groceries.id],
            targetCategoryId: food,
            targetExpectedVersion: 1,
            expectedVersions: { [groceries.id]: groceries.version },
          },
          subject: "Food",
          transactions: null,
          written: 1,
          after: async () => {
            expect((await getTransaction(owner, row.id)).categoryId).toBe(food);
            const names = (await listCategories(owner, true)).map((category) => category.name);
            expect(names).not.toContain("Groceries");
          },
        };
      },
    },
    {
      kind: "merge_payees",
      ready: async () => {
        await spend("Amazon");
        const row = await spend("AMZN Mktp", "15");
        return {
          change: { sourcePayees: ["AMZN Mktp"], targetPayee: "Amazon" },
          subject: "Amazon",
          transactions: null,
          written: 1,
          after: async () => {
            expect((await getTransaction(owner, row.id)).payee).toBe("Amazon");
          },
        };
      },
    },
  ];

  describe.each(kinds)("$kind", ({ kind, ready }) => {
    it("waits without touching the books, and is made whole when it is committed", async () => {
      const { change, subject, transactions, written, after } = await ready();
      const before = await books();
      const key = randomUUID();
      const asked = { kind, note: "Looks right to me", ...change, idempotencyKey: key };
      const proposal = await createProposal(agent, asked);
      expect(proposal).toMatchObject({
        kind,
        subject,
        note: "Looks right to me",
        transactionCount: transactions,
      });
      expect(await books()).toEqual(before);
      // The same request again is the same proposal.
      expect((await createProposal(agent, asked)).id).toBe(proposal.id);
      expect(await waiting(owner)).toMatchObject([{ id: proposal.id, kind, subject }]);
      expect(await getProposal(owner, proposal.id)).toMatchObject({
        id: proposal.id,
        stale: false,
      });

      const commitKey = randomUUID();
      const answer = await commit(proposal.id, { idempotencyKey: commitKey });
      expect(answer).toEqual({
        id: proposal.id,
        kind,
        updatedTransactionCount: written,
        updatedStagedTransactionCount: 0,
      });
      await after();
      expect(await waiting(owner)).toEqual([]);
      expect(await commit(proposal.id, { idempotencyKey: commitKey })).toEqual(answer);
      await expect(commit(proposal.id)).rejects.toMatchObject({ code: "NOT_FOUND" });
      // Who asked and who decided are both in the history.
      expect(await history("change_proposal")).toMatchObject([
        { operation: "create", actor_source: "mcp", entity_id: proposal.id },
        { operation: "commit", actor_source: "web", entity_id: proposal.id },
      ]);
    });

    it("goes without a trace on the books when it is discarded", async () => {
      const { change } = await ready();
      const before = await books();
      const proposal = await propose({ kind, ...change });
      expect(await discardProposal(owner, proposal.id)).toEqual({
        id: proposal.id,
        discarded: true,
      });
      expect(await books()).toEqual(before);
      expect(await waiting(owner)).toEqual([]);
      expect((await history("change_proposal")).map((row) => row.operation)).toEqual([
        "create",
        "discard",
      ]);
    });

    it("is nobody else's to see or decide", async () => {
      const { change } = await ready();
      const proposal = await propose({ kind, ...change });
      const stranger: Actor = { userId: await person(), source: "web" };
      const missing = { code: "NOT_FOUND" };
      expect(await waiting(stranger)).toEqual([]);
      await expect(getProposal(stranger, proposal.id)).rejects.toMatchObject(missing);
      await expect(discardProposal(stranger, proposal.id)).rejects.toMatchObject(missing);
      await expect(
        commitProposal(stranger, { id: proposal.id, idempotencyKey: randomUUID() }),
      ).rejects.toMatchObject(missing);
      // Nor can somebody propose a change to another person's records.
      await expect(
        createProposal(stranger, { kind, idempotencyKey: randomUUID(), ...change }),
      ).rejects.toMatchObject(missing);
      expect(await waiting(owner)).toHaveLength(1);
    });
  });

  it("says which agreed balance it changes, before it is committed and after", async () => {
    const row = await spend("Rent", "100");
    for (const [accountId, balance] of [
      [checking, "900"],
      [savings, "1000"],
    ] as const) {
      await setStatedBalance(owner, accountId, {
        balance,
        date: "2026-03-31",
        idempotencyKey: randomUUID(),
      });
    }
    const set = (what: string) =>
      `You set the balance of Checking to 900 USD on 2026-03-31. This ${what}.`;
    const said = async (change: Record<string, unknown>) =>
      (await getProposal(agent, (await propose(change)).id)).warnings;
    const draft = {
      type: "withdrawal",
      date: "2026-03-01",
      payee: "Rent",
      fromAccountId: checking,
      amount: "120",
    };
    const edit = {
      kind: "update_transaction",
      transactionId: row.id,
      expectedVersion: row.version,
      draft,
    };
    expect(await said({ kind: "bulk_delete_transactions", selection: ids(row) })).toEqual([
      set("changes what it held then"),
    ]);
    expect(
      await said({
        kind: "bulk_edit_transactions",
        selection: ids(row),
        patch: { payee: "Landlord" },
      }),
    ).toBeUndefined();
    expect(await said({ ...edit, draft: { ...draft, amount: "100", notes: "March" } })).toBe(
      undefined,
    );
    const arrived = (await createStage(owner, {
      idempotencyKey: randomUUID(),
      draft: {
        type: "deposit",
        date: "2026-03-02",
        payee: "From checking",
        description: null,
        toAccountId: savings,
        amount: "100",
      },
    })) as unknown as { id: string; version: number };
    expect(
      await said({
        kind: "join_transfer",
        stagedId: arrived.id,
        expectedVersion: arrived.version,
        other: { kind: "committed", id: row.id, expectedVersion: row.version },
      }),
    ).toEqual([
      "You set the balance of Savings to 1000 USD on 2026-03-31. This adds 100 USD to what it held then.",
    ]);

    const proposal = await propose(edit);
    const sentence = [set("takes 20 USD off what it held then")];
    expect((await getProposal(owner, proposal.id)).warnings).toEqual(sentence);
    expect(await commit(proposal.id)).toMatchObject({ warnings: sentence });
  });

  it("says of a day a balance was set for only what that balance had", async () => {
    const day = "2026-03-31";
    const lunch = await spend("Lunch", "10", { date: day });
    await setStatedBalance(owner, checking, {
      balance: "990",
      date: day,
      idempotencyKey: randomUUID(),
    });
    const dinner = await spend("Dinner", "25", { date: day });
    const said = async (row: typeof lunch, amount: string, date = day) => {
      const { id } = await propose({
        kind: "update_transaction",
        transactionId: row.id,
        expectedVersion: row.version,
        draft: { type: "withdrawal", date, payee: "Food", fromAccountId: checking, amount },
      });
      return (await getProposal(agent, id)).warnings;
    };
    expect(await said(dinner, "30")).toBeUndefined();
    expect(await said(dinner, "25", "2026-03-30")).toHaveLength(1);
    expect(await said(lunch, "12")).toHaveLength(1);
    expect(await said(lunch, "10", "2026-03-30")).toBeUndefined();
  });

  it("is refused whole when one row of it has changed since, and still waits", async () => {
    const rows = [await spend("One"), await spend("Two", "11"), await spend("Three", "12")];
    const proposal = await propose({
      kind: "bulk_edit_transactions",
      selection: ids(...rows),
      patch: { categoryId: food },
    });
    await updateTransaction(owner, rows[1]!.id, {
      expectedVersion: rows[1]!.version,
      draft: {
        type: "withdrawal",
        date: "2026-03-01",
        payee: "Two",
        fromAccountId: checking,
        amount: "99",
      },
    });
    const before = await books();
    await expect(commit(proposal.id)).rejects.toMatchObject({
      code: "STALE_VERSION",
      status: 409,
      message: expect.stringContaining("nothing was written"),
      details: { proposalId: proposal.id },
    });
    expect(await books()).toEqual(before);
    const seen = await getProposal(owner, proposal.id);
    expect(seen.stale).toBe(true);
    expect(
      seen.transactions.map(({ payee, stale, changes }) => [payee, stale, changes.length]),
    ).toEqual(
      expect.arrayContaining([
        ["One", false, 1],
        ["Two", true, 0],
        ["Three", false, 1],
      ]),
    );
  });

  it("is stale when what a merge would fold in is no longer there", async () => {
    await spend("Amazon");
    const row = await spend("AMZN Mktp", "15");
    const groceries = await createCategory(owner, { name: "Groceries", kind: "expense" });
    const payees = await propose({
      kind: "merge_payees",
      sourcePayees: ["AMZN Mktp"],
      targetPayee: "Amazon",
    });
    const merge = {
      kind: "merge_categories",
      sourceCategoryIds: [groceries.id],
      targetCategoryId: food,
      targetExpectedVersion: 1,
      expectedVersions: { [groceries.id]: groceries.version },
    };
    const first = await propose(merge);
    const second = await propose(merge);
    await updateTransaction(owner, row.id, {
      expectedVersion: row.version,
      draft: {
        type: "withdrawal",
        date: "2026-03-01",
        payee: "Somebody else",
        fromAccountId: checking,
        amount: "15",
      },
    });
    await commit(first.id);
    for (const id of [payees.id, second.id]) {
      expect((await getProposal(owner, id)).stale).toBe(true);
      await expect(commit(id)).rejects.toMatchObject({ code: "STALE_VERSION" });
    }
  });

  it("asks before leaving two entries that look the same", async () => {
    const [first, second] = [await spend("Shop"), await spend("Shop", "11")];
    const proposal = await propose({
      kind: "update_transaction",
      transactionId: second.id,
      expectedVersion: second.version,
      draft: {
        type: "withdrawal",
        date: first.date,
        payee: "Shop",
        fromAccountId: checking,
        amount: "10",
      },
    });
    await expect(commit(proposal.id)).rejects.toMatchObject({ code: "DUPLICATE" });
    expect(await waiting(owner)).toHaveLength(1);
    await commit(proposal.id, { allowDuplicate: true });
    expect((await getTransaction(owner, second.id)).sourceAmount).toBe("10");
  });

  it("means the rows a filter found, and not one that matches it later", async () => {
    await spend("Bakery");
    await spend("Bakery", "11");
    const filter = { search: "Bakery" };
    const { count, fingerprint } = await getBulkTransactionSelection(owner, {
      filter,
      excludedIds: [],
    });
    const proposal = await propose({
      kind: "bulk_edit_transactions",
      selection: {
        mode: "filter",
        filter,
        excludedIds: [],
        expectedCount: count,
        expectedFingerprint: fingerprint,
      },
      patch: { categoryId: food },
    });
    const later = await spend("Bakery", "12");
    expect((await commit(proposal.id)).updatedTransactionCount).toBe(2);
    expect((await getTransaction(owner, later.id)).categoryId).toBeNull();
  });

  it("names a category nobody has yet, and makes it only when it is committed", async () => {
    const row = await spend("Vet");
    const proposal = await propose({
      kind: "update_transaction",
      transactionId: row.id,
      expectedVersion: row.version,
      draft: {
        type: "withdrawal",
        date: "2026-03-01",
        payee: "Vet",
        fromAccountId: checking,
        amount: "10",
        categoryName: "Pets",
      },
    });
    const names = async () => (await listCategories(owner)).map((category) => category.name);
    expect(await names()).not.toContain("Pets");
    expect((await getProposal(owner, proposal.id)).transactions[0]!.changes).toEqual([
      { field: "category", before: [], after: [{ text: "Pets", isNew: true }] },
    ]);
    await commit(proposal.id);
    expect(await names()).toContain("Pets");
  });

  it("says what would be different, in names and by currency", async () => {
    const row = await spend("Shop", "30", { categoryId: food, notes: "Receipt in the drawer" });
    const seen = async (draft: Record<string, unknown>) => {
      const proposal = await propose({
        kind: "update_transaction",
        transactionId: row.id,
        expectedVersion: row.version,
        draft: { date: "2026-03-01", payee: "Shop", ...draft },
      });
      const { changes } = (await getProposal(owner, proposal.id)).transactions[0]!;
      return Object.fromEntries(changes.map(({ field, ...sides }) => [field, sides]));
    };

    // Left out of the draft is cleared, so it is shown as going.
    expect(
      await seen({ type: "withdrawal", fromAccountId: savings, amount: "30", categoryId: food }),
    ).toEqual({
      account: { before: [{ text: "Checking" }], after: [{ text: "Savings" }] },
      notes: { before: [{ text: "Receipt in the drawer" }], after: [] },
    });
    // A category that runs against the entry is a refund, and is said to be.
    expect(
      await seen({
        type: "deposit",
        toAccountId: checking,
        amount: "31.5",
        categoryId: food,
        notes: "Receipt in the drawer",
      }),
    ).toEqual({
      type: { before: [{ text: "withdrawal" }], after: [{ text: "deposit" }] },
      amount: {
        before: [{ amount: "30", currency: "USD" }],
        after: [{ amount: "31.5", currency: "USD" }],
      },
      countsAs: { before: [{ text: "spending" }], after: [{ text: "a refund of spending" }] },
    });
    expect(
      await seen({
        type: "withdrawal",
        fromAccountId: checking,
        amount: "30",
        notes: "Receipt in the drawer",
        legs: [
          { categoryId: food, amount: "20", note: "Lunch" },
          { categoryName: "Soap", amount: "10" },
        ],
      }),
    ).toEqual({
      category: { before: [{ text: "Food" }], after: [] },
      split: {
        before: [],
        after: [
          { text: "Food: Lunch", amount: "20", currency: "USD" },
          { text: "Soap", isNew: true, amount: "10", currency: "USD" },
        ],
      },
    });
    // Which way a part went is in its words, so its amount has no sign.
    const inAccounts = {
      type: "withdrawal",
      fromAccountId: checking,
      amount: "30",
      notes: "Receipt in the drawer",
    };
    expect(
      await seen({
        ...inAccounts,
        legs: [
          { categoryId: food, amount: "40" },
          { accountId: savings, amount: "-10" },
        ],
      }),
    ).toEqual({
      category: { before: [{ text: "Food" }], after: [] },
      split: {
        before: [],
        after: [
          { text: "Food", amount: "40", currency: "USD" },
          { text: "From Savings", amount: "10", currency: "USD" },
        ],
      },
    });
    expect(
      await seen({
        ...inAccounts,
        legs: [
          { accountId: savings, amount: "25" },
          { accountId: savings, amount: "5", note: "Holiday" },
        ],
      }),
    ).toEqual({
      category: { before: [{ text: "Food" }], after: [] },
      split: {
        before: [],
        after: [
          { text: "To Savings", amount: "25", currency: "USD" },
          { text: "To Savings: Holiday", amount: "5", currency: "USD" },
        ],
      },
      countsAs: { before: [{ text: "spending" }], after: [] },
    });
    expect(
      await seen({
        type: "transfer",
        fromAccountId: checking,
        toAccountId: savings,
        sourceAmount: "30",
        notes: "Receipt in the drawer",
      }),
    ).toEqual({
      type: { before: [{ text: "withdrawal" }], after: [{ text: "transfer" }] },
      toAccount: { before: [], after: [{ text: "Savings" }] },
      destinationAmount: { before: [], after: [{ amount: "30", currency: "USD" }] },
      category: { before: [{ text: "Food" }], after: [] },
      countsAs: { before: [{ text: "spending" }], after: [] },
    });
  });

  it("describes a refund by the side it is on, not by a category that allows both", async () => {
    const kept = await createCategory(owner, { name: "Returns", kind: "expense" });
    const refund = await createTransaction(
      owner,
      {
        type: "deposit",
        date: "2026-03-02",
        payee: "Shop",
        description: null,
        toAccountId: checking,
        amount: "12",
        categoryId: kept.id,
      },
      randomUUID(),
    );
    await updateCategory(owner, kept.id, { kind: "both", expectedVersion: kept.version });
    const other = await createCategory(owner, { name: "Either way", kind: "both" });
    const seen = async (categoryId: string) => {
      const proposal = await propose({
        kind: "bulk_edit_transactions",
        selection: {
          mode: "ids",
          items: [{ id: refund.id, expectedVersion: refund.version }],
        },
        patch: { categoryId },
      });
      const { changes } = (await getProposal(owner, proposal.id)).transactions[0]!;
      return changes.find(({ field }) => field === "countsAs");
    };
    // To another that allows both, nothing says it is a refund any longer.
    expect(await seen(other.id)).toMatchObject({
      before: [{ text: "a refund of spending" }],
      after: [{ text: "income" }],
    });
  });

  it("says nothing changes about a row it deletes, or where a merge would fold it in", async () => {
    const row = await spend("Shop");
    const removal = await propose({ kind: "bulk_delete_transactions", selection: ids(row) });
    expect(await getProposal(owner, removal.id)).toMatchObject({
      merge: null,
      transactionsTruncated: false,
      transactions: [{ id: row.id, payee: "Shop", amount: "10", currency: "USD", changes: [] }],
    });
    await spend("Store", "11");
    const merge = await propose({
      kind: "merge_payees",
      sourcePayees: ["Store"],
      targetPayee: "Shop",
    });
    expect(await getProposal(owner, merge.id)).toMatchObject({
      transactions: [],
      merge: { target: "Shop", sources: [{ name: "Store", transactionCount: 1 }] },
    });
  });

  it("is refused while whoever asked is still there, for what committing it would be", async () => {
    const row = await spend("Shop", "10", { categoryId: food });
    const gone = await spend("Gone", "11");
    await setTransactionDeleted(owner, gone.id, gone.version, true);
    const before = await books();
    const refused = (change: Record<string, unknown>, code: string) =>
      expect(propose(change)).rejects.toMatchObject({ code });
    // It would change nothing.
    await refused(
      { kind: "bulk_edit_transactions", selection: ids(row), patch: { categoryId: food } },
      "VALIDATION_ERROR",
    );
    await refused(
      {
        kind: "bulk_delete_transactions",
        selection: ids({ id: gone.id, version: gone.version + 1 }),
      },
      "VALIDATION_ERROR",
    );
    // It would make refunds of rows nobody looked at.
    await refused(
      { kind: "bulk_edit_transactions", selection: ids(row), patch: { categoryId: salary } },
      "VALIDATION_ERROR",
    );
    // It was read before somebody changed it.
    await refused(
      { kind: "bulk_delete_transactions", selection: ids({ ...row, version: 9 }) },
      "STALE_VERSION",
    );
    // A category named with a user id is not a field at all.
    await expect(
      propose({ kind: "merge_payees", sourcePayees: ["A"], targetPayee: "B", userId: "x" }),
    ).rejects.toMatchObject({ name: "ZodError" });
    expect(await books()).toEqual(before);
    expect(await waiting(owner)).toEqual([]);
  });

  it("takes as many transactions as one commit may write, and no more", async () => {
    await getDb().execute(sql`
      insert into ledger_transaction
        (user_id, type, date, payee, source_account_id, source_amount, source_currency)
      select ${owner.userId}, 'withdrawal', '2026-04-01', 'Row ' || n, ${checking}, 1, 'USD'
        from generate_series(1, ${MAX_PROPOSAL_ROWS + 1}) n`);
    const { rows } = await getDb().execute(sql`
      select id, version from ledger_transaction where user_id = ${owner.userId} order by id`);
    const all = rows as { id: string; version: number }[];
    const change = (some: typeof all) => ({
      kind: "bulk_edit_transactions",
      selection: ids(...some),
      patch: { categoryId: food },
    });
    await expect(propose(change(all))).rejects.toMatchObject({
      code: "VALIDATION_ERROR",
      message: expect.stringContaining("at most 500"),
    });
    const proposal = await propose(change(all.slice(1)));
    expect(proposal.transactionCount).toBe(MAX_PROPOSAL_ROWS);
    const some = await getProposal(owner, proposal.id, { maxTransactions: 3 });
    expect([some.transactions.length, some.transactionsTruncated]).toEqual([3, true]);
    const short = await getProposal(owner, proposal.id, { maxCharacters: 1_000 });
    expect(short.transactions.length).toBeGreaterThan(1);
    expect(JSON.stringify(short.transactions).length).toBeLessThan(1_100);
    expect(short.transactionsTruncated).toBe(true);
    expect((await getProposal(owner, proposal.id)).transactionsTruncated).toBe(false);
    expect((await commit(proposal.id)).updatedTransactionCount).toBe(MAX_PROPOSAL_ROWS);
  }, 60_000);

  it("stops at as many as anybody would read", async () => {
    const row = await spend("Shop");
    await getDb().execute(sql`
      insert into change_proposal (user_id, kind, request)
      select ${owner.userId}, 'bulk_delete_transactions', '{}'
        from generate_series(1, ${MAX_PROPOSALS})`);
    await expect(
      propose({ kind: "bulk_delete_transactions", selection: ids(row) }),
    ).rejects.toMatchObject({ code: "CONFLICT", details: { limit: MAX_PROPOSALS } });
  });
});
