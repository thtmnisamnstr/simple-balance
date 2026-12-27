import { and, eq, gte, isNotNull, isNull, lte, sql } from "drizzle-orm";
import type {
  Actor,
  BudgetPeriodUnit,
  CategoryKind,
  ForecastBasis,
  RecurrenceShape,
} from "../../shared/domain.js";
import {
  compareCurrencies,
  forecastQuerySchema,
  MAX_FORECAST_PERIODS,
  resolveEntrySide,
} from "../../shared/domain.js";
import { normalizeHumanName } from "../../shared/names.js";
import type { Occurrence } from "../../shared/recurrence-dates.js";
import {
  addDays,
  occurrencesBetween,
  proposalFloorSwallows,
  scheduleCursor,
  todayIn,
} from "../../shared/recurrence-dates.js";
import { getDb } from "../db/client.js";
import {
  budgetPlans,
  categories,
  categoryGroups,
  ledgerAccounts,
  recurrences,
  stagedTransactions,
  transactions,
} from "../db/schema.js";
import { otherUnits, periodsBetween } from "./budgets.js";
import { preferredCategory } from "./categories.js";
import { canonicalDecimal, decimal } from "./helpers.js";
import { getPreferences } from "./preferences.js";
import { ruleOf } from "./recurrences.js";
import { gridQuery, PERIOD_UNITS } from "./report-sql.js";
import {
  duplicateClaims,
  halvesOfTransfer,
  joinedHalvesOf,
  transactionHeuristicDuplicateKey,
  transferHalfKey,
  type MovedMoney,
} from "./transactions.js";

/**
 * What the balances do next, if nothing changes.
 *
 * **Nothing here is a balance, a report total, or a line of the trial balance,
 * and nothing here may ever become one.** Money dated in the future has not
 * moved: it is not in a posting, it is not in a balance, and a figure that
 * crossed from this file into one of those would make the ledger claim
 * something happened because somebody expected it to. That is the invariant
 * this story is at risk of, so the vocabulary is its own — `projected`,
 * `expected`, `openingBalance` — and `tests/forecast-boundary.test.ts` holds
 * the boundary rather than a paragraph asking nicely.
 *
 * Three sources, and they are kept apart on purpose. An entry already in the
 * books and dated after today is the surest of them, and no basis leaves it
 * out: it is not in today's balance, so a projection that ignored it was wrong
 * by exactly the rent somebody had already typed in. A recurrence is a dated
 * intention with an amount, so it projects directly, unless an entry already
 * stands for that occurrence. A budget is what a period intends to spend, which
 * overlaps whatever the other two already cover — counting both would spend the
 * rent twice. So the projection uses the entries and the recurrences, and the
 * budgets are reported beside them; `basis: "recurring_and_budgets"` adds only
 * the part of each budget the other two do not already account for.
 */

type ForecastPeriod = {
  periodStart: string;
  start: string;
  end: string;
  /** What the accounts held when the projection started, for the first period. */
  openingBalance: string;
  expectedIncome: string;
  expectedSpending: string;
  /**
   * What budgets intend for this period, whether or not the projection uses it.
   *
   * Reported either way because it is the other half of the question: a period
   * whose budgets are far larger than its recurrences is a period where the
   * projected balance is optimistic, and only this figure says so.
   */
  budgetedSpending: string;
  /**
   * The part of `budgetedSpending` that nothing else in the period covers: not
   * a recurrence, not an entry dated ahead, and in the period already running
   * not what has been spent.
   */
  uncoveredBudget: string;
  /**
   * The part of the two expected figures that history inferred: what this
   * ledger typically spends and receives in a period like this one, averaged
   * over recent finished periods, less whatever the period already holds.
   *
   * A part, never the whole average, and never more than the figure it is a
   * part of. It used to be the average itself while the total added only what
   * a schedule had not covered, so a month whose rent was scheduled read
   * "$1,900 expected, of that $3,600 typical".
   *
   * Zero under the two schedule-derived bases, which is not the same claim as
   * "this ledger spends nothing" — it is "this basis did not ask".
   */
  typicalSpending: string;
  typicalIncome: string;
  /** Opening plus income less whatever the basis counts as spending. */
  projectedBalance: string;
  /** How many recurrence occurrences fall in this period. */
  occurrences: number;
  /**
   * How many entries already in the books, dated in this period and after
   * today, the two expected figures count. Beside `occurrences` for the reason
   * that field exists: projected money with nothing to explain it is a figure
   * nobody can check.
   */
  datedEntries: number;
};

type ForecastCurrency = {
  currency: string;
  openingBalance: string;
  periods: ForecastPeriod[];
};

export type ForecastView = {
  /** The day the projection starts from, which is today where this person lives. */
  from: string;
  periodUnit: BudgetPeriodUnit;
  basis: ForecastBasis;
  currencies: ForecastCurrency[];
  /**
   * What could not be projected, and why.
   *
   * Recurrences and budgets both land here, and for the same reason: each is a
   * real intention with no figure a projection can use. A recurrence with no
   * amount proposes a row for somebody to fill in; a budget whose amount is an
   * average or a share works it out from periods that have not happened.
   * Counting either as nothing would quietly flatter every period it falls in,
   * so they are named instead.
   */
  unprojectable: { id: string; name: string; reason: string }[];
  /**
   * Period units this person budgets in that the projection did not read.
   *
   * The budget report grew the same field for the same reason: a reply that
   * counts monthly plans and says nothing about the weekly ones reads as
   * "nothing is intended", which is a wrong answer given confidently. Naming
   * the units is what turns it back into an answer about what was asked.
   */
  otherPeriodUnits: BudgetPeriodUnit[];
};

const ZERO = "0";
type Decimal = ReturnType<typeof decimal>;
const atLeastZero = (value: Decimal) => (value.cmp(0) > 0 ? value : decimal(ZERO));

/**
 * How far a weekend policy can move a posted date from its occurrence, rounded
 * up to a whole week so that neither end of the window has to know the policy.
 */
const POLICY_REACH_DAYS = 7;

/**
 * An entry, or what an occurrence will become, as the ledger's own duplicate
 * check reads it.
 *
 * For the function the commit uses rather than a second description of "the
 * same money", because that is the question: when this occurrence comes due and
 * is proposed, would the queue say it is already in the books. So a transfer
 * stands for the payment that is half of it, as it does there.
 */
function movedMoney(entry: {
  type: RecurrenceShape["type"];
  date: string;
  payee: string;
  from: string | null | undefined;
  to: string | null | undefined;
  amount: string;
  arrives: string;
}): MovedMoney {
  const common = {
    date: entry.date,
    payee: entry.payee,
    fromAccountId: entry.from,
    toAccountId: entry.to,
  };
  return entry.type === "transfer"
    ? {
        ...common,
        type: entry.type,
        sourceAmount: entry.amount,
        destinationAmount: entry.arrives,
      }
    : { ...common, type: entry.type, amount: entry.amount };
}

/** The amount one occurrence moves, or null when the schedule does not say. */
function amountOf(shape: RecurrenceShape): string | null {
  const withAmount = shape as RecurrenceShape & { amount?: string; legs?: { amount: string }[] };
  if (withAmount.amount !== undefined) return withAmount.amount;
  // A split names its total in its legs, and the legs are the only place it
  // exists: the shape carries no total of its own, on purpose, because a total
  // beside the legs is a second answer to what the entry is worth.
  if (Array.isArray(withAmount.legs) && withAmount.legs.length > 0) {
    return canonicalDecimal(
      withAmount.legs.reduce((total, leg) => total.plus(leg.amount), decimal(ZERO)),
    );
  }
  return null;
}

export async function getForecast(actor: Actor, input: unknown): Promise<ForecastView> {
  const parsed = forecastQuerySchema.parse(input);
  const { timezone, defaultCurrency } = await getPreferences(actor);
  const from = todayIn(timezone);
  const unit = PERIOD_UNITS[parsed.periodUnit];

  // The periods being projected, on the same grid every other report uses, so a
  // forecast month and a budget month are the same month.
  const gridRows = await getDb().execute(sql`
    ${gridQuery(parsed.periodUnit, from, from)}
  `);
  const firstBucket = String(gridRows.rows[0]?.bucket_start ?? from);
  // The horizon, stepped by PostgreSQL rather than by JavaScript, for the same
  // reason every other period boundary in this product is: the start of an ISO
  // week is a different function in the two languages, and a forecast whose
  // weeks began on a different Monday from the budget's would be unreadable.
  //
  // `quarter` is the one unit `interval` will not parse, so a quarter is three
  // months here. `date_trunc` knows the word and interval arithmetic does not.
  const interval = parsed.periodUnit === "quarter" ? "month" : parsed.periodUnit;
  const multiple = parsed.periodUnit === "quarter" ? 3 : 1;
  const step = sql`((${multiple} * n) || ' ${sql.raw(interval)}')`;
  const nextStep = sql`((${multiple} * (n + 1)) || ' ${sql.raw(interval)}')`;
  const horizon = await getDb().execute(sql`
    select
      (date_trunc(${unit}, ${firstBucket}::date) + (${step})::interval)::date as bucket_start,
      (date_trunc(${unit}, ${firstBucket}::date) + (${nextStep})::interval
        - interval '1 day')::date as period_end
    from generate_series(0, ${parsed.periods - 1}) as n
  `);
  const periods = horizon.rows.map((row) => ({
    start: String(row.bucket_start),
    end: String(row.period_end),
  }));
  const through = periods.at(-1)?.end ?? from;

  // What this period has already spent, by category, so the first period's
  // budget is not subtracted twice.
  //
  // The projection starts from today's balance, which already reflects what the
  // month has spent so far. Taking the whole of the month's budget off that
  // again would count the shopping that has already happened twice, and the
  // first period is the one every reader looks at.
  const spentThisPeriod = new Map<string, string>();
  // And what it has already received, by currency, for the income average: a
  // salary paid on the first is in today's balance, so adding a typical month's
  // pay on top of it paid somebody twice in the one period they look at first.
  const receivedThisPeriod = new Map<string, string>();
  const firstPeriod = periods[0];
  if (firstPeriod) {
    const rows = await getDb().execute(sql`
      select
        case when p.leg_id is not null then l.category_id else t.category_id end as category_id,
        p.currency as currency,
        sum(p.amount)::text as spent
      from posting p
      join ledger_account a
        on a.user_id = p.user_id and a.id = p.account_id and a.system_kind = 'expense'
      left join transaction_leg l on l.user_id = p.user_id and l.id = p.leg_id
      left join ledger_transaction t
        on p.leg_id is null and t.user_id = p.user_id and t.id = p.transaction_id
      where p.user_id = ${actor.userId}
        and p.date >= ${firstPeriod.start}::date
        and p.date <= ${from}::date
      group by 1, 2
    `);
    for (const row of rows.rows) {
      if (row.category_id === null) continue;
      spentThisPeriod.set(`${String(row.currency)}:${String(row.category_id)}`, String(row.spent));
    }
    const received = await getDb().execute(sql`
      select p.currency as currency, sum(-p.amount)::text as received
      from posting p
      join ledger_account a
        on a.user_id = p.user_id and a.id = p.account_id and a.system_kind = 'income'
      where p.user_id = ${actor.userId}
        and p.date >= ${firstPeriod.start}::date
        and p.date <= ${from}::date
      group by 1
    `);
    for (const row of received.rows) {
      receivedThisPeriod.set(String(row.currency), String(row.received));
    }
  }

  // What this ledger typically does, per finished period, for the one basis
  // that projects from history rather than from a schedule.
  //
  // Read here rather than folded into the query above because the window is a
  // different one: that query is about the period already running, and this is
  // about the periods before it. Bucketed on the same grid as everything else,
  // so a "month" here is the month the budget report means.
  //
  // No transaction, no write. `tests/forecast-boundary.test.ts` holds this file
  // to reading only, and the invariant behind it is that a forecast is a
  // projection and never a balance — reading what did happen and calling the
  // result `typical` is exactly the direction that rule permits.
  const typicalSpendingByCategory = new Map<string, string>();
  const typicalIncomeByCurrency = new Map<string, string>();
  if (parsed.basis === "recurring_and_history" && firstPeriod) {
    // Whole finished periods only. The current one is excluded because a period
    // is not part of its own average — the same rule `trailing_average` follows
    // in `budgets.ts`, and the two must agree or the product answers one
    // question about one category with two numbers.
    const lookbackStart = await getDb().execute(sql`
      select (date_trunc(${unit}, ${firstPeriod.start}::date)
        - ((${parsed.lookback * multiple} || ' ${sql.raw(interval)}')::interval))::date as start
    `);
    const historyFrom = String(lookbackStart.rows[0]?.start ?? firstPeriod.start);
    // What every average below is divided by: the finished periods in the window
    // that this ledger existed for. One number for the whole ledger, because a
    // period in which nothing was spent is a period of spending nothing. It was
    // counted per category, over the periods that category appeared in, and one
    // $1,200 trip in three months came out as $1,200 a month from now on.
    //
    // Not the lookback alone either, or a ledger two months old would be told
    // it spends two thirds of what it does. Its age is read from its first
    // entry that still stands, and that is a date used to count periods with:
    // the money above and below the division is postings on both sides.
    const [first] = await getDb()
      .select({ date: sql<string | null>`min(${transactions.date})::text` })
      .from(transactions)
      .where(and(eq(transactions.userId, actor.userId), isNull(transactions.deletedAt)));
    const countedFrom = first?.date && first.date > historyFrom ? first.date : historyFrom;
    const periodsCounted = Math.max(
      1,
      (
        await getDb().execute(sql`
          select count(*)::int as periods
          from (${gridQuery(parsed.periodUnit, countedFrom, addDays(firstPeriod.start, -1))}) as g
        `)
      ).rows.map((row) => Number(row.periods))[0] ?? 1,
    );
    const spendingRows = await getDb().execute(sql`
      select
        case when p.leg_id is not null then l.category_id else t.category_id end as category_id,
        p.currency as currency,
        sum(p.amount)::text as spent
      from posting p
      join ledger_account a
        on a.user_id = p.user_id and a.id = p.account_id and a.system_kind = 'expense'
      left join transaction_leg l on l.user_id = p.user_id and l.id = p.leg_id
      left join ledger_transaction t
        on p.leg_id is null and t.user_id = p.user_id and t.id = p.transaction_id
      where p.user_id = ${actor.userId}
        and p.date >= ${historyFrom}::date
        and p.date < ${firstPeriod.start}::date
      group by 1, 2
    `);
    for (const row of spendingRows.rows) {
      if (row.category_id === null) continue;
      // Floored at zero because spending is signed and a period with more
      // refunds than purchases in it can come out negative.
      const average = decimal(String(row.spent)).div(periodsCounted);
      if (average.cmp(0) <= 0) continue;
      typicalSpendingByCategory.set(
        `${String(row.currency)}:${String(row.category_id)}`,
        canonicalDecimal(average),
      );
    }
    // Income in total rather than per category, because the column it feeds is
    // a currency total and income categories are too sparse for a per-category
    // average to say much.
    const incomeRows = await getDb().execute(sql`
      select
        p.currency as currency,
        sum(-p.amount)::text as received
      from posting p
      join ledger_account a
        on a.user_id = p.user_id and a.id = p.account_id and a.system_kind = 'income'
      where p.user_id = ${actor.userId}
        and p.date >= ${historyFrom}::date
        and p.date < ${firstPeriod.start}::date
      group by 1
    `);
    for (const row of incomeRows.rows) {
      const average = decimal(String(row.received)).div(periodsCounted);
      if (average.cmp(0) <= 0) continue;
      typicalIncomeByCurrency.set(String(row.currency), canonicalDecimal(average));
    }
  }

  // What each account holds now, by currency. Archived accounts are closed out
  // to zero by their own postings, so they contribute nothing and need no
  // filtering — the same property every other total here relies on.
  const balances = await getDb().execute(sql`
    select a.currency as currency, coalesce(sum(p.amount), 0)::text as balance
    from ledger_account a
    left join posting p
      on p.user_id = a.user_id and p.account_id = a.id and p.date <= ${from}::date
    where a.user_id = ${actor.userId} and a.system_kind is null
    group by a.currency
  `);

  const active = await getDb()
    .select({
      id: recurrences.id,
      name: recurrences.name,
      shape: recurrences.shape,
      frequency: recurrences.frequency,
      interval: recurrences.interval,
      anchorDate: recurrences.anchorDate,
      monthPolicy: recurrences.monthPolicy,
      weekendPolicy: recurrences.weekendPolicy,
      positionOrdinal: recurrences.positionOrdinal,
      positionWeekday: recurrences.positionWeekday,
      proposesFrom: recurrences.proposesFrom,
      lastOccurrenceDate: recurrences.lastOccurrenceDate,
    })
    .from(recurrences)
    // Every recurrence this person has. A recurrence in this product runs until
    // it is deleted: there is no end date and no pause, so there is nothing to
    // filter and nothing to forget to filter.
    .where(eq(recurrences.userId, actor.userId));

  const accountCurrency = new Map<string, string>(
    (
      await getDb()
        .select({ id: ledgerAccounts.id, currency: ledgerAccounts.currency })
        .from(ledgerAccounts)
        .where(eq(ledgerAccounts.userId, actor.userId))
    ).map((row) => [row.id, row.currency]),
  );

  // Which way each category runs, so a recurrence is projected the way the
  // ledger would post it: `resolveEntrySide` decides it, as it does for an
  // entry. Reading the type alone projected a monthly refund into a spending
  // category as income, beside a historical baseline that — reading the
  // postings — had always counted it as spending going down.
  const categoryRows = await getDb()
    .select({
      id: categories.id,
      name: categories.name,
      kind: categories.kind,
      groupId: categories.groupId,
      archivedAt: categories.archivedAt,
    })
    .from(categories)
    .where(eq(categories.userId, actor.userId));
  const categoryKind = new Map<string, CategoryKind>(
    categoryRows.map((row) => [row.id, row.kind as CategoryKind]),
  );
  // And by name, for a recurrence that names its category rather than citing
  // it — the browser's form does whenever the category is new, and an agent may
  // at any time. Resolved as the ledger resolves one, ignoring case and space
  // and preferring a live category to an archived one, because a shape keeps
  // the name it was saved with after the first occurrence creates the category,
  // so reading ids alone projected a named refund as income for good.
  const categoryByName = new Map<string, string>();
  for (const row of [...categoryRows].sort(preferredCategory)) {
    const key = normalizeHumanName(row.name);
    if (!categoryByName.has(key)) categoryByName.set(key, row.id);
  }
  type NamedCategory = { categoryId?: string; categoryName?: string; categoryKind?: CategoryKind };
  // The category a shape or a leg names, and the kind it runs: the category's
  // own where one exists, and otherwise the kind the name will be created as —
  // the leg's, or the entry's, which is the fallback the ledger uses.
  const resolveCategory = (named: NamedCategory, entry: NamedCategory) => {
    const id =
      named.categoryId ??
      (named.categoryName ? categoryByName.get(normalizeHumanName(named.categoryName)) : undefined);
    const kind = id
      ? categoryKind.get(id)
      : named.categoryName
        ? (named.categoryKind ?? entry.categoryKind)
        : undefined;
    return { categoryId: id, kind };
  };

  // `earned` is the part of `income` that is income rather than money arriving
  // from another currency or an account opened later. Only that part is what an
  // income average could already include, so only that part is taken off one.
  type Bucket = {
    income: string;
    earned: string;
    spending: string;
    occurrences: number;
    datedEntries: number;
  };
  const emptyBucket = (): Bucket => ({
    income: ZERO,
    earned: ZERO,
    spending: ZERO,
    occurrences: 0,
    datedEntries: 0,
  });
  const byCurrency = new Map<string, Map<string, Bucket>>();
  const bucketFor = (currency: string, periodStart: string) => {
    const periodsOf = byCurrency.get(currency) ?? new Map<string, Bucket>();
    byCurrency.set(currency, periodsOf);
    const bucket = periodsOf.get(periodStart) ?? emptyBucket();
    periodsOf.set(periodStart, bucket);
    return bucket;
  };
  const periodOf = (date: string) =>
    periods.find((period) => date >= period.start && date <= period.end)?.start;

  const unprojectable: ForecastView["unprojectable"] = [];
  const spendingByCategory = new Map<string, string>();
  const spendFrom = (key: string, share: string | Decimal) =>
    spendingByCategory.set(
      key,
      canonicalDecimal(decimal(spendingByCategory.get(key) ?? ZERO).plus(share)),
    );

  // What is already in the books and dated after today. It is in no balance,
  // because money dated in the future has not moved, and that is exactly why it
  // belongs here: these are the entries that will move on a day this projection
  // covers, and until they were read it opened on a balance that left them out
  // and never mentioned them again.
  //
  // Read from the counter-accounts, whose half of each entry is what every
  // other figure here is measured by, so a period closes on what the accounts
  // will hold. Netted per entry first: a voided entry and the old half of a
  // corrected one each come to nothing on their own date, and only what is left
  // counts as an entry. A conversion's halves are on the exchange account and
  // an account opened from a later day is on the equity one, and a balance
  // adjustment nobody has filed has one of its own; none is income or spending,
  // so the sign says which way it went, the way a scheduled conversion is counted
  // below. A transfer inside one currency has no
  // counter-account half and changes no total, so it is counted nowhere.
  //
  // An archived account is closed on the equity one as each thing on it moves,
  // so a deposit dated ahead on one came in as income and went out again as
  // money sent: both totals were wrong by it and only the balance was right. It
  // is read as the account's own, where the two halves meet and leave nothing.
  // What a live account sends to an archived one is still money that leaves.
  const dated = await getDb().execute(sql`
    with entry as (
      select
        date_trunc(${unit}, p.date)::date as period_start,
        p.currency as currency,
        case when archived.id is null then a.system_kind::text else 'equity' end as kind,
        case
          when archived.id is not null then null
          when p.leg_id is not null then l.category_id
          else t.category_id
        end as category_id,
        coalesce(
          archived.id, p.transaction_id, p.opening_account_id, p.closing_account_id
        ) as entry_id,
        sum(p.amount) as amount
      from posting p
      join ledger_account a
        on a.user_id = p.user_id and a.id = p.account_id and a.system_kind is not null
      left join transaction_leg l on l.user_id = p.user_id and l.id = p.leg_id
      left join ledger_transaction t on t.user_id = p.user_id and t.id = p.transaction_id
      left join ledger_account archived
        on archived.user_id = p.user_id
        and archived.id = coalesce(t.source_account_id, t.destination_account_id)
        and archived.archived_at is not null
        and t.type <> 'transfer'
      where p.user_id = ${actor.userId}
        and p.date > ${from}::date
        and p.date <= ${through}::date
      group by 1, 2, 3, 4, 5
      having sum(p.amount) <> 0
    )
    select
      period_start::text as period_start,
      currency,
      category_id,
      grouping(category_id) = 1 as whole,
      coalesce(sum(-amount) filter (where kind = 'income'), 0)::text as earned,
      coalesce(sum(-amount) filter (where kind in ('exchange', 'equity', 'adjustment') and amount < 0), 0)::text
        as arrived,
      coalesce(sum(amount) filter (where kind = 'expense'), 0)::text as spent,
      coalesce(sum(amount) filter (where kind in ('exchange', 'equity', 'adjustment') and amount > 0), 0)::text
        as sent,
      count(distinct entry_id)::int as entries
    from entry
    group by grouping sets ((period_start, currency), (period_start, currency, category_id))
  `);
  for (const row of dated.rows) {
    const currency = String(row.currency);
    const periodStart = String(row.period_start);
    if (!row.whole) {
      // By category as well, so a budget or an average the entry already pays
      // is covered by it, as one a recurrence pays is.
      if (row.category_id !== null) {
        spendFrom(`${currency}:${periodStart}:${String(row.category_id)}`, String(row.spent));
      }
      continue;
    }
    const bucket = bucketFor(currency, periodStart);
    bucket.earned = canonicalDecimal(String(row.earned));
    bucket.income = canonicalDecimal(decimal(String(row.earned)).plus(String(row.arrived)));
    bucket.spending = canonicalDecimal(decimal(String(row.spent)).plus(String(row.sent)));
    bucket.datedEntries = Number(row.entries);
  }

  // Which occurrences an entry already stands for, so none is counted twice.
  //
  // Two ways to know, and the schedule's own record is asked first. Every row a
  // recurrence proposes names it and the occurrence, so where there is a row
  // there is an answer: committed, it is a posting, counted above or already in
  // today's balance; dismissed, somebody said it is not happening; waiting, it
  // is money nobody has decided about, so the schedule goes on counting it and
  // the row itself, which touches no figure anywhere, does not.
  const windowStart = addDays(from, -POLICY_REACH_DAYS);
  const windowEnd = addDays(through, POLICY_REACH_DAYS);
  const decided = new Map<string, string>();
  // The other way is an entry nobody linked: next month's rent typed in by hand
  // beside the recurrence that will propose it. An entry that has stood for an
  // occurrence is spoken for, so it answers for one and not for every schedule
  // that happens to share its date, payee, account and amount.
  //
  // A transfer is two payments, one out of an account and one into another, and
  // each may be expected by a schedule of its own. So it is spoken for half by
  // half.
  type Half = { spoken: boolean };
  const typedAhead = new Map<string, Half[][]>();
  if (active.length > 0) {
    const rows = await getDb()
      .select({
        recurrenceId: stagedTransactions.recurrenceId,
        occurrenceDate: stagedTransactions.occurrenceDate,
        status: stagedTransactions.status,
        entryId: stagedTransactions.committedTransactionId,
      })
      .from(stagedTransactions)
      .where(
        and(
          eq(stagedTransactions.userId, actor.userId),
          isNotNull(stagedTransactions.recurrenceId),
          gte(stagedTransactions.occurrenceDate, windowStart),
          lte(stagedTransactions.occurrenceDate, windowEnd),
        ),
      );
    const proposed = new Map<string, typeof rows>();
    for (const row of rows) {
      if (row.entryId !== null) {
        proposed.set(row.entryId, [...(proposed.get(row.entryId) ?? []), row]);
      }
      // One joined to another as a transfer is wherever that transfer is.
      const status =
        row.status === "joined" ? (row.entryId === null ? "staged" : "committed") : row.status;
      decided.set(`${row.recurrenceId}:${row.occurrenceDate}`, status);
    }
    const entries = await getDb()
      .select({
        id: transactions.id,
        type: transactions.type,
        date: transactions.date,
        payee: transactions.payee,
        from: transactions.sourceAccountId,
        to: transactions.destinationAccountId,
        sourceAmount: transactions.sourceAmount,
        destinationAmount: transactions.destinationAmount,
      })
      .from(transactions)
      .where(
        and(
          eq(transactions.userId, actor.userId),
          isNull(transactions.deletedAt),
          gte(transactions.date, windowStart),
          lte(transactions.date, windowEnd),
        ),
      );
    // One joined out of two records says one half's day and payee, and the
    // schedule that expects the other half knows it by the ones it had.
    const joined = await joinedHalvesOf(getDb(), actor, {
      column: "committedTransactionId",
      origins: new Map(
        entries.filter(({ type }) => type === "transfer").map(({ id }) => [id, null]),
      ),
    });
    for (const entry of entries) {
      const left = entry.sourceAmount ?? entry.destinationAmount;
      const arrived = entry.destinationAmount ?? entry.sourceAmount;
      if (left === null || arrived === null) continue;
      const out: Half = { spoken: false };
      const into: Half = entry.type === "transfer" ? { spoken: false } : out;
      const halfOf = (type: string) => (type === "deposit" ? into : out);
      const [went, stayed] = (joined.get(entry.id) ?? []).map(({ draft }) => draft);
      // One that came out of a schedule's own row has stood for that occurrence
      // already, and may not stand for another schedule's as well. Where that
      // row was joined to another record, it stood for the half it was.
      for (const row of proposed.get(entry.id) ?? []) {
        const was = row.status === "joined" ? went : stayed;
        for (const half of was ? [halfOf(was.type)] : [out, into]) half.spoken = true;
      }
      const standFor = (key: string, halves: Half[]) => {
        const alike = typedAhead.get(key);
        if (alike) alike.push(halves);
        else typedAhead.set(key, [halves]);
      };
      for (const words of [entry, went, stayed]) {
        if (!words) continue;
        const { date, payee } = words;
        const money = movedMoney({ ...entry, date, payee, amount: left, arrives: arrived });
        standFor(transactionHeuristicDuplicateKey(money), [out, into]);
        if (money.type !== "transfer") continue;
        for (const half of halvesOfTransfer(money)) {
          if (words === entry || words.type === half.type) {
            standFor(transferHalfKey(half), [halfOf(half.type)]);
          }
        }
      }
    }
  }
  for (const row of active) {
    const shape = row.shape as RecurrenceShape;
    const amount = amountOf(shape);
    if (amount === null) {
      unprojectable.push({
        id: row.id,
        name: row.name,
        reason: "It has no amount, so every occurrence proposes a row for somebody to fill in.",
      });
      continue;
    }
    // A ceiling on how many occurrences one recurrence contributes. Daily over
    // two years of months is 730, so the bound is generous — and a schedule
    // that hits it is reported rather than quietly cut short, because a
    // projection missing its last months looks exactly like one with nothing
    // scheduled in them.
    const ceiling = MAX_FORECAST_PERIODS * 40;
    const scheduled = occurrencesBetween(
      // `ruleOf` reads the six schedule columns and nothing else, so the narrow
      // row this query selects is all it needs. The cast says that rather than
      // widening the query to columns no projection reads.
      ruleOf(row as Parameters<typeof ruleOf>[0]),
      // Wider than the window at both ends, because the two dates an occurrence
      // has are not always the same one. A Saturday moved to the Monday after
      // is due today and still to be paid; one moved back to the Friday before
      // falls inside a window its own date is outside of.
      windowStart,
      windowEnd,
      ceiling,
    );
    const cursor = scheduleCursor(row);
    const stillToCome = ({ occurrenceDate, postedDate }: Occurrence) => {
      if (postedDate === null) return false;
      const status = decided.get(`${row.id}:${occurrenceDate}`);
      if (status !== undefined && status !== "staged") return false;
      // Behind the watermark with no row waiting, the scheduler will never
      // propose it: it was settled somewhere else, which is what a recurrence
      // that arrived with a moved ledger looks like.
      if (status === undefined && occurrenceDate <= cursor) return false;
      if (proposalFloorSwallows(postedDate, row.proposesFrom)) return false;
      // Due already and dated today or before: a row in the queue about the
      // past, which is not a thing a projection is about.
      return occurrenceDate > from || postedDate > from;
    };
    const occurrences = scheduled.filter(stillToCome);
    if (scheduled.length === ceiling) {
      unprojectable.push({
        id: row.id,
        name: row.name,
        reason: `It has more than ${ceiling} occurrences in this window, so the projection stops counting it partway and the later periods are short by whatever it would have added.`,
      });
    }
    const entry = shape as NamedCategory;
    const legs = (shape as { legs?: (NamedCategory & { amount: string })[] }).legs ?? [];
    // A split names its categories on its legs and carries none of its own.
    const attributions =
      legs.length > 0
        ? legs.map((leg) => ({ ...resolveCategory(leg, entry), amount: leg.amount }))
        : [{ ...resolveCategory(entry, entry), amount }];
    const side =
      shape.type === "transfer"
        ? null
        : resolveEntrySide(
            shape.type,
            attributions.flatMap(({ kind }) => (kind ? [kind] : [])),
          );
    if (side && !side.ok) {
      unprojectable.push({ id: row.id, name: row.name, reason: side.message });
      continue;
    }
    const reversal = side?.reversal ?? false;
    const source = (shape as { fromAccountId?: string }).fromAccountId;
    const destination = (shape as { toAccountId?: string }).toAccountId;
    for (const occurrence of occurrences) {
      // A weekend policy can push a posted date to null — "skip" means this
      // occurrence does not happen at all — and a projection of a date that is
      // not there would be a figure nobody expects.
      if (occurrence.postedDate === null) continue;
      // One still to come that a weekend policy dates into a period already
      // over is still to be paid, and is in no balance, so it is counted where
      // the projection starts.
      const starts = periods[0]!.start;
      const periodStart = periodOf(occurrence.postedDate < starts ? starts : occurrence.postedDate);
      if (periodStart === undefined) continue;
      const { repeats } = duplicateClaims(
        movedMoney({
          type: shape.type,
          date: occurrence.postedDate,
          payee: shape.payee,
          from: source,
          to: destination,
          amount,
          arrives: (shape as { destinationAmount?: string }).destinationAmount ?? amount,
        }),
      );
      const standing = repeats
        .flatMap((key) => typedAhead.get(key) ?? [])
        .find((halves) => halves.every(({ spoken }) => !spoken));
      if (standing) {
        for (const half of standing) half.spoken = true;
        continue;
      }
      if (shape.type === "deposit" || shape.type === "withdrawal") {
        const accountId = shape.type === "deposit" ? destination : source;
        const currency = accountId ? accountCurrency.get(accountId) : undefined;
        if (!currency) continue;
        const bucket = bucketFor(currency, periodStart);
        bucket.occurrences += 1;
        // Income in, or income going back out; spending out, or spending
        // coming back as a refund. Each lands on the side it reverses.
        const spends = (shape.type === "withdrawal") !== reversal;
        const signed = shape.type === "withdrawal" ? decimal(amount) : decimal(amount).negated();
        if (!spends) {
          bucket.income = canonicalDecimal(decimal(bucket.income).minus(signed));
          bucket.earned = canonicalDecimal(decimal(bucket.earned).minus(signed));
          continue;
        }
        bucket.spending = canonicalDecimal(decimal(bucket.spending).plus(signed));
        // Spending by category, so a budget a recurrence pays counts as
        // covered: reading `categoryId` alone attributed a split recurrence to
        // nothing, and the budget then counted as entirely uncovered, spending
        // the same money twice under the pessimistic basis. A refund takes its
        // share back off the category it returns to.
        for (const attribution of attributions) {
          if (!attribution.categoryId) continue;
          spendFrom(
            `${currency}:${periodStart}:${attribution.categoryId}`,
            shape.type === "withdrawal"
              ? decimal(attribution.amount)
              : decimal(attribution.amount).negated(),
          );
        }
      } else if (shape.type === "transfer" && source && destination) {
        // A transfer between two accounts in one currency changes no total in
        // that currency, so it is counted nowhere. Across currencies it leaves
        // one and arrives in the other, and the destination amount is the
        // schedule's own rate rather than a rate this ledger invents.
        const sourceCurrency = accountCurrency.get(source);
        const destinationCurrency = accountCurrency.get(destination);
        if (!sourceCurrency || !destinationCurrency) continue;
        if (sourceCurrency === destinationCurrency) continue;
        const destinationAmount = (shape as { destinationAmount?: string }).destinationAmount;
        if (destinationAmount === undefined) {
          unprojectable.push({
            id: row.id,
            name: row.name,
            reason:
              "It records a transfer between two currencies without saying what arrives, so no projection can say what the other side gains.",
          });
          continue;
        }
        const out = bucketFor(sourceCurrency, periodStart);
        out.spending = canonicalDecimal(decimal(out.spending).plus(amount));
        out.occurrences += 1;
        const into = bucketFor(destinationCurrency, periodStart);
        into.income = canonicalDecimal(decimal(into.income).plus(destinationAmount));
        // The arrival is the same occurrence seen from the other currency.
        // Without this a ledger whose only recurrence is a cross-currency
        // transfer showed every destination period with income and
        // `occurrences: 0` — projected money with nothing to explain it.
        into.occurrences += 1;
      }
    }
  }

  // What the budgets intend for each period, per currency, from the plans alone.
  //
  // Only the plans whose amount is the number on them. A trailing average, a
  // share of income and a sinking fund all work their figure out from periods
  // that have not happened, so a projection of one would be a projection of a
  // projection — and their stored amount is zero, which would have quietly
  // reported them as intending nothing. They are counted in `unprojectable`
  // instead, so the reply says the budgeted figure is short rather than
  // implying it is complete.
  const plans = await getDb()
    .select({
      id: budgetPlans.id,
      categoryId: budgetPlans.categoryId,
      groupId: budgetPlans.groupId,
      categoryName: categories.name,
      groupName: categoryGroups.name,
      groupPolicy: categoryGroups.policy,
      currency: budgetPlans.currency,
      amount: budgetPlans.amount,
      amountRule: budgetPlans.amountRule,
      rulePercent: budgetPlans.rulePercent,
      periodUnit: budgetPlans.periodUnit,
      activeFrom: budgetPlans.activeFrom,
      activeTo: budgetPlans.activeTo,
    })
    .from(budgetPlans)
    .where(and(eq(budgetPlans.userId, actor.userId), eq(budgetPlans.periodUnit, parsed.periodUnit)))
    // Both joins carry the owner, the way every equivalent query in
    // `budgets.ts` does. Matching a category by its id alone is the one shape
    // the composite foreign keys exist to make impossible, and it was the only
    // place in the service that did it.
    //
    // It is also the only query that fails on a Citus cluster, with `complex
    // joins are only supported when all distributed tables are co-located and
    // joined on their distribution columns`. That is the same defect seen from
    // the other side: the distribution column *is* the owner, so a join that
    // omits it is a join across every tenant's shard.
    .leftJoin(
      categories,
      and(eq(categories.userId, budgetPlans.userId), eq(categories.id, budgetPlans.categoryId)),
    )
    .leftJoin(
      categoryGroups,
      and(
        eq(categoryGroups.userId, budgetPlans.userId),
        eq(categoryGroups.id, budgetPlans.groupId),
      ),
    );

  for (const plan of plans) {
    if (plan.amountRule === "fixed" || plan.amountRule === "incremental") continue;
    if (plan.activeTo !== null && plan.activeTo < firstBucket) continue;
    unprojectable.push({
      id: plan.id,
      name: plan.categoryName ?? plan.groupName ?? "A budget",
      reason:
        "Its amount is worked out from periods that have not happened yet, so no projection can say what it intends.",
    });
  }

  // Which categories each group holds, whatever they are budgeted: a group's
  // budget is over all of its categories' spending, so an unbudgeted member's
  // rent covers it as surely as a budgeted one's.
  const membersOf = new Map<string, string[]>();
  for (const row of categoryRows) {
    if (row.groupId === null) continue;
    membersOf.set(row.groupId, [...(membersOf.get(row.groupId) ?? []), row.id]);
  }

  const currencies = new Set<string>([
    ...balances.rows.map((row) => String(row.currency)),
    ...byCurrency.keys(),
    ...plans.map((plan) => plan.currency),
  ]);

  const result: ForecastCurrency[] = [];
  for (const currency of [...currencies].sort(compareCurrencies(defaultCurrency))) {
    const opening = String(
      balances.rows.find((row) => String(row.currency) === currency)?.balance ?? ZERO,
    );
    let running = decimal(opening);
    const rows: ForecastPeriod[] = [];
    for (const period of periods) {
      const bucket = byCurrency.get(currency)?.get(period.start) ?? emptyBucket();
      // What this period already accounts for in one category: a recurrence, an
      // entry dated ahead, and — in the period that has already started — what
      // has been spent, which today's balance has already been reduced by.
      const coveredIn = (categoryId: string) =>
        decimal(spendingByCategory.get(`${currency}:${period.start}:${categoryId}`) ?? ZERO).plus(
          period.start === firstPeriod?.start
            ? (spentThisPeriod.get(`${currency}:${categoryId}`) ?? ZERO)
            : ZERO,
        );
      const intendedBy = (plan: (typeof plans)[number]) => {
        if (plan.currency !== currency) return null;
        if (plan.amountRule !== "fixed" && plan.amountRule !== "incremental") return null;
        if (plan.activeFrom > period.start) return null;
        if (plan.activeTo !== null && plan.activeTo < period.start) return null;
        // An incremental plan's stored amount is only its first period's; the
        // report compounds the step from there, so the projection has to
        // compound it the same way or the two surfaces answer one month with
        // two figures — and the projection's error grows every period. No
        // override chain exists out here in the future, so the closed form
        // over the period count is exactly the report's fold.
        return plan.amountRule === "incremental"
          ? decimal(plan.amount).times(
              decimal("1")
                .plus(decimal(plan.rulePercent ?? ZERO).div(100))
                .pow(periodsBetween(parsed.periodUnit, plan.activeFrom, period.start)),
            )
          : decimal(plan.amount);
      };
      let budgeted = decimal(ZERO);
      let uncovered = decimal(ZERO);
      // The categories first, and what each one intends and leaves uncovered
      // kept, because a group's budget counts only for what they do not.
      const byCategory = new Map<string, { intended: Decimal; gap: Decimal }>();
      for (const plan of plans) {
        if (plan.categoryId === null) continue;
        const intended = intendedBy(plan);
        if (!intended) continue;
        const gap = atLeastZero(intended.minus(coveredIn(plan.categoryId)));
        byCategory.set(plan.categoryId, { intended, gap });
        budgeted = budgeted.plus(intended);
        uncovered = uncovered.plus(gap);
      }
      for (const plan of plans) {
        // A group that is the sum of its categories holds no plan of its own;
        // one left over from before it became one would count them twice.
        if (plan.groupId === null || plan.groupPolicy === "sum_of_children") continue;
        const intended = intendedBy(plan);
        if (!intended) continue;
        // A group's budget is a second plan over its categories' spending, so
        // adding both would intend the same money twice, and leaving it out,
        // which is what this did, projected a household that budgets only by
        // group as intending to spend nothing at all. What it adds is whatever
        // its own categories have not said already — the reading `toAssign` takes
        // of a group's envelope in `budgets.ts`.
        const members = membersOf.get(plan.groupId) ?? [];
        const sumOver = (of: (categoryId: string) => Decimal) =>
          members.reduce((total, member) => total.plus(of(member)), decimal(ZERO));
        const planned = sumOver((member) => byCategory.get(member)?.intended ?? decimal(ZERO));
        const gaps = sumOver((member) => byCategory.get(member)?.gap ?? decimal(ZERO));
        budgeted = budgeted.plus(atLeastZero(intended.minus(planned)));
        uncovered = uncovered.plus(
          atLeastZero(atLeastZero(intended.minus(sumOver(coveredIn))).minus(gaps)),
        );
      }
      // What history says this period would cost, less whatever is already in
      // it. Same shape as the budget arm above and for the same reason: a
      // category covered by a dated recurrence is already counted, and adding
      // its average on top would spend the rent twice.
      let uncoveredHistory = decimal(ZERO);
      let uncoveredIncome = decimal(ZERO);
      if (parsed.basis === "recurring_and_history") {
        for (const [key, amount] of typicalSpendingByCategory) {
          const [keyCurrency, categoryId] = key.split(":");
          if (keyCurrency !== currency || !categoryId) continue;
          uncoveredHistory = uncoveredHistory.plus(
            atLeastZero(decimal(amount).minus(coveredIn(categoryId))),
          );
        }
        // The same subtraction on the income side: a salary that a recurrence
        // schedules, an entry dates ahead, or this period has already been paid
        // is counted, so only the part history saw and none of those has is
        // added.
        uncoveredIncome = atLeastZero(
          decimal(typicalIncomeByCurrency.get(currency) ?? ZERO)
            .minus(bucket.earned)
            .minus(
              period.start === firstPeriod?.start
                ? (receivedThisPeriod.get(currency) ?? ZERO)
                : ZERO,
            ),
        );
      }
      const spending = decimal(bucket.spending)
        .plus(parsed.basis === "recurring_and_budgets" ? uncovered : decimal(ZERO))
        .plus(uncoveredHistory);
      const income = decimal(bucket.income).plus(uncoveredIncome);
      // What history put into each total, held to the total. A refund dated in
      // the period can leave the rest of it below zero, and then the average is
      // larger than the figure it is printed as a part of.
      const partOf = (part: Decimal, whole: Decimal) =>
        canonicalDecimal(part.cmp(whole) > 0 ? atLeastZero(whole) : part);
      const openingBalance = canonicalDecimal(running);
      running = running.plus(income).minus(spending);
      rows.push({
        periodStart: period.start,
        start: period.start,
        end: period.end,
        openingBalance,
        expectedIncome: canonicalDecimal(income),
        expectedSpending: canonicalDecimal(spending),
        typicalSpending: partOf(uncoveredHistory, spending),
        typicalIncome: partOf(uncoveredIncome, income),
        budgetedSpending: canonicalDecimal(budgeted),
        uncoveredBudget: canonicalDecimal(uncovered),
        projectedBalance: canonicalDecimal(running),
        occurrences: bucket.occurrences,
        datedEntries: bucket.datedEntries,
      });
    }
    result.push({ currency, openingBalance: canonicalDecimal(opening), periods: rows });
  }

  return {
    from,
    periodUnit: parsed.periodUnit,
    basis: parsed.basis,
    currencies: result,
    // One entry per recurrence, however many reasons it gave.
    unprojectable: unprojectable.filter(
      (entry, index) => unprojectable.findIndex((other) => other.id === entry.id) === index,
    ),
    otherPeriodUnits: await otherUnits(actor, parsed.periodUnit),
  };
}
