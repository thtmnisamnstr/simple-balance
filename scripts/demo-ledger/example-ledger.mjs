/**
 * What the example page shows, cut out of a copy the demo ledger is loaded in.
 *
 * The page draws a recording rather than reading a ledger: nobody's books are
 * asked for anything, nothing on it can be saved, and it works for somebody who
 * has none. `record-example.mjs` writes the recording and
 * `tests/integration/example-ledger.integration.test.ts` works it out again and
 * compares, both through this, so the two cannot mean different things by it.
 *
 * Days rather than dates, because the page shows it as the month that just
 * ended. The file dates nothing after the 28th, so every month has every day.
 */
export const EXAMPLE_TRANSACTIONS = 12;
export const EXAMPLE_WAITING = 5;

const day = (date) => Number(date.slice(8, 10));

/**
 * The newest first, and by name within a day: the routes settle a tie on an id,
 * and a copy's ids are its own, so theirs is an order no two copies share.
 */
const newest = (rows, count) =>
  rows
    .toSorted(
      (left, right) =>
        right.day - left.day ||
        left.payee.localeCompare(right.payee, "en") ||
        left.amount.localeCompare(right.amount, "en"),
    )
    .slice(0, count);

/**
 * `summary`, `transactions`, `staged`, `accounts` and `categories` are what the
 * routes of those names answer for the whole month.
 */
export function exampleFrom({ summary, transactions, staged, accounts, categories }) {
  const account = new Map(accounts.map((one) => [one.id, one]));
  const category = new Map(categories.map((one) => [one.id, one.name]));
  return {
    currencies: summary.currencies.map((currency) => ({
      ...currency,
      accounts: currency.accounts.map(({ name, type, balance, archivedAt }) => ({
        // Drawn as keys and never as links, so a name serves and an id, which
        // is different in every copy, would change the file every time.
        id: name,
        name,
        type,
        balance,
        archivedAt,
      })),
      spendingByCategory: currency.spendingByCategory.map((row) => ({
        categoryId: row.categoryId === null ? null : row.category,
        category: row.category,
        amount: row.amount,
      })),
    })),
    transactions: newest(
      transactions.map((entry) => ({
        day: day(entry.date),
        type: entry.type,
        payee: entry.payee,
        description: entry.description,
        fromAccount: entry.sourceAccount?.name ?? null,
        toAccount: entry.destinationAccount?.name ?? null,
        category: entry.category?.name ?? null,
        parts: entry.legs.length,
        amount: entry.sourceAmount ?? entry.destinationAmount,
        currency: entry.sourceCurrency ?? entry.destinationCurrency,
      })),
      EXAMPLE_TRANSACTIONS,
    ),
    waiting: newest(
      staged.map(({ draft }) => {
        const from = account.get(draft.fromAccountId);
        const to = account.get(draft.toAccountId);
        return {
          day: day(draft.date),
          type: draft.type,
          payee: draft.payee,
          description: draft.description ?? null,
          fromAccount: from?.name ?? null,
          toAccount: to?.name ?? null,
          category: category.get(draft.categoryId) ?? null,
          parts: 0,
          amount: draft.amount,
          currency: (from ?? to).currency,
        };
      }),
      EXAMPLE_WAITING,
    ),
  };
}
