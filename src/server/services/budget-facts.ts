import { and, asc, eq, isNotNull, type SQL, sql } from "drizzle-orm";
import type {
  Actor,
  BudgetGroupPolicy,
  BudgetPeriodUnit,
  BudgetSubjectKind,
} from "../../shared/domain.js";
import { addPeriods, type MonthStarts, type Period, periodAt } from "../../shared/periods.js";
import type { Database, DbTransaction } from "../db/client.js";
import {
  budgetEntries,
  budgetPlans,
  categories,
  categoryGroups,
  type BudgetEntryRow,
  type BudgetPlanRow,
} from "../db/schema.js";
import { foldBudget, type FoldedPeriod, type FoldFacts } from "./budget-fold.js";
import { canonicalDecimal, decimal } from "./helpers.js";
import { archivedExclusion, type PeriodBuckets, periodBuckets, withClause } from "./report-sql.js";

/**
 * What the books say about the periods a budget runs over.
 *
 * `budget-fold.ts` works a budget out and reads nothing, so something has to
 * read for it, and more than one page asks. The report has its own query, for
 * the rows it draws, and shares the two expressions here that decide what a
 * period spent and what came in. The year, a move and a change part-way read
 * through `readBudgets` and `foldFacts`, so what a month allows is one answer
 * wherever it is asked.
 */

type Executor = Database | DbTransaction;
type Archived = ReturnType<typeof archivedExclusion>;

/**
 * Signed postings on the expense counter-account, bucketed the way the grid is,
 * as a `spend` table for a query to read.
 *
 * A refund is negative here and lowers the category it came back to, which is
 * why nothing that reads this mentions refunds.
 *
 * Both ends are the periods a window touches and not the dates it was asked
 * for. Widening only the front was the same defect with the sign flipped: a
 * July asked for to the 10th reported ten days of spending against the whole
 * month's limit, under a heading naming the whole month. Bounded above by today
 * as well, because money dated later has not moved.
 */
export function spendingCte(
  userId: string,
  { keyOf }: PeriodBuckets,
  window: { from: string; to: string },
  archived: Archived,
): SQL {
  return sql`spend as (
    select
      ${keyOf(sql`p.date`)} as period_start,
      case when p.leg_id is not null then l.category_id else t.category_id end
        as category_id,
      p.currency,
      sum(p.amount) as actual
    from posting p
    join ledger_account a
      on a.user_id = p.user_id
      and a.id = p.account_id
      and a.system_kind = 'expense'
    left join transaction_leg l
      on l.user_id = p.user_id
      and l.id = p.leg_id
    left join ledger_transaction t
      on p.leg_id is null
      and t.user_id = p.user_id
      and t.id = p.transaction_id
    ${archived.join}
    where p.user_id = ${userId}
      and p.date >= ${window.from}::date
      and p.date <= ${window.to}::date
      ${archived.filter}
    group by 1, 2, 3
  )`;
}

export const incomeKey = (periodKey: string, currency: string) => `${periodKey}:${currency}`;

/**
 * What came in, per period and currency, from the income counter-account: from
 * the period with key `from` to the day `to`.
 */
export async function incomeByPeriod(
  db: Executor,
  actor: Actor,
  monthStarts: MonthStarts,
  unit: BudgetPeriodUnit,
  window: { from: string; to: string },
  archived: Archived,
) {
  // A caller asks from the period before its first, and before the first there is
  // comes the year 0, which PostgreSQL refuses a date in.
  const { start } = periodAt(monthStarts, unit, window.from);
  const from = start < "0001-01-01" ? "0001-01-01" : start;
  const { keyOf } = periodBuckets(monthStarts, unit, from, window.to);
  const rows = await db.execute(sql`
    ${withClause(archived.cte)}
    select
      ${keyOf(sql`p.date`)}::text as period_start,
      p.currency as currency,
      (-sum(p.amount))::text as income
    from posting p
    join ledger_account a
      on a.user_id = p.user_id and a.id = p.account_id and a.system_kind = 'income'
    ${archived.join}
    where p.user_id = ${actor.userId}
      and p.date >= ${from}::date
      and p.date <= ${window.to}::date
      ${archived.filter}
    group by 1, 2
  `);
  return new Map(
    rows.rows.map((row) => [
      incomeKey(String(row.period_start), String(row.currency)),
      String(row.income),
    ]),
  );
}

/**
 * What crossed the edge of the budget without being spent or earned, per period
 * and currency: from the period with key `from` to the day `to`, as
 * `incomeByPeriod` is.
 *
 * A transfer is read from its half inside the budget, so one between currencies
 * is counted in the currency the budget lost. A part of a split is read from
 * the part, because the rest of that entry is spending the report has already.
 * Where an entry has been moved since, what it left behind comes to nothing.
 */
export async function movedOutByPeriod(
  db: Executor,
  actor: Actor,
  monthStarts: MonthStarts,
  unit: BudgetPeriodUnit,
  window: { from: string; to: string },
) {
  const from = periodAt(monthStarts, unit, window.from).start;
  const { keyOf } = periodBuckets(monthStarts, unit, from, window.to);
  const { rows } = await db.execute(sql`
    select
      ${keyOf(sql`p.date`)}::text as period_start,
      p.currency as currency,
      sum(case when a.in_budget then -p.amount else p.amount end)::text as moved_out
    from posting p
    join ledger_account a
      on a.user_id = p.user_id and a.id = p.account_id and a.system_kind is null
    join ledger_transaction t
      on t.user_id = p.user_id and t.id = p.transaction_id
    join ledger_account far
      on far.user_id = p.user_id
      and far.system_kind is null
      and far.in_budget <> a.in_budget
      and far.id = case
        when p.leg_id is not null then coalesce(t.source_account_id, t.destination_account_id)
        when t.source_account_id = a.id then t.destination_account_id
        else t.source_account_id
      end
    where p.user_id = ${actor.userId}
      and (a.in_budget or p.leg_id is not null)
      and p.date >= ${from}::date
      and p.date <= ${window.to}::date
    group by 1, 2
  `);
  return new Map(
    rows.map((row) => [
      incomeKey(String(row.period_start), String(row.currency)),
      String(row.moved_out),
    ]),
  );
}

/** What a budget is about. */
export type BudgetSubject = { kind: BudgetSubjectKind; id: string };

/** One subject's budgets in one currency and period length, in time order. */
export type Budget = {
  subject: BudgetSubject;
  currency: string;
  periodUnit: BudgetPeriodUnit;
  plans: BudgetPlanRow[];
  /** The amounts set for one period, by that period's key. */
  entries: Map<string, BudgetEntryRow>;
};

export const subjectOf = (row: {
  categoryId: string | null;
  groupId: string | null;
}): BudgetSubject =>
  row.groupId !== null
    ? { kind: "group", id: row.groupId }
    : { kind: "category", id: row.categoryId! };

/** Every budget this person has, or the ones about one subject. */
export async function readBudgets(
  db: Executor,
  actor: Actor,
  only: { subject?: BudgetSubject; currency?: string; periodUnit?: BudgetPeriodUnit } = {},
): Promise<Budget[]> {
  const about = <Table extends typeof budgetPlans | typeof budgetEntries>(table: Table) =>
    and(
      eq(table.userId, actor.userId),
      only.subject &&
        eq(only.subject.kind === "group" ? table.groupId : table.categoryId, only.subject.id),
      only.currency === undefined ? undefined : eq(table.currency, only.currency),
      only.periodUnit === undefined ? undefined : eq(table.periodUnit, only.periodUnit),
    );
  const plans = await db
    .select()
    .from(budgetPlans)
    .where(about(budgetPlans))
    .orderBy(asc(budgetPlans.activeFrom), asc(budgetPlans.id));
  const entries = await db.select().from(budgetEntries).where(about(budgetEntries));
  const budgets = new Map<string, Budget>();
  const budgetFor = (row: BudgetPlanRow | BudgetEntryRow) => {
    const subject = subjectOf(row);
    const key = [subject.kind, subject.id, row.currency, row.periodUnit].join(":");
    const found = budgets.get(key);
    if (found) return found;
    const fresh: Budget = {
      subject,
      currency: row.currency,
      periodUnit: row.periodUnit,
      plans: [],
      entries: new Map(),
    };
    budgets.set(key, fresh);
    return fresh;
  };
  for (const plan of plans) budgetFor(plan).plans.push(plan);
  for (const entry of entries) budgetFor(entry).entries.set(entry.periodStart, entry);
  return [...budgets.values()];
}

export type BudgetGroups = {
  groups: { id: string; name: string; policy: BudgetGroupPolicy }[];
  /** Which group each category is filed under. */
  groupOf: ReadonlyMap<string, string>;
  membersOf: (groupId: string) => readonly string[];
};

/** Which categories belong to which group, and how each group is budgeted. */
export async function readGroups(db: Executor, actor: Actor): Promise<BudgetGroups> {
  const groups = await db
    .select({ id: categoryGroups.id, name: categoryGroups.name, policy: categoryGroups.policy })
    .from(categoryGroups)
    .where(eq(categoryGroups.userId, actor.userId))
    .orderBy(asc(categoryGroups.name));
  const members =
    groups.length === 0
      ? []
      : await db
          .select({ id: categories.id, groupId: categories.groupId })
          .from(categories)
          .where(and(eq(categories.userId, actor.userId), isNotNull(categories.groupId)));
  const groupOf = new Map<string, string>();
  const byGroup = new Map<string, string[]>();
  for (const { id, groupId } of members) {
    if (groupId === null) continue;
    groupOf.set(id, groupId);
    byGroup.set(groupId, [...(byGroup.get(groupId) ?? []), id]);
  }
  return { groups, groupOf, membersOf: (groupId) => byGroup.get(groupId) ?? [] };
}

const spentKey = (periodKey: string, currency: string, categoryId: string | null) =>
  `${periodKey}:${currency}:${categoryId ?? ""}`;

export type BudgetFacts = {
  monthStarts: MonthStarts;
  unit: BudgetPeriodUnit;
  /** The last day counted, which is never after today. */
  to: string;
  spent: { periodKey: string; currency: string; categoryId: string | null; amount: string }[];
  /** What some categories spent between them in one period. */
  spentOn: (periodKey: string, currency: string, categoryIds: readonly (string | null)[]) => string;
  income: ReadonlyMap<string, string>;
};

/**
 * What was spent and what came in over a run of periods, from the one with key
 * `from` to the day `to`.
 *
 * Money that went through an account since archived counts, as it does in the
 * report unless somebody asks it not to: a budget was never about an account.
 */
export async function readBudgetFacts(
  db: Executor,
  actor: Actor,
  monthStarts: MonthStarts,
  unit: BudgetPeriodUnit,
  window: { from: string; to: string },
): Promise<BudgetFacts> {
  const archived = archivedExclusion(actor.userId, true);
  const days = { from: periodAt(monthStarts, unit, window.from).start, to: window.to };
  const buckets = periodBuckets(monthStarts, unit, days.from, days.to);
  const rows = await db.execute(sql`
    ${withClause(spendingCte(actor.userId, buckets, days, archived))}
    select period_start::text as period_start, category_id, currency, actual::text as actual
    from spend
    where actual <> 0
  `);
  const spent = rows.rows.map((row) => ({
    periodKey: String(row.period_start),
    currency: String(row.currency),
    categoryId: row.category_id === null ? null : String(row.category_id),
    amount: canonicalDecimal(String(row.actual)),
  }));
  const byKey = new Map(
    spent.map((row) => [spentKey(row.periodKey, row.currency, row.categoryId), row.amount]),
  );
  return {
    monthStarts,
    unit,
    to: window.to,
    spent,
    spentOn: (periodKey, currency, categoryIds) =>
      canonicalDecimal(
        categoryIds.reduce(
          (total, id) => total.plus(byKey.get(spentKey(periodKey, currency, id)) ?? "0"),
          decimal("0"),
        ),
      ),
    // One period earlier than the first, because a share-of-income plan's own
    // first period asks about the period before it.
    income: await incomeByPeriod(
      db,
      actor,
      monthStarts,
      unit,
      { from: addPeriods(unit, window.from, -1), to: window.to },
      archived,
    ),
  };
}

/** One budget folded over a run of periods, some of which may not be over. */
export function foldFacts(
  budget: Budget,
  periods: readonly Period[],
  facts: BudgetFacts,
  groups: Pick<BudgetGroups, "membersOf">,
  today: string,
): FoldedPeriod<BudgetPlanRow>[] {
  const { subject, currency, periodUnit } = budget;
  const members = subject.kind === "group" ? groups.membersOf(subject.id) : [subject.id];
  const factsOf = ({ key, start, end }: Period): FoldFacts => {
    const entry = budget.entries.get(key);
    return {
      spent: facts.spentOn(key, currency, members),
      entry: entry === undefined ? null : canonicalDecimal(entry.amount),
      previousIncome:
        facts.income.get(incomeKey(addPeriods(periodUnit, key, -1), currency)) ?? null,
      // The report calls a period over on its last day, and so does this.
      ...(end <= today ? {} : { ahead: start > today ? ("later" as const) : ("running" as const) }),
    };
  };
  return foldBudget(facts.monthStarts, periodUnit, budget.plans, periods, factsOf, budget.entries);
}
