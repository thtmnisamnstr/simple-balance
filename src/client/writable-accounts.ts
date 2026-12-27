import { useQuery } from "@tanstack/react-query";
import {
  frozenAccountRefusal,
  type FrozenLeaveOut,
  frozenWayBack,
  MAX_FREE_ACCOUNTS,
} from "../shared/domain.js";
import { api, type Account, type Session } from "./api.js";
import { noAccountReason } from "./list-filters.js";

/**
 * What a page needs to say about a freeze: the limit in force, what would bring
 * a frozen account back now, and the sentence one is refused with.
 *
 * The limit is read from what the app shell already loaded and never fetched
 * from here. The fallback is the only limit any plan freezes under, for a page
 * drawn before the session has arrived.
 */
export function useFreeze(accounts: readonly Account[] | undefined) {
  const session = useQuery({
    queryKey: ["session"],
    queryFn: () => api<Session>("/api/v1/session"),
    enabled: false,
  });
  const entitlement = session.data?.plan?.entitlement;
  const limit = (entitlement?.billing ? entitlement.accountLimit : null) ?? MAX_FREE_ACCOUNTS;
  const wayBack = frozenWayBack(limit, accounts);
  return {
    limit,
    wayBack,
    refusal: (names?: string | readonly string[], leaveOut?: FrozenLeaveOut) =>
      frozenAccountRefusal(limit, names, wayBack, leaveOut),
  };
}

/**
 * Whether a button that adds an entry is dead, and why.
 *
 * Asked of the accounts an entry may be written to rather than of the accounts
 * there are. A plan may leave every one of them frozen, and a button that
 * counted accounts opened a form whose account list was empty, where the only
 * thing said was the browser's own "Please select an item in the list."
 */
export function addEntryProps(
  accounts: {
    readonly data?: readonly Account[] | undefined;
    readonly isPending: boolean;
    readonly isError: boolean;
  },
  frozenRefusal: () => string,
): { readonly disabled: boolean; readonly disabledReason: string | undefined } {
  if (accounts.data?.some((account) => !account.archivedAt && !account.frozen)) {
    return { disabled: false, disabledReason: undefined };
  }
  return {
    disabled: true,
    // Unnamed, because it is about all of them.
    disabledReason: accounts.data?.some((account) => account.frozen)
      ? frozenRefusal()
      : noAccountReason(accounts),
  };
}
