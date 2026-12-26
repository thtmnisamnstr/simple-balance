import { describe, expect, it } from "vitest";
import { yearBefore } from "../src/server/services/reports.js";

describe("the same days a year before", () => {
  it("is the same day, in a year with it", () => {
    expect(yearBefore("2026-06-15")).toBe("2025-06-15");
    expect(yearBefore("2026-06-15", true)).toBe("2025-06-15");
  });

  it("ends February at the end of February, either side of a leap year", () => {
    expect(yearBefore("2025-02-28", true)).toBe("2024-02-29");
    expect(yearBefore("2024-02-29", true)).toBe("2023-02-28");
    // The first day of a range is not the end of one.
    expect(yearBefore("2025-02-28")).toBe("2024-02-28");
    expect(yearBefore("2024-02-29")).toBe("2023-02-28");
    expect(yearBefore("2024-02-28", true)).toBe("2023-02-28");
  });

  it("does not reach a year the calendar has not got", () => {
    expect(yearBefore("0001-01-01")).toBe("0001-01-01");
  });
});
