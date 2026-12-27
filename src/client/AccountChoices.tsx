import { useQuery } from "@tanstack/react-query";
import { useMemo, useState } from "react";
import { MAX_LEDGER_FILE_ACCOUNT_CHOICES } from "../shared/ledger-file.js";
import { api, ApiClientError, type Account } from "./api.js";
import { Alert, Badge, Field, Note, Skeleton } from "./components.js";
import { noAccountReason } from "./list-filters.js";

/**
 * A selection the shared schema refused, in the shape a server refusal arrives
 * in.
 *
 * Checked before anything is fetched, with the schema the route parses, so the
 * sentence beside a field is the one the server would have answered with and a
 * range that ends before it starts never costs a request. An `ApiClientError`
 * because that is what `ErrorSummary` and `Field` read: each sentence with the
 * request path it is about, so the end date says its own.
 */
export function refusedSelection(
  issues: readonly { path: readonly PropertyKey[]; message: string; code?: string }[],
  everything: string,
) {
  const kept = issues.map((issue) => {
    const path = issue.path.map(String).join(".");
    // The shared sentence is right for the route and the tool, where leaving
    // the ids out exports every account. Here the same move is unticking every
    // box, which disables the button, so the page names the move that works on
    // it instead (`common.md` §Errors: the advice is the part that differs).
    const message =
      path === "accountIds" && issue.code === "too_big"
        ? `Choose at most ${MAX_LEDGER_FILE_ACCOUNT_CHOICES} accounts, or choose ${everything} to export every account`
        : issue.message;
    return { path, message };
  });
  return new ApiClientError(
    "VALIDATION_ERROR",
    kept[0]!.message,
    kept,
    kept.map((issue) => issue.message),
    kept,
  );
}

/** The accounts an export can be narrowed to, and which of them are chosen. */
export function useAccountChoices(enabled: boolean) {
  const [chosen, setChosen] = useState<ReadonlySet<string>>(() => new Set());
  // Archived accounts too, because a file is how an account somebody has put
  // away takes its history to another copy. Not fetched until Some accounts is
  // chosen: Everything names no account and needs no list.
  const accounts = useQuery({
    queryKey: ["accounts", "including-archived"],
    queryFn: () => api<Account[]>("/api/v1/accounts?includeArchived=true"),
    enabled,
  });
  // The accounts in use first and the archived ones after them, each in the
  // server's name order, so the ones somebody is most likely picking from are
  // the ones at the top.
  const listed = useMemo(() => {
    const all = accounts.data ?? [];
    return [
      ...all.filter((account) => !account.archivedAt),
      ...all.filter((account) => account.archivedAt),
    ];
  }, [accounts.data]);
  // Narrowed to the accounts still listed, as the active-account chooser does:
  // the list can change under a held choice, and an id that has gone would turn
  // the whole export into "Account not found".
  const accountIds = listed
    .filter((account) => chosen.has(account.id))
    .map((account) => account.id);
  return {
    error: accounts.error,
    pending: accounts.isPending,
    listed,
    chosen,
    setChosen,
    accountIds,
    disabledReason: listed.length
      ? "Choose at least one account to export."
      : noAccountReason(accounts),
  };
}

export function AccountChoices({
  choices: { error, pending, listed, chosen, setChosen },
  hint,
}: {
  choices: ReturnType<typeof useAccountChoices>;
  hint: string;
}) {
  return (
    <Field as="group" label="Accounts" hint={hint} name="accountIds">
      {error ? (
        <Alert>{error.message}</Alert>
      ) : pending ? (
        <Skeleton height={64} label="Loading accounts…" />
      ) : listed.length ? (
        <ul className="ledger-export-choices ledger-export-accounts">
          {listed.map((account) => (
            <li key={account.id}>
              <label className="check-label">
                <input
                  type="checkbox"
                  checked={chosen.has(account.id)}
                  onChange={(event) => {
                    const next = new Set(chosen);
                    if (event.target.checked) next.add(account.id);
                    else next.delete(account.id);
                    setChosen(next);
                  }}
                />
                {/* The spaces are for the name a screen reader reads,
                    which runs the parts together without them; on
                    screen the label's gap does the spacing. Frozen
                    accounts carry no mark: a frozen account is fully
                    readable, and reading is all an export does. */}
                {account.name} <span className="subtle">{account.currency}</span>
                {account.archivedAt ? (
                  <>
                    {" "}
                    <Badge>Archived</Badge>
                  </>
                ) : null}
              </label>
            </li>
          ))}
        </ul>
      ) : (
        <Note>There are no accounts to choose from yet.</Note>
      )}
    </Field>
  );
}
