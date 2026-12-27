import { randomUUID } from "node:crypto";
import pg from "pg";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { Actor } from "../../src/shared/domain.js";
import { getDb } from "../../src/server/db/client.js";
import { BATCH_ROWS } from "../../src/server/db/fair-share.js";
import { user } from "../../src/server/db/schema.js";
import { createAccount } from "../../src/server/services/accounts.js";
import { createCategory, mergeCategories } from "../../src/server/services/categories.js";
import { mergePayees } from "../../src/server/services/payees.js";
import { createTransaction } from "../../src/server/services/transactions.js";
import { scratchDatabase } from "./support/scratch-database.js";

const integration = describe.skipIf(!process.env.TEST_DATABASE_URL);
const database = scratchDatabase("merge_statement_size");
const actor: Actor = { userId: "merge-statement-size", source: "web" };
const ROWS = BATCH_ROWS + 200;

/**
 * How many values the largest update of a merge sends, and how many statements
 * its history takes. PostgreSQL takes 65,535
 * in one statement, and the queue keeps every row ever imported, so one that
 * names each row it changes stops working for good once enough of them share a
 * payee or a category. Counted rather than reached, because reaching it takes
 * tens of thousands of rows.
 */
const statementsOf = async (merge: () => Promise<unknown>) => {
  const query = vi.spyOn(pg.Client.prototype, "query");
  try {
    await merge();
    const sent = query.mock.calls as unknown as [{ text?: string }, unknown[]?][];
    const starting = (words: RegExp) => sent.filter(([asked]) => words.test(asked.text ?? ""));
    return {
      most: Math.max(...starting(/^\s*update/i).map(([, values]) => values?.length ?? 0)),
      history: starting(/^\s*insert into "audit_event"/i).length,
    };
  } finally {
    query.mockRestore();
  }
};

integration("a merge of more rows than one statement can name", () => {
  let accountId: string;

  beforeAll(async () => {
    await database.create();
    await getDb().insert(user).values({
      id: actor.userId,
      name: "Merges",
      email: "merges@example.com",
      emailVerified: true,
    });
    accountId = (
      await createAccount(actor, {
        name: "Checking",
        type: "checking",
        currency: "USD",
        openingDate: "2026-01-01",
        openingBalance: "0",
      })
    ).id;
  });
  afterAll(() => database.drop());

  const waiting = (draft: Record<string, unknown>) =>
    getDb().execute(sql`
      insert into staged_transaction (user_id, draft, duplicate_key)
      select ${actor.userId}, ${JSON.stringify({
        type: "withdrawal",
        date: "2026-02-01",
        amount: "4.00",
        fromAccountId: accountId,
        ...draft,
      })}::jsonb, 'before'
      from generate_series(1, ${ROWS})`);
  const left = async (named: string) =>
    (
      await getDb().execute<{ count: number }>(sql`
        select count(*)::int as count from staged_transaction
        where user_id = ${actor.userId} and position(${named} in draft::text) > 0`)
    ).rows[0]!.count;

  it("changes the waiting rows of a payee a batch at a time", async () => {
    await waiting({ payee: "Old shop" });
    await waiting({ payee: "Shop" });
    const { most, history } = await statementsOf(() =>
      mergePayees(actor, {
        sourcePayees: ["Old shop"],
        targetPayee: "Shop",
        idempotencyKey: randomUUID(),
      }),
    );
    // A row and its new fingerprint, and whose they are.
    expect(most).toBeLessThanOrEqual(2 * BATCH_ROWS + 1);
    expect(history).toBeLessThanOrEqual(4);
    expect([await left("Old shop"), await left("Shop")]).toEqual([0, 2 * ROWS]);
    const { rows } = await getDb().execute(
      sql`select count(*)::int as count from staged_transaction
          where user_id = ${actor.userId} and duplicate_key = 'before'`,
    );
    expect(rows).toEqual([{ count: ROWS }]);
  });

  it("changes the waiting rows and the splits of a category a batch at a time", async () => {
    const [source, target] = await Promise.all(
      ["Old name", "New name"].map((name) => createCategory(actor, { name, kind: "expense" })),
    );
    await waiting({ payee: "Grocer", categoryId: source!.id });
    const split = await createTransaction(
      actor,
      {
        type: "withdrawal",
        date: "2026-02-01",
        payee: "Market",
        description: null,
        fromAccountId: accountId,
        amount: "4.00",
        legs: [{ categoryId: source!.id, amount: "1.00" }, { amount: "3.00" }],
      },
      randomUUID(),
    );
    // Only what a merge reads of an entry: the row, and a part in the category.
    await getDb().execute(sql`
      with entry as (
        insert into ledger_transaction
          (user_id, type, date, payee, source_account_id, source_amount, source_currency, leg_count)
        select user_id, type, date, payee, source_account_id, source_amount, source_currency, 2
        from ledger_transaction, generate_series(1, ${ROWS}) where id = ${split.id}
        returning id, user_id
      )
      insert into transaction_leg (user_id, transaction_id, category_id, amount)
      select user_id, id, ${source!.id}::uuid, 4 from entry`);
    const { most, history } = await statementsOf(() =>
      mergeCategories(actor, {
        sourceCategoryIds: [source!.id],
        targetCategoryId: target!.id,
        expectedVersions: { [source!.id]: source!.version },
        targetExpectedVersion: target!.version,
      }),
    );
    // The rows, whose they are, and what they are given.
    expect(most).toBeLessThanOrEqual(BATCH_ROWS + 5);
    expect(history).toBeLessThanOrEqual(4);
    expect([await left(source!.id), await left(target!.id)]).toEqual([0, ROWS]);
    const { rows } = await getDb().execute(sql`
      select t.version, count(*)::int as count
      from ledger_transaction t
      join transaction_leg l on l.user_id = t.user_id and l.transaction_id = t.id
      where l.user_id = ${actor.userId} and l.category_id = ${target!.id}::uuid
      group by t.version`);
    expect(rows).toEqual([{ version: 2, count: ROWS + 1 }]);
  });
});
