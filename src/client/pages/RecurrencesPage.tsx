import { stagedRowTags } from "../staged-draft.js";
import { shownDraftTags } from "../tag-choice.js";
import { EntryMarks, useTags } from "../tags.js";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Pencil, Plus, Repeat, Trash2 } from "lucide-react";
import { useMemo, useState } from "react";
import {
  api,
  json,
  type Account,
  type Category,
  type Recurrence,
  type RecurrenceList,
} from "../api.js";
import {
  Alert,
  Badge,
  Button,
  compareForSort,
  ConfirmDialog,
  EmptyState,
  formatCount,
  Modal,
  PageHeader,
  Pagination,
  RowMenu,
  SearchBox,
  Select,
  Skeleton,
  SortableHeader,
  type SortState,
  useConfirm,
} from "../components.js";
import { compareMoney, formatDate, movementSign, signedMoney } from "../money.js";
import {
  neverProposes,
  RecurrenceForm,
  scheduleSentence,
  useNotificationsAvailable,
} from "../forms.js";
import { Link } from "../router.js";
import { frozenAccountNamed, transactionTypeLabels } from "./TemplatesPage.js";
import { emptyScreen, noAccountReason, waysOut } from "../list-filters.js";
import { type Notice, NoticeAlert, type SavedAs, tellSaved } from "../notice.js";

const PAGE_SIZE = 25;

type RecurrenceSortField = "name" | "schedule" | "amount" | "next" | "proposed" | "notifies";

/** Whether the search and the type filter leave a recurring transaction in the list. */
const found = ({ name, shape }: Recurrence, search: string, type: string) => {
  const term = search.trim().toLowerCase();
  return (
    (!type || shape.type === type) &&
    [name, shape.payee].some((value) => value.toLowerCase().includes(term))
  );
};

export default function RecurrencesPage() {
  const queryClient = useQueryClient();
  const [search, setSearch] = useState("");
  const [typeFilter, setTypeFilter] = useState("");
  const { ways } = emptyScreen([
    { set: Boolean(search.trim()), clear: "clear the search" },
    { set: Boolean(typeFilter), clear: "clear the type filter" },
  ]);
  const [sort, setSort] = useState<SortState<RecurrenceSortField>>({
    field: "next",
    direction: "asc",
  });
  const [page, setPage] = useState(1);
  const [creating, setCreating] = useState(false);
  // What the last row action did. A delete takes its own row and the menu that
  // started it, so focus fell to `<body>` and nothing said it had worked
  // (`web.md` 13.3); this is the sentence focus lands on instead.
  const [notice, setNotice] = useState<Notice | null>(null);
  const [editing, setEditing] = useState<Recurrence | null>(null);
  const removal = useConfirm<Recurrence>();

  const recurrences = useQuery({
    queryKey: ["recurrences"],
    queryFn: () => api<RecurrenceList>("/api/v1/recurrences"),
  });
  const accounts = useQuery({
    queryKey: ["accounts"],
    queryFn: () => api<Account[]>("/api/v1/accounts"),
  });
  const categories = useQuery({
    // Archived ones included, so a recurring transaction filed under one says
    // so when it is opened. Without them its form opened on a blank category
    // with nothing to fix, and saved the archived one again.
    queryKey: ["categories", true],
    queryFn: () => api<Category[]>("/api/v1/categories?includeArchived=true"),
  });

  const { tags } = useTags();
  const notificationsAvailable = useNotificationsAvailable();

  const deletion = useMutation({
    mutationFn: (recurrence: Recurrence) =>
      api(`/api/v1/recurrences/${recurrence.id}`, {
        ...json({ expectedVersion: recurrence.version }),
        method: "DELETE",
      }),
    // The last notice is about the last press, as on Accounts: left up, it sat
    // beside the next delete's refusal and the page read as reporting on one
    // recurring transaction twice.
    onMutate: () => setNotice(null),
    onSuccess: async (_result, recurrence) => {
      setNotice({
        kind: "success",
        message: `Recurring transaction “${recurrence.name}” deleted. Rows it already proposed are left as they are.`,
      });
      await queryClient.invalidateQueries({ queryKey: ["recurrences"] });
      await queryClient.invalidateQueries({ queryKey: ["staged"] });
      await queryClient.invalidateQueries({ queryKey: ["forecast"] });
    },
  });

  const recurrenceSaved = (saved: Recurrence, verb: SavedAs) => {
    deletion.reset();
    tellSaved(setNotice, `Recurring transaction “${saved.name}”`, verb, {
      shown: found(saved, search, typeFilter),
      show: () => {
        setSearch("");
        setTypeFilter("");
      },
    });
  };

  const currencyFor = (recurrence: Recurrence) => {
    const shape = recurrence.shape;
    const accountId = "fromAccountId" in shape ? shape.fromAccountId : shape.toAccountId;
    return accounts.data?.find((account) => account.id === accountId)?.currency;
  };

  const filtered = useMemo(() => {
    // Both filters here rather than on the request: the endpoint takes no
    // query, the list is capped at two hundred, and the browser already holds
    // all of it — the same reason Templates filters where it does. A server
    // parameter would also have to appear on `list_recurrences` in the same
    // change, for a filter nothing outside this page is asking for.
    const matching = (recurrences.data?.items ?? []).filter((recurrence) =>
      found(recurrence, search, typeFilter),
    );
    const key = (recurrence: Recurrence) => {
      switch (sort.field) {
        case "name":
          return recurrence.name;
        case "schedule":
          return scheduleSentence(recurrence);
        case "amount":
          return recurrence.shape.amount ?? "";
        case "proposed":
          return recurrence.proposedCount;
        // A boolean as a number, so the column groups rather than ordering by
        // the word "Email". Descending puts the ones that will email first,
        // which is the question somebody sorting this column is asking.
        case "notifies":
          return recurrence.notifyOnCreate ? 1 : 0;
        default:
          return neverProposes(recurrence) ? null : recurrence.nextOccurrence.occurrenceDate;
      }
    };
    return [...matching].sort((left, right) => {
      // Amounts are stored exactly as typed, so comparing them as text puts
      // 1.45 above 1.50. The same branch the templates list already has.
      const leftAmount = left.shape.amount;
      const rightAmount = right.shape.amount;
      if (sort.field === "amount" && leftAmount && rightAmount) {
        return (sort.direction === "asc" ? 1 : -1) * compareMoney(leftAmount, rightAmount);
      }
      return compareForSort(key(left), key(right), sort.direction);
    });
  }, [recurrences.data, search, typeFilter, sort]);

  const totalPages = Math.max(1, Math.ceil(filtered.length / PAGE_SIZE));
  const currentPage = Math.min(page, totalPages);
  const visible = filtered.slice((currentPage - 1) * PAGE_SIZE, currentPage * PAGE_SIZE);

  const overdue = filtered.filter((recurrence) => recurrence.overdue).length;
  /** Split for the reason `TemplatesPage` gives: a read failure belongs where
   *  the list would have been, a refusal belongs beside the control, and
   *  folding them made a refused delete blank the list. The categories are a
   *  read failure too, as on Templates: the form's picker is built from them,
   *  and a failed read left it empty with nothing on the page to say why. */
  const readError = recurrences.error ?? accounts.error ?? categories.error;
  const actionError = deletion.error;

  return (
    <>
      <PageHeader
        eyebrow="Ledger"
        title="Recurring"
        description="Rules that add a row to Staged transactions on a schedule. Nothing is posted until you commit it."
        actions={
          <Button
            type="button"
            onClick={() => setCreating(true)}
            disabled={!accounts.data?.length}
            disabledReason={noAccountReason(accounts)}
          >
            <Plus size={16} /> New recurring transaction
          </Button>
        }
      />

      {/* Named, and taking focus: the press came from a row menu that has
          closed, and the confirmation before it has closed too, so focus had
          nowhere to land and the refusal did not say which row it meant. */}
      {actionError && deletion.variables ? (
        <Alert takeFocus>
          {`“${deletion.variables.name}” was not deleted. ${actionError.message}`}
        </Alert>
      ) : null}
      {notice ? <NoticeAlert notice={notice} /> : null}
      {/* A standing condition, not something that just happened, so a status
          rather than an `alert` that interrupted a screen reader on every visit
          (`web.md` 12.4) — and one icon, the Alert's own, where a second
          triangle sat beside it. */}
      {overdue ? (
        <Alert kind="info">
          {`${formatCount(overdue)} recurring transaction${overdue === 1 ? " is" : "s are"} past due with nothing proposed. Whatever runs the schedule has not run recently.`}
        </Alert>
      ) : null}
      {notificationsAvailable === false &&
      recurrences.data?.items.some((recurrence) => recurrence.notifyOnCreate) ? (
        <Alert kind="info">
          This deployment has no mail server configured, so nothing below sends an email until one
          is.
        </Alert>
      ) : null}

      <div className="filter-bar">
        <SearchBox
          label="Search recurring transactions"
          placeholder="Search name or payee"
          value={search}
          onChange={(next) => {
            setSearch(next);
            setPage(1);
          }}
        />
        <Select
          aria-label="Filter by type"
          value={typeFilter}
          onChange={(event) => {
            setTypeFilter(event.target.value);
            setPage(1);
          }}
        >
          <option value="">All types</option>
          <option value="deposit">Deposits</option>
          <option value="withdrawal">Withdrawals</option>
          <option value="transfer">Transfers</option>
        </Select>
      </div>

      {/* As on Templates: an errored query is not pending, so the empty state
          announced there were no recurrences over an alert saying the list
          could not be read. */}
      {readError ? (
        <Alert>{readError.message}</Alert>
      ) : recurrences.isPending || accounts.isPending ? (
        <Skeleton height={120} label="Loading recurring transactions…" />
      ) : filtered.length === 0 ? (
        <EmptyState
          level={2}
          icon={Repeat}
          title={
            recurrences.data?.items.length
              ? "No recurring transactions match"
              : "No recurring transactions yet"
          }
          body={
            recurrences.data?.items.length
              ? // As on Templates: the Type select is the other way this list
                // empties, and it was never named.
                waysOut(ways)
              : "Set one up for anything that arrives on a schedule: rent, a salary, a subscription. Make one here, or open the menu on any transaction and choose “Save as recurring transaction”. Each due date puts a row on Staged transactions for you to check."
          }
          guide={recurrences.data?.items.length ? undefined : "find-your-subscriptions"}
        />
      ) : (
        <div className="table-card">
          <div
            className="table-wrap"
            tabIndex={0}
            role="region"
            aria-label="Recurring transactions"
          >
            <table className="data-table">
              <caption className="sr-only">Recurring transactions</caption>
              <thead>
                <tr>
                  <SortableHeader field="name" label="Name" sort={sort} onSort={setSort} />
                  <SortableHeader field="schedule" label="Schedule" sort={sort} onSort={setSort} />
                  <SortableHeader
                    field="amount"
                    label="Amount"
                    lean="descending"
                    className="align-right"
                    sort={sort}
                    onSort={setSort}
                  />
                  <SortableHeader field="next" label="Next" sort={sort} onSort={setSort} />
                  <SortableHeader
                    field="proposed"
                    label="Proposed"
                    lean="descending"
                    className="align-right"
                    sort={sort}
                    onSort={setSort}
                  />
                  <SortableHeader
                    field="notifies"
                    label="Notifies"
                    lean="descending"
                    sort={sort}
                    onSort={setSort}
                  />
                  <th scope="col">
                    <span className="sr-only">Actions</span>
                  </th>
                </tr>
              </thead>
              <tbody>
                {visible.map((recurrence) => {
                  const frozen = frozenAccountNamed(accounts.data, recurrence.shape);
                  return (
                    <tr key={recurrence.id}>
                      <th scope="row">
                        <strong>{recurrence.name}</strong>
                        <span className="table-subtitle">
                          {transactionTypeLabels[recurrence.shape.type]} · {recurrence.shape.payee}
                        </span>
                        {/* This list has no account column, so a frozen one is
                          named, with what it does to every row proposed. */}
                        {frozen ? (
                          <span className="table-subtitle">
                            {`“${frozen.name}” is frozen, so what this proposes cannot be committed.`}
                          </span>
                        ) : null}
                        <EntryMarks
                          payee={recurrence.name}
                          tags={shownDraftTags(stagedRowTags(recurrence.shape), tags)}
                        />
                      </th>
                      <td>{scheduleSentence(recurrence)}</td>
                      <td
                        className={`align-right money ${movementSign(recurrence.shape.type).className}`}
                      >
                        {recurrence.shape.amount ? (
                          signedMoney(
                            movementSign(recurrence.shape.type).sign,
                            recurrence.shape.amount,
                            currencyFor(recurrence),
                          )
                        ) : (
                          <span className="template-blank">each time</span>
                        )}
                      </td>
                      <td data-label="Next">
                        {neverProposes(recurrence) ? (
                          <>
                            Never
                            <span className="table-subtitle">every date is skipped</span>
                          </>
                        ) : (
                          <div className="cell-with-badge">
                            <span className="nowrap">
                              {formatDate(recurrence.nextOccurrence.occurrenceDate)}
                            </span>
                            {recurrence.overdue ? (
                              <Badge tone="amber">Past due</Badge>
                            ) : recurrence.nextOccurrence.postedDate === null ? (
                              <Badge>Skipped</Badge>
                            ) : recurrence.nextOccurrence.postedDate !==
                              recurrence.nextOccurrence.occurrenceDate ? (
                              <Badge tone="blue">
                                Posts {formatDate(recurrence.nextOccurrence.postedDate)}
                              </Badge>
                            ) : null}
                          </div>
                        )}
                      </td>
                      <td className="align-right" data-label="Proposed">
                        {recurrence.proposedCount ? (
                          <Link
                            to={{
                              pathname: "/staged",
                              // all-time, because the queue's default range is
                              // this month and the rows this count counts are
                              // exactly the ones likely to be overdue from an
                              // earlier one — the link said three and the page
                              // showed none.
                              search: `recurrenceId=${recurrence.id}&preset=all-time`,
                            }}
                            aria-label={`${formatCount(recurrence.proposedCount)} row${recurrence.proposedCount === 1 ? "" : "s"} waiting from ${recurrence.name}`}
                          >
                            {formatCount(recurrence.proposedCount)}
                          </Link>
                        ) : (
                          0
                        )}
                        {recurrence.committedCount ? (
                          <span className="table-subtitle">
                            {`${formatCount(recurrence.committedCount)} committed`}
                          </span>
                        ) : null}
                        {/* Thrown-away proposals are the difference between "it
                          proposes and nobody wants it" and "it never fires",
                          and without this count the two were the same row. */}
                        {recurrence.discardedCount ? (
                          <span className="table-subtitle">
                            {`${formatCount(recurrence.discardedCount)} discarded`}
                          </span>
                        ) : null}
                      </td>
                      <td data-label="Notifies">
                        {recurrence.notifyOnCreate ? (
                          <Badge tone="blue">Email</Badge>
                        ) : (
                          <span className="template-blank">No</span>
                        )}
                      </td>
                      <td className="row-actions">
                        <RowMenu label={`Actions for ${recurrence.name}`}>
                          <button type="button" onClick={() => setEditing(recurrence)}>
                            <Pencil size={15} /> Edit
                          </button>
                          <button
                            type="button"
                            className="danger"
                            onClick={() =>
                              removal.ask(recurrence, () => deletion.mutate(recurrence))
                            }
                          >
                            <Trash2 size={15} /> Delete
                          </button>
                        </RowMenu>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
          <Pagination
            page={currentPage}
            pageSize={PAGE_SIZE}
            totalCount={filtered.length}
            totalPages={totalPages}
            onPageChange={setPage}
            itemLabel={{ one: "recurring transaction", many: "recurring transactions" }}
          />
        </div>
      )}

      <Modal
        open={creating}
        title="New recurring transaction"
        description="It adds a row to Staged transactions on each due date. Nothing is posted until you commit it."
        onClose={() => setCreating(false)}
      >
        {creating ? (
          <RecurrenceForm
            accounts={accounts.data ?? []}
            categories={categories.data ?? []}
            onSaved={(saved) => recurrenceSaved(saved, "added")}
            onDone={() => setCreating(false)}
          />
        ) : null}
      </Modal>

      <Modal
        open={editing !== null}
        title="Edit recurring transaction"
        description="Changing the schedule changes what is proposed next. Rows already in the queue are left alone."
        onClose={() => setEditing(null)}
      >
        {editing ? (
          <RecurrenceForm
            accounts={accounts.data ?? []}
            categories={categories.data ?? []}
            recurrence={editing}
            onSaved={(saved) => recurrenceSaved(saved, "saved")}
            onDone={() => setEditing(null)}
          />
        ) : null}
      </Modal>

      <ConfirmDialog
        open={removal.open}
        title="Delete this recurring transaction?"
        confirmLabel="Delete recurring transaction"
        description={
          removal.value
            ? `“${removal.value.name}” stops proposing. Rows it has already put in the queue, and anything committed from them, are left exactly as they are.`
            : undefined
        }
        onCancel={removal.cancel}
        onConfirm={removal.confirm}
      />
    </>
  );
}
