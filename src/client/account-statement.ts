import { ADJUSTMENT_LABEL } from "../shared/adjustment.js";
import { partInWords } from "../shared/domain.js";
import type { AccountStatement } from "./api.js";
import { isNegativeMoney, isZeroMoney } from "./money.js";
import { linesToCsv } from "./report-csv.js";

/**
 * The sums at the head of a statement, which take the opening balance to the
 * closing one. The two that happen once in an account's life are named only
 * where they fall inside the dates.
 */
export function statementSums(
  statement: AccountStatement,
): { label: string; amount: string; balance?: boolean }[] {
  return [
    { label: "Opening balance", amount: statement.openingBalance, balance: true },
    ...(isZeroMoney(statement.openedWith)
      ? []
      : [{ label: "Opened with", amount: statement.openedWith }]),
    { label: "Money in", amount: statement.moneyIn },
    { label: "Money out", amount: statement.moneyOut },
    ...(isZeroMoney(statement.closedOut)
      ? []
      : [{ label: "Moved out on archiving", amount: statement.closedOut }]),
    { label: "Closing balance", amount: statement.closingBalance, balance: true },
  ];
}

type Entry = AccountStatement["entries"][number];

/** What a line is, for the two that are not somebody's entry. */
export const statementOrigin = (entry: Entry) =>
  entry.origin === "opening"
    ? "Opened with"
    : entry.origin === "closing"
      ? "Moved out on archiving"
      : null;

/**
 * What an entry was for: its categories, the account across a transfer, or for a
 * split whatever its parts were for and the accounts they reached.
 */
export const statementFiled = (entry: Entry) => {
  if (entry.otherAccount) return partInWords(isNegativeMoney(entry.amount), entry.otherAccount);
  const parts = [
    ...entry.categories,
    // Left out by a replica still running the release before this one.
    ...(entry.partAccounts ?? []).map((part) =>
      partInWords(!isNegativeMoney(part.amount), part.accountName),
    ),
  ];
  return parts.join(", ") || (entry.adjustment ? ADJUSTMENT_LABEL : null);
};

/** The statement as it is on screen: the sums, then a line for each entry. */
export function statementCsv(statement: AccountStatement): string {
  return linesToCsv(
    [
      { heading: "Date" },
      { heading: "Payee", words: true },
      { heading: "Description", words: true },
      { heading: "Category or account", words: true },
      { heading: "Amount" },
      { heading: "Balance" },
      { heading: "Currency" },
    ],
    [
      ...statementSums(statement).map((sum) => [
        "",
        sum.label,
        "",
        "",
        sum.amount,
        "",
        statement.currency,
      ]),
      ...statement.entries.map((entry) => [
        entry.date,
        statementOrigin(entry) ?? entry.payee ?? "",
        entry.description ?? "",
        statementFiled(entry) ?? "",
        entry.amount,
        entry.balance,
        statement.currency,
      ]),
    ],
  );
}
