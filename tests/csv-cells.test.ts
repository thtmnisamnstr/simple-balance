import { describe, expect, it } from "vitest";
import {
  dateReadings,
  markMayBe,
  readCsvAmount,
  readCsvDay,
  readCsvDirection,
  readings,
  type CsvDateFormat,
} from "../src/shared/csv-cells.js";

/** Every form here is one a bank or a finance program writes. */
describe("a day in a file", () => {
  const read = (value: string) =>
    (["YMD", "MDY", "DMY"] as const).map((format: CsvDateFormat) => readCsvDay(value, format));

  it.each([
    ["2026-04-03", ["2026-04-03", null, null]],
    ["20260403", ["2026-04-03", null, null]],
    ["03/04/2026", [null, "2026-03-04", "2026-04-03"]],
    ["12/17/2022", [null, "2022-12-17", null]],
    ["22.10.26", ["2022-10-26", null, "2026-10-22"]],
    ["26/01/31", ["2026-01-31", null, "2031-01-26"]],
    ["09/28/26", [null, "2026-09-28", null]],
    ["02 Oct 2026", ["2026-10-02", "2026-10-02", "2026-10-02"]],
    ["Oct 2, 2026", ["2026-10-02", "2026-10-02", "2026-10-02"]],
    ["08/17/2022 as of 08/15/2022", [null, "2022-08-17", null]],
  ])("reads %s", (value, expected) => {
    expect(read(value)).toEqual(expected);
  });

  // The day written is the day where the file was made, and moving it into
  // another zone would file some purchases under the day before.
  it.each([
    ["2026-01-07T00:00:00-05:00", "2026-01-07"],
    ["2026-12-31T23:59:59.123+0100", "2026-12-31"],
    ["2025-01-17 16:57:02 UTC", "2025-01-17"],
    ["2021-05-01T08:34:40Z", "2021-05-01"],
    ["2026-10-02 12:41", "2026-10-02"],
  ])("drops the time from %s and never the day", (value, day) => {
    expect(readCsvDay(value, "YMD")).toBe(day);
  });

  it.each(["2026-02-30", "13/13/2026", "1/2/3", "12:30", "2026-01-07 garbage", "Pending", ""])(
    "reads no day in %j",
    (value) => {
      expect(read(value)).toEqual([null, null, null]);
    },
  );
});

describe("an amount in a file", () => {
  it.each([
    ["$1,234.00", "1234.00", ["$"], false],
    ["- $30.00", "-30.00", ["$"], true],
    ["-€597.49846", "-597.49846", ["€"], true],
    ["+ $24.00", "24.00", ["$"], true],
    ["RM378.00", "378.00", ["RM"], false],
    ["USD 12.00", "12.00", ["USD"], false],
    ["(12.50)", "-12.50", [], true],
    ["($12.50)", "-12.50", ["$"], true],
    ["12.50-", "-12.50", [], true],
    // Firefly III guards a negative amount as a spreadsheet formula.
    ["'-23.45", "-23.45", [], true],
    ["-0.00", "0.00", [], true],
    [".50", "0.50", [], false],
    ["د.ا.‏4.750", "4.750", ["د.ا."], false],
  ])("reads %s", (value, amount, marks, signed) => {
    expect(readCsvAmount(value, ".")).toEqual({ amount, marks, signed, way: null });
  });

  it("reads a comma for decimals only when told to", () => {
    expect(readCsvAmount("-1.037,82 €", ",")).toEqual({
      amount: "-1037.82",
      marks: ["€"],
      signed: true,
      way: null,
    });
    expect(readCsvAmount("-1.037,82 €", ".")).toBeNull();
  });

  // A sign said twice is a file nobody here has seen, and a power of ten is a
  // figure a spreadsheet has already rounded.
  it.each(["--5", "- (5)", "-5-", "1.2E3", "12 34", "$", "n/a", ""])(
    "reads no amount in %j",
    (value) => {
      expect(readCsvAmount(value, ".")).toBeNull();
    },
  );

  it("reads a word for which way it went as that, and not as a currency", () => {
    expect(readCsvAmount("500.00 DR", ".")).toMatchObject({ way: "out", marks: [], signed: false });
    expect(readCsvAmount("$24.00 CR", ".")).toMatchObject({ way: "in", marks: ["$"] });
  });

  // Every one of these took from seconds to minutes, on the thread that answers
  // everybody, when a column of words was mapped as the amount.
  it.each([
    ["a long word", "Ueberweisungsgutschrift".repeat(4)],
    ["a paragraph", "word ".repeat(20_000)],
    ["a run of spaces", `-${" ".repeat(50_000)}x`],
    ["digits and spaces", `${"1 ".repeat(20_000)}x`],
  ])("says at once that %s is neither an amount nor a day", (_, value) => {
    const started = performance.now();
    expect(readCsvAmount(value, ".")).toBeNull();
    expect(readCsvDay(value, "DMY")).toBeNull();
    expect(readCsvDay(`01/02/2026${value}`, "DMY")).toBeNull();
    expect(performance.now() - started).toBeLessThan(250);
  });

  it("knows a currency by its own signs and no other's", () => {
    expect(markMayBe("$", "USD")).toBe(true);
    expect(markMayBe("$", "MXN")).toBe(true);
    expect(markMayBe("US$", "USD")).toBe(true);
    expect(markMayBe("eur", "EUR")).toBe(true);
    expect(markMayBe("kr.", "DKK")).toBe(true);
    expect(markMayBe("USDT", "USDT")).toBe(true);
    expect(markMayBe("C$", "CAD")).toBe(true);
    expect(markMayBe("SFr.", "CHF")).toBe(true);
    expect(markMayBe("C$", "USD")).toBe(false);
    expect(markMayBe("€", "USD")).toBe(false);
    expect(markMayBe("$", "EUR")).toBe(false);
  });
});

it("reads which way the money went from the words files use, and from no other", () => {
  expect(["Debit", "CREDIT", "Af", "Bij", "S", "H", "money out"].map(readCsvDirection)).toEqual([
    "out",
    "in",
    "out",
    "in",
    "out",
    "in",
    "out",
  ]);
  expect(["Purchase", "", "Transfer"].map(readCsvDirection)).toEqual([null, null, null]);
});

/** One value settles the column, wherever in the file it is. */
it("asks about a column only where nothing in it settles the order", () => {
  const orders = ["YMD", "MDY", "DMY"] as const;
  expect(readings(["03/04/2026", "05/04/2026"], orders, readCsvDay)).toEqual({
    ways: ["MDY", "DMY"],
    example: "03/04/2026",
  });
  expect(readings(["03/04/2026", "25/04/2026"], orders, readCsvDay).ways).toEqual(["DMY"]);
  // The same day either way is nothing to ask about.
  expect(readings(["04/04/2026"], orders, readCsvDay).ways).toHaveLength(1);
  expect(readings([], orders, readCsvDay)).toEqual({ ways: ["YMD"], example: null });
  // Written in two orders, and neither of these reads two ways.
  expect(readings(["13/04/2026", "04/14/2026"], orders, readCsvDay)).toEqual({
    ways: ["MDY", "DMY"],
    example: null,
  });
});

it("takes two digits first for a year only where that makes the file fewer days long", () => {
  const ways = (...days: string[]) => dateReadings(days, readCsvDay).ways;
  expect(ways("26/01/02", "26/01/15", "26/01/31")).toEqual(["YMD", "DMY"]);
  expect(ways("02/01/26", "15/01/26", "31/01/26")).toEqual(["DMY"]);
  expect(ways("01/02/26", "02/02/26")).toEqual(["MDY", "DMY"]);
  expect(ways("25/04/26")).toEqual(["DMY"]);
  // One day either way: a question where year first is the later of the two.
  expect(ways("26/03/04", "26/03/04")).toEqual(["YMD", "DMY"]);
  expect(ways("31/12/25")).toEqual(["DMY"]);
  // And where the other day has not come, which is no day for a statement.
  expect(ways("26/08/28")).toEqual(["YMD", "DMY"]);
  // One day of each month, as interest is paid, is as short either way too, and
  // a leap day apart in 2024.
  expect(ways("26/01/09", "26/02/09", "26/03/09")).toEqual(["YMD", "DMY"]);
  expect(ways("24/01/25", "24/03/25")).toEqual(["DMY"]);
  expect(ways("24/01/09", "24/03/09")).toEqual(["YMD", "DMY"]);
  expect(ways("15/01/26", "15/02/26", "15/03/26")).toEqual(["DMY"]);
  // A blank or a word first says nothing about the days under it.
  expect(ways("Pending", "26/03/04")).toEqual(["YMD", "DMY"]);
});
