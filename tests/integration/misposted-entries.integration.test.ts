import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { Actor } from "../../src/shared/domain.js";
import { getDb } from "../../src/server/db/client.js";
import { user } from "../../src/server/db/schema.js";
import { log } from "../../src/server/log.js";
import { createMcpServer } from "../../src/server/mcp.js";
import { ledgerWrites, postingRepairs } from "../../src/server/metrics.js";
import {
  createAccount,
  getAccount,
  listAccounts,
  setAccountArchived,
} from "../../src/server/services/accounts.js";
import { createCategory } from "../../src/server/services/categories.js";
import { lockPayeeNamespace } from "../../src/server/services/helpers.js";
import { exportLedgerFile } from "../../src/server/services/ledger-file.js";
import { REPAIR_NOTE, repairMispostedEntries } from "../../src/server/services/posting-repairs.js";
import { getReport } from "../../src/server/services/reports.js";
import {
  createTransaction,
  getBulkTransactionSelection,
  getTransaction,
  listTransactions,
  setTransactionDeleted,
  updateTransaction,
} from "../../src/server/services/transactions.js";
import { scratchDatabase } from "./support/scratch-database.js";
import { partsTakenOutBy022, writtenBy022 } from "./support/written-by-0-2-2.js";

const integration = describe.skipIf(!process.env.TEST_DATABASE_URL);
const database = scratchDatabase("misposted_entries");

/**
 * What a 0.2.2 server leaves of an entry it has never heard of the whole of, and
 * the pass that puts it right: found by what its postings lack of what it says,
 * and by nothing else, so an entry that is right is never written to.
 */
type Books = {
  actor: Actor;
  accounts: Record<string, string>;
  interest: string;
  salary: string;
};
let mine: Books;

/** A ledger of somebody's own. `first` sorts theirs before anybody else's. */
async function books(first = false): Promise<Books> {
  const id = `${first ? "0" : "9"}-${randomUUID()}`;
  await getDb()
    .insert(user)
    .values({ id, name: id, email: `${id}@example.com`, emailVerified: true });
  const actor: Actor = { userId: id, source: "web" };
  const open = async (name: string, type: string, openingBalance: string) =>
    (
      await createAccount(actor, {
        name,
        type,
        currency: "USD",
        openingDate: "2026-01-01",
        openingBalance,
      } as Parameters<typeof createAccount>[1])
    ).id;
  const filed = async (name: string, kind: "expense" | "income") =>
    (await createCategory(actor, { name, kind })).id;
  return {
    actor,
    accounts: {
      Checking: await open("Checking", "checking", "10000"),
      Savings: await open("Savings", "savings", "0"),
      Mortgage: await open("Mortgage", "loan", "-300000"),
    },
    interest: await filed("Interest", "expense"),
    salary: await filed("Salary", "income"),
  };
}

type Extra = Record<string, unknown>;
const enter = async ({ actor, accounts }: Books, extra: Extra = {}) =>
  (
    await createTransaction(
      actor,
      {
        type: "withdrawal",
        date: "2026-03-01",
        payee: "Home Loan Servicing",
        ...(extra.type === "deposit" || extra.type === "transfer"
          ? {}
          : { fromAccountId: accounts.Checking }),
        amount: "1896.20",
        ...extra,
      } as unknown as Parameters<typeof createTransaction>[1],
      randomUUID(),
      true,
    )
  ).id;
const parts = ({ accounts, interest }: Books) => [
  { accountId: accounts.Mortgage, amount: "271.20" },
  { categoryId: interest, amount: "1625.00" },
];
const pay = (its: Books, extra: Extra = {}) => enter(its, { legs: parts(its), ...extra });
const adjust = (its: Books, extra: Extra = {}) => enter(its, { adjustment: true, ...extra });

const balances = async ({ actor }: Books) =>
  Object.fromEntries((await listAccounts(actor)).map(({ name, balance }) => [name, balance]));
/** What an entry has on each account and day, a counter-account by its kind. */
const posted = async (id: string) => {
  const { rows } = await getDb().execute<{ at: string; amount: string }>(sql`
    select coalesce(a.system_kind::text, a.name) || ' ' || p.date as at,
      trim_scale(sum(p.amount))::text as amount
    from posting p join ledger_account a on a.user_id = p.user_id and a.id = p.account_id
    where p.transaction_id = ${id}::uuid
    group by 1 having sum(p.amount) <> 0
  `);
  return Object.fromEntries(rows.map(({ at, amount }) => [at, amount]));
};
/** Everything a repair could write to, whole: every row, and what each says. */
const everything = async () => {
  const { rows } = await getDb().execute(sql`
    select
      (select jsonb_agg(to_jsonb(p) order by p.id) from posting p) as postings,
      (select jsonb_agg(to_jsonb(t) order by t.id) from ledger_transaction t) as entries,
      (select jsonb_agg(to_jsonb(l) order by l.id) from transaction_leg l) as parts,
      (select jsonb_agg(to_jsonb(a) order by a.id) from ledger_account a) as accounts,
      (select count(*) from audit_event) as events
  `);
  return rows[0];
};
const repairsOf = async (id: string) =>
  (
    await getDb().execute<{ source: string; after: Extra; before: Extra }>(sql`
      select actor_source::text as source, before, after from audit_event
      where entity_id = ${id} and operation = 'repair' order by created_at
    `)
  ).rows;
const PUT_RIGHT = { repaired: 1, failed: 0, capped: false };
const NOTHING = { repaired: 0, failed: 0, capped: false };

integration("entries a 0.2.2 server posted in the wrong place", () => {
  beforeAll(database.create, 60_000);
  afterAll(database.drop);
  beforeEach(async () => {
    mine = await books();
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("puts a loan payment's principal back on the loan, and says so", async () => {
    const id = await pay(mine);
    const right = await posted(id);
    await writtenBy022(mine.actor, id);
    expect(await posted(id)).toEqual({
      "Checking 2026-03-01": "-1896.2",
      "expense 2026-03-01": "1896.2",
    });
    expect(await balances(mine)).toMatchObject({ Mortgage: "-300000" });
    const left = await getTransaction(mine.actor, id);
    const { rows: before } = await getDb().execute<{ id: string }>(
      sql`select id from posting where transaction_id = ${id}::uuid`,
    );

    expect(await repairMispostedEntries()).toEqual(PUT_RIGHT);

    expect(await posted(id)).toEqual(right);
    expect(await balances(mine)).toMatchObject({ Checking: "8103.8", Mortgage: "-299728.8" });
    const report = await getReport(mine.actor, {
      report: "income-expense",
      start: "2026-01-01",
      end: "2026-12-31",
    });
    expect(report.currencies[0]!.rows.map(({ key, total }) => [key, total])).toEqual([
      ["expense", "-1625"],
    ]);
    // Appended to and not written over: what 0.2.2 posted is all still there,
    // and only the part that was wrong is posted again.
    const { rows: after } = await getDb().execute<{ id: string; amount: string }>(
      sql`select id, trim_scale(amount)::text as amount from posting
        where transaction_id = ${id}::uuid order by amount`,
    );
    const added = after.filter((row) => !before.some((old) => old.id === row.id));
    expect(after.length - added.length).toBe(before.length);
    expect(added.map(({ amount }) => amount)).toEqual(["-271.2", "271.2"]);
    // It says what it said, so a form open on it is as good as it was.
    expect(await getTransaction(mine.actor, id)).toEqual(left);
    await updateTransaction(mine.actor, id, {
      expectedVersion: left.version,
      draft: {
        type: "withdrawal",
        date: "2026-03-01",
        payee: "Home Loan Servicing",
        fromAccountId: mine.accounts.Checking,
        amount: "1896.20",
        notes: "Written before it was put right",
        legs: left.legs.map(({ id: leg, accountId, categoryId, amount }) => ({
          id: leg,
          amount,
          ...(accountId ? { accountId } : { categoryId }),
        })),
      },
    } as Parameters<typeof updateTransaction>[2]);
    expect(await posted(id)).toEqual(right);

    const [event, ...others] = await repairsOf(id);
    expect(others).toEqual([]);
    expect(event).toMatchObject({
      source: "schedule",
      before: { version: left.version, payee: "Home Loan Servicing" },
      after: {
        version: left.version,
        note: REPAIR_NOTE,
        posted: expect.arrayContaining([
          {
            accountId: mine.accounts.Mortgage,
            date: "2026-03-01",
            amount: "271.2",
            currency: "USD",
          },
        ]),
      },
    });
  });

  it("puts a balance adjustment back where nobody has explained it", async () => {
    const taken = await adjust(mine);
    const found = await adjust(mine, { type: "deposit", toAccountId: mine.accounts.Savings });
    for (const id of [taken, found]) await writtenBy022(mine.actor, id);
    expect(await posted(taken)).toHaveProperty("expense 2026-03-01", "1896.2");
    expect(await posted(found)).toHaveProperty("income 2026-03-01", "-1896.2");

    expect(await repairMispostedEntries()).toEqual({ ...PUT_RIGHT, repaired: 2 });

    expect(await posted(taken)).toEqual({
      "Checking 2026-03-01": "-1896.2",
      "adjustment 2026-03-01": "1896.2",
    });
    expect(await posted(found)).toEqual({
      "Savings 2026-03-01": "1896.2",
      "adjustment 2026-03-01": "-1896.2",
    });
  });

  it.each<[string, (its: Books) => Promise<string>, Record<string, string>]>([
    [
      "with every part in an account",
      (its) =>
        pay(its, {
          legs: [
            { accountId: its.accounts.Mortgage, amount: "1000" },
            { accountId: its.accounts.Savings, amount: "896.20" },
          ],
        }),
      { Checking: "-1896.2", Mortgage: "1000", Savings: "896.2" },
    ],
    [
      "that is a refund beside the part",
      (its) =>
        pay(its, {
          legs: [
            { accountId: its.accounts.Mortgage, amount: "271.20" },
            { categoryId: its.salary, amount: "1625.00" },
          ],
        }),
      { Checking: "-1896.2", Mortgage: "271.2", income: "1625" },
    ],
    [
      "of an adjustment that turned out to be partly a payment",
      (its) =>
        adjust(its, {
          legs: [{ accountId: its.accounts.Mortgage, amount: "271.20" }, { amount: "1625" }],
        }),
      { Checking: "-1896.2", Mortgage: "271.2", expense: "1625" },
    ],
    [
      "out of a deposit",
      (its) =>
        pay(its, {
          type: "deposit",
          toAccountId: its.accounts.Checking,
          legs: [
            { accountId: its.accounts.Mortgage, amount: "271.20" },
            { categoryId: its.salary, amount: "1625.00" },
          ],
        }),
      { Checking: "1896.2", Mortgage: "-271.2", income: "-1625" },
    ],
  ])("puts right a split %s, on the day it was moved to", async (_which, write, amounts) => {
    const id = await write(mine);
    await writtenBy022(mine.actor, id, { date: "2026-03-09" });
    expect(await posted(id)).not.toHaveProperty("Mortgage 2026-03-09");

    expect(await repairMispostedEntries()).toEqual(PUT_RIGHT);

    expect(await posted(id)).toEqual(
      Object.fromEntries(Object.entries(amounts).map(([at, n]) => [`${at} 2026-03-09`, n])),
    );
  });

  it("is not on an account 0.2.2 took its part out of", async () => {
    const still = await pay(mine);
    const whole = await pay(mine);
    const without = await pay(mine, {
      legs: [
        { accountId: mine.accounts.Mortgage, amount: "271.20" },
        { categoryId: mine.interest, amount: "1025.00" },
        { categoryId: mine.interest, amount: "600.00" },
      ],
    });
    for (const id of [whole, without]) await partsTakenOutBy022(mine.actor, id, mine.interest);
    expect(await repairMispostedEntries()).toEqual(NOTHING);
    expect(await posted(without)).toEqual({
      "Checking 2026-03-01": "-1625",
      "expense 2026-03-01": "1625",
    });

    const accountId = mine.accounts.Mortgage!;
    const { items } = await listTransactions(mine.actor, { accountId } as Parameters<
      typeof listTransactions
    >[1]);
    expect(items.map(({ id }) => id)).toEqual([still]);
    // What a mass edit or a mass delete of everything on the loan would take.
    expect(
      await getBulkTransactionSelection(mine.actor, { filter: { accountId } } as Parameters<
        typeof getBulkTransactionSelection
      >[1]),
    ).toMatchObject({ count: 1 });
  });

  it("never touches an entry that is right, however often it looks", async () => {
    const { actor, accounts, interest, salary } = mine;
    await pay(mine);
    await pay(mine, {
      legs: [
        { accountId: accounts.Mortgage, amount: "-103.80" },
        { categoryId: interest, amount: "2000" },
      ],
    });
    await pay(mine, {
      legs: [
        { accountId: accounts.Mortgage, amount: "1000" },
        { accountId: accounts.Savings, amount: "896.20" },
      ],
    });
    await adjust(mine);
    await adjust(mine, { categoryId: interest });
    await adjust(mine, { legs: [{ categoryId: interest, amount: "1000" }, { amount: "896.20" }] });
    await enter(mine);
    await enter(mine, { categoryId: salary });
    await enter(mine, {
      type: "transfer",
      amount: undefined,
      fromAccountId: accounts.Checking,
      toAccountId: accounts.Savings,
      sourceAmount: "20",
      destinationAmount: "20",
    });
    // An adjustment 0.2.2 made a transfer keeps a marker that says nothing now.
    await getDb().execute(sql`update ledger_transaction set adjustment = true
      where user_id = ${actor.userId} and type = 'transfer'`);
    // One whose split was taken off has its parts still, worth nothing, and
    // where 0.2.2 took it off the first still names the loan.
    const whole = await pay(mine);
    await updateTransaction(actor, whole, {
      expectedVersion: 1,
      allowDuplicate: true,
      draft: {
        type: "withdrawal",
        date: "2026-03-01",
        payee: "Home Loan Servicing",
        fromAccountId: accounts.Checking,
        amount: "1896.20",
        categoryId: interest,
      },
    } as Parameters<typeof updateTransaction>[2]);
    await getDb().execute(sql`update transaction_leg set account_id = ${accounts.Mortgage}::uuid
      where transaction_id = ${whole}::uuid and ordinal = 0`);
    const closed = await pay(mine, { date: "2026-02-01" });
    await setAccountArchived(actor, accounts.Mortgage!, 1, true);
    expect(await posted(closed)).toHaveProperty("Mortgage 2026-02-01", "271.2");
    const before = await everything();

    for (let pass = 0; pass < 3; pass += 1) {
      expect(await repairMispostedEntries()).toEqual(NOTHING);
    }

    expect(await everything()).toEqual(before);
  });

  it("leaves a deleted one alone, and puts it right once it is restored", async () => {
    const payment = await pay(mine);
    const adjustment = await adjust(mine);
    const right = [await posted(payment), await posted(adjustment)];
    for (const id of [payment, adjustment]) {
      await writtenBy022(mine.actor, id);
      const { version } = await getTransaction(mine.actor, id);
      await setTransactionDeleted(mine.actor, id, version, true);
    }
    const before = await everything();
    expect(await repairMispostedEntries()).toEqual(NOTHING);
    expect(await everything()).toEqual(before);

    // By 0.2.2, whose restore is what it does to any entry it writes.
    for (const id of [payment, adjustment]) await writtenBy022(mine.actor, id);
    expect(await repairMispostedEntries()).toEqual({ ...PUT_RIGHT, repaired: 2 });
    expect([await posted(payment), await posted(adjustment)]).toEqual(right);
  });

  it("leaves an archived loan closed at zero, on every day since it was closed", async () => {
    const { actor, accounts } = mine;
    const id = await pay(mine);
    await setAccountArchived(actor, accounts.Mortgage!, 1, true);
    await setAccountArchived(actor, accounts.Checking!, 1, true);
    await writtenBy022(actor, id);

    expect(await repairMispostedEntries()).toEqual(PUT_RIGHT);

    expect(await posted(id)).toHaveProperty("Mortgage 2026-03-01", "271.2");
    for (const name of ["Mortgage", "Checking"]) {
      const { balance, version } = await getAccount(actor, accounts[name]!);
      expect(balance, name).toBe("0");
      await setAccountArchived(actor, accounts[name]!, version, false);
    }
    expect(await balances(mine)).toMatchObject({ Checking: "8103.8", Mortgage: "-299728.8" });
  });

  /**
   * Both have found it and neither has written when each asks for the locks, so
   * it is what the second one reads after the first that keeps it to once.
   */
  it("is written once by two servers that found it together", async () => {
    const id = await pay(mine);
    const right = await posted(id);
    await writtenBy022(mine.actor, id);
    const waiting = async () =>
      Number(
        (
          await getDb().execute<{ n: string }>(sql`
            select count(*) as n from pg_locks
            where locktype = 'advisory' and not granted
              and database = (select oid from pg_database where datname = current_database())
          `)
        ).rows[0]!.n,
      );
    let passes: Promise<unknown[]> | undefined;
    await getDb().transaction(async (tx) => {
      await lockPayeeNamespace(tx, mine.actor);
      passes = Promise.all([repairMispostedEntries(), repairMispostedEntries()]);
      await vi.waitFor(async () => expect(await waiting()).toBe(2), { timeout: 10_000 });
      // Neither holds the entry while it waits for a name's lock. Every other
      // write takes the two the other way round and would deadlock with it.
      await tx.execute(
        sql`select 1 from ledger_transaction
          where user_id = ${mine.actor.userId} and id = ${id}::uuid for update nowait`,
      );
    });

    expect(await passes).toEqual(expect.arrayContaining([PUT_RIGHT, NOTHING]));
    expect(await posted(id)).toEqual(right);
    expect(await repairsOf(id)).toHaveLength(1);
  });

  it("goes past one it cannot put right to the next person's, and tries it again later", async () => {
    const theirs = await books(true);
    const stuck = await pay(theirs);
    // 0.2.2 will take a payment from the loan its own principal is on, and no
    // entry here may say that, so there is nothing to put it back to.
    await writtenBy022(theirs.actor, stuck, { sourceAccountId: theirs.accounts.Mortgage });
    const after = await posted(stuck);
    const id = await pay(mine);
    await writtenBy022(mine.actor, id);
    const failure = vi.spyOn(log, "failure").mockImplementation(() => {});

    expect(await repairMispostedEntries()).toEqual({ repaired: 1, failed: 1, capped: false });

    expect(await posted(id)).toHaveProperty("Mortgage 2026-03-01", "271.2");
    expect(await posted(stuck)).toEqual(after);
    expect(await repairsOf(stuck)).toEqual([]);
    expect(failure).toHaveBeenCalledExactlyOnceWith(
      expect.stringContaining(`Could not put entry ${stuck} right`),
      expect.anything(),
    );
    expect(String(failure.mock.calls[0]![0])).not.toMatch(/Home Loan|1896|271/);

    // Not on the next tick, when it would be in the way again, and not never.
    expect(await repairMispostedEntries()).toEqual(NOTHING);
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 61 * 60 * 1000 });
    expect(await repairMispostedEntries()).toEqual({ repaired: 0, failed: 1, capped: false });

    const { version } = await getTransaction(theirs.actor, stuck);
    await setTransactionDeleted(theirs.actor, stuck, version, true);
  });

  it("names the ones only a person can put right, where a file cannot hold them", async () => {
    const kinds = ["accounts", "categories", "entries"];
    const limits = {} as Parameters<typeof exportLedgerFile>[2];
    const file = () => exportLedgerFile(mine.actor, { kinds }, limits);
    const { actor, accounts } = mine;
    const euros = await createAccount(actor, {
      name: "Euros",
      type: "checking",
      currency: "EUR",
      openingDate: "2026-01-01",
      openingBalance: "0",
    });
    const ontoTheLoan = await pay(mine);
    const intoEuros = await pay(mine, { payee: "Another lender" });
    await file();
    await writtenBy022(actor, ontoTheLoan, { sourceAccountId: accounts.Mortgage });
    await getDb().execute(sql`
      update ledger_transaction set source_account_id = ${euros.id}::uuid, source_currency = 'EUR'
      where user_id = ${actor.userId} and id = ${intoEuros}::uuid
    `);
    await expect(file()).rejects.toMatchObject({
      status: 422,
      message: expect.stringMatching(
        /"Home Loan Servicing" on 2026-03-01.*"Another lender" on 2026-03-01|"Another lender" on 2026-03-01.*"Home Loan Servicing" on 2026-03-01/,
      ),
      details: { transactionIds: expect.arrayContaining([ontoTheLoan, intoEuros]) },
    });

    for (const id of [ontoTheLoan, intoEuros]) {
      const { version, legs } = await getTransaction(actor, id);
      await updateTransaction(actor, id, {
        expectedVersion: version,
        draft: {
          type: "withdrawal",
          date: "2026-03-01",
          payee: "Home Loan Servicing",
          fromAccountId: accounts.Checking!,
          amount: "1896.20",
          legs: legs.map((leg) => ({
            id: leg.id,
            amount: leg.amount,
            ...(leg.accountId ? { accountId: leg.accountId } : { categoryId: leg.categoryId }),
          })),
        },
        allowDuplicate: true,
      });
    }
    await file();
    expect(await balances(mine)).toMatchObject({ Checking: "6207.6", Mortgage: "-299457.6" });
  });

  it("does so many in a pass and the rest in the next, whatever came first", async () => {
    const theirs = await books(true);
    const stuck = [await pay(theirs), await pay(theirs)];
    for (const id of stuck) {
      await writtenBy022(theirs.actor, id, { sourceAccountId: theirs.accounts.Mortgage });
    }
    for (let n = 0; n < 3; n += 1) await writtenBy022(mine.actor, await pay(mine));
    vi.spyOn(log, "failure").mockImplementation(() => {});
    const before = await everything();
    const pass = (stopped = false) => repairMispostedEntries(() => stopped, 2);

    // A server that is stopping writes nothing more.
    expect(await pass(true)).toMatchObject({ repaired: 0, failed: 0 });
    expect(await everything()).toEqual(before);

    ledgerWrites.reset();
    postingRepairs.reset();
    expect(await pass()).toEqual({ repaired: 0, failed: 2, capped: true });
    expect(await pass()).toEqual({ repaired: 2, failed: 0, capped: true });
    expect(await pass()).toEqual({ repaired: 1, failed: 0, capped: false });
    expect(await balances(mine)).toMatchObject({ Mortgage: "-299186.4" });
    expect((await ledgerWrites.get()).values).toMatchObject([
      { labels: { operation: "repair" }, value: 3 },
    ]);
    expect((await postingRepairs.get()).values).toMatchObject([
      { labels: { outcome: "repaired" }, value: 3 },
      { labels: { outcome: "failed" }, value: 2 },
    ]);

    for (const id of stuck) {
      const { version } = await getTransaction(theirs.actor, id);
      await setTransactionDeleted(theirs.actor, id, version, true);
    }
  });

  it("is in the history an agent reads, with why", async () => {
    const id = await pay(mine);
    await writtenBy022(mine.actor, id);
    await repairMispostedEntries();

    const server = createMcpServer(mine.actor, new Set(["ledger:read"]));
    const client = new Client({ name: "history", version: "1.0.0" });
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    await server.connect(serverSide);
    await client.connect(clientSide);
    await client.listTools();
    const answer = await client.callTool({ name: "list_audit_events", arguments: { limit: 1 } });
    await client.close();

    expect(answer.isError, JSON.stringify(answer)).not.toBe(true);
    expect(JSON.stringify(answer.structuredContent)).toContain(REPAIR_NOTE);
    expect(answer.structuredContent).toMatchObject({
      result: { items: [{ entityId: id, operation: "repair", actorSource: "schedule" }] },
    });
  });
});
