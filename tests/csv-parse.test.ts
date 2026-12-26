import Papa from "papaparse";
import { describe, expect, it } from "vitest";
import { parseCsvFile, previewCsvFile } from "../src/server/csv-parse.js";
import { csvPreviewInputSchema, describeCsv, EMPTY_FILE } from "../src/shared/csv.js";

/** Past the size a file is read in place, so these go through the worker. */
const pad = "x".repeat(400);
const rows = (count: number, row: (index: number) => string) =>
  Array.from({ length: count }, (_, index) => row(index)).join("\n");

const inPlace = (csv: string, preview = 0) => {
  const { data, meta, errors } = Papa.parse<Record<string, string>>(csv, {
    header: true,
    skipEmptyLines: "greedy",
    transformHeader: (value) => value.trim(),
    transform: (value) => value.trim(),
    preview,
  });
  return {
    headers: meta.fields ?? [],
    delimiter: meta.delimiter,
    rowCount: data.length,
    rows: data,
    errors,
    linesAbove: [],
  };
};

describe("a CSV file parsed off the main thread", () => {
  it.each([
    ["ordinary rows", `date;payee\n${rows(1000, (n) => `2026-01-01; Shop ${n} ${pad}`)}`],
    ["blank rows between", `a,b\n${rows(2000, (n) => (n % 2 ? `${n},${pad}` : " , "))}`],
    ["rows of the wrong length", `a,b\n${rows(1000, (n) => (n % 9 ? `${n},${pad}` : `${n}`))}`],
    ["an unclosed quote", `a,b\n${rows(1000, (n) => `${n},${pad}`)}\n"x,y`],
    ["a heading objects inherit", `constructor,b\n${rows(1000, (n) => `${n},${pad}`)}`],
  ])("reads %s as it was read in place", async (_, csv) => {
    expect(csv.length).toBeGreaterThan(256 * 1024);
    expect(await parseCsvFile(csv, 10_000)).toEqual(inPlace(csv));
    const first = { ...inPlace(csv, 25), linesAbove: 0 };
    expect(await previewCsvFile(csv)).toEqual(describeCsv(first));
  });

  // Chase ends each row with a comma its headings do not have, and Firefly III
  // writes a heading more than it writes values.
  it("finds no fault in a file that is laid out one field long or short throughout", async () => {
    const long = await parseCsvFile("a,b\n1,2,\n3,4,", 10);
    expect(long).toMatchObject({
      errors: [],
      rows: [
        { a: "1", b: "2" },
        { a: "3", b: "4" },
      ],
    });
    expect(await parseCsvFile("a,b,c\n1,2\n3,4", 10)).toMatchObject({ errors: [], rowCount: 2 });
    const odd = await parseCsvFile("a,b\n1,2,\n3,4,5\n6", 10);
    expect(odd.errors.map(({ row, code }) => [row, code])).toEqual([
      [1, "TooManyFields"],
      [2, "TooFewFields"],
    ]);
  });

  it("says what is wrong with a file that has no columns in words", async () => {
    const { errors } = await previewCsvFile("Date\n2026-01-01\n");
    expect(errors).toEqual([expect.stringMatching(/^No comma, semicolon, tab or bar was found/)]);
    expect((await previewCsvFile("\n\n\n")).errors).toEqual([EMPTY_FILE]);
    const empty = csvPreviewInputSchema.safeParse({ csv: "" });
    expect(empty.error?.issues.map(({ message }) => message)).toEqual([EMPTY_FILE]);
  });

  it("reads rows that end another way than the headings do", async () => {
    const parsed = await parseCsvFile(
      'Date,Payee,Amount\r\n2026-03-02,"Shop, big",-10\n2026-03-03,Cafe,-5\n2026-03-04,"Pay",9\r\n',
      10,
    );
    expect(parsed.errors).toEqual([]);
    expect(parsed.rows).toEqual([
      { Date: "2026-03-02", Payee: "Shop, big", Amount: "-10" },
      { Date: "2026-03-03", Payee: "Cafe", Amount: "-5" },
      { Date: "2026-03-04", Payee: "Pay", Amount: "9" },
    ]);
  });

  it("counts a file over the cap without handing its rows back", async () => {
    const csv = `a,b\n${rows(1001, (n) => `${n},${pad}`)}`;
    expect(await parseCsvFile(csv, 1000)).toMatchObject({ rowCount: 1001, rows: [], errors: [] });
    expect(await parseCsvFile("a\n1\n2\n3", 2)).toMatchObject({ rowCount: 3, rows: [] });
  });

  /**
   * The reason it is there. Ten megabytes of rows a character long took a
   * second, during which nobody else was answered. Its first twenty-five rows
   * took nearly as long, since Papa splits all of it to find them.
   */
  it.each([
    ["a large file", (csv: string) => parseCsvFile(csv, 10_000)],
    ["a large file's first rows", (csv: string) => previewCsvFile(csv)],
  ])(
    "goes on answering while it reads %s",
    async (_, read) => {
      const csv = `a,b\n${"1,2\n".repeat(2_000_000)}`;
      let worst = 0;
      let last = performance.now();
      const beat = setInterval(() => {
        const now = performance.now();
        worst = Math.max(worst, now - last);
        last = now;
      }, 5);
      const started = performance.now();
      await read(csv);
      const took = performance.now() - started;
      clearInterval(beat);
      expect(worst, `the longest pause in ${Math.round(took)} ms of reading`).toBeLessThan(
        took / 2,
      );
    },
    30_000,
  );
});
