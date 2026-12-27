import { describe, expect, it } from "vitest";
import type { BudgetPlan, BudgetYearPeriod, FundGoal } from "../src/client/api.js";
import { activitySentence } from "../src/client/ActivityList.js";
import { fundDateSent } from "../src/client/BudgetEditDialog.js";
import {
  budgetInWords,
  changeableFrom,
  keptInWords,
  lastPeriodDay,
  periodEdge,
  periodInSentence,
  periodName,
  runsInWords,
} from "../src/client/budget-display.js";
import { budgetYearCsv, overColumn, sectionInWords, soFarSpan } from "../src/client/budget-year.js";
import { bucketLabel } from "../src/client/charts.js";
import { periodsBack, searchByName, searchToToday } from "../src/client/date-range.js";
import { goalInWords } from "../src/client/FundProgress.js";
import { monthStartInWords } from "../src/client/MonthStartPreference.js";
import { savedRange } from "../src/client/saved-view.js";
import { rangeForPresetOn } from "../src/shared/date-presets.js";
import {
  CALENDAR_MONTHS,
  changeMonthStart,
  type MonthStarts,
  periodsFrom,
} from "../src/shared/periods.js";

/**
 * What a month is called once it is not the calendar's: its days, and never a
 * month's name alone, which would be about other days.
 */
const payday: MonthStarts = [{ firstMonth: "2020-01-01", day: 25 }];

describe("a period by its days", () => {
  it("is a name for the calendar's and two dates for any other", () => {
    expect(periodName(CALENDAR_MONTHS, "month", "2027-02-01")).toBe("February 2027");
    expect(periodName(payday, "month", "2027-02-01")).toBe("Jan 25 – Feb 24, 2027");
    expect(periodName(payday, "month", "2027-01-01")).toBe("Dec 25, 2026 – Jan 24, 2027");
    expect(periodName(payday, "quarter", "2027-04-01")).toBe("Mar 25 – Jun 24, 2027");
    expect(periodName(payday, "year", "2027-01-01")).toBe("Dec 25, 2026 – Dec 24, 2027");
    // A week is nobody's month and is called what it was.
    expect(periodName(payday, "week", "2027-02-01")).toBe(
      periodName(CALENDAR_MONTHS, "week", "2027-02-01"),
    );
  });

  it("is a name for the months before there was a day chosen", () => {
    const since: MonthStarts = [{ firstMonth: "2027-02-01", day: 25 }];
    expect(periodName(since, "month", "2026-12-01")).toBe("December 2026");
    // Cut short by the first of the new ones, so its name would be wrong too.
    expect(periodName(since, "month", "2027-01-01")).toBe("Jan 1 – 24, 2027");
    expect(periodName(since, "month", "2027-02-01")).toBe("Jan 25 – Feb 24, 2027");
  });

  it("starts and ends a run on days", () => {
    expect(periodEdge(payday, "month", "2027-02-01", "start")).toBe("Jan 25, 2027");
    expect(periodEdge(payday, "month", "2027-02-01", "end")).toBe("Feb 24, 2027");
    expect(periodInSentence(payday, "month", "2027-02-01")).toBe(
      "the month of Jan 25 – Feb 24, 2027",
    );
    const budget = { periodUnit: "month", activeFrom: "2027-02-01", activeTo: null } as const;
    expect(runsInWords(payday, budget)).toBe("Jan 25, 2027 onward");
    expect(runsInWords(payday, { ...budget, activeTo: "2027-04-01" })).toBe(
      "Jan 25, 2027 to Apr 24, 2027",
    );
    expect(runsInWords(payday, { ...budget, activeTo: "2027-02-01" })).toBe(
      "Jan 25 – Feb 24, 2027 only",
    );
  });

  it("is on an axis as the day it starts, and as its name where it has one", () => {
    expect(bucketLabel("2027-01-25", "month", payday)).toBe("Jan 25");
    // The first column of a range that opens part-way through one.
    expect(bucketLabel("2027-02-03", "month", payday)).toBe("Feb 3");
    expect(bucketLabel("2026-12-25", "quarter", payday)).toBe("Dec 25, 2026");
    expect(bucketLabel("2027-02-01", "month")).toBe(bucketLabel("2027-02-20", "month"));
    expect(bucketLabel("2027-02-01", "week", payday)).toBe(bucketLabel("2027-02-01", "week"));
  });

  it("breaks over a narrow column between its two days and never inside one", () => {
    expect(overColumn("Dec 25, 2026 – Jan 24, 2027").split(" ")).toEqual([
      "Dec\u00a025,\u00a02026\u00a0–",
      "Jan\u00a024,\u00a02027",
    ]);
    expect(overColumn("Jan")).toBe("Jan");
  });

  it("is in what the year is over, in a sentence and in its file", () => {
    const periods = periodsFrom(payday, "month", "2027-01-01", "2027-12-01").map(
      ({ key, start, end }, at): BudgetYearPeriod => ({
        periodStart: key,
        start,
        end,
        state: at < 3 ? "finished" : at === 3 ? "running" : "later",
      }),
    );
    const section = {
      periodUnit: "month" as const,
      periods,
      rows: [],
      total: { cells: [], soFar: null as never },
      carryCutAt: null,
    };
    // Two dates and not four: the first day of the first and the last of the last.
    expect(soFarSpan(payday, section)).toBe("Dec 25, 2026 – Mar 24, 2027");
    expect(soFarSpan(payday, { ...section, periods: periods.slice(1) })).toBe("Jan 25 – Mar 24");
    expect(soFarSpan(payday, { ...section, periods: periods.slice(2) })).toBe("Feb 25 – Mar 24");
    expect(sectionInWords(payday, section)).toBe(
      "By the month. Planned, spent and left are for Dec 25, 2026 – Mar 24, 2027.",
    );
    const row = {
      kind: "category",
      id: "food",
      name: "Food",
      groupId: null,
      cells: periods.map(() => ({ planned: "1", spent: null })),
      soFar: { planned: "3", spent: "0", left: "3", periods: 3, spentWithoutBudget: "0" },
      carriedIn: null,
    };
    const [heading, food] = budgetYearCsv(payday, {
      year: 2027,
      currencies: [{ currency: "USD", sections: [{ ...section, rows: [row] }] }],
    } as never).split(/\r?\n/);
    expect(heading).toContain('"Jan 25 – Feb 24, 2027 planned"');
    expect(heading).not.toContain("February");
    expect(food).toContain('"Dec 25, 2026 – Mar 24, 2027"');
  });
});

describe("what a budget says", () => {
  const plan = {
    id: "plan",
    targetName: "Trip",
    currency: "USD",
    periodUnit: "month",
    amount: "100",
    amountRule: "fixed",
    activeFrom: "2027-02-01",
    activeTo: null,
    targetAmount: null,
    targetDate: null,
    targetRepeatMonths: null,
  } as BudgetPlan;

  it("counts from the day its first month starts", () => {
    expect(budgetInWords(payday, plan)).toBe(
      "Budgeting $100.00 for Trip every month, from Jan 25, 2027.",
    );
    expect(
      budgetInWords(payday, {
        ...plan,
        amountRule: "sinking_fund",
        targetAmount: "500",
        targetDate: "2027-07-01",
      }),
    ).toBe(
      "Saving $500.00 for Trip by the month of Jun 25 – Jul 24, 2027, some of it every month from Jan 25, 2027.",
    );
    // The amount is the first month's alone, so that one is said whole.
    expect(
      budgetInWords(payday, { ...plan, amountRule: "incremental", percentOfPrevious: "3" }),
    ).toBe(
      "Budgeting $100.00 for Trip in the month of Jan 25 – Feb 24, 2027, and 3% more each month after it.",
    );
  });

  it("keeps an amount set for one month under that month's days", () => {
    expect(
      keptInWords(payday, [
        { periodUnit: "month", periodStart: "2027-03-01", amount: "20", currency: "USD" } as never,
      ]),
    ).toBe("The month of Feb 25 – Mar 24, 2027 keeps the amount set for it alone, $20.00.");
  });

  it("names a fund's bill by the month its day is in", () => {
    const goal: FundGoal = {
      targetAmount: "600",
      dueDate: "2027-07-28",
      repeatMonths: 6,
      nextDueDate: "2028-01-28",
      saved: "100",
      periodsLeft: 5,
      perPeriod: "120",
      paid: null,
      previous: {
        dueDate: "2027-01-28",
        paid: { amount: "600", periodStart: "2027-02-01" },
        held: "0",
      },
    };
    expect(
      goalInWords(payday, {
        goal,
        unit: "month",
        currency: "USD",
        periodStart: "2027-03-01",
        limit: "100",
      }).join(" "),
    ).toBe(
      "Paid in the month of Jan 25 – Feb 24, 2027. Saving for the next one, due in the month of Jul 25 – Aug 24, 2027. $100.00 of $600.00. 5 months to go. $20.00 more a month reaches it by the month of Jul 25 – Aug 24, 2027.",
    );
  });

  it("says a fund's only date has gone when the month it is in has, and not the calendar's", () => {
    const goal: FundGoal = {
      targetAmount: "600",
      dueDate: "2027-06-25",
      repeatMonths: null,
      nextDueDate: null,
      saved: "500",
      periodsLeft: 0,
      perPeriod: null,
      paid: null,
      previous: null,
    };
    const said = (periodStart: string) =>
      goalInWords(payday, { goal, unit: "month", currency: "USD", periodStart, limit: "0" }).join(
        " ",
      );
    // The 25th of June begins the month kept under July.
    expect(said("2027-07-01")).not.toContain("It was needed");
    expect(said("2027-08-01")).toContain("It was needed by the month of Jun 25 – Jul 24, 2027.");
  });

  it("offers the month under way first, which a week before the 1st is the next one", () => {
    const from = (today: string) => changeableFrom(payday, plan, today)[0];
    expect(from("2027-03-24")).toBe("2027-03-01");
    expect(from("2027-03-25")).toBe("2027-04-01");
  });

  it("shows the last day it runs to, and the date it always did for a calendar's", () => {
    expect(lastPeriodDay(payday, "month", "2027-02-01")).toBe("2027-02-24");
    expect(lastPeriodDay(CALENDAR_MONTHS, "month", "2027-02-01")).toBe("2027-02-01");
  });

  it("sends a date a fund saves up to once as the first day of its month", () => {
    const sent = (targetDate: string, targetRepeatMonths = "") =>
      fundDateSent(payday, "month", { targetDate, targetRepeatMonths });
    // The first of July is a day of the month from 25 June, and so is the 30th.
    expect(sent("2027-07-01")).toBe("2027-06-25");
    expect(sent("2027-06-30")).toBe("2027-06-25");
    // To the day where the later ones are counted from it.
    expect(sent("2027-07-28", "6")).toBe("2027-07-28");
    expect(sent("")).toBe("");
  });

  it("is in the activity log by the same days", () => {
    const event = {
      entityType: "budget_plan",
      operation: "budgetPlan.changeFrom",
      after: { periodUnit: "month", activeFrom: "2027-02-01" },
    };
    expect(activitySentence(event, undefined, payday)).toContain("changed from Jan 25, 2027 on");
    expect(activitySentence(event)).toContain("changed from February 2027 on");
    const move = {
      entityType: "budget_move",
      operation: "budgetEntry.move",
      after: {
        amount: "50",
        currency: "USD",
        periodUnit: "month",
        periodStart: "2027-02-01",
        from: { name: "Food" },
        to: { name: "Fun" },
      },
    };
    expect(activitySentence(move, undefined, payday)).toContain(
      "for the month of Jan 25 – Feb 24, 2027",
    );
  });
});

describe("a range by its name", () => {
  const today = "2027-02-10";

  it("is their own month and year, and everybody else's as it was", () => {
    const days = (preset: "this-month" | "last-month" | "year-to-date" | "last-year" | "last-30") =>
      Object.values(rangeForPresetOn(preset, today, payday)).join(" ");
    expect(days("this-month")).toBe("2027-01-25 2027-02-10");
    expect(days("last-month")).toBe("2026-12-25 2027-01-24");
    expect(days("year-to-date")).toBe("2026-12-25 2027-02-10");
    expect(days("last-year")).toBe("2025-12-25 2026-12-24");
    expect(days("last-30")).toBe("2027-01-12 2027-02-10");
    // In the last week of December the year is the next one, two days old.
    expect(rangeForPresetOn("year-to-date", "2026-12-26", payday)).toEqual({
      start: "2026-12-25",
      end: "2026-12-26",
    });
  });

  it("starts the last few of them on a day and not on the date one is kept under", () => {
    expect(periodsBack(payday, "month", today, 1)).toBe("2027-01-25");
    expect(periodsBack(payday, "month", today, 3)).toBe("2026-11-25");
    expect(periodsBack(payday, "month", "2027-02-26", 1)).toBe("2027-02-25");
  });

  it("is saved as the name only while the days beside it are the ones it means", () => {
    const theirs = rangeForPresetOn("this-month", today, payday);
    expect(savedRange({ preset: "this-month", ...theirs }, today, payday)).toEqual({
      preset: "this-month",
    });
    const calendar = rangeForPresetOn("this-month", today, CALENDAR_MONTHS);
    expect(savedRange({ preset: "this-month", ...calendar }, today, payday)).toEqual(calendar);
  });

  it("goes to a page that reads it another way as the name, and any other days as days", () => {
    const theirs = "preset=last-year&start=2025-12-25&end=2026-12-24&compare=previous-year";
    expect(searchByName(theirs, today, payday)).toBe("preset=last-year&compare=previous-year");
    const typed = "preset=custom&start=2026-04-06&end=2027-04-05";
    expect(searchByName(typed, today, payday)).toBe(typed);
    // The name with the calendar's days beside it, which is a range of theirs.
    const other = "preset=last-year&start=2026-01-01&end=2026-12-31";
    expect(searchByName(other, today, payday)).toBe(other);
  });

  it("stops a figure's link at today without moving where it starts", () => {
    const ahead = "start=2027-01-25&end=2027-02-24&preset=custom";
    expect(new URLSearchParams(searchToToday(ahead, today, payday)).get("end")).toBe(today);
    expect(searchToToday("preset=this-month", today, payday)).toBe("preset=this-month");
    // An address with an end and no start, which starts where its month does.
    expect(new URLSearchParams(searchToToday("end=2027-02-24", today, payday)).get("start")).toBe(
      "2027-01-25",
    );
  });
});

describe("what choosing a day will do, said before it is saved", () => {
  const said = (starts: MonthStarts, day: number, today: string) =>
    monthStartInWords(changeMonthStart(starts, day, today), day, today);

  it("says the day the month under way runs to and the day the first new one starts", () => {
    expect(said(CALENDAR_MONTHS, 25, "2026-12-26")).toBe(
      "The month under way runs to Dec 31, 2026, the one after it is Jan 1 – 24, 2027, and from Jan 25, 2027 every month starts on day 25.",
    );
    expect(said(CALENDAR_MONTHS, 28, "2026-12-26")).toBe(
      "The month under way runs to Dec 27, 2026, and from Dec 28, 2026 every month starts on day 28.",
    );
    expect(said(CALENDAR_MONTHS, 10, "2026-12-26")).toBe(
      "The month under way runs to Jan 9, 2027, and from Jan 10, 2027 every month starts on day 10.",
    );
  });

  it("says what a shorter month does, only for a day some of them lack", () => {
    expect(said(CALENDAR_MONTHS, 31, "2027-02-10")).toBe(
      "The month under way runs to Feb 27, 2027, and from Feb 28, 2027 every month starts on day 31 or the last day of a shorter month.",
    );
  });

  it("says only which days the month under way has once nothing is waiting to begin", () => {
    expect(said(payday, 25, "2027-02-10")).toBe("The month under way is Jan 25 – Feb 24, 2027.");
  });

  it("goes back to the calendar in as many words", () => {
    expect(said(payday, 1, "2027-02-10")).toBe(
      "The month under way runs to Feb 28, 2027, and from Mar 1, 2027 every month starts on day 1.",
    );
  });
});
