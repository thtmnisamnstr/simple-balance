import { describeCsv, type CsvPreview } from "../shared/csv.js";
import { CSV_WORKER, readCsv, type CsvReading, type ParsedCsv } from "./csv-worker.js";
import { readFileOffThread } from "./read-in-worker.js";

const read = (reading: CsvReading): Promise<ParsedCsv> =>
  readFileOffThread(
    { characters: reading.csv.length, module: CSV_WORKER, name: "readCsv" },
    reading,
    readCsv,
  );

/**
 * A whole CSV file, parsed off the one thread that answers everybody.
 *
 * Ten megabytes of rows a few characters long takes a second to parse, and
 * nobody else is answered during it. It takes 740 MB as well, so large files go
 * one at a time: off that thread, six sent at once would take four gigabytes.
 * Counting lines first would not do instead, because a spreadsheet exports up
 * to a million blank ones, and those are skipped.
 */
export async function parseCsvFile(csv: string, maxRows: number): Promise<ParsedCsv> {
  return read({ csv, maxRows });
}

/**
 * The first rows of a file, read the same way: Papa splits the whole of it once
 * for each delimiter it tries, however few rows it is asked for.
 */
export async function previewCsvFile(csv: string, firstRows = 25): Promise<CsvPreview> {
  return describeCsv(await read({ csv, maxRows: firstRows, firstRows }));
}
