import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { Client as PgClient } from "pg";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import type { Actor } from "../../src/shared/domain.js";
import { serializeLedgerFile } from "../../src/shared/ledger-file.js";
import { getDb } from "../../src/server/db/client.js";
import { user } from "../../src/server/db/schema.js";
import { createAccount, setAccountArchived } from "../../src/server/services/accounts.js";
import { createCategory } from "../../src/server/services/categories.js";
import { stageCsv } from "../../src/server/services/import-export.js";
import {
  addLedgerFile,
  exportLedgerFile,
  moveLedgerFile,
} from "../../src/server/services/ledger-file.js";
import {
  bulkEditStages,
  commitStages,
  deleteStages,
  previewBulkStageSelection,
} from "../../src/server/services/staging.js";
import {
  bulkDeleteTransactions,
  bulkEditTransactions,
  getBulkTransactionSelection,
  setTransactionDeleted,
} from "../../src/server/services/transactions.js";
import { scratchDatabase } from "./support/scratch-database.js";

const integration = describe.skipIf(!process.env.TEST_DATABASE_URL);
const database = scratchDatabase("bulk_batches");

/** Two whole batches and part of a third. */
const ROWS = 1_100;

type Person = { actor: Actor; accountId: string; categoryId: string };

const person = async (): Promise<Person> => {
  const id = randomUUID();
  await getDb()
    .insert(user)
    .values({ id, name: id, email: `${id}@example.com`, emailVerified: true });
  const actor: Actor = { userId: id, source: "web" };
  const account = await createAccount(actor, {
    name: "Checking",
    type: "checking",
    currency: "USD",
    openingDate: "2025-01-01",
    openingBalance: "100",
  });
  const category = await createCategory(actor, { name: "Food", kind: "expense" });
  return { actor, accountId: account.id, categoryId: category.id };
};

const csv = (count: number) =>
  [
    "Date,Payee,Amount",
    ...Array.from({ length: count }, (_, row) => `2026-02-01,Shop ${row},-1.00`),
  ].join("\n");

const stageAll = async ({ actor, accountId }: Person, key = randomUUID(), count = ROWS) =>
  (await stageCsv(actor, {
    csv: csv(count),
    fileName: "statement.csv",
    idempotencyKey: key,
    defaultAccountId: accountId,
    mapping: { date: "Date", payee: "Payee", amount: "Amount" },
    dryRun: false,
  })) as { stagedIds: string[]; importBatchId: string };

const everyRow = (stagedIds: string[]) => ({
  stagedIds,
  expectedVersions: Object.fromEntries(stagedIds.map((id) => [id, 1])),
});

const commitAll = async (someone: Person, key = randomUUID(), count = ROWS) => {
  const { stagedIds } = await stageAll(someone, randomUUID(), count);
  return (await commitStages(someone.actor, {
    ...everyRow(stagedIds),
    allowDuplicates: false,
    dryRun: false,
    idempotencyKey: key,
  })) as { committed: { stagedId: string; transactionId: string }[] };
};

const chosen = async (actor: Actor) => {
  const { count, fingerprint } = await getBulkTransactionSelection(actor, {
    filter: {},
    excludedIds: [],
  });
  return {
    mode: "filter" as const,
    filter: {},
    excludedIds: [],
    expectedCount: count,
    expectedFingerprint: fingerprint,
  };
};

const number = async (query: ReturnType<typeof sql>) =>
  Number(Object.values((await getDb().execute(query)).rows[0]!)[0]);

/** The rows of a table one transaction wrote, for the transaction that wrote most. */
const mostInOne = (table: string, { actor }: Person) =>
  number(sql`
    select coalesce(max(n), 0) from (
      select count(*) as n from ${sql.identifier(table)}
       where user_id = ${actor.userId} group by xmin::text
    ) as written`);

/** Accounts here holding other than nothing though archived, and currencies out of balance. */
const wrongTotals = ({ actor }: Person) =>
  number(sql`
    select (select count(*) from (
              select 1 from posting p join ledger_account a on a.id = p.account_id
               where p.user_id = ${actor.userId} and a.archived_at is not null
               group by a.id having sum(p.amount) <> 0) as holding)
         + (select count(*) from (
              select 1 from posting where user_id = ${actor.userId}
               group by currency having sum(amount) <> 0) as unbalanced)`);

const written = ({ actor }: Person, table: string, where = sql`true`) =>
  number(
    sql`select count(*) from ${sql.identifier(table)} where user_id = ${actor.userId} and ${where}`,
  );

/** Audit entries saying the same thing about the same record twice. */
const saidTwice = ({ actor }: Person) =>
  number(sql`
    select count(*) from (
      select 1 from audit_event
       where user_id = ${actor.userId} and entity_type in ('transaction', 'staged_transaction')
       group by entity_id, operation having count(*) > 1) as repeated`);

type Bulk = {
  name: string;
  /** The table the rows are written in, one write to a row. */
  table: string;
  /** Everything before the action, and the action with its request settled. */
  ready: () => Promise<{ who: Person; act: () => Promise<unknown> }>;
  /** How many of the rows are written, counted where the action leaves them. */
  done: (who: Person) => Promise<number>;
};

/** A ledger whose accounts are archived, one of them never used, with a deleted entry. */
const file = async () => {
  const from = await person();
  const unused = await createAccount(from.actor, {
    name: "Old savings",
    type: "savings",
    currency: "USD",
    openingDate: "2025-01-01",
    openingBalance: "50",
  });
  await setAccountArchived(from.actor, unused.id, 1, true);
  const { committed } = await commitAll(from);
  await setTransactionDeleted(from.actor, committed[0]!.transactionId, 1, true);
  await setAccountArchived(from.actor, from.accountId, 1, true);
  const { ledgerFile } = await exportLedgerFile(
    from.actor,
    { kinds: ["accounts", "categories", "entries", "deletedEntries"] },
    { maxRows: 10_000, maxContentBytes: 16_777_216 },
  );
  const text = typeof ledgerFile === "string" ? ledgerFile : serializeLedgerFile(ledgerFile);
  return {
    ledgerFile: text,
    fileName: "ledger.json",
    part: { index: 1, count: 1 },
    decisions: [],
    arriveArchived: [],
    idempotencyKey: randomUUID(),
  };
};

const newcomer = async (): Promise<Person> => {
  const id = randomUUID();
  await getDb()
    .insert(user)
    .values({ id, name: id, email: `${id}@example.com`, emailVerified: true });
  return { actor: { userId: id, source: "web" }, accountId: "", categoryId: "" };
};

const bulk: Bulk[] = [
  {
    name: "staging a CSV",
    table: "staged_transaction",
    ready: async () => {
      const who = await person();
      const key = randomUUID();
      return { who, act: () => stageAll(who, key) };
    },
    done: (who) => written(who, "staged_transaction"),
  },
  {
    name: "changing staged rows",
    table: "staged_transaction",
    ready: async () => {
      const who = await person();
      await stageAll(who);
      const { count, fingerprint } = await previewBulkStageSelection(who.actor, {
        filter: {},
        excludedIds: [],
      });
      const request = {
        selection: {
          mode: "filter",
          filter: {},
          excludedIds: [],
          expectedCount: count,
          expectedFingerprint: fingerprint,
        },
        patch: { categoryId: who.categoryId },
        dryRun: false,
        idempotencyKey: randomUUID(),
      };
      return { who, act: () => bulkEditStages(who.actor, request) };
    },
    done: (who) => written(who, "staged_transaction", sql`version = 2`),
  },
  {
    name: "deleting staged rows",
    table: "staged_transaction",
    ready: async () => {
      const who = await person();
      const request = { ...everyRow((await stageAll(who)).stagedIds), dryRun: false };
      const retry = { key: randomUUID(), payload: request };
      return { who, act: () => deleteStages(who.actor, request, retry) };
    },
    done: async (who) => ROWS - (await written(who, "staged_transaction", sql`status = 'staged'`)),
  },
  {
    name: "committing",
    table: "ledger_transaction",
    ready: async () => {
      const who = await person();
      const request = {
        ...everyRow((await stageAll(who)).stagedIds),
        allowDuplicates: false,
        dryRun: false,
        idempotencyKey: randomUUID(),
      };
      return { who, act: () => commitStages(who.actor, request) };
    },
    done: (who) => written(who, "ledger_transaction"),
  },
  {
    name: "a mass edit",
    table: "ledger_transaction",
    ready: async () => {
      const who = await person();
      await commitAll(who);
      const request = {
        selection: await chosen(who.actor),
        patch: { categoryId: who.categoryId },
        allowDuplicates: false,
        dryRun: false,
        idempotencyKey: randomUUID(),
      };
      return { who, act: () => bulkEditTransactions(who.actor, request) };
    },
    done: (who) => written(who, "ledger_transaction", sql`version = 2`),
  },
  {
    name: "a mass delete",
    table: "ledger_transaction",
    ready: async () => {
      const who = await person();
      await commitAll(who);
      const request = {
        selection: await chosen(who.actor),
        dryRun: false,
        idempotencyKey: randomUUID(),
      };
      return { who, act: () => bulkDeleteTransactions(who.actor, request) };
    },
    done: (who) => written(who, "ledger_transaction", sql`deleted_at is not null`),
  },
  {
    name: "adding a Simple Balance file",
    table: "staged_transaction",
    ready: async () => {
      const request = await file();
      const who = await newcomer();
      return { who, act: () => addLedgerFile(who.actor, request) };
    },
    // The deleted one is not brought.
    done: async (who) => (await written(who, "staged_transaction")) + 1,
  },
  {
    name: "moving a Simple Balance file",
    table: "ledger_transaction",
    ready: async () => {
      const request = await file();
      const who = await newcomer();
      return { who, act: () => moveLedgerFile(who.actor, request) };
    },
    done: (who) => written(who, "ledger_transaction"),
  },
];

integration("a bulk write of more rows than one transaction takes", { timeout: 180_000 }, () => {
  beforeAll(database.create, 60_000);
  afterAll(database.drop, 60_000);

  // A sequence counts outside any transaction, so the write it stops is stopped
  // once however much of it is rolled back.
  beforeAll(async () => {
    await getDb().execute(
      sql.raw(`
      create sequence rows_seen;
      create function stop_once() returns trigger language plpgsql as $$
      begin
        if nextval('rows_seen') = 700 then raise exception 'stopped by the test'; end if;
        return coalesce(new, old);
      end $$;
    `),
    );
  });
  const stopAt700 = async (table: string) => {
    await getDb().execute(
      sql.raw(`
      alter sequence rows_seen restart;
      create trigger stop_once before insert or update or delete on ${table}
        for each row execute function stop_once();
    `),
    );
  };
  afterEach(async () => {
    await getDb().execute(
      sql.raw(`
      drop trigger if exists stop_once on staged_transaction;
      drop trigger if exists stop_once on ledger_transaction;
      drop trigger if exists touch_once on ledger_transaction;
    `),
    );
  });

  it.each(bulk)(
    "is finished by the same request when $name stops part-way",
    async ({ table, ready, done }) => {
      const { who, act } = await ready();
      await stopAt700(table);
      const stopped = await act().then(
        () => null,
        (error: { message: string; status: number; details: unknown }) => error,
      );
      expect(stopped).toMatchObject({ status: 500, details: { written: 500 } });
      expect(stopped!.message).toMatch(/500 of 1,(100|099) /);
      expect(await done(who)).toBeGreaterThanOrEqual(500);
      expect(await done(who)).toBeLessThanOrEqual(501);
      expect(await wrongTotals(who)).toBe(0);

      const finished = await act();
      expect(await done(who)).toBe(ROWS);
      expect(await mostInOne(table, who)).toBeLessThanOrEqual(500);
      expect(await saidTwice(who)).toBe(0);
      expect(await wrongTotals(who)).toBe(0);
      expect(
        await written(who, "idempotency_record", sql`operation like '%#%'`),
        "what the batches left for each other",
      ).toBe(0);

      const entries = await written(who, "audit_event");
      expect(JSON.parse(JSON.stringify(await act()))).toEqual(JSON.parse(JSON.stringify(finished)));
      expect(await written(who, "audit_event")).toBe(entries);
    },
  );

  it("writes nothing when any row of it would be refused", async () => {
    const who = await person();
    const { stagedIds } = await stageAll(who);
    const last = [...stagedIds].sort().at(-1);
    await getDb().execute(sql`update staged_transaction set version = 2 where id = ${last!}::uuid`);
    await expect(
      commitStages(who.actor, {
        ...everyRow(stagedIds),
        allowDuplicates: false,
        dryRun: false,
        idempotencyKey: randomUUID(),
      }),
    ).rejects.toMatchObject({ code: "STALE_VERSION" });
    expect(await written(who, "ledger_transaction")).toBe(0);
    expect(await written(who, "idempotency_record", sql`operation like 'stage.commit%'`)).toBe(0);
  });

  it("names a row that changed under it and writes the rest", async () => {
    const who = await person();
    const { stagedIds } = await stageAll(who);
    const touched = [...stagedIds].sort()[900]!;
    await getDb().execute(
      sql.raw(`
      alter sequence rows_seen restart;
      create or replace function touch_once() returns trigger language plpgsql as $$
      begin
        if nextval('rows_seen') = 1 then
          update staged_transaction set version = version + 1 where id = '${touched}';
        end if;
        return new;
      end $$;
      create trigger touch_once before insert on ledger_transaction
        for each row execute function touch_once();
    `),
    );
    const request = {
      ...everyRow(stagedIds),
      allowDuplicates: false,
      dryRun: false,
      idempotencyKey: randomUUID(),
    };
    const left = {
      code: "CONFLICT",
      details: {
        written: ROWS - 1,
        unwritten: 1,
        refused: [{ id: touched, code: "STALE_VERSION", message: expect.any(String) }],
      },
    };
    await expect(commitStages(who.actor, request)).rejects.toMatchObject(left);
    expect(await written(who, "ledger_transaction")).toBe(ROWS - 1);
    // Asked again, it tries that one again and no other.
    await expect(commitStages(who.actor, request)).rejects.toMatchObject(left);
    expect(await written(who, "ledger_transaction")).toBe(ROWS - 1);
    expect(await saidTwice(who)).toBe(0);
  });

  /**
   * A batch with a row that changed goes in a row at a time, in one transaction
   * that keeps every lock it takes. Taking each row's own as it comes to it puts
   * the second row's account after the first row's payees, and a new entry on
   * that account, holding it and waiting for the payees, ends one of the two as
   * a deadlock.
   */
  it.each([
    { name: "a mass edit", act: "edit" as const },
    { name: "a mass delete", act: "delete" as const },
  ])("holds nothing $name of single rows would make somebody wait for", async ({ act }) => {
    const who = await person();
    const other = await createAccount(who.actor, {
      name: "Savings",
      type: "savings",
      currency: "USD",
      openingDate: "2025-01-01",
      openingBalance: "0",
    });
    const [first, last] = [who.accountId, other.id].sort() as [string, string];
    // One whole batch, and a second that is quick to write a row at a time.
    const count = 520;
    const { committed } = await commitAll(who, randomUUID(), count);
    const ids = committed.map((row) => row.transactionId).sort();
    const move = (moved: string[], accountId: string) =>
      bulkEditTransactions(who.actor, {
        selection: { mode: "ids", items: moved.map((id) => ({ id, expectedVersion: 1 })) },
        patch: { accountId },
        allowDuplicates: true,
        idempotencyKey: randomUUID(),
      });
    // Every entry on the account that comes last, but one far into the second
    // batch, so that it is met after the others' locks are held.
    const [far, touched] = [ids[510]!, ids[515]!];
    const elsewhere = last === who.accountId ? [far] : ids.filter((id) => id !== far);
    for (let start = 0; start < elsewhere.length; start += 500) {
      await move(elsewhere.slice(start, start + 500), other.id);
    }

    // The first batch stops at a gate and changes a row of the second, which
    // by then has been checked.
    await getDb().execute(
      sql.raw(`
      alter sequence rows_seen restart;
      create or replace function touch_once() returns trigger language plpgsql as $$
      begin
        if nextval('rows_seen') = 1 then
          perform pg_advisory_xact_lock(4242);
          update ledger_transaction set version = version + 1 where id = '${touched}';
        end if;
        return new;
      end $$;
      create trigger touch_once before update on ledger_transaction
        for each row execute function touch_once();
    `),
    );
    const { rows } = await getDb().execute<{ id: string; version: number }>(
      sql`select id, version from ledger_transaction where user_id = ${who.actor.userId}`,
    );
    const selection = {
      mode: "ids" as const,
      items: rows.map(({ id, version }) => ({ id, expectedVersion: version })),
    };
    const beside = new PgClient({ connectionString: process.env.DATABASE_URL });
    await beside.connect();
    const waiting = () =>
      expect
        .poll(
          async () =>
            (
              await beside.query(
                `select 1 from pg_stat_activity
                  where datname = current_database() and wait_event_type = 'Lock'`,
              )
            ).rowCount,
          { timeout: 20_000 },
        )
        .toBe(1);
    const named = (name: string) => `hashtextextended('${name}', 0)`;
    const account = (id: string) => named(`account-reference:${who.actor.userId}:${id}`);
    try {
      await beside.query("select pg_advisory_lock(4242)");
      const writing = (
        act === "edit"
          ? bulkEditTransactions(who.actor, {
              selection,
              patch: { notes: "Seen" },
              allowDuplicates: true,
              idempotencyKey: randomUUID(),
            })
          : bulkDeleteTransactions(who.actor, { selection, idempotencyKey: randomUUID() })
      ).catch((error: unknown) => error);
      await waiting();
      await beside.query("begin");
      await beside.query(`select pg_advisory_xact_lock(${account(first)})`);
      await beside.query("select pg_advisory_unlock(4242)");
      await waiting();
      // What a new entry on the first account goes on to ask for.
      const { rows: free } = await beside.query<{ last: boolean; payees: boolean }>(
        `select pg_try_advisory_xact_lock(${account(last)}) as last,
                pg_try_advisory_xact_lock(${named(`payees:${who.actor.userId}`)}) as payees`,
      );
      await beside.query("rollback");
      expect(await writing).toMatchObject({
        code: "CONFLICT",
        details: { written: count - 1, refused: [{ id: touched, code: "STALE_VERSION" }] },
      });
      expect(free).toEqual([{ last: true, payees: true }]);
    } finally {
      await beside.end();
    }
  });

  it("is written once when it is sent twice at the same moment", async () => {
    const who = await person();
    const { stagedIds } = await stageAll(who);
    const request = {
      ...everyRow(stagedIds),
      allowDuplicates: false,
      dryRun: false,
      idempotencyKey: randomUUID(),
    };
    const [first, second] = await Promise.all([
      commitStages(who.actor, request),
      commitStages(who.actor, request),
    ]);
    expect(second).toEqual(first);
    expect(await written(who, "ledger_transaction")).toBe(ROWS);
    expect(await saidTwice(who)).toBe(0);
  });

  it("refuses the key of one that stopped for a different request", async () => {
    const { who, act } = await bulk[3]!.ready();
    await stopAt700("ledger_transaction");
    await act().catch(() => {});
    const { rows } = await getDb().execute<{ key: string }>(
      sql`select key from idempotency_record
           where user_id = ${who.actor.userId} and operation = 'stage.commit#plan'`,
    );
    const { rows: waiting } = await getDb().execute<{ id: string }>(
      sql`select id from staged_transaction where user_id = ${who.actor.userId} and status = 'staged'`,
    );
    // One small enough to need no batches as well, which took the key and left
    // the first with none to finish under.
    for (const asked of [waiting, waiting.slice(0, 3)]) {
      await expect(
        commitStages(who.actor, {
          ...everyRow(asked.map((row) => row.id)),
          allowDuplicates: false,
          dryRun: false,
          idempotencyKey: rows[0]!.key,
        }),
      ).rejects.toThrow(/already used with a different request/);
    }
  });
});
