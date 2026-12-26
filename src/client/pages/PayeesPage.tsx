import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ArrowRight, Combine, UserRound } from "lucide-react";
import { useMemo, useRef, useState } from "react";
import { allTimeSearch } from "../date-range.js";
import { Link, payeeDetailSearch, useLocation } from "../router.js";
import {
  api,
  json,
  type PayeeDuplicateGroup,
  type PayeeMergeResult,
  type PayeeSummary,
} from "../api.js";
import {
  Alert,
  Badge,
  Button,
  compareForSort,
  ConfirmDialog,
  DuplicateGroups,
  EmptyState,
  formatCount,
  iconName,
  MergePanel,
  PageHeader,
  ReadFailures,
  SearchBox,
  Select,
  Skeleton,
  SortMenu,
  type SortState,
  useConfirm,
} from "../components.js";
import { retainedIdempotencyKey } from "../idempotency.js";
import { emptyScreen, waysOut } from "../list-filters.js";
import { nameSearch } from "../../shared/names.js";

const payeeSortFields = [
  { field: "name", label: "Name" },
  { field: "committed", label: "Committed", lean: "descending" },
  { field: "staged", label: "Staged", lean: "descending" },
  { field: "total", label: "Total transactions", lean: "descending" },
] as const;
type PayeeSortField = (typeof payeeSortFields)[number]["field"];

export default function PayeesPage() {
  const location = useLocation();
  // Each row counts every transaction under the name, and this page has no range
  // of its own, so its links open all of them. Forwarded bare they opened this
  // month, which for most payees is an empty list under "3 transactions".
  const allTime = allTimeSearch(location.search);
  const queryClient = useQueryClient();
  const [search, setSearch] = useState("");
  // One control, and still asked through the shared function: a page that
  // answers this for itself is a page that answers it differently.
  const { ways } = emptyScreen([{ set: Boolean(search.trim()), clear: "clear the search" }]);
  const merge = useConfirm<string>();
  const [sort, setSort] = useState<SortState<PayeeSortField>>({
    field: "name",
    direction: "asc",
  });
  const [participants, setParticipants] = useState<Set<string>>(new Set());
  const [targetPayee, setTargetPayee] = useState("");
  const [mergeOutcome, setMergeOutcome] = useState<string | null>(null);
  // By what was asked, so one whose answer was lost is asked again as itself, and
  // one with a payee added or taken out since is another merge.
  const mergeKeys = useRef(new Map<string, string>());
  const payees = useQuery({
    queryKey: ["payees", "list"],
    queryFn: () => api<PayeeSummary[]>("/api/v1/payees"),
  });
  const duplicates = useQuery({
    queryKey: ["payees", "duplicates"],
    queryFn: () => api<PayeeDuplicateGroup[]>("/api/v1/payees/duplicates"),
  });

  const selectedPayees = (payees.data ?? []).filter((payee) => participants.has(payee.name));
  const selectedTarget = selectedPayees.find((payee) => payee.name === targetPayee);
  const mergeMutation = useMutation({
    mutationFn: () => {
      if (!selectedTarget || selectedPayees.length < 2) {
        throw new Error("Select at least two payees and choose the one to keep");
      }
      const request = {
        sourcePayees: selectedPayees
          .filter((payee) => payee.name !== selectedTarget.name)
          .map((payee) => payee.name),
        targetPayee: selectedTarget.name,
      };
      return api<PayeeMergeResult>(
        "/api/v1/payees/merge",
        json({ ...request, idempotencyKey: retainedIdempotencyKey(mergeKeys.current, request) }),
      );
    },
    onMutate: () => setMergeOutcome(null),
    onSuccess: async (result) => {
      // 13.3's shape, which the rule states as a list of pages rather than as
      // a property: a control whose success unmounts the control. Merging
      // empties the participant set, the panel renders only at two or more, so
      // the button goes and focus falls to `<body>` — and the only Alert in
      // this panel was the error one, so a merge of nine spellings reported
      // nothing at all.
      //
      // Read off the answer, not off the request, for the reason 11.9 gives
      // and the one `CategoriesPage` gives beside its identical call: the
      // server returns which spellings it actually folded and how many rows it
      // rewrote, and a sentence derived from `selectedPayees.length - 1` is
      // the one figure after an irreversible write that is not read from that
      // write's own result.
      const folded = result.mergedSourcePayees.length;
      const moved = result.updatedTransactionCount;
      const staged = result.updatedStagedTransactionCount;
      setMergeOutcome(
        `${folded} ${folded === 1 ? "spelling" : "spellings"} folded into “${
          result.targetPayee
        }”. ${formatCount(moved)} committed ${moved === 1 ? "entry" : "entries"} and ${formatCount(staged)} staged ${
          staged === 1 ? "row" : "rows"
        } now name it.`,
      );
      mergeKeys.current.clear();
      setParticipants(new Set());
      setTargetPayee("");
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ["payees"] }),
        queryClient.invalidateQueries({ queryKey: ["transactions"] }),
        queryClient.invalidateQueries({ queryKey: ["staged"] }),
        queryClient.invalidateQueries({ queryKey: ["audit-events"] }),
      ]);
    },
  });

  const filtered = useMemo(() => {
    // Narrowed here as somebody types rather than sent as `search`, and with
    // `list_payees`' own predicate: the list is every spelling there is, so a
    // round trip per keystroke would fetch the answer this already holds.
    const matches = nameSearch(search);
    const matching = (payees.data ?? []).filter((payee) => matches(payee.normalizedName));
    return [...matching].sort((left, right) => {
      const of = (payee: PayeeSummary) => {
        switch (sort.field) {
          case "committed":
            return payee.transactionCount;
          case "staged":
            return payee.stagedTransactionCount;
          case "total":
            return payee.totalCount;
          default:
            return payee.name;
        }
      };
      return (
        compareForSort(of(left), of(right), sort.direction) || left.name.localeCompare(right.name)
      );
    });
  }, [payees.data, search, sort]);

  const chooseDuplicateGroup = (group: PayeeDuplicateGroup) => {
    // The server sends the group already in the order it would itself reuse a
    // spelling in, so the first entry is the one to merge into. Re-sorting here
    // by a shorter version of that rule is how this came to offer an untrimmed
    // name as the target while the ledger would have kept the tidy one.
    const target = group.payees[0];
    if (!target) return;
    setParticipants(new Set(group.payees.map((payee) => payee.name)));
    setTargetPayee(target.name);
  };

  return (
    <>
      <PageHeader
        eyebrow="Organization"
        title="Payees"
        description="People and businesses you pay or get paid by. Spot near-duplicates and merge them."
      />

      <DuplicateGroups
        label="Duplicate payees"
        groups={(duplicates.data ?? []).map((group) => ({
          key: group.normalizedName,
          names: group.payees.map((payee) => payee.name),
          onReview: () => chooseDuplicateGroup(group),
        }))}
      />

      <div className="filter-bar">
        <SearchBox
          label="Search payees"
          placeholder="Search by name"
          value={search}
          onChange={setSearch}
        />
        <SortMenu fields={payeeSortFields} sort={sort} onSort={setSort} />
      </div>

      {selectedPayees.length >= 2 ? (
        <MergePanel>
          <div>
            <strong>Merge {formatCount(selectedPayees.length)} selected payees</strong>
            <small>Committed transactions and staged rows will use the payee you keep.</small>
          </div>
          <Select
            aria-label="Payee to keep"
            value={targetPayee}
            onChange={(event) => setTargetPayee(event.target.value)}
          >
            <option value="">Choose payee to keep</option>
            {selectedPayees.map((payee) => (
              <option key={payee.name} value={payee.name}>
                {payee.name}
              </option>
            ))}
          </Select>
          <Button
            type="button"
            variant="danger"
            loading={mergeMutation.isPending}
            disabled={!selectedTarget}
            disabledReason="Choose the spelling to keep."
            onClick={() => {
              merge.ask(selectedTarget?.name ?? "", () => mergeMutation.mutate());
            }}
          >
            <Combine size={16} /> Merge
          </Button>
          <Button
            type="button"
            variant="ghost"
            onClick={() => {
              setParticipants(new Set());
              setTargetPayee("");
            }}
          >
            Clear selection
          </Button>
          {mergeMutation.error ? <Alert>{mergeMutation.error.message}</Alert> : null}
        </MergePanel>
      ) : null}
      {mergeOutcome ? (
        <Alert kind="success" takeFocus>
          {mergeOutcome}
        </Alert>
      ) : null}

      <ReadFailures
        reads={[
          ["payees", payees.error],
          ["possible duplicates", duplicates.error],
        ]}
      />
      {filtered.length ? (
        <div className="record-list record-list-card">
          {filtered.map((payee, index) => (
            <div className="record-row" key={payee.name}>
              <div className="record-name">
                <input
                  type="checkbox"
                  aria-label={`Select ${payee.name} for merging`}
                  data-selection-home={index === 0 || undefined}
                  checked={participants.has(payee.name)}
                  onChange={(event) => {
                    const next = new Set(participants);
                    if (event.target.checked) {
                      next.add(payee.name);
                    } else {
                      next.delete(payee.name);
                      if (targetPayee === payee.name) setTargetPayee("");
                    }
                    setParticipants(next);
                  }}
                />
                <span className="record-icon">
                  <UserRound size={16} />
                </span>
                <span>
                  <strong>
                    <Link
                      to={{
                        pathname: "/payees/transactions",
                        search: payeeDetailSearch(allTime, payee.name),
                      }}
                    >
                      {payee.name}
                    </Link>
                  </strong>
                  <small>
                    {formatCount(payee.transactionCount)} committed ·{" "}
                    {formatCount(payee.stagedTransactionCount)} staged
                  </small>
                </span>
              </div>
              <div>
                <Badge tone="blue">
                  {formatCount(payee.totalCount)} transaction{payee.totalCount === 1 ? "" : "s"}
                </Badge>
              </div>
              <div className="row-actions">
                <Link
                  {...iconName(`View transactions for ${payee.name}`)}
                  to={{
                    pathname: "/payees/transactions",
                    search: payeeDetailSearch(allTime, payee.name),
                  }}
                >
                  <ArrowRight size={16} />
                </Link>
              </div>
            </div>
          ))}
        </div>
      ) : payees.error ? null : payees.isPending ? (
        <Skeleton height={120} label="Loading payees…" />
      ) : (
        <EmptyState
          level={2}
          icon={UserRound}
          // Two screens, not one. `web.md` 12.1: a search that matches nothing
          // and a ledger with no payees in it are different situations whose
          // ways out are opposite — clear the search, or go and write a
          // transaction. This said the second to both, so somebody who mistyped
          // a name was told to commit a transaction they had already committed.
          // Templates and Recurring branch the same way.
          //
          // The condition is the unfiltered list rather than the search box: a
          // search that happens to match everything still leaves rows, and it is
          // having none *while the ledger has payees* that means the filter is
          // what emptied the view.
          title={payees.data?.length ? "No payees match" : "No payees yet"}
          body={
            payees.data?.length
              ? waysOut(ways)
              : "Everybody you pay or are paid by is listed here, with how many transactions name them. Add one on Transactions, or bring in a bank file."
          }
          guide={payees.data?.length ? undefined : "find-your-subscriptions"}
        />
      )}
      <ConfirmDialog
        open={merge.open}
        title="Merge these payees?"
        description={
          merge.value
            ? `Every transaction, staged row, recurring transaction and template naming the others is rewritten to “${merge.value}”. The change is recorded in the activity log but cannot be undone in one step.`
            : undefined
        }
        confirmLabel="Merge payees"
        onConfirm={merge.confirm}
        onCancel={merge.cancel}
      />
    </>
  );
}
