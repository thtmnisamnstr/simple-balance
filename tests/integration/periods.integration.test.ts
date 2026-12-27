import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type BudgetPeriodUnit, budgetPeriodUnits } from "../../src/shared/domain.js";
import {
  CALENDAR_MONTHS,
  type MonthStarts,
  periodAt,
  periodOf,
  periodsCovering,
} from "../../src/shared/periods.js";
import { getDb } from "../../src/server/db/client.js";
import { periodBuckets } from "../../src/server/services/report-sql.js";
import { scratchDatabase } from "./support/scratch-database.js";

/**
 * Two answers to one question, held to each other.
 *
 * A limit is stored under the period `periodOf` names and its spending is added
 * up under the one `periodBuckets` names. The two are different functions in
 * different languages, so nothing but this says they are the same: a week that
 * started on another day in one of them would put a budget beside the wrong
 * seven days of spending, and every figure on the page would still look like a
 * figure.
 */
const integration = describe.skipIf(!process.env.TEST_DATABASE_URL);
const database = scratchDatabase("periods");

const from = "1995-12-20";
const to = "2026-01-10";

/**
 * The days a month can start on that go wrong in ways of their own, and one
 * history whose months are cut and stretched on both sides of the 15th.
 */
const chosen: [string, MonthStarts][] = [
  ["the 1st, for somebody who never chose", CALENDAR_MONTHS],
  ["the 1st, said out loud", [{ firstMonth: "1990-01-01", day: 1 }]],
  ["the 15th", [{ firstMonth: "1990-01-01", day: 15 }]],
  ["the 16th", [{ firstMonth: "1990-01-01", day: 16 }]],
  ["the 25th", [{ firstMonth: "1990-01-01", day: 25 }]],
  ["the 29th", [{ firstMonth: "1990-01-01", day: 29 }]],
  ["the 31st", [{ firstMonth: "1990-01-01", day: 31 }]],
  [
    "one day after another",
    [
      { firstMonth: "2001-03-01", day: 25 },
      { firstMonth: "2004-03-01", day: 31 },
      { firstMonth: "2010-08-01", day: 10 },
      { firstMonth: "2016-02-01", day: 1 },
      { firstMonth: "2020-03-01", day: 28 },
    ],
  ],
];
const everyUnit = chosen.flatMap(([name, starts]) =>
  budgetPeriodUnits.map((unit): [BudgetPeriodUnit, string, MonthStarts] => [unit, name, starts]),
);

integration("a period worked out twice", () => {
  beforeAll(database.create);
  afterAll(database.drop);

  it.each(everyUnit)("puts every day in the same %s both ways from %s", async (unit, _, starts) => {
    // Thirty years holds every weekday a year can start on, leap years, and a
    // century year.
    const { rows } = await getDb().execute(sql`
      select day::date::text as day,
        ${periodBuckets(starts, unit, from, to).keyOf(sql`day::date`)}::text as key
      from generate_series(${from}::date, ${to}::date, interval '1 day') as day
    `);
    expect(rows.length).toBeGreaterThan(10_000);
    const apart = rows.filter((row) => periodOf(starts, unit, String(row.day)).key !== row.key);
    expect(apart).toEqual([]);
  });

  it.each(everyUnit)("lists the same run of %ss both ways from %s", async (unit, _, starts) => {
    const range = ["2009-11-17", "2017-02-03"] as const;
    const { rows } = await getDb().execute(periodBuckets(starts, unit, ...range).grid);
    expect(rows.length).toBeGreaterThan(3);
    expect(periodsCovering(starts, unit, ...range).map(({ key, end }) => [key, end])).toEqual(
      rows.map((row) => [String(row.bucket_start), String(row.period_end)]),
    );
  });

  /**
   * The dates nobody means and anybody can type. The first week of year one is
   * left out, because it starts in the year before it, which no date the
   * application accepts can say.
   */
  it.each(budgetPeriodUnits)("puts a mistyped year in the same %s both ways", async (unit) => {
    const typed = ["0001-01-08", "0099-12-31", "1900-02-28", "9999-12-31"];
    for (const [name, starts] of chosen) {
      for (const day of typed) {
        const { rows } = await getDb().execute(sql`
          select ${periodBuckets(starts, unit, day, day).keyOf(sql`${day}::date`)}::text as key
        `);
        expect(rows[0]?.key, `${day}, from ${name}`).toBe(periodOf(starts, unit, day).key);
      }
    }
  });

  /**
   * Calendar months are worked out from a date and so answer for any. Months of
   * somebody's own are looked up, and a posting outside the ones asked for
   * belongs to none rather than to whichever is nearest.
   */
  it("has no period for a day outside the ones it was asked for", async () => {
    const starts: MonthStarts = [{ firstMonth: "2020-01-01", day: 25 }];
    const { start, end, key } = periodAt(starts, "month", "2026-02-01");
    const { rows } = await getDb().execute(sql`
      select day::date::text as day,
        ${periodBuckets(starts, "month", start, end).keyOf(sql`day::date`)}::text as key
      from generate_series(${start}::date - 1, ${end}::date + 1, interval '1 day') as day
    `);
    expect(rows).toHaveLength(33);
    expect(rows[0]).toEqual({ day: "2026-01-24", key: null });
    expect(rows.at(-1)).toEqual({ day: "2026-02-25", key: null });
    expect(new Set(rows.slice(1, -1).map((row) => row.key))).toEqual(new Set([key]));
  });

  it("lists nothing for a range the wrong way round, from either", async () => {
    for (const [name, starts] of chosen) {
      const { rows } = await getDb().execute(
        periodBuckets(starts, "month", "2026-06-20", "2026-03-20").grid,
      );
      expect(rows, name).toEqual([]);
      const looked = await getDb().execute(sql`
        select ${periodBuckets(starts, "month", "2026-06-20", "2026-03-20").keyOf(sql`'2026-05-05'::date`)}::text as key
      `);
      expect(looked.rows, name).toHaveLength(1);
    }
  });
});
