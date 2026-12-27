import {
  MAX_FILTER_IDS,
  transactionTypes,
  type CounterKind,
  type TransactionType,
} from "../shared/domain.js";
import type { MonthStarts } from "../shared/periods.js";
import type { Account } from "./api.js";
import { searchToToday } from "./date-range.js";
import { betweenPages, useSearchParams, withoutLedgerText } from "./router.js";

/**
 * Whatever a page is narrowed to, kept in its address: `accounts` and `tags`,
 * each a list, meaning the same on Reports and on Transactions, and on a list
 * of entries its `type` and whether only the `uncategorized` are wanted. So a
 * link from a figure carries them, and the entries it opens are the ones the
 * figure counted (`web.md` 11.7).
 */
export function useNarrowing() {
  const [params, setParams] = useSearchParams();
  const idsUnder = (key: string) => (params.get(key) ?? "").split(",").filter(Boolean);
  const write = (key: string, value: string) => {
    const updated = new URLSearchParams(params);
    if (value) updated.set(key, value);
    else updated.delete(key);
    setParams(updated, { replace: true });
  };
  return {
    accountIds: idsUnder("accounts"),
    setAccountIds: (ids: readonly string[]) => write("accounts", ids.join(",")),
    tagIds: idsUnder("tags"),
    setTagIds: (ids: readonly string[]) => write("tags", ids.join(",")),
    type: typeNamed(params.get("type")),
    setType: (type: TransactionType | "") => write("type", type),
    uncategorized: params.get("uncategorized") === "1",
    setUncategorized: (only: boolean) => write("uncategorized", only ? "1" : ""),
  };
}

export const typeNamed = (value: string | null): TransactionType | "" =>
  transactionTypes.find((one) => one === value) ?? "";

/**
 * The query string that opens the entries behind a figure called Uncategorized,
 * over the days, accounts and tags that `search` says the figure is for.
 *
 * A figure stops at today and is in one currency, and it may leave archived
 * accounts out, none of which a list of entries does by itself. So the days end
 * today, and the accounts are named where they are not all of them.
 *
 * Money out for a spending figure and money in for an income one, which is
 * where an entry nobody has filed is counted. The one exception is a refund cut
 * into parts with one of them unfiled, which is money in and counts against
 * spending.
 */
export function uncategorizedSearch(
  search: string,
  {
    side,
    currency,
    countsArchived,
    everyAccount,
    today,
    monthStarts,
  }: {
    side: CounterKind;
    currency: string;
    countsArchived: boolean;
    everyAccount: readonly Pick<Account, "id" | "currency" | "archivedAt">[];
    today: string;
    monthStarts: MonthStarts;
  },
): string {
  const params = new URLSearchParams(withoutLedgerText(searchToToday(search, today, monthStarts)));
  // A report's saved filter, which the list would look for among its own.
  params.delete("view");
  params.set("type", side === "income" ? "deposit" : "withdrawal");
  params.set("uncategorized", "1");
  const named = (params.get("accounts") ?? "").split(",").filter(Boolean);
  const counted = everyAccount.filter(
    (account) =>
      account.currency === currency &&
      (countsArchived || !account.archivedAt) &&
      (!named.length || named.includes(account.id)),
  );
  if (counted.length && counted.length < everyAccount.length && counted.length <= MAX_FILTER_IDS) {
    params.set("accounts", counted.map(({ id }) => id).join(","));
  }
  return params.toString();
}

export function categoryOfRow(key: string): { side: CounterKind; categoryId: string | null } {
  const [side, id] = key.split(":");
  return {
    side: side === "income" ? "income" : "expense",
    categoryId: !id || id === "uncategorized" ? null : id,
  };
}

/** The accounts and tags as a request takes them, each left out where it narrows nothing. */
export const narrowingQuery = (narrowing: {
  accountIds: readonly string[];
  tagIds: readonly string[];
}) => ({
  accountIds: narrowing.accountIds.join(",") || undefined,
  tagIds: narrowing.tagIds.join(",") || undefined,
});

/**
 * The same for a list of entries. One account goes under `accountId`, the name
 * a 0.2.2 server knows: during a rolling update one can answer, and it drops
 * `accountIds` without a word and lists the whole ledger.
 */
export const listNarrowingQuery = (narrowing: {
  accountIds: readonly string[];
  tagIds: readonly string[];
}) => {
  const { accountIds, tagIds } = narrowingQuery(narrowing);
  return narrowing.accountIds.length === 1
    ? { accountId: accountIds, tagIds }
    : { accountIds, tagIds };
};

/** A query string for a page about one account, keeping only the range. */
export function onAccount(search: string, accountId: string): string {
  const params = new URLSearchParams(betweenPages(search));
  params.set("accounts", accountId);
  return params.toString();
}
