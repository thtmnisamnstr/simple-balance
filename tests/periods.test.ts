import { describe, expect, it } from "vitest";
import {
  addPeriods,
  periodOf,
  periodsBetween,
  periodsCovering,
  periodStartOf,
} from "../src/shared/periods.js";

/**
 * `tests/integration/periods.integration.test.ts` holds these to PostgreSQL day
 * by day. This is the half that needs no database: what each one is for.
 */
describe("a budget's periods", () => {
  it("starts a week on its Monday, across a year end", () => {
    expect(periodOf("week", "2027-01-03")).toEqual({
      key: "2026-12-28",
      start: "2026-12-28",
      end: "2027-01-03",
    });
    expect(periodStartOf("week", "2027-01-04")).toBe("2027-01-04");
  });

  it("ends a month on the last day it has", () => {
    expect(periodOf("month", "2028-02-10").end).toBe("2028-02-29");
    expect(periodOf("quarter", "2026-08-31")).toMatchObject({
      start: "2026-07-01",
      end: "2026-09-30",
    });
    expect(periodOf("year", "2026-08-31").end).toBe("2026-12-31");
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
    expect(periodsCovering("month", "2026-11-20", "2027-01-02").map(({ key }) => key)).toEqual([
      "2026-11-01",
      "2026-12-01",
      "2027-01-01",
    ]);
    // Asked backward, there is nothing between them, which is not one period.
    expect(periodsCovering("month", "2027-01-02", "2026-11-20")).toEqual([]);
  });
});
