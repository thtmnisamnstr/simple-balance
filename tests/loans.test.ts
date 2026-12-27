import { describe, expect, it } from "vitest";
import {
  extraToTry,
  interestForMonth,
  loanMonths,
  MAX_LOAN_PAYMENTS,
  projectLoan,
  type LoanMonth,
  type LoanTerms,
} from "../src/shared/loans.js";

/**
 * Against figures nobody here worked out: two published calculators, a
 * regulator's sample form, a loan servicer's own schedule and a Canadian one.
 * To the cent, because a projection that is a cent out in its first month is a
 * different method, and the difference is months by the end.
 */
const terms = (
  interestRate: string,
  payment: string,
  interestCompounding: LoanTerms["interestCompounding"] = "monthly",
  digits = 2,
): LoanTerms => ({ interestRate, payment, interestCompounding, digits });
const schedule = (loan: LoanTerms, owed: string): LoanMonth[] => [...loanMonths(loan, owed)];
const owed = "300000";
const mortgage = terms("6.5", "1896.20");

describe("a mortgage of $300,000 at 6.5%, at $1,896.20 a month", () => {
  const months = schedule(mortgage, owed);

  it.each([
    [1, "1625", "271.2", "299728.8"],
    [2, "1623.53", "272.67", "299456.13"],
    [3, "1622.05", "274.15", "299181.98"],
  ])(
    "splits payment %i into its interest and its principal",
    (nth, interest, principal, balance) => {
      expect(months[nth - 1]).toEqual({ interest, principal, balance });
    },
  );

  it.each([
    [60, "280833.26"],
    [120, "254329.14"],
    [180, "217678.77"],
    [240, "166997.98"],
    [300, "96915.68"],
    [360, "4.71"],
  ])("owes what it should after %i payments", (nth, balance) => {
    expect(months[nth - 1]!.balance).toBe(balance);
  });

  it("takes the last $4.74 with the 360th payment rather than a month later", () => {
    expect(months).toHaveLength(361);
    expect(months[360]).toEqual({ interest: "0.03", principal: "4.71", balance: "0" });
    expect(projectLoan(mortgage, owed)).toEqual({
      status: "projected",
      payments: 360,
      lastPayment: "1900.94",
      interest: "382636.74",
    });
  });

  it.each([
    ["1896.21", 360, "1889.51"],
    ["2000", 310, "1756.93"],
  ])("ends on time at %s a month", (payment, payments, lastPayment) => {
    expect(projectLoan(terms("6.5", payment), owed)).toMatchObject({ payments, lastPayment });
  });

  it("ends sooner for $100 or $200 more a month", () => {
    expect(projectLoan(terms("6.5", "1996.20"), owed)).toMatchObject({ payments: 312 });
    expect(projectLoan(terms("6.5", "2096.20"), owed)).toMatchObject({ payments: 277 });
  });

  it("refuses a payment that only covers the interest, and takes one a cent over it", () => {
    expect(projectLoan(terms("6.5", "1625"), owed)).toEqual({
      status: "payment_too_small",
      interest: "1625",
    });
    expect(projectLoan(terms("6.5", "1000"), owed)).toMatchObject({ status: "payment_too_small" });
    expect(projectLoan(terms("6.5", "1625.01"), owed).status).toBe("projected");
    expect(projectLoan(terms("6.5", "1626"), owed)).toMatchObject({ payments: 1369 });
  });
});

describe("other people's schedules", () => {
  it("agrees with a five-year car loan of $25,000 at 7%", () => {
    const loan = terms("7", "495.03");
    const months = schedule(loan, "25000");
    expect(months[0]).toEqual({ interest: "145.83", principal: "349.2", balance: "24650.8" });
    expect(months[1]).toEqual({ interest: "143.8", principal: "351.23", balance: "24299.57" });
    expect([12, 24, 36, 48, 60].map((nth) => months[nth - 1]!.balance)).toEqual([
      "20672.55",
      "16032.29",
      "11056.55",
      "5721.14",
      "0.02",
    ]);
    expect(projectLoan(loan, "25000")).toMatchObject({ payments: 60, interest: "4701.82" });
  });

  it("agrees with the regulator's sample: $15,773 of principal paid after five years", () => {
    const months = schedule(terms("3.875", "761.78"), "162000");
    expect(Number(months[59]!.balance)).toBeCloseTo(162000 - 15772.58, 2);
  });

  it("agrees with a servicer's own schedule, to its 361st payment of 90 cents", () => {
    const loan = terms("4.375", "523.05");
    const months = schedule(loan, "104760");
    expect(months[78]).toEqual({ interest: "335.62", principal: "187.43", balance: "91867.87" });
    expect(months[359]).toMatchObject({ principal: "521.15", balance: "0.9" });
    expect(months).toHaveLength(361);
    expect(projectLoan(loan, "104760")).toMatchObject({ payments: 360 });
  });

  it("compounds twice a year where the loan does", () => {
    const loan = terms("4.40", "625.13", "twice_yearly");
    expect(interestForMonth(loan, "100000")).toBe("363.35");
    expect(interestForMonth(terms("4.40", "627.26"), "100000")).toBe("366.67");
    expect(projectLoan(loan, "100000")).toMatchObject({ payments: 240 });
    // Twenty-five years of payments, which a twelfth of the rate calls 304 and 307.
    for (const [rate, payment, late] of [
      ["5", "1744.81", 304],
      ["6.5", "2009.47", 307],
    ] as const) {
      const { payments } = projectLoan(terms(rate, payment, "twice_yearly"), owed) as {
        payments: number;
      };
      expect([300, 301]).toContain(payments);
      expect(projectLoan(terms(rate, payment), owed)).toMatchObject({ payments: late });
    }
  });
});

describe("a loan at its edges", () => {
  it("divides where there is no interest", () => {
    expect(projectLoan(terms("0", "300"), "1000")).toEqual({
      status: "projected",
      payments: 4,
      lastPayment: "100",
      interest: "0",
    });
  });

  it("has nothing to say about a loan paid off, or one the lender owes back on", () => {
    expect(projectLoan(mortgage, "0")).toEqual({ status: "paid_off" });
    expect(projectLoan(mortgage, "-12.50")).toEqual({ status: "paid_off" });
  });

  it("is one payment where less than a payment is left, however little", () => {
    expect(projectLoan(mortgage, "10")).toEqual({
      status: "projected",
      payments: 1,
      lastPayment: "10.05",
      interest: "0.05",
    });
  });

  it("rounds a month's interest to the decimals its currency has", () => {
    expect(interestForMonth(terms("1.5", "100000", "monthly", 0), "30000001")).toBe("37500");
    expect(interestForMonth(terms("1.5", "1", "monthly", 3), "1234.567")).toBe("1.543");
  });

  it("stops counting after three hundred years rather than going on", () => {
    expect(projectLoan(terms("0", "1"), String(MAX_LOAN_PAYMENTS))).toMatchObject({
      payments: MAX_LOAN_PAYMENTS,
    });
    expect(projectLoan(terms("0", "1"), "99999999999999999999")).toEqual({ status: "too_long" });
  });

  it("offers a round extra payment of about a twentieth", () => {
    expect(extraToTry("1896.20")).toBe("100");
    expect(extraToTry("495.03")).toBe("20");
    expect(extraToTry("139800")).toBe("5000");
    expect(extraToTry("3.60")).toBe("0.2");
  });
});
