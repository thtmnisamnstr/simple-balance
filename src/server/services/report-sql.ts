import { sql, type SQL } from "drizzle-orm";
import type { FlowReportName, ReportBucket } from "../../shared/domain.js";
import { addPeriods, type MonthStarts, periodAt, periodsCovering } from "../../shared/periods.js";

export const idList = (ids: readonly string[]) =>
  sql.join(
    ids.map((id) => sql`${id}::uuid`),
    sql`, `,
  );

/**
 * Entries that are still on an archived account.
 *
 * Membership is decided by what the postings on an archived account still sum
 * to, never by whether a row is present. A correction that moved an entry on to
 * a live account leaves its old postings behind netting to zero, and matching
 * those drops the entry from the figures for good.
 *
 * The account the entry is on, whose postings name no part of it, and not one a
 * part of it reached. Interest paid out of a checking account still in use is
 * still what was spent once the loan is paid off and archived.
 */
export function archivedEntriesCte(userId: string): SQL {
  return sql`
    archived_entries as (
      select transaction_id
      from (
        select sibling.transaction_id, sibling.account_id
        from posting sibling
        join ledger_account side
          on side.user_id = sibling.user_id
          and side.id = sibling.account_id
        where sibling.user_id = ${userId}
          and sibling.transaction_id is not null
          and sibling.leg_id is null
          and side.system_kind is null
          and side.archived_at is not null
        group by 1, 2
        having sum(sibling.amount) <> 0
      ) touched
      group by transaction_id
    )
  `;
}

/**
 * The exclusion as three fragments that only make sense together: the filter
 * without the join is a reference to a table that is not in the query, and the
 * join without the cte is a reference to one that does not exist. The driving
 * postings must be aliased `p`.
 */
export function archivedExclusion(userId: string, includeArchived: boolean) {
  if (includeArchived) {
    return { cte: null, join: sql.empty(), filter: sql.empty() };
  }
  return {
    cte: archivedEntriesCte(userId),
    join: sql`left join archived_entries ae on ae.transaction_id = p.transaction_id`,
    filter: sql`and ae.transaction_id is null`,
  };
}

/**
 * Entries that are on one of these accounts, told as an archived account's are
 * and for the same reason: by what the postings still sum to.
 *
 * Income and spending are posted to accounts of the server's own, so which of
 * somebody's accounts they belong to is a question about the entry. It has one
 * answer, because a deposit or a withdrawal is on one account, and that is why
 * the figures for several sets of accounts add up to the figure for them all. An
 * account that a part of a split reached is not a second answer. The interest in
 * a loan payment was paid from the checking account, and counting it for the
 * loan as well would count it twice.
 */
function chosenEntries(userId: string, accountIds: readonly string[]) {
  return {
    cte: sql`
      chosen_entries as (
        select distinct held.transaction_id
        from (
          select side.transaction_id, side.account_id
          from posting side
          where side.user_id = ${userId}
            and side.transaction_id is not null
            and side.leg_id is null
            and side.account_id in (${idList(accountIds)})
          group by 1, 2
          having sum(side.amount) <> 0
        ) held
      )
    `,
    join: sql`join chosen_entries ce on ce.transaction_id = p.transaction_id`,
  };
}

/** Postings of an entry that carries one of these tags, or of a part that does. */
function carryingTags(tagIds: readonly string[]) {
  const wanted = sql`array[${idList(tagIds)}]`;
  return {
    join: sql`
      join ledger_transaction tagged
        on tagged.user_id = p.user_id
        and tagged.id = p.transaction_id
      left join transaction_leg tagged_leg
        on tagged_leg.user_id = p.user_id
        and tagged_leg.id = p.leg_id
    `,
    filter: sql`and (tagged.tag_ids && ${wanted} or tagged_leg.tag_ids && ${wanted})`,
  };
}

export type FlowScope = {
  readonly userId: string;
  readonly start: string;
  readonly asOf: string;
  readonly includeArchived: boolean;
  readonly accountIds?: readonly string[];
  readonly tagIds?: readonly string[];
};

/**
 * The income and expense postings a flow report counts, and what it files each
 * under.
 *
 * One definition for the figures and for the entries behind them. Two would be
 * a figure whose own entries do not add up to it.
 */
export function flowPostings(report: FlowReportName, scope: FlowScope) {
  const archived = archivedExclusion(scope.userId, scope.includeArchived);
  const chosen = scope.accountIds && chosenEntries(scope.userId, scope.accountIds);
  const tagged = scope.tagIds && carryingTags(scope.tagIds);
  const { subject, joins } = SUBJECTS[report];
  return {
    ctes: [archived.cte, chosen?.cte ?? null],
    kind: sql`a.system_kind::text`,
    subject,
    // An income statement is signed, so its column total is a net: income
    // postings are stored negative and expense postings positive, and negating
    // both puts what came in above the line and what went out below it. A
    // breakdown by category or tag reports magnitudes instead, and agrees with
    // the spending figures on the dashboard.
    value:
      report === "income-expense"
        ? sql`(-sum(p.amount))`
        : sql`(case when a.system_kind = 'income' then -sum(p.amount) else sum(p.amount) end)`,
    from: sql`
      from posting p
      join ledger_account a
        on a.user_id = p.user_id
        and a.id = p.account_id
        and a.system_kind in ('income', 'expense')
      ${joins}
      ${archived.join}
      ${chosen?.join ?? sql.empty()}
      ${tagged?.join ?? sql.empty()}
      where p.user_id = ${scope.userId}
        and p.date between ${scope.start}::date and ${scope.asOf}::date
        ${archived.filter}
        ${tagged?.filter ?? sql.empty()}
    `,
  };
}

/** What each report files a posting under: a row of its own, by id and by name. */
const SUBJECTS: Record<FlowReportName, { subject: { id: SQL; name: SQL }; joins: SQL }> = {
  "income-expense": { subject: { id: sql`null::uuid`, name: sql`null::text` }, joins: sql.empty() },
  categories: {
    subject: { id: sql`c.id`, name: sql`c.name` },
    joins: sql`
      left join transaction_leg l
        on l.user_id = p.user_id
        and l.id = p.leg_id
      left join ledger_transaction t
        on p.leg_id is null
        and t.user_id = p.user_id
        and t.id = p.transaction_id
      left join category c
        on c.user_id = p.user_id
        -- A case rather than a coalesce: a leg with no category is a share the
        -- person left unfiled on purpose, and coalesce would quietly fall
        -- through to the transaction's own label instead of honoring it.
        and c.id = case
          when p.leg_id is not null then l.category_id
          else t.category_id
        end
    `,
  },
  tags: {
    subject: { id: sql`g.id`, name: sql`g.name` },
    // A tag on the entry covers every part of it, so a part carries its own and
    // the entry's. Distinct, or a tag on both would count the part twice; and a
    // left join, so what has no tag is a row rather than money gone missing.
    joins: sql`
      join ledger_transaction t
        on t.user_id = p.user_id
        and t.id = p.transaction_id
      left join transaction_leg l
        on l.user_id = p.user_id
        and l.id = p.leg_id
      left join lateral (
        select distinct one.tag_id
        from unnest(coalesce(t.tag_ids, '{}') || coalesce(l.tag_ids, '{}')) as one(tag_id)
      ) carried on true
      left join tag g
        on g.user_id = p.user_id
        and g.id = carried.tag_id
    `,
  },
};

const UNFILED: Record<FlowReportName, { key: string; label: string } | null> = {
  "income-expense": null,
  categories: { key: "uncategorized", label: "Uncategorized" },
  tags: { key: "untagged", label: "No tag" },
};

/** The row a posting falls on, as a report keys and names it. */
export function flowRow(
  report: FlowReportName,
  kind: string,
  subject: { id: unknown; name: unknown },
): { key: string; label: string } {
  const unfiled = UNFILED[report];
  if (!unfiled) return { key: kind, label: kind === "income" ? "Income" : "Expenses" };
  return subject.id
    ? { key: `${kind}:${String(subject.id)}`, label: String(subject.name) }
    : { key: `${kind}:${unfiled.key}`, label: unfiled.label };
}

/** Whether a row is the share nobody filed, which a report puts last. */
export const isUnfiledRow = (key: string) =>
  Object.values(UNFILED).some((unfiled) => unfiled && key.endsWith(`:${unfiled.key}`));

export function withClause(...parts: (SQL | null)[]): SQL {
  const present = parts.filter((part): part is SQL => part !== null);
  if (present.length === 0) return sql.empty();
  return sql`with ${sql.join(present, sql`, `)}`;
}

/**
 * How long one bucket lasts, and what PostgreSQL calls it.
 *
 * Here rather than in `reports.ts` because budgeting needs the same grid. A
 * limit and the spending it is compared against have to be bucketed by one
 * expression, and two copies of `date_trunc` are two chances to disagree about
 * which month a purchase fell in.
 */
const PERIOD_STEPS: Record<Exclude<ReportBucket, "none">, SQL> = {
  week: sql`interval '1 week'`,
  month: sql`interval '1 month'`,
  quarter: sql`interval '3 months'`,
  year: sql`interval '1 year'`,
};

const PERIOD_UNITS: Record<Exclude<ReportBucket, "none">, SQL> = {
  week: sql`'week'`,
  month: sql`'month'`,
  quarter: sql`'quarter'`,
  year: sql`'year'`,
};

export type PeriodBuckets = {
  /** The key of the period a date falls in. */
  keyOf: (date: SQL) => SQL;
  /** A row for each period, `bucket_start` its key and `period_end` its last day. */
  grid: SQL;
};

/**
 * The periods from one day to another, as SQL.
 *
 * The queries' own answer to what `periodOf` in `src/shared/periods.ts` answers
 * everywhere else, and the one expression that spells it: a figure is bucketed
 * by this and looked up by that, so the two are held to each other by
 * `tests/integration/periods.integration.test.ts`.
 *
 * A calendar's month is one PostgreSQL can work out for itself, and somebody
 * who never chose a day has the query they always had. Any other month depends
 * on a history no expression knows, so the periods are worked out here and sent
 * as two lists, and a date is looked up in them. One outside them has no
 * period, which is why the list of starts ends with the day after the last.
 */
export function periodBuckets(
  monthStarts: MonthStarts,
  bucket: ReportBucket,
  from: string,
  to: string,
): PeriodBuckets {
  if (bucket === "none") {
    return {
      keyOf: () => sql`${from}::date`,
      grid: sql`select ${from}::date as bucket_start, ${to}::date as period_end`,
    };
  }
  if (bucket === "week" || monthStarts.length === 0) {
    return {
      keyOf: (date) => sql`date_trunc(${PERIOD_UNITS[bucket]}, ${date})::date`,
      grid: sql`
    select
      b.bucket::date as bucket_start,
      (b.bucket + ${PERIOD_STEPS[bucket]} - interval '1 day')::date as period_end
    from generate_series(
      date_trunc(${PERIOD_UNITS[bucket]}, ${from}::date),
      date_trunc(${PERIOD_UNITS[bucket]}, ${to}::date),
      ${PERIOD_STEPS[bucket]}
    ) as b(bucket)
  `,
    };
  }
  const periods = periodsCovering(monthStarts, bucket, from, to);
  const dates = (of: readonly string[]) => sql`${`{${of.join(",")}}`}::date[]`;
  const keys = dates(periods.map(({ key }) => key));
  const ends = dates(periods.map(({ end }) => end));
  const bounds = dates([
    ...periods.map(({ start }) => start),
    ...periods
      .slice(-1)
      .map(({ key }) => periodAt(monthStarts, bucket, addPeriods(bucket, key, 1)).start),
  ]);
  return {
    keyOf: (date) => sql`(${keys})[width_bucket(${date}, ${bounds})]`,
    grid: sql`select b.bucket_start, b.period_end from unnest(${keys}, ${ends}) as b(bucket_start, period_end)`,
  };
}
