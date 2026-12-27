import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { budgetPeriodUnits, type BudgetPeriodUnit } from "../../src/shared/domain.js";
import { periodOf, periodsCovering } from "../../src/shared/periods.js";
import { getDb } from "../../src/server/db/client.js";
import { gridQuery, periodStartSql } from "../../src/server/services/report-sql.js";
import { scratchDatabase } from "./support/scratch-database.js";

/**
 * Two answers to one question, held to each other.
 *
 * A limit is stored under the period `periodOf` names and its spending is added
 * up under the one `periodStartSql` names. The two are different functions in
 * different languages, so nothing but this says they are the same: a week that
 * started on another day in one of them would put a budget beside the wrong
 * seven days of spending, and every figure on the page would still look like a
 * figure.
 */
const integration = describe.skipIf(!process.env.TEST_DATABASE_URL);
const database = scratchDatabase("periods");

integration("a period worked out twice", () => {
  beforeAll(database.create);
  afterAll(database.drop);

  it.each(budgetPeriodUnits)("puts every day in the same %s both ways", async (unit) => {
    // Thirty years holds every weekday a year can start on, leap years, and a
    // century year; the handful beside it are the dates nobody means and
    // anybody can type.
    const { rows } = await getDb().execute(sql`
      select day::date::text as day, ${periodStartSql(unit, sql`day::date`)}::text as start
      from (
        select generate_series('1995-12-20'::date, '2026-01-10'::date, interval '1 day') as day
        union all
        select unnest(array['0001-01-01', '0099-12-31', '1900-02-28', '9999-12-31']::date[])
      ) days
      -- The first week of year one starts in the year before it, which no date
      -- the application accepts can say.
      where not (${unit} = 'week' and day < '0001-01-08'::date)
    `);
    expect(rows.length).toBeGreaterThan(10_000);
    const apart = rows.filter((row) => periodOf(unit, String(row.day)).start !== row.start);
    expect(apart).toEqual([]);
  });

  it.each(budgetPeriodUnits)("lists the same run of %ss both ways", async (unit) => {
    const from = "2023-11-17";
    const to = "2027-02-03";
    const { rows } = await getDb().execute(gridQuery(unit as BudgetPeriodUnit, from, to));
    expect(rows.length).toBeGreaterThan(3);
    expect(periodsCovering(unit, from, to).map(({ start, end }) => [start, end])).toEqual(
      rows.map((row) => [String(row.bucket_start), String(row.period_end)]),
    );
  });
});
