import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { LayoutTemplate, Pencil, Plus, Trash2 } from "lucide-react";
import { type FormEvent, useMemo, useRef, useState } from "react";
import { api, json, type Account, type Category, type TransactionTemplate } from "../api.js";
import {
  Alert,
  Badge,
  Button,
  compareForSort,
  ConfirmDialog,
  EmptyState,
  Field,
  Input,
  Modal,
  PageHeader,
  Pagination,
  RowMenu,
  SearchBox,
  Select,
  SelectionBar,
  SelectionCheckbox,
  formatCount,
  Skeleton,
  SortableHeader,
  type SortState,
  Textarea,
  useConfirm,
} from "../components.js";
import {
  compareMoney,
  formatDate,
  formatTime,
  moneyLabel,
  movementSign,
  signedMoney,
} from "../money.js";
import { CategoryPicker, TemplateForm, useNotificationsAvailable } from "../forms.js";
import { MoneyInput } from "../MoneyInput.js";
import { Link, useLocation } from "../router.js";
import { allTimeSearch } from "../date-range.js";
import { retainedIdempotencyKey } from "../idempotency.js";
import type { TransactionTemplateBulkPatch, DraftAccountField } from "../../shared/domain.js";
import { emptyScreen, waysOut } from "../list-filters.js";
import { type Notice, NoticeAlert, type SavedAs, tellSaved } from "../notice.js";
import { BulkEditTagFields, bulkTagPatch } from "../bulk-edit.js";
import { shownDraftTags, tagChoice } from "../tag-choice.js";
import { EntryMarks, useTags } from "../tags.js";
import { stagedMovedParts, stagedOnlyMoved, stagedRowTags } from "../staged-draft.js";
import { splitInWords } from "../split-parts.js";

const PAGE_SIZE = 25;

type TemplateSortField =
  | "name"
  | "type"
  | "payee"
  | "amount"
  | "account"
  | "category"
  | "used"
  | "reminder";

/**
 * Which fields a mass edit offers.
 *
 * `name` is missing on purpose: names are unique per person, so one name across
 * many rows is a request that cannot be satisfied. So are the date and the
 * split: the parity register in `tests/mcp-parity.test.ts` says why for each.
 */
const BULK_FIELDS = [
  { key: "type", label: "Type" },
  { key: "payee", label: "Payee" },
  { key: "fromAccountId", label: "From account" },
  { key: "toAccountId", label: "To account" },
  { key: "amount", label: "Amount" },
  { key: "destinationAmount", label: "Amount received" },
  { key: "categoryId", label: "Category" },
  // Sent from the Category control, which takes a name nothing here answers to.
  { key: "categoryName", label: "Category" },
  { key: "description", label: "Description" },
  { key: "notes", label: "Notes" },
] as const;

type BulkField = (typeof BULK_FIELDS)[number]["key"];
const bulkFieldValues = <T,>(value: T) =>
  Object.fromEntries(BULK_FIELDS.map(({ key }) => [key, value])) as Record<BulkField, T>;
const noBulkActions = () => bulkFieldValues<BulkAction>("leave");
const emptyBulkValues = () => ({ ...bulkFieldValues(""), type: "withdrawal" });
const noBulkTags = () => ({ addTags: false, removeTags: false });
const emptyBulkTags = () => ({ addTags: tagChoice(), removeTags: tagChoice() });
type BulkAction = "leave" | "set" | "clear";

export const transactionTypeLabels: Record<string, string> = {
  deposit: "Deposit",
  withdrawal: "Withdrawal",
  transfer: "Transfer",
};

/** The account side each type reads, so the other is never asked for. */
const sideForType: Record<string, "fromAccountId" | "toAccountId" | "both"> = {
  deposit: "toAccountId",
  withdrawal: "fromAccountId",
  transfer: "both",
};

function accountAllowed(field: DraftAccountField, type: string) {
  const side = sideForType[type];
  return side === "both" || side === field;
}

/**
 * The two column labels a sort can key on, and the lookups behind them. They
 * take the lists they read rather than closing over them, because `filtered`
 * sorts by both: a closure built in the component body is a new function every
 * render, so the memo would have to name a dependency that always differs and
 * recompute every time, or name the data instead and leave a dependency array
 * nothing can check. Passed the list, the array says exactly what it recomputes
 * on and the linter can confirm it.
 */
const accountName = (accounts: Account[] | undefined, id: string | undefined) =>
  id ? accounts?.find((account) => account.id === id)?.name : undefined;

const categoryName = (categories: Category[] | undefined, id: string | undefined) =>
  id ? categories?.find((category) => category.id === id)?.name : undefined;

/**
 * What a template's category column says, whether it holds one category or a
 * split, or undefined for blank. A template's legs carry no amounts of their
 * own, so the first in a category is as good a name for the row as any and the
 * badge carries the rest. A transfer is filed under nothing, whatever an earlier
 * mass edit stored on it, and using the template leaves that out.
 */
function categoryLabel(categories: Category[] | undefined, { draft }: TransactionTemplate) {
  if (draft.type === "transfer") return undefined;
  const held = draft.legs?.length ? draft.legs.find((leg) => !leg.accountId) : draft;
  const name = categoryName(categories, held?.categoryId) ?? held?.categoryName;
  return name ?? (held?.categoryId ? "Unavailable" : undefined);
}

/** The frozen account a template or a recurrence would put an entry on, if one is. */
export function frozenAccountNamed(
  accounts: Account[] | undefined,
  draft: {
    type?: string;
    fromAccountId?: string;
    toAccountId?: string;
    legs?: readonly { accountId?: string | null }[];
  },
) {
  const named = [
    ...(["fromAccountId", "toAccountId"] as const)
      .filter((side) => !draft.type || accountAllowed(side, draft.type))
      .map((side) => draft[side]),
    ...(draft.legs ?? []).map((leg) => leg.accountId),
  ];
  return accounts?.find((account) => account.frozen && named.includes(account.id));
}

function accountLabel(accounts: Account[] | undefined, template: TransactionTemplate) {
  const { draft } = template;
  if (draft.type === "transfer" || (!draft.type && draft.fromAccountId && draft.toAccountId)) {
    const from = accountName(accounts, draft.fromAccountId);
    const to = accountName(accounts, draft.toAccountId);
    if (!draft.fromAccountId && !draft.toAccountId) return null;
    return `${from ?? "Unavailable"} → ${to ?? "Unavailable"}`;
  }
  const id =
    draft.type === "deposit" ? draft.toAccountId : (draft.fromAccountId ?? draft.toAccountId);
  if (!id) return null;
  return accountName(accounts, id) ?? "Unavailable";
}

/** Whether the search and the type filter leave a template in the list. */
const found = ({ name, draft }: TransactionTemplate, search: string, type: string) => {
  const term = search.trim().toLowerCase();
  return (
    (!type || draft.type === type) &&
    [name, draft.payee, draft.notes].some((value) => (value ?? "").toLowerCase().includes(term))
  );
};

export default function TemplatesPage() {
  const queryClient = useQueryClient();
  // So the used-count link can carry the date range to the detail page, the
  // way every other detail navigation in the app already does.
  const location = useLocation();
  const [search, setSearch] = useState("");
  const [typeFilter, setTypeFilter] = useState("");
  // Both of the controls on the bar, not just the search box.
  const { ways } = emptyScreen([
    { set: Boolean(search.trim()), clear: "clear the search" },
    { set: Boolean(typeFilter), clear: "clear the type filter" },
  ]);
  const [sort, setSort] = useState<SortState<TemplateSortField>>({
    field: "name",
    direction: "asc",
  });
  const [page, setPage] = useState(1);
  const [selection, setSelection] = useState<Record<string, number>>({});
  const [editing, setEditing] = useState<TransactionTemplate | null>(null);
  const [creating, setCreating] = useState(false);
  const [bulkEditing, setBulkEditing] = useState(false);
  // A value the panel refuses before sending, in the panel's own words.
  const [bulkProblem, setBulkProblem] = useState("");
  const [notice, setNotice] = useState<Notice | null>(null);
  const [actions, setActions] = useState(noBulkActions);
  const [values, setValues] = useState(emptyBulkValues);
  const [tagsEnabled, setTagsEnabled] = useState(noBulkTags);
  const [tagValues, setTagValues] = useState(emptyBulkTags);
  const { tags } = useTags();
  const notificationsAvailable = useNotificationsAvailable();
  const bulkTags = bulkTagPatch(tagsEnabled, tagValues, tags);
  const removal = useConfirm<TransactionTemplate>();
  const bulkRemoval = useConfirm<number>();

  const templates = useQuery({
    queryKey: ["transaction-templates"],
    queryFn: () => api<TransactionTemplate[]>("/api/v1/transaction-templates"),
  });
  const accounts = useQuery({
    queryKey: ["accounts"],
    queryFn: () => api<Account[]>("/api/v1/accounts"),
  });
  // The archived ones too: a template goes on naming a category that was put
  // away, and the column said "Unavailable" of one that is still here.
  const categories = useQuery({
    queryKey: ["categories", true],
    queryFn: () => api<Category[]>("/api/v1/categories?includeArchived=true"),
  });

  const currencyFor = (template: TransactionTemplate) => {
    const { draft } = template;
    const id =
      draft.type === "deposit" ? draft.toAccountId : (draft.fromAccountId ?? draft.toAccountId);
    // Null, not a guess: a template's account reference has no foreign key, so
    // the account can be gone, and formatting its amount as US dollars showed
    // a currency nobody chose.
    return accounts.data?.find((account) => account.id === id)?.currency ?? null;
  };

  const filtered = useMemo(() => {
    const rows = (templates.data ?? []).filter((template) => found(template, search, typeFilter));
    const key = (template: TransactionTemplate) => {
      switch (sort.field) {
        case "name":
          return template.name;
        case "type":
          return template.draft.type;
        case "payee":
          return template.draft.payee ?? null;
        case "account":
          return accountLabel(accounts.data, template);
        case "used":
          return template.totalTransactionCount ?? 0;
        case "reminder": {
          const { nextNotificationDate, time } = template.notification ?? {};
          return nextNotificationDate ? `${nextNotificationDate} ${time}` : null;
        }
        default:
          return categoryLabel(categories.data, template) ?? null;
      }
    };
    return [...rows].sort((left, right) => {
      // Amounts are stored exactly as typed, so comparing them as text puts
      // 1.45 above 1.5.
      const order =
        sort.field === "amount"
          ? left.draft.amount && right.draft.amount
            ? (sort.direction === "asc" ? 1 : -1) *
              compareMoney(left.draft.amount, right.draft.amount)
            : compareForSort(left.draft.amount ?? null, right.draft.amount ?? null, sort.direction)
          : compareForSort(key(left), key(right), sort.direction) ||
            // One that has already gone after every one still to come, and
            // before no reminder at all, whichever way the dates run.
            (sort.field === "reminder"
              ? Number(right.notification !== null) - Number(left.notification !== null)
              : 0);
      // Name breaks every tie, so a page of rows that match on the sorted
      // column keeps a stable order across renders.
      return order || left.name.localeCompare(right.name);
    });
  }, [templates.data, accounts.data, categories.data, search, typeFilter, sort]);

  const totalPages = Math.max(1, Math.ceil(filtered.length / PAGE_SIZE));
  const currentPage = Math.min(page, totalPages);
  const visible = filtered.slice((currentPage - 1) * PAGE_SIZE, currentPage * PAGE_SIZE);

  const selectedIds = Object.keys(selection);
  const selectedTemplates = (templates.data ?? []).filter((template) => template.id in selection);
  const pageSelected = visible.filter((template) => template.id in selection);
  const selectionItems = selectedIds.map((id) => ({
    id,
    expectedVersion: selection[id]!,
  }));

  const clearSelection = () => setSelection({});

  const toggleOne = (template: TransactionTemplate, checked: boolean) =>
    setSelection((current) => {
      const next = { ...current };
      if (checked) next[template.id] = template.version;
      else delete next[template.id];
      return next;
    });

  const togglePage = (checked: boolean) =>
    setSelection((current) => {
      const next = { ...current };
      for (const template of visible) {
        if (checked) next[template.id] = template.version;
        else delete next[template.id];
      }
      return next;
    });

  const selectAllMatching = () =>
    setSelection(Object.fromEntries(filtered.map((template) => [template.id, template.version])));

  // By what was sent, so one whose answer was lost is sent again as itself.
  const bulkKeys = useRef(new Map<string, string>());
  const keyFor = (request: object) => retainedIdempotencyKey(bulkKeys.current, request);

  const afterBulk = async (message: string) => {
    bulkKeys.current.clear();
    clearSelection();
    setBulkEditing(false);
    setNotice({ kind: "success", message });
    await queryClient.invalidateQueries({ queryKey: ["transaction-templates"] });
  };

  const bulkEdit = useMutation({
    mutationFn: (patch: TransactionTemplateBulkPatch) => {
      const request = { selection: { items: selectionItems }, patch };
      return api<{ changedCount: number }>(
        "/api/v1/transaction-templates/bulk-edit",
        json({ ...request, idempotencyKey: keyFor(request) }),
      );
    },
    onMutate: () => setNotice(null),
    onSuccess: (result) =>
      afterBulk(
        `${formatCount(result.changedCount)} template${result.changedCount === 1 ? "" : "s"} changed.`,
      ),
  });

  const bulkDelete = useMutation({
    mutationFn: () => {
      const request = { selection: { items: selectionItems } };
      return api<{ changedCount: number }>(
        "/api/v1/transaction-templates/bulk-delete",
        json({ ...request, idempotencyKey: keyFor(request) }),
      );
    },
    onMutate: () => setNotice(null),
    onSuccess: (result) =>
      afterBulk(
        `${formatCount(result.changedCount)} template${result.changedCount === 1 ? "" : "s"} deleted.`,
      ),
  });

  const deletion = useMutation({
    mutationFn: (template: TransactionTemplate) =>
      api(`/api/v1/transaction-templates/${template.id}`, {
        ...json({ expectedVersion: template.version }),
        method: "DELETE",
      }),
    // The row and the menu that deleted it go together, so focus fell to
    // `<body>` with nothing on screen saying the delete had happened
    // (`web.md` 13.3). The page's notice takes focus, as a bulk delete's does.
    // And it is cleared when the next press starts, because it is about the
    // last one: left up, it sat beside the next delete's refusal.
    onMutate: () => setNotice(null),
    onSuccess: async (_result, template) => {
      clearSelection();
      setNotice({ kind: "success", message: `Template “${template.name}” deleted.` });
      await queryClient.invalidateQueries({
        queryKey: ["transaction-templates"],
      });
    },
  });

  const templateSaved = (saved: TransactionTemplate, verb: SavedAs) => {
    for (const last of [bulkEdit, bulkDelete, deletion]) last.reset();
    tellSaved(setNotice, `Template “${saved.name}”`, verb, {
      shown: found(saved, search, typeFilter),
      show: () => {
        setSearch("");
        setTypeFilter("");
      },
    });
  };

  // The one currency every selected template's account shares, which is the
  // only one the mass edit's "New amount" can honestly name. A mixed selection
  // names none rather than guessing, the way a row with no account does.
  const selectedCurrencies = new Set(selectedTemplates.map((template) => currencyFor(template)));
  const selectionCurrency =
    selectedCurrencies.size === 1 ? ([...selectedCurrencies][0] ?? undefined) : undefined;
  /** What a selected template will hold once the choices above are applied. */
  const afterEdit = (template: TransactionTemplate, field: "type" | DraftAccountField) =>
    actions[field] === "leave"
      ? template.draft[field]
      : actions[field] === "set"
        ? values[field]
        : undefined;
  const selectedTypes = new Set(selectedTemplates.map((template) => afterEdit(template, "type")));
  const sideUnavailable = (field: DraftAccountField) =>
    [...selectedTypes].some((type) => type && !accountAllowed(field, type));
  // One received amount says one rate, so it is offered only where every
  // template moves money between the same two currencies.
  const currencyPairs = new Set(
    selectedTemplates.map((template) => {
      const [sent, received] = (["fromAccountId", "toAccountId"] as const).map(
        (side) =>
          accounts.data?.find((account) => account.id === afterEdit(template, side))?.currency,
      );
      return afterEdit(template, "type") === "transfer" && sent && received && sent !== received
        ? `${sent} ${received}`
        : "";
    }),
  );
  const [receivedPair = ""] = currencyPairs.size === 1 ? currencyPairs : [];
  const transfersSelected = selectedTypes.has("transfer");
  /** Why "Set to" is not offered for a field, or nothing where it is. */
  const cannotSet = (field: BulkField) => {
    if (field === "fromAccountId" && sideUnavailable(field)) {
      return "A deposit has no source account, so this cannot be set for everything selected.";
    }
    if (field === "toAccountId" && sideUnavailable(field)) {
      return "A withdrawal has no destination account, so this cannot be set for everything selected.";
    }
    if (field === "destinationAmount" && !receivedPair) {
      return "This can be set only when everything selected is a transfer between the same two currencies.";
    }
    if (field === "categoryId" && transfersSelected && selectedTypes.size === 1) {
      return "A transfer has no category, so there is nothing here to set one on.";
    }
    return undefined;
  };
  const actionFor = (field: BulkField): BulkAction =>
    actions[field] === "set" && cannotSet(field) ? "leave" : actions[field];

  const resetBulkForm = () => {
    setBulkProblem("");
    setTagsEnabled(noBulkTags());
    setTagValues(emptyBulkTags());
    setActions(noBulkActions());
    setValues(emptyBulkValues());
  };

  const setTargetType = (type: string) => {
    setValues((current) => ({ ...current, type }));
    setActions((current) => ({
      ...current,
      fromAccountId:
        current.fromAccountId === "set" && !accountAllowed("fromAccountId", type)
          ? "leave"
          : current.fromAccountId,
      toAccountId:
        current.toAccountId === "set" && !accountAllowed("toAccountId", type)
          ? "leave"
          : current.toAccountId,
    }));
  };

  const submitBulkEdit = (event: FormEvent) => {
    event.preventDefault();
    setBulkProblem("");
    if (bulkTags.blockedBecause) return;
    const patch: Record<string, unknown> = { ...bulkTags.patch };
    for (const field of BULK_FIELDS) {
      // The Category control's answer is an id where the name is one of this
      // ledger's, and the name where it is not. Clearing the id clears both.
      const byName =
        actionFor("categoryId") === "set" && !values.categoryId && values.categoryName.trim();
      if (field.key === "categoryName") {
        if (byName) patch[field.key] = byName;
        continue;
      }
      if (field.key === "categoryId" && byName) continue;
      const action = actionFor(field.key);
      if (action === "leave") continue;
      if (action === "clear") {
        patch[field.key] = null;
        continue;
      }
      // Trimmed, and refused here when nothing is left. Spaces get past
      // `required`, and the server refuses an empty value with a sentence
      // written for an agent — send null to clear — which names nothing on
      // this panel. Clear is the control that means it.
      const value = values[field.key].trim();
      if (!value) {
        setBulkProblem(
          `Enter the new ${field.label.toLowerCase()}, or choose Clear to leave it blank.`,
        );
        return;
      }
      patch[field.key] = value;
    }
    if (!Object.keys(patch).length) return;
    bulkEdit.mutate(patch as TransactionTemplateBulkPatch);
  };

  const anyChange =
    tagsEnabled.addTags ||
    tagsEnabled.removeTags ||
    BULK_FIELDS.some((field) => actionFor(field.key) !== "leave");
  /**
   * Split in two, because the two belong in different places and one of them
   * was blanking the list.
   *
   * `readError` is the list failing to load: it renders where the list would
   * have been, so the explanation sits in the hole rather than above controls
   * that still work. `actionError` is a refusal of something pressed, and it
   * renders beside the controls that caused it, above the bar.
   *
   * They were one `error` folding all five, which put a read failure above the
   * bar and — worse — made `error ? null` blank the whole list on a refused
   * delete. A delete that was turned down is not a reason to stop showing
   * somebody their templates.
   */
  const readError = templates.error ?? accounts.error ?? categories.error;
  const actionError = bulkDelete.error ?? deletion.error;

  return (
    <>
      <PageHeader
        eyebrow="Ledger"
        title="Templates"
        description="Saved starting points for a transaction you enter often."
        actions={
          <Button type="button" onClick={() => setCreating(true)}>
            <Plus size={16} /> New template
          </Button>
        }
      />

      {/* Named where it came from one row, and taking focus either way: the
          press came from a menu or a bar that has gone, and the confirmation
          before it has closed. */}
      {actionError ? (
        <Alert takeFocus>
          {deletion.error && deletion.variables
            ? `“${deletion.variables.name}” was not deleted. ${deletion.error.message}`
            : actionError.message}
        </Alert>
      ) : null}
      {notice ? <NoticeAlert notice={notice} /> : null}

      {/* Once for the list rather than on every badge: it is one fact about the
          deployment, and it makes every send time below it untrue. */}
      {notificationsAvailable === false &&
      templates.data?.some((template) => template.notification?.nextNotificationDate) ? (
        <Alert kind="info">
          This deployment has no mail server configured, so none of the reminders below will be sent
          until one is.
        </Alert>
      ) : null}

      {/* A bare control with an `aria-label`, not a `Field`. A filter takes
          effect on change: it has no error state, no required state, no submit
          and never appears in an error summary, so the label stacked above it
          bought nothing and made this control 20px taller than the search box
          beside it — which `align-items: center` then rendered as two boxes at
          different heights. Every other filter in the app is already bare. */}
      <div className="filter-bar">
        <SearchBox
          label="Search templates"
          placeholder="Search name, payee, or notes"
          value={search}
          onChange={(next) => {
            setSearch(next);
            setPage(1);
            clearSelection();
          }}
        />
        <Select
          aria-label="Filter by type"
          value={typeFilter}
          onChange={(event) => {
            setTypeFilter(event.target.value);
            setPage(1);
            clearSelection();
          }}
        >
          <option value="">All types</option>
          <option value="deposit">Deposits</option>
          <option value="withdrawal">Withdrawals</option>
          <option value="transfer">Transfers</option>
        </Select>
      </div>

      {selectedIds.length ? (
        <SelectionBar
          summary={`${formatCount(selectedIds.length)} template${
            selectedIds.length === 1 ? "" : "s"
          } selected`}
        >
          {selectedIds.length < filtered.length ? (
            <Button type="button" variant="secondary" onClick={selectAllMatching}>
              {`Select all ${formatCount(filtered.length)} matching`}
            </Button>
          ) : null}
          <Button
            type="button"
            variant="secondary"
            onClick={() => {
              resetBulkForm();
              setBulkEditing(true);
            }}
          >
            <Pencil size={16} /> Edit selected
          </Button>
          <Button
            type="button"
            variant="danger"
            onClick={() => bulkRemoval.ask(selectedIds.length, () => bulkDelete.mutate())}
          >
            <Trash2 size={16} /> Delete selected
          </Button>
          <Button type="button" variant="ghost" onClick={clearSelection}>
            Clear selection
          </Button>
        </SelectionBar>
      ) : null}

      {/* The error takes the list's slot rather than stacking above it. An
          errored query is not pending, so it fell through to the empty state
          and the page said "No templates yet" over an alert explaining that it
          could not tell — 12.1's four states collapsed into three and a banner.
          The Alert above already carries the message. */}
      {readError ? (
        <Alert>{readError.message}</Alert>
      ) : templates.isPending || accounts.isPending || categories.isPending ? (
        <Skeleton height={120} label="Loading templates…" />
      ) : filtered.length === 0 ? (
        <EmptyState
          level={2}
          icon={LayoutTemplate}
          title={templates.data?.length ? "No templates match" : "No templates yet"}
          body={
            templates.data?.length
              ? // The Type select empties this list as readily as the search
                // box does, and blaming the search to somebody who typed
                // nothing sends them to the wrong control.
                waysOut(ways)
              : "A template fills in an entry you make often, so only what changed is left to type. Make one here, or open the menu on any transaction and choose “Save as template”."
          }
          guide={templates.data?.length ? undefined : "track-your-spending"}
        />
      ) : (
        <div className="table-card">
          <div className="table-wrap" tabIndex={0} role="region" aria-label="Transaction templates">
            <table className="data-table">
              <caption className="sr-only">Transaction templates</caption>
              <thead>
                <tr>
                  <th scope="col" className="checkbox-cell">
                    <SelectionCheckbox
                      aria-label="Select all templates on this page"
                      data-selection-home
                      checked={visible.length > 0 && pageSelected.length === visible.length}
                      indeterminate={
                        pageSelected.length > 0 && pageSelected.length < visible.length
                      }
                      onChange={(event) => togglePage(event.target.checked)}
                    />
                  </th>
                  <SortableHeader field="name" label="Name" sort={sort} onSort={setSort} />
                  <SortableHeader field="type" label="Type" sort={sort} onSort={setSort} />
                  <SortableHeader field="payee" label="Payee" sort={sort} onSort={setSort} />
                  <SortableHeader field="account" label="Account" sort={sort} onSort={setSort} />
                  <SortableHeader field="category" label="Category" sort={sort} onSort={setSort} />
                  <SortableHeader
                    field="amount"
                    label="Amount"
                    lean="descending"
                    className="align-right"
                    sort={sort}
                    onSort={setSort}
                  />
                  <SortableHeader
                    field="used"
                    label="Used"
                    lean="descending"
                    className="align-right"
                    sort={sort}
                    onSort={setSort}
                  />
                  <SortableHeader field="reminder" label="Reminder" sort={sort} onSort={setSort} />
                  <th scope="col">
                    <span className="sr-only">Actions</span>
                  </th>
                </tr>
              </thead>
              <tbody>
                {visible.map((template) => {
                  const account = accountLabel(accounts.data, template);
                  const category = categoryLabel(categories.data, template);
                  const parts = splitInWords(
                    stagedMovedParts(template.draft, accounts.data ?? [], (id) =>
                      categoryName(categories.data, id),
                    ),
                    currencyFor(template),
                  );
                  const uses = template.totalTransactionCount ?? 0;
                  return (
                    <tr key={template.id}>
                      <td className="checkbox-cell">
                        <SelectionCheckbox
                          aria-label={`Select ${template.name}`}
                          checked={template.id in selection}
                          onChange={(event) => toggleOne(template, event.target.checked)}
                        />
                      </td>
                      <th scope="row">
                        <strong>{template.name}</strong>
                        <EntryMarks
                          payee={template.name}
                          tags={shownDraftTags(stagedRowTags(template.draft), tags)}
                        />
                      </th>
                      <td>
                        {template.draft.type ? (
                          transactionTypeLabels[template.draft.type]
                        ) : (
                          <span className="template-blank">blank</span>
                        )}
                      </td>
                      <td>
                        {template.draft.payee ?? <span className="template-blank">blank</span>}
                      </td>
                      <td>
                        {account ? (
                          <div className="cell-with-badge">
                            <span>{account}</span>
                            {frozenAccountNamed(accounts.data, template.draft) ? (
                              <Badge tone="amber">Frozen</Badge>
                            ) : null}
                          </div>
                        ) : (
                          <span className="template-blank">blank</span>
                        )}
                      </td>
                      <td>
                        {template.draft.legs?.length ? (
                          <div className="cell-with-badge">
                            {category ? (
                              <span>{category}</span>
                            ) : stagedOnlyMoved(template.draft) ? null : (
                              <span className="template-blank">blank</span>
                            )}
                            <Badge tone="blue">
                              Split · {formatCount(template.draft.legs.length)}
                            </Badge>
                          </div>
                        ) : (
                          (category ?? <span className="template-blank">blank</span>)
                        )}
                        {parts ? <small className="table-subtitle">{parts}</small> : null}
                      </td>
                      <td
                        className={`align-right money ${movementSign(template.draft.type).className}`}
                      >
                        {template.draft.amount ? (
                          // The bare number when the account is gone: a
                          // currency symbol nobody chose is a claim.
                          signedMoney(
                            movementSign(template.draft.type).sign,
                            template.draft.amount,
                            currencyFor(template),
                          )
                        ) : (
                          <span className="template-blank">blank</span>
                        )}
                      </td>
                      <td className="align-right" data-label="Used">
                        {/* This link's whole text is an all-time count, so
                            11.7 applies to it as plainly as it does to the
                            post-import review link: it has to open on the rows
                            it counted. Forwarding `location.search` was the
                            fix recorded as made and it pins nothing, because
                            this page mounts no `DateRangeBar` and so has no
                            `preset` in its URL to forward — the detail page
                            then reads the missing param as this-month and a
                            link saying 40 opens a list of none. */}
                        <Link
                          to={{
                            pathname: `/templates/${template.id}`,
                            search: allTimeSearch(location.search),
                          }}
                          aria-label={`${formatCount(uses)} transaction${uses === 1 ? "" : "s"} from ${template.name}`}
                        >
                          {formatCount(uses)}
                        </Link>
                        {template.stagedTransactionCount ? (
                          <span className="table-subtitle">
                            {`${formatCount(template.transactionCount ?? 0)} committed · ${formatCount(template.stagedTransactionCount)} staged`}
                          </span>
                        ) : null}
                      </td>
                      <td data-label="Reminder">
                        {template.notification ? (
                          <div className="cell-with-badge">
                            <Badge tone={template.notification.repeats ? "blue" : undefined}>
                              {template.notification.repeats ? "Repeating" : "Once"}
                            </Badge>
                            <span className="table-subtitle nowrap">
                              {template.notification.nextNotificationDate
                                ? `${formatDate(template.notification.nextNotificationDate)} at ${formatTime(template.notification.time)}`
                                : template.notification.repeats
                                  ? // A repeating rule owing nothing is not a
                                    // rule that has finished: every occurrence
                                    // it would have is one its policies skip.
                                    "never — every date is skipped"
                                  : "sent"}
                            </span>
                          </div>
                        ) : (
                          <span className="template-blank">none</span>
                        )}
                      </td>
                      <td className="row-actions">
                        <RowMenu label={`Actions for ${template.name}`}>
                          <button type="button" onClick={() => setEditing(template)}>
                            <Pencil size={15} /> Edit
                          </button>
                          <button
                            type="button"
                            className="danger"
                            onClick={() => removal.ask(template, () => deletion.mutate(template))}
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
            itemLabel={{ one: "template", many: "templates" }}
          />
        </div>
      )}

      <Modal
        open={creating}
        title="New template"
        description="Anything you leave blank is not saved, and you fill it in when you use the template."
        onClose={() => setCreating(false)}
      >
        {creating ? (
          <TemplateForm
            accounts={accounts.data ?? []}
            categories={categories.data ?? []}
            initialDraft={{ type: "withdrawal" }}
            onSaved={(saved) => templateSaved(saved, "added")}
            onDone={() => setCreating(false)}
          />
        ) : null}
      </Modal>

      <Modal
        open={editing !== null}
        title="Edit template"
        description="Anything you leave blank is not saved, and you fill it in when you use the template."
        onClose={() => setEditing(null)}
      >
        {editing ? (
          <TemplateForm
            accounts={accounts.data ?? []}
            categories={categories.data ?? []}
            template={editing}
            onSaved={(saved) => templateSaved(saved, "saved")}
            onDone={() => {
              setEditing(null);
              clearSelection();
            }}
          />
        ) : null}
      </Modal>

      <Modal
        open={bulkEditing}
        title={`Edit ${formatCount(selectedIds.length)} template${selectedIds.length === 1 ? "" : "s"}`}
        description="A field left alone keeps what each template already holds."
        onClose={() => setBulkEditing(false)}
        footer={
          <>
            <Button type="button" variant="ghost" onClick={() => setBulkEditing(false)}>
              Cancel
            </Button>
            <Button
              type="submit"
              form="template-bulk-edit-form"
              disabled={!anyChange || Boolean(bulkTags.blockedBecause)}
              loading={bulkEdit.isPending}
              disabledReason={bulkTags.blockedBecause ?? "Change at least one field above."}
            >
              Apply changes
            </Button>
          </>
        }
      >
        <form id="template-bulk-edit-form" className="bulk-edit-form" onSubmit={submitBulkEdit}>
          {bulkProblem ? <Alert takeFocus>{bulkProblem}</Alert> : null}
          {bulkEdit.error ? <Alert takeFocus>{bulkEdit.error.message}</Alert> : null}
          <div className="bulk-edit-fields">
            {BULK_FIELDS.filter(({ key }) => key !== "categoryName").map((field) => {
              const action = actionFor(field.key);
              const isAccount = field.key === "fromAccountId" || field.key === "toAccountId";
              const blocked = cannotSet(field.key);
              return (
                <div
                  key={field.key}
                  className={action === "leave" ? "bulk-edit-field" : "bulk-edit-field enabled"}
                >
                  {/* The reason "Set to" is dead goes in the field's hint, so the
                      select points at it. It was a `Note` after the field,
                      beside a control that never said why it offered less. */}
                  <Field
                    label={field.label}
                    hint={
                      blocked ??
                      (field.key === "categoryId" && transfersSelected
                        ? "A transfer has no category, so the transfers selected are left as they are."
                        : undefined)
                    }
                  >
                    <Select
                      className="bulk-edit-action"
                      value={action}
                      onChange={(event) => {
                        const next = event.target.value as BulkAction;
                        if (field.key === "type" && next === "set") {
                          setTargetType(values.type);
                        }
                        setActions((current) => ({
                          ...current,
                          [field.key]: next,
                        }));
                      }}
                    >
                      <option value="leave">Leave alone</option>
                      <option value="set" disabled={Boolean(blocked)}>
                        Set to
                      </option>
                      <option value="clear">Clear so it is filled in on use</option>
                    </Select>
                  </Field>
                  {field.key === "type" ? (
                    <Select
                      aria-label="New type"
                      value={values.type}
                      disabled={action !== "set"}
                      onChange={(event) => setTargetType(event.target.value)}
                    >
                      <option value="withdrawal">Withdrawal</option>
                      <option value="deposit">Deposit</option>
                      <option value="transfer">Transfer</option>
                    </Select>
                  ) : isAccount ? (
                    <Select
                      aria-label={`New ${field.label.toLowerCase()}`}
                      value={values[field.key]}
                      disabled={action !== "set"}
                      required={action === "set"}
                      onChange={(event) =>
                        setValues((current) => ({
                          ...current,
                          [field.key]: event.target.value,
                        }))
                      }
                    >
                      <option value="">Choose an account</option>
                      {/* The ones the template form offers: an entry made
                          from a template on a frozen account is refused. */}
                      {accounts.data
                        ?.filter((account) => !account.archivedAt && !account.frozen)
                        .map((account) => (
                          <option key={account.id} value={account.id}>
                            {account.name}
                          </option>
                        ))}
                    </Select>
                  ) : field.key === "categoryId" ? (
                    <CategoryPicker
                      ariaLabel="New category"
                      addedBy="templates"
                      categories={categories.data ?? []}
                      categoryId={values.categoryId}
                      categoryName={values.categoryName}
                      disabled={action !== "set"}
                      onChange={(categoryId, categoryName) =>
                        setValues((current) => ({ ...current, categoryId, categoryName }))
                      }
                    />
                  ) : field.key === "notes" ? (
                    <Textarea
                      aria-label="New notes"
                      rows={3}
                      value={values.notes}
                      disabled={action !== "set"}
                      required={action === "set"}
                      onChange={(event) =>
                        setValues((current) => ({ ...current, notes: event.target.value }))
                      }
                    />
                  ) : field.key === "amount" || field.key === "destinationAmount" ? (
                    <MoneyInput
                      aria-label={moneyLabel(
                        `New ${field.label.toLowerCase()}`,
                        field.key === "amount" ? selectionCurrency : receivedPair.split(" ")[1],
                      )}
                      value={values[field.key]}
                      disabled={action !== "set"}
                      required={action === "set"}
                      onChange={(next) =>
                        setValues((current) => ({ ...current, [field.key]: next }))
                      }
                    />
                  ) : (
                    <Input
                      aria-label={`New ${field.label.toLowerCase()}`}
                      value={values[field.key]}
                      disabled={action !== "set"}
                      required={action === "set"}
                      onChange={(event) =>
                        setValues((current) => ({
                          ...current,
                          [field.key]: event.target.value,
                        }))
                      }
                    />
                  )}
                </div>
              );
            })}
            <BulkEditTagFields
              values={tagValues}
              enabled={tagsEnabled}
              onEnabled={(field, on) => setTagsEnabled((current) => ({ ...current, [field]: on }))}
              onValue={(patch) => setTagValues((current) => ({ ...current, ...patch }))}
            />
          </div>
        </form>
      </Modal>

      <ConfirmDialog
        open={removal.open}
        confirmLabel="Delete template"
        title="Delete this template?"
        description={
          removal.value
            ? `“${removal.value.name}” is removed. Transactions already made from it are untouched.`
            : undefined
        }
        onCancel={removal.cancel}
        onConfirm={removal.confirm}
      />

      <ConfirmDialog
        open={bulkRemoval.open}
        confirmLabel="Delete templates"
        title={`Delete ${formatCount(bulkRemoval.value ?? 0)} template${bulkRemoval.value === 1 ? "" : "s"}?`}
        description="They are removed together. Transactions already made from them are untouched."
        onCancel={bulkRemoval.cancel}
        onConfirm={bulkRemoval.confirm}
      />
    </>
  );
}
