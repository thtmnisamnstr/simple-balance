import { sql, type SQL } from "drizzle-orm";
import type {
  Actor,
  FlowReportName,
  PostingAdjustment,
  ReportAccumulation,
  ReportBucket,
  ReportName,
} from "../../shared/domain.js";
import {
  NO_WEEKLY_COMPARISON,
  MAX_REGISTER_ENTRIES,
  MAX_REPORT_BUCKETS,
  cashAccountTypes,
  compareCurrencies,
  dateRangeSchema,
  isFlowReport,
  reportQuerySchema,
} from "../../shared/domain.js";
import { ADJUSTMENTS_LABEL } from "../../shared/adjustment.js";
import {
  addPeriods,
  CALENDAR_MONTHS,
  type MonthStarts,
  type Period,
  periodAt,
  periodOf,
  periodsFrom,
} from "../../shared/periods.js";
import { daysInMonth, todayIn } from "../../shared/recurrence-dates.js";
import { getDb } from "../db/client.js";
import { notFound, validationError } from "./errors.js";
import { assertRangeInOrder, canonicalDecimal, decimal } from "./helpers.js";
import { assertHere } from "./narrowing.js";
import { getPreferences } from "./preferences.js";
import {
  flowPostings,
  flowRow,
  type FlowScope,
  idList,
  isUnfiledRow,
  type PeriodBuckets,
  periodBuckets,
  withClause,
} from "./report-sql.js";
import { arrivedInPart } from "./transaction-legs.js";

type ReportRow = {
  key: string;
  label: string;
  kind: string | null;
  /**
   * Whether this row is a closed account.
   *
   * A balance report keeps an archived account's history, because it held what
   * it held before it closed, so without this a closed account's past reads as
   * money still in live accounts. Only the account reports can say; everything
   * grouped by category or by segment reports false.
   */
  archived: boolean;
  values: string[];
  total: string;
  /** The same columns a year before, where that was asked for. */
  previousValues?: string[];
  previousTotal?: string;
};

type CurrencyReport = {
  currency: string;
  rows: ReportRow[];
  /** Empty on the report by tag, where a column adds up to nothing true. */
  totals: string[];
  previousTotals?: string[];
};

type Bucket = { start: string; end: string };

/**
 * A column keeps the key of its period as well as the edges it is reported
 * with. A range opening mid-period reports the day it was asked for, while the
 * postings inside it are still grouped under the period, so the two have to be
 * carried separately or every cell in the first column is dropped for failing
 * to match its own bucket.
 */
type BucketWindow = Bucket & { key: string };

export type Cell = {
  bucketStart: string;
  currency: string;
  key: string;
  label: string;
  kind: string | null;
  value: string;
  archived?: boolean;
};

const PRESETS: Record<
  ReportName,
  { accumulation: ReportAccumulation; defaultBucket: ReportBucket }
> = {
  "net-worth": { accumulation: "historical", defaultBucket: "month" },
  "income-expense": { accumulation: "change", defaultBucket: "month" },
  categories: { accumulation: "change", defaultBucket: "none" },
  tags: { accumulation: "change", defaultBucket: "none" },
  "cash-flow": { accumulation: "change", defaultBucket: "month" },
  "balance-sheet": { accumulation: "historical", defaultBucket: "none" },
  "trial-balance": { accumulation: "historical", defaultBucket: "none" },
};

const SEGMENT_LABELS: Record<string, string> = {
  operating: "Earning and spending",
  investing: "Investing",
  financing: "Borrowing and repaying",
  internal: "Between your own accounts",
  exchange: "Currency exchange",
  opening: "Opening balances",
  adjustment: ADJUSTMENTS_LABEL,
  other: "Other",
};

const ZERO = "0";

const cashTypeList = () =>
  sql.join(
    cashAccountTypes.map((type) => sql`${type}`),
    sql`, `,
  );

/**
 * A posting's bucket, or null when it falls before the window.
 *
 * Collapsing everything earlier into one null-keyed group is what lets the
 * opening balance and the in-window movement come out of a single pass over the
 * postings rather than two.
 */
function bucketExpression(
  { keyOf }: PeriodBuckets,
  start: string,
  // The two table aliases this is called with, spelled out rather than typed
  // `string`. It is the one `sql.raw` in the product that is not a compile-time
  // constant, and a union is what keeps it one a caller cannot widen.
  alias: "p" | "m",
): SQL {
  const column = sql.raw(`${alias}.date`);
  return sql`case when ${column} < ${start}::date then null else ${keyOf(column)} end`;
}

/**
 * The window's own edges win over the period's. A quarterly report starting in
 * August opens on the 16th rather than on July 1st, so a partial period reads
 * as the part of it that was asked for instead of as a full quarter that fell.
 */
const clip = (periods: readonly Period[], start: string, asOf: string): BucketWindow[] =>
  periods.map((period) => ({
    key: period.key,
    start: period.start < start ? start : period.start,
    end: period.end > asOf ? asOf : period.end,
  }));

/**
 * The first day anything in these books still stands on.
 *
 * Read from what the postings came from rather than from the postings. Those are
 * append-only, so an entry dated 0201 by mistake leaves its pair in the year 201
 * for good, netting to zero, and every report over all time then needed eighteen
 * hundred years of columns and was refused.
 */
async function earliestActivityDate(userId: string, fallback: string) {
  const result = await getDb().execute(sql`
    select least(
      (select min(t.date) from ledger_transaction t
        where t.user_id = ${userId} and t.deleted_at is null),
      (select min(a.opening_date) from ledger_account a
        where a.user_id = ${userId} and a.opening_balance <> 0)
    )::text as first
  `);
  const first = result.rows[0]?.first;
  return first ? String(first) : fallback;
}

/**
 * Which accounts a balance report reads.
 *
 * No report leaves archived accounts out of the query. Archiving posts a balance
 * out to equity, so an archived account holds nothing from the day it closed and
 * needs no filtering to report zero — but it held money before that day, and
 * filtering it out took that money out of every earlier bucket too, so a monthly
 * net worth lost history it had reported correctly the day before. Excluding an
 * archived account can only mean hiding a row that is flat at zero, which is
 * decided once the whole series is known.
 *
 * The trial balance keeps every account either way, system ones included, since
 * its whole claim is that the rows total zero. The flow reports never come
 * through here — they read postings directly and drop an account whose movements
 * net to nothing — and neither does the dashboard summary, which does still
 * leave an archived account's activity out.
 */
function accountScope(report: ReportName, accountIds?: readonly string[]): SQL {
  if (accountIds) return sql`and a.system_kind is null and a.id in (${idList(accountIds)})`;
  if (report === "trial-balance") return sql``;
  return sql`and a.system_kind is null`;
}

/** A report's own arguments, settled: which days, and whose money. */
type Asked = Omit<FlowScope, "start" | "asOf"> & {
  report: ReportName;
  bucket: ReportBucket;
  monthStarts: MonthStarts;
};
type Window = { start: string; asOf: string; buckets: BucketWindow[] };

/** The columns of a range, or a refusal where there are more than a report draws. */
async function windowOf(
  { bucket, monthStarts }: Pick<Asked, "bucket" | "monthStarts">,
  start: string,
  asOf: string,
): Promise<Window> {
  const periods = await columnsOf(bucket, monthStarts, start, asOf);
  if (periods.length > MAX_REPORT_BUCKETS) {
    throw validationError(
      `That range needs more than ${MAX_REPORT_BUCKETS} ${bucket} columns, which is the most a report will draw. Ask for a coarser bucket, one column for the whole range, or a shorter range.`,
      { limit: MAX_REPORT_BUCKETS },
    );
  }
  return { start, asOf, buckets: clip(periods, start, asOf) };
}

/** The periods a range touches, and one more than a report draws where there are too many. */
async function columnsOf(
  bucket: ReportBucket,
  monthStarts: MonthStarts,
  start: string,
  asOf: string,
): Promise<Period[]> {
  if (bucket !== "none" && bucket !== "week" && monthStarts.length > 0) {
    const first = periodOf(monthStarts, bucket, start).key;
    const last = periodOf(monthStarts, bucket, asOf).key;
    const furthest = addPeriods(bucket, first, MAX_REPORT_BUCKETS);
    return periodsFrom(monthStarts, bucket, first, last < furthest ? last : furthest);
  }
  const { grid } = periodBuckets(monthStarts, bucket, start, asOf);
  const { rows } = await getDb().execute(sql`${grid} limit ${MAX_REPORT_BUCKETS + 1}`);
  return rows.map((row) => ({
    key: String(row.bucket_start),
    start: String(row.bucket_start),
    end: String(row.period_end),
  }));
}

/**
 * The same day a year before. One that ends its month stays the end of it, or
 * February in a leap year would be set beside twenty-eight of its days.
 */
export function yearBefore(day: string, closes = false): string {
  const [year, month, date] = day.split("-").map(Number) as [number, number, number];
  const before = Math.max(1, year - 1);
  const last = daysInMonth(before, month);
  const atEnd = closes && date === daysInMonth(year, month);
  const same = atEnd ? last : Math.min(date, last);
  return `${String(before).padStart(4, "0")}${day.slice(4, 8)}${String(same).padStart(2, "0")}`;
}

/**
 * The same day a year before, for somebody whose months start on a day of their
 * own: in the month of the year before that has the same name.
 *
 * Columns are set side by side in order, so the first and last of them have to
 * be the same months in both years. In the year after somebody chose a day they
 * are not the same dates, and a month that began on 25 January is set beside
 * one that began on 1 February.
 */
function monthsYearBefore(monthStarts: MonthStarts, day: string, closes = false): string {
  const month = periodOf(monthStarts, "month", day);
  const before = periodAt(monthStarts, "month", addPeriods("month", month.key, -12));
  if (day === (closes ? month.end : month.start)) return closes ? before.end : before.start;
  const same = yearBefore(day, closes);
  if (same < before.start) return before.start;
  return same > before.end ? before.end : same;
}

/**
 * The days a report covers: what was asked for, never past today where the
 * person is, and from the first entry where no start was given.
 *
 * An unbounded start is the beginning of this ledger, not the beginning of the
 * calendar. Left at 0001-01-01 a monthly series would run to twenty-four
 * thousand columns before reaching anything anybody posted.
 */
export async function daysAsked(actor: Actor, range: { start?: string; end?: string }) {
  assertRangeInOrder(range);
  const { timezone, defaultCurrency, monthStarts } = await getPreferences(actor);
  const today = todayIn(timezone);
  const requestedEnd = range.end ?? "9999-12-31";
  const asOf = requestedEnd < today ? requestedEnd : today;
  const start = range.start ?? (await earliestActivityDate(actor.userId, asOf));
  return { start, asOf, defaultCurrency, monthStarts };
}

export async function getReport(actor: Actor, input: unknown, includeArchived = false) {
  const query = reportQuerySchema.parse(input);
  const preset = PRESETS[query.report];
  const bucket = query.bucket ?? preset.defaultBucket;
  if (query.tagIds && !isFlowReport(query.report)) {
    throw validationError(
      "This report is about what accounts hold, and a tag is on an entry. Choose income and expenses, categories or tags to narrow by one.",
      { report: query.report },
    );
  }
  if (query.compare && bucket === "week") {
    throw validationError(NO_WEEKLY_COMPARISON, { bucket });
  }
  const { start, asOf, defaultCurrency, monthStarts } = await daysAsked(actor, query);
  await assertHere(getDb(), actor, query);

  const described = {
    report: query.report,
    range: { start: query.start ?? null, end: query.end ?? null },
    asOf,
    bucket,
    accumulation: preset.accumulation,
    includesArchived: includeArchived,
  };
  // A range that begins after today has not happened. Clamping its start down
  // to today instead would report today's figures under next month's heading.
  if (start > asOf) return { ...described, buckets: [], currencies: [] };

  const asked: Asked = {
    userId: actor.userId,
    report: query.report,
    bucket,
    monthStarts,
    includeArchived,
    ...(query.accountIds ? { accountIds: query.accountIds } : {}),
    ...(query.tagIds ? { tagIds: query.tagIds } : {}),
  };
  const window = await windowOf(asked, start, asOf);
  const cells = await cellsOf(asked, window);
  // A column for the whole range is two dates whichever day a month starts on.
  const before = (day: string, closes = false) =>
    bucket === "none" || monthStarts.length === 0
      ? yearBefore(day, closes)
      : monthsYearBefore(monthStarts, day, closes);
  const earlier = query.compare ? await windowOf(asked, before(start), before(asOf, true)) : null;
  const earlierCells = earlier ? await cellsOf(asked, earlier) : [];
  // Named apart over both years at once, or a category that was refunded in one
  // of them would be two differently named rows that are one.
  const named = isBreakdown(query.report)
    ? qualifyRepeatedLabels([...cells, ...earlierCells])
    : [...cells, ...earlierCells];
  const currencies = assemble(
    { cells: named.slice(0, cells.length), buckets: window.buckets },
    earlier && { cells: named.slice(cells.length), buckets: earlier.buckets },
    {
      accumulation: preset.accumulation,
      hideClosedRows:
        !includeArchived &&
        preset.accumulation === "historical" &&
        query.report !== "trial-balance",
      totaled: query.report !== "tags",
    },
  );

  const edges = ({ buckets }: Window) =>
    buckets.map(({ start: from, end }) => ({ start: from, end }));
  return {
    ...described,
    buckets: edges(window),
    ...(earlier ? { previousBuckets: edges(earlier) } : {}),
    // `assemble` sorts by code so its output does not depend on who asked.
    // The person's own currency leading is presentation, decided here and by
    // the same rule the Overview uses.
    currencies: (isBreakdown(query.report) ? currencies.map(rankRows) : currencies)
      .slice()
      .sort((left, right) => compareCurrencies(defaultCurrency)(left.currency, right.currency)),
  };
}

const isBreakdown = (report: ReportName) => report === "categories" || report === "tags";

function cellsOf(asked: Asked, window: Window): Promise<Cell[]> {
  if (asked.report === "cash-flow") return cashFlowCells(asked, window);
  return isFlowReport(asked.report)
    ? flowCells(asked, asked.report, window)
    : balanceCells(asked, window);
}

/**
 * The same ranking the dashboard's spending list uses: biggest first, with the
 * unfiled share last whatever it comes to. It is not a category anybody chose,
 * so ranking it against the ones they did puts work-still-to-do at the top of a
 * list meant to answer where the money went.
 */
function rankRows(currency: CurrencyReport): CurrencyReport {
  const larger = (left = ZERO, right = ZERO) =>
    decimal(right).abs().comparedTo(decimal(left).abs());
  return {
    ...currency,
    rows: [...currency.rows].sort((left, right) => {
      const unfiled = isUnfiledRow(left.key);
      if (unfiled !== isUnfiledRow(right.key)) return unfiled ? 1 : -1;
      return (
        larger(left.total, right.total) ||
        larger(left.previousTotal, right.previousTotal) ||
        left.label.localeCompare(right.label)
      );
    }),
  };
}

/**
 * The statement, apart from running it, so a test can plan the SQL that ships.
 *
 * Every plan assertion here used to `explain` a copy of this query retyped
 * inside the test, and the copies had drifted: one still filtered archived
 * accounts this no longer filters, and another lacked the bound that makes the
 * cash-flow counterpart lookup cheap. A test that plans a paraphrase reports on
 * the paraphrase.
 */
export function balanceStatement(
  userId: string,
  report: ReportName,
  bucket: ReportBucket,
  start: string,
  asOf: string,
  accountIds?: readonly string[],
  monthStarts: MonthStarts = CALENDAR_MONTHS,
): SQL {
  const buckets = periodBuckets(monthStarts, bucket, start, asOf);
  return sql`
    with accounts as (
      select
        a.id,
        a.name,
        a.type::text as type,
        a.currency,
        a.system_kind,
        a.archived_at is not null as archived
      from ledger_account a
      where a.user_id = ${userId}
        ${accountScope(report, accountIds)}
    ),
    changes as (
      select
        ${bucketExpression(buckets, start, "p")} as bucket,
        p.account_id,
        sum(p.amount) as amount
      from posting p
      join accounts acc on acc.id = p.account_id
      where p.user_id = ${userId}
        and p.date <= ${asOf}::date
      group by 1, 2
    ),
    grid as (${buckets.grid})
    select
      g.bucket_start,
      acc.id,
      acc.name,
      acc.type,
      acc.currency,
      acc.system_kind::text as system_kind,
      acc.archived,
      (coalesce(o.amount, 0) + sum(coalesce(ch.amount, 0)) over (
        partition by acc.id order by g.bucket_start
        rows between unbounded preceding and current row
      ))::text as value
    from grid g
    cross join accounts acc
    left join changes ch on ch.bucket = g.bucket_start and ch.account_id = acc.id
    left join changes o on o.bucket is null and o.account_id = acc.id
    order by acc.currency, lower(acc.name), g.bucket_start
  `;
}

const ELSEWHERE = { key: "transfers", label: "Transfers with other accounts" };

/**
 * The trial balance of some of the accounts.
 *
 * A counter-account belongs to nobody's account in particular, so each of its
 * postings is counted with the account on the other side of it: in the same
 * entry and currency for one made by an entry, and by the account it names for
 * the pair that opens or closes one. That leaves a transfer to an account that
 * was not chosen, whose other half is a real account rather than a counter one.
 * It is a row of its own, so what is chosen still totals zero, and one that
 * comes to nothing once every account is counted, because each side of the
 * transfer sees the other.
 *
 * A split's other sides are its parts, and all of them are counted with the
 * account it is on. An account that only a part reached is on the other side of
 * that part and of nothing else, so what is elsewhere is the same money again
 * and the interest beside it is not this account's.
 */
function chosenTrialBalanceStatement(
  userId: string,
  bucket: ReportBucket,
  start: string,
  asOf: string,
  accountIds: readonly string[],
  monthStarts: MonthStarts,
): SQL {
  const chosen = idList(accountIds);
  const buckets = periodBuckets(monthStarts, bucket, start, asOf);
  return sql`
    with sides as (
      select distinct held.transaction_id, held.currency
      from (
        select p.transaction_id, p.currency, p.account_id
        from posting p
        where p.user_id = ${userId}
          and p.transaction_id is not null
          and p.leg_id is null
          and p.account_id in (${chosen})
        group by 1, 2, 3
        having sum(p.amount) <> 0
      ) held
    ),
    moved as (
      select
        ${bucketExpression(buckets, start, "p")} as bucket,
        case when a.system_kind is not null or a.id in (${chosen}) then a.id end as account_id,
        p.currency,
        sum(p.amount) as amount
      from posting p
      join ledger_account a on a.user_id = p.user_id and a.id = p.account_id
      left join sides s on s.transaction_id = p.transaction_id and s.currency = p.currency
      where p.user_id = ${userId}
        and p.date <= ${asOf}::date
        and (
          a.id in (${chosen})
          or s.transaction_id is not null
          or p.opening_account_id in (${chosen})
          or p.closing_account_id in (${chosen})
        )
      group by 1, 2, 3
      union all
      select ${bucketExpression(buckets, start, "p")}, null, p.currency, -sum(p.amount)
      from posting p
      left join sides s on s.transaction_id = p.transaction_id and s.currency = p.currency
      where p.user_id = ${userId}
        and p.date <= ${asOf}::date
        and p.leg_id is not null
        and p.account_id in (${chosen})
        and s.transaction_id is null
      group by 1, 3
    ),
    changes as (
      select m.bucket, m.account_id, m.currency, sum(m.amount) as amount
      from moved m
      group by 1, 2, 3
    ),
    listed as (
      select a.id, a.currency
      from ledger_account a
      where a.user_id = ${userId} and a.id in (${chosen})
      union
      select ch.account_id, ch.currency from changes ch
    ),
    grid as (${buckets.grid})
    select
      g.bucket_start,
      l.id,
      a.name,
      a.type::text as type,
      l.currency,
      a.system_kind::text as system_kind,
      a.archived_at is not null as archived,
      (coalesce(o.amount, 0) + sum(coalesce(ch.amount, 0)) over (
        partition by l.id, l.currency order by g.bucket_start
        rows between unbounded preceding and current row
      ))::text as value
    from grid g
    cross join listed l
    left join ledger_account a on a.user_id = ${userId} and a.id = l.id
    left join changes ch
      on ch.bucket = g.bucket_start
      and ch.account_id is not distinct from l.id
      and ch.currency = l.currency
    left join changes o
      on o.bucket is null
      and o.account_id is not distinct from l.id
      and o.currency = l.currency
    order by l.currency, lower(a.name) nulls last, g.bucket_start
  `;
}

/**
 * Balances at the end of each bucket, accumulated with a window function over a
 * single pass of the postings.
 *
 * Asking the database for a balance as of each bucket's end instead costs one
 * correlated aggregate per column, which on five years of monthly buckets is
 * fifty times slower and gets worse as the series lengthens.
 */
async function balanceCells(
  { userId, report, bucket, accountIds, monthStarts }: Asked,
  { start, asOf }: Window,
): Promise<Cell[]> {
  const chosen = report === "trial-balance" ? accountIds : undefined;
  const result = await getDb().execute(
    chosen
      ? chosenTrialBalanceStatement(userId, bucket, start, asOf, chosen, monthStarts)
      : balanceStatement(userId, report, bucket, start, asOf, accountIds, monthStarts),
  );

  return result.rows.map((row) => ({
    bucketStart: String(row.bucket_start),
    currency: String(row.currency),
    key: row.id ? String(row.id) : ELSEWHERE.key,
    label: row.id ? String(row.name) : ELSEWHERE.label,
    kind: row.id
      ? row.system_kind
        ? `system:${String(row.system_kind)}`
        : String(row.type)
      : ELSEWHERE.key,
    value: String(row.value),
    archived: row.archived === true,
  }));
}

async function flowCells(
  { bucket, monthStarts, ...scope }: Asked,
  report: FlowReportName,
  { start, asOf }: Window,
): Promise<Cell[]> {
  const flow = flowPostings(report, { ...scope, start, asOf });
  const buckets = periodBuckets(monthStarts, bucket, start, asOf);
  const result = await getDb().execute(sql`
    ${withClause(...flow.ctes)}
    select
      ${bucketExpression(buckets, start, "p")} as bucket,
      p.currency,
      ${flow.kind} as kind,
      ${flow.subject.id} as subject_id,
      ${flow.subject.name} as subject_name,
      ${flow.value}::text as value
    ${flow.from}
    group by 1, 2, a.system_kind, 4, 5
    having sum(p.amount) <> 0
    order by p.currency, 1
  `);

  return result.rows.map((row) => {
    const kind = String(row.kind);
    return {
      bucketStart: String(row.bucket),
      currency: String(row.currency),
      ...flowRow(report, kind, { id: row.subject_id, name: row.subject_name }),
      kind,
      value: String(row.value),
    };
  });
}

/**
 * Name apart two rows that arrived with one name.
 *
 * A category set to cover both sides — a refund filed where the spending was
 * filed — is two rows in this report, correctly, one under income and one under
 * expense. Uncategorized always spans both. They come back carrying the same
 * label, so the table and the chart legend would show that label twice and say
 * nothing about which is which. Only a name that genuinely spans more than one
 * row is qualified; every ordinary row reads as the person named it.
 */
export function qualifyRepeatedLabels(cells: Cell[]): Cell[] {
  const keysPerLabel = new Map<string, Set<string>>();
  for (const cell of cells) {
    if (!keysPerLabel.has(cell.label)) keysPerLabel.set(cell.label, new Set());
    keysPerLabel.get(cell.label)!.add(cell.key);
  }
  return cells.map((cell) =>
    (keysPerLabel.get(cell.label)?.size ?? 0) > 1
      ? { ...cell, label: `${cell.label} (${cell.kind})` }
      : cell,
  );
}

/** The cash-flow statement, apart from running it. Same reason as above. */
export function cashFlowStatement(
  userId: string,
  bucket: ReportBucket,
  start: string,
  asOf: string,
  includeArchived: boolean,
  accountIds?: readonly string[],
  monthStarts: MonthStarts = CALENDAR_MONTHS,
): SQL {
  const buckets = periodBuckets(monthStarts, bucket, start, asOf);
  return sql`
    with cash as (
      select a.id
      from ledger_account a
      where a.user_id = ${userId}
        and a.system_kind is null
        and a.type in (${cashTypeList()})
        and (${includeArchived} or a.archived_at is null)
        ${accountIds ? sql`and a.id in (${idList(accountIds)})` : sql.empty()}
    ),
    moves as (
      select
        p.transaction_id,
        bool_or(p.opening_account_id is not null) as is_opening,
        p.date,
        p.currency,
        p.account_id,
        p.leg_id is not null as is_part,
        sum(p.amount) as amount
      from posting p
      join cash on cash.id = p.account_id
      where p.user_id = ${userId}
        and p.closing_account_id is null
        and p.date between ${start}::date and ${asOf}::date
      group by p.transaction_id, p.date, p.currency, p.account_id, p.leg_id is not null
      having sum(p.amount) <> 0
    ),
    -- Declared after the movements so it can be bounded by them: a one-month
    -- cash flow was reading every posting in the ledger to find counterparts for
    -- a few dozen transactions, which cost ten times what the other five
    -- reports do.
    --
    -- Bounded by transaction, deliberately not by date. The netting guard has to
    -- see every posting of a transaction to tell a corrected one from a real
    -- movement, and a correction can be posted in a later month than the
    -- original, so narrowing this by date would start double-counting.
    --
    -- The parts of a split are the exception, because each is worth its own
    -- amount and not the movement's. What an entry holds on one day settles to
    -- zero on that day, so its parts there come to what its account moved then.
    sides as (
      select p.transaction_id, p.currency, p.account_id, a.system_kind, a.type,
        p.leg_id is not null as is_part,
        case when p.leg_id is not null then p.date end as date,
        sum(p.amount) as amount
      from posting p
      join ledger_account a on a.user_id = p.user_id and a.id = p.account_id
      where p.user_id = ${userId}
        and p.transaction_id is not null
        and p.transaction_id in (select m.transaction_id from moves m)
      group by 1, 2, 3, a.system_kind, a.type, 6, 7
      having sum(p.amount) <> 0
    )
    select
      ${bucketExpression(buckets, start, "m")} as bucket,
      m.currency,
      case
        -- The equity half of an opening pair is joined by the account it opens
        -- rather than by a transaction, so it has no counterpart to look up.
        when m.is_opening then 'opening'
        when s.system_kind in ('income', 'expense') then 'operating'
        when s.system_kind = 'exchange' then 'exchange'
        when s.system_kind = 'equity' then 'opening'
        when s.system_kind = 'adjustment' then 'adjustment'
        when s.type in ('investment', 'crypto_wallet', 'other_asset') then 'investing'
        when s.type in ('loan', 'credit_card', 'other_liability') then 'financing'
        when s.type in (${cashTypeList()}) then 'internal'
        else 'other'
      end as segment,
      sum(case when s.is_part then -s.amount else m.amount end)::text as value
    from moves m
    left join sides s
      on s.transaction_id = m.transaction_id
      and s.currency = m.currency
      and s.account_id <> m.account_id
      and (not s.is_part or (not m.is_part and s.date = m.date))
    group by 1, 2, 3
    order by m.currency, 1
  `;
}

/**
 * Where the money in the spendable accounts came from and went to, by the class
 * of the account on the far side of each transaction.
 *
 * `sides` reduces a transaction to its distinct accounts per currency. The far
 * side of a split is each account its parts reached, for what they put there: a
 * receipt split three ways presents one counter-account, and a loan payment
 * presents the loan for the principal and expense for the interest. The far side
 * of a part is the account the split is on. Matching on currency is what makes a
 * conversion resolve to the exchange account in the moving side's own currency
 * instead of to all three of its other legs.
 *
 * Closing postings are left out because archiving is not a payment: counted as
 * movement, closing an account would report its whole balance as money spent on
 * the day it was closed.
 */
async function cashFlowCells(
  { userId, bucket, includeArchived, accountIds, monthStarts }: Asked,
  { start, asOf }: Window,
): Promise<Cell[]> {
  const result = await getDb().execute(
    cashFlowStatement(userId, bucket, start, asOf, includeArchived, accountIds, monthStarts),
  );

  return result.rows.map((row) => ({
    bucketStart: String(row.bucket),
    currency: String(row.currency),
    key: String(row.segment),
    label: SEGMENT_LABELS[String(row.segment)] ?? String(row.segment),
    kind: String(row.segment),
    value: String(row.value),
  }));
}

/**
 * What each later posting did to the thing it is about, by that thing and when
 * it was written. What an entry, an opening or a closing put on this account
 * the first time has no key here.
 *
 * Postings are never edited, so an entry put right is two or three rows, and
 * under one label a row that is on no statement could not be told from one that
 * is. Nothing stores which is which. It is worked out from what the entry held
 * before and after each write, on every account the write touched: this account
 * alone would call an entry moved to another account a deleted one.
 *
 * Writes are told apart by `created_at`, which is one instant for every posting
 * of one insert. Up to 0.2.2 it was the transaction's own clock, and an entry a
 * Simple Balance file brought in deleted was written and voided in one of them,
 * so that is told by itself, in `bornVoid`: which of its postings undoes the
 * other is for whoever reads the postings to say.
 */
async function registerAdjustments(
  actor: Actor,
  id: string,
  { start, asOf }: { readonly start: string; readonly asOf: string },
): Promise<{ adjustments: Map<string, PostingAdjustment>; bornVoid: Set<string> }> {
  const written = await getDb().execute(sql`
    select w.about, w.account_id, w.written, w.amount::text as amount
    from (
      select
        p.transaction_id::text as about,
        p.account_id,
        p.created_at::text as written,
        p.created_at,
        sum(p.amount) as amount,
        min(p.created_at) over (partition by p.transaction_id) as first_written,
        max(p.created_at) over (partition by p.transaction_id) as last_written
      from posting p
      where p.user_id = ${actor.userId}
        and p.transaction_id in (
          select here.transaction_id from posting here
          where here.user_id = ${actor.userId}
            and here.account_id = ${id}::uuid
            and here.transaction_id is not null
            and here.date between ${start}::date and ${asOf}::date
        )
      group by p.transaction_id, p.account_id, p.created_at
      union all
      select
        case when p.opening_account_id is null then 'closing' else 'opening' end as about,
        p.account_id,
        p.created_at::text as written,
        p.created_at,
        sum(p.amount) as amount,
        null as first_written,
        null as last_written
      from posting p
      where p.user_id = ${actor.userId}
        and p.account_id = ${id}::uuid
        and p.transaction_id is null
      group by 1, p.account_id, p.created_at
    ) w
    -- Most entries were written once and have nothing to say.
    where w.first_written is distinct from w.last_written or w.first_written is null
      or w.amount = 0
    order by w.about, w.created_at
  `);

  const writes = new Map<string, Map<string, { account: string; amount: string }[]>>();
  for (const row of written.rows) {
    const about = String(row.about);
    const byTime = writes.get(about) ?? new Map<string, { account: string; amount: string }[]>();
    writes.set(about, byTime);
    const at = String(row.written);
    byTime.set(at, [
      ...(byTime.get(at) ?? []),
      { account: String(row.account_id), amount: String(row.amount) },
    ]);
  }

  const adjustments = new Map<string, PostingAdjustment>();
  const bornVoid = new Set<string>();
  for (const [about, byTime] of writes) {
    const held = new Map<string, ReturnType<typeof decimal>>();
    for (const [at, moved] of byTime) {
      const first = !held.has(id);
      const fromNothing = moved.every(({ account }) => held.get(account)?.isZero() ?? true);
      for (const { account, amount } of moved) {
        held.set(account, (held.get(account) ?? decimal(ZERO)).plus(amount));
      }
      const toNothing = moved.every(({ account }) => held.get(account)!.isZero());
      if (first) {
        const here = moved.find(({ account }) => account === id);
        if (here && decimal(here.amount).isZero()) bornVoid.add(`${about} ${at}`);
        continue;
      }
      const adjustment =
        about === "opening"
          ? "correction"
          : toNothing
            ? "reversal"
            : !fromNothing
              ? "correction"
              : // Archived again, which is a closing like the first one.
                about === "closing"
                ? null
                : "restore";
      if (adjustment) adjustments.set(`${about} ${at}`, adjustment);
    }
  }
  return { adjustments, bornVoid };
}

/**
 * One account's postings with the balance before and after each of them.
 *
 * The running total is ordered by `(date, created_at, id)` rather than by date
 * alone. Two postings can share a day, and `id` is a random uuid, so ordering
 * on it alone is a coin flip: a correction's reversal could be listed before
 * the posting it reverses, walking the balance through a figure the account
 * never held. Writing order settles it. An entry 0.2.2 brought in deleted was
 * written and reversed at one instant, so the posting going the entry's own way
 * comes first, and the uuid only breaks a remaining tie so the answer stays
 * stable between two calls.
 *
 * Opening postings come before the rest of their day, in writing order among
 * themselves. One written when somebody put the opening balance right a year on
 * is still where the account began, and left where writing order puts it, it
 * made every balance above it on that day wrong by the correction.
 *
 * Closing postings stay in. They are what an archived account's register ends
 * on, and leaving them out would show it still holding money it has already
 * posted out to equity.
 *
 * `maxEntries` is the transport's: the route lists up to `MAX_REGISTER_ENTRIES`
 * and the MCP tool `MCP_REGISTER_MAX_ENTRIES`, because a tool reply lands in a
 * model's context whole. Over it the range is refused rather than cut, since a
 * register missing its tail closes on the wrong balance.
 */
export async function getAccountRegister(
  actor: Actor,
  id: string,
  input: unknown,
  maxEntries: number = MAX_REGISTER_ENTRIES,
) {
  const range = dateRangeSchema.parse(input);
  assertRangeInOrder(range);

  const { timezone } = await getPreferences(actor);
  const today = todayIn(timezone);
  const requestedEnd = range.end ?? "9999-12-31";
  const asOf = requestedEnd < today ? requestedEnd : today;
  const hasStart = Boolean(range.start);
  const start = range.start ?? "0001-01-01";

  const account = await getDb().execute(sql`
    select a.id, a.name, a.type::text as type, a.currency, a.archived_at
    from ledger_account a
    where a.id = ${id}::uuid
      and a.user_id = ${actor.userId}
      and a.system_kind is null
  `);
  const details = account.rows[0];
  if (!details) throw notFound("Account not found");

  // Bounded by asOf as well as by start. For any window opening on or before
  // today `p.date < start` already excludes the future, but a window that opens
  // after today has no such bound, and the opening balance then counted postings
  // dated beyond the day it is reported as of.
  const opening = await getDb().execute(sql`
    select coalesce(sum(p.amount) filter (
      where ${hasStart} and p.date < ${start}::date
    ), 0)::text as opening
    from posting p
    where p.user_id = ${actor.userId}
      and p.account_id = ${id}::uuid
      and p.date <= ${asOf}::date
  `);
  const openingBalance = canonicalDecimal(String(opening.rows[0]?.opening ?? ZERO));

  const counted = await getDb().execute(sql`
    select count(*)::int as entries
    from posting p
    where p.user_id = ${actor.userId}
      and p.account_id = ${id}::uuid
      and p.date <= ${asOf}::date
      and (${!hasStart} or p.date >= ${start}::date)
  `);
  const total = Number(counted.rows[0]?.entries ?? 0);
  if (total > maxEntries) {
    throw validationError(
      `That range holds ${total} postings, and ${maxEntries} is the most a register will list. Ask for a shorter range.`,
      { limit: maxEntries, postingCount: total },
    );
  }

  const undoes = sql`(
    case
      when e.source_account_id = p.account_id then p.amount > 0
      when e.destination_account_id = p.account_id then p.amount < 0
      when part.id is not null then p.amount * ${arrivedInPart(sql`e`, sql`part`)} < 0
      else false
    end
  )`;
  const inOrder = sql`p.date, p.opening_account_id is null, p.created_at, ${undoes}, p.id`;
  const entries = await getDb().execute(sql`
    select
      p.id,
      p.date::text as date,
      p.transaction_id,
      p.opening_account_id,
      p.closing_account_id,
      p.created_at::text as written,
      ${undoes} as undoes,
      e.payee,
      p.amount::text as amount,
      (sum(p.amount) over (
        order by ${inOrder}
        rows between unbounded preceding and current row
      ))::text as running
    from posting p
    left join ledger_transaction e
      on e.user_id = p.user_id and e.id = p.transaction_id
    left join transaction_leg part
      on part.user_id = p.user_id and part.id = p.leg_id
    where p.user_id = ${actor.userId}
      and p.account_id = ${id}::uuid
      and p.date <= ${asOf}::date
      and (${!hasStart} or p.date >= ${start}::date)
    order by ${inOrder}
  `);
  const { adjustments, bornVoid } = await registerAdjustments(actor, id, { start, asOf });

  const rows = entries.rows.map((row) => {
    const after = canonicalDecimal(decimal(openingBalance).plus(String(row.running)));
    const amount = canonicalDecimal(String(row.amount));
    const origin = row.opening_account_id
      ? "opening"
      : row.closing_account_id
        ? "closing"
        : "transaction";
    const write = `${row.transaction_id ?? origin} ${row.written}`;
    const adjustment =
      bornVoid.has(write) && row.undoes === true ? "reversal" : adjustments.get(write);
    return {
      postingId: String(row.id),
      transactionId: row.transaction_id ? String(row.transaction_id) : null,
      date: String(row.date),
      payee: row.payee === null ? null : String(row.payee),
      amount,
      balanceBefore: canonicalDecimal(decimal(after).minus(amount)),
      balanceAfter: after,
      origin,
      // Left out rather than null on the postings that are not one, which is
      // nearly all of them: a tool reply carries two hundred.
      ...(adjustment ? { adjustment } : {}),
    };
  });

  return {
    accountId: String(details.id),
    accountName: String(details.name),
    type: String(details.type),
    currency: String(details.currency),
    archivedAt: details.archived_at ? new Date(String(details.archived_at)).toISOString() : null,
    range: { start: range.start ?? null, end: range.end ?? null },
    asOf,
    openingBalance,
    closingBalance: rows.length ? rows[rows.length - 1]!.balanceAfter : openingBalance,
    entries: rows,
  };
}

type Series = { cells: readonly Cell[]; buckets: readonly BucketWindow[] };

/**
 * Cells into a dense matrix. A bucket a row has no cell for is a zero rather
 * than a gap, so a quiet month keeps its column and the series does not
 * silently compress time.
 *
 * A row's total depends on what its values are. Movements add up; balances do
 * not, and adding six months of them reports six times the money. So a
 * historical row totals the balance it closes on.
 *
 * The year before fills the same rows, so what was spent on only one side is
 * still a row, at zero on the other.
 */
function assemble(
  series: Series,
  before: Series | null,
  {
    accumulation,
    hideClosedRows,
    totaled,
  }: { accumulation: ReportAccumulation; hideClosedRows: boolean; totaled: boolean },
): CurrencyReport[] {
  type Filled = Omit<ReportRow, "total" | "previousTotal"> & { previousValues: string[] };
  const byCurrency = new Map<string, Map<string, Filled>>();

  const fill = (side: "values" | "previousValues", { cells, buckets }: Series) => {
    const index = new Map(buckets.map((bucket, position) => [bucket.key, position]));
    for (const cell of cells) {
      const position = index.get(cell.bucketStart);
      if (position === undefined) continue;
      if (!byCurrency.has(cell.currency)) byCurrency.set(cell.currency, new Map());
      const rows = byCurrency.get(cell.currency)!;
      if (!rows.has(cell.key)) {
        rows.set(cell.key, {
          key: cell.key,
          label: cell.label,
          kind: cell.kind,
          archived: cell.archived === true,
          values: series.buckets.map(() => ZERO),
          previousValues: (before?.buckets ?? []).map(() => ZERO),
        });
      }
      const values = rows.get(cell.key)![side];
      values[position] = canonicalDecimal(decimal(values[position] ?? ZERO).plus(cell.value));
    }
  };
  fill("values", series);
  if (before) fill("previousValues", before);

  const sum = (values: readonly string[]) =>
    canonicalDecimal(values.reduce((total, value) => total.plus(value), decimal(ZERO)));
  const totalOf = (values: readonly string[]) =>
    accumulation === "historical" ? canonicalDecimal(values.at(-1) ?? ZERO) : sum(values);
  const columns = (list: readonly (readonly string[])[], count: number) =>
    totaled
      ? Array.from({ length: count }, (_, position) =>
          sum(list.map((values) => values[position] ?? ZERO)),
        )
      : [];

  return (
    [...byCurrency.entries()]
      .map(([currency, rows]) => {
        const list = [...rows.values()]
          // An account closed before the window opened has nothing to show for
          // itself, and only that case is a row worth hiding: an account still in
          // use can sit at zero for a whole year and still belongs on the page.
          .filter(
            (row) =>
              !hideClosedRows ||
              !row.archived ||
              [...row.values, ...row.previousValues].some((value) => !decimal(value).isZero()),
          );
        return {
          currency,
          rows: list.map(({ previousValues, ...row }) => ({
            ...row,
            total: totalOf(row.values),
            ...(before ? { previousValues, previousTotal: totalOf(previousValues) } : {}),
          })),
          totals: columns(
            list.map((row) => row.values),
            series.buckets.length,
          ),
          ...(before
            ? {
                previousTotals: columns(
                  list.map((row) => row.previousValues),
                  before.buckets.length,
                ),
              }
            : {}),
        };
      })
      // A currency whose only accounts are closed contributes nothing to show, and
      // an entry with no rows is worse than no entry: the page draws its heading,
      // an empty chart and a footer reading zero, and the empty state that would
      // have said there is nothing to report cannot fire while a currency exists.
      .filter((entry) => entry.rows.length > 0)
      .sort((left, right) => left.currency.localeCompare(right.currency))
  );
}
