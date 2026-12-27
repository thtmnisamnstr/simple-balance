import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  ArrowDownLeft,
  ArrowLeftRight,
  ArrowUpRight,
  Copy,
  Download,
  History,
  LayoutTemplate,
  Pencil,
  Plus,
  Repeat,
  RotateCcw,
  Trash2,
  Unlink,
} from "lucide-react";
import { type FormEvent, useCallback, useEffect, useId, useState, useRef } from "react";
import { ActivityList } from "./ActivityList.js";
import {
  Link,
  payeeDetailSearch,
  useLocation,
  withoutLedgerText,
  withoutListFilters,
} from "./router.js";
import { UndoJoin } from "./TransferJoin.js";
import {
  api,
  ApiClientError,
  changedSinceRead,
  leftRowsOut,
  download,
  json,
  queryString,
  type Account,
  type Category,
  type PaginatedPage,
  type SavedFilter,
  type StagedTransaction,
  type Transaction,
  type TransactionBulkEditFilter,
  type TransactionBulkEditPatch,
  type TransactionBulkEditResult,
  type TransactionBulkEditSelection,
  type TransactionBulkSelectionPreview,
  writeDidNotHappen,
} from "./api.js";
import {
  Alert,
  Badge,
  BulkEditToggle,
  Button,
  ConfirmDialog,
  DateRangeBar,
  EmptyState,
  Modal,
  NoCategory,
  PageHeader,
  Pagination,
  ReadFailures,
  RowMenu,
  SearchBox,
  Select,
  SelectionBar,
  SelectionCheckbox,
  formatCount,
  iconName,
  Skeleton,
  SortableHeader,
  type SortState,
  TransferCategory,
  useConfirm,
} from "./components.js";
import {
  compareMoney,
  FIGURES,
  formatDate,
  formatMoney,
  movementSign,
  signedMoney,
  sumMoney,
} from "./money.js";
import {
  draftForTransactionForm,
  stagedCategoryLabel,
  stagedMovedOn,
  stagedMovedParts,
  stagedOnlyMoved,
  recurrenceShapeFromDraft,
  stagedRowTags,
  stagedStrings,
  summarizeStagedDraft,
  templateDraftFromDraft,
} from "./staged-draft.js";
import { movedOn, movedParts, splitInWords } from "./split-parts.js";
import type { EntryType, TransactionSortField, TransactionType } from "../shared/domain.js";
import { emptyScreen, waysOut, noAccountReason } from "./list-filters.js";
import { useFreeze } from "./writable-accounts.js";
import { listNarrowingQuery, typeNamed, useNarrowing } from "./narrowing.js";
import {
  NoticeAlert,
  outsideRange,
  rowName,
  savedElsewhereNotice,
  savedNotice,
  savedRecurrenceNotice,
  savedTemplateNotice,
  type Notice,
} from "./notice.js";
import { savedRange } from "./saved-view.js";
import { OpenedFilterNotes, SavedFilters, type useOpenedFilter } from "./SavedFilters.js";
import { AccountFilter, TagFilter, UncategorizedOnly } from "./SetFilter.js";
import { useMonthStarts } from "./month-starts.js";
import { useTimezone, useToday } from "./timezone.js";

/**
 * The share a split is named by in a list: its biggest one, or on a category's
 * own page the one filed there, because the amount beside it is that one's.
 * Never one in an account, which is said in words beside it. None is left where
 * all of them are, and such an entry is not uncategorized.
 */
function namingLeg(legs: Transaction["legs"], fixedCategoryId?: string) {
  const bySize = legs
    .filter((leg) => !leg.accountId)
    .sort((left, right) => compareMoney(right.amount, left.amount));
  return bySize.find((leg) => leg.categoryId === fixedCategoryId) ?? bySize[0];
}
import { useDebounced } from "./debounce.js";
import { normalizeHumanName } from "../shared/names.js";
import {
  type AccountDates,
  accountDatesIn,
  agreedAccountsSentence,
  agreedBalanceChanges,
  agreedBalancesAmong,
  agreedBalanceSentence,
  movementsOf,
} from "../shared/reconciliation.js";
import {
  BulkEditDateField,
  BulkEditDescriptionField,
  BulkEditNotesField,
  BulkEditPayeeField,
  BulkEditTagFields,
  bulkEditFields,
  bulkTagPatch,
  emptyBulkEditEnabled,
  emptyBulkEditValues,
  type BulkEditField,
  type BulkEditValues,
} from "./bulk-edit.js";
import { useDateRange } from "./date-range.js";
import { everyTag, shownDraftTags } from "./tag-choice.js";
import { EntryMarks, useTags } from "./tags.js";
import {
  RecurrenceForm,
  TemplateForm,
  TransactionForm,
  AgreedBalanceWarning,
  draftFromTransaction,
  usePayeeSuggestions,
  type SavedEntry,
} from "./forms.js";
import { retainedIdempotencyKey } from "./idempotency.js";

const typeMeta = {
  deposit: { label: "Deposit", icon: ArrowDownLeft },
  withdrawal: { label: "Withdrawal", icon: ArrowUpRight },
  transfer: { label: "Transfer", icon: ArrowLeftRight },
};

/**
 * The accounts named by each row this page has shown under the current filter
 * and then taken off screen, by row id. Kept inside the selection so that
 * every reset of one is a reset of the other.
 *
 * A selection outlives the page it was made on. `versions` goes on naming a
 * row after Next page has taken it away, and a filter selection goes on
 * holding every row it showed and did not exclude, so a check that read only
 * the rows on screen forgot a frozen one the moment the page turned and
 * offered a mass edit the server then refused whole. Rows seen and not ticked
 * are kept too, because "Select all matching" takes them in afterward.
 *
 * Written when a page is turned or the list reordered, the two handlers that
 * take rows away, and not on each tick: a ticked row is on screen, where the
 * check reads it directly, until one of those two moves it. A re-read that
 * pushes a ticked row onto another page is the one way out that neither sees,
 * and that is left to the server's refusal. Account ids rather than the
 * answer, because whether an account is frozen is read off the accounts list
 * at every render, and that can change while the row stays selected.
 *
 * With each account, the days the row moves money on it, which is what says
 * whether a mass change reaches a balance somebody agreed. A deleted row moves
 * none, and a change to it is still a change to its accounts.
 */
type RowAccounts = Readonly<Record<string, readonly (AccountDates & { counts: boolean })[]>>;

type SelectionState =
  | { mode: "ids"; versions: Record<string, number>; rowAccounts: RowAccounts }
  | { mode: "filter"; excludedIds: Set<string>; rowAccounts: RowAccounts };

const accountsOfRows = (rows: readonly Transaction[]): RowAccounts =>
  Object.fromEntries(
    rows.map((row) => [
      row.id,
      accountDatesIn([draftFromTransaction(row)], row.countedIn ?? []).map((on) => ({
        ...on,
        counts: !row.deletedAt,
      })),
    ]),
  );

type BulkEditRequest = {
  selection: TransactionBulkEditSelection;
  patch: TransactionBulkEditPatch;
  idempotencyKey: string;
  allowDuplicates: boolean;
  dryRun: false;
};

/** The order a saved filter keeps, or the one every list opens in. */
const sortSavedIn = (filters?: SavedFilter["filters"]): SortState<TransactionSortField> => ({
  field: filters?.sort ?? "date",
  direction: filters?.direction ?? "desc",
});

const emptySelection = (): SelectionState => ({ mode: "ids", versions: {}, rowAccounts: {} });

/** The two rows a duplicate refusal is about, so that one can be told from the other. */
function AlikeRows({ error }: { error: ApiClientError }) {
  const { rows } = (error.details ?? {}) as { rows?: Partial<AlikeRow>[] };
  if (!rows?.length) return null;
  return (
    <ul>
      {rows.map((row, index) => (
        <li key={`${row.id}-${index}`}>
          {rowName(
            row.payee ?? "",
            row.date ?? null,
            row.amount && row.currency ? formatMoney(row.amount, row.currency) : "",
          )}
        </li>
      ))}
    </ul>
  );
}

type AlikeRow = { id: string; date: string; payee: string; amount: string; currency: string };

export function TransactionBrowser({
  heading,
  fixedAccountId,
  fixedCategoryId,
  fixedTemplateId,
  fixedPayee,
  fixedTagId,
  initialType,
  allowCreate = true,
  createRefusal,
  showDateRange = true,
  includeStaged = false,
  opened,
}: {
  /**
   * The heading this browser sits under, because the browser owns the two
   * buttons that belong beside it.
   *
   * They used to be a row of their own, hoisted into the header band by a
   * `margin-top: -48px` — with a second hand-tuned `-42px` for the detail
   * pages. A negative margin is a guess at one particular header height, and it
   * stopped being true the moment a description wrapped. Handing the heading
   * down instead means the buttons are laid out by whatever renders it, the
   * same slot every other page's actions use.
   *
   * Export needs the filter state to build its href, and that state lives here,
   * which is why the heading comes down rather than the buttons going up.
   */
  heading:
    | { kind: "page"; eyebrow: string; title: string; description: string }
    | {
        kind: "section";
        title: string;
        description: string;
      };
  fixedAccountId?: string;
  fixedCategoryId?: string;
  fixedTemplateId?: string;
  fixedPayee?: string;
  fixedTagId?: string;
  initialType?: TransactionType;
  allowCreate?: boolean;
  /**
   * Why the page's own subject refuses a new entry, when `allowCreate` is
   * false because of it: an archived account or category, whose way back is
   * Restore on its own list. The empty register says it where it would
   * otherwise say "add a deposit … or import a CSV", which is the write the
   * page has just withheld. A frozen account needs none passed: this browser
   * holds the entitlement and the account, and says the server's own sentence.
   */
  createRefusal?: string;
  showDateRange?: boolean;
  /**
   * Also list the staged rows that reference this category or payee. They are
   * shown for context only: staged rows post nothing, so they are never
   * selectable for a committed bulk edit.
   */
  includeStaged?: boolean;
  /**
   * The saved filters this list opens and is saved as, on the page that is the
   * whole ledger. A list about one category or payee has none: a filter opened
   * there would have to say what became of the page's own subject.
   */
  opened?: ReturnType<typeof useOpenedFilter>;
}) {
  const range = useDateRange();
  const { start, end } = range;
  const location = useLocation();
  const [editing, setEditing] = useState<Transaction | "new" | null>(null);
  const [cloning, setCloning] = useState<Transaction | null>(null);
  const [savingTemplate, setSavingTemplate] = useState<Transaction | null>(null);
  const [savingRecurrence, setSavingRecurrence] = useState<Transaction | null>(null);
  const [history, setHistory] = useState<Transaction | null>(null);
  const opens = opened?.filter?.filters;
  const [search, setSearch] = useState(opens?.search ?? "");
  const narrowing = useNarrowing();
  const { type } = narrowing;
  // Nothing on a category's own page has no category, but for the splits, whose
  // unfiled part is not what that page is about.
  const uncategorized = !fixedCategoryId && narrowing.uncategorized;
  // The page's own account or tag is its subject and the address may still carry
  // the set a report was narrowed to, so on such a page the set is not read.
  const accountIds = fixedAccountId ? [] : narrowing.accountIds;
  const tagIds = fixedTagId ? [fixedTagId] : narrowing.tagIds;
  // Whose side a transfer is shown from. Narrowed to one account, the list is
  // that account's as much as its own page is, and is put in order by the same
  // figures (`shownAmount` in the transactions service).
  const viewedAccountId = fixedAccountId ?? (accountIds.length === 1 ? accountIds[0] : undefined);
  const [showDeleted, setShowDeleted] = useState(opens?.includeDeleted ?? false);
  const [selection, setSelection] = useState<SelectionState>(emptySelection);
  const [bulkEditing, setBulkEditing] = useState(false);
  const [bulkEnabled, setBulkEnabled] = useState(emptyBulkEditEnabled);
  const [bulkValues, setBulkValues] = useState(emptyBulkEditValues);
  const setBulkFieldEnabled = (field: BulkEditField, on: boolean) =>
    setBulkEnabled((current) => ({ ...current, [field]: on }));
  const setBulkFieldValues = (patch: Partial<BulkEditValues>) =>
    setBulkValues((current) => ({ ...current, ...patch }));
  // By what was sent, so a bulk write that stopped part-way is finished under
  // the key it began with, and one whose rows were read again since has its own.
  const bulkKeys = useRef(new Map<string, string>());
  const [bulkNotice, setBulkNotice] = useState<Notice | null>(null);
  // Apart from the one above, which goes whenever the list is narrowed some
  // other way. Opening, leaving or deleting a saved filter narrows it some other
  // way, so in there "deleted" was gone a moment after it was said.
  const [filterNotice, setFilterNotice] = useState<Notice | null>(null);
  // Which of the three requests with a refusal of their own above the list was
  // the last thing pressed. A refusal stays in its mutation until that one runs
  // again, so without this it stood beside the outcome of whatever came next.
  const [pressed, setPressed] = useState<"export" | "row" | "bulk-delete" | null>(null);
  /** The start of any press: what the last one said is about the last one. */
  const startPress = (press: typeof pressed = null) => {
    setPressed(press);
    setBulkNotice(null);
    setFilterNotice(null);
  };
  const payeeListId = useId();
  const queryClient = useQueryClient();
  const today = useToday(useTimezone());
  const monthStarts = useMonthStarts();
  const settledSearch = useDebounced(search);
  const params = {
    start,
    end,
    search: settledSearch || undefined,
    type: type || undefined,
    accountId: fixedAccountId || undefined,
    ...listNarrowingQuery({ accountIds, tagIds }),
    categoryId: fixedCategoryId || undefined,
    uncategorized: uncategorized ? "true" : undefined,
    templateId: fixedTemplateId || undefined,
    payee: fixedPayee || undefined,
    includeDeleted: showDeleted ? "true" : undefined,
  };
  // What this view is narrowed BY, which is never what it is ABOUT. The four
  // `fixed*` props are the page's subject — a category page is a category page
  // — so they are not passed here at all, and `list-filters.ts` carries the
  // argument. The account and tag filters are the same case one level down:
  // neither is rendered when the page fixes one.
  const byAccount = accountIds.length > 0;
  const byTag = !fixedTagId && tagIds.length > 0;
  const { narrowed, ways } = emptyScreen([
    { set: Boolean(settledSearch), clear: "clear the search" },
    { set: Boolean(type), clear: "clear the type filter" },
    { set: byAccount, clear: "clear the account filter" },
    { set: byTag, clear: "clear the tag filter" },
    { set: uncategorized, clear: "turn off Uncategorized only" },
    // The fourth control on the bar, and it was the one left out. Deleting
    // voids an entry by posting its reversal rather than removing the row, so
    // "Show deleted" is hiding rows that are still there — and it ships off,
    // which makes it `fromTheStart` for the same reason the archived toggles
    // are: the page cannot tell an empty ledger from one whose every entry is
    // deleted, so it says "in this view" with what to add and this toggle both
    // named, rather than "match this view" with the toggle alone. "Any",
    // because on a new ledger there is nothing deleted to look at. Without it,
    // somebody who had deleted everything matching this view was told they had
    // never had anything, with the one checkbox that would show their rows
    // unnamed.
    {
      set: !showDeleted,
      clear: "turn on Show deleted to include any deleted entries",
      fromTheStart: true,
    },
  ]);
  const bulkFilter: TransactionBulkEditFilter = {
    ...(start ? { start } : {}),
    ...(end ? { end } : {}),
    ...(settledSearch ? { search: settledSearch } : {}),
    ...(type ? { type } : {}),
    ...(fixedAccountId ? { accountId: fixedAccountId } : {}),
    // The two names for the reason `listNarrowingQuery` has.
    ...(accountIds.length === 1
      ? { accountId: accountIds[0]! }
      : accountIds.length
        ? { accountIds }
        : {}),
    ...(tagIds.length ? { tagIds } : {}),
    ...(fixedCategoryId ? { categoryId: fixedCategoryId } : {}),
    ...(uncategorized ? { uncategorized } : {}),
    ...(fixedTemplateId ? { templateId: fixedTemplateId } : {}),
    ...(fixedPayee ? { payee: fixedPayee } : {}),
    includeDeleted: showDeleted,
  };
  const selectionConstraintKey = JSON.stringify(bulkFilter);
  const [page, setPage] = useState(1);
  const deletion = useConfirm<number>();
  const rowDeletion = useConfirm<Transaction>();
  const rowRestoring = useConfirm<Transaction>();
  const [undoing, setUndoing] = useState<string | null>(null);
  const [sort, setSort] = useState<SortState<TransactionSortField>>(sortSavedIn(opens));
  // Opening another filter without leaving the page puts every control where
  // that one keeps it, and closing one puts them all back. Done while
  // rendering, so nothing is drawn with the last one's controls.
  const [openedId, setOpenedId] = useState(opened?.filter?.id);
  if (opened?.filter?.id !== openedId) {
    setOpenedId(opened?.filter?.id);
    setSearch(opens?.search ?? "");
    setShowDeleted(opens?.includeDeleted ?? false);
    setSort(sortSavedIn(opens));
  }
  const transactions = useQuery({
    queryKey: ["transactions", params, page, sort],
    queryFn: () =>
      api<PaginatedPage<Transaction>>(
        `/api/v1/transactions?${queryString({
          ...params,
          page: String(page),
          sort: sort.field,
          direction: sort.direction,
        })}`,
      ),
    placeholderData: (previous) => previous,
  });
  // The rows waiting above the committed ones. Narrowed by everything the list
  // below is narrowed by, because the two are read as one list: a type filter or
  // a search that moved the committed rows and left these standing showed rows
  // the page had just been told to exclude. `includeDeleted` is the exception,
  // having no meaning for a row that was never posted.
  const stagedParams = {
    categoryId: fixedCategoryId,
    uncategorized: uncategorized ? "true" : undefined,
    templateId: fixedTemplateId,
    payee: fixedPayee,
    accountId: fixedAccountId || undefined,
    ...listNarrowingQuery({ accountIds, tagIds }),
    type: type || undefined,
    search: settledSearch || undefined,
    start,
    end,
    // In the order the committed rows are in, which every column of theirs has
    // here too: the header above both says so.
    sort: sort.field,
    direction: sort.direction,
  };
  const staged = useQuery({
    queryKey: ["staged", "for-browser", stagedParams],
    queryFn: () =>
      api<PaginatedPage<StagedTransaction>>(
        `/api/v1/staged-transactions?${queryString({
          ...stagedParams,
          limit: "100",
        })}`,
      ),
    placeholderData: (previous) => previous,
    enabled:
      includeStaged && Boolean(fixedCategoryId || fixedTemplateId || fixedPayee || fixedTagId),
  });
  const accounts = useQuery({
    queryKey: ["accounts"],
    queryFn: () => api<Account[]>("/api/v1/accounts"),
  });
  // An entry on an archived account can still be corrected and deleted. Without
  // that account the form opened with none chosen, so the only entry it would
  // save was one moved somewhere else, and nothing said what a change did to a
  // balance agreed there.
  const withArchived = useQuery({
    queryKey: ["accounts", "including-archived"],
    queryFn: () => api<Account[]>("/api/v1/accounts?includeArchived=true"),
  });
  const everyAccount = withArchived.data ?? accounts.data ?? [];
  const categories = useQuery({
    queryKey: ["categories", true],
    queryFn: () => api<Category[]>("/api/v1/categories?includeArchived=true"),
  });
  const payeeSuggestions = usePayeeSuggestions(bulkValues.payee, bulkEditing && bulkEnabled.payee);
  const filterExcludedIds = selection.mode === "filter" ? [...selection.excludedIds].sort() : [];
  const filterSelectionPreview = useQuery({
    queryKey: ["transactions", "bulk-selection", bulkFilter, filterExcludedIds],
    queryFn: () =>
      api<TransactionBulkSelectionPreview>("/api/v1/transactions/bulk-selection", {
        ...json({ filter: bulkFilter, excludedIds: filterExcludedIds }),
      }),
    enabled: selection.mode === "filter",
    staleTime: Number.POSITIVE_INFINITY,
    refetchOnWindowFocus: false,
  });
  const exportMutation = useMutation({
    mutationFn: () =>
      download(
        `/api/v1/csv/export?${queryString({
          ...params,
          // No file has a deleted entry in it, asked for or not.
          includeDeleted: undefined,
        })}`,
      ),
    onMutate: () => startPress("export"),
  });
  // All of it: the money is on an account, in a summary, a budget and a forecast,
  // and the entry is counted beside its category, its payee, each of its tags and
  // the template it came from.
  const readAgain = () => queryClient.invalidateQueries();
  const deleteMutation = useMutation({
    mutationFn: ({
      transaction,
      deleted,
      allowDuplicate = false,
    }: {
      transaction: Transaction;
      deleted: boolean;
      allowDuplicate?: boolean;
    }) =>
      api<Transaction>(`/api/v1/transactions/${transaction.id}/deleted`, {
        ...json({
          expectedVersion: transaction.version,
          deleted,
          allowDuplicate,
        }),
      }),
    // The last notice is about the last press. Left up, deleting a second entry
    // with the same payee and date produced the same sentence, which an alert
    // already on screen neither announces again nor moves focus to.
    onMutate: () => startPress("row"),
    onSuccess: async (saved, { transaction, deleted }) => {
      keepSelected(saved, showDeleted || !deleted);
      // The button pressed goes with the row it was on, or turns into the
      // opposite one, so focus fell to <body> with nothing on screen saying the
      // press had worked. The same notice a bulk action leaves, which takes
      // focus for exactly that reason.
      setBulkNotice({
        kind: "success",
        message: `${deleted ? "Deleted" : "Restored"} “${transaction.payee}”, ${formatDate(transaction.date)}.`,
      });
      await readAgain();
    },
  });
  // A selected row the person changes on its own stays selected as it now is. Not
  // read off the list, which also re-reads after a mass change that stopped
  // part-way, and that one is finished by sending the versions it was begun with.
  const keepSelected = ({ id, version }: Transaction, listed = true) =>
    setSelection((current) => {
      if (current.mode === "filter" || !Object.hasOwn(current.versions, id)) return current;
      const { [id]: _was, ...versions } = current.versions;
      return { ...current, versions: listed ? { ...versions, [id]: version } : versions };
    });
  // One at a time, and every row's: pressed again while the first was under way,
  // the second was refused for the version the first had just moved, and the
  // page said an entry had been deleted and had not been.
  const removing = deleteMutation.isPending;
  const items = transactions.data?.items ?? [];
  // Called by every handler that takes the rows on screen away — a page turned
  // or the list reordered — so the selection keeps what they touched after
  // they are gone. See `RowAccounts`.
  const rememberLoadedRows = () =>
    setSelection((current) => ({
      ...current,
      rowAccounts: { ...current.rowAccounts, ...accountsOfRows(items) },
    }));
  const turnPage = (next: number) => {
    rememberLoadedRows();
    setPage(next);
  };
  // Reordering re-cuts the pages, so the row that was at the top of page three
  // is no longer there. Going back to the first page is the honest answer.
  const applySort = (next: SortState<TransactionSortField>) => {
    rememberLoadedRows();
    setSort(next);
    setPage(1);
  };
  const totalMatching = transactions.data?.totalCount ?? items.length;
  // Above the first page and no other: repeated on each, they read as rows of it.
  const shownPage = transactions.data?.page ?? page;
  const stagedRows = shownPage === 1 ? (staged.data?.items ?? []) : [];
  const stagedCount = staged.data?.totalCount ?? stagedRows.length;
  // The accounts a write may name, which is what both the bulk edit's picker
  // and the Add button are about. A frozen account refuses a new entry and an
  // entry moved onto it, so offering one there is offering a save the server
  // then refuses.
  const writableAccounts = (accounts.data ?? []).filter(
    (account) => !account.archivedAt && !account.frozen,
  );
  // The server's own sentence for a write to a frozen account.
  const { refusal: frozenRefusal } = useFreeze(accounts.data);
  // Unnamed, and the one caller that stays so: this button is dead because
  // *every* account is frozen, so there is no one of them to name.
  const cannotAdd = accounts.data?.length ? frozenRefusal() : noAccountReason(accounts);
  // Read off `frozen`, which is `frozenAccountIds` answered by the server
  // against the rows and the entitlement it enforces with. Running the rule
  // again here would be the second copy `Account.frozen` exists to prevent,
  // and it would disagree with the server whenever the session this page holds
  // is older than the accounts list.
  const frozenAccounts = new Map(
    (accounts.data ?? [])
      .filter((account) => account.frozen)
      .map((account) => [account.id, account]),
  );
  const frozenAmong = (accountIds: readonly (string | null | undefined)[]) =>
    accountIds
      .map((id) => (id ? frozenAccounts.get(id) : undefined))
      .find((account) => account !== undefined);
  /**
   * The frozen account an entry touches, if either side is one or a part of a
   * split is in one.
   *
   * Either side, because the server checks both: editing, deleting and
   * restoring an entry each move money on every account the stored row names,
   * so a transfer out of a frozen account is refused as surely as a withdrawal
   * from one. Until this was asked, Edit opened a whole form and Delete asked
   * to be confirmed before the 422 arrived — as one alert above the list,
   * saying "This account" about no account in particular.
   */
  const frozenAccountOf = (transaction: Transaction) =>
    frozenAmong([
      transaction.sourceAccountId,
      transaction.destinationAccountId,
      ...transaction.legs.map((leg) => leg.accountId),
    ]);
  // The refusal's own sentence, naming the account the way the server now
  // names it: a row with two accounts needs to say which of them is meant, and
  // building a prefix of our own here made the disabled control's sentence a
  // longer one than the 422's rather than the same one.
  const frozenReason = (account: Account) => frozenRefusal(account.name);
  // Whether a new entry can be made from here, asked once for the Add button
  // in the empty state AND for the sentence beside it. They were two reads, and
  // an archived account's register withheld the button while its body still
  // said "add a deposit, a withdrawal or a transfer, or import a CSV" — the
  // one way out it names being the one the page had refused.
  const canAdd = allowCreate && writableAccounts.length > 0;
  const fixedAccount = fixedAccountId
    ? accounts.data?.find((account) => account.id === fixedAccountId)
    : undefined;
  // Said instead of the offer when there is none: the page's own reason, the
  // frozen sentence for a frozen subject, or the header button's reason when
  // every account is frozen or there is none. Nothing while the accounts are
  // on their way, rather than a reason that may not be true.
  const addRefusal =
    createRefusal ??
    (fixedAccount?.frozen ? frozenReason(fixedAccount) : allowCreate ? cannotAdd : undefined);
  const frozenRowReasonId = useId();
  const activeCategories = (categories.data ?? []).filter((category) => !category.archivedAt);
  const isSelected = (id: string) =>
    selection.mode === "filter"
      ? !selection.excludedIds.has(id)
      : Object.hasOwn(selection.versions, id);
  const selectedLoadedItems = items.filter((transaction) => isSelected(transaction.id));
  const explicitSelectedCount =
    selection.mode === "ids" ? Object.keys(selection.versions).length : 0;
  const explicitSelectionHasMissingRows =
    selection.mode === "ids" && explicitSelectedCount !== selectedLoadedItems.length;
  const allLoadedSelected = items.length > 0 && selectedLoadedItems.length === items.length;
  const someLoadedSelected = selectedLoadedItems.length > 0;
  const hasSelection = selection.mode === "filter" || explicitSelectedCount > 0;
  const selectedTransferCount =
    selection.mode === "filter"
      ? (filterSelectionPreview.data?.transferCount ?? 0)
      : selectedLoadedItems.filter((transaction) => transaction.type === "transfer").length;
  const selectedCurrencies =
    selection.mode === "filter"
      ? (filterSelectionPreview.data?.currencies ?? [])
      : [
          ...new Set(
            selectedLoadedItems.flatMap((transaction) =>
              transaction.type === "deposit"
                ? [transaction.destinationCurrency].filter(Boolean)
                : transaction.type === "withdrawal"
                  ? [transaction.sourceCurrency].filter(Boolean)
                  : [transaction.sourceCurrency, transaction.destinationCurrency].filter(Boolean),
            ) as string[],
          ),
        ].sort();
  const selectionContainsTransfers = selectedTransferCount > 0;
  // Counted by the server for a filter selection, which reaches rows this page
  // has never loaded, and locally otherwise.
  const selectedSplitCount =
    selection.mode === "filter"
      ? (filterSelectionPreview.data?.splitCount ?? 0)
      : selectedLoadedItems.filter((transaction) => transaction.legs.length > 0).length;
  const selectionContainsSplits = selectedSplitCount > 0;
  const selectionMayIncludeDeleted =
    selection.mode === "filter"
      ? bulkFilter.includeDeleted
      : selectedLoadedItems.some((transaction) => Boolean(transaction.deletedAt));
  // A mass edit or delete touching a frozen account is refused whole, so the
  // two buttons say so before the dialog rather than after it, wherever the
  // page can know: the selected rows on screen, and the selected rows it
  // showed before a page turn or a reorder took them away, which `rowAccounts`
  // keeps. Both in either mode. This chose by mode and lost one each way: a
  // filter selection read only the account filter, so "Select all matching"
  // beside a visibly frozen row left both buttons live, and an explicit one
  // read only this page's rows, so a frozen row ticked on page one was
  // forgotten on page two while `versions` still sent it. The account filter
  // needs no case of its own once the rows are read: every row a filter
  // narrowed to a frozen account shows names it. A filter selection also reaches
  // rows this page never showed, and the preview names the accounts those are on.
  const accountsInSelection = Object.values({
    ...Object.fromEntries(Object.entries(selection.rowAccounts).filter(([id]) => isSelected(id))),
    ...accountsOfRows(selectedLoadedItems),
  }).flat();
  const frozenInSelection = [
    ...new Set([
      ...(selection.mode === "filter"
        ? (filterSelectionPreview.data?.frozenAccounts ?? []).map((account) => account.name)
        : []),
      ...accountsInSelection.flatMap(({ accountId }) => frozenAccounts.get(accountId)?.name ?? []),
    ]),
  ];
  /** What a mass change does to the balances somebody agreed: with no patch, deleting them. */
  const agreedInSelection = (patch: TransactionBulkEditPatch | null) =>
    agreedAccountsSentence(
      agreedBalancesAmong(
        everyAccount,
        selection.mode === "filter"
          ? (filterSelectionPreview.data?.accountDates ?? [])
          : accountsInSelection.filter(({ counts }) => counts),
        patch,
      ),
      FIGURES,
    );
  /** The same for one entry leaving the books or coming back, which has a figure to say. */
  const agreedByRow = (transaction: Transaction | null, coming: boolean) => {
    if (!transaction) return [];
    const moved = movementsOf(draftFromTransaction(transaction), transaction.countedIn);
    return agreedBalanceChanges(everyAccount, coming ? [] : moved, coming ? moved : []).map(
      (change) => agreedBalanceSentence(change, FIGURES),
    );
  };
  const selectedBulkAccount = writableAccounts.find(
    (account) => account.id === bulkValues.accountId,
  );
  const accountChangeUnavailable =
    explicitSelectionHasMissingRows ||
    selectionContainsTransfers ||
    selectedCurrencies.length !== 1;
  const accountChangeBlocked =
    bulkEnabled.accountId &&
    (accountChangeUnavailable || selectedBulkAccount?.currency !== selectedCurrencies[0]);
  const categoryChangeUnavailable = explicitSelectionHasMissingRows || selectionContainsSplits;
  const categoryChangeBlocked = bulkEnabled.categoryId && categoryChangeUnavailable;
  const typeChangeUnavailable =
    explicitSelectionHasMissingRows || selectionContainsTransfers || selectionContainsSplits;
  const typeChangeBlocked = bulkEnabled.type && typeChangeUnavailable;
  const { tags } = useTags();
  const bulkTags = bulkTagPatch(bulkEnabled, bulkValues, tags);
  const hasEnabledBulkField = bulkEditFields.some((field) => bulkEnabled[field]);
  const filterSelectionReady =
    selection.mode === "ids" ||
    (Boolean(filterSelectionPreview.data) &&
      !filterSelectionPreview.isFetching &&
      !filterSelectionPreview.error &&
      filterSelectionPreview.data!.count > 0);
  const uncounted = filterSelectionPreview.error
    ? "The matching transactions could not be counted."
    : filterSelectionPreview.data?.count === 0 && !filterSelectionPreview.isFetching
      ? "No transaction matches this view now."
      : "Wait for the selection to be counted.";
  const enabledRequiredValuesAreValid =
    (!bulkEnabled.date || /^\d{4}-\d{2}-\d{2}$/.test(bulkValues.date)) &&
    (!bulkEnabled.payee || Boolean(bulkValues.payee.trim())) &&
    (!bulkEnabled.accountId ||
      writableAccounts.some((account) => account.id === bulkValues.accountId));
  const canSubmitBulkEdit =
    hasSelection &&
    filterSelectionReady &&
    hasEnabledBulkField &&
    enabledRequiredValuesAreValid &&
    !bulkTags.blockedBecause &&
    !accountChangeBlocked &&
    !categoryChangeBlocked &&
    !typeChangeBlocked;
  /**
   * The first unmet condition, in the order the form asks for them.
   *
   * `web.md` 12.3 asks for the first, not all of them, and a single sentence
   * asserted over a seven-conjunct predicate is false six ways: it said
   * "Change at least one field above" to somebody who had changed a field and
   * typed a date wrongly. In the same order the eye moves — is anything
   * selected, is the selection settled, has a field been turned on, is what
   * was typed usable, and then the three the ledger refuses.
   */
  const bulkEditBlockedBecause = !hasSelection
    ? "Select at least one transaction."
    : !filterSelectionReady
      ? uncounted
      : !hasEnabledBulkField
        ? "Change at least one field above."
        : !enabledRequiredValuesAreValid
          ? "Fill in the fields you switched on."
          : bulkTags.blockedBecause
            ? bulkTags.blockedBecause
            : accountChangeBlocked
              ? // Each cause its own sentence. One fixed "more than one currency"
                // was false for a selection holding a transfer, one with rows
                // off screen, and one in a single currency where the account
                // simply had not been chosen yet.
                explicitSelectionHasMissingRows
                ? "Account cannot be edited across the selection until every selected row is visible."
                : selectionContainsTransfers
                  ? "Account cannot be edited across the selection while a transfer is in it."
                  : selectedCurrencies.length !== 1
                    ? "Account cannot be edited across a selection in more than one currency."
                    : `Choose an account in ${selectedCurrencies[0]}.`
              : categoryChangeBlocked
                ? explicitSelectionHasMissingRows
                  ? "Category cannot be edited across the selection until every selected row is visible."
                  : "A split cannot be flattened into one category."
                : typeChangeBlocked
                  ? explicitSelectionHasMissingRows
                    ? "Type cannot be edited across the selection until every selected row is visible."
                    : selectionContainsTransfers
                      ? "A transfer cannot become a deposit or a withdrawal."
                      : "A split cannot change direction, because each leg's category was chosen for the way it runs."
                  : undefined;
  // The selection bar's two buttons, in the same first-unmet order.
  const bulkActionBlockedBecause = !filterSelectionReady
    ? uncounted
    : frozenInSelection.length
      ? frozenRefusal(frozenInSelection, "transactions")
      : undefined;
  const bulkReasonId = useId();
  // Stable so that the reset below can name it as a dependency and still run
  // only when the filter changes. Rebuilt on every render it would look like a
  // new filter on every render, and the reset writes a fresh empty selection
  // each time, so the two would spin: the screen never settles and the suite
  // hangs rather than failing. Naming the dependency without this is worse than
  // leaving it out, which is why the two changes belong together.
  const discardBulkSelectionSnapshots = useCallback(
    () =>
      queryClient.removeQueries({
        queryKey: ["transactions", "bulk-selection"],
      }),
    [queryClient],
  );

  const clearTransactionSelection = () => {
    discardBulkSelectionSnapshots();
    setSelection(emptySelection());
  };

  const bulkDeleteMutation = useMutation<
    TransactionBulkEditResult,
    Error,
    {
      selection: TransactionBulkEditSelection;
      idempotencyKey: string;
      dryRun: false;
    }
  >({
    mutationFn: (request) =>
      api<TransactionBulkEditResult>("/api/v1/transactions/bulk-delete", {
        ...json(request),
      }),
    onMutate: () => startPress("bulk-delete"),
    onSuccess: async (result) => {
      bulkKeys.current.clear();
      clearTransactionSelection();
      setBulkNotice({
        kind: "success",
        message: `Deleted ${formatCount(result.updatedCount)} transaction${
          result.updatedCount === 1 ? "" : "s"
        }.`,
      });
      await readAgain();
    },
    // Without this, a selection that went stale leaves the same snapshot in
    // place and every retry fails against it again, with nothing on screen
    // explaining why.
    onError: async (error) => {
      if (error instanceof ApiClientError && error.code === "STALE_VERSION") {
        clearTransactionSelection();
        setBulkNotice({
          kind: "info",
          message:
            "A selected transaction changed. Review the refreshed list and select the transactions again.",
        });
        await queryClient.invalidateQueries({ queryKey: ["transactions"] });
      } else if (leftRowsOut(error)) {
        clearTransactionSelection();
      }
    },
  });

  const bulkMutation = useMutation<TransactionBulkEditResult, Error, BulkEditRequest>({
    mutationFn: (request) =>
      api<TransactionBulkEditResult>("/api/v1/transactions/bulk-edit", {
        ...json(request),
      }),
    onMutate: () => startPress(),
    onSuccess: async (result) => {
      bulkKeys.current.clear();
      setBulkEditing(false);
      setSelection(emptySelection());
      // The count, not the rows: each item's `previousVersion` and
      // `nextVersion` are for a caller holding the rows, and this page reads
      // the list again below, which carries every new version.
      setBulkNotice({
        kind: "success",
        message: `${formatCount(result.updatedCount)} transaction${result.updatedCount === 1 ? "" : "s"} updated.`,
      });
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ["transactions"] }),
        queryClient.invalidateQueries({ queryKey: ["accounts"] }),
        queryClient.invalidateQueries({ queryKey: ["summary"] }),
        queryClient.invalidateQueries({ queryKey: ["budgets"] }),
        queryClient.invalidateQueries({ queryKey: ["forecast"] }),
        queryClient.invalidateQueries({ queryKey: ["audit-events"] }),
        queryClient.invalidateQueries({ queryKey: ["categories"] }),
        queryClient.invalidateQueries({ queryKey: ["tags"] }),
        queryClient.invalidateQueries({ queryKey: ["payees"] }),
      ]);
    },
    onError: async (error) => {
      if (error instanceof ApiClientError && error.code === "STALE_VERSION") {
        if (selection.mode === "ids") {
          setBulkEditing(false);
          setSelection(emptySelection());
          setBulkNotice({
            kind: "info",
            message:
              "A selected transaction changed. Review the refreshed list and select the transactions again.",
          });
        }
        await queryClient.invalidateQueries({ queryKey: ["transactions"] });
      } else if (leftRowsOut(error)) {
        setBulkEditing(false);
        clearTransactionSelection();
        setBulkNotice({ kind: "error", message: error.message });
      }
    },
  });

  useEffect(() => {
    discardBulkSelectionSnapshots();
    // A selection is accumulated rather than worked out, so there is nothing to
    // derive during render; and there is no event to hang this on either. The
    // filter fingerprint moves when the search debounce settles and when the
    // shared date range changes, neither of which is a handler on this page.
    // Keying off the fingerprint is what makes every route to a new filter drop
    // the selection, rather than only the ones somebody remembered to wire up.
    // oxlint-disable-next-line react/set-state-in-effect
    setSelection(emptySelection());
    setBulkEditing(false);
    setBulkNotice(null);
    setPressed(null);
    // A narrower filter can leave the current page past the end of the results.
    setPage(1);
  }, [selectionConstraintKey, discardBulkSelectionSnapshots]);

  useEffect(() => {
    if (!bulkEnabled.payee || !bulkValues.payee.trim()) return;
    const exact = payeeSuggestions.find(
      (candidate) => normalizeHumanName(candidate) === normalizeHumanName(bulkValues.payee),
    );
    if (exact && exact !== bulkValues.payee) {
      // The stored spelling is the server's answer, and it arrives after the
      // typing that asked for it: the suggestion query is keyed on the term, so
      // at the moment of the keystroke the list still describes the previous
      // one. The field does have an `onChange` to correct in, the way the
      // transaction form does; what it does not have yet is the answer, so a
      // correction made there matches a list one term behind. This runs when
      // the reply lands, which is the only moment the answer exists.
      // oxlint-disable-next-line react/set-state-in-effect
      setBulkValues((current) => ({ ...current, payee: exact }));
    }
  }, [bulkEnabled.payee, bulkValues.payee, payeeSuggestions]);

  const toggleLoadedSelection = (checked: boolean) => {
    if (selection.mode === "filter") discardBulkSelectionSnapshots();
    setSelection((current) => {
      const { rowAccounts } = current;
      if (current.mode === "filter") {
        const excludedIds = new Set(current.excludedIds);
        for (const transaction of items) {
          if (checked) excludedIds.delete(transaction.id);
          else excludedIds.add(transaction.id);
        }
        return { mode: "filter", excludedIds, rowAccounts };
      }
      const versions = { ...current.versions };
      for (const transaction of items) {
        if (checked) versions[transaction.id] = transaction.version;
        else delete versions[transaction.id];
      }
      return { mode: "ids", versions, rowAccounts };
    });
  };

  const toggleTransactionSelection = (transaction: Transaction, checked: boolean) => {
    if (selection.mode === "filter") discardBulkSelectionSnapshots();
    setSelection((current) => {
      const { rowAccounts } = current;
      if (current.mode === "filter") {
        const excludedIds = new Set(current.excludedIds);
        if (checked) excludedIds.delete(transaction.id);
        else excludedIds.add(transaction.id);
        return { mode: "filter", excludedIds, rowAccounts };
      }
      const versions = { ...current.versions };
      if (checked) versions[transaction.id] = transaction.version;
      else delete versions[transaction.id];
      return { mode: "ids", versions, rowAccounts };
    });
  };

  const openBulkEditor = () => {
    bulkMutation.reset();
    setBulkEnabled(emptyBulkEditEnabled());
    setBulkValues(
      emptyBulkEditValues(
        writableAccounts.find((account) => account.currency === selectedCurrencies[0])?.id,
      ),
    );
    setBulkEditing(true);
  };

  const closeBulkEditor = () => {
    setBulkEditing(false);
    bulkMutation.reset();
  };

  const buildBulkPatch = (): TransactionBulkEditPatch => ({
    ...(bulkEnabled.date ? { date: bulkValues.date } : {}),
    ...(bulkEnabled.payee ? { payee: bulkValues.payee.trim() } : {}),
    ...(bulkEnabled.categoryId ? { categoryId: bulkValues.categoryId || null } : {}),
    ...(bulkEnabled.accountId ? { accountId: bulkValues.accountId } : {}),
    ...(bulkEnabled.description ? { description: bulkValues.description.trim() || null } : {}),
    ...(bulkEnabled.notes ? { notes: bulkValues.notes.trim() || null } : {}),
    ...(bulkEnabled.type ? { type: bulkValues.type } : {}),
    ...bulkTags.patch,
  });

  /** The same selection contract backs both the bulk edit and the bulk delete. */
  const buildBulkSelection = (): TransactionBulkEditSelection =>
    selection.mode === "filter"
      ? {
          mode: "filter",
          filter: bulkFilter,
          excludedIds: filterExcludedIds,
          expectedCount: filterSelectionPreview.data!.count,
          expectedFingerprint: filterSelectionPreview.data!.fingerprint,
        }
      : {
          mode: "ids",
          items: Object.entries(selection.versions).map(([id, expectedVersion]) => ({
            id,
            expectedVersion,
          })),
        };

  const submitBulkDelete = () => {
    if (!hasSelection || !filterSelectionReady) return;
    const count =
      selection.mode === "filter"
        ? (filterSelectionPreview.data?.count ?? 0)
        : explicitSelectedCount;
    deletion.ask(count, () => {
      const chosen = buildBulkSelection();
      bulkDeleteMutation.mutate({
        selection: chosen,
        idempotencyKey: retainedIdempotencyKey(bulkKeys.current, chosen),
        dryRun: false,
      });
    });
  };

  const submitBulkEdit = (event?: FormEvent<HTMLFormElement>) => {
    event?.preventDefault();
    if (!canSubmitBulkEdit) return;
    const request = {
      selection: buildBulkSelection(),
      patch: buildBulkPatch(),
      allowDuplicates: false,
    };
    bulkMutation.mutate({
      ...request,
      idempotencyKey: retainedIdempotencyKey(bulkKeys.current, request),
      dryRun: false,
    });
  };
  /** The edit that was refused, whatever the fields above say by now. */
  const applyAnyway = ({ selection: refused, patch }: BulkEditRequest) => {
    const request = { selection: refused, patch, allowDuplicates: true };
    bulkMutation.mutate({
      ...request,
      idempotencyKey: retainedIdempotencyKey(bulkKeys.current, request),
      dryRun: false,
    });
  };

  /** Why this list does not show an entry that has just been saved, if it does not. */
  const hiddenHere = (entry: Transaction) => {
    // The parts the list is about, and the accounts it has an entry on, as
    // `transactionFilterConditions` reads both: a list by category has a split on
    // the account the split is on, and any other has it on each a part is in.
    const parts = entry.legs.filter((leg) =>
      fixedCategoryId
        ? leg.categoryId === fixedCategoryId
        : !uncategorized || !(leg.categoryId || leg.accountId),
    );
    const on = [
      entry.sourceAccountId,
      entry.destinationAccountId,
      ...(fixedCategoryId || uncategorized ? [] : parts.map((leg) => leg.accountId)),
    ];
    const tagged = [entry, ...parts].flatMap((one) => (one.tags ?? []).map((tag) => tag.id));
    const said = [entry.payee, entry.description, entry.notes].join("\n").toLowerCase();
    if (outsideRange(entry.date, range)) return "It is outside the dates shown here.";
    const listed =
      (!type || entry.type === type) &&
      (!accountIds.length || accountIds.some((id) => on.includes(id))) &&
      (!fixedAccountId || on.includes(fixedAccountId)) &&
      (!tagIds.length || tagIds.some((id) => tagged.includes(id))) &&
      (!fixedCategoryId || entry.category?.id === fixedCategoryId || parts.length > 0) &&
      (!uncategorized ||
        (entry.type !== "transfer" &&
          (entry.legs.length ? parts.length > 0 : !(entry.category || entry.adjustment)))) &&
      (!fixedTemplateId || entry.templateId === fixedTemplateId) &&
      (!fixedPayee || normalizeHumanName(entry.payee) === normalizeHumanName(fixedPayee)) &&
      said.includes(search.trim().toLowerCase());
    return listed ? null : "This list does not show it.";
  };
  const entrySaved = (saved: SavedEntry, verb: "Added" | "Saved") => {
    startPress();
    if ("staged" in saved) {
      setBulkNotice(savedElsewhereNotice(saved));
      return;
    }
    keepSelected(saved.transaction);
    const hidden = hiddenHere(saved.transaction);
    // An edit that leaves the row where it was is told by the row, and focus is
    // back on the button that opened it.
    if (verb === "Saved" && !hidden) return;
    setBulkNotice(
      savedNotice(saved.transaction, verb, hidden, () => {
        setSearch("");
        // Still true once the list shows that day, which the rest of it is not.
        setBulkNotice(savedNotice(saved.transaction, verb, null));
      }),
    );
  };

  const actions = (
    <>
      <Button
        variant="secondary"
        onClick={() => exportMutation.mutate()}
        loading={exportMutation.isPending}
        note={showDeleted ? "Deleted transactions are left out of the file." : undefined}
      >
        <Download size={16} /> Export CSV
      </Button>
      {allowCreate ? (
        <Button
          onClick={() => setEditing("new")}
          disabled={!writableAccounts.length}
          disabledReason={cannotAdd}
        >
          <Plus size={16} /> Add transaction
        </Button>
      ) : null}
    </>
  );

  return (
    <>
      {heading.kind === "page" ? (
        <PageHeader
          eyebrow={heading.eyebrow}
          title={heading.title}
          description={heading.description}
          actions={actions}
        />
      ) : (
        <div className="section-title">
          <div>
            <h2>{heading.title}</h2>
            <p>{heading.description}</p>
          </div>
          <div className="page-actions">{actions}</div>
        </div>
      )}
      {opened ? <OpenedFilterNotes opened={opened} /> : null}
      {showDateRange ? <DateRangeBar /> : null}
      <div className="filter-bar">
        <SearchBox
          label="Search transactions"
          placeholder="Search payee, description, or notes"
          value={search}
          onChange={setSearch}
        />
        <Select
          aria-label="Filter by type"
          value={type}
          onChange={(event) => narrowing.setType(typeNamed(event.target.value))}
        >
          <option value="">All types</option>
          <option value="deposit">Deposits</option>
          <option value="withdrawal">Withdrawals</option>
          <option value="transfer">Transfers</option>
        </Select>
        {fixedAccountId ? null : (
          <AccountFilter chosen={accountIds} onChange={narrowing.setAccountIds} />
        )}
        {fixedTagId ? null : <TagFilter chosen={tagIds} onChange={narrowing.setTagIds} />}
        {opened ? (
          <SavedFilters
            page="transactions"
            opened={opened}
            current={{
              ...savedRange(range, today, monthStarts),
              ...(search.trim() ? { search: search.trim() } : {}),
              ...(type ? { type } : {}),
              ...(accountIds.length ? { accountIds } : {}),
              ...(tagIds.length ? { tagIds } : {}),
              ...(uncategorized ? { uncategorized } : {}),
              ...(showDeleted ? { includeDeleted: true } : {}),
              ...(sort.field === "date" && sort.direction === "desc"
                ? {}
                : { sort: sort.field, direction: sort.direction }),
            }}
            notify={(notice) => {
              if (!notice) startPress();
              setFilterNotice(notice);
            }}
          />
        ) : null}
        <div className="filter-checks">
          {fixedCategoryId ? null : (
            <UncategorizedOnly on={uncategorized} onChange={narrowing.setUncategorized} />
          )}
          <label className="check-label">
            <input
              type="checkbox"
              checked={showDeleted}
              onChange={(event) => setShowDeleted(event.target.checked)}
            />
            Show deleted
          </label>
        </div>
      </div>
      {hasSelection ? (
        <SelectionBar
          summary={
            selection.mode === "filter"
              ? filterSelectionPreview.isPending || filterSelectionPreview.isFetching
                ? "Counting transactions matching this view…"
                : filterSelectionPreview.data
                  ? `${formatCount(filterSelectionPreview.data.count)} transaction${
                      filterSelectionPreview.data.count === 1 ? "" : "s"
                    } matching this view selected`
                  : "Transactions matching this view selected"
              : `${formatCount(explicitSelectedCount)} transaction${
                  explicitSelectedCount === 1 ? "" : "s"
                } selected`
          }
          notes={
            <>
              {selection.mode === "filter" && selection.excludedIds.size ? (
                <span>{formatCount(selection.excludedIds.size)} excluded</span>
              ) : null}
              {selection.mode === "filter" && filterSelectionPreview.data?.deletedCount ? (
                <span>
                  {formatCount(filterSelectionPreview.data.activeCount)} active ·{" "}
                  {formatCount(filterSelectionPreview.data.deletedCount)} deleted
                </span>
              ) : null}
              {selection.mode === "filter" && filterSelectionPreview.data?.frozenCount ? (
                <span>
                  {formatCount(filterSelectionPreview.data.frozenCount)} on a frozen account
                </span>
              ) : null}
            </>
          }
          reason={bulkActionBlockedBecause}
          reasonId={bulkReasonId}
        >
          <>
            {selection.mode === "ids" && totalMatching > items.length ? (
              <Button
                type="button"
                variant="secondary"
                onClick={() => {
                  discardBulkSelectionSnapshots();
                  setSelection((current) => ({
                    mode: "filter",
                    excludedIds: new Set(),
                    rowAccounts: current.rowAccounts,
                  }));
                }}
              >
                {`Select all ${formatCount(totalMatching)} matching`}
              </Button>
            ) : null}
            {selection.mode === "filter" ? (
              <Button
                type="button"
                variant="secondary"
                onClick={() => {
                  discardBulkSelectionSnapshots();
                  setSelection((current) => ({
                    mode: "ids",
                    versions: Object.fromEntries(
                      items.map((transaction) => [transaction.id, transaction.version]),
                    ),
                    rowAccounts: current.rowAccounts,
                  }));
                }}
              >
                Select only this page
              </Button>
            ) : null}
            {/* Edit, then Delete, and Edit is `secondary`. This bar had them
                the other way round with Edit as the only primary button on the
                screen, which is a destructive action to the left of an
                emphasised one on the register and the reverse of the same bar
                on the other two pages. The icons are the same two as well:
                two bars led with them and this one did not. */}
            <Button
              type="button"
              variant="secondary"
              onClick={openBulkEditor}
              disabled={Boolean(bulkActionBlockedBecause)}
              disabledReason={bulkActionBlockedBecause}
              reasonAt={bulkReasonId}
            >
              <Pencil size={16} /> Edit selected
            </Button>
            <Button
              type="button"
              variant="danger"
              onClick={submitBulkDelete}
              disabled={Boolean(bulkActionBlockedBecause)}
              disabledReason={bulkActionBlockedBecause}
              reasonAt={bulkReasonId}
              loading={bulkDeleteMutation.isPending}
            >
              <Trash2 size={16} /> Delete selected
            </Button>
            <Button type="button" variant="ghost" onClick={clearTransactionSelection}>
              Clear selection
            </Button>
          </>
        </SelectionBar>
      ) : null}
      {selection.mode === "filter" ? (
        <ReadFailures reads={[["count of matching transactions", filterSelectionPreview.error]]} />
      ) : null}
      {/* A selection that had changed is said by the notice, which says what to
          do about it. */}
      {pressed === "bulk-delete" &&
      bulkDeleteMutation.error &&
      !changedSinceRead(bulkDeleteMutation.error) ? (
        <Alert takeFocus>{bulkDeleteMutation.error.message}</Alert>
      ) : null}
      {pressed === "export" && exportMutation.error ? (
        <Alert takeFocus>Nothing was exported. {exportMutation.error.message}</Alert>
      ) : null}
      {filterNotice ? <NoticeAlert notice={filterNotice} /> : null}
      {bulkNotice ? <NoticeAlert notice={bulkNotice} /> : null}
      {pressed === "row" && deleteMutation.error ? (
        <Alert takeFocus>
          {/* One alert for the whole list, so it names the entry it is about.
              The refusal alone said "This account is frozen" above a page of
              rows, and left the person to work out which one had been meant. */}
          {deleteMutation.variables
            ? `“${deleteMutation.variables.transaction.payee}” ${
                writeDidNotHappen(deleteMutation.error) ? "was not" : "may not have been"
              } ${deleteMutation.variables.deleted ? "deleted" : "restored"}. `
            : null}
          {changedSinceRead(deleteMutation.error)
            ? "It changed after this list was read. The list now shows it as it is, so look at it there first."
            : deleteMutation.error.message}
          {deleteMutation.error instanceof ApiClientError &&
          deleteMutation.error.code === "DUPLICATE" &&
          deleteMutation.variables?.deleted === false &&
          !deleteMutation.variables.allowDuplicate ? (
            <div className="alert-action">
              <Button
                type="button"
                variant="secondary"
                onClick={() =>
                  deleteMutation.mutate({
                    ...deleteMutation.variables!,
                    allowDuplicate: true,
                  })
                }
              >
                Restore anyway
              </Button>
            </div>
          ) : null}
        </Alert>
      ) : null}
      {/* Every query this view depends on, not just the main list: a failed
          accounts read silently disabled the Add button, and a failed staged
          read silently hid the contextual rows, each with nothing on screen
          to say why. */}
      <ReadFailures
        reads={[
          ["transactions", transactions.error],
          ["staged rows", staged.error],
          ["accounts", accounts.error],
          ["archived accounts", withArchived.error],
          ["categories", categories.error],
        ]}
      />
      {items.length || stagedRows.length ? (
        <>
          {/* The card is the frame and the `.table-wrap` inside it scrolls, so
              the pager under the table stays where it is when the columns
              scroll — it scrolled sideways with them while it sat inside the
              scroller, and Templates and Recurring framed theirs a third way
              (web.md 7.2). */}
          <div className="table-card">
            <div
              className="table-wrap"
              tabIndex={0}
              role="region"
              aria-label="Transactions"
              aria-busy={transactions.isFetching}
            >
              <table className="data-table">
                <caption className="sr-only">Transactions</caption>
                <thead>
                  <tr>
                    <th scope="col" className="checkbox-cell">
                      <SelectionCheckbox
                        aria-label="Select all transactions on this page"
                        data-selection-home
                        checked={allLoadedSelected}
                        indeterminate={someLoadedSelected && !allLoadedSelected}
                        onChange={(event) => toggleLoadedSelection(event.target.checked)}
                      />
                    </th>
                    <SortableHeader
                      field="date"
                      label="Date"
                      lean="descending"
                      sort={sort}
                      onSort={applySort}
                    />
                    <SortableHeader field="payee" label="Payee" sort={sort} onSort={applySort} />
                    <SortableHeader
                      field="account"
                      label="Account"
                      sort={sort}
                      onSort={applySort}
                    />
                    <SortableHeader
                      field="category"
                      label="Category"
                      sort={sort}
                      onSort={applySort}
                    />
                    <SortableHeader
                      field="amount"
                      label="Amount"
                      lean="descending"
                      className="align-right"
                      sort={sort}
                      onSort={applySort}
                    />
                    <th scope="col">
                      <span className="sr-only">Actions</span>
                    </th>
                  </tr>
                </thead>
                {/* A group of their own with a heading that counts them, because
                    the count under the table is of the entries in the books. */}
                {stagedRows.length ? (
                  <tbody>
                    <tr className="row-staged row-group">
                      <th scope="rowgroup" colSpan={7}>
                        {stagedCount > stagedRows.length
                          ? `The first ${formatCount(stagedRows.length)} of ${formatCount(stagedCount)} staged transactions, not in the books yet`
                          : `${formatCount(stagedCount)} staged transaction${stagedCount === 1 ? "" : "s"}, not in the books yet`}
                      </th>
                    </tr>
                    {stagedRows.map((stage) => {
                      const draft = stage.draft;
                      const stagedPayee =
                        typeof draft.payee === "string" && draft.payee.trim()
                          ? draft.payee
                          : "Incomplete row";
                      const stagedDate = typeof draft.date === "string" ? draft.date : null;
                      // The same summary the staged queue itself shows, so a
                      // transfer reports an amount here rather than nothing and the
                      // figure is formatted like every other on the page.
                      const stagedSummary = summarizeStagedDraft(stage.draft, accounts.data ?? []);
                      const stagedMoved = stagedMovedOn(viewedAccountId, draft);
                      const stagedMovement = stagedMoved
                        ? movementSign("transfer", stagedMoved.arrived)
                        : movementSign(stagedSummary.type ?? undefined);
                      const stagedAmount = stagedMoved?.amount ?? stagedSummary.amount;
                      // A draft names its category by id when it has one and by name
                      // when the import proposed one that does not exist yet, and a
                      // split holds them on its legs. The queue reads all three; this
                      // page wrote a literal dash and showed none of them.
                      const categoryNamed = (id: string) =>
                        (categories.data ?? []).find((one) => one.id === id)?.name;
                      const stagedCategory = stagedCategoryLabel(draft, categoryNamed);
                      const stagedParts = splitInWords(
                        stagedMovedParts(draft, accounts.data ?? [], categoryNamed),
                        stagedSummary.currency,
                      );
                      return (
                        <tr key={`staged-${stage.id}`} className="row-staged">
                          <td className="checkbox-cell">
                            {/* Staged rows cannot join a committed bulk edit. */}
                            <span className="sr-only">Not selectable</span>
                          </td>
                          <td className="nowrap">{stagedDate ? formatDate(stagedDate) : "—"}</td>
                          {/* The same cell the committed rows below open with, and
                          for the same reason (9.2): the payee is what names a
                          row here, so it is the row header in both branches of
                          this one `tbody`. It was a bare `td` while the
                          committed branch 114 lines down was already a
                          `th scope="row"`, so a staged row announced "Checking,
                          −$45.00" with nothing tying those cells to anything —
                          on exactly the rows somebody opened the page to
                          repair. `.data-table th[scope="row"]` takes the body
                          cell's treatment, so nothing about the look moves. */}
                          <th scope="row">
                            <div className="cell-with-badge">
                              <span>{stagedPayee}</span>
                              <Badge tone="amber">Staged</Badge>
                            </div>
                            <EntryMarks
                              payee={stagedPayee}
                              tags={shownDraftTags(stagedRowTags(draft), tags)}
                              links={stagedStrings(draft.links)}
                            />
                          </th>
                          <td>{stagedSummary.account}</td>
                          {/* The draft's own category, not a literal dash. This cell
                          wrote one as cell text rather than as a fallback, so a
                          staged row read as having no category on this page while
                          the review queue showed the one it has. */}
                          <td>
                            {stagedCategory ? (
                              stagedCategory
                            ) : stagedOnlyMoved(draft) ? null : (
                              <NoCategory entry={draft} />
                            )}
                            {stagedParts ? (
                              <small className="table-subtitle">{stagedParts}</small>
                            ) : null}
                          </td>
                          {/* The same cell the committed rows below use. This one
                          had the alignment and none of the other three parts —
                          no sign, no direction color, no `money` weight — so a
                          staged withdrawal read as a plain number directly
                          above a committed one reading −$45.00 in red, in one
                          column of one table. */}
                          <td className={`align-right money ${stagedMovement.className}`}>
                            {stagedAmount
                              ? signedMoney(
                                  stagedMovement.sign,
                                  stagedAmount,
                                  stagedSummary.currency,
                                )
                              : "—"}
                          </td>
                          <td>
                            {/* With the range this row was found in, as every
                            sibling link on this row carries it (`web.md`
                            11.7): bare, it opened a this-month queue where a
                            row from last month — the one promised — was
                            hidden. */}
                            <Link
                              to={{
                                pathname: "/staged",
                                search: withoutLedgerText(location.search),
                              }}
                            >
                              Review
                            </Link>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                ) : null}
                <tbody>
                  {items.map((transaction) => {
                    const meta = typeMeta[transaction.type];
                    const Icon = meta.icon;
                    const isInboundTransfer =
                      transaction.type === "transfer" &&
                      Boolean(viewedAccountId) &&
                      transaction.destinationAccountId === viewedAccountId;
                    // On a category page the row has to show what that category
                    // was given, not what the whole receipt came to, or the page
                    // stops adding up to the figure the dashboard reports for it.
                    const categoryShare = fixedCategoryId
                      ? transaction.legs
                          .filter((leg) => leg.categoryId === fixedCategoryId)
                          .map((leg) => leg.amount)
                      : [];
                    // Narrowed to the uncategorized, a split is here for the part of
                    // it that is, so that is the part its cell names.
                    const naming = namingLeg(transaction.legs, fixedCategoryId);
                    const splitCategory = uncategorized ? null : naming?.category;
                    // Seen from an account only a part of it is in, a split is
                    // what moved there and which way, as a transfer is.
                    const moved = categoryShare.length
                      ? null
                      : movedOn(viewedAccountId, transaction.type, transaction.legs);
                    const amount = categoryShare.length
                      ? sumMoney(categoryShare)
                      : moved
                        ? moved.amount
                        : transaction.type === "deposit" || isInboundTransfer
                          ? transaction.destinationAmount!
                          : transaction.sourceAmount!;
                    const currency =
                      transaction.type === "deposit" || isInboundTransfer
                        ? transaction.destinationCurrency!
                        : transaction.sourceCurrency!;
                    // One helper, so the review queue, the templates and the
                    // recurrences sign a movement the same way this register
                    // does. They used to show no sign at all.
                    const { sign, className: moneyClass } = movementSign(
                      moved ? "transfer" : transaction.type,
                      moved
                        ? moved.arrived
                        : transaction.type === "transfer" && viewedAccountId
                          ? isInboundTransfer
                          : undefined,
                    );
                    const parts = splitInWords(movedParts(transaction), currency);
                    const accountLabel =
                      transaction.type === "transfer"
                        ? `${transaction.sourceAccount?.name} → ${transaction.destinationAccount?.name}`
                        : (transaction.sourceAccount?.name ?? transaction.destinationAccount?.name);
                    const transactionSelected = isSelected(transaction.id);
                    // Edit, Delete and Restore each write to every account the
                    // entry names, so a frozen one disables all three. The icons
                    // have no room for a sentence under them: the reason is a
                    // description each points at, a tooltip for a pointer, and
                    // the Frozen badge in the Account column for everyone else.
                    const frozenAccount = frozenAccountOf(transaction);
                    const rowReason = frozenAccount ? frozenReason(frozenAccount) : undefined;
                    const rowReasonId = `${frozenRowReasonId}-${transaction.id}`;
                    const named = rowName(
                      transaction.payee,
                      transaction.date,
                      `${sign}${formatMoney(amount, currency)}`,
                    );
                    const rowBlock = {
                      disabled: Boolean(rowReason),
                      "aria-describedby": rowReason ? rowReasonId : undefined,
                    };
                    const rowAction = (verb: string, act: () => void) => ({
                      ...iconName(`${verb} ${named}`),
                      ...rowBlock,
                      ...(rowReason ? { title: rowReason } : {}),
                      "aria-disabled": removing || undefined,
                      onClick: removing ? undefined : act,
                    });
                    return (
                      <tr
                        key={transaction.id}
                        className={[
                          transaction.deletedAt ? "row-deleted" : "",
                          transactionSelected ? "row-selected" : "",
                        ]
                          .filter(Boolean)
                          .join(" ")}
                      >
                        <td className="checkbox-cell">
                          <input
                            type="checkbox"
                            aria-label={`Select transaction ${transaction.payee}, ${formatDate(
                              transaction.date,
                            )}, ${accountLabel ?? "Unknown account"}, ${transaction.id.slice(0, 8)}`}
                            checked={transactionSelected}
                            onChange={(event) =>
                              toggleTransactionSelection(transaction, event.target.checked)
                            }
                          />
                        </td>
                        <td className="nowrap">{formatDate(transaction.date)}</td>
                        <th scope="row">
                          <div className="transaction-cell">
                            <span className={`transaction-icon ${transaction.type}`}>
                              <Icon size={16} />
                            </span>
                            <div>
                              <strong>
                                <Link
                                  to={{
                                    pathname: "/payees/transactions",
                                    search: payeeDetailSearch(location.search, transaction.payee),
                                  }}
                                >
                                  {transaction.payee}
                                </Link>
                              </strong>
                              <span>{transaction.description || meta.label}</span>
                              <EntryMarks
                                payee={transaction.payee}
                                tags={everyTag(transaction)}
                                links={transaction.links ?? []}
                              />
                            </div>
                            {/* In words as well as struck through: a line through
                              the text is a style, and a screen reader read a
                              deleted entry exactly like a live one. */}
                            {transaction.deletedAt ? <Badge>Deleted</Badge> : null}
                          </div>
                        </th>
                        <td>
                          {frozenAccount ? (
                            <div className="cell-with-badge">
                              <span>{accountLabel}</span>
                              <Badge tone="amber">
                                {/* The one a part is in is not the one named here. */}
                                {transaction.legs.some((leg) => leg.accountId === frozenAccount.id)
                                  ? `${frozenAccount.name} is frozen`
                                  : "Frozen"}
                              </Badge>
                            </div>
                          ) : (
                            accountLabel
                          )}
                        </td>
                        <td>
                          {transaction.legs.length ? (
                            // One share names the row, with a badge for the
                            // rest: a stacked list has nowhere to go in a table
                            // already inside a horizontal scroller.
                            <div className="cell-with-badge">
                              {splitCategory ? (
                                <Link
                                  to={{
                                    pathname: `/categories/${splitCategory.id}`,
                                    search: withoutListFilters(location.search),
                                  }}
                                >
                                  {splitCategory.name}
                                </Link>
                              ) : naming ? (
                                <span className="subtle">Uncategorized</span>
                              ) : null}
                              <Badge tone="blue">
                                Split · {formatCount(transaction.legs.length)}
                              </Badge>
                            </div>
                          ) : transaction.type === "transfer" ? (
                            // A transfer moves money between two of your own
                            // accounts and files under no category by design, so
                            // "Uncategorized" read as something left undone. The
                            // staged queue already says it this way.
                            <TransferCategory />
                          ) : transaction.category ? (
                            <Link
                              to={{
                                pathname: `/categories/${transaction.category.id}`,
                                search: withoutListFilters(location.search),
                              }}
                            >
                              {transaction.category.name}
                            </Link>
                          ) : (
                            <NoCategory entry={transaction} />
                          )}
                          {parts ? <small className="table-subtitle">{parts}</small> : null}
                        </td>
                        <td className={`align-right money ${moneyClass}`}>
                          {signedMoney(sign, amount, currency)}
                          {!viewedAccountId &&
                          transaction.type === "transfer" &&
                          transaction.sourceCurrency !== transaction.destinationCurrency ? (
                            <small>
                              →{" "}
                              {formatMoney(
                                transaction.destinationAmount!,
                                transaction.destinationCurrency!,
                              )}
                            </small>
                          ) : null}
                        </td>
                        <td className="row-actions">
                          {rowReason ? (
                            <span className="sr-only" id={rowReasonId}>
                              {rowReason}
                            </span>
                          ) : null}
                          {transaction.deletedAt ? (
                            <>
                              {/* Each names its row, as the menu beside it does: a
                            screen reader's list of buttons read fifty
                            identical "Edit"s (web.md 9.8). */}
                              <button
                                {...rowAction("Restore", () => {
                                  const restore = () =>
                                    deleteMutation.mutate({ transaction, deleted: false });
                                  // One press, as it is everywhere, unless it
                                  // changes a balance somebody agreed.
                                  if (agreedByRow(transaction, true).length) {
                                    rowRestoring.ask(transaction, restore);
                                  } else restore();
                                })}
                              >
                                <RotateCcw size={16} />
                              </button>
                              <RowMenu label={`Actions for ${named}`}>
                                <button onClick={() => setHistory(transaction)}>
                                  <History size={15} /> View history
                                </button>
                              </RowMenu>
                            </>
                          ) : (
                            <>
                              <button {...rowAction("Edit", () => setEditing(transaction))}>
                                <Pencil size={16} />
                              </button>
                              <button
                                {...rowAction("Delete", () =>
                                  rowDeletion.ask(transaction, () =>
                                    deleteMutation.mutate({
                                      transaction,
                                      deleted: true,
                                    }),
                                  ),
                                )}
                              >
                                <Trash2 size={16} />
                              </button>
                              <RowMenu label={`Actions for ${named}`}>
                                {/* To the QUEUE, not the books: the copy lands
                                  on Staged prefilled, where it can be looked
                                  at before it counts, exactly like anything
                                  else that proposes a row. */}
                                <button onClick={() => setCloning(transaction)}>
                                  <Copy size={15} /> Clone transaction
                                </button>
                                <button onClick={() => setSavingTemplate(transaction)}>
                                  <LayoutTemplate size={15} /> Save as template
                                </button>
                                <button onClick={() => setSavingRecurrence(transaction)}>
                                  <Repeat size={15} /> Save as recurring transaction
                                </button>
                                <button onClick={() => setHistory(transaction)}>
                                  <History size={15} /> View history
                                </button>
                                {transaction.joinId ? (
                                  <button
                                    {...rowBlock}
                                    title={rowReason}
                                    onClick={() => setUndoing(transaction.joinId!)}
                                  >
                                    <Unlink size={15} /> Take this transfer apart
                                  </button>
                                ) : null}
                              </RowMenu>
                            </>
                          )}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
            <Pagination
              page={transactions.data?.page ?? page}
              pageSize={transactions.data?.pageSize ?? items.length}
              totalCount={transactions.data?.totalCount ?? items.length}
              totalPages={transactions.data?.totalPages ?? 1}
              busy={transactions.isFetching}
              itemLabel={{ one: "transaction", many: "transactions" }}
              onPageChange={turnPage}
            />
          </div>
        </>
      ) : transactions.error ? null : transactions.isPending ? (
        <Skeleton height={120} label="Loading transactions…" />
      ) : (
        <EmptyState
          level={heading.kind === "page" ? 2 : 3}
          icon={ArrowLeftRight}
          // Two screens, not one. `web.md` 12.1: "No transactions yet" and "no
          // transactions match this view" are different sentences with
          // different next actions, and collapsing them is the most common way
          // a list lies to somebody — this one said "adjust the date range" to
          // a person with an empty ledger and nothing to adjust.
          //
          // Narrowed is read off the filters rather than off the row count,
          // because the row count is the thing that is zero either way. The
          // date range is deliberately not one of them: every view carries one,
          // so counting it would make every empty ledger look filtered.
          // Three ways rather than two, the same read Accounts and Categories
          // have: nothing set at all, only the default in force, and a filter
          // the reader set. The middle arm is what "Show deleted" needs —
          // it hides rows before anybody touches it, so the honest screen is
          // "nothing in this view, and here is the thing that is also hidden"
          // rather than either of the other two sentences.
          //
          // "Yet" only when the range hides nothing: a view of July with June
          // full of transactions said "No transactions yet", which is false.
          // The range still does not make the view narrowed; it is named as
          // the way out.
          title={
            narrowed
              ? "No transactions match this view"
              : ways.length
                ? "No transactions in this view"
                : start || end
                  ? "No transactions in this range"
                  : "No transactions yet"
          }
          body={
            narrowed
              ? // The range is named as a way out and never counted as one of
                // the filters that decided this screen, which is the split
                // `list-filters.ts` exists to keep.
                waysOut([...ways, "widen the date range"])
              : canAdd
                ? `${start || end ? "Widen the date range, or add" : "Add"} a deposit, a withdrawal or a transfer, or import a CSV of what has already happened.${
                    ways.length ? ` ${waysOut(ways)}` : ""
                  }`
                : [
                    // Somebody with no account has nothing to widen onto yet.
                    allowCreate && accounts.data?.length === 0
                      ? "What you spend, receive and move between accounts is listed here. Add an account first, or bring in a bank file and its account is opened for you."
                      : (addRefusal ?? ""),
                    start || end ? "Widen the date range." : "",
                    waysOut(ways),
                  ]
                    .filter(Boolean)
                    .join(" ")
          }
          action={
            canAdd ? (
              <Button onClick={() => setEditing("new")}>Add transaction</Button>
            ) : allowCreate && !narrowed && accounts.data?.length === 0 ? (
              // The sentence above says to add an account first, which is not
              // done on this page.
              <Link className="button button-primary" to="/accounts">
                Go to Accounts
              </Link>
            ) : undefined
          }
          guide={narrowed || heading.kind === "section" ? undefined : "track-your-spending"}
        />
      )}
      <Modal open={Boolean(cloning)} onClose={() => setCloning(null)} title="Stage a transaction">
        {cloning ? (
          <TransactionForm
            accounts={accounts.data ?? []}
            categories={categories.data ?? []}
            clone={draftFromTransaction(cloning)}
            initialMode="stage"
            onSaved={(saved) => entrySaved(saved, "Added")}
            onDone={() => setCloning(null)}
          />
        ) : null}
      </Modal>
      <Modal
        open={Boolean(editing)}
        onClose={() => setEditing(null)}
        title={editing === "new" ? "Add a transaction" : "Edit transaction"}
      >
        {editing ? (
          <TransactionForm
            accounts={everyAccount}
            categories={categories.data ?? []}
            transaction={editing === "new" ? undefined : editing}
            initialAccountId={fixedAccountId}
            initialCategoryId={fixedCategoryId}
            initialPayee={fixedPayee}
            initialTagId={fixedTagId}
            initialType={initialType}
            onSaved={(saved) => entrySaved(saved, editing === "new" ? "Added" : "Saved")}
            onDone={() => setEditing(null)}
          />
        ) : null}
      </Modal>
      <Modal
        open={Boolean(savingTemplate)}
        onClose={() => setSavingTemplate(null)}
        title="Save as template"
        description="A starting point for the next one like this. Anything you leave blank is not saved, and you fill it in when you use the template."
      >
        {savingTemplate ? (
          <TemplateForm
            accounts={accounts.data ?? []}
            categories={categories.data ?? []}
            initialDraft={templateDraftFromDraft(
              draftForTransactionForm(draftFromTransaction(savingTemplate)),
            )}
            onSaved={({ name }) => {
              startPress();
              setBulkNotice(savedTemplateNotice(name));
            }}
            onDone={() => setSavingTemplate(null)}
          />
        ) : null}
      </Modal>
      <Modal
        open={Boolean(savingRecurrence)}
        onClose={() => setSavingRecurrence(null)}
        title="Save as recurring transaction"
        description="The same entry on a schedule. It adds a row to Staged transactions on each due date and posts nothing until you commit it."
      >
        {savingRecurrence ? (
          <RecurrenceForm
            accounts={accounts.data ?? []}
            categories={categories.data ?? []}
            initialShape={recurrenceShapeFromDraft(
              draftForTransactionForm(draftFromTransaction(savingRecurrence)),
            )}
            initialAnchorDate={savingRecurrence.date}
            onSaved={({ name }) => {
              startPress();
              setBulkNotice(savedRecurrenceNotice(name));
            }}
            onDone={() => setSavingRecurrence(null)}
          />
        ) : null}
      </Modal>
      <Modal
        open={bulkEditing}
        onClose={closeBulkEditor}
        title="Edit selected transactions"
        description="Choose only the fields you want to change. Every selected transaction is checked first, and if one cannot take the change none of them is changed."
        footer={
          <>
            <Button
              type="button"
              variant="ghost"
              onClick={closeBulkEditor}
              disabled={bulkMutation.isPending}
            >
              Cancel
            </Button>
            <Button
              type="submit"
              form="transaction-bulk-edit-form"
              loading={bulkMutation.isPending}
              disabled={!canSubmitBulkEdit}
              disabledReason={bulkEditBlockedBecause}
            >
              Apply changes
            </Button>
          </>
        }
      >
        <form id="transaction-bulk-edit-form" className="bulk-edit-form" onSubmit={submitBulkEdit}>
          <p className="bulk-edit-selection-summary">
            {/* While the count is still arriving it says so: "0 transactions
                matching this view will be edited" was a sentence about a
                number nobody had worked out yet. */}
            {selection.mode === "filter"
              ? filterSelectionPreview.data
                ? `${formatCount(filterSelectionPreview.data.count)} transaction${
                    filterSelectionPreview.data.count === 1 ? "" : "s"
                  } matching this view will be edited.`
                : "Counting the transactions matching this view…"
              : `${formatCount(explicitSelectedCount)} selected transaction${
                  explicitSelectedCount === 1 ? "" : "s"
                } will be edited.`}
          </p>

          {/* At the top, where the staged and template bulk edits put theirs
              and where 8.3 puts a summary: at the bottom it sat below a column
              of fields, out of sight in a dialog that scrolls. And taking
              focus, as 8.3's summary does, because Apply is at the foot of
              that same scroll: moved up without it, the sentence was out of
              sight of the button that produced it. */}
          {bulkMutation.error ? (
            <Alert takeFocus>
              {bulkMutation.error instanceof ApiClientError &&
              bulkMutation.error.code === "STALE_VERSION" &&
              selection.mode === "filter"
                ? "The matching transaction set changed. Review the refreshed selection count, then apply the edit again."
                : bulkMutation.error.message}
              {bulkMutation.error instanceof ApiClientError &&
              bulkMutation.error.code === "DUPLICATE" &&
              bulkMutation.variables &&
              !bulkMutation.variables.allowDuplicates ? (
                <>
                  <AlikeRows error={bulkMutation.error} />
                  <div className="alert-action">
                    <Button
                      type="button"
                      variant="secondary"
                      onClick={() => applyAnyway(bulkMutation.variables!)}
                    >
                      Apply anyway
                    </Button>
                  </div>
                </>
              ) : null}
            </Alert>
          ) : null}

          {selectionMayIncludeDeleted ? (
            <Alert kind="info">
              This selection may include deleted transactions. Their values will be updated, but
              they will remain deleted.
            </Alert>
          ) : null}

          {selectionContainsTransfers ? (
            <Alert kind="info">
              This selection contains {formatCount(selectedTransferCount)} transfer
              {selectedTransferCount === 1 ? "" : "s"}. You can change common details, but Account
              and Type are unavailable for transfers, and a new category is left off them because a
              transfer is filed under none.
            </Alert>
          ) : null}

          {explicitSelectionHasMissingRows ? (
            <Alert>
              Some of the selected transactions are not on this page, so Category, Account and Type
              cannot be changed here. To change one of those, clear the selection and select rows
              from one page at a time.
            </Alert>
          ) : null}

          <div className="bulk-edit-fields">
            <BulkEditDateField
              values={bulkValues}
              enabled={bulkEnabled}
              onEnabled={setBulkFieldEnabled}
              onValue={setBulkFieldValues}
            />

            <BulkEditPayeeField
              values={bulkValues}
              enabled={bulkEnabled}
              onEnabled={setBulkFieldEnabled}
              onValue={setBulkFieldValues}
              listId={payeeListId}
              suggestions={payeeSuggestions}
            />

            <BulkEditToggle
              label="Change category"
              enabled={bulkEnabled.categoryId}
              disabled={categoryChangeUnavailable}
              onToggle={(on) => setBulkEnabled((current) => ({ ...current, categoryId: on }))}
              hint={
                categoryChangeUnavailable
                  ? selectionContainsSplits
                    ? "Category cannot be edited across the selection while a split transaction is in it, because a split already files its money by category."
                    : "Category cannot be edited across the selection until every selected row is visible."
                  : undefined
              }
            >
              <Select
                aria-label="New category"
                value={bulkValues.categoryId}
                disabled={!bulkEnabled.categoryId}
                onChange={(event) =>
                  setBulkValues((current) => ({
                    ...current,
                    categoryId: event.target.value,
                  }))
                }
              >
                <option value="">Uncategorized (clear)</option>
                {activeCategories.map((category) => (
                  <option key={category.id} value={category.id}>
                    {category.name}
                  </option>
                ))}
              </Select>
            </BulkEditToggle>

            <BulkEditToggle
              label="Change account"
              enabled={bulkEnabled.accountId}
              disabled={accountChangeUnavailable}
              onToggle={(on) => setBulkEnabled((current) => ({ ...current, accountId: on }))}
              hint={
                bulkEnabled.accountId
                  ? `Only accounts using ${selectedCurrencies[0]} are available. Amounts and currencies are preserved; no FX conversion is performed.`
                  : accountChangeUnavailable
                    ? selectionContainsTransfers
                      ? "Account cannot be edited across the selection while a transfer is in it."
                      : explicitSelectionHasMissingRows
                        ? "Account cannot be edited across the selection until every selected row is visible."
                        : "Account cannot be edited across a selection in more than one currency."
                    : undefined
              }
            >
              <Select
                aria-label="New account"
                value={bulkValues.accountId}
                disabled={!bulkEnabled.accountId}
                required={bulkEnabled.accountId}
                onChange={(event) =>
                  setBulkValues((current) => ({
                    ...current,
                    accountId: event.target.value,
                  }))
                }
              >
                <option value="">Choose an account</option>
                {writableAccounts.map((account) => (
                  <option
                    key={account.id}
                    value={account.id}
                    disabled={account.currency !== selectedCurrencies[0]}
                  >
                    {account.name} ({account.currency})
                  </option>
                ))}
              </Select>
            </BulkEditToggle>

            <BulkEditDescriptionField
              values={bulkValues}
              enabled={bulkEnabled}
              onEnabled={setBulkFieldEnabled}
              onValue={setBulkFieldValues}
            />

            <BulkEditNotesField
              values={bulkValues}
              enabled={bulkEnabled}
              onEnabled={setBulkFieldEnabled}
              onValue={setBulkFieldValues}
            />

            <BulkEditTagFields
              values={bulkValues}
              enabled={bulkEnabled}
              onEnabled={setBulkFieldEnabled}
              onValue={setBulkFieldValues}
            />

            <BulkEditToggle
              label="Change type"
              enabled={bulkEnabled.type}
              disabled={typeChangeUnavailable}
              onToggle={(on) => setBulkEnabled((current) => ({ ...current, type: on }))}
              hint={
                typeChangeUnavailable
                  ? selectionContainsTransfers
                    ? "Type cannot be edited across the selection while a transfer is in it."
                    : selectionContainsSplits
                      ? "Type cannot be edited across the selection while a split transaction is in it, because every leg's category was chosen for the direction this entry runs in."
                      : "Type cannot be edited across the selection until every selected row is visible."
                  : undefined
              }
            >
              <Select
                aria-label="New transaction type"
                value={bulkValues.type}
                disabled={!bulkEnabled.type}
                onChange={(event) =>
                  setBulkValues((current) => ({
                    ...current,
                    type: event.target.value as EntryType,
                  }))
                }
              >
                <option value="deposit">Deposit</option>
                <option value="withdrawal">Withdrawal</option>
              </Select>
            </BulkEditToggle>
          </div>

          {accountChangeBlocked ? (
            <Alert>
              Choose an account in the selected transactions’ existing currency. Editing a selection
              of them never performs an FX conversion.
            </Alert>
          ) : null}

          <AgreedBalanceWarning
            sentences={[bulkEditing ? agreedInSelection(buildBulkPatch()) : null]}
          />
        </form>
      </Modal>
      <Modal
        open={Boolean(history)}
        onClose={() => setHistory(null)}
        title="Transaction history"
        description={
          history
            ? `What happened to “${history.payee}” of ${formatDate(history.date)}, and who did it.`
            : undefined
        }
      >
        {history ? (
          <ActivityList
            transactionId={history.id}
            empty={<p>Nothing is recorded about this transaction.</p>}
          />
        ) : null}
      </Modal>
      <UndoJoin
        joinId={undoing}
        onClose={() => setUndoing(null)}
        onUndone={(message) => setBulkNotice({ kind: "success", message })}
      />

      <ConfirmDialog
        open={rowDeletion.open}
        confirmLabel="Delete transaction"
        title="Delete this transaction?"
        description={
          rowDeletion.value
            ? `“${rowDeletion.value.payee}” stops counting toward balances and reports. Nothing is erased: turn on “Show deleted” to find and restore it.`
            : undefined
        }
        onConfirm={rowDeletion.confirm}
        onCancel={rowDeletion.cancel}
      >
        <AgreedBalanceWarning sentences={agreedByRow(rowDeletion.value, false)} />
      </ConfirmDialog>

      <ConfirmDialog
        open={rowRestoring.open}
        confirmLabel="Restore transaction"
        confirmVariant="primary"
        title="Restore this transaction?"
        description={
          rowRestoring.value
            ? `“${rowRestoring.value.payee}” counts toward balances and reports again.`
            : undefined
        }
        onConfirm={rowRestoring.confirm}
        onCancel={rowRestoring.cancel}
      >
        <AgreedBalanceWarning sentences={agreedByRow(rowRestoring.value, true)} />
      </ConfirmDialog>

      <ConfirmDialog
        open={deletion.open}
        confirmLabel="Delete transactions"
        title="Delete these transactions?"
        description={
          deletion.value
            ? `${formatCount(deletion.value)} transaction${deletion.value === 1 ? "" : "s"} will stop counting toward balances and reports. Nothing is erased: turn on “Show deleted” to find and restore them.`
            : undefined
        }
        onConfirm={deletion.confirm}
        onCancel={deletion.cancel}
      >
        <AgreedBalanceWarning sentences={[deletion.value ? agreedInSelection(null) : null]} />
      </ConfirmDialog>
    </>
  );
}
