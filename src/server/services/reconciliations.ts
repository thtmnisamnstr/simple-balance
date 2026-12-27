import { and, asc, desc, eq, isNotNull, isNull, or, sql, type SQL } from "drizzle-orm";
import type { Decimal } from "decimal.js";
import {
  type Actor,
  isoDateSchema,
  MAX_BULK_SELECTION_ENTRIES,
  partWentTo,
  withoutSign,
} from "../../shared/domain.js";
import type { LedgerFileAccount } from "../../shared/ledger-file.js";
import {
  ADJUSTMENT_PAYEE,
  DAYS_AFTER_STATEMENT,
  type Reconciliation,
  type ReconciliationChange,
  type ReconciliationDetail,
  type ReconciliationEntry,
  type ReconciliationList,
  reconciliationAlignSchema,
  reconciliationEntriesQuerySchema,
  reconciliationFinishSchema,
  reconciliationListQuerySchema,
  reconciliationStartSchema,
  reconciliationTicksSchema,
  reconciliationUpdateSchema,
  type StatementOffer,
  statedBalanceSchema,
  TICKS_CHANGED,
} from "../../shared/reconciliation.js";
import { todayIn } from "../../shared/recurrence-dates.js";
import { getDb, type DbTransaction, withTransaction } from "../db/client.js";
import { BATCH_ROWS, expectRows } from "../db/fair-share.js";
import {
  type ReconciliationRow,
  reconciliationEntries,
  reconciliations,
  transactions,
} from "../db/schema.js";
import { ledgerWrites } from "../metrics.js";
import { accountFreeze, assertAccountsWritable, readOwnAccount } from "./accounts.js";
import { agreedBalanceWarnings, enteredAfterSet } from "./agreed-balances.js";
import { conflict, notFound, staleVersion, validationError } from "./errors.js";
import {
  canonicalDecimal,
  countAfterCommit,
  decimal,
  type Executor,
  flushDeferredCounts,
  getIdempotent,
  lockAccountReferences,
  lockIdempotencyKey,
  serializeRow,
  setIdempotent,
  writeAudit,
} from "./helpers.js";
import { getPreferences } from "./preferences.js";
import { dayOf, draftAmount, draftHasPartIn, draftPartLines } from "./staged-sql.js";
import { legsByTransaction } from "./transaction-legs.js";
import {
  createTransactionWithinTx,
  postingsOf,
  setTransactionDeleted,
  transactionToDraft,
  updateTransaction,
} from "./transactions.js";

/**
 * Agreeing an account with what its bank says, and setting a balance with no
 * statement.
 *
 * Nothing here is part of a balance. Which entries are ticked and what somebody
 * said an account held sit beside the ledger, and a difference reaches the
 * books only as an ordinary entry somebody asked for. Every figure is worked out
 * from the postings as it is read, so a record whose entries change is out by
 * exactly what changed, and nobody has to remember to say so.
 *
 * An entry is asked what it did to one account and never what it is, because a
 * transfer is on two statements and one entry may move more accounts than its
 * own row names.
 */

type Account = Awaited<ReturnType<typeof readOwnAccount>>;

/** How many of a list a record names. The count beside it is of all of them. */
const NAMED_ROWS = 50;

const onAccount = (actor: Actor, accountId: string) =>
  sql`p.user_id = ${actor.userId} and p.account_id = ${accountId}::uuid`;

// ---------------------------------------------------------------------------
// The figures.
// ---------------------------------------------------------------------------

async function openingBalanceOf(db: Executor, actor: Actor, accountId: string) {
  const { rows } = await db.execute<{ opening: string }>(sql`
    select coalesce(sum(p.amount), 0)::text as opening
    from posting p
    where ${onAccount(actor, accountId)} and p.opening_account_id = ${accountId}::uuid
  `);
  return decimal(rows[0]!.opening);
}

/**
 * What the books say for each record of one account.
 *
 * For a statement, what the account opened with and every entry ticked against
 * it or an earlier one, whatever day the entry is on now: the bank had it. For a
 * balance somebody stated, everything on the account before that day, and of the
 * day itself what was there when they stated it. Archiving posts the balance out
 * of an account, which is not something the account did, so those pairs are left
 * out.
 */
async function bookBalances(
  db: Executor,
  actor: Actor,
  accountId: string,
  records: readonly ReconciliationRow[],
) {
  const held = new Map<string, Decimal>();
  if (records.some((record) => record.kind === "statement")) {
    const ticked = await db.execute<{ day: string; amount: string }>(sql`
      select r.statement_date::text as day, sum(p.amount)::text as amount
      from reconciliation_entry e
      join reconciliation r on r.user_id = e.user_id and r.id = e.reconciliation_id
      join posting p
        on p.user_id = e.user_id and p.account_id = e.account_id
        and p.transaction_id = e.transaction_id
      where e.user_id = ${actor.userId} and e.account_id = ${accountId}::uuid
      group by r.statement_date
    `);
    const opening = await openingBalanceOf(db, actor, accountId);
    for (const record of records.filter(({ kind }) => kind === "statement")) {
      held.set(
        record.id,
        ticked.rows
          .filter(({ day }) => day <= record.statementDate)
          .reduce((sum, { amount }) => sum.plus(amount), opening),
      );
    }
  }
  const stated = records.filter((record) => record.kind === "stated");
  if (stated.length) {
    const last = stated.reduce(
      (day, { statementDate }) => (statementDate > day ? statementDate : day),
      "",
    );
    const days = await db.execute<{ day: string; amount: string }>(sql`
      select p.date::text as day, sum(p.amount)::text as amount
      from posting p
      where ${onAccount(actor, accountId)}
        and p.closing_account_id is null
        and p.date <= ${last}::date
      group by p.date
      order by p.date
    `);
    const after = await enteredAfterSet(db, actor, accountId);
    let sum = decimal("0");
    let next = 0;
    for (const record of [...stated].sort((a, b) =>
      a.statementDate.localeCompare(b.statementDate),
    )) {
      while (next < days.rows.length && days.rows[next]!.day <= record.statementDate) {
        sum = sum.plus(days.rows[next]!.amount);
        next += 1;
      }
      held.set(
        record.id,
        after
          .filter((entry) => entry.record_id === record.id)
          .reduce((left, { amount }) => left.minus(amount), sum),
      );
    }
  }
  return held;
}

async function describeRecords(
  db: Executor,
  actor: Actor,
  accountId: string,
  records: readonly ReconciliationRow[],
): Promise<Reconciliation[]> {
  const held = await bookBalances(db, actor, accountId, records);
  return records.map((record) => {
    const bookBalance = held.get(record.id)!;
    return {
      id: record.id,
      accountId,
      kind: record.kind,
      statementDate: record.statementDate,
      statementBalance: canonicalDecimal(record.statementBalance),
      finishedAt: record.finishedAt?.toISOString() ?? null,
      adjustmentId: record.adjustmentId,
      bookBalance: canonicalDecimal(bookBalance),
      difference: canonicalDecimal(decimal(record.statementBalance).minus(bookBalance)),
      version: record.version,
      createdAt: record.createdAt.toISOString(),
      updatedAt: record.updatedAt.toISOString(),
    };
  });
}

const describeRecord = async (db: Executor, actor: Actor, record: ReconciliationRow) =>
  (await describeRecords(db, actor, record.accountId, [record]))[0]!;

// ---------------------------------------------------------------------------
// Reading.
// ---------------------------------------------------------------------------

async function readRecord(db: Executor, actor: Actor, id: string) {
  const [record] = await db
    .select()
    .from(reconciliations)
    .where(and(eq(reconciliations.userId, actor.userId), eq(reconciliations.id, id)));
  if (!record) throw notFound("Reconciliation not found");
  return record;
}

const recordsOf = (db: Executor, actor: Actor, accountId: string) =>
  db
    .select()
    .from(reconciliations)
    .where(and(eq(reconciliations.userId, actor.userId), eq(reconciliations.accountId, accountId)))
    .orderBy(
      sql`${reconciliations.finishedAt} is not null`,
      desc(reconciliations.statementDate),
      desc(reconciliations.finishedAt),
      asc(reconciliations.id),
    );

/**
 * What a bank's own file said this account held, where that is worth offering.
 *
 * Only a balance newer than the last reconciliation, and never one from before
 * the last entry in its own file: some banks print the balance of the day the
 * file was asked for whatever it covers, and others one they stopped updating.
 */
async function statementOffer(
  db: Executor,
  actor: Actor,
  account: Account,
  after: string | null,
): Promise<StatementOffer | null> {
  const { timezone } = await getPreferences(actor, db);
  const { rows } = await db.execute<{
    balance: string;
    date: string;
    entries_through: string | null;
    file_name: string;
  }>(sql`
    select s.balance::text as balance, s.balance_date::text as date,
      s.entries_through::text as entries_through, b.file_name
    from statement_balance s
    join import_batch b on b.user_id = s.user_id and b.id = s.import_batch_id
    where s.user_id = ${actor.userId} and s.account_id = ${account.id}::uuid
      and s.balance is not null
      and s.balance_date >= ${account.openingDate}::date
      and s.balance_date > ${after ?? "0001-01-01"}::date
      and s.balance_date <= ${todayIn(timezone)}::date
      and s.balance_date >= coalesce(s.entries_through, s.balance_date)
      and ${standsFor(actor, account.id, sql`s.import_batch_id`)}
    order by s.balance_date desc, s.created_at desc
    limit 1
  `);
  const [offer] = rows;
  return offer
    ? {
        balance: canonicalDecimal(offer.balance),
        date: offer.date,
        entriesThrough: offer.entries_through,
        fileName: offer.file_name,
      }
    : null;
}

/**
 * Which page to read, and what is said of it. One past the last is the last, as
 * for Transactions and Staged: ticking entries off the ones not ticked leaves
 * fewer pages than the next one asked for, and none on it said nothing was left.
 *
 * Neither list has an order a cursor could resume, because a tick moves nothing
 * and a page is read again whole.
 */
const pageOf = (asked: number, pageSize: number, totalCount: number) => {
  const totalPages = Math.max(1, Math.ceil(totalCount / pageSize));
  const page = Math.min(asked, totalPages);
  return {
    offset: (page - 1) * pageSize,
    said: { nextCursor: null, page, pageSize, totalCount, totalPages, cursorAvailable: false },
  };
};

export async function listReconciliations(
  actor: Actor,
  accountId: string,
  query: unknown = {},
): Promise<ReconciliationList> {
  const { page: asked, limit } = reconciliationListQuerySchema.parse(query);
  const db = getDb();
  const account = await readOwnAccount(db, actor, accountId);
  const { rows } = await db.execute<{ total: number; open: boolean; day: string | null }>(sql`
    select count(*)::int as total, coalesce(bool_or(finished_at is null), false) as open,
      max(statement_date) filter (where kind = 'statement' and finished_at is not null)::text as day
    from reconciliation
    where user_id = ${actor.userId} and account_id = ${accountId}::uuid
  `);
  const { total, open, day } = rows[0]!;
  const { offset, said } = pageOf(asked, limit, total);
  const records = await recordsOf(db, actor, accountId).limit(limit).offset(offset);
  return {
    items: await describeRecords(db, actor, accountId, records),
    ...said,
    offer: open ? null : await statementOffer(db, actor, account, day),
  };
}

/**
 * The entries a bank's file has mentioned on this account: the ones it brought,
 * the ones a line was thrown out for repeating, and the transfers and splits a
 * line became one half or one part of.
 *
 * A line a later file repeats is left out of that import only because the row
 * an earlier one brought is still here, so the earlier one answers for both.
 *
 * An import from before accounts were kept with it says nothing of which it was
 * about, and is taken at the word of the entries it brought. A Simple Balance
 * file is not a bank's.
 */
const inAFile = (actor: Actor, accountId: string) => sql`
  select named.transaction_id
  from staged_transaction s
  join import_batch b on b.user_id = s.user_id and b.id = s.import_batch_id
  cross join lateral unnest(array[s.committed_transaction_id, s.duplicate_of_id])
    as named(transaction_id)
  where s.user_id = ${actor.userId}
    and b.kind::text in ('csv', 'statement')
    and s.status <> 'staged'
    and named.transaction_id is not null
    and (
      not exists (
        select 1 from statement_balance o
        where o.user_id = b.user_id and o.import_batch_id = b.id
      )
      or exists (
        select 1 from statement_balance o
        where o.user_id = b.user_id and o.import_batch_id = b.id
          and o.account_id = ${accountId}::uuid
      )
    )
`;

/**
 * The entries a reconciliation is about: the ones ticked in it, and everything
 * on the account that nothing has ticked, however old, up to a few days past the
 * statement. A void entry nets to nothing and is not one of them.
 */
const entriesOf = (actor: Actor, record: ReconciliationRow, days = DAYS_AFTER_STATEMENT) => sql`
  select t.id, t.date, t.type, t.payee, t.description, t.adjustment, moved.amount,
    e.reconciliation_id is not null as ticked,
    t.date > ${record.statementDate}::date as after_statement
  from (
    select p.transaction_id, sum(p.amount) as amount
    from posting p
    where ${onAccount(actor, record.accountId)} and p.transaction_id is not null
      and not exists (
        select 1 from reconciliation_entry o
        where o.user_id = p.user_id and o.account_id = p.account_id
          and o.transaction_id = p.transaction_id
          and o.reconciliation_id <> ${record.id}::uuid
      )
    group by p.transaction_id
    having sum(p.amount) <> 0
  ) moved
  join ledger_transaction t on t.user_id = ${actor.userId} and t.id = moved.transaction_id
  left join reconciliation_entry e
    on e.user_id = ${actor.userId} and e.account_id = ${record.accountId}::uuid
    and e.transaction_id = t.id
  where e.reconciliation_id is not null or t.date <= ${record.statementDate}::date + ${days}::int
`;

export async function listReconciliationEntries(actor: Actor, id: string, query: unknown) {
  const { ticked, inFile, page: asked, limit } = reconciliationEntriesQuerySchema.parse(query);
  const db = getDb();
  const record = await readRecord(db, actor, id);
  const { covered } = await importedDays(db, actor, record.accountId);
  const entries = sql`
    entries as materialized (${entriesOf(actor, record)}),
    mentioned as materialized (${inAFile(actor, record.accountId)}),
    covered as materialized (${covered}),
    shown as (
      select entries.*, ${isInFile} as in_file from entries
      where ${ticked === undefined ? sql`true` : sql`entries.ticked = ${ticked}`}
        and ${inFile === undefined ? sql`true` : sql`(${isInFile}) = ${inFile}`}
    )
  `;
  const counted = await db.execute<{ total: number }>(
    sql`with ${entries} select count(*)::int as total from shown`,
  );
  const { offset, said } = pageOf(asked, limit, counted.rows[0]!.total);
  const { rows } = await db.execute<{
    id: string;
    date: string;
    type: ReconciliationEntry["type"];
    payee: string;
    description: string | null;
    amount: string;
    ticked: boolean;
    after_statement: boolean;
    adjustment: boolean;
    in_file: boolean | null;
  }>(sql`
    with ${entries}
    select id, date::text as date, type::text as type, payee, description,
      amount::text as amount, ticked, after_statement, adjustment, in_file
    from shown
    order by shown.date, shown.id
    limit ${limit} offset ${offset}
  `);
  const items = rows.map((row): ReconciliationEntry => ({
    transactionId: row.id,
    date: row.date,
    type: row.type,
    payee: row.payee,
    description: row.description,
    amount: canonicalDecimal(row.amount),
    ticked: row.ticked,
    afterStatement: row.after_statement,
    adjustment: row.adjustment,
    inFile: row.in_file,
  }));
  return { items, ...said };
}

/**
 * Whether a file had a line for one of `entries`, with `mentioned` and `covered`
 * beside it. Null, and not no, where no file covers the day: somebody who began
 * importing in June has not lost everything from before it.
 */
const isInFile = sql`case
    when entries.id in (select transaction_id from mentioned) then true
    when not entries.adjustment and exists (
      select 1 from covered where entries.date between covered.first and covered.last
    ) then false
  end`;

type FileDraft = {
  type?: string;
  date?: string;
  payee?: string;
  amount?: string;
  sourceAmount?: string;
  destinationAmount?: string;
  fromAccountId?: string;
  toAccountId?: string;
  legs?: ({ accountId?: unknown; amount?: unknown } | null)[];
};

const PLAIN_AMOUNT = /^\d{1,26}(?:\.\d{1,18})?$/;
const readable = (amount: unknown) =>
  typeof amount === "string" && PLAIN_AMOUNT.test(amount) ? decimal(amount) : null;

/** What a row in the queue would do to one account, or null where it does not say yet. */
function fileAmount(accountId: string, draft: FileDraft) {
  if (![draft.fromAccountId, draft.toAccountId].includes(accountId)) {
    // Here for the parts of its split that are in this account.
    const legs = Array.isArray(draft.legs) ? draft.legs : [];
    const parts = legs.flatMap((leg) => {
      if (leg?.accountId !== accountId) return [];
      const amount = typeof leg.amount === "string" ? leg.amount : "";
      const said = readable(withoutSign(amount));
      return [said && (partWentTo(draft.type, amount) ? said : said.negated())];
    });
    return parts.reduce((sum, part) => sum && part && sum.plus(part), decimal("0"));
  }
  const leaves =
    draft.type === "withdrawal" || (draft.type === "transfer" && draft.fromAccountId === accountId);
  const said = readable(
    draft.type === "transfer"
      ? leaves
        ? draft.sourceAmount
        : (draft.destinationAmount ?? draft.sourceAmount)
      : draft.amount,
  );
  return said && leaves ? said.negated() : said;
}

function fileRow(accountId: string, id: string, draft: FileDraft) {
  const said = fileAmount(accountId, draft);
  const type = (["deposit", "withdrawal", "transfer"] as const).find((one) => one === draft.type);
  return {
    id,
    date: isoDateSchema.safeParse(draft.date).data ?? null,
    payee: draft.payee ?? null,
    amount: said && type ? canonicalDecimal(said) : null,
    type: type ?? null,
  };
}

const draftIsOn = (draft: SQL, accountId: string) => sql`(
  ${draft} ->> 'fromAccountId' = ${accountId}
  or ${draft} ->> 'toAccountId' = ${accountId}
  or ${draftHasPartIn(draft, [accountId])}
)`;

type QueueRow = { id: string; draft: FileDraft; total: number };
const named = (accountId: string, rows: readonly QueueRow[]) => ({
  count: rows[0]?.total ?? 0,
  rows: rows.map((row) => fileRow(accountId, row.id, row.draft)),
});

async function waitingRows(db: Executor, actor: Actor, accountId: string, through: string) {
  const { rows } = await db.execute<QueueRow>(sql`
    select s.id, s.draft, count(*) over ()::int as total
    from staged_transaction s
    where s.user_id = ${actor.userId}
      and s.status = 'staged'
      and ${draftIsOn(sql`s.draft`, accountId)}
      and coalesce(s.draft ->> 'date', '') <= ${through}
    order by s.draft ->> 'date' nulls last, s.id
    limit ${NAMED_ROWS}
  `);
  return named(accountId, rows);
}

/**
 * Asked of the postings and not of the row's status, because an entry may be
 * deleted or moved to another account long after its row was dealt with.
 */
const stillHere = (actor: Actor, row: SQL, accountId: string) => sql`(
  ${row}.status = 'staged'
  or (${row}.status = 'joined' and ${row}.committed_transaction_id is null)
  or exists (
    select 1 from posting p
    where p.user_id = ${actor.userId}
      and p.account_id = ${accountId}::uuid
      and p.transaction_id in (${row}.committed_transaction_id, ${row}.duplicate_of_id)
    group by p.transaction_id
    having sum(p.amount) <> 0
  )
)`;

/**
 * A file put on the wrong account is thrown out, or its rows are moved, and
 * imported again where it belongs. What it said of the first account was never
 * so: its balance is another account's, and its days and its lines are too. One
 * with nothing left here of what it brought is that file. One that brought
 * nothing, because every line of it was here already, still counts, and so does
 * a line of another account's file that somebody put a part of here.
 */
const standsFor = (actor: Actor, accountId: string, batchId: SQL) => {
  const row = sql.raw("brought");
  const ofIt = sql`${row}.user_id = ${actor.userId} and ${row}.import_batch_id = ${batchId}`;
  return sql`(
    exists (
      select 1 from staged_transaction ${row}
      where ${ofIt} and ${draftIsOn(sql`${row}.draft`, accountId)} and ${stillHere(actor, row, accountId)}
    )
    or not exists (
      select 1 from staged_transaction ${row}
      where ${ofIt} and (
        ${draftIsOn(sql`${row}.draft`, accountId)}
        or (
          coalesce(${row}.draft ->> 'fromAccountId', ${row}.draft ->> 'toAccountId') is not null
          and not exists (
            select 1 from statement_balance about
            where about.user_id = ${actor.userId}
              and about.import_batch_id = ${row}.import_batch_id
              and about.account_id::text in (
                ${row}.draft ->> 'fromAccountId', ${row}.draft ->> 'toAccountId'
              )
          )
        )
      )
    )
    or (
      select bool_and(about.account_id <> ${accountId}::uuid) from statement_balance about
      where about.user_id = ${actor.userId} and about.import_batch_id = ${batchId}
    )
  )`;
};

/**
 * The same line may have come more than once, thrown out of one import and kept
 * from another. So one that any other file still has here is not missing, and one
 * no file has is named once, by the last that did. Neither is one missing whose
 * day and amount an entry has that no file accounts for: it was typed.
 */
async function missingRows(
  db: Executor,
  actor: Actor,
  accountId: string,
  after: string,
  through: string,
) {
  const { rows } = await db.execute<QueueRow>(sql`
    with line as materialized (
      select s.id, s.draft, ${dayOf(sql`s`)} as day, b.id as batch_id,
        b.created_at as brought_at, ${stillHere(actor, sql`s`, accountId)} as here,
        case ${accountId}
          when s.draft ->> 'fromAccountId' then
            -coalesce(${draftAmount("amount", sql`s.draft`)}, ${draftAmount("sourceAmount", sql`s.draft`)})
          when s.draft ->> 'toAccountId' then coalesce(
            ${draftAmount("amount", sql`s.draft`)},
            ${draftAmount("destinationAmount", sql`s.draft`)},
            ${draftAmount("sourceAmount", sql`s.draft`)}
          )
          else part.arrived
        end as amount
      from staged_transaction s
      join import_batch b on b.user_id = s.user_id and b.id = s.import_batch_id
      left join lateral ${draftPartLines(sql`s.draft`)} part
        on part.account = ${accountId} and part.whole
      where s.user_id = ${actor.userId}
        and b.kind::text in ('csv', 'statement')
        and ${draftIsOn(sql`s.draft`, accountId)}
        and s.draft ->> 'date' > ${after}
        and s.draft ->> 'date' <= ${through}
    ),
    counted as (
      select line.*,
        sum(here::int) over alike
          > sum(here::int) over (partition by day, amount, batch_id) as elsewhere,
        first_value(batch_id) over (alike order by brought_at desc, batch_id) as last_batch_id
      from line
      window alike as (partition by day, amount)
    ),
    mentioned as materialized (${inAFile(actor, accountId)}),
    standing as materialized (
      select file.batch_id
      from (select distinct batch_id from line where not here) file
      where ${standsFor(actor, accountId, sql`file.batch_id`)}
    )
    select counted.id, counted.draft, count(*) over ()::int as total
    from counted
    where not here
      and batch_id in (select batch_id from standing)
      and (
        day is null or amount is null
        or (
          not elsewhere
          and batch_id = last_batch_id
          and not exists (
            select 1 from posting p
            join ledger_transaction t on t.user_id = p.user_id and t.id = p.transaction_id
            where ${onAccount(actor, accountId)}
              and p.date = counted.day
              and not t.adjustment
              and t.id not in (select transaction_id from mentioned)
            group by p.transaction_id
            having sum(p.amount) = counted.amount
          )
        )
      )
    order by counted.draft ->> 'date', counted.id
    limit ${NAMED_ROWS}
  `);
  return named(accountId, rows);
}

/**
 * How far apart two files may be with the days between them covered. Shorter
 * than a month, because the account had nothing for a week or two, and longer
 * may be a statement nobody imported.
 */
const QUIET_DAYS = 27;

/**
 * The days a bank's files have covered here, first to last and stretch by
 * stretch, or none where no file ever has.
 *
 * A file that says which days it is for is taken at its word. One that does not
 * covers its lines, and on to its balance where that is near them: a month that
 * went quiet on the ninth ends on the thirty-first, and a balance from long
 * after the last line is only the day the file was made.
 */
async function importedDays(
  db: Executor,
  actor: Actor,
  accountId: string,
): Promise<{ imported: ReconciliationDetail["imported"]; covered: SQL }> {
  const files = sql`
    select least(s.entries_from, s.covers_from) as first,
      greatest(s.entries_through, coalesce(s.covers_through, case
        when s.entries_through is null
          or s.balance_date - s.entries_through <= ${QUIET_DAYS}::int
        then s.balance_date
      end)) as last
    from statement_balance s
    where s.user_id = ${actor.userId} and s.account_id = ${accountId}::uuid
      and ${standsFor(actor, accountId, sql`s.import_batch_id`)}
  `;
  const { rows } = await db.execute<{ first: string | null; last: string | null; files: number }>(
    sql`
      select min(first)::text as first, max(last)::text as last, count(*)::int as files
      from (${files}) file
    `,
  );
  const [said] = rows;
  if (said!.files) {
    return {
      imported: { from: said!.first, through: said!.last },
      covered: sql`
        with file as materialized (${files})
        select file.first, case
          when next.first - file.last <= ${QUIET_DAYS}::int then next.first else file.last
        end as last
        from file
        left join lateral (
          select min(later.first) as first from file later where later.first > file.last
        ) next on true
      `,
    };
  }
  // An import from before its accounts were kept with it.
  const earlier = await db.execute<{ first: string | null; last: string | null }>(sql`
    select min(day.date)::text as first, max(day.date)::text as last
    from (
      select p.date from posting p
      where ${onAccount(actor, accountId)}
        and p.transaction_id in (${inAFile(actor, accountId)})
      group by p.transaction_id, p.date
      having sum(p.amount) <> 0
    ) day
  `);
  const { first, last } = earlier.rows[0]!;
  return {
    imported: first ? { from: first, through: last } : null,
    covered: sql`select ${first}::date as first, ${last}::date as last`,
  };
}

type Effect = { date: string; amount: string };

function effectOf(days: readonly { date: string; amount: string }[]): Effect | null {
  const live = days.filter(({ amount }) => !decimal(amount).isZero());
  if (!live.length) return null;
  const amount = live.reduce((sum, day) => sum.plus(day.amount), decimal("0"));
  return { date: live.at(-1)!.date, amount: canonicalDecimal(amount) };
}

/**
 * What has changed since a record was finished: what each entry was then, and
 * what it is now.
 *
 * The entries ticked in it are compared with what was written down of them. The
 * rest of what the figure is made of — an earlier statement's entries, or what a
 * balance somebody stated counts — is told by postings made since, which are only
 * ever added.
 */
async function changesSince(
  db: Executor,
  actor: Actor,
  record: ReconciliationRow,
): Promise<ReconciliationChange[]> {
  if (!record.finishedAt || !record.notedAt) return [];
  const { accountId, statementDate } = record;
  const isStatement = record.kind === "statement";
  const own = isStatement
    ? await db.execute<{
        id: string;
        payee: string;
        was_date: string;
        was_amount: string;
        date: string;
        amount: string;
      }>(sql`
        select t.id, t.payee, e.date::text as was_date, e.amount::text as was_amount,
          t.date::text as date, coalesce(sum(p.amount), 0)::text as amount
        from reconciliation_entry e
        join ledger_transaction t on t.user_id = e.user_id and t.id = e.transaction_id
        left join posting p
          on p.user_id = e.user_id and p.account_id = e.account_id
          and p.transaction_id = e.transaction_id
        where e.user_id = ${actor.userId} and e.reconciliation_id = ${record.id}::uuid
        group by e.user_id, e.account_id, e.transaction_id, t.user_id, t.id
        having coalesce(sum(p.amount), 0) <> e.amount or t.date <> e.date
      `)
    : { rows: [] };
  const changes: ReconciliationChange[] = own.rows.map((row) => ({
    transactionId: row.id,
    payee: row.payee,
    was: { date: row.was_date, amount: canonicalDecimal(row.was_amount) },
    is: effectOf([row]),
  }));

  // Compared in the database, which keeps the instant finer than a Date does.
  const since = sql`p.created_at > (
    select r.noted_at from reconciliation r
    where r.user_id = ${actor.userId} and r.id = ${record.id}::uuid
  )`;
  const { rows } = await db.execute<{
    id: string | null;
    payee: string | null;
    date: string;
    was: string;
    is: string;
  }>(sql`
    with touched as (
      select distinct p.transaction_id, p.opening_account_id
      from posting p
      where ${onAccount(actor, accountId)} and p.closing_account_id is null and ${since}
        ${
          isStatement
            ? sql`and exists (
                select 1 from reconciliation_entry e
                join reconciliation r on r.user_id = e.user_id and r.id = e.reconciliation_id
                where e.user_id = p.user_id and e.account_id = p.account_id
                  and e.transaction_id = p.transaction_id
                  and r.statement_date < ${statementDate}::date
              )`
            : sql``
        }
    )
    select p.transaction_id as id, t.payee, p.date::text as date,
      coalesce(sum(p.amount) filter (where not (${since})), 0)::text as was,
      sum(p.amount)::text as is
    from touched
    join posting p
      on p.user_id = ${actor.userId} and p.account_id = ${accountId}::uuid
      and p.transaction_id is not distinct from touched.transaction_id
      and p.opening_account_id is not distinct from touched.opening_account_id
      and p.closing_account_id is null
    left join ledger_transaction t on t.user_id = p.user_id and t.id = p.transaction_id
    group by p.transaction_id, t.payee, p.date
    order by p.date
  `);
  for (const id of new Set(rows.map((row) => row.id))) {
    const days = rows.filter((row) => row.id === id);
    const was = effectOf(days.map(({ date, was: amount }) => ({ date, amount })));
    const is = effectOf(days.map(({ date, is: amount }) => ({ date, amount })));
    // Of its own day, a stated balance counts only what was there then.
    const wasThere =
      id === null || (was && was.date <= statementDate && !record.laterEntries?.includes(id));
    const counted = (effect: Effect | null) =>
      effect && (effect.date < statementDate || (effect.date === statementDate && wasThere))
        ? effect.amount
        : "0";
    if (
      isStatement
        ? was?.amount !== is?.amount || was?.date !== is?.date
        : counted(was) !== counted(is)
    ) {
      changes.push({ transactionId: id, payee: days[0]!.payee, was, is });
    }
  }

  // An opening balance counts toward a statement whatever day it is on.
  if (isStatement && record.openingBalance !== null) {
    const { openingDate } = await readOwnAccount(db, actor, accountId);
    const before = canonicalDecimal(record.openingBalance);
    const now = canonicalDecimal(await openingBalanceOf(db, actor, accountId));
    if (before !== now) {
      changes.push({
        transactionId: null,
        payee: null,
        was: effectOf([{ date: openingDate, amount: before }]),
        is: effectOf([{ date: openingDate, amount: now }]),
      });
    }
  }
  const dayOf = ({ was, is }: ReconciliationChange) => (is ?? was)?.date ?? "";
  changes.sort((a, b) => dayOf(a).localeCompare(dayOf(b)));
  return changes;
}

/**
 * What a finished statement has gained or lost with no entry to show for it. It
 * counts what is ticked on the ones before it, so reopening one of those and
 * taking its ticks off changes this one though every entry is as it was.
 */
function changedByTicks(
  record: ReconciliationRow,
  bookBalance: string,
  changes: readonly ReconciliationChange[],
) {
  if (record.kind !== "statement" || !record.finishedAt || record.notedBalance === null) {
    return decimal("0");
  }
  return changes.reduce(
    (left, { was, is }) => left.plus(was?.amount ?? "0").minus(is?.amount ?? "0"),
    decimal(bookBalance).minus(record.notedBalance),
  );
}

export async function getReconciliation(actor: Actor, id: string): Promise<ReconciliationDetail> {
  const db = getDb();
  const record = await readRecord(db, actor, id);
  const { accountId, statementDate } = record;
  const account = await readOwnAccount(db, actor, accountId);
  const [earlier] = await db
    .execute<{ day: string | null }>(sql`
    select max(r.statement_date)::text as day
    from reconciliation r
    where r.user_id = ${actor.userId} and r.account_id = ${accountId}::uuid
      and r.kind = 'statement' and r.statement_date < ${statementDate}::date
  `)
    .then(({ rows }) => rows);
  const { imported, covered } = await importedDays(db, actor, accountId);
  const counted = await db.execute<{ ticked: number; unticked: number; not_in_file: number }>(sql`
    with entries as materialized (${entriesOf(actor, record, 0)}),
      mentioned as materialized (${inAFile(actor, accountId)}),
      covered as materialized (${covered})
    select count(*) filter (where ticked)::int as ticked,
      count(*) filter (where not ticked)::int as unticked,
      count(*) filter (where ${isInFile} = false)::int as not_in_file
    from entries
  `);
  const { ticked, unticked, not_in_file: notInFile } = counted.rows[0]!;
  const described = await describeRecord(db, actor, record);
  const changes = await changesSince(db, actor, record);
  return {
    ...described,
    accountName: account.name,
    accountType: account.type,
    currency: account.currency,
    counts: { ticked, unticked, notInFile },
    imported,
    waiting: await waitingRows(db, actor, accountId, statementDate),
    thrownOut: await missingRows(db, actor, accountId, earlier?.day ?? "", statementDate),
    changes: {
      count: changes.length,
      rows: changes.slice(0, NAMED_ROWS),
      fromTicks: canonicalDecimal(changedByTicks(record, described.bookBalance, changes)),
    },
  };
}

// ---------------------------------------------------------------------------
// Writing.
// ---------------------------------------------------------------------------

async function assertUsable(tx: DbTransaction, actor: Actor, account: Account) {
  if (account.archivedAt) {
    throw conflict(
      `"${account.name}" is archived, so what it was reconciled to stays as it is. Restore it first.`,
    );
  }
  assertAccountsWritable(await accountFreeze(tx, actor), [account.id]);
}

/**
 * The record, held for the rest of the transaction, with the account it is on
 * locked first: that is the order a delete of the account takes the two in.
 */
async function heldRecord(tx: DbTransaction, actor: Actor, id: string, expectedVersion?: number) {
  const { accountId } = await readRecord(tx, actor, id);
  await lockAccountReferences(tx, actor, [accountId]);
  const [record] = await tx
    .select()
    .from(reconciliations)
    .where(and(eq(reconciliations.userId, actor.userId), eq(reconciliations.id, id)))
    .for("update");
  if (!record) throw notFound("Reconciliation not found");
  if (expectedVersion !== undefined && record.version !== expectedVersion) {
    throw staleVersion({ currentVersion: record.version });
  }
  return { record, account: await readOwnAccount(tx, actor, accountId) };
}

function assertOpen(record: ReconciliationRow) {
  if (record.finishedAt) {
    throw conflict("That reconciliation is finished. Reopen it to change it.", {
      reconciliationId: record.id,
    });
  }
}

async function writeRecord(
  tx: DbTransaction,
  actor: Actor,
  before: ReconciliationRow,
  changes: Partial<typeof reconciliations.$inferInsert> | { notedAt: SQL },
  operation: string,
) {
  const [updated] = await tx
    .update(reconciliations)
    .set({ ...changes, version: before.version + 1, updatedAt: new Date() } as Partial<
      typeof reconciliations.$inferInsert
    >)
    .where(and(eq(reconciliations.userId, actor.userId), eq(reconciliations.id, before.id)))
    .returning();
  await writeAudit(tx, actor, {
    entityType: "reconciliation",
    entityId: before.id,
    operation,
    before: serializeRow(before),
    after: serializeRow(updated!),
  });
  return updated!;
}

/**
 * One statement ends where the next begins, so a date falls between the ones on
 * either side of it, and an account has no statement from before it opened.
 */
async function assertStatementDate(
  tx: DbTransaction,
  actor: Actor,
  account: Account,
  date: string,
  record?: ReconciliationRow,
) {
  const { timezone } = await getPreferences(actor, tx);
  if (date > todayIn(timezone)) {
    throw validationError("That day has not ended yet. Use the date printed on the statement.", [
      { path: ["statementDate"], message: "Use a date up to today" },
    ]);
  }
  if (date < account.openingDate) {
    throw validationError(
      `${account.name} starts on ${account.openingDate}, so nothing on it can be checked before then.`,
      [{ path: ["statementDate"], message: `Use a date from ${account.openingDate} on` }],
    );
  }
  const others = (await recordsOf(tx, actor, account.id)).filter(
    (other) => other.kind === "statement" && other.id !== record?.id,
  );
  const [last] = record
    ? others.filter((other) => other.statementDate < record.statementDate)
    : others;
  const next = record
    ? others.filter((other) => other.statementDate > record.statementDate).at(-1)
    : undefined;
  if (last && date <= last.statementDate) {
    throw conflict(
      `${account.name} is already reconciled to ${last.statementDate}. Use a later date, or reopen that one.`,
      { reconciliationId: last.id, statementDate: last.statementDate },
    );
  }
  if (next && date >= next.statementDate) {
    throw conflict(
      `${account.name} has a later reconciliation, to ${next.statementDate}. Use a date before that.`,
      { reconciliationId: next.id, statementDate: next.statementDate },
    );
  }
}

async function tickSome(tx: DbTransaction, actor: Actor, record: ReconciliationRow, where: SQL) {
  const { rowCount } = await tx.execute(sql`
    insert into reconciliation_entry
      (user_id, account_id, transaction_id, reconciliation_id, date, amount)
    select ${actor.userId}, ${record.accountId}::uuid, entries.id, ${record.id}::uuid,
      entries.date, entries.amount
    from (${entriesOf(actor, record)}) entries
    where not entries.ticked and ${where}
    order by entries.date, entries.id
    limit ${BATCH_ROWS}
    on conflict do nothing
  `);
  return rowCount ?? 0;
}

/** The rows to write are settled first in both of these, or the plan may work them out again for each. */
async function untickSome(tx: DbTransaction, actor: Actor, record: ReconciliationRow, where: SQL) {
  const { rowCount } = await tx.execute(sql`
    with going as materialized (
      select o.transaction_id
      from reconciliation_entry o
      join ledger_transaction t on t.user_id = o.user_id and t.id = o.transaction_id
      where o.user_id = ${actor.userId} and o.reconciliation_id = ${record.id}::uuid and ${where}
      limit ${BATCH_ROWS}
    )
    delete from reconciliation_entry e using going
    where e.user_id = ${actor.userId} and e.account_id = ${record.accountId}::uuid
      and e.transaction_id = going.transaction_id
  `);
  return rowCount ?? 0;
}

/** What the ticked entries come to now, where that is not what was written down for them. */
const changedFigures = (actor: Actor, record: ReconciliationRow) => sql`
  select o.transaction_id, t.date, coalesce(sum(p.amount), 0) as amount
  from reconciliation_entry o
  join ledger_transaction t on t.user_id = o.user_id and t.id = o.transaction_id
  left join posting p
    on p.user_id = o.user_id and p.account_id = o.account_id
    and p.transaction_id = o.transaction_id
  where o.user_id = ${actor.userId} and o.reconciliation_id = ${record.id}::uuid
  group by o.user_id, o.account_id, o.transaction_id, t.user_id, t.id
  having coalesce(sum(p.amount), 0) <> o.amount or t.date <> o.date
`;

async function noteFigures(tx: DbTransaction, actor: Actor, record: ReconciliationRow) {
  const { rowCount } = await tx.execute(sql`
    with changed as materialized (${changedFigures(actor, record)} limit ${BATCH_ROWS})
    update reconciliation_entry e
    set date = changed.date, amount = changed.amount
    from changed
    where e.user_id = ${actor.userId} and e.account_id = ${record.accountId}::uuid
      and e.transaction_id = changed.transaction_id
  `);
  return rowCount ?? 0;
}

type SmallWrite = (tx: DbTransaction, record: ReconciliationRow) => Promise<number>;

/**
 * The same small write until there is none left to do, each in a transaction of
 * its own. Each is complete and says nothing the next has to finish, so one that
 * stops part-way leaves a reconciliation with fewer ticks and nothing wrong.
 *
 * It stops at ten thousand too, as every request does: an account with more
 * than that to tick is ticked by asking again.
 */
async function untilDone(
  actor: Actor,
  id: string,
  some: SmallWrite,
  { usable = true, most = MAX_BULK_SELECTION_ENTRIES } = {},
) {
  for (let done = 0; done < most; done += BATCH_ROWS) {
    let opened: DbTransaction | undefined;
    const written = await getDb().transaction(async (tx) => {
      opened = tx;
      const { record, account } = await heldRecord(tx, actor, id);
      if (usable) await assertUsable(tx, actor, account);
      return some(tx, record);
    });
    if (opened) flushDeferredCounts(opened);
    if (written < BATCH_ROWS) return;
  }
}

/** So that ticking a ledger's worth, or noting what one comes to, waits its turn as a large write. */
async function expectAsMany(rowsOf: SQL) {
  const { rows } = await getDb().execute<{ total: number }>(
    sql`select count(*)::int as total from (${rowsOf}) entries`,
  );
  expectRows(rows[0]!.total);
}
const expectEntries = (actor: Actor, record: ReconciliationRow) =>
  expectAsMany(entriesOf(actor, record));
const expectFigures = (actor: Actor, record: ReconciliationRow) =>
  expectAsMany(changedFigures(actor, record));

const fromAFile = (actor: Actor, record: ReconciliationRow) =>
  sql`entries.id in (${inAFile(actor, record.accountId)})`;

/**
 * Starts one, with the entries its bank's file has mentioned ticked.
 *
 * It takes no key: an account has one open at a time, and the same date and
 * balance sent again is answered with the one they started.
 */
export async function startReconciliation(actor: Actor, accountId: string, input: unknown) {
  const { statementDate, statementBalance } = reconciliationStartSchema.parse(input);
  const started = await getDb().transaction(async (tx) => {
    await lockAccountReferences(tx, actor, [accountId]);
    const account = await readOwnAccount(tx, actor, accountId);
    await assertUsable(tx, actor, account);
    const open = (await recordsOf(tx, actor, accountId)).find((record) => !record.finishedAt);
    if (open) {
      if (
        open.statementDate === statementDate &&
        decimal(open.statementBalance).equals(statementBalance)
      ) {
        return { record: open, isNew: false };
      }
      throw conflict(
        `A reconciliation of ${account.name} to ${open.statementDate} is open already. Finish it or discard it first.`,
        { reconciliationId: open.id, statementDate: open.statementDate },
      );
    }
    await assertStatementDate(tx, actor, account, statementDate);
    const [record] = await tx
      .insert(reconciliations)
      .values({
        userId: actor.userId,
        accountId,
        kind: "statement",
        statementDate,
        statementBalance: canonicalDecimal(statementBalance),
      })
      .returning();
    await writeAudit(tx, actor, {
      entityType: "reconciliation",
      entityId: record!.id,
      operation: "create",
      after: serializeRow(record!),
    });
    return { record: record!, isNew: true };
  });
  if (started.isNew) {
    await expectEntries(actor, started.record);
    await untilDone(actor, started.record.id, (tx, record) =>
      tickSome(tx, actor, record, sql`not entries.after_statement and ${fromAFile(actor, record)}`),
    );
  }
  return describeRecord(getDb(), actor, started.record);
}

/**
 * Corrects the date or the balance of an open one. The ticks go with the date:
 * an entry the statement no longer reaches is not on it, and one it now reaches
 * starts as it would have.
 */
export async function updateReconciliation(actor: Actor, id: string, input: unknown) {
  const { expectedVersion, statementDate, statementBalance } =
    reconciliationUpdateSchema.parse(input);
  const { before, after } = await getDb().transaction(async (tx) => {
    const { record, account } = await heldRecord(tx, actor, id, expectedVersion);
    await assertUsable(tx, actor, account);
    assertOpen(record);
    const date = statementDate ?? record.statementDate;
    const balance = canonicalDecimal(statementBalance ?? record.statementBalance);
    if (date === record.statementDate && balance === canonicalDecimal(record.statementBalance)) {
      return { before: record, after: record };
    }
    if (date !== record.statementDate) {
      await assertStatementDate(tx, actor, account, date, record);
    }
    return {
      before: record,
      after: await writeRecord(
        tx,
        actor,
        record,
        { statementDate: date, statementBalance: balance },
        "update",
      ),
    };
  });
  if (after.statementDate !== before.statementDate) {
    await expectEntries(actor, before);
    await untilDone(actor, id, (tx, record) =>
      after.statementDate < before.statementDate
        ? untickSome(tx, actor, record, sql`t.date > ${after.statementDate}::date`)
        : tickSome(
            tx,
            actor,
            record,
            sql`not entries.after_statement and entries.date > ${before.statementDate}::date
              and ${fromAFile(actor, record)}`,
          ),
    );
  }
  return describeRecord(getDb(), actor, after);
}

async function assertTickable(
  tx: DbTransaction,
  actor: Actor,
  record: ReconciliationRow,
  ids: readonly string[],
) {
  const wanted = sql`any(${sql.param([...ids])}::uuid[])`;
  const { rows } = await tx.execute<{ id: string }>(
    sql`select entries.id from (${entriesOf(actor, record)}) entries where entries.id = ${wanted}`,
  );
  const offered = new Set(rows.map((row) => row.id));
  const missing = ids.filter((id) => !offered.has(id));
  if (!missing.length) return;
  const elsewhere = await tx.execute<{ id: string; day: string }>(sql`
    select e.transaction_id as id, r.statement_date::text as day
    from reconciliation_entry e
    join reconciliation r on r.user_id = e.user_id and r.id = e.reconciliation_id
    where e.user_id = ${actor.userId} and e.account_id = ${record.accountId}::uuid
      and e.reconciliation_id <> ${record.id}::uuid
      and e.transaction_id = ${wanted}
    order by r.statement_date
    limit 1
  `);
  const [taken] = elsewhere.rows;
  if (taken) {
    throw conflict(
      `One of those entries was ticked against the statement of ${taken.day}. Reopen that one to take the tick off.`,
      { transactionId: taken.id, statementDate: taken.day },
    );
  }
  throw notFound(
    "One or more of those entries cannot be ticked here. Reload the list and try again.",
    { transactionIds: missing },
    `These entries move nothing on this account, are deleted, or are dated more than ${DAYS_AFTER_STATEMENT} days after the statement; details.transactionIds lists them. Use ids from list_reconciliation_entries.`,
  );
}

/**
 * Ticks entries, or takes the ticks off. It says which ones are ticked rather
 * than how to change that, so sending it twice leaves what sending it once did,
 * and it takes no version and leaves none behind.
 */
export async function tickReconciliationEntries(actor: Actor, id: string, input: unknown) {
  const { ticked, transactionIds, all } = reconciliationTicksSchema.parse(input);
  if (all) await expectEntries(actor, await readRecord(getDb(), actor, id));
  const named = transactionIds && sql`any(${sql.param([...new Set(transactionIds)])}::uuid[])`;
  await untilDone(actor, id, async (tx, record) => {
    assertOpen(record);
    if (ticked) {
      if (transactionIds) await assertTickable(tx, actor, record, transactionIds);
      const which = named ? sql`entries.id = ${named}` : sql`not entries.after_statement`;
      return tickSome(tx, actor, record, which);
    }
    return untickSome(tx, actor, record, named ? sql`o.transaction_id = ${named}` : sql`true`);
  });
  return describeRecord(getDb(), actor, await readRecord(getDb(), actor, id));
}

/** The two halves of a draft that a signed amount decides: which way it runs, and so which side the account is on. */
const oneSided = (accountId: string, amount: Decimal) =>
  amount.isPositive()
    ? { type: "deposit" as const, toAccountId: accountId, amount: canonicalDecimal(amount) }
    : {
        type: "withdrawal" as const,
        fromAccountId: accountId,
        amount: canonicalDecimal(amount.abs()),
      };

/**
 * The entry that makes up a difference: ordinary in every way but its marker.
 * One already here on that day for that amount is no reason to refuse it, since
 * the difference is what is left once that one is counted.
 */
async function postAdjustment(
  tx: DbTransaction,
  actor: Actor,
  accountId: string,
  date: string,
  amount: Decimal,
) {
  const created = await createTransactionWithinTx(
    tx,
    actor,
    {
      ...oneSided(accountId, amount),
      date,
      payee: ADJUSTMENT_PAYEE,
      description: null,
      adjustment: true,
    },
    "create",
    true,
  );
  const posted = await postingsOf(tx, actor, created.id);
  return { id: created.id, ...(await agreedBalanceWarnings(tx, actor, posted)) };
}

function assertSameDifference(seen: string, now: Decimal) {
  if (decimal(seen).equals(now)) return;
  throw conflict(
    "The difference has changed since you looked. Check it again before going on.",
    { difference: canonicalDecimal(now) },
    "The difference has changed since you read it, and details.difference is what it is now. Read the reconciliation again and tell the person what is unexplained before sending it.",
  );
}

/**
 * The instant it is, as the database's own clock has it, which is what postings
 * are dated by. Text, because a Date would drop what is finer than a
 * millisecond, and read by itself, because Citus refuses a volatile function in
 * an update of a distributed table.
 */
async function clockNow(tx: DbTransaction) {
  const { rows } = await tx.execute<{ at: string }>(sql`select clock_timestamp()::text as at`);
  return sql<Date>`${rows[0]!.at}::timestamptz`;
}

const notedNow = async (tx: DbTransaction) => ({ notedAt: await clockNow(tx) });
async function finishedNow(tx: DbTransaction) {
  const at = await clockNow(tx);
  return { finishedAt: at, notedAt: at };
}

const differenceOf = async (tx: DbTransaction, actor: Actor, record: ReconciliationRow) =>
  decimal((await describeRecord(tx, actor, record)).difference);

export async function finishReconciliation(actor: Actor, id: string, input: unknown) {
  const { idempotencyKey, ...request } = reconciliationFinishSchema.parse(input);
  const operation = "reconciliation.finish";
  const payload = { id, ...request };
  // Ahead of the finish rather than in it, because a mass edit may have changed
  // more of the ticked entries than one transaction touches. It says what is
  // already so, and a finish refused after it has lost nothing.
  const reading = await readRecord(getDb(), actor, id);
  if (!reading.finishedAt) {
    await expectFigures(actor, reading);
    await untilDone(
      actor,
      id,
      (tx, record) => (record.finishedAt ? Promise.resolve(0) : noteFigures(tx, actor, record)),
      { most: Infinity },
    );
  }
  let adjusted = false;
  const finished = await getDb().transaction(async (tx) => {
    await lockIdempotencyKey(tx, actor, operation, idempotencyKey);
    const existing = await getIdempotent<Reconciliation & { warnings?: string[] }>(
      tx,
      actor,
      operation,
      idempotencyKey,
      payload,
    );
    if (existing) return existing;
    const { record, account } = await heldRecord(tx, actor, id);
    assertOpen(record);
    if (record.version !== request.expectedVersion) {
      throw staleVersion({ currentVersion: record.version });
    }
    await assertUsable(tx, actor, account);
    const difference = await differenceOf(tx, actor, record);
    assertSameDifference(request.difference, difference);
    if (!difference.isZero() && !request.adjust) {
      throw validationError(
        "There is still a difference. Find it, leave this for later, or finish with an adjusting entry.",
        { difference: canonicalDecimal(difference) },
        "There is still a difference, in details.difference. Tell the person what is unexplained, and send adjust true only when they ask for an adjusting entry for it.",
      );
    }
    let adjustment: Partial<Awaited<ReturnType<typeof postAdjustment>>> = {};
    if (!difference.isZero()) {
      adjusted = true;
      adjustment = await postAdjustment(tx, actor, account.id, record.statementDate, difference);
      await tickSome(tx, actor, record, sql`entries.id = ${adjustment.id}::uuid`);
    }
    await noteFigures(tx, actor, record);
    const updated = await writeRecord(
      tx,
      actor,
      record,
      {
        ...(await finishedNow(tx)),
        openingBalance: canonicalDecimal(await openingBalanceOf(tx, actor, account.id)),
        notedBalance: record.statementBalance,
        ...(adjustment.id ? { adjustmentId: adjustment.id } : {}),
      },
      "finish",
    );
    const answer = {
      ...(await describeRecord(tx, actor, updated)),
      ...(adjustment.warnings ? { warnings: adjustment.warnings } : {}),
    };
    await setIdempotent(tx, actor, operation, idempotencyKey, payload, answer);
    return answer;
  });
  if (adjusted) countAfterCommit(undefined, () => ledgerWrites.inc({ operation: "create" }));
  return finished;
}

/** Opens a finished one again, as it was: its ticks stay, and so does an entry it posted. */
export async function reopenReconciliation(
  actor: Actor,
  id: string,
  expectedVersion: number,
  transaction?: DbTransaction,
) {
  return withTransaction(transaction, async (tx) => {
    const { record, account } = await heldRecord(tx, actor, id, expectedVersion);
    await assertUsable(tx, actor, account);
    if (record.kind === "stated") {
      throw conflict(
        "That balance was set without a statement, so there is nothing to reopen. Update the balance again instead.",
      );
    }
    if (!record.finishedAt) throw conflict("That reconciliation is open already.");
    const open = (await recordsOf(tx, actor, account.id)).find((other) => !other.finishedAt);
    if (open) {
      throw conflict(
        `A reconciliation of ${account.name} to ${open.statementDate} is open. Finish it or discard it first.`,
        { reconciliationId: open.id, statementDate: open.statementDate },
      );
    }
    const updated = await writeRecord(
      tx,
      actor,
      record,
      { finishedAt: null, notedAt: null },
      "reopen",
    );
    return describeRecord(tx, actor, updated);
  });
}

/**
 * Throws an open one away, and its ticks with it. No entry goes, not even one an
 * earlier finish posted: that is in the books, and leaves them as any entry does.
 */
export async function discardReconciliation(actor: Actor, id: string, expectedVersion: number) {
  const record = await readRecord(getDb(), actor, id);
  assertOpen(record);
  if (record.version !== expectedVersion) throw staleVersion({ currentVersion: record.version });
  await expectEntries(actor, record);
  const frozenOnly = async (tx: DbTransaction, accountId: string) =>
    assertAccountsWritable(await accountFreeze(tx, actor), [accountId]);
  await untilDone(
    actor,
    id,
    async (tx, held) => {
      await frozenOnly(tx, held.accountId);
      assertOpen(held);
      return untickSome(tx, actor, held, sql`true`);
    },
    // An archived account may have been put away with one open.
    { usable: false, most: Infinity },
  );
  return getDb().transaction(async (tx) => {
    const { record: held } = await heldRecord(tx, actor, id, expectedVersion);
    await frozenOnly(tx, held.accountId);
    assertOpen(held);
    await tx
      .delete(reconciliations)
      .where(and(eq(reconciliations.userId, actor.userId), eq(reconciliations.id, id)));
    await writeAudit(tx, actor, {
      entityType: "reconciliation",
      entityId: id,
      operation: "delete",
      before: serializeRow(held),
    });
    return { id, deleted: true as const };
  });
}

/** What the account holds at the end of a day with the books as they are, which is what a balance set now counts. */
async function heldOn(tx: DbTransaction, actor: Actor, accountId: string, date: string) {
  const { rows } = await tx.execute<{ held: string }>(sql`
    select coalesce(sum(p.amount), 0)::text as held
    from posting p
    where ${onAccount(actor, accountId)} and p.closing_account_id is null and p.date <= ${date}::date
  `);
  return decimal(rows[0]!.held);
}

/**
 * Says what an account holds, with no statement behind it, and makes the books
 * agree in the same step.
 */
export async function setStatedBalance(
  actor: Actor,
  accountId: string,
  input: unknown,
  transaction?: DbTransaction,
) {
  const { idempotencyKey, ...request } = statedBalanceSchema.parse(input);
  const operation = "account.stated_balance";
  const payload = { accountId, ...request };
  let adjusted = false;
  const answer = await withTransaction(transaction, async (tx) => {
    await lockIdempotencyKey(tx, actor, operation, idempotencyKey);
    const existing = await getIdempotent<Reconciliation & { warnings?: string[] }>(
      tx,
      actor,
      operation,
      idempotencyKey,
      payload,
    );
    if (existing) return existing;
    await lockAccountReferences(tx, actor, [accountId]);
    const account = await readOwnAccount(tx, actor, accountId);
    await assertUsable(tx, actor, account);
    const { timezone } = await getPreferences(actor, tx);
    const today = todayIn(timezone);
    const date = request.date ?? today;
    if (date > today) {
      throw validationError(
        "That day has not ended yet. Say what the account holds today, or held before.",
        [{ path: ["date"], message: "Use a date up to today" }],
      );
    }
    if (date < account.openingDate) {
      throw validationError(
        `${account.name} starts on ${account.openingDate}. Use a day from then on, or change its opening balance instead.`,
        [{ path: ["date"], message: `Use a date from ${account.openingDate} on` }],
      );
    }
    const difference = decimal(request.balance).minus(await heldOn(tx, actor, accountId, date));
    adjusted = !difference.isZero();
    const adjustment = adjusted
      ? await postAdjustment(tx, actor, accountId, date, difference)
      : undefined;
    // An account holds one balance at the end of a day. Kept, what was said of
    // it before would read as out by the correction, and putting that right
    // would undo this.
    const replaced = await tx
      .delete(reconciliations)
      .where(
        and(
          eq(reconciliations.userId, actor.userId),
          eq(reconciliations.accountId, accountId),
          eq(reconciliations.kind, "stated"),
          eq(reconciliations.statementDate, date),
        ),
      )
      .returning();
    for (const before of replaced) {
      await writeAudit(tx, actor, {
        entityType: "reconciliation",
        entityId: before.id,
        operation: "delete",
        before: serializeRow(before),
      });
    }
    const [record] = await tx
      .insert(reconciliations)
      .values({
        userId: actor.userId,
        accountId,
        kind: "stated",
        statementDate: date,
        statementBalance: canonicalDecimal(request.balance),
        ...(await finishedNow(tx)),
        adjustmentId: adjustment?.id ?? null,
      })
      .returning();
    await writeAudit(tx, actor, {
      entityType: "reconciliation",
      entityId: record!.id,
      operation: "set_balance",
      after: serializeRow(record!),
    });
    const response = {
      ...(await describeRecord(tx, actor, record!)),
      ...(adjustment?.warnings ? { warnings: adjustment.warnings } : {}),
    };
    await setIdempotent(tx, actor, operation, idempotencyKey, payload, response);
    return response;
  });
  if (adjusted) countAfterCommit(transaction, () => ledgerWrites.inc({ operation: "create" }));
  return answer;
}

/**
 * The adjusting entry a record posted, where it is still one that can be
 * corrected by its amount: in the books, on this account alone, and in one piece.
 */
async function adjustmentOf(
  tx: DbTransaction,
  actor: Actor,
  record: ReconciliationRow,
  notCounted: readonly string[],
) {
  if (!record.adjustmentId || notCounted.includes(record.adjustmentId)) return null;
  const [entry] = await tx
    .select()
    .from(transactions)
    .where(and(eq(transactions.userId, actor.userId), eq(transactions.id, record.adjustmentId)));
  if (!entry || entry.deletedAt || entry.type === "transfer") return null;
  const legs = (await legsByTransaction(tx, actor, [entry.id])).get(entry.id) ?? [];
  const draft = transactionToDraft(entry, legs);
  if (draft.type === "transfer" || draft.legs?.length) return null;
  const accountId = draft.type === "deposit" ? draft.toAccountId : draft.fromAccountId;
  if (accountId !== record.accountId) return null;
  // A stated balance counts what is dated up to its day, but for what is ruled
  // out above, and a statement what is ticked against it.
  if (record.kind === "stated") return entry.date <= record.statementDate ? { entry, draft } : null;
  const [tick] = await tx
    .select({ id: reconciliationEntries.transactionId })
    .from(reconciliationEntries)
    .where(
      and(
        eq(reconciliationEntries.userId, actor.userId),
        eq(reconciliationEntries.accountId, record.accountId),
        eq(reconciliationEntries.transactionId, entry.id),
        eq(reconciliationEntries.reconciliationId, record.id),
      ),
    );
  return tick ? { entry, draft } : null;
}

/**
 * Corrects the adjusting entry of a finished record by how far out the record
 * is, so that what was agreed holds again. Through the edit a person would make,
 * so nothing about an entry is decided a second time here.
 */
export async function alignAdjustment(actor: Actor, id: string, input: unknown) {
  const { expectedVersion, difference: seen } = reconciliationAlignSchema.parse(input);
  await expectFigures(actor, await readRecord(getDb(), actor, id));
  let opened: DbTransaction | undefined;
  type Aligned = Reconciliation & { warnings?: string[] };
  const aligned = await getDb().transaction(async (tx): Promise<Aligned> => {
    opened = tx;
    const { record, account } = await heldRecord(tx, actor, id, expectedVersion);
    await assertUsable(tx, actor, account);
    if (!record.finishedAt) {
      throw conflict("That reconciliation is open. Finish it, and the difference is settled then.");
    }
    const { bookBalance, difference: now } = await describeRecord(tx, actor, record);
    const difference = decimal(now);
    assertSameDifference(seen, difference);
    if (difference.isZero()) return describeRecord(tx, actor, record);
    const fromTicks = changedByTicks(record, bookBalance, await changesSince(tx, actor, record));
    if (!fromTicks.isZero()) {
      throw conflict(TICKS_CHANGED, {
        reconciliationId: id,
        fromTicks: canonicalDecimal(fromTicks),
      });
    }
    // Read before anything is posted, while the record still says when it was set.
    const laterEntries = (await enteredAfterSet(tx, actor, account.id)).flatMap((entry) =>
      entry.record_id === id ? [entry.transaction_id] : [],
    );
    const adjustment = await adjustmentOf(tx, actor, record, laterEntries);
    if (!adjustment && record.kind === "statement") {
      throw conflict(
        "This has no adjusting entry left to correct. Reopen it to find the difference.",
        { reconciliationId: id },
      );
    }
    let adjustmentId = record.adjustmentId;
    const { warnings } = await agreedBalanceWarnings(
      tx,
      actor,
      [
        {
          accountId: account.id,
          date: adjustment?.entry.date ?? record.statementDate,
          amount: canonicalDecimal(difference),
          transactionId: adjustment?.entry.id,
        },
      ],
      record.id,
    );
    if (adjustment) {
      const { entry, draft } = adjustment;
      const moved = draft.type === "deposit" ? draft.amount : `-${draft.amount}`;
      const amount = decimal(moved).plus(difference);
      if (amount.isZero()) {
        await setTransactionDeleted(actor, entry.id, entry.version, true, false, {}, tx);
      } else {
        const {
          fromAccountId: _from,
          toAccountId: _to,
          ...kept
        } = {
          fromAccountId: null,
          toAccountId: null,
          ...draft,
        };
        await updateTransaction(
          actor,
          entry.id,
          {
            draft: { ...kept, ...oneSided(account.id, amount) },
            expectedVersion: entry.version,
            allowDuplicate: true,
          },
          {},
          tx,
        );
      }
    } else {
      adjustmentId = (await postAdjustment(tx, actor, account.id, record.statementDate, difference))
        .id;
      countAfterCommit(tx, () => ledgerWrites.inc({ operation: "create" }));
    }
    await noteFigures(tx, actor, record);
    const updated = await writeRecord(
      tx,
      actor,
      record,
      {
        ...(await notedNow(tx)),
        adjustmentId,
        ...(record.kind === "statement"
          ? {
              openingBalance: canonicalDecimal(await openingBalanceOf(tx, actor, account.id)),
              notedBalance: record.statementBalance,
            }
          : { laterEntries }),
      },
      "align",
    );
    return { ...(await describeRecord(tx, actor, updated)), ...(warnings ? { warnings } : {}) };
  });
  if (opened) flushDeferredCounts(opened);
  // Whatever is left of what changed, which is now agreed.
  await untilDone(actor, id, (tx, record) => noteFigures(tx, actor, record), { most: Infinity });
  return aligned;
}

// ---------------------------------------------------------------------------
// Arriving with a whole ledger.
// ---------------------------------------------------------------------------

type FileReconciliation = NonNullable<
  Extract<LedgerFileAccount, { detail: "full" }>["reconciliations"]
>[number];

const sameAsFile = (actor: Actor, accountId: string, record: FileReconciliation) =>
  and(
    eq(reconciliations.userId, actor.userId),
    eq(reconciliations.accountId, accountId),
    eq(reconciliations.kind, record.kind),
    eq(reconciliations.statementDate, record.statementDate),
  );

/**
 * Brings one record of a file's, unless it is here. It keeps the instant it was
 * finished, and names its adjusting entry by the id it has in the file until
 * `settleReconciliation` finds the entry, which a later part may bring.
 */
export async function bringReconciliation(
  tx: DbTransaction,
  actor: Actor,
  accountId: string,
  record: FileReconciliation,
  auditOperation: string,
) {
  const [here] = await tx
    .select({ id: reconciliations.id })
    .from(reconciliations)
    .where(
      record.finishedAt === null
        ? or(
            sameAsFile(actor, accountId, record),
            and(
              eq(reconciliations.userId, actor.userId),
              eq(reconciliations.accountId, accountId),
              isNull(reconciliations.finishedAt),
            ),
          )
        : sameAsFile(actor, accountId, record),
    )
    .limit(1);
  if (here) return;
  const [created] = await tx
    .insert(reconciliations)
    .values({
      userId: actor.userId,
      accountId,
      kind: record.kind,
      statementDate: record.statementDate,
      statementBalance: canonicalDecimal(record.statementBalance),
      finishedAt: record.finishedAt === null ? null : new Date(record.finishedAt),
      adjustmentId: record.adjustment ?? null,
    })
    .returning();
  await writeAudit(tx, actor, {
    entityType: "reconciliation",
    entityId: created!.id,
    operation: auditOperation,
    after: serializeRow(created!),
  });
}

export type FileTick = { origin: string; account: string; day: string };

export async function tickMovedEntries(
  tx: DbTransaction,
  actor: Actor,
  ticks: readonly FileTick[],
) {
  await tx.execute(sql`
    insert into reconciliation_entry
      (user_id, account_id, transaction_id, reconciliation_id, date, amount)
    select r.user_id, r.account_id, t.id, r.id, t.date, sum(p.amount)
    from unnest(
      ${sql.param(ticks.map(({ origin }) => origin))}::uuid[],
      ${sql.param(ticks.map(({ account }) => account))}::uuid[],
      ${sql.param(ticks.map(({ day }) => day))}::date[]
    ) as ticked(origin, account_id, day)
    join ledger_transaction t
      on t.user_id = ${actor.userId} and t.import_origin = ticked.origin
    join reconciliation r
      on r.user_id = ${actor.userId} and r.account_id = ticked.account_id
      and r.kind = 'statement' and r.statement_date = ticked.day
    join posting p
      on p.user_id = ${actor.userId} and p.account_id = r.account_id
      and p.transaction_id = t.id
    group by r.user_id, r.account_id, t.id, t.date, r.id
    on conflict do nothing
  `);
}

export type FileLateEntry = { origin: string; account: string };

/** Keeps out of a balance that arrived the entries its file says came after it was set. */
export async function setAsideMovedEntries(
  tx: DbTransaction,
  actor: Actor,
  late: readonly FileLateEntry[],
) {
  await tx.execute(sql`
    with late as materialized (
      select r.id, array_agg(t.id order by t.id) as entries
      from unnest(
        ${sql.param(late.map(({ origin }) => origin))}::uuid[],
        ${sql.param(late.map(({ account }) => account))}::uuid[]
      ) as said(origin, account_id)
      join ledger_transaction t
        on t.user_id = ${actor.userId} and t.import_origin = said.origin
      join reconciliation r
        on r.user_id = ${actor.userId} and r.account_id = said.account_id
        and r.kind = 'stated' and r.statement_date = t.date and r.noted_at is null
      group by r.id
    )
    update reconciliation r
    set later_entries = coalesce(r.later_entries, '{}'::uuid[]) || late.entries
    from late
    where r.user_id = ${actor.userId} and r.id = late.id
  `);
}

/** Writes down what a record that arrived is made of, once every entry of its file is in. */
export async function settleReconciliation(
  tx: DbTransaction,
  actor: Actor,
  accountId: string,
  record: FileReconciliation,
) {
  const origin = record.adjustment ?? null;
  const [entry] = origin
    ? await tx
        .select({ id: transactions.id })
        .from(transactions)
        .where(and(eq(transactions.userId, actor.userId), eq(transactions.importOrigin, origin)))
    : [];
  const adjustmentId = entry?.id ?? null;
  const which = sameAsFile(actor, accountId, record);
  if (record.finishedAt === null) {
    if (!origin) return;
    await tx
      .update(reconciliations)
      .set({ adjustmentId })
      .where(
        and(
          eq(reconciliations.userId, actor.userId),
          which,
          eq(reconciliations.adjustmentId, origin),
        ),
      );
    return;
  }
  const [arrived] = await tx
    .select()
    .from(reconciliations)
    .where(and(which, isNotNull(reconciliations.finishedAt), isNull(reconciliations.notedAt)));
  if (!arrived) return;
  await tx
    .update(reconciliations)
    .set({
      ...(await notedNow(tx)),
      adjustmentId,
      ...(arrived.kind === "statement"
        ? {
            openingBalance: canonicalDecimal(await openingBalanceOf(tx, actor, accountId)),
            notedBalance: (await describeRecord(tx, actor, arrived)).bookBalance,
          }
        : {}),
    })
    .where(and(eq(reconciliations.userId, actor.userId), eq(reconciliations.id, arrived.id)));
}
