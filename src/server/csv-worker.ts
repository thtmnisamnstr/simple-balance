import { parentPort, workerData } from "node:worker_threads";
import Papa, { type ParseError } from "papaparse";

/**
 * What `csv-parse.ts` runs, in place for a small file and as a worker for a
 * large one. It imports nothing of this project's: in development and under
 * test the worker is handed this TypeScript as it stands, and Node reads that
 * only while every import is one it can resolve itself.
 */
export const CSV_WORKER = new URL(import.meta.url);

export type ParsedCsv = {
  headers: string[];
  delimiter: string;
  /** Every data row in the file, counted even where `rows` was left empty. */
  rowCount: number;
  /** Empty when the file holds more than was asked for. */
  rows: Record<string, string>[];
  errors: ParseError[];
};

export type CsvReading = {
  csv: string;
  maxRows: number;
  firstRows?: number;
  /** Left out, Papa works it out. */
  delimiter?: string;
};

/** What Papa keeps the fields past the last heading under. */
export const EXTRA = "__parsed_extra";

/**
 * What ends a line, or nothing to have Papa work it out. Papa takes one ending
 * for the whole file, and one whose headings end in a return and a newline and
 * whose rows end in a newline came back as one long row. Read by the newline
 * alone, a return before it is trimmed off the last cell.
 */
export const csvNewline = (csv: string) => (csv.includes("\r\n") ? "\n" : undefined);

export function readCsv({ csv, maxRows, firstRows = 0, delimiter }: CsvReading): ParsedCsv {
  const { data, meta, errors } = Papa.parse<Record<string, string>>(csv, {
    header: true,
    skipEmptyLines: "greedy",
    transformHeader: (value) => value.trim(),
    transform: (value) => value.trim(),
    preview: firstRows,
    delimiter,
    newline: csvNewline(csv),
  });
  // Chase ends every row with a comma its headings do not have. A blank field
  // past the last heading is nothing at all, so it is neither kept on the row
  // nor reported about each of them. A row that has one where the rest do not is
  // kept with it, because the comma may be one inside a value (`rowsRunOver`).
  const padded = new Set<number>();
  const alike = data.every((row) => row[EXTRA]?.length === data[0]![EXTRA]?.length);
  for (const [index, row] of data.entries()) {
    const extra: unknown = row[EXTRA];
    if (!Array.isArray(extra) || extra.some(Boolean)) continue;
    if (alike) delete row[EXTRA];
    padded.add(index);
  }
  // Firefly III writes a heading more than it writes values, on every row. A
  // file that is short the same way throughout is laid out like that, and only
  // a row unlike the rest is worth a line.
  const short = errors.filter((error) => error.code === "TooFewFields");
  const laidOutShort =
    data.length > 1 &&
    short.length === data.length &&
    short.every((error) => error.message === short[0]!.message);
  const fits = data.length <= maxRows;
  return {
    headers: meta.fields ?? [],
    delimiter: meta.delimiter,
    rowCount: data.length,
    rows: fits ? data : [],
    errors: fits
      ? errors.filter((error) =>
          error.code === "TooManyFields"
            ? !padded.has(error.row!)
            : error.code !== "TooFewFields" || !laidOutShort,
        )
      : [],
  };
}

const reading = (workerData as { readCsv?: CsvReading } | null)?.readCsv;
if (parentPort && reading) parentPort.postMessage(readCsv(reading));
