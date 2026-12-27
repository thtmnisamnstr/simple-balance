import { describe, expect, it } from "vitest";
import type { BudgetPeriodUnit } from "../src/shared/domain.js";
import { dueDateAfter, fundDateCarriedTo, fundDueFrom } from "../src/shared/budget-funds.js";
import {
  addPeriods,
  CALENDAR_MONTHS,
  type Period,
  periodsCovering,
} from "../src/shared/periods.js";
import {
  type AmountsSet,
  foldBudget,
  type FoldFacts,
  type FoldPlan,
} from "../src/server/services/budget-fold.js";

/**
 * The carry and the funds, worked by hand and compared.
 *
 * `tests/integration/budgets.integration.test.ts` asks the same questions of
 * the whole report. This is where the arithmetic is small enough to do in a
 * table, and where a bill can come in any month without a ledger to put it in.
 */
const plan = (over: Partial<FoldPlan>): FoldPlan => ({
  amount: "0",
  activeFrom: "2026-01-01",
  activeTo: null,
  rollover: true,
  rolloverCap: null,
  targetAmount: null,
  targetDate: null,
  targetRepeatMonths: null,
  ruleLookback: null,
  rulePercent: null,
  priority: 0,
  amountRule: "fixed",
  ...over,
});

const fund = (over: Partial<FoldPlan>) =>
  plan({ targetAmount: "600", targetDate: "2026-06-15", amountRule: "sinking_fund", ...over });

const june = { periodStart: "2026-06-01", start: "2026-06-01", end: "2026-06-30" };

/**
 * What came in and out, by the number of the period, counting from one, and
 * which one is under way when the ones after it have not come.
 */
type Happened = {
  spent?: Record<number, string>;
  set?: Record<number, string>;
  running?: number;
  /** Amounts set by hand before the first period folded, by the period they are for. */
  setEarlier?: AmountsSet;
};

function run(
  plans: FoldPlan | FoldPlan[],
  periods: number,
  { spent = {}, set = {}, running = Infinity, setEarlier = new Map() }: Happened = {},
  unit: BudgetPeriodUnit = "month",
  from = "2026-01-01",
) {
  const list = periodsCovering(CALENDAR_MONTHS, unit, from, addPeriods(unit, from, periods - 1));
  const factsOf = ({ key }: Period): FoldFacts => {
    const number = list.findIndex((period) => period.key === key) + 1;
    return {
      spent: spent[number] ?? "0",
      entry: set[number] ?? null,
      previousIncome: null,
      ...(number < running ? {} : { ahead: number === running ? "running" : "later" }),
    };
  };
  return foldBudget(CALENDAR_MONTHS, unit, [plans].flat(), list, factsOf, setEarlier);
}

/** Asked for in each period, to the whole unit, which is how the table is written. */
const asks = (folded: ReturnType<typeof run>) =>
  folded.map(({ limit }) => Number(Number(limit).toFixed(2)));

describe("a fund that comes back", () => {
  const twiceAYear = fund({ targetRepeatMonths: 6 });
  const HUNDRED = Array<number>(12).fill(100);

  // `$600` every six months, due in months 6 and 12, starting from nothing. The
  // rows are the ones four rules were compared on, and rolling the simple
  // rule's date on is right only for the first of them.
  it.each<[string, Record<number, string>, number[]]>([
    ["on time", { 6: "600", 12: "600" }, HUNDRED],
    ["two months early", { 4: "600", 12: "600" }, HUNDRED],
    ["in halves, the month before and the month it is due", { 5: "300", 6: "300" }, HUNDRED],
    ["one month late", { 7: "600", 12: "600" }, HUNDRED],
    [
      "for more than was saved",
      { 6: "660", 12: "600" },
      [...Array<number>(6).fill(100), ...Array<number>(6).fill(110)],
    ],
    [
      "for less than was saved",
      { 6: "540", 12: "600" },
      [...Array<number>(6).fill(100), ...Array<number>(6).fill(90)],
    ],
    // Its $600 is kept for it for two months, and in the third the next one is
    // as near and it is counted. By then two more hundreds had gone in.
    ["never", { 12: "600" }, [...Array<number>(8).fill(100), 0, 0, 0, 0]],
  ])("asks what it should when the bill comes %s", (_when, spent, expected) => {
    expect(asks(run(twiceAYear, 12, { spent }))).toEqual(expected);
  });

  it("does not change what a month asks for by what is spent in it", () => {
    const before = run(twiceAYear, 4);
    const after = run(twiceAYear, 4, { spent: { 4: "600" } });
    expect(after[3]!.limit).toBe(before[3]!.limit);
  });

  it("asks for all of it when it starts in the month it is due, and evenly after", () => {
    const late = fund({ activeFrom: "2026-05-01", targetRepeatMonths: 6 });
    // Two months to find the first, then six for each one after.
    expect(asks(run(late, 9, { spent: { 2: "600", 8: "600" } }, "month", "2026-05-01"))).toEqual([
      300, 300, 100, 100, 100, 100, 100, 100, 100,
    ]);
  });

  it("takes a bill nearer the last date than the next as the last one, late", () => {
    // Month 8 is two past June and four before December. Paid by what was put
    // by for it, so nothing after it changes.
    expect(asks(run(twiceAYear, 12, { spent: { 8: "600", 12: "600" } }))).toEqual(HUNDRED);
  });

  it("takes one exactly between two dates as the next one, early", () => {
    // By month 9 June's was given up on and its $600 counted, so the fund had
    // $800 and asked for nothing. The bill in month 9 is December's: $600 of
    // the $800, and nothing more is needed before the date.
    const folded = run(twiceAYear, 14, { spent: { 9: "600" } });
    expect(asks(folded).slice(8, 12)).toEqual([0, 0, 0, 0]);
    expect(folded[9]!.goal!.paid).toEqual({
      amount: "600",
      periodStart: "2026-09-01",
      start: "2026-09-01",
      end: "2026-09-30",
    });
    // Then the $200 that never went anywhere counts toward June.
    expect(asks(folded)[12]).toBeCloseTo((600 - 200) / 6, 2);
  });

  it("treats a bill paid and given back as not paid", () => {
    const folded = run(twiceAYear, 8, { spent: { 6: "600", 7: "-600" } });
    expect(folded[7]!.goal!.previous).toEqual({
      dueDate: "2026-06-15",
      paid: null,
      held: "600",
    });
  });

  it("lets an amount set for one month win, and finds the difference afterward", () => {
    const folded = run(twiceAYear, 12, { set: { 2: "0" }, spent: { 6: "600", 12: "600" } });
    expect(asks(folded).slice(0, 6)).toEqual([100, 0, 125, 125, 125, 125]);
    // The one after it is not still catching up.
    expect(asks(folded).slice(6)).toEqual(Array<number>(6).fill(100));
  });

  it("adds a debt from the last bill to the next, and never asks for less than nothing", () => {
    const folded = run(twiceAYear, 12, { spent: { 6: "1800" } });
    expect(asks(folded).slice(6)).toEqual(Array<number>(6).fill(300));
    const spare = run(twiceAYear, 12, { set: { 1: "5000" }, spent: { 6: "600" } });
    expect(asks(spare).slice(1)).toEqual(Array<number>(11).fill(0));
  });

  it("saves by the week, the quarter and the year", () => {
    // Weeks between one 15th and the next: the fund starts in the week of
    // January 12 with the first due on February 15, which is in the fifth week.
    const weekly = run(
      fund({ activeFrom: "2026-01-12", targetDate: "2026-02-15", targetRepeatMonths: 1 }),
      13,
      { spent: { 5: "600", 9: "600", 14: "600" } },
      "week",
      "2026-01-12",
    );
    expect(asks(weekly).slice(0, 5)).toEqual(Array<number>(5).fill(120));
    // Four weeks to March 15, and then five to April 15.
    expect(asks(weekly).slice(5, 9)).toEqual(Array<number>(4).fill(150));
    expect(weekly[9]!.goal!.dueDate).toBe("2026-04-15");

    const quarterly = run(
      fund({ targetDate: "2026-12-20", targetRepeatMonths: 12 }),
      8,
      { spent: { 4: "600", 8: "600" } },
      "quarter",
    );
    expect(asks(quarterly)).toEqual(Array<number>(8).fill(150));

    const yearly = run(
      fund({ targetDate: "2028-03-01", targetRepeatMonths: 36 }),
      6,
      { spent: { 3: "600", 6: "600" } },
      "year",
    );
    expect(asks(yearly)).toEqual(Array<number>(6).fill(200));
  });

  it("goes on through a target changed part-way", () => {
    // The same bill, found out in March to be $900: the plan is closed at
    // February and another opened, and what was saved goes with it.
    const [first, second] = [
      fund({ targetRepeatMonths: 6, activeTo: "2026-02-01" }),
      fund({ targetRepeatMonths: 6, activeFrom: "2026-03-01", targetAmount: "900" }),
    ];
    expect(asks(run([first, second], 12, { spent: { 6: "900", 12: "900" } }))).toEqual([
      100, 100, 175, 175, 175, 175, 150, 150, 150, 150, 150, 150,
    ]);
  });

  it("knows the last bill was real when the target changes after it", () => {
    // July's plan is new and its first date is December, so by its own dates
    // there was no bill in June. There was, and it has not come yet.
    const [first, second] = [
      fund({ targetRepeatMonths: 6, activeTo: "2026-06-01" }),
      fund({
        targetRepeatMonths: 6,
        activeFrom: "2026-07-01",
        targetAmount: "1200",
        targetDate: "2026-12-15",
      }),
    ];
    const folded = run([first, second], 8);
    expect(asks(folded).slice(6)).toEqual([200, 200]);
    // What is kept for it is what that bill was, not what this one will be.
    expect(folded[6]!.goal!.previous!.held).toBe("600");
  });
});

describe("a fund that saves up once", () => {
  it("is asked for what it always was, and for nothing after its date", () => {
    expect(asks(run(fund({}), 9, { spent: { 6: "600" } }))).toEqual([
      100, 100, 100, 100, 100, 100, 0, 0, 0,
    ]);
    // Spending from it early is a hole in it, as it has always been: nothing
    // says another one is coming that the spending could belong to.
    expect(asks(run(fund({}), 6, { spent: { 4: "400" } }))).toEqual([100, 100, 100, 100, 300, 300]);
  });
});

describe("how a fund says it is getting on", () => {
  const goalAt = (month: number, folded: ReturnType<typeof run>) => folded[month - 1]!.goal!;

  it("counts down to the date and says what is here", () => {
    const folded = run(fund({ targetRepeatMonths: 6 }), 3);
    expect(goalAt(3, folded)).toEqual({
      targetAmount: "600",
      dueDate: "2026-06-15",
      duePeriod: june,
      repeatMonths: 6,
      nextDueDate: "2026-12-15",
      saved: "300",
      periodsLeft: 3,
      perPeriod: "100",
      paid: null,
      previous: null,
    });
  });

  it("says what each month has to find once one was set lower", () => {
    const folded = run(fund({ targetRepeatMonths: 6 }), 2, { set: { 2: "40" } });
    // $140 of $600 with four months to go.
    expect(goalAt(2, folded)).toMatchObject({ saved: "140", periodsLeft: 4, perPeriod: "115" });
  });

  it("names the month a bill was paid in, and saves for the next", () => {
    const folded = run(fund({ targetRepeatMonths: 6 }), 8, { spent: { 5: "250", 6: "350" } });
    expect(goalAt(6, folded).paid).toEqual({ amount: "600", ...june });
    expect(goalAt(8, folded)).toMatchObject({
      dueDate: "2026-12-15",
      saved: "200",
      paid: null,
      previous: {
        dueDate: "2026-06-15",
        paid: { amount: "600", ...june },
        held: "0",
      },
    });
  });

  it("keeps the money for a bill that is late, and counts it once it was given up on", () => {
    const folded = run(fund({ targetRepeatMonths: 6 }), 9);
    expect(goalAt(7, folded)).toMatchObject({
      saved: "100",
      previous: { held: "600", paid: null },
    });
    // Nearer December than June now, so it is all toward December's.
    expect(goalAt(9, folded)).toMatchObject({ saved: "800", previous: { held: "0", paid: null } });
  });

  it("goes below nothing when a bill took more than there was", () => {
    const folded = run(fund({ targetRepeatMonths: 6 }), 7, { spent: { 6: "900" } });
    expect(goalAt(7, folded)).toMatchObject({ saved: "-150", perPeriod: "150" });
  });

  it("stops at its date when it saves up once, and says it was paid", () => {
    const folded = run(fund({}), 8, { spent: { 6: "600" } });
    expect(goalAt(5, folded)).toMatchObject({ saved: "500", periodsLeft: 1, nextDueDate: null });
    expect(goalAt(8, folded)).toMatchObject({
      // A fund that saves up once keeps the month it is needed by and no day.
      dueDate: "2026-06-01",
      duePeriod: june,
      saved: "0",
      periodsLeft: 0,
      perPeriod: null,
      paid: { amount: "600", ...june },
    });
    expect(run(plan({ amount: "50" }), 1)[0]!.goal).toBeNull();
  });
});

describe("a budget that steps up", () => {
  const stepped = (over: Partial<FoldPlan>) =>
    plan({ amount: "100", rulePercent: "10", amountRule: "incremental", rollover: false, ...over });

  it("starts again from its own amount where another one ends", () => {
    // Changed from April on: April is the new amount as typed, and not a tenth
    // more than what March's budget had stepped up to.
    const folded = run(
      [
        stepped({ activeTo: "2026-03-01" }),
        stepped({ activeFrom: "2026-04-01", amount: "200", rulePercent: "5" }),
      ],
      6,
    );
    expect(asks(folded)).toEqual([100, 110, 121, 200, 210, 220.5]);
  });

  it("steps from an amount somebody set for one month", () => {
    expect(asks(run(stepped({}), 4, { set: { 2: "50" } }))).toEqual([100, 50, 55, 60.5]);
  });
});

describe("the months that have not come", () => {
  it("takes a bill to be paid on its date, and the next to be saved for after it", () => {
    const folded = run(fund({ targetRepeatMonths: 6 }), 12, { running: 3 });
    expect(asks(folded)).toEqual(Array<number>(12).fill(100));
    // Assumed for what comes after it, and never said to have been spent.
    expect(folded[5]).toMatchObject({ remaining: "600", goal: { paid: null } });
    expect(folded[6]).toMatchObject({ carriedIn: "0" });
  });

  it("takes the rest of one that has been paid in part, and nothing of one paid", () => {
    const partly = run(fund({ targetRepeatMonths: 6 }), 8, { running: 6, spent: { 5: "250" } });
    expect(asks(partly).slice(6)).toEqual([100, 100]);
    const paid = run(fund({ targetRepeatMonths: 6 }), 8, { running: 6, spent: { 6: "650" } });
    expect(asks(paid).slice(6).map(Math.round)).toEqual([108, 108]);
  });

  it("assumes nothing about a bill in a month that is over", () => {
    const folded = run(fund({ targetRepeatMonths: 6 }), 8, { running: 7 });
    expect(folded[6]!.carriedIn).toBe("600");
  });

  it("does the same for a fund that saves up once", () => {
    const folded = run(fund({}), 8, { running: 2 });
    expect(asks(folded)).toEqual([100, 100, 100, 100, 100, 100, 0, 0]);
    expect(folded[7]!.carriedIn).toBe("0");
  });

  it("says an amount that waits for figures is not known yet, unless somebody set it", () => {
    const average = plan({ amount: "80", ruleLookback: 2, amountRule: "trailing_average" });
    const folded = run(average, 5, {
      running: 3,
      spent: { 1: "60", 2: "120" },
      set: { 5: "75" },
    });
    expect(folded.map(({ limit, undecided }) => (undecided ? "?" : limit))).toEqual([
      "80",
      "60",
      "90",
      "?",
      "75",
    ]);
    expect(folded[3]).toMatchObject({ limit: null, available: null, remaining: null });
    // A share of what came in waits too, and a step does not: what it steps
    // from is already decided.
    const share = plan({ rulePercent: "10", amountRule: "percent_of_income" });
    expect(run(share, 3, { running: 2 }).map((one) => one.undecided)).toEqual([false, false, true]);
    const stepped = plan({ amount: "100", rulePercent: "10", amountRule: "incremental" });
    expect(asks(run(stepped, 3, { running: 1 }))).toEqual([100, 110, 121]);
  });
});

describe("a budget that steps up, read from part-way through", () => {
  const stepped = plan({
    amount: "100",
    activeFrom: "2025-01-01",
    rulePercent: "10",
    amountRule: "incremental",
  });

  it("says what it had come to, wherever the reading starts", () => {
    const whole = run(stepped, 18, {}, "month", "2025-01-01");
    for (const from of [1, 5, 12]) {
      const part = run(stepped, 18 - from, {}, "month", addPeriods("month", "2025-01-01", from));
      expect(part.map(({ limit }) => limit)).toEqual(whole.slice(from).map(({ limit }) => limit));
    }
  });

  it("steps from an amount set by hand before it, and from the last of them", () => {
    const setEarlier: AmountsSet = new Map([
      ["2025-11-01", { amount: "200" }],
      ["2025-06-01", { amount: "50" }],
      // Before this budget began, and after the reading starts: neither is a step.
      ["2024-12-01", { amount: "9" }],
      ["2026-05-01", { amount: "7" }],
    ]);
    expect(asks(run(stepped, 2, { setEarlier }))).toEqual([242, 266.2]);
    // The first period of a budget is the amount typed, whatever was set before.
    expect(asks(run({ ...stepped, activeFrom: "2026-01-01" }, 2, { setEarlier }))).toEqual([
      100, 110,
    ]);
  });
});

describe("a budget's place in the funding order", () => {
  it("changes nothing about what the budget after it starts from", () => {
    const after = plan({
      amount: "80",
      activeFrom: "2026-03-01",
      ruleLookback: 3,
      amountRule: "trailing_average",
    });
    const asked = (priority: number) =>
      asks(
        run([plan({ amount: "50", activeTo: "2026-02-01", rollover: false, priority }), after], 4, {
          spent: { 1: "10", 2: "20", 3: "60" },
        }),
      );
    expect(asked(0)).toEqual([50, 50, 80, 60]);
    expect(asked(1)).toEqual(asked(0));
  });
});

describe("the dates a bill comes round on", () => {
  it("counts from the first and not from the one before, so a 31st comes back to it", () => {
    expect([1, 2, 3].map((turn) => dueDateAfter("2026-12-31", 2, turn))).toEqual([
      "2027-02-28",
      "2027-04-30",
      "2027-06-30",
    ]);
    expect(dueDateAfter("2026-12-31", 2, 4)).toBe("2027-08-31");
    expect(dueDateAfter("2027-08-31", 6, -1)).toBe("2027-02-28");
  });

  it("finds the next one from anywhere, and none after a date that comes once", () => {
    const repeats = { targetDate: "2026-06-15", targetRepeatMonths: 6 };
    expect(fundDueFrom(CALENDAR_MONTHS, "month", repeats, "2026-01-01")!.date).toBe("2026-06-15");
    expect(fundDueFrom(CALENDAR_MONTHS, "month", repeats, "2026-06-01")!.date).toBe("2026-06-15");
    expect(fundDueFrom(CALENDAR_MONTHS, "month", repeats, "2026-07-01")!.date).toBe("2026-12-15");
    expect(fundDueFrom(CALENDAR_MONTHS, "month", repeats, "2031-01-01")!.date).toBe("2031-06-15");
    // The week of June 15 is over by the 22nd, and the 15th is in it.
    expect(
      fundDueFrom(CALENDAR_MONTHS, "week", { ...repeats, targetRepeatMonths: 1 }, "2026-06-22")!
        .date,
    ).toBe("2026-07-15");
    const once = { targetDate: "2026-06-01", targetRepeatMonths: null };
    expect(fundDueFrom(CALENDAR_MONTHS, "month", once, "2026-06-01")!.date).toBe("2026-06-01");
    expect(fundDueFrom(CALENDAR_MONTHS, "month", once, "2026-07-01")).toBeNull();
  });

  /** A budget changed part-way starts again from a date of its own, any number of times. */
  it("moves none of them when a budget is carried on from a later month", () => {
    const months = Array.from({ length: 128 }, (_, index) =>
      addPeriods("month", "2024-01-01", index),
    );
    // Four years on from each, which is past a leap year and past every turn.
    const dates = (fund: { targetDate: string; targetRepeatMonths: number }, from: number) =>
      months
        .slice(from, from + 48)
        .map((key) => fundDueFrom(CALENDAR_MONTHS, "month", fund, key)!.date);
    for (const targetDate of ["2024-01-15", "2024-02-29", "2024-03-30", "2024-01-31"]) {
      for (const targetRepeatMonths of [2, 5, 6, 12]) {
        const fund = { targetDate, targetRepeatMonths };
        const due = months.map((key) => fundDueFrom(CALENDAR_MONTHS, "month", fund, key)!.date);
        let carried = fund;
        for (const [index, key] of months.slice(0, 56).entries()) {
          // One after another, each from what the last one left.
          carried = {
            ...fund,
            targetDate: fundDateCarriedTo(CALENDAR_MONTHS, "month", carried, key),
          };
          expect(dates(carried, index), `${targetDate}, ${targetRepeatMonths}, ${key}`).toEqual(
            due.slice(index, index + 48),
          );
        }
      }
    }
  });

  it("starts from the next one wherever its month has room for the day", () => {
    const carried = (targetDate: string, repeat: number, key: string, into?: number) =>
      fundDateCarriedTo(
        CALENDAR_MONTHS,
        "month",
        { targetDate, targetRepeatMonths: repeat },
        key,
        into,
      );
    expect(carried("2025-08-15", 6, "2026-10-01")).toBe("2027-02-15");
    expect(carried("2025-08-31", 6, "2026-10-01")).toBe("2026-08-31");
    expect(carried("2025-08-31", 6, "2027-03-01")).toBe("2027-08-31");
    // Every twelve months from February, which never has a 31st.
    expect(carried("2025-08-31", 6, "2026-10-01", 12)).toBe("2027-02-28");
  });

  /** Every two months from February is December, which has a 31st and no bill. */
  it("brings no bill forward when it comes round more or less often from here on", () => {
    for (const targetDate of ["2024-01-15", "2024-02-29", "2024-03-30", "2024-01-31"]) {
      for (const targetRepeatMonths of [2, 6, 12, 19]) {
        const fund = { targetDate, targetRepeatMonths };
        for (let index = 0; index < 60; index += 1) {
          const key = addPeriods("month", "2024-01-01", index);
          const next = fundDueFrom(CALENDAR_MONTHS, "month", fund, key)!.date;
          for (const every of [2, 3, 4, 6, 12, 18]) {
            const changed = {
              targetDate: fundDateCarriedTo(CALENDAR_MONTHS, "month", fund, key, every),
              targetRepeatMonths: every,
            };
            expect(
              fundDueFrom(CALENDAR_MONTHS, "month", changed, key)!.date,
              `${targetDate}, ${targetRepeatMonths} to ${every}, ${key}`,
            ).toBe(next);
          }
        }
      }
    }
  });
});
