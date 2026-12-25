/** One row of either table on the example page. */
export type ExampleRow = {
  /** The day of the month, never past the 28th. */
  day: number;
  type: "deposit" | "withdrawal" | "transfer";
  payee: string;
  description: string | null;
  fromAccount: string | null;
  toAccount: string | null;
  category: string | null;
  /** How many categories it is split over, and 0 for one that is not. */
  parts: number;
  amount: string;
  currency: string;
};

export type ExampleLedger = {
  currencies: {
    currency: string;
    balance: string;
    deposits: string;
    withdrawals: string;
    netCashFlow: string;
    accounts: {
      id: string;
      name: string;
      type: string;
      balance: string;
      archivedAt: string | null;
    }[];
    spendingByCategory: { categoryId: string | null; category: string; amount: string }[];
  }[];
  transactions: ExampleRow[];
  waiting: ExampleRow[];
};

export const EXAMPLE_TRANSACTIONS: number;
export const EXAMPLE_WAITING: number;
export function exampleFrom(answers: {
  summary: unknown;
  transactions: readonly unknown[];
  staged: readonly unknown[];
  accounts: readonly unknown[];
  categories: readonly unknown[];
}): ExampleLedger;
