import type { StatementFormat } from "../shared/statement-file.js";
import { readFileOffThread } from "./read-in-worker.js";
import { readStatement, STATEMENT_WORKER, type ReadStatement } from "./statement-worker.js";

/** Every line of a statement file, found off the thread that answers everybody. */
export function parseStatementFile(
  text: string,
  format: StatementFormat,
  maxLines: number,
): Promise<ReadStatement> {
  return readFileOffThread(
    { characters: text.length, module: STATEMENT_WORKER, name: "readStatement" },
    { text, format, maxLines },
    readStatement,
  );
}
