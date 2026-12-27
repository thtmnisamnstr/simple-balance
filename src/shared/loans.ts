import { Decimal } from "decimal.js";
import type { InterestCompounding } from "./domain.js";

/**
 * When a loan ends, worked out from what is owed, a rate and a payment.
 *
 * A projection and never a balance. Nothing here is posted, stored or added to
 * anything, and what the lender says wins: it counts every month as a twelfth
 * of a year, as a fixed-rate home loan does, and a loan that counts days is a
 * month or so out over its life. So whatever shows one of these figures says
 * "about".
 *
 * On the server alone. The browser asks for the figures rather than working
 * them out, which keeps one answer on the page, in the form and over MCP, and
 * `decimal.js` out of what the browser loads.
 */

// A copy with settings of its own, because the server's are its ledger's. The
// precision is for the sixth root below and for a balance times a rate.
const Exact = Decimal.clone({ precision: 60, rounding: Decimal.ROUND_HALF_UP });

export type LoanRate = {
  /** The yearly rate in percent, as the loan's papers print it. */
  readonly interestRate: string;
  readonly interestCompounding: InterestCompounding;
  /** The decimals the currency is counted in, to which a month's interest is rounded. */
  readonly digits: number;
};

export type LoanTerms = LoanRate & {
  /** Principal and interest alone. Tax and insurance paid with it pay off nothing. */
  readonly payment: string;
};

export type LoanMonth = { interest: string; principal: string; balance: string };

export type LoanProjection =
  | { status: "paid_off" }
  /** The first month's interest is the whole of the payment or more, so it never ends. */
  | { status: "payment_too_small"; interest: string }
  | { status: "too_long" }
  | { status: "projected"; payments: number; lastPayment: string; interest: string };

/**
 * How many payments are worth working out, which is three hundred years of them.
 *
 * A payment a cent over the interest does end, and saying in which century is no
 * use to anybody. The bound is for the arithmetic: what is owed and what is paid
 * are whatever somebody typed.
 */
export const MAX_LOAN_PAYMENTS = 3_600;

/**
 * A last bit smaller than this share of a payment is paid with the payment
 * before it. A payment rounded to the cent leaves a few dollars after the last
 * one, and no lender runs a 361st month for $4.74.
 */
const LAST_BIT = "0.05";

/**
 * One month's interest on what is owed, rounded to the currency's own decimals.
 *
 * A twelfth of the yearly rate, or for a loan compounded twice a year the
 * monthly rate that comes to the same over six months: most Canadian fixed-rate
 * mortgages, where a twelfth puts the end half a year late.
 */
export function interestForMonth(rate: LoanRate, owed: string): string {
  return interestOn(new Exact(owed), monthlyRate(rate), rate.digits).toFixed();
}

const monthlyRate = ({ interestRate, interestCompounding }: LoanRate) => {
  const yearly = new Exact(interestRate).div(100);
  return interestCompounding === "twice_yearly"
    ? yearly.div(2).plus(1).pow(new Exact(1).div(6)).minus(1)
    : yearly.div(12);
};

const interestOn = (owed: Decimal, rate: Decimal, digits: number) =>
  owed.times(rate).toDecimalPlaces(digits);

/**
 * The payments from here to nothing owed, one at a time, each worked out from
 * the balance the one before it left. The last may be smaller than the rest, or
 * larger by the bit it takes with it.
 */
export function* loanMonths(terms: LoanTerms, owed: string): Generator<LoanMonth> {
  const payment = new Exact(terms.payment);
  const rate = monthlyRate(terms);
  let balance = new Exact(owed);
  while (balance.greaterThan(0)) {
    const interest = interestOn(balance, rate, terms.digits);
    const principal = Exact.min(payment.minus(interest), balance);
    if (!principal.greaterThan(0)) return;
    balance = balance.minus(principal);
    yield {
      interest: interest.toFixed(),
      principal: principal.toFixed(),
      balance: balance.toFixed(),
    };
  }
}

export function projectLoan(terms: LoanTerms, owed: string): LoanProjection {
  if (!new Exact(owed).greaterThan(0)) return { status: "paid_off" };
  const firstInterest = interestForMonth(terms, owed);
  if (!new Exact(terms.payment).greaterThan(firstInterest)) {
    return { status: "payment_too_small", interest: firstInterest };
  }
  const lastBit = new Exact(terms.payment).times(LAST_BIT);
  let payments = 0;
  let interest = new Exact(0);
  let lastPayment = new Exact(0);
  for (const month of loanMonths(terms, owed)) {
    const paid = new Exact(month.interest).plus(month.principal);
    interest = interest.plus(month.interest);
    if (payments > 0 && month.balance === "0" && paid.lessThan(lastBit)) {
      lastPayment = lastPayment.plus(paid);
      break;
    }
    payments += 1;
    if (payments > MAX_LOAN_PAYMENTS) return { status: "too_long" };
    lastPayment = paid;
  }
  return {
    status: "projected",
    payments,
    lastPayment: lastPayment.toFixed(),
    interest: interest.toFixed(),
  };
}

/**
 * A round amount worth asking "and if I paid this much more" about: about a
 * twentieth of the payment, as 1, 2 or 5 of something. $100 beside a payment of
 * $1,896.20, and not 100 yen beside one of 140,000.
 */
export function extraToTry(payment: string): string {
  const target = new Exact(payment).div(20);
  const unit = new Exact(10).pow(target.log(10).floor());
  const steps = [1, 2, 5, 10].map((step) => unit.times(step));
  return steps
    .reduce((best, step) =>
      step.minus(target).abs().lessThan(best.minus(target).abs()) ? step : best,
    )
    .toFixed();
}
