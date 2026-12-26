import { betweenPages, useSearchParams } from "./router.js";

/**
 * Whatever a page is narrowed to by id, kept in its address: `accounts` and
 * `tags`, each a list, meaning the same on Reports and on Transactions. So a
 * link from a report's row carries them, and the entries it opens are the ones
 * its figure counted (`web.md` 11.7).
 */
export function useNarrowing() {
  const [params, setParams] = useSearchParams();
  const idsUnder = (key: string) => (params.get(key) ?? "").split(",").filter(Boolean);
  const write = (key: string) => (ids: readonly string[]) => {
    const updated = new URLSearchParams(params);
    if (ids.length) updated.set(key, ids.join(","));
    else updated.delete(key);
    setParams(updated, { replace: true });
  };
  return {
    accountIds: idsUnder("accounts"),
    setAccountIds: write("accounts"),
    tagIds: idsUnder("tags"),
    setTagIds: write("tags"),
  };
}

/** The same two as a request takes them, each left out where it narrows nothing. */
export const narrowingQuery = (narrowing: {
  accountIds: readonly string[];
  tagIds: readonly string[];
}) => ({
  accountIds: narrowing.accountIds.join(",") || undefined,
  tagIds: narrowing.tagIds.join(",") || undefined,
});

/** A query string for a page about one account, keeping only the range. */
export function onAccount(search: string, accountId: string): string {
  const params = new URLSearchParams(betweenPages(search));
  params.set("accounts", accountId);
  return params.toString();
}
