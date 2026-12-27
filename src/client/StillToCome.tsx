import { Fragment } from "react";
import type { BudgetReport, ScheduledSpending } from "./api.js";
import { Note } from "./components.js";
import { formatDate, isNegativeMoney, isZeroMoney, roundedMoney } from "./money.js";
import { betweenPages, Link, useLocation } from "./router.js";
import { dueOn, dueOnNothingShown, stillToComeInWords } from "./still-to-come.js";

type ReportPeriod = BudgetReport["periods"][number];

/** What is still due on one row of the period under way, or null where nothing is. */
export function stillToComeOn(
  scheduled: ScheduledSpending | undefined,
  period: ReportPeriod,
  target: { categoryId: string | null } | { groupId: string },
  left: string | null,
): string | null {
  const due = dueOn(scheduled, period, target);
  return due ? stillToComeInWords(due, left) : null;
}

/**
 * What a row has to say that its figures cannot, on a line of its own under them.
 *
 * Not in one of the row's cells: this table is wider than a laptop, and the
 * sentence went under the pinned menu in the last of them and off a phone's
 * screen altogether. Named for the row, because a screen reader comes to it as
 * a row by itself.
 */
export function RowWords({
  name,
  columns,
  says,
}: {
  name: string;
  /** How many the table has, this line being as wide as all of them. */
  columns: number;
  says: (string | null)[];
}) {
  const words = says.filter((each) => each !== null).join(" ");
  if (!words) return null;
  return (
    <tr className="row-words">
      <td colSpan={columns}>
        <p>
          <span className="sr-only">{name}: </span>
          {words}
        </p>
      </td>
    </tr>
  );
}

/**
 * What the lines above it are, and what is due that has no line.
 *
 * Under every period under way that has something due in it, because "still to
 * come" beside figures that have all happened is the one thing on the page a
 * reader could take for one of them.
 *
 * `datedEntries` and `occurrences` are not drawn: they say how many entries and
 * how many payments an amount is made of, and the list of each is a page away.
 */
export function StillToComeNote({
  scheduled,
  period,
  namesLeftOut,
}: {
  scheduled: ScheduledSpending | undefined;
  period: ReportPeriod;
  /** On one currency's table and not on each: what says no amount says no currency either. */
  namesLeftOut: boolean;
}) {
  const location = useLocation();
  if (!scheduled || scheduled.periodStart !== period.periodStart) return null;
  // The first of each, since one that is due every week has the one answer to give.
  const leftOut = namesLeftOut
    ? scheduled.withoutAmount.filter(
        ({ recurrenceId }, at, all) =>
          all.findIndex((one) => one.recurrenceId === recurrenceId) === at,
      )
    : [];
  const unshown = dueOnNothingShown(scheduled, period);
  const some = scheduled.categories.some(
    ({ currency, amount }) => currency === period.currency && !isZeroMoney(amount),
  );
  if (!some && !leftOut.length) return null;
  return (
    <Note>
      {some
        ? "What is still to come is worked out from your recurring transactions and the entries you have dated ahead. None of it has happened, so it is in no figure here."
        : "Something is due that these figures cannot count."}
      {unshown.length ? (
        <>
          {" "}
          With no budget and nothing spent yet:{" "}
          {unshown.map(({ categoryId, category, amount, currency }, at) => (
            <Fragment key={categoryId}>
              {at ? "; " : ""}
              {category},{" "}
              {isNegativeMoney(amount)
                ? `${roundedMoney(amount.slice(1), currency)} due back`
                : roundedMoney(amount, currency)}
            </Fragment>
          ))}
          .
        </>
      ) : null}
      {leftOut.length ? (
        <>
          {" "}
          These say no amount, so they are left out:{" "}
          {leftOut.map(({ recurrenceId, name, date }, at) => (
            <Fragment key={recurrenceId}>
              {at ? "; " : ""}
              {name}, due {formatDate(date)}
            </Fragment>
          ))}
          .{" "}
          <Link to={{ pathname: "/recurrences", search: betweenPages(location.search) }}>
            Give them one
          </Link>
          .
        </>
      ) : null}
    </Note>
  );
}
