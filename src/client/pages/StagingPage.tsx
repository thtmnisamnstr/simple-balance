import { Link, useSearchParams } from "../router.js";
import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  ArrowLeftRight,
  CheckCheck,
  CircleAlert,
  ClipboardList,
  Copy,
  CopyCheck,
  LayoutTemplate,
  Pencil,
  Plus,
  Repeat,
  Trash2,
  Unlink,
} from "lucide-react";
import { useEffect, useId, useMemo, useRef, useState } from "react";
import type { FormEvent } from "react";
import {
  isoDateSchema,
  transactionDraftSchema,
  type CategoryKind,
  type EntryType,
  type ProposalSummary,
} from "../../shared/domain.js";
import { cleanHumanName, normalizeHumanName } from "../../shared/names.js";
import { unfiled } from "../../shared/category-suggestions.js";
import { unfiledLabel } from "../../shared/adjustment.js";
import {
  accountDatesIn,
  agreedAccountsSentence,
  agreedBalancesAmong,
} from "../../shared/reconciliation.js";
import {
  api,
  ApiClientError,
  apiStreamed,
  json,
  queryString,
  leftRowsOut,
  writeDidNotHappen,
  type Account,
  type Category,
  type ImportBatchSummary,
  type PaginatedPage,
  type Page,
  type Session,
  type StagedBulkEditPatch,
  type StagedBulkEditResult,
  type StagedBulkEditSelection,
  type StagedTransaction,
} from "../api.js";
import {
  Alert,
  Badge,
  BulkEditToggle,
  Button,
  ConfirmDialog,
  DateRangeBar,
  EmptyState,
  Input,
  Modal,
  PageHeader,
  Pagination,
  ProgressBar,
  progressLabel,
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
} from "../components.js";
import {
  FIGURES,
  formatDate,
  formatTimestamp,
  moneyLabel,
  movementSign,
  signedMoney,
} from "../money.js";
import { useTimezone } from "../timezone.js";
import {
  CategoryKindQuestion,
  CategoryPicker,
  PayeeInput,
  RecurrenceForm,
  type SavedEntry,
  TemplateForm,
  TransactionForm,
  usePayeeSuggestions,
} from "../forms.js";
import {
  MAX_BULK_SELECTION_ENTRIES,
  PROGRESS_STREAM_MIN_ROWS,
  type StageSortField,
} from "../../shared/domain.js";
import { MoneyInput } from "../MoneyInput.js";
import {
  type Notice,
  NoticeAlert,
  outsideRange,
  rowName,
  savedElsewhereNotice,
  savedNotice,
  savedRecurrenceNotice,
  savedTemplateNotice,
} from "../notice.js";
import { progressFraction, type ProgressEvent } from "../../shared/progress.js";
import { useDateRange } from "../date-range.js";
import {
  asCategoryKind,
  draftForTransactionForm,
  stagedCategoryLabel,
  stagedDraftAddsCategory,
  recurrenceShapeFromDraft,
  stagedLegs,
  stagedMovedParts,
  stagedOnlyMoved,
  stagedRowTags,
  stagedString,
  stagedStrings,
  summarizeStagedDraft,
  templateDraftFromDraft,
} from "../staged-draft.js";
import { splitInWords } from "../split-parts.js";
import { newIdempotencyKey, retainedIdempotencyKey } from "../idempotency.js";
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
} from "../bulk-edit.js";
import { useDebounced } from "../debounce.js";
import { shownDraftTags } from "../tag-choice.js";
import { EntryMarks, useTags } from "../tags.js";
import { listNarrowingQuery, typeNamed } from "../narrowing.js";
import { AccountFilter, TagFilter, UncategorizedOnly } from "../SetFilter.js";
import { emptyScreen, waysOut } from "../list-filters.js";
import { addEntryProps, useFreeze } from "../writable-accounts.js";
import { transactionTypeLabels } from "./TemplatesPage.js";
import { ProposedChanges } from "../ProposedChanges.js";
import { payeeOf, SuggestedCategoriesQuestion, SuggestedCategory } from "../SuggestedCategories.js";
import { UndoJoin } from "../TransferJoin.js";

/** The four cells a staged row edits in place. */
type InlineField = "date" | "payee" | "category" | "amount";
/** What a staged row's own buttons do to it. */
type RowAction = "commit" | "delete";

/** What is being committed: one row from its own button, or every ticked one. */
type CommitFrom = "row" | "selection";
/** A commit carries the suggestions somebody said to use, by staged id. */
type BulkAction = {
  rows: StagedTransaction[];
  action: RowAction;
  suggestedCategories?: Record<string, string>;
};
/** With the answer about copies as it was on screen, so one sent again is the same. */
type SelectionAction = BulkAction & { allowDuplicates?: boolean };

/**
 * Whether a commit that failed may have written some of its rows, or all of
 * them. Pressed again it is sent as it was, under its own key, which is what
 * finishes it: asking about the rows first would be refused for the ones that
 * are already in.
 */
const mayBeWritten = (error: Error | null) => Boolean(error) && !writeDidNotHappen(error);
const sameRows = (before: readonly StagedTransaction[], now: readonly StagedTransaction[]) =>
  before.length === now.length &&
  before.every(
    ({ id, version }, index) => id === now[index]!.id && version === now[index]!.version,
  );

function stageSummary(stage: StagedTransaction, accounts: Account[]) {
  return summarizeStagedDraft(stage.draft, accounts);
}

// Mirrors the server cap, which also sizes the bulk request body limit.
const MAX_BULK_STAGES = MAX_BULK_SELECTION_ENTRIES;
const STAGE_PAGE_SIZE = 100;
const SELECT_ALL_FETCH_SIZE = 200;

/**
 * Which account field a draft carries follows from its type, so a row that is
 * neither a deposit nor a withdrawal has no side to move an account to. A row a
 * parser could not read may carry no type at all, which is exactly the row
 * somebody opened this queue to repair.
 */
const draftType = (stage: StagedTransaction) => stagedString(stage.draft.type).trim();
const isOneSided = (stage: StagedTransaction) =>
  draftType(stage) === "deposit" || draftType(stage) === "withdrawal";
const stageLegs = (stage: StagedTransaction) => stagedLegs(stage.draft.legs);

const statuses = [
  ["valid", "Ready to commit"],
  ["invalid", "Needs attention"],
  ["duplicate", "Possible duplicate"],
  ["transfer", "Possible transfer"],
] as const;

export default function StagingPage() {
  const timezone = useTimezone();
  // Keyed by id and holding the row, so a selection that spans pages keeps the
  // versions and validation flags the bulk actions need after paging away.
  const [selected, setSelected] = useState<Map<string, StagedTransaction>>(() => new Map());
  const [page, setPage] = useState(1);
  const bulkRemoval = useConfirm<number>();
  const rowRemoval = useConfirm<StagedTransaction>();
  const duplicate = useConfirm<StagedTransaction>();
  const [undoing, setUndoing] = useState<string | null>(null);
  const [editing, setEditing] = useState<StagedTransaction | "new" | null>(null);
  const [cloning, setCloning] = useState<StagedTransaction | null>(null);
  const [savingTemplate, setSavingTemplate] = useState<StagedTransaction | null>(null);
  const [savingRecurrence, setSavingRecurrence] = useState<StagedTransaction | null>(null);
  const recurrenceSeed = savingRecurrence ? draftForTransactionForm(savingRecurrence.draft) : null;
  const [search, setSearch] = useState("");
  const settledSearch = useDebounced(search);
  // Seeded from the link the import hands over, so arriving from an import
  // opens the queue on the rows that just landed rather than on everything
  // ever staged.
  const [searchParams] = useSearchParams();
  // Under the key Transactions uses. Accounts links here when an account
  // cannot be archived or deleted for the rows that name it.
  const [validity, setValidity] = useState<string>(
    () => statuses.find(([value]) => value === searchParams.get("status"))?.[0] ?? "",
  );
  const idsUnder = (key: string) => (searchParams.get(key) ?? "").split(",").filter(Boolean);
  const [accountIds, setAccountIds] = useState<string[]>(() => idsUnder("accounts"));
  // Under the keys Transactions uses for these too, so the "Review" beside a row
  // waiting on a narrowed list opens the queue narrowed the same way.
  const [tagIds, setTagIds] = useState<string[]>(() => idsUnder("tags"));
  // `typeFilter` rather than `type`, which is what Templates and Recurring call
  // theirs: the row map below binds `const type` for the draft's own type, so a
  // state named `type` would be shadowed exactly where the two are easiest to
  // confuse.
  const [typeFilter, setTypeFilter] = useState(() => typeNamed(searchParams.get("type")));
  const [uncategorized, setUncategorized] = useState(
    () => searchParams.get("uncategorized") === "1",
  );
  const byAccount = accountIds.length > 0;
  const byTag = tagIds.length > 0;
  const [importBatchId, setImportBatchId] = useState(() => searchParams.get("importBatchId") ?? "");
  const [recurrenceId, setRecurrenceId] = useState(() => searchParams.get("recurrenceId") ?? "");
  const [clientId, setClientId] = useState(() => searchParams.get("clientId") ?? "");
  // What opens this list again, for the review to come back with. All but the
  // range are read from the page and not from its address, which keeps the ones
  // it arrived with when somebody picks others. The search is left off: it is
  // out of somebody's ledger, and an address keeps none of that.
  const listAgain = queryString({
    preset: searchParams.get("preset"),
    start: searchParams.get("start"),
    end: searchParams.get("end"),
    accounts: accountIds.join(","),
    type: typeFilter,
    tags: tagIds.join(","),
    uncategorized: uncategorized ? "1" : "",
    status: validity,
    importBatchId,
    recurrenceId,
    clientId,
  });
  const reviewing = (what: "duplicates" | "transfers", stageId?: string) => ({
    pathname: `/staged/${what}${stageId ? `/${stageId}` : ""}`,
    search: listAgain,
  });
  const [allowDuplicates, setAllowDuplicates] = useState(false);
  const [bulkEditing, setBulkEditing] = useState(false);
  const [bulkEnabled, setBulkEnabled] = useState(emptyBulkEditEnabled);
  const [bulkValues, setBulkValues] = useState(emptyBulkEditValues);
  const setBulkFieldEnabled = (field: BulkEditField, on: boolean) =>
    setBulkEnabled((current) => ({ ...current, [field]: on }));
  const setBulkFieldValues = (patch: Partial<BulkEditValues>) =>
    setBulkValues((current) => ({ ...current, ...patch }));
  // One slot for what the last press did, cleared as the next one starts. Three,
  // each cleared by its own kind of press, stood beside a later answer as though
  // they were about it. It takes focus, because a finished action on the queue
  // usually takes the button that ran it with it (`web.md` 13.3).
  const [notice, setNotice] = useState<Notice | null>(null);
  // Whether anything but the date range is narrowing this queue. The range is
  // left out because every view carries one, so counting it would report an
  // empty queue as a filtered one.
  // Nine controls, all of them on the bar above the list, and the last three
  // seeded from the link an import, a recurrence or an agent's page hands over — so arriving
  // here with nothing matching is the common case rather than an edge. In the
  // order they sit on the bar, because that is the order the way out is read
  // in.
  const { narrowed, ways } = emptyScreen([
    { set: Boolean(settledSearch), clear: "clear the search" },
    { set: Boolean(typeFilter), clear: "clear the type filter" },
    { set: Boolean(validity), clear: "clear the status filter" },
    { set: byAccount, clear: "clear the account filter" },
    { set: byTag, clear: "clear the tag filter" },
    { set: uncategorized, clear: "turn off Uncategorized only" },
    { set: Boolean(importBatchId), clear: "clear the import batch filter" },
    { set: Boolean(recurrenceId), clear: "show everything rather than one recurring transaction" },
    { set: Boolean(clientId), clear: "show everything rather than one agent's rows" },
  ]);
  const payeeListId = useId();
  const issueIdPrefix = useId();
  const { start, end } = useDateRange();
  const queryClient = useQueryClient();
  const bulkCommitKeys = useRef(new Map<string, string>());
  const rowCommitKeys = useRef(new Map<string, string>());
  const bulkEditKeys = useRef(new Map<string, string>());
  const batchPages = useInfiniteQuery({
    queryKey: ["import-batches", "active"],
    initialPageParam: undefined as string | undefined,
    queryFn: ({ pageParam, signal }) =>
      api<Page<ImportBatchSummary>>(
        `/api/v1/import-batches?${queryString({
          cursor: pageParam,
          limit: "50",
        })}`,
        { signal },
      ),
    getNextPageParam: (lastPage) => lastPage.nextCursor ?? undefined,
  });
  const [sort, setSort] = useState<SortState<StageSortField>>({
    field: "date",
    direction: "desc",
  });
  // Reordering re-cuts the pages, so start again from the first one.
  const applySort = (next: SortState<StageSortField>) => {
    setSort(next);
    setPage(1);
  };
  const stageQuery = {
    search: settledSearch || undefined,
    type: typeFilter || undefined,
    validity: validity || undefined,
    ...listNarrowingQuery({ accountIds, tagIds }),
    uncategorized: uncategorized ? "true" : undefined,
    importBatchId: importBatchId || undefined,
    recurrenceId: recurrenceId || undefined,
    clientId: clientId || undefined,
    start,
    end,
    limit: String(STAGE_PAGE_SIZE),
  };
  /**
   * How many rows look like copies of something, whatever this list is filtered
   * to. Its own count rather than a read of the page on screen, because the
   * offer to work through them is about the whole queue and should not appear
   * and vanish as somebody narrows the view.
   */
  const duplicateCount = useQuery({
    queryKey: ["staged", "duplicates", "count"],
    queryFn: () =>
      api<PaginatedPage<StagedTransaction>>(
        `/api/v1/staged-transactions?${queryString({
          validity: "duplicate",
          limit: "1",
        })}`,
      ).then((page) => page.totalCount),
  });
  const transferCount = useQuery({
    queryKey: ["staged", "transfer", "count"],
    queryFn: () =>
      api<PaginatedPage<StagedTransaction>>(
        `/api/v1/staged-transactions?${queryString({ validity: "transfer", limit: "1" })}`,
      ).then((page) => page.totalCount),
  });

  const stagePages = useQuery({
    queryKey: ["staged", stageQuery, page, sort],
    queryFn: ({ signal }) =>
      api<PaginatedPage<StagedTransaction>>(
        `/api/v1/staged-transactions?${queryString({
          ...stageQuery,
          page: String(page),
          sort: sort.field,
          direction: sort.direction,
        })}`,
        { signal },
      ),
    placeholderData: (previous) => previous,
  });
  const stages = useMemo(() => stagePages.data?.items ?? [], [stagePages.data]);
  const batches = useMemo(
    () => batchPages.data?.pages.flatMap((page) => page.items) ?? [],
    [batchPages.data],
  );
  const proposals = useQuery({
    queryKey: ["proposals"],
    queryFn: () => api<Page<ProposalSummary>>("/api/v1/proposals"),
  });
  const accounts = useQuery({
    queryKey: ["accounts"],
    queryFn: () => api<Account[]>("/api/v1/accounts"),
  });
  const { refusal: frozenRefusal } = useFreeze(accounts.data);
  const categories = useQuery({
    // Archived ones included, as the transaction browser does. A recurrence can
    // propose a row filed under a category retired since, and leaving it out of
    // this list rendered that row as Uncategorized with a blank category field
    // in its editor: the one row somebody opened this queue to repair, showing
    // the wrong thing about itself.
    queryKey: ["categories", true],
    queryFn: () => api<Category[]>("/api/v1/categories?includeArchived=true"),
  });
  // A staged draft names its category by id, so the queue needs the list to
  // show a name instead of a UUID.
  const categoryNames = useMemo(
    () => new Map((categories.data ?? []).map((category) => [category.id, category.name])),
    [categories.data],
  );
  // As the list has them now where it has them: an edit answers before the queue
  // has been asked again what a row looks like, and one ticked as a possible
  // duplicate went on being one after it was put right.
  const selectedRows = useMemo(() => {
    const listed = new Map(stages.map((stage) => [stage.id, stage]));
    return [...selected.values()].map((held) => {
      const now = listed.get(held.id);
      return now?.version === held.version ? now : held;
    });
  }, [selected, stages]);
  const selectableRows = stages;

  const payeeSuggestions = usePayeeSuggestions(bulkValues.payee, bulkEditing && bulkEnabled.payee);
  /**
   * Which selection a walk over every matching row is for. A filter changed or
   * the selection cleared while one is under way moves it on, or the rows of the
   * filter before came back ticked under this one, a press away from being
   * committed or deleted.
   */
  const walk = useRef(0);

  useEffect(() => {
    // A selection is accumulated rather than worked out, so there is nothing to
    // derive during render; and there is no event to hang this on either. The
    // search settles on a debounce timer and the date range is shared with the
    // rest of the app, so neither arrives through a handler on this page.
    // Watching the filters themselves is what makes every route to a new one
    // drop the selection, rather than only the ones somebody remembered.
    // oxlint-disable-next-line react/set-state-in-effect
    setSelected(new Map());
    walk.current += 1;
    setAllowDuplicates(false);
    setBulkEditing(false);
    // One about the selection goes with it. What a press did stays true.
    setNotice((current) => (current?.kind === "info" ? null : current));
    setPage(1);
  }, [
    settledSearch,
    typeFilter,
    validity,
    accountIds,
    tagIds,
    uncategorized,
    importBatchId,
    recurrenceId,
    clientId,
    start,
    end,
  ]);

  /**
   * Read again everything a commit or a delete here can change. The categories
   * too, because a row may name one nobody had, and the next row from its payee
   * is then offered it by an id this page could put no name to.
   */
  const refreshAfter = () =>
    Promise.all(
      [
        ["staged"],
        ["import-batches"],
        ["transactions"],
        ["accounts"],
        ["categories"],
        ["summary"],
        ["budgets"],
        ["forecast"],
      ].map((queryKey) => queryClient.invalidateQueries({ queryKey })),
    );
  /**
   * One press answers for itself. What the last one said, and what it was
   * refused for, stood beside this one's result as though they were about it.
   * One that is still running is left to say how it went, and the one that has
   * just started is not among those named here: resetting it forgets it.
   */
  const clearLastAnswer = (...others: { isPending: boolean; reset: () => void }[]) => {
    setNotice(null);
    setInlineError("");
    for (const last of others) if (!last.isPending) last.reset();
  };

  // Beside the mutation rather than inside it: a mutation reports pending or
  // settled and has no channel for anything in between, and this arrives four
  // times a second while one is in flight.
  const [commitProgress, setCommitProgress] = useState<ProgressEvent | null>(null);
  /** The questions still to be answered, the first of them on screen. */
  const [asking, setAskingAbout] = useState<
    {
      rows: StagedTransaction[];
      commit: (suggestedCategories?: Record<string, string>) => void;
    }[]
  >([]);
  const askingAbout = asking[0];
  const answered = () => setAskingAbout((waiting) => waiting.slice(1));

  /**
   * The balances somebody agreed that these rows have just changed. Said after
   * and not asked before: nothing here was in the books to be agreed about.
   */
  const agreedByCommitting = (rows: readonly StagedTransaction[]) => {
    const drafts = rows.flatMap(({ draft }) => {
      const read = transactionDraftSchema.safeParse(draft);
      return read.success ? [read.data] : [];
    });
    const changed = agreedBalancesAmong(accounts.data ?? [], accountDatesIn(drafts), null);
    return agreedAccountsSentence(changed, FIGURES) ?? [];
  };

  const bulkMutation = useMutation({
    // The rows that were asked about, not the selection as it is by now. A
    // search settles on a timer, which can empty the selection behind a question.
    mutationFn: ({ rows, action, suggestedCategories, allowDuplicates }: SelectionAction) => {
      const expectedVersions = Object.fromEntries(rows.map((stage) => [stage.id, stage.version]));
      if (action === "delete") {
        return api("/api/v1/staged-transactions/bulk-delete", {
          ...json({
            stagedIds: rows.map((stage) => stage.id),
            expectedVersions,
          }),
        });
      }
      const payload = {
        stagedIds: rows.map((stage) => stage.id),
        expectedVersions,
        allowDuplicates,
        suggestedCategories,
        dryRun: false,
      };
      const request = json({
        ...payload,
        idempotencyKey: retainedIdempotencyKey(bulkCommitKeys.current, payload),
      });
      // The selection is counted here, so a commit small enough to finish
      // before a bar could be read never asks for frames at all. The import
      // cannot do this — it has not parsed the file yet — and asks every time.
      if (rows.length < PROGRESS_STREAM_MIN_ROWS) {
        return api("/api/v1/staged-transactions/commit", request);
      }
      return apiStreamed("/api/v1/staged-transactions/commit", request, setCommitProgress);
    },
    // Cleared here as well as in onSettled, because onSettled runs after
    // onSuccess has awaited six refetches — long enough for the finished bar
    // and the result to sit on screen together.
    onMutate: (): void => clearLastAnswer(suggestionCheck, rowMutation),
    onSuccess: async (_result, { rows, action }) => {
      setCommitProgress(null);
      bulkCommitKeys.current.clear();
      // Counted before the selection is emptied, and said out loud, because
      // the bar that held the button has gone by the time this renders.
      //
      // Counted from the selection rather than read off the reply, which is
      // why the reply's per-row halves go unread (`web.md` 11.9): a delete's
      // `deletedIds` and a commit's `committed[].stagedId` each name exactly
      // the rows selected, since either that left one out is refused, and the
      // queue is read again below, which is where each row's absence is shown.
      setNotice({
        kind: "success",
        message: [
          `${formatCount(rows.length)} staged ${rows.length === 1 ? "row" : "rows"} ${
            action === "commit" ? "committed" : "deleted"
          }.`,
          action === "commit" ? agreedByCommitting(rows) : [],
        ]
          .flat()
          .join(" "),
      });
      setSelected(new Map());
      setAllowDuplicates(false);
      await refreshAfter();
    },
    // What is left is in the queue as it is now, and choosing it again is what
    // the next attempt needs. The same goes for a row somebody changed since it
    // was ticked, or that has left the queue: the selection holds the row it was
    // ticked as, so every press after the first sent what had just been refused.
    onError: async (error) => {
      const moved =
        error instanceof ApiClientError && ["STALE_VERSION", "NOT_FOUND"].includes(error.code);
      if (!moved && !leftRowsOut(error)) return;
      setSelected(new Map());
      await queryClient.invalidateQueries({ queryKey: ["staged"] });
    },
    onSettled: () => setCommitProgress(null),
  });

  const selectedTransferCount = selectedRows.filter(
    (stage) => draftType(stage) === "transfer",
  ).length;
  const selectionContainsTransfers = selectedTransferCount > 0;
  const selectedSplitCount = selectedRows.filter((stage) => stageLegs(stage).length > 0).length;
  const selectionContainsSplits = selectedSplitCount > 0;
  // Rows the parser could not type at all. An account can still be set on them,
  // but only in the same edit that says which way the money went.
  const selectedUntypedCount = selectedRows.filter(
    (stage) => !isOneSided(stage) && draftType(stage) !== "transfer",
  ).length;
  const accountNeedsType = selectedUntypedCount > 0 && !bulkEnabled.type;
  // A row that names no account has no currency to keep, and an account is
  // exactly what such a row is waiting for.
  const selectedCurrencies = [
    ...new Set(
      selectedRows.flatMap(({ draft }) =>
        (accounts.data ?? [])
          .filter(({ id }) => id === draft.fromAccountId || id === draft.toAccountId)
          .map(({ currency }) => currency),
      ),
    ),
  ];
  const mixedCurrencies = selectedCurrencies.length > 1;
  const accountChangeUnavailable = selectionContainsTransfers || mixedCurrencies;
  const accountUnavailableBecause = selectionContainsTransfers
    ? "Account cannot be edited across the selection while a transfer is in it."
    : "Account cannot be edited across a selection in more than one currency.";
  const categoryChangeUnavailable = selectionContainsSplits;
  const categoryChangeBlocked = bulkEnabled.categoryId && categoryChangeUnavailable;
  const accountChangeBlocked =
    bulkEnabled.accountId &&
    (accountChangeUnavailable || accountNeedsType || !bulkValues.accountId);
  const typeChangeUnavailable = selectionContainsTransfers || selectionContainsSplits;
  const typeChangeBlocked = bulkEnabled.type && typeChangeUnavailable;
  const { tags } = useTags();
  const bulkTags = bulkTagPatch(bulkEnabled, bulkValues, tags);
  const hasEnabledBulkField = bulkEditFields.some((field) => bulkEnabled[field]);
  const canSubmitBulkEdit =
    selectedRows.length > 0 &&
    hasEnabledBulkField &&
    (!bulkEnabled.date || /^\d{4}-\d{2}-\d{2}$/.test(bulkValues.date)) &&
    (!bulkEnabled.payee || Boolean(bulkValues.payee.trim())) &&
    !bulkTags.blockedBecause &&
    !accountChangeBlocked &&
    !categoryChangeBlocked &&
    !typeChangeBlocked;
  /**
   * The first unmet condition, in the order the form asks for them.
   *
   * `web.md` 12.3 wants the first rather than all of them. One fixed sentence
   * over a seven-conjunct predicate told somebody who had changed a field and
   * mistyped a date to change a field.
   */
  const bulkEditBlockedBecause =
    selectedRows.length === 0
      ? "Select at least one row."
      : !hasEnabledBulkField
        ? "Change at least one field above."
        : bulkEnabled.date && !/^\d{4}-\d{2}-\d{2}$/.test(bulkValues.date)
          ? "Give the date as YYYY-MM-DD."
          : bulkEnabled.payee && !bulkValues.payee.trim()
            ? "Give the payee a name."
            : bulkTags.blockedBecause
              ? bulkTags.blockedBecause
              : accountChangeBlocked
                ? // Each cause its own sentence. One about currency, copied from the
                  // register, was false on the ordinary path of turning the field
                  // on before choosing an account.
                  accountChangeUnavailable
                  ? accountUnavailableBecause
                  : accountNeedsType
                    ? "Some selected rows have no type yet. Turn on Change type to set an account on them."
                    : "Choose an account."
                : categoryChangeBlocked
                  ? "A split cannot be flattened into one category."
                  : typeChangeBlocked
                    ? selectionContainsTransfers
                      ? "A transfer cannot become a deposit or a withdrawal."
                      : "A split cannot change direction, because each leg's category was chosen for the way it runs."
                    : undefined;

  const bulkEditMutation = useMutation<
    StagedBulkEditResult,
    Error,
    {
      selection: StagedBulkEditSelection;
      patch: StagedBulkEditPatch;
      idempotencyKey: string;
      dryRun: false;
    }
  >({
    mutationFn: (request) =>
      api<StagedBulkEditResult>("/api/v1/staged-transactions/bulk-edit", {
        ...json(request),
      }),
    onMutate: (): void => clearLastAnswer(bulkMutation, rowMutation, suggestionCheck),
    onSuccess: async (result) => {
      bulkEditKeys.current.clear();
      setBulkEditing(false);
      setSelected(new Map());
      // The counts, not the rows. The reply's `items` carry each row's
      // `issueCount` and `possiblyDuplicate`, and the queue read again below
      // shows both on the row itself — its issues and its duplicate badge —
      // which is where somebody looks for them rather than in a sentence.
      setNotice({
        kind: "info",
        message: `${formatCount(result.updatedCount)} staged row${
          result.updatedCount === 1 ? "" : "s"
        } updated. ${formatCount(result.validCount)} ready to commit, ${formatCount(
          result.invalidCount,
        )} still needing attention.`,
      });
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ["staged"] }),
        queryClient.invalidateQueries({ queryKey: ["payees"] }),
        queryClient.invalidateQueries({ queryKey: ["categories"] }),
        queryClient.invalidateQueries({ queryKey: ["tags"] }),
      ]);
    },
    // Otherwise a selection that went stale stays on screen and every retry
    // fails against the same versions, with nothing saying why.
    onError: async (error) => {
      if (error instanceof ApiClientError && error.code === "STALE_VERSION") {
        setBulkEditing(false);
        setSelected(new Map());
        setNotice({
          kind: "info",
          message: "A selected row changed. Review the refreshed queue and select the rows again.",
        });
        await queryClient.invalidateQueries({ queryKey: ["staged"] });
      } else if (leftRowsOut(error)) {
        setBulkEditing(false);
        setSelected(new Map());
        setNotice({ kind: "info", message: error.message });
      }
    },
  });

  const openBulkEditor = () => {
    bulkEditMutation.reset();
    setBulkEnabled(emptyBulkEditEnabled());
    setBulkValues(emptyBulkEditValues());
    setNotice(null);
    setBulkEditing(true);
  };

  const closeBulkEditor = () => {
    setBulkEditing(false);
    bulkEditMutation.reset();
  };

  const submitBulkEdit = (event?: FormEvent<HTMLFormElement>) => {
    event?.preventDefault();
    if (!canSubmitBulkEdit) return;
    const request: { selection: StagedBulkEditSelection; patch: StagedBulkEditPatch } = {
      selection: {
        mode: "ids",
        items: selectedRows.map((stage) => ({
          id: stage.id,
          expectedVersion: stage.version,
        })),
      },
      patch: {
        ...(bulkEnabled.date ? { date: bulkValues.date } : {}),
        ...(bulkEnabled.payee ? { payee: bulkValues.payee.trim() } : {}),
        ...(bulkEnabled.categoryId ? { categoryId: bulkValues.categoryId || null } : {}),
        ...(bulkEnabled.accountId ? { accountId: bulkValues.accountId } : {}),
        ...(bulkEnabled.description ? { description: bulkValues.description.trim() || null } : {}),
        ...(bulkEnabled.notes ? { notes: bulkValues.notes.trim() || null } : {}),
        ...(bulkEnabled.type ? { type: bulkValues.type } : {}),
        ...bulkTags.patch,
      },
    };
    // By what was asked: one whose answer was lost is asked again as itself, and
    // one with a field changed since is another edit.
    bulkEditMutation.mutate({
      ...request,
      idempotencyKey: retainedIdempotencyKey(bulkEditKeys.current, request),
      dryRun: false,
    });
  };

  const allSelected =
    Boolean(selectableRows.length) && selectableRows.every((stage) => selected.has(stage.id));
  const someSelected = selectableRows.some((stage) => selected.has(stage.id));
  const totalMatching = stagePages.data?.totalCount ?? stages.length;
  const selectableTotal = Math.min(totalMatching, MAX_BULK_STAGES);
  const allMatchingSelected = selectableTotal > 0 && selected.size >= selectableTotal;
  // Worth offering whenever the filtered list reaches past the rows on screen.
  const canSelectAllMatching =
    Boolean(selectableRows.length) && totalMatching > stages.length && !allMatchingSelected;
  const [selectingAll, setSelectingAll] = useState(false);

  /**
   * Staged commits and deletes are explicit-ID, so whole-list selection walks
   * the pages and keeps the rows, rather than handing the server a filter. The
   * rows are collected directly instead of through the table query so the page
   * on screen never changes underneath the user.
   */
  const selectAllMatching = async () => {
    const mine = (walk.current += 1);
    setSelectingAll(true);
    setNotice(null);
    try {
      const collected = new Map<string, StagedTransaction>();
      for (let current = 1; collected.size < MAX_BULK_STAGES; current += 1) {
        const result = await api<PaginatedPage<StagedTransaction>>(
          `/api/v1/staged-transactions?${queryString({
            ...stageQuery,
            // Collect in the largest pages the API allows; this walk is
            // independent of the page size shown in the table.
            limit: String(SELECT_ALL_FETCH_SIZE),
            page: String(current),
          })}`,
        );
        if (walk.current !== mine) return;
        for (const stage of result.items) {
          if (collected.size >= MAX_BULK_STAGES) break;
          collected.set(stage.id, stage);
        }
        if (current >= result.totalPages || !result.items.length) break;
      }
      setSelected(collected);
      // Truncation is said out loud. "All 25,000 matching selected" when only
      // 10,000 were taken is the kind of wrong that is only discovered by the
      // rows that were left behind.
      if (collected.size < totalMatching) {
        setNotice({
          kind: "info",
          message: `${formatCount(collected.size)} of ${formatCount(totalMatching)} matching rows selected, which is as many as one action covers. Deal with these, then select the rest.`,
        });
      }
    } catch (error) {
      if (walk.current !== mine) return;
      // Without this the walk rejects into nothing and the bar simply stops
      // growing, with no way to tell that from having finished.
      setNotice({
        kind: "info",
        message:
          error instanceof Error
            ? `Could not select every matching row: ${error.message}`
            : "Could not select every matching row.",
      });
    } finally {
      setSelectingAll(false);
    }
  };
  const invalidSelected = selectedRows.some((stage) => stage.validationIssues.length);
  const isPossibleDuplicate = (stage: StagedTransaction) =>
    Boolean(stage.duplicateOfId) ||
    Boolean(stage.likelyDuplicateOfId) ||
    Boolean(stage.repeatsStagedRow);
  const duplicateSelected = selectedRows.some(isPossibleDuplicate);
  const duplicateCommitError =
    bulkMutation.error instanceof ApiClientError && bulkMutation.error.code === "DUPLICATE";
  const asksAboutCopies = duplicateSelected || duplicateCommitError;

  /**
   * Click-to-edit for the four fields a queue pass actually touches.
   *
   * The queue is where imports get repaired, and repairing a date or a payee
   * through the full modal is four clicks for a one-word change. The editors
   * are the modal's own — PayeeInput and CategoryPicker, not copies — and the
   * write is the same PUT the modal sends, version and all, so everything the
   * server enforces about a draft is enforced here identically. Splits keep
   * their category and amount edits in the modal (they live on the legs), and
   * a transfer's category likewise stays out (it has none by design).
   */
  const [inline, setInline] = useState<{
    id: string;
    field: InlineField;
    value: string;
    categoryName: string;
    /** What kind to make a category that is not here yet, as `CategoryKindQuestion` asks. */
    categoryKind: CategoryKind | "";
  } | null>(null);
  const [inlineError, setInlineError] = useState("");
  // A ref, not isPending: Enter commits, and the blur that follows a click
  // away can run before the render that would set isPending — two identical
  // PUTs, the second refused as stale by the version the first just bumped.
  // The id of the row being saved, for the same reason: a commit pressed on the
  // way out of a cell asks before that render too.
  const inlineInFlight = useRef<string | null>(null);
  // Escape's other half: removing a focused editor fires a browser blur, and
  // the blur handler's closure still holds the pre-Escape state — so without
  // this, canceling could commit. Set before the state change, read first.
  const inlineCanceled = useRef(false);
  // Where focus goes when an editor closes. Commit, refusal and Escape all
  // removed the focused element and stranded keyboard users on <body>; the
  // trigger the editor replaced is the honest place to land.
  const focusAfterInline = useRef<{ id: string; field: string } | null>(null);
  useEffect(() => {
    if (inline || !focusAfterInline.current) return;
    const { id, field } = focusAfterInline.current;
    focusAfterInline.current = null;
    document.querySelector<HTMLButtonElement>(`[data-inline-trigger="${field}:${id}"]`)?.focus();
  });
  const saveDraft = ({
    stage,
    draft,
  }: {
    stage: StagedTransaction;
    draft: Record<string, unknown>;
  }) =>
    api<StagedTransaction>(`/api/v1/staged-transactions/${stage.id}`, {
      ...json({ draft, expectedVersion: stage.version }),
      method: "PUT",
    });
  /**
   * A row as it was just saved, wherever this page holds it.
   *
   * A ticked row is held as it was ticked, so that a commit is refused if
   * somebody else changed it since. This change was made here, a press before
   * the commit, and holding on to the old version refused that. The listed row
   * is the same until the queue is read again, which is long enough to press
   * its own Commit.
   */
  const takeSavedRow = (saved: StagedTransaction) => {
    const { draft, version, validationIssues, duplicateOfId, suggestedCategory } = saved;
    const now = { draft, version, validationIssues, duplicateOfId, suggestedCategory };
    setSelected((current) => {
      const held = current.get(saved.id);
      // A save says nothing of what the row resembles, and it may leave the list
      // with the next read. The server refuses a commit that repeats something.
      const unknown = { likelyDuplicateOfId: null, repeatsStagedRow: false };
      return held ? new Map(current).set(saved.id, { ...held, ...now, ...unknown }) : current;
    });
    queryClient.setQueryData<PaginatedPage<StagedTransaction>>(
      ["staged", stageQuery, page, sort],
      (listed) =>
        listed && {
          ...listed,
          items: listed.items.map((stage) =>
            stage.id === saved.id && stage.version < version ? { ...stage, ...now } : stage,
          ),
        },
    );
  };
  const inlineMutation = useMutation({
    mutationFn: (change: {
      stage: StagedTransaction;
      draft: Record<string, unknown>;
      field: InlineField;
    }) => saveDraft(change),
    onSuccess: async (saved, variables) => {
      inlineInFlight.current = null;
      takeSavedRow(saved);
      // Only the editor this write belongs to — the cell, not the row. A
      // second editor opened while the PUT was in flight is somebody already
      // doing the next thing, and closing it under them threw their
      // keystrokes away.
      setInline((current) =>
        current && current.id === variables.stage.id && current.field === variables.field
          ? null
          : current,
      );
      setInlineError("");
      focusAfterInline.current = { id: variables.stage.id, field: variables.field };
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ["staged"] }),
        queryClient.invalidateQueries({ queryKey: ["categories"] }),
        queryClient.invalidateQueries({ queryKey: ["tags"] }),
        queryClient.invalidateQueries({ queryKey: ["payees"] }),
      ]);
    },
    // The editor closes either way: the message says why the change did not
    // take, and the list refetches so the row shows what the server really
    // holds — a version conflict means somebody else moved it.
    onError: async (cause: Error, variables) => {
      inlineInFlight.current = null;
      setInline((current) =>
        current && current.id === variables.stage.id && current.field === variables.field
          ? null
          : current,
      );
      setInlineError(cause.message);
      focusAfterInline.current = { id: variables.stage.id, field: variables.field };
      await queryClient.invalidateQueries({ queryKey: ["staged"] });
    },
  });
  /**
   * The kind the category cell's name would be created as, and null when it
   * would create nothing: the answer given under the cell, or the row's own
   * direction, which is the answer that starts out chosen.
   */
  const newCategoryKindOf = (
    stage: StagedTransaction,
    cell: { value: string; categoryName: string; categoryKind: CategoryKind | "" },
  ): CategoryKind | null => {
    const name = normalizeHumanName(cell.categoryName);
    const known = categories.data?.some((category) => normalizeHumanName(category.name) === name);
    if (cell.value || !name || known || !isOneSided(stage)) return null;
    return cell.categoryKind || (draftType(stage) === "deposit" ? "income" : "expense");
  };
  const commitInline = (stage: StagedTransaction, value = inline?.value ?? "") => {
    if (!inline || inlineInFlight.current || inlineCanceled.current) return;
    const source = stage.draft as Record<string, unknown>;
    // Emptying a date or an amount in place reads as abandoning the edit, not
    // as a request to erase the field: the modal is where a deliberate clear
    // belongs, beside everything else the emptiness affects.
    if ((inline.field === "date" || inline.field === "amount") && !value.trim()) {
      cancelInline();
      return;
    }
    const draft = { ...source };
    if (inline.field === "date") draft.date = value;
    if (inline.field === "payee") draft.payee = value;
    if (inline.field === "amount") draft.amount = value;
    if (inline.field === "category") {
      // The picker's contract: an id when the name matched a live category,
      // otherwise the name travels and the commit resolves or creates it.
      // Both keys are settled here so the draft never carries two answers.
      draft.categoryId = value || null;
      draft.categoryName = value ? null : inline.categoryName.trim() || null;
      // The stored categoryKind goes ONLY when the category really changed, or
      // when the question under it was answered: it was somebody's answer about
      // the old name, and riding along with a new one it would file a brand-new
      // category on a side nobody chose here. On an untouched blur it stays —
      // nulling it unconditionally stripped a deferred import's kind from a row
      // nobody edited.
      const changed =
        (draft.categoryId ?? null) !== (source.categoryId ?? null) ||
        (draft.categoryName ?? null) !== (source.categoryName ?? null) ||
        inline.categoryKind !== asCategoryKind(source.categoryKind);
      if (changed) draft.categoryKind = newCategoryKindOf(stage, inline);
    }
    // Nothing moved, nothing written: a same-value blur must not bump the
    // version, invalidate a bulk selection's fingerprint, or add an audit
    // entry saying an edit happened. Compared with absent and null treated as
    // one answer, because settling the category keys writes explicit nulls
    // onto a draft that may never have carried the keys at all — and gaining
    // three null keys is not an edit.
    const normalized = (record: Record<string, unknown>) =>
      JSON.stringify(
        Object.fromEntries(
          Object.entries(record).filter(([, entry]) => entry !== null && entry !== undefined),
        ),
      );
    if (normalized(draft) === normalized(source)) {
      cancelInline();
      return;
    }
    inlineInFlight.current = stage.id;
    inlineMutation.mutate({ stage, draft, field: inline.field });
  };
  /**
   * The amount cell's own way out. There is no form around it to refuse one that
   * cannot be read, and saving it left the row with a new problem and the text
   * gone from the screen, so it stays open and says what is wrong instead.
   */
  const openAmount = useRef<HTMLSpanElement>(null);
  /** Whether the open amount is still a question, going back to it if it is. */
  const returnToOpenAmount = () => {
    const input = openAmount.current?.querySelector("input");
    if (!input || input.checkValidity()) return false;
    input.focus();
    return true;
  };
  /**
   * Whether a row about to be committed has a cell open or still being saved.
   *
   * A commit sends the row as it is stored. An amount that reads two ways keeps
   * its cell open until it is answered, and Commit is the next thing after it:
   * "1,250" over sixty dollars, Tab and Enter, and sixty dollars was posted.
   */
  const stillEditing = (ids: readonly string[]) => {
    const id = [inline?.id, inlineInFlight.current, ...suggestionsInFlight.current].find(
      (each) => each && ids.includes(each),
    );
    if (!id) return false;
    const asking = id === inline?.id && returnToOpenAmount();
    const payee = stages.find((stage) => stage.id === id)?.draft.payee || "that row";
    setInlineError(
      asking
        ? `Settle the amount of ${payee} first. Nothing was committed.`
        : `The change to ${payee} is still being saved. Nothing was committed, so commit again once it is.`,
    );
    return true;
  };
  const openInline = (
    stage: StagedTransaction,
    field: InlineField,
    value: string,
    categoryName = "",
  ) => {
    // One cell is open at a time, and opening this one would drop the text of
    // an amount nobody has answered for.
    if (returnToOpenAmount()) return;
    setInlineError("");
    inlineCanceled.current = false;
    setInline({
      id: stage.id,
      field,
      value,
      categoryName,
      categoryKind: asCategoryKind(stage.draft.categoryKind),
    });
  };
  const cancelInline = () => {
    inlineCanceled.current = true;
    if (inline) focusAfterInline.current = { id: inline.id, field: inline.field };
    setInline(null);
    setInlineError("");
  };
  // Apart from the cell's own save, which is one at a time because one cell is
  // open at a time. Somebody going down the queue presses the next of these
  // before the last has answered, and a press that did nothing said nothing.
  const suggestionsInFlight = useRef(new Set<string>());
  const suggestionMutation = useMutation({
    mutationFn: saveDraft,
    onSuccess: async (saved) => {
      suggestionsInFlight.current.delete(saved.id);
      // The button goes with the suggestion, so focus goes to the cell it
      // filled, unless whoever pressed it has moved on already. Safari gives a
      // clicked button no focus, which leaves it on the body.
      const focused = document.activeElement;
      if (
        !focused ||
        focused === document.body ||
        focused.getAttribute("data-suggestion") === saved.id
      ) {
        focusAfterInline.current = { id: saved.id, field: "category" };
      }
      takeSavedRow(saved);
      await Promise.all(
        [["staged"], ["categories"]].map((queryKey) => queryClient.invalidateQueries({ queryKey })),
      );
    },
    onError: async (cause: Error, { stage }) => {
      suggestionsInFlight.current.delete(stage.id);
      setInlineError(cause.message);
      await queryClient.invalidateQueries({ queryKey: ["staged"] });
    },
  });
  /** What a dialog here saved, which is nowhere on screen where a filter hides it. */
  const entrySaved = (saved: SavedEntry, verb: "Staged" | "Saved") => {
    clearLastAnswer(bulkMutation, rowMutation, suggestionCheck);
    if (!("staged" in saved)) {
      setNotice(savedElsewhereNotice(saved));
      return;
    }
    const { staged } = saved;
    takeSavedRow(staged);
    const day = stagedString(staged.draft.date);
    // The form waits for the queue to be read again before it says it is done,
    // so what that read holds is what somebody is about to look at.
    const listed = queryClient
      .getQueryData<PaginatedPage<StagedTransaction>>(["staged", stageQuery, page, sort])
      ?.items.some(({ id }) => id === staged.id);
    const hidden = listed
      ? null
      : day && outsideRange(day, { start, end })
        ? "It is outside the dates shown here."
        : "This list does not show it.";
    // An edit that leaves the row where it was is told by the row, and focus is
    // back on the button that opened it.
    if (verb === "Saved" && !hidden) return;
    setNotice(
      savedNotice(staged, verb, hidden, () => {
        setSearch("");
        setTypeFilter("");
        setValidity("");
        setAccountIds([]);
        setTagIds([]);
        setUncategorized(false);
        setImportBatchId("");
        setRecurrenceId("");
        setClientId("");
        setNotice(savedNotice(staged, verb, null));
      }),
    );
  };
  /** Take the suggestion on one row, as choosing it in the cell would. */
  const takeSuggestion = (stage: StagedTransaction) => {
    if (returnToOpenAmount() || suggestionsInFlight.current.has(stage.id)) return;
    if (inlineInFlight.current === stage.id) {
      setInlineError(
        `The change to ${payeeOf(stage)} is still being saved, so its category was left as it is. Press Use again once it is saved.`,
      );
      return;
    }
    setInlineError("");
    suggestionsInFlight.current.add(stage.id);
    suggestionMutation.mutate({
      stage,
      draft: { ...stage.draft, categoryId: stage.suggestedCategory!.id },
    });
  };
  /**
   * What the server would suggest for these now. A row ticked a while ago says
   * what it said then, and the row committed a moment ago is one more entry its
   * payee was filed under.
   *
   * One row stands for each payee, since that and the direction are all a
   * suggestion is worked out from: checking ten thousand rows takes ten
   * seconds, and the commit checks every one of them anyway.
   */
  const suggestionCheck = useMutation({
    mutationFn: async ({
      rows,
    }: {
      rows: ReadonlyMap<string, StagedTransaction>;
      from: CommitFrom;
    }) => {
      const asked = [...rows.values()];
      const { items } = await api<{
        items: (Pick<StagedTransaction, "suggestedCategory"> & { stagedId: string })[];
      }>("/api/v1/staged-transactions/commit", {
        ...json({
          stagedIds: asked.map(({ id }) => id),
          expectedVersions: Object.fromEntries(asked.map(({ id, version }) => [id, version])),
          allowDuplicates: true,
          idempotencyKey: newIdempotencyKey(),
          dryRun: true,
        }),
      });
      const suggested = new Map(items.map((item) => [item.stagedId, item.suggestedCategory]));
      return new Map([...rows].map(([payee, { id }]) => [payee, suggested.get(id)]));
    },
    onMutate: (): void => clearLastAnswer(bulkMutation, rowMutation),
    onError: async (error, { rows }) => {
      if (!(error instanceof ApiClientError && error.code === "STALE_VERSION")) return;
      const ticked = [...rows.values()];
      setSelected((current) => (ticked.some(({ id }) => current.has(id)) ? new Map() : current));
      await queryClient.invalidateQueries({ queryKey: ["staged"] });
    },
  });
  /** The rows whose suggestions are being checked, so a second press waits. */
  const checking = useRef(new Set<string>());
  /** Commit these, asking once first if any has a suggestion nobody has touched. */
  const askAboutSuggestions = (
    from: CommitFrom,
    rows: StagedTransaction[],
    commit: (suggestedCategories?: Record<string, string>) => void,
  ) => {
    // Each answers for its own rows. One at a time was what a list worked down at
    // speed ran into: the second press did nothing, and nothing said so.
    if (rows.some(({ id }) => checking.current.has(id))) return;
    const { preferences } = queryClient.getQueryData<Session>(["session"]) ?? {};
    const payeeKey = ({ draft }: StagedTransaction) => {
      const of = preferences?.suggestCategories === false ? null : unfiled(draft);
      return of && `${of.type} ${of.payee}`;
    };
    const payees = new Map(
      rows.flatMap((stage) => {
        const key = payeeKey(stage);
        return key ? [[key, stage]] : [];
      }),
    );
    if (!payees.size) {
      commit();
      return;
    }
    for (const { id } of rows) checking.current.add(id);
    suggestionCheck
      .mutateAsync({ from, rows: payees })
      .then((suggested) => {
        if (![...suggested.values()].some(Boolean)) commit();
        else {
          const asked = rows.map((stage) => ({
            ...stage,
            suggestedCategory: suggested.get(payeeKey(stage) ?? "") ?? null,
          }));
          setAskingAbout((waiting) => [...waiting, { rows: asked, commit }]);
        }
      })
      // The mutation holds the refusal, and the page shows it from there.
      .catch(() => undefined)
      .finally(() => {
        for (const { id } of rows) checking.current.delete(id);
      });
  };
  const committingSelected =
    (suggestionCheck.isPending && suggestionCheck.variables.from === "selection") ||
    (bulkMutation.isPending && bulkMutation.variables.action === "commit");
  const bulkPending = bulkMutation.isPending || committingSelected;
  const inlineFor = (stage: StagedTransaction, field: InlineField) =>
    inline && inline.id === stage.id && inline.field === field ? inline : null;

  const rowMutation = useMutation({
    mutationFn: ({
      stage,
      action,
      suggestedCategories,
    }: { stage: StagedTransaction } & Omit<BulkAction, "rows">) => {
      if (action === "delete") {
        return api("/api/v1/staged-transactions/bulk-delete", {
          ...json({
            stagedIds: [stage.id],
            expectedVersions: { [stage.id]: stage.version },
          }),
        });
      }
      const payload = {
        stagedIds: [stage.id],
        expectedVersions: { [stage.id]: stage.version },
        allowDuplicates: isPossibleDuplicate(stage),
        suggestedCategories,
        dryRun: false,
      };
      return api("/api/v1/staged-transactions/commit", {
        ...json({
          ...payload,
          idempotencyKey: retainedIdempotencyKey(rowCommitKeys.current, payload),
        }),
      });
    },
    // Cleared as each press starts: an import is a run of rows from one payee,
    // and "Amazon committed." a second time is a sentence an alert already
    // showing it neither announces again nor gives focus to.
    onMutate: (): void => clearLastAnswer(suggestionCheck, bulkMutation),
    onSuccess: async (_result, { stage, action }) => {
      // Out of the selection as well as the queue: one that stayed in it was
      // named by the next bulk press, which was refused whole for a row that
      // has gone.
      setSelected((current) => new Map([...current].filter(([id]) => id !== stage.id)));
      /*
       * 13.3, and the shape `web.md` 9.8 names: committing a row runs straight
       * from the row with no dialog unless it is a possible repeat, and the
       * committed row leaves this queue — so the button went with it and focus
       * fell to `<body>`. The delete beside it always asks first and its dialog
       * returns focus itself, but it is said here too, because the row is gone
       * either way and the dialog returns focus to a button that no longer
       * exists.
       */
      setNotice({
        kind: "success",
        message: [
          `${stage.draft.payee || "The staged row"} ${
            action === "commit" ? "committed" : "deleted"
          }.`,
          action === "commit" ? agreedByCommitting([stage]) : [],
        ]
          .flat()
          .join(" "),
      });
      rowCommitKeys.current.clear();
      await refreshAfter();
    },
  });

  // Whether the failure on screen is a commit the server refused, which is the
  // only case the reassurance below is true of. Two conditions, and both are
  // needed: both mutations also delete, and a connection that died mid-commit
  // says nothing about whether the commit landed.
  // The check before a commit is a third, and never writes.
  const failure = suggestionCheck.error ?? bulkMutation.error ?? rowMutation.error;
  const commitRefused =
    Boolean(suggestionCheck.error) ||
    (writeDidNotHappen(failure) &&
      (bulkMutation.error
        ? bulkMutation.variables?.action === "commit"
        : rowMutation.variables?.action === "commit"));

  return (
    <>
      <PageHeader
        eyebrow="Review queue"
        title="Staged transactions"
        description="Rows waiting on you. Nothing here counts until you commit it."
        actions={
          <>
            {/* Only when there is something to work through. A run of side-by-side
                comparisons is the slow, careful way through the queue, so it is
                offered rather than assumed, and it says how much of it there is. */}
            {duplicateCount.data ? (
              <Link className="button button-secondary" to={reviewing("duplicates")}>
                <CopyCheck size={16} /> Review {formatCount(duplicateCount.data)} possible
                {duplicateCount.data === 1 ? " duplicate" : " duplicates"}
              </Link>
            ) : null}
            {transferCount.data ? (
              <Link className="button button-secondary" to={reviewing("transfers")}>
                <ArrowLeftRight size={16} /> Review {formatCount(transferCount.data)}
                {transferCount.data === 1 ? " row" : " rows"} for transfers
              </Link>
            ) : null}
            <Button onClick={() => setEditing("new")} {...addEntryProps(accounts, frozenRefusal)}>
              <Plus size={16} /> Stage transaction
            </Button>
          </>
        }
      />
      <ProposedChanges
        waiting={(proposals.data?.items ?? []).filter(
          (proposal) => !clientId || proposal.clientId === clientId,
        )}
      />
      <DateRangeBar />
      <div className="filter-bar">
        <SearchBox
          label="Search staged transactions"
          placeholder="Search payee, description, or notes"
          value={search}
          onChange={setSearch}
        />
        {/* Directly after the search box, where every other list of
            transactions puts its type filter: the register on Transactions and
            the four detail pages, Templates and Recurring. The plural labels
            are the register's rather than Templates' singular ones, because on
            those detail pages the staged rows and the committed ones are read
            as one list and the two bars sit one above the other.

            `stageFilterConditions` has applied `type` on this route since
            0.1.0, so until this control existed it was a filter only an agent
            could send
            — the defect AGENTS.md names one level below the route-by-route
            parity check, and the second instance of it after `categoryKind`. */}
        <Select
          aria-label="Filter by type"
          value={typeFilter}
          onChange={(event) => setTypeFilter(typeNamed(event.target.value))}
        >
          <option value="">All types</option>
          <option value="deposit">Deposits</option>
          <option value="withdrawal">Withdrawals</option>
          <option value="transfer">Transfers</option>
        </Select>
        <Select
          aria-label="Filter by status"
          value={validity}
          onChange={(event) => setValidity(event.target.value)}
        >
          <option value="">All statuses</option>
          {statuses.map(([value, label]) => (
            <option key={value} value={value}>
              {label}
            </option>
          ))}
        </Select>
        <AccountFilter chosen={accountIds} onChange={setAccountIds} />
        <TagFilter chosen={tagIds} onChange={setTagIds} />
        <Select
          aria-label="Filter by import batch"
          value={importBatchId}
          onChange={(event) => setImportBatchId(event.target.value)}
        >
          <option value="">All batches</option>
          {/* The one a link asked for, when nothing of it is left to list. The
              select fell back to "All batches" over a queue still filtered to
              it, so an empty screen said it was showing everything. */}
          {importBatchId && !batches.some(({ id }) => id === importBatchId) ? (
            <option value={importBatchId}>
              {batchPages.isSuccess && !batchPages.hasNextPage
                ? "A batch with nothing left in the queue"
                : "The batch you opened"}
            </option>
          ) : null}
          {batches.map((batch) => (
            // When it arrived and how much of it is still here, because the
            // file name alone is the same every month: two "checking.csv"
            // imports read identically, and the one to filter by was a guess.
            <option key={batch.id} value={batch.id}>
              {`${batchName(batch)} · ${formatTimestamp(batch.createdAt, timezone)} · ${formatCount(
                batch.stagedCount,
              )} of ${formatCount(batch.rowCount)} rows staged`}
            </option>
          ))}
        </Select>
        <div className="filter-checks">
          <UncategorizedOnly on={uncategorized} onChange={setUncategorized} />
        </div>
        {recurrenceId ? (
          <Button variant="ghost" onClick={() => setRecurrenceId("")}>
            Showing one recurring transaction · show everything
          </Button>
        ) : null}
        {clientId ? (
          <Button variant="ghost" onClick={() => setClientId("")}>
            Showing one agent · show everything
          </Button>
        ) : null}
        {batchPages.hasNextPage ? (
          <Button
            variant="ghost"
            loading={batchPages.isFetchingNextPage}
            onClick={() => batchPages.fetchNextPage()}
          >
            Load older batches
          </Button>
        ) : null}
      </div>
      {/* Its own bar, a sibling of the filter row rather than a child of it.
          Nested, ticking a row grew the filter row into a second and third
          line and pushed the filters that made the selection down the page —
          and it was the one selection bar with no live region, on the one
          queue where selecting everything stops at the ten-thousand cap. */}
      {selectedRows.length ? (
        <SelectionBar
          // Always the explicit sentence, because this selection is always
          // explicit: staged commits name their rows. `web.md` 9.5 keeps "All
          // N matching selected" for the register's filtered selection, which
          // carries a server count and fingerprint, and this bar said it about
          // a list of ids — and said a bare "N selected" otherwise, where the
          // other two bars say what was selected.
          summary={
            allMatchingSelected && totalMatching > stages.length
              ? `${formatCount(selectedRows.length)} of ${formatCount(totalMatching)} matching staged transaction${
                  totalMatching === 1 ? "" : "s"
                } selected`
              : `${formatCount(selectedRows.length)} staged transaction${
                  selectedRows.length === 1 ? "" : "s"
                } selected`
          }
        >
          <>
            {canSelectAllMatching ? (
              <Button
                type="button"
                variant="secondary"
                loading={selectingAll}
                onClick={() => void selectAllMatching()}
              >
                {`Select all ${formatCount(selectableTotal)} matching`}
              </Button>
            ) : null}
            {/* One mutation runs both actions, so each button asks which one is
                running. Both spun on either, and Delete selected showed a
                spinner for the whole of a commit — work that was not
                happening, on the button that destroys rows. The other is
                still disabled while one runs, and withholds its reason then,
                because the busy flag is what disabled it (12.3). */}
            <Button
              variant="secondary"
              disabled={
                invalidSelected || (duplicateSelected && !allowDuplicates) || bulkMutation.isPending
              }
              disabledReason={
                bulkMutation.isPending
                  ? undefined
                  : invalidSelected
                    ? "Some selected rows have issues to fix first."
                    : "Some selected rows look like duplicates. Check the box to commit them anyway."
              }
              loading={committingSelected}
              onClick={() => {
                if (stillEditing([...selected.keys()])) return;
                const rows = selectedRows;
                const last = bulkMutation.variables;
                if (
                  last?.action === "commit" &&
                  sameRows(last.rows, rows) &&
                  mayBeWritten(bulkMutation.error)
                ) {
                  bulkMutation.mutate(last);
                  return;
                }
                askAboutSuggestions("selection", rows, (suggestedCategories) =>
                  bulkMutation.mutate({
                    rows,
                    action: "commit",
                    suggestedCategories,
                    // Only while the question is on screen. Its row taken out
                    // again, the answer went on allowing what nobody was asked of.
                    allowDuplicates: asksAboutCopies && allowDuplicates,
                  }),
                );
              }}
            >
              <CheckCheck size={16} /> Commit selected
            </Button>
            <Button type="button" variant="secondary" onClick={openBulkEditor}>
              <Pencil size={16} /> Edit selected
            </Button>
            <Button
              variant="danger"
              disabled={bulkPending}
              loading={bulkMutation.isPending && bulkMutation.variables?.action === "delete"}
              onClick={() => {
                const rows = selectedRows;
                bulkRemoval.ask(rows.length, () => bulkMutation.mutate({ rows, action: "delete" }));
              }}
            >
              <Trash2 size={16} /> Delete selected
            </Button>
            <Button
              type="button"
              variant="ghost"
              onClick={() => {
                walk.current += 1;
                setSelected(new Map());
              }}
            >
              Clear selection
            </Button>
            {asksAboutCopies ? (
              <label className="check-label">
                <input
                  type="checkbox"
                  checked={allowDuplicates}
                  onChange={(event) => setAllowDuplicates(event.target.checked)}
                />
                Commit possible duplicates
              </label>
            ) : null}
          </>
        </SelectionBar>
      ) : null}
      {/* Mounted on the first frame, never before: until one arrives there is no
          count behind a bar, and the button's own busy state is the honest
          indicator. Removed the moment the work settles, so the Alert that
          reports the outcome takes the same slot rather than sitting under a
          bar frozen at some fraction: a bar left at 61% is a claim that 61% of it
          stuck, and only the refusal knows how much did. */}
      {commitProgress ? (
        <ProgressBar
          label={progressLabel(commitProgress)}
          value={progressFraction(commitProgress)}
        />
      ) : null}
      {failure ? (
        <Alert>
          {failure.message}
          {/* Somebody who watched a bar climb needs telling that the number it
              reached meant nothing. A commit refused before its first row was
              written leaves the books exactly as they were, and no other
              sentence on this page says so. Not said when the connection went
              away instead: that outcome is unknown, and the sentence it would
              be appended to says so. Nor when some rows are in, which the
              refusal counts itself. */}
          {commitRefused ? " Nothing was committed." : null}
        </Alert>
      ) : null}
      {notice ? <NoticeAlert notice={notice} /> : null}
      {inlineError ? <Alert>{inlineError}</Alert> : null}
      {/* Every query the rows are read through, as the register does. With the
          accounts or the categories unread, every row says "Unknown account",
          "—" for its amount and "Uncategorized", which is the queue stating
          that something is absent when it only failed to load (`web.md` 12.1). */}
      <ReadFailures
        reads={[
          ["proposed changes", proposals.error],
          ["staged rows", stagePages.error],
          ["import batches", batchPages.error],
          ["accounts", accounts.error],
          ["categories", categories.error],
        ]}
      />
      {/* The whole matching set, not the page: a page holds at most 100 rows
          and the cap is 10,000, so testing the page meant this could never
          appear however long the queue was. */}
      {totalMatching > MAX_BULK_STAGES ? (
        <Alert kind="info">
          Bulk actions are limited to {formatCount(MAX_BULK_STAGES)} rows at a time. Commit or
          delete the selected group, then continue with the remaining rows.
        </Alert>
      ) : null}
      {stages.length ? (
        <div className="table-card">
          <div
            className="table-wrap"
            tabIndex={0}
            role="region"
            aria-label="Staged transactions"
            aria-busy={stagePages.isFetching}
          >
            <table className="data-table">
              <caption className="sr-only">Staged transactions</caption>
              <thead>
                <tr>
                  <th scope="col" className="checkbox-cell">
                    <SelectionCheckbox
                      aria-label="Select all staged transactions on this page"
                      data-selection-home
                      checked={allSelected}
                      indeterminate={someSelected && !allSelected}
                      onChange={(event) => {
                        const next = new Map(selected);
                        for (const stage of selectableRows) {
                          if (event.target.checked) {
                            // The same cap the per-row boxes enforce. Without it
                            // this one control pushed the selection past the
                            // limit, and the server then refused the whole bulk
                            // request with a message about a cap the page had
                            // claimed to be respecting.
                            if (!next.has(stage.id) && next.size >= MAX_BULK_STAGES) break;
                            next.set(stage.id, stage);
                          } else {
                            next.delete(stage.id);
                          }
                        }
                        setSelected(next);
                      }}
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
                  <SortableHeader field="account" label="Account" sort={sort} onSort={applySort} />
                  <SortableHeader
                    field="category"
                    label="Category"
                    sort={sort}
                    onSort={applySort}
                  />
                  <SortableHeader field="status" label="Status" sort={sort} onSort={applySort} />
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
              <tbody>
                {stages.map((stage) => {
                  const draft = stage.draft;
                  const summary = stageSummary(stage, accounts.data ?? []);
                  const date = stagedString(draft.date);
                  const payee = stagedString(draft.payee).trim() || "Incomplete row";
                  // 8.10 rule 6: a trigger's accessible name leads with its
                  // visible text, and this cell's visible text is the payee. The
                  // four were joined with an em dash, and this one was written
                  // here rather than at its attribute because that kept the dash
                  // off an `aria-label=` line, where `common.md` refuses one —
                  // which is the rule being stepped around rather than kept. A
                  // comma is the join a label takes.
                  const payeeTriggerName = `${payee}, edit the payee of ${payee}`;
                  // The amount cell's text, worked out once for the cell and
                  // for its trigger's name. The queue has no Type column, so on
                  // a row with a description the sign is the only thing saying
                  // which way the money went, and a name built from the bare
                  // figure read a deposit and a withdrawal out the same (`web.md`
                  // 10.1, 8.10 rule 6).
                  const amountText = summary.amount
                    ? signedMoney(
                        movementSign(draftType(stage)).sign,
                        summary.amount,
                        summary.currency,
                      )
                    : null;
                  const category = stagedCategoryLabel(draft, (id) => categoryNames.get(id));
                  const parts = splitInWords(
                    stagedMovedParts(draft, accounts.data ?? [], (id) => categoryNames.get(id)),
                    summary.currency,
                  );
                  const addsCategory =
                    draftType(stage) !== "transfer" &&
                    categories.data !== undefined &&
                    stagedDraftAddsCategory(draft, categories.data);
                  const readable = isoDateSchema.safeParse(date).success;
                  // What this row's controls are called, among others with its payee.
                  const named = rowName(payee, readable ? date : null, amountText ?? "");
                  const description = stagedString(draft.description).trim();
                  const type = stagedString(draft.type).trim() || "Unknown type";
                  return (
                    <tr key={stage.id}>
                      <td className="checkbox-cell">
                        <input
                          aria-label={`Select ${named}`}
                          type="checkbox"
                          checked={selected.has(stage.id)}
                          disabled={!selected.has(stage.id) && selected.size >= MAX_BULK_STAGES}
                          onChange={(event) => {
                            const next = new Map(selected);
                            if (event.target.checked) next.set(stage.id, stage);
                            else next.delete(stage.id);
                            setSelected(next);
                          }}
                        />
                      </td>
                      <td className="nowrap">
                        {inlineFor(stage, "date") ? (
                          <Input
                            type="date"
                            autoFocus
                            aria-label={`Date of ${payee}`}
                            value={inline!.value}
                            onChange={(event) =>
                              setInline({ ...inline!, value: event.target.value })
                            }
                            onBlur={() => commitInline(stage)}
                            onKeyDown={(event) => {
                              if (event.key === "Enter") commitInline(stage);
                              if (event.key === "Escape") cancelInline();
                            }}
                          />
                        ) : (
                          <button
                            type="button"
                            className="inline-edit"
                            aria-label={`${
                              date && isoDateSchema.safeParse(date).success
                                ? formatDate(date)
                                : date || "No date"
                            }, edit the date of ${payee}`}
                            data-inline-trigger={`date:${stage.id}`}
                            onClick={() => openInline(stage, "date", date)}
                          >
                            {date
                              ? isoDateSchema.safeParse(date).success
                                ? formatDate(date)
                                : date
                              : "—"}
                          </button>
                        )}
                      </td>
                      <th scope="row">
                        {inlineFor(stage, "payee") ? (
                          <PayeeInput
                            autoFocus
                            ariaLabel={`Payee of ${payee}`}
                            value={inline!.value}
                            onChange={(next: string) => setInline({ ...inline!, value: next })}
                            onCommit={(finalValue: string) => commitInline(stage, finalValue)}
                            onCancel={cancelInline}
                          />
                        ) : (
                          <button
                            type="button"
                            className="inline-edit"
                            aria-label={payeeTriggerName}
                            data-inline-trigger={`payee:${stage.id}`}
                            onClick={() => openInline(stage, "payee", stagedString(draft.payee))}
                          >
                            <strong>{payee}</strong>
                          </button>
                        )}
                        <small className="table-subtitle">
                          {description || transactionTypeLabels[type] || type}
                        </small>
                        {stage.recurrenceId ? (
                          <small className="table-subtitle">
                            {`Proposed by ${
                              // The name is kept on the row rather than joined,
                              // because a proposal outlives the recurrence that
                              // made it and still has to say where it came from.
                              stage.rawData?.recurrence?.recurrenceName ?? "a recurring transaction"
                            }${
                              stage.occurrenceDate ? ` for ${formatDate(stage.occurrenceDate)}` : ""
                            }`}
                          </small>
                        ) : null}
                        <EntryMarks
                          payee={payee}
                          tags={shownDraftTags(stagedRowTags(draft), tags)}
                          links={stagedStrings(draft.links)}
                        />
                      </th>
                      <td>{summary.account}</td>
                      <td>
                        {stagedLegs(draft.legs).length ? (
                          // A split's categories live on its legs, so the modal
                          // is the honest editor: an inline cell could only lie
                          // about which leg it was changing.
                          <div className="cell-with-badge">
                            {/* `.subtle` here and nowhere else on this row: the
                              two inline-edit cells below render the same word as
                              a button's own label, where it takes the button's
                              color. This one is plain text and matches the
                              transactions list, which is the page a person
                              compares it against. */}
                            {category ? (
                              <span>{category}</span>
                            ) : stagedOnlyMoved(draft) ? null : (
                              <span className="subtle">Uncategorized</span>
                            )}
                            <Badge tone="blue">
                              Split · {formatCount(stagedLegs(draft.legs).length)}
                            </Badge>
                          </div>
                        ) : type === "transfer" ? (
                          // A transfer files under no category by design.
                          <TransferCategory />
                        ) : inlineFor(stage, "category") ? (
                          <span
                            // A grouping for the picker's input and list, so a
                            // blur can tell "left the editor" from "moved
                            // within it". The real control is the input inside;
                            // this wrapper only listens to events bubbling from
                            // it, which is the shape code/index.md's two named
                            // jsx-a11y exceptions already carry. Enter is
                            // deliberately NOT a commit here: picking from the
                            // datalist lands on Enter too, and committing on
                            // the keydown raced the picked value — creating a
                            // category named by the half-typed prefix. Blur is
                            // the commit gesture; Escape cancels.
                            role="presentation"
                            onBlur={(event) => {
                              if (!event.currentTarget.contains(event.relatedTarget)) {
                                commitInline(stage);
                              }
                            }}
                            onKeyDown={(event) => {
                              if (event.key === "Escape") cancelInline();
                            }}
                          >
                            <CategoryPicker
                              categories={categories.data ?? []}
                              categoryId={inline!.value}
                              categoryName={inline!.categoryName}
                              addedBy="commit"
                              ariaLabel={`Category of ${payee}`}
                              autoFocus
                              onChange={(nextId: string, nextName: string) =>
                                setInline({
                                  ...inline!,
                                  value: nextId,
                                  categoryName: nextName,
                                  // An answer was about the name it was given
                                  // for, and spacing or case is the same name.
                                  categoryKind:
                                    normalizeHumanName(nextName) ===
                                    normalizeHumanName(inline!.categoryName)
                                      ? inline!.categoryKind
                                      : "",
                                })
                              }
                            />
                            {newCategoryKindOf(stage, inline!) ? (
                              <div
                                // Safari gives a clicked radio no focus, so the
                                // input's blur would read as leaving the cell and
                                // save it before the answer arrived.
                                role="presentation"
                                onMouseDown={(event) => event.preventDefault()}
                              >
                                <CategoryKindQuestion
                                  name={cleanHumanName(inline!.categoryName)}
                                  type={type as EntryType}
                                  kind={newCategoryKindOf(stage, inline!)!}
                                  onChange={(categoryKind) =>
                                    setInline({ ...inline!, categoryKind })
                                  }
                                />
                              </div>
                            ) : null}
                          </span>
                        ) : (
                          <button
                            type="button"
                            className="inline-edit"
                            aria-label={`${category || unfiledLabel(draft)}, edit the category of ${payee}`}
                            data-inline-trigger={`category:${stage.id}`}
                            onClick={() =>
                              openInline(
                                stage,
                                "category",
                                stagedString(draft.categoryId),
                                categoryNames.get(stagedString(draft.categoryId)) ??
                                  stagedString(draft.categoryName),
                              )
                            }
                          >
                            {category || unfiledLabel(draft)}
                          </button>
                        )}
                        {parts ? <small className="table-subtitle">{parts}</small> : null}
                        {addsCategory && !inlineFor(stage, "category") ? (
                          <small className="table-subtitle">
                            {stagedLegs(draft.legs).length
                              ? "Commit adds a new category"
                              : "Commit adds this category"}
                          </small>
                        ) : null}
                        {inlineFor(stage, "category") ? null : (
                          <SuggestedCategory stage={stage} onUse={() => takeSuggestion(stage)} />
                        )}
                      </td>
                      <td>
                        {stage.validationIssues.length ? (
                          <Badge tone="red">Needs attention</Badge>
                        ) : isPossibleDuplicate(stage) ? (
                          // A link rather than a label: the useful next step is
                          // seeing the two side by side, and the badge is where
                          // somebody's eye already is.
                          <Link
                            className="duplicate-badge-link"
                            to={reviewing("duplicates", stage.id)}
                          >
                            <Badge tone="amber">
                              {stage.duplicateOfId || stage.likelyDuplicateOfId
                                ? "Already recorded"
                                : "Repeats another row"}
                            </Badge>
                          </Link>
                        ) : stage.possibleTransfer ? (
                          <Link
                            className="duplicate-badge-link"
                            to={reviewing("transfers", stage.id)}
                          >
                            <Badge tone="amber">Possible transfer</Badge>
                          </Link>
                        ) : (
                          <Badge tone="green">Ready</Badge>
                        )}
                        {stage.validationIssues.length ? (
                          <div className="issue-tooltip" id={`${issueIdPrefix}-${stage.id}`}>
                            <CircleAlert size={13} />
                            {stage.validationIssues[0].message}
                          </div>
                        ) : null}
                      </td>
                      <td
                        className={`align-right money ${movementSign(draftType(stage)).className}`}
                      >
                        {inlineFor(stage, "amount") ? (
                          <span
                            // The amount, and the question under it when what
                            // was typed reads two ways.
                            role="presentation"
                            ref={openAmount}
                            // Read rather than checked: a check asks the
                            // question at once, and what was pressed to leave
                            // the field would move from under the press.
                            onBlur={() => {
                              if (openAmount.current?.querySelector("input")?.validity.valid)
                                commitInline(stage);
                            }}
                            onKeyDown={(event) => {
                              if (event.key === "Escape") cancelInline();
                              if (
                                event.key === "Enter" &&
                                event.target instanceof HTMLInputElement &&
                                !returnToOpenAmount()
                              )
                                commitInline(stage);
                            }}
                          >
                            <MoneyInput
                              autoFocus
                              aria-label={moneyLabel(`Amount of ${payee}`, summary.currency)}
                              value={inline!.value}
                              onChange={(value) => setInline({ ...inline!, value })}
                            />
                          </span>
                        ) : (type === "deposit" || type === "withdrawal") &&
                          !stagedLegs(draft.legs).length ? (
                          // A split's total is its legs' business and a
                          // transfer carries two amounts; both edit in the
                          // modal, where the other half is on screen.
                          <button
                            type="button"
                            className="inline-edit inline-edit-money"
                            aria-label={`${amountText ?? "No amount"}, edit the amount of ${payee}`}
                            data-inline-trigger={`amount:${stage.id}`}
                            onClick={() => openInline(stage, "amount", stagedString(draft.amount))}
                          >
                            {amountText ?? "—"}
                          </button>
                        ) : (
                          (amountText ?? "—")
                        )}
                      </td>
                      <td className="row-actions">
                        {/* A dead Commit points at the issue that stops it, which
                          the status cell already shows (`web.md` 12.3). It
                          was disabled with nothing saying why, while the
                          register's frozen-row icons beside it said theirs. */}
                        <button
                          aria-label={`Commit ${named}`}
                          disabled={Boolean(stage.validationIssues.length)}
                          title={stage.validationIssues[0]?.message ?? `Commit ${named}`}
                          aria-describedby={
                            stage.validationIssues.length
                              ? `${issueIdPrefix}-${stage.id}`
                              : undefined
                          }
                          onClick={() => {
                            if (stillEditing([stage.id])) return;
                            const last = rowMutation.variables;
                            const commit = () => {
                              if (
                                last?.action === "commit" &&
                                sameRows([last.stage], [stage]) &&
                                mayBeWritten(rowMutation.error)
                              ) {
                                rowMutation.mutate(last);
                                return;
                              }
                              askAboutSuggestions("row", [stage], (suggestedCategories) =>
                                rowMutation.mutate({
                                  stage,
                                  action: "commit",
                                  suggestedCategories,
                                }),
                              );
                            };
                            // Only a possible repeat needs asking about first.
                            if (isPossibleDuplicate(stage)) duplicate.ask(stage, commit);
                            else commit();
                          }}
                        >
                          <CheckCheck size={16} />
                        </button>
                        <button {...iconName(`Edit ${named}`)} onClick={() => setEditing(stage)}>
                          <Pencil size={16} />
                        </button>
                        <button
                          {...iconName(`Delete ${named}`)}
                          onClick={() => {
                            rowRemoval.ask(stage, () =>
                              rowMutation.mutate({ stage, action: "delete" }),
                            );
                          }}
                        >
                          <Trash2 size={16} />
                        </button>
                        <RowMenu label={`Actions for ${named}`}>
                          {isOneSided(stage) &&
                          !stageLegs(stage).length &&
                          !stage.validationIssues.length ? (
                            <Link to={reviewing("transfers", stage.id)}>
                              <ArrowLeftRight size={15} /> Find the other half of a transfer
                            </Link>
                          ) : null}
                          {stage.joinId ? (
                            <button onClick={() => setUndoing(stage.joinId!)}>
                              <Unlink size={15} /> Take this transfer apart
                            </button>
                          ) : null}
                          <button onClick={() => setCloning(stage)}>
                            <Copy size={15} /> Clone transaction
                          </button>
                          <button onClick={() => setSavingTemplate(stage)}>
                            <LayoutTemplate size={15} /> Save as template
                          </button>
                          <button onClick={() => setSavingRecurrence(stage)}>
                            <Repeat size={15} /> Save as recurring transaction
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
            page={stagePages.data?.page ?? page}
            pageSize={stagePages.data?.pageSize ?? stages.length}
            totalCount={stagePages.data?.totalCount ?? stages.length}
            totalPages={stagePages.data?.totalPages ?? 1}
            busy={stagePages.isFetching || selectingAll}
            itemLabel={{ one: "staged transaction", many: "staged transactions" }}
            onPageChange={setPage}
          />
        </div>
      ) : stagePages.error || batchPages.error ? null : stagePages.isPending ? (
        // The busiest list in the product used to show nothing here, so the
        // page looked finished and empty until the rows arrived.
        <Skeleton height={160} label="Loading staged transactions…" />
      ) : (
        <EmptyState
          level={2}
          icon={ClipboardList}
          // Two screens. This queue has seven filters — a search, a type, a
          // validity, an account, an import batch, a recurrence and an agent —
          // and the last three are seeded from the link that leads here, so arriving
          // here with nothing matching is the *common* case rather than an
          // edge. It said "Nothing staged" either way, which tells somebody who
          // has just imported four hundred rows that their import did nothing.
          //
          // And "Nothing staged" only when the range hides nothing. The queue
          // opens on this month, so a row dated earlier was off screen while
          // the title said the queue was empty — beside a header counting
          // duplicates across all of it. The range is still not a filter
          // (`web.md` 12.1); it is named as the way out.
          title={
            narrowed
              ? "Nothing here matches those filters"
              : start || end
                ? "Nothing staged in this range"
                : "Nothing staged"
          }
          body={
            narrowed
              ? waysOut([...ways, "widen the date range"])
              : `${
                  start || end ? "Widen the date range to see rows dated outside it. " : ""
                }Imported rows, drafts you save for later, and anything an agent prepares wait here until you commit them. None of them counts toward a balance before that.`
          }
          guide={narrowed ? undefined : "balance-your-checking-account"}
        />
      )}
      <Modal open={Boolean(cloning)} onClose={() => setCloning(null)} title="Stage a transaction">
        {cloning ? (
          <TransactionForm
            accounts={accounts.data ?? []}
            categories={categories.data ?? []}
            clone={cloning.draft}
            initialMode="stage"
            onSaved={(saved) => entrySaved(saved, "Staged")}
            onDone={() => setCloning(null)}
          />
        ) : null}
      </Modal>
      <Modal
        open={Boolean(editing)}
        onClose={() => setEditing(null)}
        title={editing === "new" ? "Stage a transaction" : "Edit staged transaction"}
      >
        {editing ? (
          <TransactionForm
            accounts={accounts.data ?? []}
            categories={categories.data ?? []}
            staged={editing === "new" ? undefined : editing}
            initialMode="stage"
            onSaved={(saved) => entrySaved(saved, editing === "new" ? "Staged" : "Saved")}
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
            initialDraft={templateDraftFromDraft(draftForTransactionForm(savingTemplate.draft))}
            onSaved={({ name }) => {
              clearLastAnswer(bulkMutation, rowMutation, suggestionCheck);
              setNotice(savedTemplateNotice(name));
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
        {recurrenceSeed ? (
          <RecurrenceForm
            accounts={accounts.data ?? []}
            categories={categories.data ?? []}
            initialShape={recurrenceShapeFromDraft(recurrenceSeed)}
            initialAnchorDate={recurrenceSeed.date}
            onSaved={({ name }) => {
              clearLastAnswer(bulkMutation, rowMutation, suggestionCheck);
              setNotice(savedRecurrenceNotice(name));
            }}
            onDone={() => setSavingRecurrence(null)}
          />
        ) : null}
      </Modal>
      <Modal
        open={bulkEditing}
        onClose={closeBulkEditor}
        title="Edit selected staged rows"
        description="Choose only the fields you want to change. Nothing is committed: the rows are updated in the queue and checked again, so filling in what was missing can clear their warnings."
        footer={
          <>
            <Button
              type="button"
              variant="ghost"
              onClick={closeBulkEditor}
              disabled={bulkEditMutation.isPending}
            >
              Cancel
            </Button>
            <Button
              type="submit"
              form="staged-bulk-edit-form"
              loading={bulkEditMutation.isPending}
              disabled={!canSubmitBulkEdit}
              disabledReason={bulkEditBlockedBecause}
            >
              Apply changes
            </Button>
          </>
        }
      >
        <form id="staged-bulk-edit-form" className="bulk-edit-form" onSubmit={submitBulkEdit}>
          <p className="bulk-edit-selection-summary">
            {`${formatCount(selectedRows.length)} selected staged row${
              selectedRows.length === 1 ? "" : "s"
            } will be edited.`}
          </p>

          {bulkEditMutation.error ? (
            <Alert takeFocus>{bulkEditMutation.error.message}</Alert>
          ) : null}

          {selectionContainsTransfers ? (
            <Alert kind="info">
              This selection contains {formatCount(selectedTransferCount)} transfer
              {selectedTransferCount === 1 ? "" : "s"}. You can change common details, but Account
              and Type are unavailable for transfers.
            </Alert>
          ) : selectedUntypedCount ? (
            <Alert kind="info">
              {formatCount(selectedUntypedCount)} selected row
              {selectedUntypedCount === 1 ? " does" : "s do"} not say whether money came in or went
              out. Change Type in the same edit to set an account on{" "}
              {selectedUntypedCount === 1 ? "it" : "them"}.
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
                  ? "Category cannot be edited across the selection while a split row is in it, because a split already files its money by category."
                  : bulkEnabled.categoryId && selectionContainsTransfers
                    ? "A transfer is filed under no category, so the transfers selected here are left without one."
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
                {(categories.data ?? [])
                  .filter((category) => !category.archivedAt)
                  .map((category) => (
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
                accountChangeUnavailable
                  ? accountUnavailableBecause
                  : bulkEnabled.accountId && accountNeedsType
                    ? "Some selected rows have no type yet. Turn on Change type to set an account on them."
                    : bulkEnabled.accountId && selectedCurrencies.length
                      ? `Only accounts using ${selectedCurrencies[0]} are available. Amounts and currencies are preserved; no FX conversion is performed.`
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
                {/* Frozen accounts are left out as well as archived ones, the
                    rule the transaction browser's picker keeps: the server files
                    a move onto one as an issue on every row, so offering it
                    offers an edit that fixes nothing. */}
                {(accounts.data ?? [])
                  .filter((account) => !account.archivedAt && !account.frozen)
                  .map((account) => (
                    <option
                      key={account.id}
                      value={account.id}
                      disabled={
                        selectedCurrencies.length > 0 && account.currency !== selectedCurrencies[0]
                      }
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
                    : "Type cannot be edited across the selection while a split row is in it, because every leg's category was chosen for the direction this entry runs in."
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
        </form>
      </Modal>
      <ConfirmDialog
        open={bulkRemoval.open}
        confirmLabel="Delete staged rows"
        title="Delete these staged rows?"
        description={
          bulkRemoval.value
            ? `${formatCount(bulkRemoval.value)} row${bulkRemoval.value === 1 ? "" : "s"} will be removed from the queue. Nothing has been committed yet, so no balance changes. A category only their import made goes too, if nothing else uses it.`
            : undefined
        }
        onConfirm={bulkRemoval.confirm}
        onCancel={bulkRemoval.cancel}
      />

      <ConfirmDialog
        open={rowRemoval.open}
        confirmLabel="Delete staged row"
        title="Delete this staged row?"
        description={`It is removed from the queue. Nothing has been committed, so no balance changes.${
          rowRemoval.value?.importBatchId
            ? " A category only its import made goes too, if nothing else uses it."
            : ""
        }`}
        onConfirm={rowRemoval.confirm}
        onCancel={rowRemoval.cancel}
      />

      <SuggestedCategoriesQuestion
        rows={(askingAbout?.rows ?? []).filter((stage) => stage.suggestedCategory)}
        total={askingAbout?.rows.length ?? 0}
        onCancel={answered}
        onAnswer={(use) => {
          const { rows, commit } = askingAbout!;
          answered();
          commit(
            use
              ? Object.fromEntries(
                  rows.flatMap(({ id, suggestedCategory }) =>
                    suggestedCategory ? [[id, suggestedCategory.id]] : [],
                  ),
                )
              : undefined,
          );
        }}
      />

      <UndoJoin
        joinId={undoing}
        onClose={() => setUndoing(null)}
        onUndone={(message) => {
          clearLastAnswer(bulkMutation, rowMutation, suggestionCheck);
          setNotice({ kind: "success", message });
        }}
      />

      <ConfirmDialog
        open={duplicate.open}
        title="Commit this anyway?"
        description="This looks like a transaction you already have. Committing it will record a second one."
        confirmLabel="Commit anyway"
        confirmVariant="primary"
        onConfirm={duplicate.confirm}
        onCancel={duplicate.cancel}
      />
    </>
  );
}

/**
 * A batch as the filter names it: its file, and whether that was a Simple
 * Balance file.
 *
 * A Simple Balance file's rows stage under one batch per part, named after the
 * file somebody chose, and a name says nothing certain about what the file
 * was. Only that batch arrived with both sides of every transfer and its
 * categories already worked out, which is worth knowing when choosing which
 * rows to review first. A bank's file reads as a CSV does and is not marked, and
 * a batch from a server too old to send a kind is a CSV, because nothing else
 * was ever staged in one there.
 */
function batchName(batch: ImportBatchSummary) {
  return batch.kind === "ledger_file" ? `${batch.fileName} (Simple Balance file)` : batch.fileName;
}
