// @vitest-environment jsdom

import "@testing-library/jest-dom/vitest";
import { cleanup, render } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import type { FundGoal } from "../src/client/api.js";
import { FundBar, goalInWords } from "../src/client/FundProgress.js";
import { CALENDAR_MONTHS } from "../src/shared/periods.js";

/**
 * What a fund says about itself. The figures are the server's; these are the
 * sentences made of them, and which of them is left out.
 */
const goal = (over: Partial<FundGoal> = {}): FundGoal => ({
  targetAmount: "3000",
  dueDate: "2028-03-15",
  repeatMonths: 24,
  nextDueDate: "2030-03-15",
  saved: "860",
  periodsLeft: 14,
  perPeriod: "152.857142857142857143",
  paid: null,
  previous: null,
  ...over,
});

const said = (over: Partial<FundGoal> = {}, limit: string | null = "152.857142857142857143") =>
  goalInWords(CALENDAR_MONTHS, {
    goal: goal(over),
    unit: "month",
    currency: "USD",
    periodStart: "2027-01-01",
    limit,
  }).join(" ");

afterEach(cleanup);

describe("what a fund says about itself", () => {
  it("says what is there and how long is left", () => {
    expect(said()).toBe("$860.00 of $3,000.00. 14 months to go.");
    expect(said({ periodsLeft: 1 })).toBe("$860.00 of $3,000.00. 1 month to go.");
    expect(said({ periodsLeft: 0, perPeriod: null })).toBe("$860.00 of $3,000.00. Due this month.");
  });

  it("says what would catch it up, and never that somebody is behind", () => {
    expect(said({}, "107.857142857142857143")).toBe(
      "$860.00 of $3,000.00. 14 months to go. $45.00 more a month reaches it by March 2028.",
    );
    // A division's last digit is not a sum anybody has to find.
    expect(said({}, "152.857142857142857142")).toBe("$860.00 of $3,000.00. 14 months to go.");
    // Saving faster than it needs to is not news either.
    expect(said({}, "500")).toBe("$860.00 of $3,000.00. 14 months to go.");
  });

  it("says it is ready once there is nothing left to save", () => {
    expect(said({ saved: "3000", perPeriod: "0" })).toBe(
      "Ready: all $3,000.00 is here, due in March 2028.",
    );
  });

  it("names the month the last bill was paid in, with an amount that was not the one planned", () => {
    const previous = { dueDate: "2026-03-15", held: "0" };
    expect(
      said({ previous: { ...previous, paid: { amount: "3000", periodStart: "2026-02-01" } } }),
    ).toBe(
      "Paid in February 2026. Saving for the next one, due in March 2028. $860.00 of $3,000.00. 14 months to go.",
    );
    expect(
      said({ previous: { ...previous, paid: { amount: "2750", periodStart: "2026-04-01" } } }),
    ).toMatch(/^\$2,750\.00 paid in April 2026\. Saving for the next one/);
  });

  it("says which bill it is still keeping money for, and when it stopped", () => {
    const previous = { dueDate: "2026-12-15", paid: null };
    expect(said({ previous: { ...previous, held: "3000" }, saved: "0" })).toBe(
      "The one due in December 2026 has not come, so $3,000.00 is kept for it. $0.00 of $3,000.00. 14 months to go.",
    );
    expect(said({ previous: { ...previous, held: "0" } })).toMatch(
      /^Nothing was spent on the one due in December 2026, so what was saved for it counts toward this one\./,
    );
  });

  it("counts a payment made early, and asks for the rest", () => {
    const paid = { amount: "3000", periodStart: "2026-11-01" };
    expect(said({ paid, saved: "2000", periodsLeft: 2 })).toBe(
      "Paid in November 2026, ahead of March 2028. $2,000.00 of $3,000.00. 2 months to go.",
    );
    expect(said({ paid, saved: "3000", periodsLeft: 2 })).toBe(
      "Paid in November 2026, ahead of March 2028. Nothing more to save for it.",
    );
    // In the month it is due there is nothing left to say but when the next is.
    expect(said({ paid, saved: "3000", periodsLeft: 0, perPeriod: null })).toBe(
      "Paid in November 2026. The next one is due in March 2030.",
    );
  });

  it("says a debt from the last one is part of what this one needs", () => {
    expect(said({ saved: "-150" })).toBe(
      "$150.00 more went out than was saved, so it is added to what this one needs. $0.00 of $3,000.00. 14 months to go.",
    );
  });

  it("stops at its date when there is only one", () => {
    const once = { repeatMonths: null, nextDueDate: null, dueDate: "2026-06-01", periodsLeft: 0 };
    const paid = { amount: "3000", periodStart: "2026-06-01" };
    expect(said({ ...once, paid, saved: "0", perPeriod: null })).toBe("Paid in June 2026.");
    expect(said({ ...once, saved: "3000", perPeriod: null })).toBe(
      "It was needed by June 2026. $3,000.00 is left.",
    );
  });

  it("names a week by its first day and draws the bar for the eye alone", () => {
    expect(
      goalInWords(CALENDAR_MONTHS, {
        goal: goal({ dueDate: "2027-02-17", periodsLeft: 3 }),
        unit: "week",
        currency: "USD",
        periodStart: "2027-01-25",
        limit: "10",
      }).at(-1),
    ).toBe("$142.86 more a week reaches it by the week of Feb 15, 2027.");
    const { container } = render(<FundBar goal={goal()} />);
    expect(container.firstChild).toHaveAttribute("aria-hidden", "true");
    expect(container.querySelector("span")).toHaveStyle({ width: "28.66%" });
  });
});
