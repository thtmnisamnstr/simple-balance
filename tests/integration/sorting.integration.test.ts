import { sql } from "drizzle-orm";
import { ordered } from "../../src/server/services/sorting.js";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Actor } from "../../src/shared/domain.js";
import { getDb } from "../../src/server/db/client.js";
import { scratchDatabase } from "./support/scratch-database.js";
import { user } from "../../src/server/db/schema.js";
import { createAccount } from "../../src/server/services/accounts.js";
import { createCategory } from "../../src/server/services/categories.js";
import { encodeCursor } from "../../src/server/services/cursor.js";
import { createTransaction, listTransactions } from "../../src/server/services/transactions.js";

const connection = process.env.TEST_DATABASE_URL;
const integration = describe.skipIf(!connection);
const database = scratchDatabase("sorting");
const actor: Actor = { userId: "integration-sorting", source: "web" };

async function payeesInOrder(sort: string, direction: string) {
  const page = await listTransactions(actor, { sort, direction, limit: 50 });
  return page.items.map((item) => item.payee);
}

integration("list ordering", () => {
  let checkingId: string;
  let savingsId: string;

  beforeAll(async () => {
    await database.create();
    await getDb().insert(user).values({
      id: actor.userId,
      name: "Sorting Tenant",
      email: "sorting@example.com",
      emailVerified: true,
    });

    // "Alpha" sorts before "Zulu" by name but is created second, so a name sort
    // cannot accidentally pass by falling back to insertion order.
    savingsId = (
      await createAccount(actor, {
        name: "Zulu Savings",
        type: "savings",
        currency: "USD",
        openingDate: "2027-01-01",
        openingBalance: "0",
      })
    ).id;
    checkingId = (
      await createAccount(actor, {
        name: "Alpha Checking",
        type: "checking",
        currency: "USD",
        openingDate: "2027-01-01",
        openingBalance: "0",
      })
    ).id;
    const travel = await createCategory(actor, { name: "Travel", kind: "expense" });
    const bills = await createCategory(actor, { name: "Bills", kind: "expense" });

    const rows = [
      {
        date: "2027-03-01",
        payee: "Yarrow",
        amount: "300",
        account: savingsId,
        categoryId: travel.id,
      },
      {
        date: "2027-01-15",
        payee: "Acacia",
        amount: "20.50",
        account: checkingId,
        categoryId: bills.id,
      },
      {
        date: "2027-02-10",
        payee: "Marigold",
        amount: "1000",
        account: checkingId,
        categoryId: undefined,
      },
    ];
    for (const [index, row] of rows.entries()) {
      await createTransaction(
        actor,
        {
          type: "withdrawal",
          date: row.date,
          payee: row.payee,
          description: null,
          categoryId: row.categoryId,
          fromAccountId: row.account,
          amount: row.amount,
        },
        `sorting-${index}`,
      );
    }
  });

  afterAll(async () => {
    await database.drop();
  });

  it("orders by date in both directions", async () => {
    expect(await payeesInOrder("date", "desc")).toEqual(["Yarrow", "Marigold", "Acacia"]);
    expect(await payeesInOrder("date", "asc")).toEqual(["Acacia", "Marigold", "Yarrow"]);
  });

  it("orders by payee in both directions", async () => {
    expect(await payeesInOrder("payee", "asc")).toEqual(["Acacia", "Marigold", "Yarrow"]);
    expect(await payeesInOrder("payee", "desc")).toEqual(["Yarrow", "Marigold", "Acacia"]);
  });

  it("orders by amount as a number rather than as text", async () => {
    // Sorted as text, 1000 would fall between 20.50 and 300.
    expect(await payeesInOrder("amount", "asc")).toEqual(["Acacia", "Yarrow", "Marigold"]);
    expect(await payeesInOrder("amount", "desc")).toEqual(["Marigold", "Yarrow", "Acacia"]);
  });

  it("orders by account name", async () => {
    const ascending = await payeesInOrder("account", "asc");
    expect(ascending.at(-1)).toBe("Yarrow");
    expect(ascending.slice(0, 2).sort()).toEqual(["Acacia", "Marigold"]);
  });

  it("orders by category and puts uncategorized rows last either way", async () => {
    expect(await payeesInOrder("category", "asc")).toEqual(["Acacia", "Yarrow", "Marigold"]);
    expect(await payeesInOrder("category", "desc")).toEqual(["Yarrow", "Acacia", "Marigold"]);
  });

  it("resumes a keyset sort through its cursor", async () => {
    const first = await listTransactions(actor, {
      sort: "payee",
      direction: "asc",
      limit: 2,
    });
    expect(first.items.map((item) => item.payee)).toEqual(["Acacia", "Marigold"]);
    expect(first.nextCursor).toBeTruthy();

    const second = await listTransactions(actor, {
      sort: "payee",
      direction: "asc",
      limit: 2,
      cursor: first.nextCursor,
    });
    expect(second.items.map((item) => item.payee)).toEqual(["Yarrow"]);
  });

  it("refuses a cursor from a different ordering", async () => {
    const first = await listTransactions(actor, {
      sort: "payee",
      direction: "asc",
      limit: 2,
    });
    await expect(
      listTransactions(actor, {
        sort: "date",
        direction: "desc",
        limit: 2,
        cursor: first.nextCursor,
      }),
    ).rejects.toThrow(/different sort order/);
  });

  /**
   * And a cursor from a different *filter*, which is the half that was silent.
   *
   * The ordering check above has been there since the cursor was written. A
   * filter that moved was not checked at all: the keyset resumed into whatever
   * the new filter matched, handed back rows from a query nobody asked for, and
   * reported a row count that was true of the new collection — so nothing on
   * screen or on the wire said anything had gone wrong.
   *
   * Here rather than in `tests/cursor.test.ts` because the unit test can only
   * reach `decodeCursor`, and the defect was that the *call sites* passed it
   * nothing to compare. Dropping `filters:` from either call in
   * `listTransactions` leaves every unit test green.
   */
  it("refuses a cursor issued under a different filter", async () => {
    const first = await listTransactions(actor, { sort: "payee", direction: "asc", limit: 2 });
    expect(first.nextCursor).not.toBeNull();
    await expect(
      listTransactions(actor, {
        sort: "payee",
        direction: "asc",
        limit: 2,
        search: "Yarrow",
        cursor: first.nextCursor,
      }),
    ).rejects.toThrow(/different set of filters/);
  });

  it("resumes a walk whose filters have not moved", async () => {
    // The other half: binding the filters must not refuse a legitimate walk.
    // A fingerprint over the whole query object rather than over the filters
    // alone would fail here, because `limit` and `cursor` differ by
    // construction on the second call.
    const first = await listTransactions(actor, {
      sort: "payee",
      direction: "asc",
      limit: 2,
      search: "a",
    });
    if (first.nextCursor === null) return;
    const second = await listTransactions(actor, {
      sort: "payee",
      direction: "asc",
      limit: 5,
      search: "a",
      cursor: first.nextCursor,
    });
    expect(second.items.map((item) => item.id)).not.toContain(first.items[0]!.id);
  });

  // The default view is the one every person lands on. Ordering it in a way the
  // index cannot serve turns reading a page into sorting the whole ledger, and
  // nothing about the result would look wrong, so the plan itself is asserted.
  it("reads the default newest-first order without sorting", async () => {
    // The property under test is that the ordering is satisfiable by an index,
    // not which index the planner happens to prefer. Sequential scans and sorts
    // are both priced out of the way so the plan has to show whether an index
    // CAN produce this order. If one cannot, a Sort appears despite the cost.
    //
    // Asserting a particular index name here was flaky: this database is shared
    // by the whole integration suite, so the statistics, and with them the
    // planner's choice among equally valid indexes, depend on which other tests
    // have run.
    const text = await getDb().transaction(async (tx) => {
      await tx.execute(sql`set local enable_seqscan = off`);
      await tx.execute(sql`set local enable_sort = off`);
      // Built through the same helper the list uses, so the assertion covers
      // the real ordering rather than a hand-written approximation of it.
      const order = sql.join(
        [
          ordered(sql`ledger_transaction.date`, "desc"),
          ordered(sql`ledger_transaction.id`, "desc"),
        ],
        sql`, `,
      );
      const plan = await tx.execute(sql`
        explain select * from ledger_transaction
        where user_id = ${actor.userId} and deleted_at is null
        order by ${order}
        limit 51
      `);
      return plan.rows.map((row) => Object.values(row)[0]).join("\n");
    });

    expect(text).not.toContain("Sort");
    expect(text).toContain("Index Scan");
  });

  it("pages an account or category sort by number instead of by cursor", async () => {
    const page = await listTransactions(actor, {
      sort: "account",
      direction: "asc",
      limit: 2,
    });
    expect(page.nextCursor).toBeNull();
    expect(page.totalPages).toBe(2);

    const second = await listTransactions(actor, {
      sort: "account",
      direction: "asc",
      limit: 2,
      page: 2,
    });
    expect(second.items).toHaveLength(1);
  });

  /**
   * A page about one account shows a transfer at what that account sent or
   * received, and a page about one category a split at that category's share. An
   * order by amount is the order of those figures.
   */
  describe("by amount, on a page about one account or one category", () => {
    const owner: Actor = { userId: "integration-sorting-shown", source: "web" };
    let dollars: string;
    let groceries: string;

    beforeAll(async () => {
      await getDb().insert(user).values({
        id: owner.userId,
        name: "Shown Tenant",
        email: "sorting-shown@example.com",
        emailVerified: true,
      });
      const open = async (name: string, currency: string) =>
        (
          await createAccount(owner, {
            name,
            type: "checking",
            currency,
            openingDate: "2027-01-01",
            openingBalance: "0",
          })
        ).id;
      dollars = await open("Dollars", "USD");
      const euros = await open("Euros", "EUR");
      groceries = (await createCategory(owner, { name: "Groceries", kind: "expense" })).id;
      const other = (await createCategory(owner, { name: "Other", kind: "expense" })).id;
      const drafts = [
        // 100 EUR left one account and 117.25 USD reached the other.
        {
          type: "transfer",
          payee: "Conversion",
          fromAccountId: euros,
          toAccountId: dollars,
          sourceAmount: "100",
          destinationAmount: "117.25",
        },
        { type: "deposit", payee: "Refund", toAccountId: dollars, amount: "110" },
        {
          type: "withdrawal",
          payee: "Split",
          fromAccountId: dollars,
          amount: "90",
          legs: [
            { categoryId: groceries, amount: "39.99" },
            { categoryId: other, amount: "50.01" },
          ],
        },
        {
          type: "withdrawal",
          payee: "Market",
          fromAccountId: dollars,
          amount: "60",
          categoryId: groceries,
        },
        {
          type: "withdrawal",
          payee: "Bakery",
          fromAccountId: dollars,
          amount: "20",
          categoryId: groceries,
        },
      ];
      for (const [index, draft] of drafts.entries()) {
        await createTransaction(
          owner,
          { date: "2027-03-01", description: null, ...draft } as never,
          `sorting-shown-${index}`,
        );
      }
    });

    const inOrder = async (query: Record<string, unknown>) =>
      (await listTransactions(owner, { sort: "amount", limit: 50, ...query })).items.map(
        (item) => item.payee,
      );
    /** The same order read one row at a time, which is where a keyset would skip. */
    const walked = async (query: Record<string, unknown>) => {
      const found: string[] = [];
      let cursor: string | undefined;
      do {
        const page = await listTransactions(owner, { sort: "amount", ...query, limit: 1, cursor });
        found.push(...page.items.map((item) => item.payee));
        cursor = page.nextCursor ?? undefined;
      } while (cursor);
      return found;
    };

    it("orders an account's by what it sent or received", async () => {
      const largestFirst = ["Conversion", "Refund", "Split", "Market", "Bakery"];
      const query = { accountId: dollars, direction: "desc" };
      expect(await inOrder(query)).toEqual(largestFirst);
      expect(await walked(query)).toEqual(largestFirst);
      expect(await walked({ ...query, direction: "asc" })).toEqual([...largestFirst].reverse());
    });

    it("orders a category's by its share of a split", async () => {
      const largestFirst = ["Market", "Split", "Bakery"];
      const query = { categoryId: groceries, direction: "desc" };
      expect(await inOrder(query)).toEqual(largestFirst);
      expect(await walked(query)).toEqual(largestFirst);
      expect(await walked({ ...query, direction: "asc" })).toEqual([...largestFirst].reverse());
    });

    it("finishes a walk 0.2.2 began, in the order it began in", async () => {
      // That release's order was by what left the first account, wherever the
      // list was: 110, 100, 90, 60, 20.
      const query = { accountId: dollars, sort: "amount", direction: "desc" } as const;
      const first = await listTransactions(owner, { ...query, limit: 5 });
      const refund = first.items.find((item) => item.payee === "Refund")!;
      const { filters } = JSON.parse(
        Buffer.from(
          (await listTransactions(owner, { ...query, limit: 1 })).nextCursor!.split(".")[0]!,
          "base64url",
        ).toString("utf8"),
      ) as { filters: string };
      const cursor = encodeCursor({
        key: "amount",
        direction: "desc",
        sort: "110",
        id: refund.id,
        filters,
      });
      const second = await listTransactions(owner, { ...query, limit: 2, cursor });
      expect(second.items.map((item) => item.payee)).toEqual(["Conversion", "Split"]);
      const third = await listTransactions(owner, {
        ...query,
        limit: 2,
        cursor: second.nextCursor!,
      });
      expect(third.items.map((item) => item.payee)).toEqual(["Market", "Bakery"]);
    });
  });
});
