import type { BudgetReport, ScheduledSpending } from "./api.js";
import { isNegativeMoney, isZeroMoney, moneyRemainder, roundedMoney } from "./money.js";

type Due = { amount: string; currency: string };

/**
 * What is still due in a period beside what is left of its budget: "$210.00
 * left, $90.00 still to come, $120.00 after that."
 *
 * The figures are kept apart because one of them has not happened. Nothing here
 * takes what is due off what is left except in the words that say so.
 */
export function stillToComeInWords({ amount, currency }: Due, left: string | null): string | null {
  if (isZeroMoney(amount)) return null;
  const money = (figure: string) => roundedMoney(figure, currency);
  if (isNegativeMoney(amount)) {
    return `${money(amount.slice(1))} is still due back.`;
  }
  const due = `${money(amount)} still to come`;
  if (left === null) return `${due}.`;
  if (isNegativeMoney(left)) return `${money(left.slice(1))} over already, and ${due}.`;
  if (isZeroMoney(left)) return `Nothing left, and ${due}.`;
  // Null is for text somebody is still typing, and both of these are the server's.
  const after = moneyRemainder(left, [amount])!;
  if (isNegativeMoney(after)) {
    return `${money(left)} left and ${due}, which is ${money(after.slice(1))} more than is left.`;
  }
  return `${money(left)} left, ${due}, ${isZeroMoney(after) ? "nothing" : money(after)} after that.`;
}

type ReportPeriod = BudgetReport["periods"][number];

/** What is due on one row of a period, or null where the period is not the one under way. */
export function dueOn(
  scheduled: ScheduledSpending | undefined,
  { periodStart, currency }: Pick<ReportPeriod, "periodStart" | "currency">,
  target: { categoryId: string | null } | { groupId: string },
): Due | null {
  if (!scheduled || scheduled.periodStart !== periodStart) return null;
  const found =
    "groupId" in target
      ? scheduled.groups.find((one) => one.groupId === target.groupId && one.currency === currency)
      : scheduled.categories.find(
          (one) => one.categoryId === target.categoryId && one.currency === currency,
        );
  return found ?? null;
}

/**
 * What is due on categories the period's table has no row for, because nothing
 * was budgeted for them or spent on them. Left out, a yearly bill due on
 * Friday would be nowhere on the page.
 */
export function dueOnNothingShown(scheduled: ScheduledSpending | undefined, period: ReportPeriod) {
  if (!scheduled || scheduled.periodStart !== period.periodStart) return [];
  const shown = new Set(period.rows.map(({ categoryId }) => categoryId));
  return scheduled.categories.filter(
    ({ categoryId, currency, amount }) =>
      currency === period.currency && !shown.has(categoryId) && !isZeroMoney(amount),
  );
}
