import { and, eq, isNull, sql } from "drizzle-orm";
import type { Actor, BudgetPeriodUnit, BudgetSubjectKind } from "../../shared/domain.js";
import { compareCurrencies } from "../../shared/domain.js";
import { dueDateAfter } from "../../shared/budget-funds.js";
import {
  addPeriods,
  type Period,
  periodAt,
  periodOf,
  periodsBetween,
  periodsFrom,
} from "../../shared/periods.js";
import { todayIn } from "../../shared/recurrence-dates.js";
import { getDb } from "../db/client.js";
import { categories, transactions } from "../db/schema.js";
import { readBudgets, readGroups } from "./budget-facts.js";
import { periodView, type PeriodView } from "./budgets.js";
import { canonicalDecimal, currencyPlaces, decimal } from "./helpers.js";
import { getPreferences } from "./preferences.js";
import { periodBuckets } from "./report-sql.js";

/**
 * What somebody has really been spending, as budgets they could set.
 *
 * Every figure is over the same months, the last twelve that are finished, or as
 * many whole ones as the ledger covers. Never from a category's own first entry
 * on, which is the rule two well-known products use: a $1,200 bill paid once,
 * three months ago, averages $400 a month that way and is $100.
 *
 * Three figures beside each other rather than one: the average, the highest
 * month and how many months had any. A single large purchase raises an average
 * and nothing in the average says so; the other two do.
 */

/** A year, because a shorter look back never sees a bill that comes once in one. */
const MONTHS_LOOKED_AT = 12;

/** How many times a year is still a bill to save up for rather than a monthly cost. */
const MOST_TIMES_A_YEAR = 4;

type SuggestedFund = {
  /**
   * The month to start it in: the one under way, or the next where this month's
   * bill is already paid. A fund is charged with everything spent in a month it
   * covers, so one begun beside a $1,200 bill nobody had saved for opened that
   * much short and asked $192 a month for the next one, which is $100 a month.
   */
  activeFrom: string;
  targetAmount: string;
  /** The day the next one is due, going by the last. */
  targetDate: string;
  targetRepeatMonths: number;
};

type BudgetSuggestion = {
  categoryId: string;
  category: string;
  currency: string;
  /** What it came to, over every month counted and not only the ones it was spent in. */
  average: string;
  highest: { amount: string } & PeriodView;
  /** How many of the months counted had spending in them. */
  monthsWithSpending: number;
  /** A monthly amount: the average, at the currency's own precision. */
  monthly: { amount: string };
  /** What to save up instead, for a bill that comes a few times a year. */
  fund: SuggestedFund | null;
  /** The standing budgets it already has now or later, which this offers nothing beside. */
  budgets: { id: string; periodUnit: BudgetPeriodUnit; activeFrom: string; start: string }[];
  /** The group it is in, when that group holds a budget that already covers it. */
  coveredBy: { groupId: string; name: string } | null;
};

export type BudgetSuggestionsView = {
  /** How many finished months the figures are over. */
  months: number;
  start: string | null;
  end: string | null;
  /** The month a budget set up from this starts in, but for a fund that names its own. */
  startsIn: PeriodView;
  /**
   * With no finished month to go by, the last day of the first one there will
   * be. Null when there is one already, and when nothing is in the books at all.
   */
  firstMonthEnds: string | null;
  suggestions: BudgetSuggestion[];
  /** Spending filed under no category, which no budget can be about. */
  uncategorized: { currency: string; average: string }[];
};

/** An average at the precision its currency is spent in: its extra digits are the division's. */
function atOwnPrecision(amount: ReturnType<typeof decimal>, currency: string) {
  const places = currencyPlaces(currency);
  const rounded = amount.toDecimalPlaces(places);
  // The least there is of it, or a budget offered for something that costs
  // money would be a budget of nothing.
  return canonicalDecimal(rounded.cmp(0) > 0 ? rounded : decimal(`1e-${places}`));
}

type Month = { key: string; spent: ReturnType<typeof decimal>; lastSpent: string };

/**
 * A bill that comes a few times a year, evenly, as a fund to save for it.
 *
 * Only over a full year. In five months of history one payment may be yearly or
 * may be the first of a monthly one, and there is nothing to tell them apart by.
 */
function fundFor(
  monthsCounted: number,
  spentIn: readonly Month[],
  highest: Month,
  running: Period,
): SuggestedFund | null {
  // The month under way counts for when the last one was and for nothing else:
  // a yearly bill paid a week ago is next due in a year and not today.
  const finished = spentIn.filter(({ key }) => key < running.key);
  if (monthsCounted < MONTHS_LOOKED_AT || finished.length === 0) return null;
  if (finished.length > MOST_TIMES_A_YEAR) return null;
  const targetRepeatMonths = MONTHS_LOOKED_AT / finished.length;
  const even = finished
    .slice(1)
    .every(
      ({ key }, before) =>
        Math.abs(periodsBetween("month", finished[before]!.key, key) - targetRepeatMonths) <= 1,
    );
  if (!even) return null;
  const last = spentIn.at(-1)!;
  // A turn that has already gone by was missed, and the next is what to save for.
  let turn = 1;
  while (dueDateAfter(last.lastSpent, targetRepeatMonths, turn) < running.start) turn += 1;
  return {
    activeFrom: last.key === running.key ? addPeriods("month", running.key, 1) : running.key,
    targetAmount: canonicalDecimal(highest.spent),
    targetDate: dueDateAfter(last.lastSpent, targetRepeatMonths, turn),
    targetRepeatMonths,
  };
}

export async function getBudgetSuggestions(actor: Actor): Promise<BudgetSuggestionsView> {
  const { timezone, defaultCurrency, monthStarts } = await getPreferences(actor);
  const today = todayIn(timezone);
  const running = periodOf(monthStarts, "month", today);
  const monthOf = (key: string) => periodView(monthStarts, "month", key);
  const [first] = await getDb()
    .select({ date: sql<string | null>`min(${transactions.date})::text` })
    .from(transactions)
    .where(and(eq(transactions.userId, actor.userId), isNull(transactions.deletedAt)));
  const firstMonth = first?.date ? periodOf(monthStarts, "month", first.date) : null;
  // The month the ledger starts in is counted only if it starts on its first
  // day. One it starts part-way through spent more than the ledger knows.
  const firstWhole =
    firstMonth && first?.date
      ? first.date === firstMonth.start
        ? firstMonth.key
        : addPeriods("month", firstMonth.key, 1)
      : running.key;
  const months = Math.min(MONTHS_LOOKED_AT, periodsBetween("month", firstWhole, running.key));
  if (months < 1) {
    return {
      months: 0,
      start: null,
      end: null,
      startsIn: monthOf(running.key),
      firstMonthEnds: firstMonth === null ? null : monthOf(firstWhole).end,
      suggestions: [],
      uncategorized: [],
    };
  }
  const counted = periodsFrom(
    monthStarts,
    "month",
    addPeriods("month", running.key, -months),
    addPeriods("month", running.key, -1),
  );
  const start = counted[0]!.start;
  const { keyOf } = periodBuckets(monthStarts, "month", start, today);

  // By month, on the month budgets are kept by, and through today, because the
  // month under way says when a bill last came. Archived accounts count: the
  // spending was somebody's, whichever card it went on.
  // By day first: a deleted entry nets to nothing on its own day and still has a
  // posting there, and a bill last came on a day something was really spent.
  const rows = await getDb().execute(sql`
    with by_day as (
      select
        p.date as date,
        case when p.leg_id is not null then l.category_id else t.category_id end as category_id,
        p.currency as currency,
        sum(p.amount) as spent
      from posting p
      join ledger_account a
        on a.user_id = p.user_id and a.id = p.account_id and a.system_kind = 'expense'
      left join transaction_leg l on l.user_id = p.user_id and l.id = p.leg_id
      left join ledger_transaction t
        on p.leg_id is null and t.user_id = p.user_id and t.id = p.transaction_id
      where p.user_id = ${actor.userId}
        and p.date >= ${start}::date
        and p.date <= ${today}::date
      group by 1, 2, 3
    )
    select
      ${keyOf(sql`d.date`)}::text as month,
      d.category_id as category_id,
      d.currency as currency,
      sum(d.spent)::text as spent,
      (max(d.date) filter (where d.spent > 0))::text as last_spent
    from by_day d
    group by 1, 2, 3
    having sum(d.spent) <> 0
    order by 1
  `);
  const spending = new Map<string, Month[]>();
  for (const row of rows.rows) {
    const key = `${String(row.currency)}:${row.category_id === null ? "" : String(row.category_id)}`;
    const month: Month = {
      key: String(row.month),
      spent: decimal(String(row.spent)),
      lastSpent: String(row.last_spent ?? row.month),
    };
    spending.set(key, [...(spending.get(key) ?? []), month]);
  }

  const named = new Map(
    (
      await getDb()
        .select({
          id: categories.id,
          name: categories.name,
          kind: categories.kind,
          archivedAt: categories.archivedAt,
        })
        .from(categories)
        .where(eq(categories.userId, actor.userId))
    ).map((row) => [row.id, row]),
  );
  const budgets = await readBudgets(getDb(), actor);
  const { groups, groupOf } = await readGroups(getDb(), actor);
  const standing = (kind: BudgetSubjectKind, id: string, currency: string) =>
    budgets
      .filter(
        ({ subject, currency: its }) =>
          subject.kind === kind && subject.id === id && its === currency,
      )
      .flatMap(({ plans }) => plans)
      .filter(
        ({ periodUnit, activeTo }) =>
          activeTo === null || periodAt(monthStarts, periodUnit, activeTo).end >= today,
      );

  const suggestions: BudgetSuggestion[] = [];
  const uncategorized: BudgetSuggestionsView["uncategorized"] = [];
  for (const [key, monthsOf] of spending) {
    const [currency, categoryId] = key.split(":") as [string, string];
    const finished = monthsOf.filter((month) => month.key < running.key);
    const total = finished.reduce((sum, { spent }) => sum.plus(spent), decimal("0"));
    // Refunds come off, so what came back in full was not spent.
    if (total.cmp(0) <= 0) continue;
    const average = total.div(months);
    if (!categoryId) {
      uncategorized.push({ currency, average: canonicalDecimal(average) });
      continue;
    }
    const category = named.get(categoryId);
    if (!category || category.kind === "income" || category.archivedAt !== null) continue;
    const spentIn = monthsOf.filter(({ spent }) => spent.cmp(0) > 0);
    const spentInFinished = finished.filter(({ spent }) => spent.cmp(0) > 0);
    // The first of two the same, so the month named does not depend on which
    // was read first.
    const highest = spentInFinished.reduce((most, month) =>
      month.spent.cmp(most.spent) > 0 ? month : most,
    );
    const group = groups.find(({ id }) => id === groupOf.get(categoryId));
    suggestions.push({
      categoryId,
      category: category.name,
      currency,
      average: canonicalDecimal(average),
      highest: { amount: canonicalDecimal(highest.spent), ...monthOf(highest.key) },
      monthsWithSpending: spentInFinished.length,
      monthly: { amount: atOwnPrecision(average, currency) },
      fund: fundFor(months, spentIn, highest, running),
      budgets: standing("category", categoryId, currency).map(({ id, periodUnit, activeFrom }) => ({
        id,
        periodUnit,
        activeFrom,
        start: periodAt(monthStarts, periodUnit, activeFrom).start,
      })),
      coveredBy:
        group && standing("group", group.id, currency).length > 0
          ? { groupId: group.id, name: group.name }
          : null,
    });
  }
  const byCurrency = compareCurrencies(defaultCurrency);
  return {
    months,
    start,
    end: counted.at(-1)!.end,
    startsIn: monthOf(running.key),
    firstMonthEnds: null,
    // The most first in each currency, which is the order somebody setting a
    // budget works down.
    suggestions: suggestions.sort(
      (left, right) =>
        byCurrency(left.currency, right.currency) ||
        decimal(right.average).cmp(left.average) ||
        left.category.localeCompare(right.category),
    ),
    uncategorized: uncategorized.sort((left, right) => byCurrency(left.currency, right.currency)),
  };
}
