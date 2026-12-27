import type { BudgetPeriodUnit } from "../../shared/domain.js";
import { fundDueAt, fundDueFrom, type FundDue } from "../../shared/budget-funds.js";
import { addPeriods, periodsBetween } from "../../shared/periods.js";
import type { BudgetPlanRow } from "../db/schema.js";
import { canonicalDecimal, decimal } from "./helpers.js";

/**
 * What a sinking fund asks for, and how it is getting on.
 *
 * One date is simple: what is still needed, over the periods left to need it
 * in. A bill that comes back is not, because the bill does not come in the
 * month the fund says it will. Rolling the simple rule's date on goes wrong the
 * first time one is early: $600 every six months, paid two months ahead, asks
 * $400 in each of the next two months, because a fund that has just been
 * emptied looks exactly like one that saved nothing. Not counting spending at
 * all until the date fixes that one and breaks the late bill, which then takes
 * the next one's savings with nobody told.
 *
 * So each period's spending is settled against the due date it is nearest, a
 * tie going to the later one, and three things follow from that:
 *
 * Spending on the bill coming up is not a hole in the fund. The part already
 * paid counts as saved, so the periods left go on asking what they would have.
 *
 * Money put by for a bill that has not come is kept for it, and is not counted
 * toward the next, until the next is the nearer of the two. After that it was
 * never coming, or it was somebody's to spend, and it counts.
 *
 * Once anything has been spent on a bill, what is left over counts toward the
 * next one and a shortfall is added to it, with nobody asked.
 *
 * All of it is read from what the periods spent, so nothing is stored about
 * which payment was the bill. It cannot tell a bill from other spending in the
 * same category, and says what it assumed rather than asking: `previous` and
 * `paid` name the period and the amount it settled on.
 */

type Amount = ReturnType<typeof decimal>;

const ZERO = "0";

type FundPlan = Pick<BudgetPlanRow, "targetAmount" | "targetDate" | "targetRepeatMonths">;

type Reached = { date: string; key: string; target: Amount };

/** What the periods folded so far did, in one unbroken run of a budget. */
export type FundMemory = {
  spending: { key: string; spent: Amount }[];
  /**
   * The due periods this budget has been through, which is what makes a bill
   * one that was really expected. The date before a fund's first is arithmetic
   * and nobody saved for it, and a fund whose target or date was changed
   * part-way goes on knowing the bill it was saving for before.
   */
  reached: Reached[];
};

export type FundGoal = {
  targetAmount: string;
  /** The date it is saving for now, or its only one once that has passed. */
  dueDate: string;
  repeatMonths: number | null;
  /** The one after `dueDate`, for a fund that comes back. */
  nextDueDate: string | null;
  /**
   * What is here for it, counting what has already been paid toward it. Below
   * zero when an earlier bill took more than there was.
   */
  saved: string;
  /** How many periods come after this one, up to and including the due one. */
  periodsLeft: number;
  /** What each of those will ask for if nothing else changes, or null with none left. */
  perPeriod: string | null;
  /** What has been spent on this one already, and the last period it was in. */
  paid: { amount: string; periodStart: string } | null;
  /** The bill before it, once this budget has been through one. */
  previous: {
    dueDate: string;
    paid: { amount: string; periodStart: string } | null;
    /** What is still being kept for it, and zero once it is paid or given up on. */
    held: string;
  } | null;
};

const sum = (of: readonly { spent: Amount }[]) =>
  of.reduce((total, { spent }) => total.plus(spent), decimal(ZERO));

/** Whether a period is nearer to the first of two due ones. A tie is the later's. */
const nearerToFirst = (unit: BudgetPeriodUnit, key: string, first: string, second: string) =>
  periodsBetween(unit, first, key) < periodsBetween(unit, key, second);

function position(
  plan: FundPlan & { targetRepeatMonths: number },
  unit: BudgetPeriodUnit,
  key: string,
  due: FundDue,
  carry: Amount,
  { spending, reached }: FundMemory,
) {
  const fund = { targetDate: plan.targetDate!, targetRepeatMonths: plan.targetRepeatMonths };
  const real = reached.at(-1);
  const previousKey = real?.key ?? fundDueAt(unit, fund, due.turn - 1).key;
  const olderKey =
    reached.at(-2)?.key ??
    // Only ever a boundary: what was spent before the first bill this budget
    // knew of belongs to one it never saved for.
    addPeriods(unit, previousKey, -periodsBetween(unit, previousKey, due.key));
  const onDue = spending.filter(
    (one) => one.key > previousKey && !nearerToFirst(unit, one.key, previousKey, due.key),
  );
  const onPrevious = spending.filter((one) =>
    one.key > previousKey
      ? nearerToFirst(unit, one.key, previousKey, due.key)
      : one.key > olderKey && !nearerToFirst(unit, one.key, olderKey, previousKey),
  );
  const target = decimal(plan.targetAmount!);
  const early = sum(onDue);
  const waitsForPrevious =
    real !== undefined &&
    nearerToFirst(unit, key, previousKey, due.key) &&
    // Paid and given back in full is not paid, which is why this is a sum and
    // not whether there is any spending there.
    sum(onPrevious).cmp(0) <= 0;
  const kept = waitsForPrevious && carry.cmp(0) > 0 ? carry : decimal(ZERO);
  return {
    // Costing more than was planned is a bigger bill, not a debt.
    need: early.cmp(target) > 0 ? early : target,
    held: real && kept.cmp(real.target) > 0 ? real.target : kept,
    early,
    onDue,
    onPrevious,
    previous: real ?? null,
  };
}

/**
 * What a fund puts aside in this period.
 *
 * Nothing once it is full, and everything still missing in the period it is
 * due: one that is short on the day asks for the shortfall and not for a share
 * of it. What is spent in the period itself never changes the figure, or a
 * budget would move while somebody was spending against it.
 */
export function fundAsk(
  plan: FundPlan,
  unit: BudgetPeriodUnit,
  key: string,
  carry: Amount,
  memory: FundMemory,
): string {
  if (plan.targetAmount === null || plan.targetDate === null) return ZERO;
  const { targetRepeatMonths } = plan;
  const due = fundDueFrom(unit, { targetDate: plan.targetDate, targetRepeatMonths }, key);
  // Past its only date, a fund asks for nothing at all. The money is either
  // still there or it was spent on the thing it was for; either way the date
  // has gone and another one is another budget. Without this a fund that was
  // spent asked for its whole target again, every period, forever.
  if (due === null) return ZERO;
  let missing = decimal(plan.targetAmount).minus(carry);
  if (targetRepeatMonths !== null) {
    const { need, early, held } = position(
      { ...plan, targetRepeatMonths },
      unit,
      key,
      due,
      carry,
      memory,
    );
    missing = need.minus(carry.plus(early).minus(held));
  }
  if (missing.cmp(0) <= 0) return ZERO;
  const periods = periodsBetween(unit, key, due.key) + 1;
  return canonicalDecimal(periods === 1 ? missing : missing.div(periods));
}

const lastPaid = (of: FundMemory["spending"]) => {
  const amount = sum(of);
  const last = of.filter(({ spent }) => spent.cmp(0) > 0).at(-1);
  return amount.cmp(0) > 0 && last
    ? { amount: canonicalDecimal(amount), periodStart: last.key }
    : null;
};

/**
 * Where a fund stands once a period has been counted: `memory` holds that
 * period's spending and `carry` is what it hands on.
 */
export function fundGoal(
  plan: FundPlan & { amountRule: BudgetPlanRow["amountRule"] },
  unit: BudgetPeriodUnit,
  key: string,
  carry: Amount,
  memory: FundMemory,
): FundGoal | null {
  if (plan.amountRule !== "sinking_fund") return null;
  if (plan.targetAmount === null || plan.targetDate === null) return null;
  const { targetRepeatMonths } = plan;
  const fund = { targetDate: plan.targetDate, targetRepeatMonths };
  const due = fundDueFrom(unit, fund, key);
  const periodsLeft = due === null ? 0 : periodsBetween(unit, key, due.key);
  const common = {
    targetAmount: canonicalDecimal(plan.targetAmount),
    repeatMonths: targetRepeatMonths,
    periodsLeft,
    // Asked of the rule rather than worked out beside it, so the line that says
    // what is still to come cannot disagree with the period that asks for it.
    perPeriod:
      periodsLeft === 0 ? null : fundAsk(plan, unit, addPeriods(unit, key, 1), carry, memory),
  };
  if (targetRepeatMonths === null || due === null) {
    const only = fundDueAt(unit, fund, 0);
    return {
      ...common,
      dueDate: only.date,
      nextDueDate: null,
      saved: canonicalDecimal(carry),
      // Before its date, spending from a fund is spending what was saved, and
      // the fund asks for it again. From the date on it is what it was for.
      paid: lastPaid(memory.spending.filter((one) => one.key >= only.key)),
      previous: null,
    };
  }
  const { early, held, onDue, onPrevious, previous } = position(
    { ...plan, targetRepeatMonths },
    unit,
    key,
    due,
    carry,
    memory,
  );
  return {
    ...common,
    dueDate: due.date,
    nextDueDate: fundDueAt(unit, fund, due.turn + 1).date,
    saved: canonicalDecimal(carry.plus(early).minus(held)),
    paid: lastPaid(onDue),
    previous: previous && {
      dueDate: previous.date,
      paid: lastPaid(onPrevious),
      held: canonicalDecimal(held),
    },
  };
}

/**
 * What is still to be paid of a bill due in this period, taking it to come in at
 * its target. `memory` already holds the period's own spending.
 */
export function billToCome(
  plan: FundPlan,
  unit: BudgetPeriodUnit,
  key: string,
  memory: FundMemory,
): Amount {
  if (plan.targetAmount === null || plan.targetDate === null) return decimal(ZERO);
  const { targetDate, targetRepeatMonths } = plan;
  const due = fundDueFrom(unit, { targetDate, targetRepeatMonths }, key);
  if (due?.key !== key) return decimal(ZERO);
  const paid =
    targetRepeatMonths === null
      ? sum(memory.spending.filter((one) => one.key >= key))
      : position({ ...plan, targetRepeatMonths }, unit, key, due, decimal(ZERO), memory).early;
  const left = decimal(plan.targetAmount).minus(paid);
  return left.cmp(0) > 0 ? left : decimal(ZERO);
}

/** Remembers that a due period has been through, at the end of the one it is in. */
export function settleDue(
  plan: FundPlan,
  unit: BudgetPeriodUnit,
  key: string,
  memory: FundMemory,
): void {
  if (plan.targetAmount === null || plan.targetDate === null) return;
  const { targetDate, targetRepeatMonths } = plan;
  const due = fundDueFrom(unit, { targetDate, targetRepeatMonths }, key);
  if (due?.key !== key) return;
  memory.reached.push({ date: due.date, key, target: decimal(plan.targetAmount) });
}
