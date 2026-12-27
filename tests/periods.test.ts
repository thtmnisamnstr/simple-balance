import { describe, expect, it } from "vitest";
import { calendarDayIn } from "../src/shared/recurrence-dates.js";
import {
  addPeriods,
  CALENDAR_MONTHS,
  changeMonthStart,
  isCalendarPeriod,
  type MonthStarts,
  monthStartDayOf,
  periodAt,
  periodNamed,
  periodOf,
  periodsBetween,
  periodsCovering,
} from "../src/shared/periods.js";

const from = (firstMonth: string, day: number): MonthStarts => [{ firstMonth, day }];
/** A day chosen so long ago that every month here has it. */
const always = (day: number) => from("1990-01-01", day);

const nextDay = (date: string) =>
  new Date(Date.parse(`${date}T00:00:00Z`) + 86_400_000).toISOString().slice(0, 10);
const daysIn = ({ start, end }: { start: string; end: string }) =>
  (Date.parse(end) - Date.parse(start)) / 86_400_000 + 1;
/** A month as its two days, which is the whole of what somebody sees of it. */
const span = (starts: MonthStarts, key: string) => {
  const { start, end } = periodAt(starts, "month", key);
  return `${start} ${end}`;
};

/**
 * `tests/integration/periods.integration.test.ts` holds these to PostgreSQL day
 * by day. This is the half that needs no database: what each one is for.
 */
describe("a budget's periods", () => {
  it("starts a week on its Monday, across a year end", () => {
    expect(periodOf(CALENDAR_MONTHS, "week", "2027-01-03")).toEqual({
      key: "2026-12-28",
      start: "2026-12-28",
      end: "2027-01-03",
    });
    expect(periodOf(CALENDAR_MONTHS, "week", "2027-01-04").start).toBe("2027-01-04");
  });

  it("ends a month on the last day it has", () => {
    expect(periodOf(CALENDAR_MONTHS, "month", "2028-02-10").end).toBe("2028-02-29");
    expect(periodOf(CALENDAR_MONTHS, "quarter", "2026-08-31")).toEqual({
      key: "2026-07-01",
      start: "2026-07-01",
      end: "2026-09-30",
    });
    expect(periodOf(CALENDAR_MONTHS, "year", "2026-08-31").end).toBe("2026-12-31");
  });

  it("steps by whole periods in either direction", () => {
    expect(addPeriods("month", "2026-01-01", -1)).toBe("2025-12-01");
    expect(addPeriods("quarter", "2026-10-01", 1)).toBe("2027-01-01");
    expect(addPeriods("year", "2026-01-01", -3)).toBe("2023-01-01");
    expect(addPeriods("week", "2026-12-28", 1)).toBe("2027-01-04");
  });

  it("counts the periods between two of them, and lists both ends", () => {
    expect(periodsBetween("month", "2025-11-01", "2027-02-01")).toBe(15);
    expect(periodsBetween("week", "2026-12-28", "2027-01-11")).toBe(2);
    expect(periodsBetween("quarter", "2027-01-01", "2026-07-01")).toBe(-2);
    const keys = (left: string, right: string) =>
      periodsCovering(CALENDAR_MONTHS, "month", left, right).map(({ key }) => key);
    expect(keys("2026-11-20", "2027-01-02")).toEqual(["2026-11-01", "2026-12-01", "2027-01-01"]);
    // Asked backward, there is nothing between them, which is not one period.
    expect(keys("2027-01-02", "2026-11-20")).toEqual([]);
  });
});

describe("a month that starts on another day", () => {
  it("is named for the month it starts in up to the 15th, and for the next one after it", () => {
    expect(periodOf(always(10), "month", "2027-01-10").key).toBe("2027-01-01");
    expect(periodOf(always(15), "month", "2027-01-15")).toEqual({
      key: "2027-01-01",
      start: "2027-01-15",
      end: "2027-02-14",
    });
    // The 16th is the day other products name a month twice over.
    expect(periodOf(always(16), "month", "2027-01-16")).toEqual({
      key: "2027-02-01",
      start: "2027-01-16",
      end: "2027-02-15",
    });
    expect(periodOf(always(25), "month", "2027-02-24")).toEqual({
      key: "2027-02-01",
      start: "2027-01-25",
      end: "2027-02-24",
    });
  });

  it.each([
    [28, 2027, ["2027-01-28 2027-02-27", "2027-02-28 2027-03-27", "2027-03-28 2027-04-27"]],
    [29, 2027, ["2027-01-29 2027-02-27", "2027-02-28 2027-03-28", "2027-03-29 2027-04-28"]],
    [30, 2027, ["2027-01-30 2027-02-27", "2027-02-28 2027-03-29", "2027-03-30 2027-04-29"]],
    [31, 2027, ["2027-01-31 2027-02-27", "2027-02-28 2027-03-30", "2027-03-31 2027-04-29"]],
    [28, 2028, ["2028-01-28 2028-02-27", "2028-02-28 2028-03-27", "2028-03-28 2028-04-27"]],
    [29, 2028, ["2028-01-29 2028-02-28", "2028-02-29 2028-03-28", "2028-03-29 2028-04-28"]],
    [30, 2028, ["2028-01-30 2028-02-28", "2028-02-29 2028-03-29", "2028-03-30 2028-04-29"]],
    [31, 2028, ["2028-01-31 2028-02-28", "2028-02-29 2028-03-30", "2028-03-31 2028-04-29"]],
  ])("starts on the last day of a month with no %i, in %i", (day, year, spans) => {
    const months = [2, 3, 4].map((month) => span(always(day), `${year}-0${month}-01`));
    expect(months).toEqual(spans);
  });

  it("puts every day in one month and leaves none out, whatever day it is", () => {
    for (let day = 1; day <= 31; day += 1) {
      const months = periodsCovering(always(day), "month", "2026-11-03", "2028-12-20");
      for (const [at, month] of months.entries()) {
        const after = months[at + 1];
        if (after) expect(nextDay(month.end)).toBe(after.start);
        for (let date = month.start; date <= month.end; date = nextDay(date)) {
          expect(periodOf(always(day), "month", date)).toEqual(month);
        }
      }
      expect(new Set(months.map(({ key }) => key)).size).toBe(months.length);
      expect(months.every(({ key }) => key.endsWith("-01"))).toBe(true);
    }
  });

  it("makes a quarter of three of its months and a year of twelve, and leaves weeks alone", () => {
    expect(periodOf(always(25), "quarter", "2026-12-28")).toEqual({
      key: "2027-01-01",
      start: "2026-12-25",
      end: "2027-03-24",
    });
    expect(periodOf(always(25), "year", "2026-12-28")).toEqual({
      key: "2027-01-01",
      start: "2026-12-25",
      end: "2027-12-24",
    });
    expect(periodOf(always(5), "year", "2027-01-04").key).toBe("2026-01-01");
    expect(periodOf(always(25), "week", "2027-01-03")).toEqual(
      periodOf(CALENDAR_MONTHS, "week", "2027-01-03"),
    );
  });

  it("keeps the last days there are in the last month there is", () => {
    for (const starts of [CALENDAR_MONTHS, always(25), always(10)]) {
      const last = periodOf(starts, "month", "9999-12-31");
      expect(last.key).toBe("9999-12-01");
      expect(last.end).toBe("9999-12-31");
      expect(periodOf(starts, "year", "9999-12-31").key).toBe("9999-01-01");
    }
  });

  it("reads the first of a month as that month's name, and any other day as a day", () => {
    // A day of the month before, for a month that starts on the 10th.
    expect(periodOf(always(10), "month", "2027-02-01").key).toBe("2027-01-01");
    expect(periodNamed(always(10), "month", "2027-02-01").key).toBe("2027-02-01");
    expect(periodNamed(always(10), "month", "2027-02-09").key).toBe("2027-01-01");
    expect(periodNamed(always(10), "quarter", "2027-01-01").key).toBe("2027-01-01");
    expect(periodNamed(always(10), "week", "2027-02-01").key).toBe("2027-02-01");
    for (let day = 1; day <= 31; day += 1) {
      const { key, start, end } = periodAt(always(day), "month", "2027-02-01");
      for (const date of [key, start, end]) {
        // The end of a month that starts on the 2nd is the 1st, which is the
        // one day that reads as a name and not as itself.
        if (date === end && day === 2) continue;
        expect(periodNamed(always(day), "month", date).key).toBe(key);
      }
    }
  });

  it("knows the days the calendar gives a period from the ones it does not", () => {
    expect(isCalendarPeriod("month", { start: "2027-02-01", end: "2027-02-28" })).toBe(true);
    expect(isCalendarPeriod("month", { start: "2027-01-25", end: "2027-02-24" })).toBe(false);
    expect(isCalendarPeriod("month", { start: "2027-01-01", end: "2027-01-24" })).toBe(false);
    expect(isCalendarPeriod("year", { start: "2027-01-01", end: "2027-12-31" })).toBe(true);
    expect(isCalendarPeriod("quarter", { start: "2027-01-01", end: "2027-03-24" })).toBe(false);
  });
});

describe("choosing another day", () => {
  /** The month a day is in and the one after it, under the history a choice leaves. */
  const around = (starts: MonthStarts, today: string) => {
    const running = periodOf(starts, "month", today);
    return [running.key, addPeriods("month", running.key, 1)].map((key) => span(starts, key));
  };

  it("counts from the first month that would start after today", () => {
    const today = "2027-01-10";
    // Still to come this January, so January ends the day before it.
    expect(changeMonthStart([], 25, today)).toEqual(from("2027-02-01", 25));
    expect(around(changeMonthStart([], 25, today), today)).toEqual([
      "2027-01-01 2027-01-24",
      "2027-01-25 2027-02-24",
    ]);
    // Already gone by, so the change waits for February's.
    expect(changeMonthStart([], 5, today)).toEqual(from("2027-02-01", 5));
    expect(around(changeMonthStart([], 5, today), today)).toEqual([
      "2027-01-01 2027-02-04",
      "2027-02-05 2027-03-04",
    ]);
  });

  it("waits a month for a day from the 16th on that has just passed, or is today", () => {
    for (const today of ["2027-01-25", "2027-01-26", "2027-01-31"]) {
      expect(changeMonthStart([], 25, today)).toEqual(from("2027-03-01", 25));
      expect(around(changeMonthStart([], 25, today), today)).toEqual([
        "2027-01-01 2027-01-31",
        "2027-02-01 2027-02-24",
      ]);
    }
    expect(changeMonthStart([], 25, "2027-01-24")).toEqual(from("2027-02-01", 25));
  });

  it("changes nothing about the day it is made on, nor any day before it", () => {
    const days = [1, 2, 10, 15, 16, 25, 28, 29, 30, 31];
    for (const old of days) {
      for (const next of days) {
        for (let today = "2027-12-28"; today <= "2028-03-02"; today = nextDay(today)) {
          const before = old === 1 ? [] : always(old);
          const after = changeMonthStart(before, next, today);
          const was = periodOf(before, "month", today);
          const is = periodOf(after, "month", today);
          expect([is.key, is.start]).toEqual([was.key, was.start]);
          expect(is.end >= today).toBe(true);
          for (const count of [-1, -2, -14]) {
            const key = addPeriods("month", was.key, count);
            expect(periodAt(after, "month", key)).toEqual(periodAt(before, "month", key));
          }
          expect(monthStartDayOf(after)).toBe(next);
          const far = periodAt(after, "month", "2029-06-01");
          expect(far).toEqual(periodAt(next === 1 ? [] : always(next), "month", "2029-06-01"));
        }
      }
    }
  });

  it("gives the months beside a change from one day to sixty-one of them", () => {
    const lengths = new Set<number>();
    for (let old = 1; old <= 31; old += 1) {
      for (let next = 1; next <= 31; next += 1) {
        for (let today = "2027-06-10"; today <= "2027-08-20"; today = nextDay(today)) {
          const after = changeMonthStart(old === 1 ? [] : always(old), next, today);
          for (const month of periodsCovering(after, "month", "2027-05-01", "2027-12-31")) {
            lengths.add(daysIn(month));
          }
        }
      }
    }
    expect(Math.min(...lengths)).toBe(1);
    expect(Math.max(...lengths)).toBe(61);
    // Each of them once, so that nobody takes them for a mistake: the 15th
    // left behind for the 16th, and the 16th for the 15th.
    expect(span([...always(15), { firstMonth: "2027-08-01", day: 16 }], "2027-07-01")).toBe(
      "2027-07-15 2027-07-15",
    );
    expect(span([...always(16), { firstMonth: "2027-09-01", day: 15 }], "2027-08-01")).toBe(
      "2027-07-16 2027-09-14",
    );
  });

  it("replaces a choice that has not begun, and leaves nothing behind when it is taken back", () => {
    const today = "2027-01-10";
    const chosen = changeMonthStart([], 25, today);
    expect(changeMonthStart(chosen, 20, today)).toEqual(from("2027-02-01", 20));
    expect(changeMonthStart(chosen, 5, today)).toEqual(from("2027-02-01", 5));
    expect(changeMonthStart(chosen, 1, today)).toEqual([]);
    // Begun by now, so it stays, and the way back is a choice of its own.
    expect(changeMonthStart(chosen, 1, "2027-01-26")).toEqual([
      { firstMonth: "2027-02-01", day: 25 },
      { firstMonth: "2027-03-01", day: 1 },
    ]);
  });

  it("does not end a month that has run past its old end because of a choice not begun", () => {
    // Paid on the 16th, and back to the 1st chosen on 14 January: the month
    // under way runs on to the 31st. On the 20th it is still that one, and it
    // would have been over since the 15th.
    const toFirst = changeMonthStart(always(16), 1, "2027-01-14");
    expect(span(toFirst, "2027-01-01")).toBe("2026-12-16 2027-01-31");
    const back = changeMonthStart(toFirst, 16, "2027-01-20");
    expect(periodOf(back, "month", "2027-01-20").key).toBe("2027-01-01");
    expect(span(back, "2027-01-01")).toBe("2026-12-16 2027-01-31");
    expect(span(back, "2027-02-01")).toBe("2027-02-01 2027-02-15");
    expect(span(back, "2027-03-01")).toBe("2027-02-16 2027-03-15");
  });

  it("is the same choice when it is sent again, whenever that is", () => {
    const chosen = changeMonthStart([], 25, "2027-01-10");
    expect(changeMonthStart(chosen, 25, "2027-01-10")).toBe(chosen);
    expect(changeMonthStart(chosen, 25, "2027-06-10")).toBe(chosen);
    expect(changeMonthStart([], 1, "2027-06-10")).toEqual([]);
  });

  it("goes by the day it is where somebody lives", () => {
    const now = new Date("2027-01-24T20:00:00Z");
    const inAuckland = calendarDayIn(now, "Pacific/Auckland");
    const inLosAngeles = calendarDayIn(now, "America/Los_Angeles");
    expect([inAuckland, inLosAngeles]).toEqual(["2027-01-25", "2027-01-24"]);
    expect(changeMonthStart([], 25, inAuckland)).toEqual(from("2027-03-01", 25));
    expect(changeMonthStart([], 25, inLosAngeles)).toEqual(from("2027-02-01", 25));
  });

  it("keeps a quarter and a year the sum of their months across it", () => {
    const starts = changeMonthStart([], 25, "2027-02-10");
    const parts = ["2027-01-01", "2027-02-01", "2027-03-01"].map((key) => span(starts, key));
    expect(parts).toEqual([
      "2027-01-01 2027-01-31",
      "2027-02-01 2027-02-24",
      "2027-02-25 2027-03-24",
    ]);
    expect(periodAt(starts, "quarter", "2027-01-01")).toMatchObject({
      start: "2027-01-01",
      end: "2027-03-24",
    });
    expect(periodAt(starts, "year", "2027-01-01")).toMatchObject({
      start: "2027-01-01",
      end: "2027-12-24",
    });
    expect(periodAt(starts, "year", "2028-01-01").start).toBe("2027-12-25");
  });
});
