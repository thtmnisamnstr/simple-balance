import { and, eq, isNull, sql } from "drizzle-orm";
import type {
  Actor,
  BudgetGroupPolicy,
  BudgetPeriodState,
  BudgetPeriodUnit,
  BudgetSubjectKind,
} from "../../shared/domain.js";
import {
  BUDGET_YEARS,
  budgetYearQuerySchema,
  compareCurrencies,
  MAX_ROLLOVER_PERIODS,
} from "../../shared/domain.js";
import { addPeriods, type Period, periodAt, periodOf, periodsFrom } from "../../shared/periods.js";
import { todayIn } from "../../shared/recurrence-dates.js";
import { getDb } from "../db/client.js";
import { categories, transactions } from "../db/schema.js";
import {
  type Budget,
  type BudgetFacts,
  type BudgetGroups,
  foldFacts,
  readBudgetFacts,
  readBudgets,
  readGroups,
} from "./budget-facts.js";
import { againstBudget } from "./budgets.js";
import { canonicalDecimal, decimal } from "./helpers.js";
import { getPreferences } from "./preferences.js";

/**
 * A year of budgets on one page: what each was, and what became of it.
 *
 * A finished month says what was spent beside what was planned. The one under
 * way says both so far. A later one says what is planned, and nothing else is
 * known about it: spending stops at today, here as everywhere.
 *
 * The plans are the fold's, run on past today, so a month here says what the
 * budget page will say when it comes. All that is assumed is what a budget
 * itself says: an amount, a step, an amount set for one month, and that a bill
 * being saved for comes on its date. An amount that will be worked out from
 * spending or from income is not known until there is some, and says so.
 *
 * A budget by the quarter or the year is laid out over the months it covers. One
 * by the week belongs to no month, so it is named as left out rather than
 * divided into a figure nobody set.
 */

/** The lengths that fit a year of months, in the order the page draws them. */
const LAID_OUT = ["month", "quarter", "year"] as const;
type LaidOutUnit = (typeof LAID_OUT)[number];

/**
 * One budget in one period, in the order the section names its periods in. It
 * does not name the period again, because a year of forty categories says it
 * five hundred times over to a model that is paying for each.
 */
type BudgetYearCell = {
  /** Null where nothing was budgeted, and where nobody can say yet. */
  planned: string | null;
  /** Null for a period that has not started. */
  spent: string | null;
  /** Budgeted by a rule that reads figures which are not in yet. */
  undecided?: true;
};

/**
 * The year so far, over finished periods only.
 *
 * Planned, spent and left are about the same periods, or left would be a
 * difference between two things nobody can see. So a budget that began in June
 * is counted from June, and what went on the category before is in
 * `spentWithoutBudget` rather than taken off a plan that did not cover it.
 */
type BudgetYearSoFar = {
  planned: string | null;
  spent: string;
  left: string | null;
  /** How many finished periods the three are over. */
  periods: number;
  /** Spending in finished periods with no budget, for a row that has one in others. */
  spentWithoutBudget: string;
};

type BudgetYearRow = {
  kind: BudgetSubjectKind;
  /** Null for spending filed under no category. */
  id: string | null;
  name: string;
  /** The group a category is in, so it can be drawn under it. */
  groupId: string | null;
  policy: BudgetGroupPolicy | null;
  cells: BudgetYearCell[];
  soFar: BudgetYearSoFar;
  /**
   * What the first period of the year started with, for a budget that carries.
   * It is not part of the year's plan, and what is left is without it.
   */
  carriedIn: string | null;
};

type BudgetYearSection = {
  periodUnit: LaidOutUnit;
  periods: { periodStart: string; start: string; end: string; state: BudgetPeriodState }[];
  rows: BudgetYearRow[];
  /**
   * What these budgets come to between them, period by period, with nothing
   * counted twice: a group's budget and its categories' are two plans over one
   * set of spending. Spending no budget covers is in the rows and not in here.
   */
  total: { cells: BudgetYearCell[]; soFar: BudgetYearSoFar };
  /** The day a carry was cut short at, or null where every one is whole. */
  carryCutAt: string | null;
};

export type BudgetYearView = {
  year: number;
  start: string;
  end: string;
  /** The last day counted, which is never after today. */
  asOf: string;
  /** The years there is something to lay out, for a page to offer. */
  years: { first: number; last: number };
  currencies: { currency: string; sections: BudgetYearSection[] }[];
  /** Budgets by the week, which belong to no month and are not in the table. */
  leftOut: { name: string; currency: string; periodUnit: BudgetPeriodUnit }[];
};

const ZERO = "0";
const yearOf = (date: string) => Number(date.slice(0, 4));

const plus = (left: string, right: string | null) =>
  canonicalDecimal(decimal(left).plus(right ?? ZERO));

const stateOf = ({ start, end }: Period, today: string): BudgetPeriodState =>
  // The last day of a period finishes it, as the report's own `partial` has it.
  end <= today ? "finished" : start > today ? "later" : "running";

function soFarOf(cells: readonly BudgetYearCell[], states: readonly BudgetPeriodState[]) {
  const finished = cells.filter((_, at) => states[at] === "finished");
  const budgeted = finished.filter(({ planned }) => planned !== null);
  // A row with no budget at all says what it cost over every finished period.
  const counted = budgeted.length > 0 ? budgeted : finished;
  const planned =
    budgeted.length > 0 ? budgeted.reduce((total, cell) => plus(total, cell.planned), ZERO) : null;
  const spent = counted.reduce((total, cell) => plus(total, cell.spent), ZERO);
  const all = finished.reduce((total, cell) => plus(total, cell.spent), ZERO);
  return {
    planned,
    spent,
    left: planned === null ? null : canonicalDecimal(decimal(planned).minus(spent)),
    periods: counted.length,
    spentWithoutBudget: canonicalDecimal(decimal(all).minus(spent)),
  };
}

const waiting = (undecided: boolean | undefined) => (undecided ? { undecided: true as const } : {});

type Named = { id: string; name: string };

/** One length of budget in one currency, laid out over the year. */
function sectionOf(
  unit: LaidOutUnit,
  currency: string,
  year: { periods: readonly Period[]; states: readonly BudgetPeriodState[]; today: string },
  from: {
    budgets: readonly Budget[];
    facts: BudgetFacts;
    groups: BudgetGroups;
    named: readonly Named[];
    includeUnbudgeted: boolean;
  },
): BudgetYearSection | null {
  const { periods, states, today } = year;
  const { facts, groups } = from;
  const budgets = from.budgets.filter(
    (budget) => budget.currency === currency && budget.periodUnit === unit,
  );
  const spentCell = (at: number, ids: readonly (string | null)[]) =>
    states[at] === "later" ? null : facts.spentOn(periods[at]!.key, currency, ids);
  const unplanned = (ids: readonly (string | null)[]) =>
    periods.map((_, at): BudgetYearCell => ({ planned: null, spent: spentCell(at, ids) }));

  // Folded from where each budget began, so that a fund or a step is as far
  // along in January as it was, and no further back than the report folds.
  const furthest = addPeriods(unit, periods[0]!.key, -MAX_ROLLOVER_PERIODS);
  const last = periods.at(-1)!.key;
  let carryIsCut = false;
  const laidOut = (budget: Budget, ids: readonly string[]) => {
    const began = budget.plans[0]?.activeFrom ?? periods[0]!.key;
    const start = began > furthest ? began : furthest;
    const folded = new Map(
      foldFacts(
        budget,
        periodsFrom(
          facts.monthStarts,
          unit,
          start < periods[0]!.key ? start : periods[0]!.key,
          last,
        ),
        facts,
        groups,
        today,
      ).map((one) => [one.period.key, one]),
    );
    const carriedIn = folded.get(periods[0]!.key)?.carriedIn ?? null;
    carryIsCut ||=
      carriedIn !== null &&
      budget.plans.some(({ rollover, activeFrom }) => rollover && activeFrom < furthest);
    return {
      carriedIn,
      cells: unplanned(ids).map((cell, at): BudgetYearCell => {
        const one = folded.get(periods[at]!.key);
        return { ...cell, planned: one?.limit ?? null, ...waiting(one?.undecided) };
      }),
    };
  };

  const byCategory = new Map(
    budgets.flatMap((budget) =>
      budget.subject.kind === "category" ? [[budget.subject.id, budget] as const] : [],
    ),
  );
  const byGroup = new Map(
    budgets.flatMap((budget) =>
      budget.subject.kind === "group" ? [[budget.subject.id, budget] as const] : [],
    ),
  );
  const says = ({ cells }: { cells: readonly BudgetYearCell[] }) =>
    cells.some(
      ({ planned, undecided, spent }) =>
        planned !== null || undecided === true || (spent !== null && decimal(spent).cmp(0) !== 0),
    );
  // By the month alone, whatever else is budgeted: a category with no budget
  // has no length of its own, and listing it under every one would say its
  // spending three times over.
  const showsUnbudgeted = from.includeUnbudgeted && unit === "month";

  const categoryRows = from.named.flatMap(({ id, name }): BudgetYearRow[] => {
    const budget = byCategory.get(id);
    if (!budget && !showsUnbudgeted) return [];
    const { cells, carriedIn } = budget
      ? laidOut(budget, [id])
      : { cells: unplanned([id]), carriedIn: null };
    if (!says({ cells })) return [];
    return [
      {
        kind: "category",
        id,
        name,
        groupId: groups.groupOf.get(id) ?? null,
        policy: null,
        cells,
        soFar: soFarOf(cells, states),
        carriedIn,
      },
    ];
  });

  const groupRows = groups.groups.flatMap((group): BudgetYearRow[] => {
    const ids = groups.membersOf(group.id);
    const own = group.policy === "standalone" ? byGroup.get(group.id) : undefined;
    const members = categoryRows.filter(({ groupId }) => groupId === group.id);
    const budgetedMembers = members.filter(({ id }) => id !== null && byCategory.has(id));
    let laid: { cells: BudgetYearCell[]; carriedIn: string | null };
    if (own) laid = laidOut(own, ids);
    else if (group.policy === "sum_of_children" && budgetedMembers.length > 0) {
      laid = {
        carriedIn: null,
        // What its categories plan between them, and not known while one of
        // them is not: a sum with a piece missing reads as the whole of it.
        cells: unplanned(ids).map((cell, at) => {
          const plans = budgetedMembers.map(({ cells }) => cells[at]!);
          const undecided = plans.some((one) => one.undecided);
          const planned = plans.filter((one) => one.planned !== null);
          return {
            ...cell,
            ...waiting(undecided),
            planned:
              undecided || planned.length === 0
                ? null
                : planned.reduce((total, one) => plus(total, one.planned), ZERO),
          };
        }),
      };
    } else if (showsUnbudgeted) laid = { cells: unplanned(ids), carriedIn: null };
    else return [];
    if (!says(laid)) return [];
    return [
      {
        kind: "group",
        id: group.id,
        name: group.name,
        groupId: null,
        policy: group.policy,
        cells: laid.cells,
        soFar: soFarOf(laid.cells, states),
        carriedIn: laid.carriedIn,
      },
    ];
  });

  const unfiled = unplanned([null]);
  const unfiledRows: BudgetYearRow[] =
    showsUnbudgeted && says({ cells: unfiled })
      ? [
          {
            kind: "category",
            id: null,
            name: "Uncategorized",
            groupId: null,
            policy: null,
            cells: unfiled,
            soFar: soFarOf(unfiled, states),
            carriedIn: null,
          },
        ]
      : [];
  if (categoryRows.length + groupRows.length + unfiledRows.length === 0) return null;

  const row = (one: BudgetYearRow, at: number) => {
    const { planned, spent } = one.cells[at]!;
    return { limit: planned, available: planned, actual: spent ?? ZERO };
  };
  const totals = periods.map((_, at): BudgetYearCell => {
    // Something in it waits for figures, so what it all comes to does too.
    const undecided = [...categoryRows, ...groupRows].some(({ cells }) => cells[at]!.undecided);
    const against = againstBudget(
      {
        rows: categoryRows.map((one) => ({ categoryId: one.id, ...row(one, at) })),
        groups: groupRows.map((one) => ({
          groupId: one.id!,
          policy: one.policy!,
          ...row(one, at),
        })),
      },
      groups.groupOf,
    );
    return {
      planned: undecided ? null : (against?.budgeted ?? null),
      ...waiting(undecided),
      spent: states[at] === "later" ? null : (against?.spent ?? ZERO),
    };
  });

  return {
    periodUnit: unit,
    periods: periods.map(({ key, start, end }, at) => ({
      periodStart: key,
      start,
      end,
      state: states[at]!,
    })),
    // Each group with its categories under it, then the ones in no group.
    rows: [
      ...groupRows.flatMap((group) => [
        group,
        ...categoryRows.filter(({ groupId }) => groupId === group.id),
      ]),
      ...categoryRows.filter(
        ({ groupId }) => groupId === null || !groupRows.some(({ id }) => id === groupId),
      ),
      ...unfiledRows,
    ],
    total: { cells: totals, soFar: soFarOf(totals, states) },
    carryCutAt: carryIsCut ? periodAt(facts.monthStarts, unit, furthest).start : null,
  };
}

export async function getBudgetYear(actor: Actor, input: unknown): Promise<BudgetYearView> {
  const parsed = budgetYearQuerySchema.parse(input);
  const { timezone, defaultCurrency, monthStarts } = await getPreferences(actor);
  const today = todayIn(timezone);
  // The twelve months keyed January to December, so where a month starts on the
  // 25th the year begins in December and the one under way in the last week of
  // it is already the next.
  const yearHolding = (day: string) => yearOf(periodOf(monthStarts, "year", day).key);
  const year = parsed.year ?? yearHolding(today);
  const written = String(year).padStart(4, "0");
  const [firstMonth, lastMonth] = [`${written}-01-01`, `${written}-12-01`];
  const { start, end } = periodAt(monthStarts, "year", firstMonth);
  const asOf = end < today ? end : today;

  const [allBudgets, groups] = [
    await readBudgets(getDb(), actor),
    await readGroups(getDb(), actor),
  ];
  const named = await getDb()
    .select({ id: categories.id, name: categories.name })
    .from(categories)
    .where(eq(categories.userId, actor.userId))
    .orderBy(categories.name, categories.id);
  const [span] = await getDb()
    .select({ first: sql<string | null>`min(${transactions.date})::text` })
    .from(transactions)
    .where(and(eq(transactions.userId, actor.userId), isNull(transactions.deletedAt)));

  const sections = new Map<string, BudgetYearSection[]>();
  for (const unit of LAID_OUT) {
    const budgets = allBudgets.filter(({ periodUnit }) => periodUnit === unit);
    // Months are always read, because spending nobody budgeted is shown by them.
    if (budgets.length === 0 && !(unit === "month" && parsed.includeUnbudgeted)) continue;
    const periods = periodsFrom(
      monthStarts,
      unit,
      firstMonth,
      periodAt(monthStarts, unit, lastMonth).key,
    );
    const furthest = addPeriods(unit, firstMonth, -MAX_ROLLOVER_PERIODS);
    const began = budgets
      .flatMap(({ plans }) => plans.filter(readsItsPast).map(({ activeFrom }) => activeFrom))
      .reduce((earliest, one) => (one < earliest ? one : earliest), firstMonth);
    const facts = await readBudgetFacts(getDb(), actor, monthStarts, unit, {
      from: began > furthest ? began : furthest,
      to: asOf,
    });
    const laidOver = { periods, states: periods.map((one) => stateOf(one, today)), today };
    const currencies = new Set([
      ...budgets.map(({ currency }) => currency),
      ...facts.spent
        .filter(({ periodKey }) => periodKey >= firstMonth)
        .map(({ currency }) => currency),
    ]);
    for (const currency of currencies) {
      const section = sectionOf(unit, currency, laidOver, {
        budgets,
        facts,
        groups,
        named,
        includeUnbudgeted: parsed.includeUnbudgeted,
      });
      if (section) sections.set(currency, [...(sections.get(currency) ?? []), section]);
    }
  }

  const nameOf = new Map([
    ...named.map(({ id, name }) => [`category:${id}`, name] as const),
    ...groups.groups.map(({ id, name }) => [`group:${id}`, name] as const),
  ]);
  // Asked of the weeks alone, whose keys are days as these two are.
  const inYear = ({ plans, entries }: Budget) =>
    plans.some(({ activeFrom, activeTo }) => activeFrom <= end && (activeTo ?? end) >= start) ||
    [...entries.keys()].some((key) => key >= start && key <= end);
  const yearsWithSomething = [
    ...(span?.first ? [yearHolding(span.first)] : []),
    ...allBudgets.flatMap(({ periodUnit, plans, entries }) =>
      [...plans.map(({ activeFrom }) => activeFrom), ...entries.keys()].map((key) =>
        // The key of a week is a day, and it is in whichever year that day is.
        periodUnit === "week" ? yearHolding(key) : yearOf(key),
      ),
    ),
  ];
  const thisYear = yearHolding(today);
  const offered = (candidate: number) =>
    Math.min(Math.max(candidate, BUDGET_YEARS.first), BUDGET_YEARS.last);
  return {
    year,
    start,
    end,
    asOf,
    years: {
      first: offered(Math.min(thisYear, year, ...yearsWithSomething)),
      // One past this one, because the plan for next year is there to be read
      // before it comes, and any budget that starts later still.
      last: offered(Math.max(thisYear + 1, year, ...yearsWithSomething)),
    },
    currencies: [...sections.entries()]
      .sort(([left], [right]) => compareCurrencies(defaultCurrency)(left, right))
      .map(([currency, of]) => ({ currency, sections: of })),
    leftOut: allBudgets
      .filter((budget) => budget.periodUnit === "week" && inYear(budget))
      .map(({ subject, currency, periodUnit }) => ({
        name: nameOf.get(`${subject.kind}:${subject.id}`) ?? "A budget",
        currency,
        periodUnit,
      }))
      .sort((left, right) => left.name.localeCompare(right.name)),
  };
}

/** Whether what a budget plans depends on what happened before the year began. */
const readsItsPast = (plan: Budget["plans"][number]) =>
  plan.rollover || plan.amountRule !== "fixed";
