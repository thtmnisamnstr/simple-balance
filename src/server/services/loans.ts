import { sql } from "drizzle-orm";
import { loanQuerySchema, type Actor, type InterestCompounding } from "../../shared/domain.js";
import { extraToTry, interestForMonth, projectLoan, type LoanTerms } from "../../shared/loans.js";
import { todayIn } from "../../shared/recurrence-dates.js";
import { getDb } from "../db/client.js";
import { getAccount } from "./accounts.js";
import { validationError } from "./errors.js";
import { canonicalDecimal, currencyPlaces, decimal } from "./helpers.js";
import { getPreferences } from "./preferences.js";

/** How many finished months of a loan are compared with what its terms expect. */
const MONTHS_COMPARED = 3;

/**
 * How far apart, as a share of the installment, what was recorded and what was
 * expected may be over those months. A lender that counts days is a few percent
 * out in a month, and tax collected with the installment is far more than that.
 */
const EXPECTED_WITHIN = "0.05";

const monthAfter = (month: string, count: number) => {
  const [year, number] = month.split("-").map(Number) as [number, number];
  const months = year * 12 + (number - 1) + count;
  return `${String(Math.floor(months / 12)).padStart(4, "0")}-${String((months % 12) + 1).padStart(2, "0")}`;
};

/**
 * When a loan ends if it goes on as it is, and what one month of it comes to.
 *
 * A projection from the balance in the books and the terms somebody typed. It
 * reads postings and writes nothing, and no figure here may reach a balance, a
 * report or a budget: `tests/forecast-boundary.test.ts` holds this to that as it
 * holds the forecast.
 *
 * `next` is the figure a form offers for the interest of a payment being
 * entered, on the balance of that payment's own day and without the payment
 * itself, so changing one already here is not offered less for having it. A
 * calendar month has one month's interest, so a second payment in it is offered
 * none, and `alreadyPaidOn` is the day of the one that had it.
 */
export async function getLoan(actor: Actor, id: string, input: unknown) {
  const query = loanQuerySchema.parse(input);
  const account = await getAccount(actor, id);
  if (account.type !== "loan") {
    throw validationError(
      `${account.name} is not an account of type Loan, so there is no end of it to work out.`,
    );
  }
  const { timezone } = await getPreferences(actor);
  const today = todayIn(timezone);
  const date = query.date ?? today;
  const { interestRate, loanPayment, loanPaymentExtras } = account;
  const interestCompounding = account.interestCompounding as InterestCompounding;
  const rate = {
    interestCompounding,
    digits: currencyPlaces(account.currency),
  };
  const rated = interestRate ? { ...rate, interestRate } : null;
  const terms = rated && loanPayment ? { ...rated, payment: loanPayment } : null;

  // An opening balance names no transaction, so leaving one out has to be said
  // only where there is one to leave out.
  const exceptItself = query.exceptTransactionId
    ? sql`and p.transaction_id is distinct from ${query.exceptTransactionId}::uuid`
    : sql``;
  const monthStart = `${date.slice(0, 7)}-01`;
  const [held] = (
    await getDb().execute(sql`
      select
        coalesce(-sum(p.amount) filter (where p.date <= ${today}::date), 0)::text as owed,
        coalesce(-sum(p.amount) filter (
          where p.date <= ${date}::date ${exceptItself}
        ), 0)::text as owed_then,
        (
          select max(paid.date)::text from (
            select p.date from posting p
            where p.user_id = ${actor.userId}
              and p.account_id = ${id}::uuid
              and p.transaction_id is not null
              and p.date >= ${monthStart}::date
              and p.date < ${monthStart}::date + interval '1 month'
              ${exceptItself}
            group by p.transaction_id, p.date
            having sum(p.amount) > 0
          ) paid
        ) as paid_on
      from posting p
      where p.user_id = ${actor.userId} and p.account_id = ${id}::uuid
    `)
  ).rows as { owed: string; owed_then: string; paid_on: string | null }[];
  const owed = canonicalDecimal(held!.owed);
  const owedThen = canonicalDecimal(held!.owed_then);
  const months = await recordedMonths(actor, id, today);
  const recorded = months.map((month) => month.last).filter((last) => last !== null);
  const lastRecordedOn = recorded.at(-1) ?? null;

  const projection = terms && ending(terms, owed, today);
  const extra = terms && projection?.status === "projected" ? extraToTry(terms.payment) : null;
  const sooner =
    terms &&
    extra &&
    ending(
      { ...terms, payment: canonicalDecimal(decimal(terms.payment).plus(extra)) },
      owed,
      today,
    );
  const interest =
    rated && decimal(owedThen).isPositive() && !decimal(owedThen).isZero()
      ? canonicalDecimal(interestForMonth(rated, owedThen))
      : null;
  const alreadyPaidOn = interest !== null && !decimal(interest).isZero() ? held!.paid_on : null;
  return {
    accountId: account.id,
    accountName: account.name,
    currency: account.currency,
    interestRate: interestRate ?? null,
    loanPayment: loanPayment ?? null,
    loanPaymentExtras: loanPaymentExtras ?? null,
    interestCompounding,
    asOf: today,
    owed,
    projection,
    withExtra: sooner && extra ? { extra, ...sooner } : null,
    next:
      interest === null || alreadyPaidOn !== null
        ? null
        : {
            date,
            owed: owedThen,
            interest,
            principal:
              loanPayment && decimal(loanPayment).greaterThan(interest)
                ? canonicalDecimal(
                    decimal(loanPayment).minus(interest).lessThan(owedThen)
                      ? decimal(loanPayment).minus(interest)
                      : owedThen,
                  )
                : null,
          },
    alreadyPaidOn,
    lastRecordedOn,
    noneForAMonth:
      decimal(owed).greaterThan(0) &&
      (lastRecordedOn ?? account.openingDate) < sameDayLastMonth(today),
    recorded:
      terms && projection?.status === "projected" ? comparedWith(terms, months, today) : null,
  };
}

const sameDayLastMonth = (today: string) => {
  const month = monthAfter(today, -1);
  const [year, number] = month.split("-").map(Number) as [number, number];
  const last = new Date(Date.UTC(year, number, 0)).getUTCDate();
  return `${month}-${String(Math.min(Number(today.slice(8)), last)).padStart(2, "0")}`;
};

function ending(terms: LoanTerms, owed: string, today: string) {
  const projected = projectLoan(terms, owed);
  return {
    status: projected.status,
    monthsLeft: projected.status === "projected" ? projected.payments : null,
    // The next one is counted as next month's, so the last is this many on.
    endsIn: projected.status === "projected" ? monthAfter(today, projected.payments) : null,
    lastPayment: projected.status === "projected" ? canonicalDecimal(projected.lastPayment) : null,
    interestLeft: projected.status === "projected" ? canonicalDecimal(projected.interest) : null,
    interestDue:
      projected.status === "payment_too_small" ? canonicalDecimal(projected.interest) : null,
  };
}

type RecordedMonth = {
  month: string;
  /** What was owed when it began. */
  owed: string;
  /** What its entries took off the loan between them, interest charged to it included. */
  takenOff: string;
  /** The last day in it on which something was paid off, or null. */
  last: string | null;
};

/** Every month the loan has moved in, up to today, netted per entry and day as a statement is. */
async function recordedMonths(actor: Actor, id: string, today: string): Promise<RecordedMonth[]> {
  const { rows } = await getDb().execute(sql`
    with entry as (
      select p.transaction_id, p.date, sum(p.amount) as moved
      from posting p
      where p.user_id = ${actor.userId}
        and p.account_id = ${id}::uuid
        and p.date <= ${today}::date
      group by 1, 2
    )
    select
      to_char(date, 'YYYY-MM') as month,
      sum(moved)::text as moved,
      coalesce(sum(moved) filter (where transaction_id is not null), 0)::text as taken_off,
      max(date) filter (where transaction_id is not null and moved > 0)::text as last
    from entry
    group by 1
    order by 1
  `);
  let owed = decimal("0");
  return rows.map((row) => {
    const before = owed;
    owed = owed.minus(String(row.moved));
    return {
      month: String(row.month),
      owed: canonicalDecimal(before),
      takenOff: canonicalDecimal(String(row.taken_off)),
      last: row.last === null ? null : String(row.last),
    };
  });
}

/**
 * What the last few finished months took off the loan, beside what its terms
 * say they should have.
 *
 * Two of them at least, because one month's day count can put a lender's
 * interest eight percent from a twelfth of the year, and this month is left out
 * for as long as some of it may be still to come.
 */
function comparedWith(terms: LoanTerms, months: readonly RecordedMonth[], today: string) {
  const since = monthAfter(today, -MONTHS_COMPARED);
  const finished = months.filter(
    ({ month, last, owed }) =>
      month >= since &&
      month < today.slice(0, 7) &&
      last !== null &&
      decimal(owed).greaterThan(terms.payment),
  );
  if (finished.length < 2) return null;
  const sum = (figures: string[]) =>
    figures.reduce((total, figure) => total.plus(figure), decimal("0"));
  const takenOff = sum(finished.map((month) => month.takenOff));
  const expected = sum(
    finished.map(({ owed }) =>
      canonicalDecimal(decimal(terms.payment).minus(interestForMonth(terms, owed))),
    ),
  );
  const paid = decimal(terms.payment).times(finished.length);
  const apart = takenOff.minus(expected);
  return {
    months: finished.length,
    principal: canonicalDecimal(takenOff),
    expectedPrincipal: canonicalDecimal(expected),
    difference: apart.abs().lessThanOrEqualTo(paid.times(EXPECTED_WITHIN))
      ? ("as_expected" as const)
      : apart.isNegative()
        ? ("less" as const)
        : ("more" as const),
  };
}
