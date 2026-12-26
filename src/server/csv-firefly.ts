import { csvCell, readCsvTags, type CsvRowAccount, type CsvSampleRow } from "../shared/csv.js";
import { readCsvAmount, readCsvDay, withoutFormulaGuard } from "../shared/csv-cells.js";
import { cleanHumanName } from "../shared/names.js";
import type { CsvOpening } from "./csv-layout.js";

/**
 * A Firefly III export, which no choice of columns can describe.
 *
 * Every row names two accounts, and Firefly III keeps a shop or an employer as
 * an account as well. So which column holds the person's own account changes
 * from row to row, and the kind written beside each name is what says which.
 */

type CsvRow = Record<string, string>;
type NamedAccount = { name: string; currency: string | null };

/** The heading `accountColumn` answers with, which stands for both sides of a row. */
export const FIREFLY_ACCOUNT_COLUMN = "source_name";

const ownKinds = new Set("asset account,default account,credit card,loan,debt,mortgage".split(","));
const openingKinds = new Set(["opening balance", "liability credit"]);

const text = (row: CsvRow, column: string) => withoutFormulaGuard(csvCell(row, column).trim());
const word = (row: CsvRow, column: string) => text(row, column).toLowerCase();

function sidesOf(row: CsvRow) {
  const currency = text(row, "currency_code") || null;
  const side = (end: "source" | "destination", inCurrency: string | null) => ({
    name: cleanHumanName(text(row, `${end}_name`)),
    currency: inCurrency,
    own: ownKinds.has(word(row, `${end}_type`)),
  });
  const source = side("source", currency);
  const reached = source.own ? text(row, "foreign_currency_code") || currency : currency;
  return { source, destination: side("destination", reached) };
}

/** The person's own accounts on a row: both for a transfer, the one it left first. */
export function fireflyAccountsNamed(row: CsvRow): NamedAccount[] {
  const { source, destination } = sidesOf(row);
  const own = [source, destination].filter((side) => side.own);
  return own.length
    ? own.map(({ name, currency }) => ({ name, currency }))
    : [{ name: "", currency: null }];
}

export const fireflyDate = (row: CsvRow) => readCsvDay(csvCell(row, "date"), "YMD");

/** What a cell says moved, without the sign, which the two sides already say. */
const magnitude = (row: CsvRow, column: string) => {
  const amount = readCsvAmount(csvCell(row, column), ".")?.amount.replace(/^-/, "");
  return amount && /[1-9]/.test(amount) ? amount : undefined;
};

/** The rows that say what an account held before the first of the others. */
export const fireflyOpenings = (rows: readonly CsvRow[]): CsvOpening[] =>
  rows.flatMap((row) => {
    if (!openingKinds.has(word(row, "type"))) return [];
    const amount = magnitude(row, "amount") ?? "0";
    return [
      {
        row,
        date: fireflyDate(row),
        amount: amount !== "0" && sidesOf(row).source.own ? `-${amount}` : amount,
      },
    ];
  });

/** What a row says, before it is held to being an entry. */
export function fireflyCandidate(
  row: CsvRow,
  accounts: readonly CsvRowAccount[],
): { candidate: Record<string, unknown>; issues: CsvSampleRow["issues"] } {
  const { source, destination } = sidesOf(row);
  const issues = accounts.flatMap((account) => ("issue" in account ? [account.issue] : []));
  const [first, second] = accounts.map((account) => ("id" in account ? account.id : undefined));
  const transfer = source.own && destination.own;
  const said = text(row, "description");
  // The other side of an entry, except where Firefly III puts a name of its own
  // because nobody gave one: "(cash)", or the account it corrects balances with.
  const other = source.own ? destination : source;
  const otherKind = word(row, source.own ? "destination_type" : "source_type");
  const named =
    !transfer &&
    /^(?:expense|revenue|beneficiary) account$/.test(otherKind) &&
    !/^\(.*\)$/.test(other.name);
  const payee = (named && other.name) || said;
  const group = text(row, "group_title");
  const notes = [text(row, "notes"), group && `Part of "${group}"`].filter(Boolean).join("\n");
  const tagNames = readCsvTags(csvCell(row, "tags"));
  const common = {
    ...(tagNames.length ? { tagNames } : {}),
    date: fireflyDate(row),
    payee,
    description: said === payee ? null : said || null,
    notes: notes || null,
    externalId: text(row, "external_id") || null,
  };
  const amount = magnitude(row, "amount");
  if (transfer) {
    // Two accounts of the file's sent to one of the person's.
    if (first && first === second) {
      issues.push({ field: "account", message: "Transfer accounts must be different" });
    }
    return {
      issues,
      candidate: {
        type: "transfer",
        fromAccountId: first,
        toAccountId: second,
        sourceAmount: amount,
        destinationAmount: magnitude(row, "foreign_amount") ?? amount,
        ...common,
      },
    };
  }
  return {
    issues,
    candidate: {
      ...(source.own
        ? { type: "withdrawal", fromAccountId: first }
        : { type: "deposit", toAccountId: first }),
      amount,
      ...common,
    },
  };
}
