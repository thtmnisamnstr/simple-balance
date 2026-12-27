import { describe, expect, it, vi } from "vitest";
import {
  addDays,
  calendarDayIn,
  clockTimeIn,
  daysInMonth,
  laterOf,
  nextKeptOccurrenceAfter,
  nextOccurrenceAfter,
  scheduleCursor,
  occurrenceAt,
  occurrencesBetween,
  startOfDayIn,
  todayIn,
  weekdayOf,
  type RecurrenceRule,
} from "../src/shared/recurrence-dates.js";
import { sourceFiles } from "./support/source.js";

const rule = (over: Partial<RecurrenceRule> = {}): RecurrenceRule => ({
  frequency: "monthly",
  interval: 1,
  anchorDate: "2026-01-31",
  monthPolicy: "last_day",
  weekendPolicy: "allow",
  ...over,
});

const dates = (one: RecurrenceRule, from: number, to: number) =>
  Array.from(
    { length: to - from + 1 },
    (_, index) => occurrenceAt(one, from + index).occurrenceDate,
  );

describe("calendar helpers", () => {
  it("moves days across month and year boundaries", () => {
    expect(addDays("2026-01-31", 1)).toBe("2026-02-01");
    expect(addDays("2028-01-01", -1)).toBe("2027-12-31");
    expect(addDays("2028-02-28", 1)).toBe("2028-02-29");
  });

  it("knows February without a leap-year case", () => {
    expect(daysInMonth(2026, 2)).toBe(28);
    expect(daysInMonth(2028, 2)).toBe(29);
    expect(daysInMonth(2100, 2)).toBe(28);
  });

  it("reads weekdays in UTC", () => {
    expect(weekdayOf("2026-01-31")).toBe(6);
    expect(weekdayOf("2028-01-01")).toBe(6);
    expect(weekdayOf("2027-01-01")).toBe(5);
  });

  it("takes the later of two dates", () => {
    expect(laterOf("2026-01-01", "2026-02-01")).toBe("2026-02-01");
    expect(laterOf("2026-02-01", "2026-02-01")).toBe("2026-02-01");
  });

  /**
   * The stored timezone is free text checked only when it was written, and this
   * runs inside a loop serving everybody, so one unrecognizable row must not be
   * able to stop the scheduler.
   */
  it("falls back to UTC rather than throwing on a timezone it cannot read", () => {
    // The clock is pinned to an hour where UTC and UTC+14 are on different
    // days. Comparing against todayIn("UTC") at whatever time the suite happens
    // to run proves nothing for most of the day, because a wrong fallback zone
    // usually shares today's date with UTC; matching a date-shaped regex, which
    // is what this did before, proved only that nothing threw.
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date("2026-08-11T23:30:00.000Z"));
      expect(todayIn("Pacific/Kiritimati")).toBe("2026-08-12");
      expect(todayIn("UTC")).toBe("2026-08-11");
      expect(todayIn("Not/AZone")).toBe("2026-08-11");
      expect(todayIn("")).toBe("2026-08-11");
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("the sequence is anchored, not stepped", () => {
  /**
   * The whole reason occurrences are counted from the anchor. Stepping from the
   * previous date turns a rule about the 31st into a rule about the 28th the
   * first time it meets February, and it never recovers.
   */
  it("returns to the 31st after a February that clamped it", () => {
    expect(dates(rule(), 0, 3)).toEqual(["2026-01-31", "2026-02-28", "2026-03-31", "2026-04-30"]);
  });

  it("lands on the 29th in a leap February with no special case", () => {
    expect(occurrenceAt(rule(), 24).occurrenceDate).toBe("2028-01-31");
    expect(occurrenceAt(rule(), 25).occurrenceDate).toBe("2028-02-29");
  });

  it("clamps a yearly anchor of the 29th into a common year", () => {
    const yearly = rule({ frequency: "yearly", anchorDate: "2028-02-29" });
    expect(dates(yearly, 0, 1)).toEqual(["2028-02-29", "2029-02-28"]);
  });

  it("counts intervals rather than asking for every other occurrence", () => {
    const fortnightly = rule({
      frequency: "weekly",
      interval: 2,
      anchorDate: "2026-06-26",
    });
    expect(dates(fortnightly, 0, 3)).toEqual([
      "2026-06-26",
      "2026-07-10",
      "2026-07-24",
      "2026-08-07",
    ]);
  });

  it("handles a quarterly rule as a monthly interval of three", () => {
    const quarterly = rule({ interval: 3, anchorDate: "2026-01-15" });
    expect(dates(quarterly, 0, 3)).toEqual([
      "2026-01-15",
      "2026-04-15",
      "2026-07-15",
      "2026-10-15",
    ]);
  });
});

describe("a relative day of the month", () => {
  const positioned = (ordinal: 1 | 2 | 3 | 4 | -1, weekday: number, over = {}) =>
    rule({ anchorDate: "2026-06-01", position: { ordinal, weekday }, ...over });

  it("counts from the start of the month", () => {
    expect(dates(positioned(2, 2), 0, 3)).toEqual([
      "2026-06-09",
      "2026-07-14",
      "2026-08-11",
      "2026-09-08",
    ]);
    expect(dates(positioned(1, 1), 0, 1)).toEqual(["2026-06-01", "2026-07-06"]);
  });

  it("counts the last one backwards from the end", () => {
    expect(dates(positioned(-1, 5), 0, 3)).toEqual([
      "2026-06-26",
      "2026-07-31",
      "2026-08-28",
      "2026-09-25",
    ]);
  });

  it("finds the last Tuesday of a leap February", () => {
    const leap = rule({
      anchorDate: "2028-02-01",
      position: { ordinal: -1, weekday: 2 },
    });
    expect(occurrenceAt(leap, 0).occurrenceDate).toBe("2028-02-29");
  });

  it("works on a quarterly interval and on a yearly rule", () => {
    expect(dates(positioned(3, 4, { interval: 3 }), 0, 2)).toEqual([
      "2026-06-18",
      "2026-09-17",
      "2026-12-17",
    ]);
    const yearly = rule({
      frequency: "yearly",
      anchorDate: "2026-11-01",
      position: { ordinal: 3, weekday: 4 },
    });
    expect(dates(yearly, 0, 2)).toEqual(["2026-11-19", "2027-11-18", "2028-11-16"]);
  });

  /**
   * Every month has at least 28 days and so at least four of every weekday, so
   * an ordinal of 1 to 4 or -1 always lands on a real date and nothing about the
   * month's length can shorten it.
   */
  it("never clamps, so the month-length policy has nothing to do", () => {
    const skipShort = positioned(4, 0, { monthPolicy: "skip" as const });
    for (let n = 0; n < 60; n += 1) {
      expect(occurrenceAt(skipShort, n).postedDate).not.toBeNull();
    }
  });

  it("ignores the anchor's day of the month", () => {
    const first = rule({ anchorDate: "2026-06-01", position: { ordinal: 2, weekday: 2 } });
    const last = rule({ anchorDate: "2026-06-30", position: { ordinal: 2, weekday: 2 } });
    expect(dates(first, 0, 2)).toEqual(dates(last, 0, 2));
  });
});

describe("policies decide the posted date, never the sequence", () => {
  it("moves a weekend occurrence back to the Friday before it", () => {
    const previous = rule({ weekendPolicy: "previous_business_day" });
    expect(occurrenceAt(previous, 0)).toEqual({
      occurrenceDate: "2026-01-31",
      postedDate: "2026-01-30",
    });
    expect(occurrenceAt(previous, 1)).toEqual({
      occurrenceDate: "2026-02-28",
      postedDate: "2026-02-27",
    });
  });

  it("crosses a year backwards when the first of January is a Saturday", () => {
    const previous = rule({
      anchorDate: "2027-11-01",
      weekendPolicy: "previous_business_day",
    });
    expect(occurrenceAt(previous, 2)).toEqual({
      occurrenceDate: "2028-01-01",
      postedDate: "2027-12-31",
    });
  });

  it("moves a Saturday forward two days and a Sunday forward one", () => {
    const next = rule({
      frequency: "weekly",
      anchorDate: "2026-03-07",
      weekendPolicy: "next_business_day",
    });
    expect(occurrenceAt(next, 0).postedDate).toBe("2026-03-09");
    const sunday = rule({
      frequency: "weekly",
      anchorDate: "2026-03-08",
      weekendPolicy: "next_business_day",
    });
    expect(occurrenceAt(sunday, 0).postedDate).toBe("2026-03-09");
  });

  /**
   * A skipped instance keeps its occurrence date so the watermark can move past
   * it. Left out entirely, a February the policy passed over would be
   * reconsidered on every tick forever.
   */
  it("keeps the occurrence but posts nothing when a policy passes it over", () => {
    const skipShort = rule({ monthPolicy: "skip" });
    expect(occurrenceAt(skipShort, 1)).toEqual({
      occurrenceDate: "2026-02-28",
      postedDate: null,
    });
    expect(occurrenceAt(skipShort, 2).postedDate).toBe("2026-03-31");

    const skipWeekend = rule({ weekendPolicy: "skip" });
    expect(occurrenceAt(skipWeekend, 0)).toEqual({
      occurrenceDate: "2026-01-31",
      postedDate: null,
    });
  });
});

describe("finding where to resume", () => {
  it("proposes every missed occurrence after six weeks of downtime", () => {
    const weekly = rule({ frequency: "weekly", anchorDate: "2026-06-26" });
    const missed = occurrencesBetween(weekly, "2026-06-26", "2026-08-07", 50);
    expect(missed.map((one) => one.occurrenceDate)).toEqual([
      "2026-07-03",
      "2026-07-10",
      "2026-07-17",
      "2026-07-24",
      "2026-07-31",
      "2026-08-07",
    ]);
  });

  it("returns nothing when the clock has gone backwards", () => {
    const weekly = rule({ frequency: "weekly", anchorDate: "2026-06-26" });
    expect(occurrencesBetween(weekly, "2026-08-07", "2026-07-01", 50)).toEqual([]);
    expect(occurrencesBetween(weekly, "2026-08-07", "2026-08-07", 50)).toEqual([]);
  });

  it("never returns more than it was asked for", () => {
    const daily = rule({ frequency: "daily", anchorDate: "2020-01-01" });
    expect(occurrencesBetween(daily, "2020-01-01", "2030-01-01", 7)).toHaveLength(7);
  });

  it("starts at the anchor when the watermark is before it", () => {
    expect(nextOccurrenceAfter(rule(), "2020-01-01").occurrenceDate).toBe("2026-01-31");
  });

  /**
   * The ordinary state right after somebody edits the rule: the watermark is a
   * date the new sequence never contained.
   */
  it("resumes correctly from a watermark that is not on the sequence", () => {
    expect(nextOccurrenceAfter(rule(), "2026-02-14").occurrenceDate).toBe("2026-02-28");
    expect(nextOccurrenceAfter(rule(), "2026-03-01").occurrenceDate).toBe("2026-03-31");
  });
});

/**
 * The two questions everything scheduled turns on: what day is it where this
 * person lives, and what time is it there. They live in one place because two
 * implementations gave two answers — PostgreSQL reads a bare offset with the
 * POSIX sign convention and `Intl` reads it as ISO, sixteen hours apart — and a
 * reminder is the first thing here that needs the second question at all.
 */
describe("what day and what time it is where somebody lives", () => {
  const at = (iso: string) => new Date(iso);

  it("reads a bare offset the way ISO does, not the way POSIX does", () => {
    // POSIX would put this at 08:00 on the 15th. ISO puts it eight hours
    // earlier, which is the previous day.
    expect(calendarDayIn(at("2026-06-15T00:00:00Z"), "-08:00")).toBe("2026-06-14");
    expect(clockTimeIn(at("2026-06-15T00:00:00Z"), "-08:00")).toBe("16:00");
    expect(clockTimeIn(at("2026-06-15T00:00:00Z"), "+05:30")).toBe("05:30");
  });

  it("crosses the date line in both directions", () => {
    // UTC+14 and UTC-11, the two ends of the range of dates that are "today"
    // somewhere, which is why the scheduler's prefilter over-selects by a day.
    expect(calendarDayIn(at("2026-06-15T00:00:00Z"), "Pacific/Kiritimati")).toBe("2026-06-15");
    expect(calendarDayIn(at("2026-06-15T00:00:00Z"), "Pacific/Niue")).toBe("2026-06-14");
  });

  /**
   * Zero-padded, 24-hour, and never "24:00". The reminder check is a string
   * comparison against a stored `HH:MM`, so `9:30` or `24:00` would order
   * wrongly against every other time of day rather than failing outright.
   */
  it("answers the time as a string that sorts", () => {
    expect(clockTimeIn(at("2026-06-15T00:00:00Z"), "UTC")).toBe("00:00");
    expect(clockTimeIn(at("2026-06-15T09:05:00Z"), "UTC")).toBe("09:05");
    expect(clockTimeIn(at("2026-06-15T23:59:00Z"), "UTC")).toBe("23:59");
    for (const hour of [0, 1, 9, 12, 13, 23]) {
      const value = clockTimeIn(at(`2026-06-15T${String(hour).padStart(2, "0")}:30:00Z`), "UTC");
      expect(value).toMatch(/^([01][0-9]|2[0-3]):[0-5][0-9]$/);
    }
  });

  /**
   * Spring forward skips 02:00 to 02:59 entirely, so a reminder asked for at
   * half past two on that day has no half past two to be sent at. It goes late
   * rather than not at all, because the check is "the clock has passed it".
   */
  it("moves the clock across a daylight-saving boundary", () => {
    // 2026-03-08 is when the United States springs forward.
    expect(clockTimeIn(at("2026-03-08T06:59:00Z"), "America/New_York")).toBe("01:59");
    expect(clockTimeIn(at("2026-03-08T07:00:00Z"), "America/New_York")).toBe("03:00");
    expect(clockTimeIn(at("2026-03-08T07:00:00Z"), "America/New_York") >= "02:30").toBe(true);
    // And back again in November, where 01:30 happens twice. Either pass sends
    // it; the watermark is what stops the second one.
    expect(clockTimeIn(at("2026-11-01T05:30:00Z"), "America/New_York")).toBe("01:30");
    expect(clockTimeIn(at("2026-11-01T06:30:00Z"), "America/New_York")).toBe("01:30");
  });

  /**
   * A stored timezone is free text, checked when it was written and never
   * again, so an ICU update or a hand-edited row can leave one unreadable years
   * later. Inside a loop that serves every tenant, one such row must not throw.
   */
  it("falls back to UTC rather than throwing on a zone it cannot read", () => {
    expect(calendarDayIn(at("2026-06-15T00:00:00Z"), "Not/AZone")).toBe("2026-06-15");
    expect(clockTimeIn(at("2026-06-15T07:00:00Z"), "Not/AZone")).toBe("07:00");
    expect(() => todayIn("also not a zone")).not.toThrow();
  });

  /**
   * The other direction: the instant a day begins, which is what a query over
   * stored instants needs to select one person's days. Held to `calendarDayIn`
   * at the boundary itself — the first millisecond is the day and the one
   * before is not — in a named zone, at both ends of a bare offset, at the
   * widest offset there is, and on the days the clocks change.
   */
  it("finds the instant a day begins, the moment calendarDayIn first says it", () => {
    const cases = [
      ["2026-06-15", "UTC", "2026-06-15T00:00:00.000Z"],
      ["2026-06-15", "Europe/Berlin", "2026-06-14T22:00:00.000Z"],
      ["2026-06-15", "-08:00", "2026-06-15T08:00:00.000Z"],
      ["2026-06-15", "+05:30", "2026-06-14T18:30:00.000Z"],
      ["2026-06-15", "Pacific/Kiritimati", "2026-06-14T10:00:00.000Z"],
      // Both United States changes happen at two in the morning, so the day
      // itself starts at midnight in the offset it opened with.
      ["2026-03-08", "America/New_York", "2026-03-08T05:00:00.000Z"],
      ["2026-11-01", "America/New_York", "2026-11-01T04:00:00.000Z"],
      // Santiago springs forward at midnight: that day has no midnight, and
      // starts at one in the morning, which offset arithmetic gets an hour wrong.
      ["2026-09-06", "America/Santiago", "2026-09-06T04:00:00.000Z"],
      ["2026-06-15", "Not/AZone", "2026-06-15T00:00:00.000Z"],
    ] as const;
    for (const [date, zone, instant] of cases) {
      const start = startOfDayIn(date, zone);
      expect(start.toISOString(), `${date} in ${zone}`).toBe(instant);
      expect(calendarDayIn(start, zone)).toBe(date);
      expect(calendarDayIn(new Date(start.getTime() - 1), zone)).toBe(addDays(date, -1));
    }
    expect(clockTimeIn(startOfDayIn("2026-09-06", "America/Santiago"), "America/Santiago")).toBe(
      "01:00",
    );
  });
});

const FREQUENCIES = ["daily", "weekly", "monthly", "yearly"] as const;

/**
 * How many occurrences a brute-force scan has to walk to pass a date.
 *
 * Bounded, and the bound is asserted. An unbounded `while` here would not fail
 * if the index stopped advancing — the loop would spin until the whole file
 * timed out, which reports as "this file is slow" rather than "this rule stopped
 * moving forwards". A daily rule crossing the widest window these tests use
 * needs well under a thousand steps.
 */
const SCAN_CAP = 5000;

const scanPast = (one: RecurrenceRule, after: string) => {
  let scanned = 0;
  while (occurrenceAt(one, scanned).occurrenceDate <= after) {
    scanned += 1;
    if (scanned > SCAN_CAP) {
      throw new Error(`scanning ${JSON.stringify(one)} never passed ${after} in ${SCAN_CAP} steps`);
    }
  }
  return scanned;
};

describe("properties that must hold for every rule", () => {
  /**
   * A clamp only ever pulls a date back inside its own month, so it can never
   * reach the occurrence before it. Everything else depends on this: the seek
   * below terminates because the sequence increases, and the watermark is only
   * a valid "already decided" marker if later occurrences are strictly later.
   */
  it("increases strictly in n, for every frequency, interval and anchor day", () => {
    for (const frequency of FREQUENCIES) {
      for (const interval of [1, 2, 3, 12]) {
        for (const day of [1, 28, 29, 30, 31]) {
          const one = rule({
            frequency,
            interval,
            anchorDate: `2026-01-${String(day).padStart(2, "0")}`,
          });
          let previous = occurrenceAt(one, 0).occurrenceDate;
          for (let n = 1; n < 600; n += 1) {
            const current = occurrenceAt(one, n).occurrenceDate;
            expect(
              current > previous,
              `${frequency} x${interval} day ${day}: ${previous} -> ${current}`,
            ).toBe(true);
            previous = current;
          }
        }
      }
    }
  });

  it("increases strictly in n for every relative day of the month too", () => {
    for (const frequency of ["monthly", "yearly"] as const) {
      for (const interval of [1, 3, 12]) {
        for (const ordinal of [1, 2, 3, 4, -1] as const) {
          for (let weekday = 0; weekday < 7; weekday += 1) {
            const one = rule({
              frequency,
              interval,
              anchorDate: "2026-01-01",
              position: { ordinal, weekday },
            });
            let previous = occurrenceAt(one, 0).occurrenceDate;
            for (let n = 1; n < 200; n += 1) {
              const current = occurrenceAt(one, n).occurrenceDate;
              expect(
                current > previous,
                `${frequency} x${interval} ordinal ${ordinal} weekday ${weekday}: ${previous} -> ${current}`,
              ).toBe(true);
              previous = current;
            }
          }
        }
      }
    }
  });

  it("seeks exactly for a relative day of the month as well", () => {
    for (const ordinal of [1, 2, 3, 4, -1] as const) {
      for (let weekday = 0; weekday < 7; weekday += 1) {
        const one = rule({
          anchorDate: "2026-01-01",
          position: { ordinal, weekday },
        });
        for (let offset = -20; offset < 200; offset += 1) {
          const after = addDays("2026-01-15", offset * 5);
          const scanned = scanPast(one, after);
          expect(
            nextOccurrenceAfter(one, after).occurrenceDate,
            `ordinal ${ordinal} weekday ${weekday} after ${after}`,
          ).toBe(occurrenceAt(one, scanned).occurrenceDate);
        }
      }
    }
  });

  /**
   * The seek is the only part that is cleverer than a scan, so it is checked
   * against one. A wrong index does not throw, it silently proposes the wrong
   * dates or skips a month.
   */
  it("seeks to exactly the index a brute-force scan would reach", () => {
    for (const frequency of FREQUENCIES) {
      for (const interval of [1, 2, 3, 7, 12]) {
        for (const day of [1, 15, 28, 29, 30, 31]) {
          const one = rule({
            frequency,
            interval,
            anchorDate: `2026-01-${String(day).padStart(2, "0")}`,
          });
          for (let offset = -40; offset < 360; offset += 1) {
            const after = addDays("2026-01-15", offset * 4);
            const scanned = scanPast(one, after);
            expect(
              nextOccurrenceAfter(one, after).occurrenceDate,
              `${frequency} x${interval} day ${day} after ${after}`,
            ).toBe(occurrenceAt(one, scanned).occurrenceDate);
          }
        }
      }
    }
  });
});

/**
 * A positioned rule's occurrence 0 can fall earlier in the anchor's month than
 * the anchor itself — "the first Monday" of a month anchored on the 31st. The
 * seek used to short-circuit to index 0 whenever the watermark preceded the
 * anchor, which returned a date the caller had already passed.
 */
describe("seeking past a watermark on a positioned schedule", () => {
  const positioned = (anchorDate: string, ordinal: 1 | 2 | 3 | 4 | -1, weekday: number) => ({
    frequency: "monthly" as const,
    interval: 1,
    anchorDate,
    monthPolicy: "last_day" as const,
    weekendPolicy: "allow" as const,
    position: { ordinal, weekday },
  });

  it("never returns an occurrence on or before the watermark", () => {
    for (const day of ["01", "05", "11", "17", "28", "31"]) {
      for (const ordinal of [1, 2, 3, 4, -1] as const) {
        for (let weekday = 0; weekday < 7; weekday += 1) {
          const rule = positioned(`2026-08-${day}`, ordinal, weekday);
          for (const after of ["2026-07-31", "2026-08-01", "2026-08-10", "2026-08-30"]) {
            const next = nextOccurrenceAfter(rule, after);
            expect(
              next.occurrenceDate > after,
              `${rule.anchorDate} ordinal=${ordinal} weekday=${weekday} after=${after} gave ${next.occurrenceDate}`,
            ).toBe(true);
          }
        }
      }
    }
  });

  it("proposes the occurrence in the anchor's own month when it is still ahead", () => {
    // Anchored 2026-08-31, "third Monday" is 2026-08-17. Seeking from the day
    // before the schedule may reach back to must find it, not next month's.
    const rule = positioned("2026-08-31", 3, 1);
    expect(nextOccurrenceAfter(rule, "2026-08-10").occurrenceDate).toBe("2026-08-17");
  });

  it("still starts at the anchor for a rule with no position", () => {
    const rule = {
      frequency: "monthly" as const,
      interval: 1,
      anchorDate: "2026-09-15",
      monthPolicy: "last_day" as const,
      weekendPolicy: "allow" as const,
      position: null,
    };
    expect(nextOccurrenceAfter(rule, "2026-08-09").occurrenceDate).toBe("2026-09-15");
  });

  it("refuses an interval that would make the sequence stand still", () => {
    for (const interval of [0, -1, -12]) {
      expect(() =>
        nextOccurrenceAfter(
          {
            frequency: "daily",
            interval,
            anchorDate: "2026-08-01",
            monthPolicy: "last_day",
            weekendPolicy: "allow",
            position: null,
          },
          "2026-08-10",
        ),
      ).toThrow(RangeError);
    }
  });
});

describe("the watermark a schedule seeks from", () => {
  it("is the day before it may reach back to, until it has run", () => {
    expect(scheduleCursor({ proposesFrom: "2026-08-11", lastOccurrenceDate: null })).toBe(
      "2026-08-10",
    );
  });

  it("is the last occurrence once it is later than that", () => {
    expect(scheduleCursor({ proposesFrom: "2026-08-11", lastOccurrenceDate: "2026-09-01" })).toBe(
      "2026-09-01",
    );
  });

  it("never moves backwards past the floor", () => {
    expect(scheduleCursor({ proposesFrom: "2026-08-11", lastOccurrenceDate: "2026-01-01" })).toBe(
      "2026-08-10",
    );
  });
});

/**
 * Asking the database what day or what time it is, and the two places that do.
 *
 * `AGENTS.md`: "Whether it is a given day, or a given time of day, where
 * somebody lives is answered in one place. PostgreSQL reads a bare offset
 * timezone with the POSIX sign convention and `Intl` reads it as ISO, so the
 * two disagree by up to sixteen hours for anyone whose stored timezone is an
 * offset. Ask `calendarDayIn`, `clockTimeIn` or `todayIn` … never ask the
 * database."
 *
 * This used to look for `at time zone` and nothing else, which is one spelling
 * of the question out of several. `current_date` is the database's day in its
 * session's zone, `now()::date` and `date_trunc('day', now())` are the same day
 * cast or truncated, `localtimestamp` is its wall clock, `timezone()` is
 * `at time zone` written as a function, and a `date` column declared with
 * `.defaultNow()` is the database choosing the day on every insert. Every one of
 * those walked past the old pattern. They are found here in code with its
 * comments blanked, so prose about the rule is not mistaken for breaking it;
 * SQL comments sit inside a template literal and are read as code, which is
 * where the reasons below are written.
 *
 * Two queries ask anyway, and both are correct: they bound which rows are
 * *candidates* and decide nothing, with the real answer coming per row from
 * the shared helpers. That distinction is invisible from the SQL, which is why
 * each is named in the register with its reason and still has to carry the
 * sentence in the source — one of the two once had the reasoning and the other
 * had copied the query.
 */
const BOUNDS_CANDIDATES = [
  {
    file: "src/server/services/cursor.ts",
    snippet: "to_char(${column} at time zone 'UTC'",
    because:
      "A page marker: a stored instant written out in UTC to the microsecond and compared " +
      "with the same column as an instant. It decides nobody's day or time, and UTC is " +
      "the only zone in which the text and the instant agree whatever the session's is.",
  },
  {
    file: "src/server/services/recurrences.ts",
    snippet: "r.next_occurrence_date <= ((now() at time zone 'UTC')::date + 1)",
    because:
      "The recurrence sweep's prefilter. UTC's date plus one is wide enough for every zone " +
      "ahead of UTC, and whether a row is really due is answered per row by todayIn.",
  },
  {
    file: "src/server/services/notifications.ts",
    snippet: "n.next_notification_date <= ((now() at time zone 'UTC')::date + 1)",
    because:
      "The reminder sweep's prefilter: the same bound for the same reason, with calendarDayIn " +
      "and clockTimeIn deciding per row against the person's own timezone.",
  },
] as const;

/** The database's own clock, in each spelling PostgreSQL accepts. */
const CLOCK = String.raw`(?:(?<![.\w$])now\(\)|\bcurrent_timestamp\b|\b(?:transaction|statement|clock)_timestamp\(\))`;

/**
 * Each way of putting the question, named so a failure says which one it saw.
 *
 * The two clock patterns stop at a line or a semicolon, so a `now()` stored as
 * a moment — which is a fact about when, not about which day — is not mistaken
 * for one cast into a date three statements later.
 */
const ASKS_THE_DATABASE = [
  { spelling: "at time zone", pattern: /\bat\s+time\s+zone\b/gi },
  { spelling: "timezone()", pattern: /(?<![.\w$])timezone\s*\(/gi },
  { spelling: "current_date", pattern: /\bcurrent_date\b/gi },
  { spelling: "a session clock", pattern: /\b(?:current_time|localtime|localtimestamp)\b/gi },
  {
    spelling: "the clock cast to a day or a time",
    pattern: new RegExp(String.raw`${CLOCK}[^;\n]*?::\s*(?:date|time|timestamp)\b`, "gi"),
  },
  {
    spelling: "the clock read as a calendar",
    pattern: new RegExp(
      String.raw`\b(?:date_trunc|date_part|extract|date|to_char)\s*\([^;\n]*?${CLOCK}`,
      "gi",
    ),
  },
  {
    spelling: "a date column defaulting to now",
    pattern: /\b(?:date|time)\(\s*"[^"]*"[^)]*\)(?:\s*\.\w+\([^()]*\))*?\s*\.defaultNow\(\)/g,
  },
] as const;

type Asked = {
  file: string;
  line: number;
  text: string;
  above: string;
  spellings: string[];
};

const asked: Asked[] = sourceFiles("src/server").flatMap((file) => {
  const lines = file.text.split("\n");
  const byLine = new Map<number, Asked>();
  for (const { spelling, pattern } of ASKS_THE_DATABASE) {
    for (const match of file.code.matchAll(pattern)) {
      const line = file.code.slice(0, match.index).split("\n").length;
      const found = byLine.get(line) ?? {
        file: file.path,
        line,
        text: lines[line - 1]!,
        // A SQL comment rather than a `//` one, because inside a template
        // literal `//` would be part of the query string.
        above: lines.slice(Math.max(0, line - 13), line - 1).join(" "),
        spellings: [],
      };
      found.spellings.push(spelling);
      byLine.set(line, found);
    }
  }
  return [...byLine.values()].sort((a, b) => a.line - b.line);
});

const registered = (one: Asked) =>
  BOUNDS_CANDIDATES.find((entry) => entry.file === one.file && one.text.includes(entry.snippet));

describe("asking the database what day or what time it is", () => {
  it("happens only where the register says why it is not deciding a day", () => {
    const unexplained = asked
      .filter((one) => !registered(one))
      .map((one) => `${one.file}:${one.line} (${one.spellings.join(", ")}) ${one.text.trim()}`);
    expect(
      unexplained,
      "ask calendarDayIn, clockTimeIn or todayIn from src/shared/recurrence-dates.ts; if this " +
        "only bounds candidates and decides nothing, add it to BOUNDS_CANDIDATES with the reason",
    ).toEqual([]);
  });

  /**
   * The register from the other side, which is also the scan proving it still
   * matches: an entry is satisfied by a line the patterns *found*, not by the
   * snippet merely being in the file, so a pattern that went blind fails here
   * rather than passing over nothing.
   */
  it("still finds both, and both still say why in the source", () => {
    const missing = BOUNDS_CANDIDATES.filter(
      (entry) => !asked.some((one) => registered(one) === entry),
    ).map((entry) => `${entry.file} ${entry.snippet}`);
    expect(missing).toEqual([]);
    const silent = asked
      .filter((one) => registered(one))
      .filter((one) => !/bounds candidates|decides nothing|forbidden move/i.test(one.above))
      .map((one) => `${one.file}:${one.line} says nothing`);
    expect(silent).toEqual([]);
  });
});

describe("the next date a schedule keeps", () => {
  const skipping = {
    interval: 1,
    monthPolicy: "skip",
    weekendPolicy: "skip",
    position: null,
  } as const;

  it("steps past the ones a policy skips", () => {
    const rule = { ...skipping, frequency: "monthly", anchorDate: "2026-01-31" } as const;
    expect(nextKeptOccurrenceAfter(rule, "2026-01-31")).toEqual({
      occurrenceDate: "2026-03-31",
      postedDate: "2026-03-31",
    });
  });

  it("is nothing for one that lands on a weekend every time, however far apart", () => {
    const saturdays = { ordinal: 1, weekday: 6 } as const;
    for (const interval of [1, 20, 366]) {
      for (const rule of [
        { ...skipping, frequency: "weekly", anchorDate: "2026-12-26", interval },
        {
          ...skipping,
          frequency: "monthly",
          anchorDate: "2026-12-26",
          interval,
          position: saturdays,
        },
        {
          ...skipping,
          frequency: "yearly",
          anchorDate: "2026-12-26",
          interval,
          position: saturdays,
        },
      ] as const) {
        expect(nextKeptOccurrenceAfter(rule, "2026-12-25"), JSON.stringify(rule)).toBeNull();
      }
    }
  });
});
