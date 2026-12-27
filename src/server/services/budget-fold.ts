import type { BudgetPeriodUnit } from "../../shared/domain.js";
import { type MonthStarts, type Period, periodsBetween } from "../../shared/periods.js";
import type { BudgetPlanRow } from "../db/schema.js";
import {
  billToCome,
  fundAsk,
  fundGoal,
  type FundGoal,
  type FundMemory,
  settleDue,
} from "./budget-fund.js";
import { canonicalDecimal, decimal } from "./helpers.js";

/**
 * What one budget allows in each of a run of periods, and what each hands on.
 *
 * Pure: it is given the plans, the periods in order and what happened in each,
 * and it reads nothing. That is what lets the report, the year page and the
 * months that have not come yet be one calculation. Two copies of a carry are
 * two answers to what is left in an envelope, and the page that shows March
 * beside November would be where they were seen to differ.
 *
 * The whole of rollover, sinking funds and envelopes is this loop. A period's
 * available money is its own limit plus what the period before handed it; what
 * it does not spend, it hands on; what it overspends, it hands on as a debt.
 * Nothing is stored, so turning rollover off tomorrow leaves no rows behind and
 * no figure that has to be recomputed.
 *
 * Three things it is careful about:
 *
 * A period with no active plan breaks the chain rather than passing the carry
 * through it. A budget that ended in March and another that starts in September
 * are two budgets, and joining them across the gap would hand six months of
 * "unspent" to a plan that never saw them.
 *
 * A cap applies in both directions and is applied to what is handed on rather
 * than to what was available, so a period that overspends by more than the cap
 * hands forward the cap's worth of debt and no more.
 *
 * A sinking fund's own limit is worked out here rather than read from the row,
 * because it depends on the carry: what is still needed, over the periods left.
 * That is why it cannot be a column and why the fold is the only place it can
 * live.
 */

type Amount = ReturnType<typeof decimal>;

const ZERO = "0";

export type FoldPlan = Pick<
  BudgetPlanRow,
  | "amount"
  | "activeFrom"
  | "activeTo"
  | "rollover"
  | "rolloverCap"
  | "targetAmount"
  | "targetDate"
  | "targetRepeatMonths"
  | "ruleLookback"
  | "rulePercent"
  | "priority"
  | "amountRule"
>;

export type FoldFacts = {
  /** What was spent on it, net of what came back. */
  spent: string;
  /** The amount somebody set for this one period, which no rule outranks. */
  entry: string | null;
  /**
   * What came in over the period before, for a share of income.
   *
   * A fact about the calendar rather than about this budget's history, so a
   * plan's first period reads the real period before it. Threading it through
   * the loop went wrong in both directions: a first period read null and
   * budgeted nothing, and a plan resuming after a gap read the last period the
   * previous plan saw, however long ago that was.
   */
  previousIncome: string | null;
  /**
   * Set on a period that is not over: the one under way, or one still to come.
   *
   * Only the year page looks past today, and it may assume two things. A fund's
   * bill arrives on its date, because the budget itself says it will, and
   * otherwise the months after it would go on saving for a bill already paid.
   * And an amount worked out from spending or income that has not happened is
   * not an amount yet, so it is said to be undecided rather than guessed.
   */
  ahead?: "running" | "later";
};

export type FoldedPeriod<Plan extends FoldPlan = FoldPlan> = {
  period: Period;
  /** The plan whose window covers it, or null where only an entry could. */
  plan: Plan | null;
  /** Null where nothing budgets it, or where nothing can say yet what it will be. */
  limit: string | null;
  /** Whether it is budgeted by a rule that reads figures which are not in yet. */
  undecided: boolean;
  /** Null unless the plan carries. Negative is a debt. */
  carriedIn: string | null;
  available: string | null;
  remaining: string | null;
  /** What it hands on, inside the cap. */
  carriedOut: string | null;
  /** Where a fund stands once this period is counted, and null for any other budget. */
  goal: FundGoal | null;
};

/** The amounts set for one period alone, by that period's key: every one the budget has. */
export type AmountsSet = ReadonlyMap<string, { amount: string }>;

/**
 * Whether a plan's figure depends on the periods before it, or it has an order
 * its row has to be told.
 *
 * A plain fixed budget is neither: it is its own amount every period, and it
 * passes nothing on. `rolloverPlans` asks the database the same question, so
 * that a report with none of these costs one query.
 */
const readsBackward = (plan: FoldPlan) =>
  plan.rollover || plan.amountRule !== "fixed" || plan.priority !== 0;

export function foldBudget<Plan extends FoldPlan>(
  starts: MonthStarts,
  unit: BudgetPeriodUnit,
  plans: readonly Plan[],
  periods: readonly Period[],
  factsOf: (period: Period) => FoldFacts,
  amountsSet: AmountsSet,
): FoldedPeriod<Plan>[] {
  let carry = decimal(ZERO);
  // What earlier periods of this same budget did, which is what the derived
  // rules are about: an average of what was spent, a step up from what was
  // budgeted, and which bill of a fund's a period's spending paid.
  let memory: FundMemory = { spending: [], reached: [] };
  let previousLimit: string | null = null;
  let previousPlan: Plan | null = null;

  return periods.map((period) => {
    const facts = factsOf(period);
    const spent = decimal(facts.spent);
    const plan =
      plans.find(
        (candidate) =>
          candidate.activeFrom <= period.key &&
          (candidate.activeTo === null || candidate.activeTo >= period.key),
      ) ?? null;
    if (plan === null || !readsBackward(plan)) {
      carry = decimal(ZERO);
      memory = { spending: [], reached: [] };
      previousPlan = null;
      const limit = facts.entry ?? (plan === null ? null : canonicalDecimal(plan.amount));
      return {
        period,
        plan,
        limit,
        undecided: false,
        carriedIn: null,
        available: limit,
        remaining: limit === null ? null : canonicalDecimal(decimal(limit).minus(spent)),
        carriedOut: null,
        goal: null,
      };
    }
    // A plan's own first period is the amount somebody typed for it, so a step
    // is never taken from what a different budget allowed. Changing a budget
    // from June on is two plans side by side, and reading the first one's last
    // limit would have stepped up the new amount before anybody saw it. One
    // that began before the first period asked for has come to something since.
    if (previousPlan !== plan) {
      previousLimit =
        plan.amountRule === "incremental" && plan.activeFrom < period.key
          ? steppedBefore(unit, plan, period.key, amountsSet)
          : null;
    }
    previousPlan = plan;
    if (facts.entry === null && facts.ahead === "later" && waitsForFigures(plan)) {
      carry = decimal(ZERO);
      return {
        period,
        plan,
        limit: null,
        undecided: true,
        carriedIn: null,
        available: null,
        remaining: null,
        carriedOut: null,
        goal: null,
      };
    }
    const limit =
      facts.entry ??
      derivedAmount(starts, plan, unit, period, carry, {
        memory,
        previousLimit,
        previousIncome: facts.previousIncome,
      });
    const available = plan.rollover ? decimal(limit).plus(carry) : decimal(limit);
    const remaining = available.minus(spent);
    const handedOn = applyCap(remaining, plan.rolloverCap);
    // What this period spent, kept for the averages and the bills that will ask
    // about it a few periods from now.
    memory.spending.push({ key: period.key, spent });
    const folded = {
      period,
      plan,
      limit,
      undecided: false,
      carriedIn: plan.rollover ? canonicalDecimal(carry) : null,
      available: canonicalDecimal(available),
      remaining: canonicalDecimal(remaining),
      carriedOut: plan.rollover ? canonicalDecimal(handedOn) : null,
      goal: fundGoal(starts, plan, unit, period.key, handedOn, memory),
    };
    // After the figures above, which are about what happened. The rest of a bill
    // that is due here is taken out of what the next period starts with, and out
    // of nothing this one says.
    const toArrive =
      facts.ahead === undefined
        ? decimal(ZERO)
        : billToCome(starts, plan, unit, period.key, memory);
    if (toArrive.cmp(0) > 0) memory.spending.push({ key: period.key, spent: toArrive });
    settleDue(starts, plan, unit, period.key, memory);
    previousLimit = limit;
    carry = plan.rollover ? applyCap(remaining.minus(toArrive), plan.rolloverCap) : decimal(ZERO);
    return folded;
  });
}

const steppedFrom = (plan: FoldPlan, previous: string): string => {
  const step = decimal(plan.rulePercent ?? ZERO)
    .div(100)
    .plus(1);
  const next = decimal(previous).times(step);
  return next.cmp(0) <= 0 ? ZERO : canonicalDecimal(next);
};

/**
 * What a stepping budget had come to in the period before one, through any
 * amounts set by hand on the way.
 *
 * Every step since the budget began is in what it says now, and a fold starts
 * at most `MAX_ROLLOVER_PERIODS` back, so starting again from the amount typed
 * would give one week a different figure on each page that asks from a
 * different day. The steps before the fold are arithmetic over what was
 * budgeted, and need no reading.
 */
function steppedBefore(
  unit: BudgetPeriodUnit,
  plan: FoldPlan,
  key: string,
  amountsSet: AmountsSet,
): string {
  let from = plan.activeFrom;
  let limit = canonicalDecimal(plan.amount);
  for (const [set, { amount }] of amountsSet) {
    if (set < from || set >= key) continue;
    from = set;
    limit = canonicalDecimal(amount);
  }
  for (let left = periodsBetween(unit, from, key) - 1; left > 0 && limit !== ZERO; left -= 1) {
    limit = steppedFrom(plan, limit);
  }
  return limit;
}

/** The two rules whose amount is a figure that a period still to come has not got. */
const waitsForFigures = (plan: FoldPlan) =>
  plan.amountRule === "trailing_average" || plan.amountRule === "percent_of_income";

/** A carry held inside its cap, in both directions, or left alone without one. */
function applyCap(carry: Amount, cap: string | null) {
  if (cap === null) return carry;
  const limit = decimal(cap);
  if (carry.cmp(limit) > 0) return limit;
  if (carry.cmp(limit.times(-1)) < 0) return limit.times(-1);
  return carry;
}

/**
 * The amount a rule works out for one period.
 *
 * Four rules and one shape: each answers "what should this period budget",
 * from figures the caller has already read. None of them is a mode anybody
 * picked — the row carries a lookback, a percentage or a target, and that is
 * what makes it the rule it is.
 *
 * The order they are tried in does not matter, because the constraints make
 * them mutually exclusive; the `switch` is exhaustive so a rule added later
 * fails to compile rather than falling through to a fixed amount.
 */
function derivedAmount(
  starts: MonthStarts,
  plan: FoldPlan,
  unit: BudgetPeriodUnit,
  period: Period,
  carry: Amount,
  context: {
    memory: FundMemory;
    previousLimit: string | null;
    previousIncome: string | null;
  },
): string {
  switch (plan.amountRule) {
    case "sinking_fund":
      return fundAsk(starts, plan, unit, period.key, carry, context.memory);
    case "trailing_average": {
      // The finished periods before this one, and never this one: a period is
      // not part of its own average, or the budget would chase the spending it
      // is meant to be measuring. Fewer periods than asked for is the honest
      // answer early in a budget's life — averaging over the periods that
      // exist beats treating the ones before it started as zeroes.
      const window = context.memory.spending.slice(-(plan.ruleLookback ?? 1));
      if (window.length === 0) return canonicalDecimal(plan.amount);
      const total = window.reduce((sum, { spent }) => sum.plus(spent), decimal(ZERO));
      const average = total.div(window.length);
      // Spending is signed and a refunded period can end up negative. A budget
      // of less than nothing is not a budget, so the floor is zero.
      return average.cmp(0) <= 0 ? ZERO : canonicalDecimal(average);
    }
    case "incremental": {
      // The first period is the amount as typed. The step is what happens
      // *between* periods, so applying it to the first would budget more than
      // the number somebody put in the box that asked for the first period's
      // amount — which is what the form and the guide both promise.
      return context.previousLimit === null
        ? canonicalDecimal(plan.amount)
        : steppedFrom(plan, context.previousLimit);
    }
    case "percent_of_income": {
      // The period before, not this one. A share of a period still running is
      // a figure that changes every time somebody looks at it, and a budget
      // that moves while you are spending against it is not a budget.
      if (context.previousIncome === null) return ZERO;
      const share = decimal(context.previousIncome).times(
        decimal(plan.rulePercent ?? ZERO).div(100),
      );
      return share.cmp(0) <= 0 ? ZERO : canonicalDecimal(share);
    }
    case "fixed":
      return canonicalDecimal(plan.amount);
  }
}
