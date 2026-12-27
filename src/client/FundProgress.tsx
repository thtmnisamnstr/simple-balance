import { type MonthStarts, periodOf } from "../shared/periods.js";
import type { BudgetPeriodUnitName, FundGoal } from "./api.js";
import { fillPercent, periodInSentence, unitNoun } from "./budget-display.js";
import { formatCount } from "./components.js";
import {
  compareMoney,
  isNegativeMoney,
  isZeroMoney,
  moneyFromUnits,
  moneyUnits,
  roundedMoney,
} from "./money.js";

type Standing = {
  goal: FundGoal;
  unit: BudgetPeriodUnitName;
  currency: string;
  /** The period the figures are about. */
  periodStart: string;
  /** What this period asked for, which is what "more a month" is measured from. */
  limit: string | null;
};

const difference = (left: string, right: string) =>
  moneyFromUnits((moneyUnits(left) ?? 0n) - (moneyUnits(right) ?? 0n));

/**
 * How a fund is getting on, as somebody would say it.
 *
 * Which bill a payment was for is worked out from the date it is nearest, and
 * nobody was asked. So what was settled on is always said, with the period and
 * any amount that is not the one planned: somebody who put another cost in the
 * same category finds it here rather than in a figure they cannot explain.
 *
 * Being behind is said as what would put it right and never as a failing.
 */
export function goalInWords(
  monthStarts: MonthStarts,
  { goal, unit, currency, periodStart, limit }: Standing,
): string[] {
  const money = (amount: string) => roundedMoney(amount, currency);
  const showsNothing = (amount: string) => isZeroMoney(amount) || money(amount) === money("0");
  const named = (key: string) => periodInSentence(monthStarts, unit, key);
  // A due date is a day, and the period it falls in is the person's own.
  const within = (date: string) => named(periodOf(monthStarts, unit, date).key);
  const paidInWords = (paid: { amount: string; periodStart: string }) =>
    `${compareMoney(paid.amount, goal.targetAmount) === 0 ? "Paid" : `${money(paid.amount)} paid`} in ${named(paid.periodStart)}`;
  const due = within(goal.dueDate);
  const target = money(goal.targetAmount);
  const { previous, paid, saved, periodsLeft } = goal;
  const words: string[] = [];

  // Its only date has gone, and nothing is being saved for anymore.
  if (periodStart > periodOf(monthStarts, unit, goal.dueDate).key) {
    words.push(paid ? `${paidInWords(paid)}.` : `It was needed by ${due}.`);
    if (!isNegativeMoney(saved) && !showsNothing(saved)) words.push(`${money(saved)} is left.`);
    return words;
  }

  if (paid) {
    words.push(
      periodsLeft > 0
        ? `${paidInWords(paid)}, ahead of ${due}.`
        : `${paidInWords(paid)}.${goal.nextDueDate ? ` The next one is due in ${within(goal.nextDueDate)}.` : ""}`,
    );
    if (periodsLeft === 0) return words;
  } else if (previous?.paid) {
    words.push(`${paidInWords(previous.paid)}. Saving for the next one, due in ${due}.`);
  } else if (previous && !showsNothing(previous.held)) {
    words.push(
      `The one due in ${within(previous.dueDate)} has not come, so ${money(previous.held)} is kept for it.`,
    );
  } else if (previous) {
    words.push(
      `Nothing was spent on the one due in ${within(previous.dueDate)}, so what was saved for it counts toward this one.`,
    );
  }

  const missing = difference(goal.targetAmount, saved);
  if (isNegativeMoney(missing) || showsNothing(missing)) {
    words.push(
      paid ? "Nothing more to save for it." : `Ready: all ${target} is here, due in ${due}.`,
    );
    return words;
  }
  if (isNegativeMoney(saved)) {
    words.push(
      `${money(saved.slice(1))} more went out than was saved, so it is added to what this one needs.`,
    );
  }
  words.push(
    `${money(isNegativeMoney(saved) ? "0" : saved)} of ${target}. ${
      periodsLeft === 0
        ? `Due this ${unitNoun[unit]}.`
        : `${formatCount(periodsLeft)} ${unitNoun[unit]}${periodsLeft === 1 ? "" : "s"} to go.`
    }`,
  );
  if (goal.perPeriod !== null && limit !== null) {
    const more = difference(goal.perPeriod, limit);
    if (!isNegativeMoney(more) && !showsNothing(more)) {
      words.push(`${money(more)} more a ${unitNoun[unit]} reaches it by ${due}.`);
    }
  }
  return words;
}

/** The bar is a glance at the words under it, so a screen reader is given the words alone. */
export function FundBar({ goal }: { goal: FundGoal }) {
  return (
    <div className="budget-bar" aria-hidden="true">
      <span style={{ width: `${fillPercent(goal.targetAmount, goal.saved)}%` }} />
    </div>
  );
}
