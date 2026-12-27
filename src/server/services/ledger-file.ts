/**
 * The Simple Balance file on the server: the export, one read of somebody's
 * ledger written as the format `src/shared/ledger-file.ts` defines, and the
 * add at the end of the file, which reads a file back into a ledger that may
 * already hold one through the services a person's own writes use.
 *
 * The export:
 *
 * Every read happens in one `REPEATABLE READ, READ ONLY` transaction, so the
 * accounts, categories and entries in a file agree with each other. A file built
 * from several reads at the default isolation could name an account created
 * between two of them, and a reader would be right to call that file broken.
 *
 * The figures in it are not worked out here. `balance` and `carriedForward` are
 * what `listAccounts` sums from the postings, and `postedAs` is which
 * counter-account those postings landed on; this module only compares the
 * second to zero and the first to `resolveEntrySide`. A file whose checks came
 * from arithmetic of its own would be checking an import against a second
 * implementation of the ledger.
 *
 * Built in two steps, and only the first touches the database. The read returns
 * rows and closes its transaction before anything is assembled, so the
 * connection goes back to the pool while the file is put together, validated and
 * serialized — on a one-connection pool that is the difference between an
 * export and an outage for as long as the file takes to build.
 */
import { createHash, randomUUID } from "node:crypto";
import type { Decimal } from "decimal.js";
import {
  and,
  asc,
  count,
  eq,
  gt,
  gte,
  inArray,
  isNull,
  lt,
  lte,
  ne,
  or,
  sql,
  type SQL,
} from "drizzle-orm";
import { type z, ZodError } from "zod";
import type {
  Actor,
  CategoryKind,
  CounterKind,
  EntryType,
  Theme,
  TransactionDraft,
} from "../../shared/domain.js";
import {
  counterKinds,
  MAX_BULK_SELECTION_ENTRIES,
  onlyMovesMoney,
  resolveEntrySide,
  transactionDraftSchema,
} from "../../shared/domain.js";
import {
  assignLedgerKeys,
  LEDGER_FILE_FORMAT,
  ledgerFileKinds,
  ledgerFileName,
  ledgerFileRecordCount,
  ledgerFileRowCount,
  ledgerFileSelectionSchema,
  parseLedgerFile,
  parseLedgerFileText,
  serializeLedgerFile,
  utf8Length,
  type LedgerFile,
  type LedgerFileEntry,
  type LedgerFileKind,
  type LedgerFileSelection,
} from "../../shared/ledger-file.js";
import {
  LEDGER_FILE_MOVE_ADD_INSTEAD,
  LEDGER_FILE_UPGRADE_AFTER_COMMA,
  LEDGER_FILE_MOVE_BLOCKED,
  ledgerAccountInput,
  ledgerBudgetEntryInput,
  ledgerBudgetPlanInput,
  ledgerBudgetPlanKey,
  ledgerCategoryInput,
  ledgerCreatedKey,
  ledgerEntryAccounts,
  ledgerEntryDraft,
  ledgerFileAddInputSchema,
  ledgerFileMoveStagedBlocked,
  ledgerFilePreviewInputSchema,
  ledgerGroupInput,
  ledgerRecurrenceInput,
  ledgerStagedDraft,
  ledgerTemplateInput,
  planLedgerFileAdd,
  type LedgerBalanceCheck,
  type LedgerFileAddResult,
  type LedgerFileDecision,
  type LedgerFileFacts,
  type LedgerFilePlan,
  type LedgerFilePlanned,
  type LedgerFilePreview,
  type LedgerImportKind,
  type LedgerRefResolver,
} from "../../shared/ledger-file-import.js";
import {
  ledgerBalanceMismatches,
  ledgerBalanceRefusal,
  ledgerFileMoveInputSchema,
  ledgerMoveEntryDraft,
  ledgerMoveEntryRefusal,
  planLedgerFileMove,
  type LedgerFileMoveResult,
  type WrittenReference,
} from "../../shared/ledger-file-move.js";
import { listed, normalizeHumanName } from "../../shared/names.js";
import { CALENDAR_MONTHS, type MonthStarts, periodAt } from "../../shared/periods.js";
import type { ProgressEvent } from "../../shared/progress.js";
import { addDays, startOfDayIn, todayIn } from "../../shared/recurrence-dates.js";
import { APP_VERSION } from "../../shared/version.js";
import { getDb, type DbTransaction } from "../db/client.js";
import { BATCH_ROWS } from "../db/fair-share.js";
import {
  auditEvents,
  budgetEntries,
  budgetPlans,
  categories,
  categoryGroups,
  importBatches,
  ledgerAccounts,
  postings,
  reconciliationEntries,
  reconciliations,
  recurrences,
  stagedTransactions,
  tags,
  templateNotifications,
  transactionLegs,
  transactionTemplates,
  transactions,
  type BudgetEntryRow,
  type BudgetPlanRow,
  type CategoryGroupRow,
  type CategoryRow,
  type ReconciliationRow,
  type RecurrenceRow,
  type StagedTransactionRow,
  type TransactionLegRow,
  type TransactionRow,
} from "../db/schema.js";
import { ledgerFileRowsMoved, ledgerFileRowsStaged, ledgerWrites } from "../metrics.js";
import { accountFreeze, createAccount, listAccounts, postClosingBalance } from "./accounts.js";
import { enteredAfterSet } from "./agreed-balances.js";
import { type Batches, chunksOf, inBatches, type Reading, undone, writeRows } from "./batches.js";
import { getEntitlement } from "./billing.js";
import { createBudgetPlan, planView, setBudgetEntry } from "./budgets.js";
import { createCategory } from "./categories.js";
import { createCategoryGroup } from "./category-groups.js";
import { AppError, conflict, notFound, retold, validationError, zodIssues } from "./errors.js";
import {
  canonicalDecimal,
  countAfterCommit,
  decimal,
  isUniqueViolation,
  lockAccountNamespace,
  lockAccountReferences,
  lockCategoryNamespace,
  lockPayeeNamespace,
  lockRecurrenceNamespace,
  lockTransactionTemplateNamespace,
  serializeRow,
  withoutUserId,
  writeAudit,
} from "./helpers.js";
import { getPreferences, setPreferences } from "./preferences.js";
import {
  bringReconciliation,
  type FileLateEntry,
  type FileTick,
  setAsideMovedEntries,
  settleReconciliation,
  tickMovedEntries,
} from "./reconciliations.js";
import { createRecurrence, ruleOf } from "./recurrences.js";
import { DRAFT_TAG_IDS } from "./staged-sql.js";
import {
  entriesWithPartsIn,
  heldAccountIds,
  liveLegs,
  partAccountIds,
} from "./transaction-legs.js";
import { insertImportedStages, withFreeze } from "./staging.js";
import { createTransactionTemplate } from "./transaction-templates.js";
import {
  type AccountReference,
  type CategoryReference,
  createTransactionWithinTx,
  loadLedgerReferences,
  prepareTransaction,
  setTransactionDeleted,
  transactionToDraft,
} from "./transactions.js";

type AccountRow = typeof ledgerAccounts.$inferSelect;
type TemplateRow = typeof transactionTemplates.$inferSelect;
type NotificationRow = typeof templateNotifications.$inferSelect;
type AuditRow = typeof auditEvents.$inferSelect;

/** What an exported event about the person themselves names as its subject. */
const HISTORY_OWNER_ENTITY_ID = "owner";
type JsonRecord = Record<string, unknown>;

/**
 * Everything one export reads, as rows, taken in one snapshot.
 *
 * Plain data and nothing that can reach the database, so assembling a file from
 * it is a pure function a test can drive without one. Each list of records is
 * in the order its rows were created, `(created_at, id)`, which is what makes
 * the keys `assignLedgerKeys` hands out the same on every export of an
 * unchanged ledger; the entries are by date, the order the file writes them in.
 */
export type LedgerSnapshot = {
  /** Today where the person lives, which dates the file's name. */
  readonly today: string;
  /** The day the balance checks describe: today, or the range's end when that is earlier. */
  readonly throughDate: string;
  /** The person's settings, or null when they were left out or never chosen. */
  readonly preferences: {
    timezone: string;
    defaultCurrency: string;
    theme: string;
    suggestCategories?: false;
    monthStarts?: MonthStarts;
  } | null;
  readonly accounts: readonly AccountRow[];
  /**
   * Each account's signed posting sum as of `throughDate`, or null when the
   * file carries no entries for it to describe, or a range that starts after it.
   */
  readonly balances: ReadonlyMap<string, string> | null;
  /**
   * Each account's signed posting sum as of the day before the range's first
   * day, when the file's entries start partway through.
   */
  readonly carried: ReadonlyMap<string, string> | null;
  /** Which accounts a limited plan has frozen right now. */
  readonly frozen: ReadonlySet<string>;
  readonly groups: readonly CategoryGroupRow[];
  readonly categories: readonly CategoryRow[];
  /** Each tag's name by its id. */
  readonly tags: ReadonlyMap<string, string>;
  readonly templates: readonly TemplateRow[];
  readonly notifications: ReadonlyMap<string, NotificationRow>;
  readonly recurrences: readonly RecurrenceRow[];
  readonly plans: readonly BudgetPlanRow[];
  readonly budgetEntries: readonly BudgetEntryRow[];
  readonly entries: readonly TransactionRow[];
  /**
   * For each entry with no origin of its own that was committed from a staged
   * row with none either, that row's id: the origin the row was exported
   * under while it waited, which the entry keeps.
   */
  readonly committedFrom: ReadonlyMap<string, string>;
  /** Each split entry's legs, in `ordinal` order, zeroed ones included. */
  readonly legs: ReadonlyMap<string, readonly TransactionLegRow[]>;
  /** For each live deposit and withdrawal, the counter-account kinds its postings net to non-zero on. */
  readonly postedSides: ReadonlyMap<string, readonly CounterKind[]>;
  /** What each account was reconciled to and set to, oldest first. */
  readonly reconciliations: ReadonlyMap<string, readonly ReconciliationRow[]>;
  /** For each ticked entry, the statement's date by the account it is on. */
  readonly ticks: ReadonlyMap<string, ReadonlyMap<string, string>>;
  /** For each entry of a day a balance was set for, the accounts where it came after. */
  readonly enteredAfter: ReadonlyMap<string, readonly string[]>;
  readonly staged: readonly StagedTransactionRow[];
  readonly history: readonly AuditRow[];
};

/**
 * How much one export may hold, which each transport chooses for itself.
 *
 * `maxRows` counts entries, staged rows, budget amounts and activity events.
 * `maxContentBytes` counts what the row cap does not bound
 * (`LEDGER_FILE_CONTENT_MAX_BYTES`): the entries' free text, split legs,
 * staged rows' drafts and source data, and the history's snapshots. Both are
 * counted before anything large is read, because what they guard is the
 * server's heap.
 *
 * `maxBytes` is the finished file's size, checked once it is written, and only
 * the MCP tool sets it: to one import part's, so a file the tool returns is
 * one `add_ledger_file` takes as it is. The download is cut into parts by the
 * import page, so it has no such limit.
 */
export type LedgerFileExportLimits = {
  maxRows: number;
  maxContentBytes: number;
  maxBytes?: number;
};

/**
 * Export somebody's ledger, or some of its accounts, as a Simple Balance file.
 *
 * The limits are the transport's to choose, and the two choose differently on
 * purpose: the route allows `CSV_EXPORT_MAX_ROWS`, because the way out of this
 * product should never be narrower than the way in, and the MCP tool allows one
 * import part's worth, because its reply is serialized twice with no streaming.
 *
 * Takes no caller's transaction, unlike the writes beside it. Joining one would
 * give up the snapshot — a caller's transaction runs at its own isolation level
 * and has usually written something already — and the one thing this function
 * promises is that every section of the file was read at the same moment.
 */
export async function exportLedgerFile(
  actor: Actor,
  input: unknown,
  options: LedgerFileExportLimits,
): Promise<{ ledgerFile: string; rowCount: number; fileName: string }> {
  const selection = ledgerFileSelectionSchema.parse(input);
  const { file, today } = await readLedgerFile(actor, selection, options);
  const ledgerFile = serializeLedgerFile(file);
  if (options.maxBytes !== undefined) {
    // Measured the way the import's own schema measures a part, so a file
    // let through here is never one the import refuses for its size.
    const bytes = utf8Length(ledgerFile);
    const kinds = new Set(selection.kinds);
    if (bytes > options.maxBytes) {
      throw validationError(
        `This file would come to ${bytes.toLocaleString("en-US")} bytes, and one import part carries at most ${options.maxBytes.toLocaleString("en-US")}. ${capWayOut(kinds)}`,
        { limit: options.maxBytes, bytes },
      );
    }
  }
  return {
    ledgerFile,
    rowCount: ledgerFileRowCount(file),
    fileName: ledgerFileName(today, file.scope.accounts),
  };
}

/**
 * The splits with a part in the account the entry itself is on, or in one in
 * another currency. Nothing here writes one. A 0.2.2 server does when it moves an
 * entry, because it has never heard that a part can be in an account, and
 * `posting-repairs.ts` cannot put it right: where the part went is not known.
 */
const partsNowhere = (snapshot: LedgerSnapshot) => {
  const currencyOf = new Map(snapshot.accounts.map(({ id, currency }) => [id, currency]));
  return new Set(
    snapshot.entries.filter((row) => {
      if (row.type === "transfer") return false;
      const own = row.sourceAccountId ?? row.destinationAccountId;
      const currency = row.sourceCurrency ?? row.destinationCurrency;
      return partAccountIds(liveLegs(snapshot.legs.get(row.id) ?? [])).some(
        (id) => id === own || currencyOf.get(id) !== currency,
      );
    }),
  );
};

const partsNowhereRefusal = (rows: readonly TransactionRow[]) => {
  const NAMED = 5;
  const said = rows.slice(0, NAMED).map(({ payee, date }) => `"${payee}" on ${date}`);
  const unnamed = rows.length - said.length;
  return validationError(
    `Nothing was exported. A part of ${said.join(", ")}${unnamed ? ` and ${unnamed} more` : ""} is in the account the transaction is on, or in one in another currency, so a file cannot say where that money went. Open it, choose the right accounts, and export again.`,
    { field: "entries", transactionIds: rows.map(({ id }) => id), unnamed },
  );
};

/**
 * The ledger as a file holds it, before it is written as any one kind: a
 * statement in another program's format is made from the same one.
 */
export async function readLedgerFile(
  actor: Actor,
  selection: LedgerFileSelection,
  options: Omit<LedgerFileExportLimits, "maxBytes">,
): Promise<{ file: LedgerFile; today: string }> {
  const snapshot = await getDb().transaction(
    (tx) => readLedgerSnapshot(tx, actor, selection, options),
    { isolationLevel: "repeatable read", accessMode: "read only" },
  );
  const parsed = parseLedgerFile(assembleLedgerFile(selection, snapshot, new Date()));
  if (!parsed.ok) {
    const misplaced = partsNowhere(snapshot);
    const named = parsed.issues.map(({ field }) => /^entries\.(\d+)\.legs\./.exec(field)?.[1]);
    if (named.every((at) => at !== undefined && misplaced.has(snapshot.entries[Number(at)]!))) {
      throw partsNowhereRefusal([...misplaced]);
    }
    // The exporter's own defect, or a stored row nobody foresaw, and either way
    // a 500 rather than a refusal: nothing the caller sent can fix it. The paths
    // and nothing else go into the message, because both transports log it
    // through `log.failure` and an issue's sentence quotes keys, which are
    // people's account and category names.
    const fields = parsed.issues.map((issue) => issue.field || "(file)").join(", ");
    throw new Error(`A Simple Balance file failed its own reader at ${fields}`);
  }
  return { file: parsed.file, today: snapshot.today };
}

/**
 * The days somebody's months have started on, as a file carries them: the month
 * and the day, and not the date either works out to. Nothing at all for somebody
 * who never chose one, so theirs is still a file an earlier release can read.
 */
const monthStartsSaid = (starts: MonthStarts) =>
  starts.length === 0
    ? {}
    : { monthStarts: starts.map(({ firstMonth, day }) => ({ firstMonth, day })) };

/**
 * Every read one export makes, on the snapshot transaction it was handed.
 *
 * Counted before anything large is read, so a ledger over the cap is refused
 * after a handful of counts rather than after a hundred thousand rows have been
 * pulled into memory only to be thrown away.
 */
async function readLedgerSnapshot(
  tx: DbTransaction,
  actor: Actor,
  selection: LedgerFileSelection,
  { maxRows, maxContentBytes }: LedgerFileExportLimits,
): Promise<LedgerSnapshot> {
  const kinds = new Set(selection.kinds);
  const stored = await getPreferences(actor, tx);
  const today = todayIn(stored.timezone);
  const throughDate = selection.end !== undefined && selection.end < today ? selection.end : today;

  const accounts = await tx
    .select()
    .from(ledgerAccounts)
    .where(and(eq(ledgerAccounts.userId, actor.userId), isNull(ledgerAccounts.systemKind)))
    .orderBy(asc(ledgerAccounts.createdAt), asc(ledgerAccounts.id));
  // Read off this person's own accounts, which never include a counter-account,
  // so an id naming one is not found in exactly the way a stranger's id is.
  const owned = new Set(accounts.map((account) => account.id));
  for (const accountId of selection.accountIds ?? []) {
    if (!owned.has(accountId)) throw notFound("Account not found", { accountId });
  }

  const entryScope = entryConditions(actor, selection);
  const historyScope = historyConditions(actor, selection, stored.timezone);
  const counted = await countRows(tx, actor, kinds, entryScope, historyScope);
  if (counted.rows > maxRows) {
    throw validationError(
      `This file would hold ${counted.rows.toLocaleString("en-US")} ${capNouns(kinds)}, and one export holds at most ${maxRows.toLocaleString("en-US")}. ${capWayOut(kinds)}`,
      { limit: maxRows, count: counted.rows },
    );
  }
  if (counted.contentBytes > maxContentBytes) {
    throw validationError(
      `The ${contentNouns(kinds)} in this file would come to ${counted.contentBytes.toLocaleString("en-US")} bytes, and one export carries at most ${maxContentBytes.toLocaleString("en-US")}. ${capWayOut(kinds)}`,
      { limit: maxContentBytes, bytes: counted.contentBytes },
    );
  }

  // One read gives both what each account holds and which ones a plan has
  // frozen, from the same rows the page shows; a second implementation of
  // either would be the thing an import's balance check ends up disagreeing
  // with. Only needed where an account travels whole.
  const asOfThrough = kinds.has("accounts") ? await listAccounts(actor, throughDate, true, tx) : [];
  const start = selection.start;
  // Every account, whatever its opening date, because an entry can be dated
  // before the account it is on opened and money dated before the range is in
  // no entry. Not capped at today: entries dated between today and the first
  // day are not in the file either, so the carry is the only place they are.
  const carriedFrom =
    start !== undefined && kinds.has("accounts") && kinds.has("entries")
      ? await listAccounts(actor, addDays(start, -1), true, tx)
      : null;

  const groups = await tx
    .select()
    .from(categoryGroups)
    .where(eq(categoryGroups.userId, actor.userId))
    .orderBy(asc(categoryGroups.createdAt), asc(categoryGroups.id));
  const categoryRows = await tx
    .select()
    .from(categories)
    .where(eq(categories.userId, actor.userId))
    .orderBy(asc(categories.createdAt), asc(categories.id));
  const tagRows = await tx
    .select({ id: tags.id, name: tags.name })
    .from(tags)
    .where(eq(tags.userId, actor.userId));
  // Every template, even with templates left out, because an entry made from
  // one still names it and the file carries that name as a reference.
  const templates = await tx
    .select()
    .from(transactionTemplates)
    .where(eq(transactionTemplates.userId, actor.userId))
    .orderBy(asc(transactionTemplates.createdAt), asc(transactionTemplates.id));
  const notifications = kinds.has("templates")
    ? await tx
        .select()
        .from(templateNotifications)
        .where(eq(templateNotifications.userId, actor.userId))
    : [];
  const recurrenceRows = kinds.has("recurrences")
    ? await tx
        .select()
        .from(recurrences)
        .where(eq(recurrences.userId, actor.userId))
        .orderBy(asc(recurrences.createdAt), asc(recurrences.id))
    : [];
  const plans = kinds.has("budgets")
    ? await tx
        .select()
        .from(budgetPlans)
        .where(eq(budgetPlans.userId, actor.userId))
        .orderBy(asc(budgetPlans.createdAt), asc(budgetPlans.id))
    : [];
  const budgetEntryRows = kinds.has("budgets")
    ? await tx
        .select()
        .from(budgetEntries)
        .where(eq(budgetEntries.userId, actor.userId))
        .orderBy(asc(budgetEntries.createdAt), asc(budgetEntries.id))
    : [];

  const entries = kinds.has("entries")
    ? await tx
        .select()
        .from(transactions)
        .where(and(...entryScope))
        .orderBy(asc(transactions.date), asc(transactions.id))
    : [];
  const legs = kinds.has("entries")
    ? await readLegs(tx, actor, entryScope)
    : new Map<string, TransactionLegRow[]>();
  const committedFrom = kinds.has("entries")
    ? await readCommittedFrom(tx, actor, entryScope)
    : new Map<string, string>();
  const postedSides = kinds.has("entries")
    ? await readPostedSides(tx, actor, entryScope)
    : new Map<string, CounterKind[]>();

  // Only with every entry there is: a reconciliation missing some of its own
  // would say the account no longer agrees with its bank.
  const agreed =
    kinds.has("accounts") && kinds.has("entries") && !start && !selection.end
      ? await readReconciliations(tx, actor)
      : { reconciliations: new Map(), ticks: new Map(), enteredAfter: new Map() };

  const staged = kinds.has("staged")
    ? await tx
        .select()
        .from(stagedTransactions)
        .where(
          and(eq(stagedTransactions.userId, actor.userId), eq(stagedTransactions.status, "staged")),
        )
        .orderBy(asc(stagedTransactions.createdAt), asc(stagedTransactions.id))
    : [];
  const history = kinds.has("history")
    ? await tx
        .select()
        .from(auditEvents)
        .where(and(...historyScope))
        .orderBy(asc(auditEvents.createdAt), asc(auditEvents.id))
    : [];

  return {
    today,
    throughDate,
    // A default nobody picked is not a decision another copy should take on as
    // one: the copy it lands in has defaults of its own, and its own browser
    // will offer what it detects there.
    preferences:
      kinds.has("preferences") && stored.chosen
        ? {
            timezone: stored.timezone,
            defaultCurrency: stored.defaultCurrency,
            theme: stored.theme,
            // Said only when it is off, so that a file from somebody who never
            // touched it is still one an earlier release can read.
            ...(stored.suggestCategories ? {} : { suggestCategories: false }),
            // And the days months have started on, only once somebody chose one.
            ...monthStartsSaid(stored.monthStarts),
          }
        : null,
    accounts,
    // Only with the entries in, and only once the range has started. A balance
    // check describes what the entries add up to, so a file without them would
    // carry a figure no import of it could ever reach — and so would a range
    // starting after today, whose checks describe today: an account rebuilt
    // from it opens on the first day and holds nothing yet on this one. The
    // check is left out rather than moved past today, because a balance that
    // counted future-dated money would describe money that has not moved.
    balances:
      kinds.has("accounts") && kinds.has("entries") && (start === undefined || throughDate >= start)
        ? new Map(asOfThrough.map((account) => [String(account.id), account.balance]))
        : null,
    carried: carriedFrom
      ? new Map(carriedFrom.map((account) => [String(account.id), account.balance]))
      : null,
    frozen: new Set(
      asOfThrough.filter((account) => account.frozen).map((account) => String(account.id)),
    ),
    groups,
    categories: categoryRows,
    tags: new Map(tagRows.map((row) => [row.id, row.name])),
    templates,
    notifications: new Map(notifications.map((row) => [row.templateId, row])),
    recurrences: recurrenceRows,
    plans,
    budgetEntries: budgetEntryRows,
    entries,
    committedFrom,
    legs,
    postedSides,
    ...agreed,
    staged,
    history,
  };
}

/** What this person's accounts were reconciled to, and which entry was ticked against which. */
async function readReconciliations(
  tx: DbTransaction,
  actor: Actor,
): Promise<Pick<LedgerSnapshot, "reconciliations" | "ticks" | "enteredAfter">> {
  const records = await tx
    .select()
    .from(reconciliations)
    .where(eq(reconciliations.userId, actor.userId))
    .orderBy(
      asc(reconciliations.statementDate),
      asc(reconciliations.finishedAt),
      asc(reconciliations.id),
    );
  const byAccount = new Map<string, ReconciliationRow[]>();
  for (const row of records) {
    byAccount.set(row.accountId, [...(byAccount.get(row.accountId) ?? []), row]);
  }
  const dayOf = new Map(records.map((row) => [row.id, row.statementDate]));
  const ticks = new Map<string, Map<string, string>>();
  const ticked = await tx
    .select({
      entryId: reconciliationEntries.transactionId,
      accountId: reconciliationEntries.accountId,
      reconciliationId: reconciliationEntries.reconciliationId,
    })
    .from(reconciliationEntries)
    .where(eq(reconciliationEntries.userId, actor.userId))
    .orderBy(asc(reconciliationEntries.accountId));
  for (const { entryId, accountId, reconciliationId } of ticked) {
    const days = ticks.get(entryId) ?? new Map<string, string>();
    ticks.set(entryId, days.set(accountId, dayOf.get(reconciliationId)!));
  }
  const enteredAfter = new Map<string, string[]>();
  for (const { transaction_id: id, account_id: accountId } of await enteredAfterSet(tx, actor)) {
    enteredAfter.set(id, [...(enteredAfter.get(id) ?? []), accountId]);
  }
  return { reconciliations: byAccount, ticks, enteredAfter };
}

/**
 * Which entries the file carries: this person's, live unless deleted entries
 * were asked for, inside the range, and — for chosen accounts — every entry
 * either of whose sides is one of them, or with a part of its split in one, so a
 * transfer between two chosen accounts is one entry rather than one per account.
 */
function entryConditions(actor: Actor, selection: LedgerFileSelection): SQL[] {
  const conditions: SQL[] = [eq(transactions.userId, actor.userId)];
  if (!selection.kinds.includes("deletedEntries")) conditions.push(isNull(transactions.deletedAt));
  if (selection.start !== undefined) conditions.push(gte(transactions.date, selection.start));
  if (selection.end !== undefined) conditions.push(lte(transactions.date, selection.end));
  if (selection.accountIds !== undefined) {
    conditions.push(
      or(
        inArray(transactions.sourceAccountId, selection.accountIds),
        inArray(transactions.destinationAccountId, selection.accountIds),
        sql`${transactions.id} = any(${entriesWithPartsIn(
          actor,
          sql`select unnest(${sql.param(selection.accountIds)}::uuid[])`,
        )})`,
      )!,
    );
  }
  return conditions;
}

/**
 * Which activity events the file carries: this person's, on the days of the
 * range where they live.
 *
 * The range narrows the history because nothing else can. The history counts
 * toward the cap, and a CSV import alone logs three events for every entry it
 * brings in, so without this a person a few thousand imports in could never
 * export their history at all, and the history is the one thing in the file no
 * service can write back. The days are turned into instants by
 * `startOfDayIn` and compared as instants, rather than asking the database
 * what day an event fell on, which `calendarDayIn` answers and PostgreSQL
 * answers differently for a bare offset.
 */
function historyConditions(actor: Actor, selection: LedgerFileSelection, timezone: string): SQL[] {
  const conditions: SQL[] = [eq(auditEvents.userId, actor.userId)];
  if (selection.start !== undefined) {
    conditions.push(gte(auditEvents.createdAt, startOfDayIn(selection.start, timezone)));
  }
  if (selection.end !== undefined) {
    conditions.push(lt(auditEvents.createdAt, startOfDayIn(addDays(selection.end, 1), timezone)));
  }
  return conditions;
}

/** What the cap is counting, in the words the refusal uses for it. */
function capNouns(kinds: ReadonlySet<LedgerFileKind>): string {
  return listed(
    [
      kinds.has("entries") ? "entries" : null,
      kinds.has("staged") ? "staged rows" : null,
      kinds.has("budgets") ? "budget amounts" : null,
      kinds.has("history") ? "activity events" : null,
    ].filter((noun) => noun !== null),
  );
}

/** What the content limit is counting, in the words its refusal uses. */
function contentNouns(kinds: ReadonlySet<LedgerFileKind>): string {
  return listed(
    [
      kinds.has("entries") ? "entries" : null,
      kinds.has("staged") ? "staged rows" : null,
      kinds.has("history") ? "activity history" : null,
    ].filter((noun) => noun !== null),
  );
}

/**
 * The way out of the cap, built from what was asked for, so it names only the
 * moves that would work there. A range narrows the entries and the history and
 * nothing else. Exporting staged rows, budgets or the history separately helps
 * only beside something else that was asked for, since alone they already are.
 * With nothing that narrows and nothing to set apart, the one move left for
 * staged rows is to clear some, and budget amounts have none.
 */
function capWayOut(kinds: ReadonlySet<LedgerFileKind>): string {
  const ranged = [
    kinds.has("entries") ? "the entries" : null,
    kinds.has("history") ? "the activity history" : null,
  ].filter((noun) => noun !== null);
  const counted = (["entries", "staged", "budgets", "history"] as const).filter((kind) =>
    kinds.has(kind),
  ).length;
  const apart =
    counted > 1
      ? [
          kinds.has("staged") ? "staged rows" : null,
          kinds.has("budgets") ? "budgets" : null,
          kinds.has("history") ? "the activity history" : null,
        ].filter((noun) => noun !== null)
      : [];
  const moves: string[] = [];
  if (ranged.length) {
    moves.push(
      `narrow ${listed(ranged)} with a start and end date, and export one range at a time`,
    );
  }
  if (apart.length) moves.push(`export ${listed(apart)} separately`);
  if (moves.length) {
    const sentence = moves.join(", or ");
    return `${sentence[0]!.toUpperCase()}${sentence.slice(1)}.`;
  }
  // "This export", not "no export": the download carries ten times what one
  // agent's call does, so a budget too large for one may fit the other.
  return kinds.has("staged")
    ? "Commit or discard some of the staged rows, then export again."
    : "Budget amounts have no date to narrow them by, so this export cannot carry this many.";
}

/** How many bytes the tags these rows name come to, by the names a file writes. */
async function tagNameBytes(tx: DbTransaction, actor: Actor, tagged: SQL): Promise<number> {
  const { rows: used } = await tx.execute<{ tag_id: string; times: number }>(sql`
    select tag_id::text as tag_id, count(*)::int as times
    from (${tagged}) as tagged group by tag_id`);
  if (!used.length) return 0;
  const names = await tx
    .select({ id: tags.id, name: tags.name })
    .from(tags)
    .where(eq(tags.userId, actor.userId));
  const bytes = new Map(names.map(({ id, name }) => [id, utf8Length(JSON.stringify(name)) + 1]));
  return used.reduce((sum, { tag_id, times }) => sum + times * (bytes.get(tag_id) ?? 0), 0);
}

/**
 * The rows the cap counts — entries, staged rows, budget amounts, and the
 * activity events when the history was asked for — and the bytes the content
 * limit counts: what of each the row cap does not bound.
 *
 * The history counts here although no import part carries it, because it is
 * what makes a file large: a ledger edited for years can log ten events for
 * every entry it holds, and each event carries a whole record twice. Every
 * byte count is read in the same statement as its rows' count, off the stored
 * text, so a file over either limit is refused before any of it is pulled into
 * memory, which is the whole point of counting first. A split's legs are
 * counted whole, zeroed ones too, because the export reads every one of them;
 * an entry's own fields only for their free text, since the rest is the same
 * size on every row and the row cap already bounds it. Tags are stored as ids
 * and written as names, twenty of up to 120 characters to a record, so their
 * names are what is counted.
 */
async function countRows(
  tx: DbTransaction,
  actor: Actor,
  kinds: ReadonlySet<string>,
  entryScope: readonly SQL[],
  historyScope: readonly SQL[],
): Promise<{ rows: number; contentBytes: number }> {
  let total = 0;
  let contentBytes = 0;
  if (kinds.has("entries")) {
    const [row] = await tx
      .select({
        total: count(),
        bytes: sql<string>`coalesce(sum(octet_length(${transactions.payee}) + coalesce(octet_length(${transactions.description}), 0) + coalesce(octet_length(${transactions.notes}), 0) + coalesce(octet_length(${transactions.externalId}), 0) + coalesce(octet_length(${transactions.destinationExternalId}), 0) + coalesce(octet_length(${transactions.links}::text), 0)), 0)::text`,
      })
      .from(transactions)
      .where(and(...entryScope));
    total += row?.total ?? 0;
    contentBytes += Number(row?.bytes ?? 0);
    // The same legs `readLegs` reads, by the same subquery.
    const [legs] = await tx
      .select({
        bytes: sql<string>`coalesce(sum(octet_length(${transactionLegs}::text)), 0)::text`,
      })
      .from(transactionLegs)
      .where(
        and(
          eq(transactionLegs.userId, actor.userId),
          inArray(
            transactionLegs.transactionId,
            tx
              .select({ id: transactions.id })
              .from(transactions)
              .where(and(...entryScope, gt(transactions.legCount, 0))),
          ),
        ),
      );
    contentBytes += Number(legs?.bytes ?? 0);
    contentBytes += await tagNameBytes(
      tx,
      actor,
      sql`
        select unnest(${transactions.tagIds}) as tag_id from ${transactions}
        where ${and(...entryScope)}
        union all
        select unnest(${transactionLegs.tagIds}) from ${transactionLegs}
        join ${transactions} on ${transactions.userId} = ${transactionLegs.userId}
          and ${transactions.id} = ${transactionLegs.transactionId}
        where ${transactionLegs.userId} = ${actor.userId} and ${and(...entryScope)}`,
    );
  }
  if (kinds.has("staged")) {
    const [row] = await tx
      .select({
        total: count(),
        bytes: sql<string>`coalesce(sum(octet_length(${stagedTransactions.draft}::text) + coalesce(octet_length(${stagedTransactions.rawData}::text), 0)), 0)::text`,
      })
      .from(stagedTransactions)
      .where(
        and(eq(stagedTransactions.userId, actor.userId), eq(stagedTransactions.status, "staged")),
      );
    total += row?.total ?? 0;
    contentBytes += Number(row?.bytes ?? 0);
    contentBytes += await tagNameBytes(
      tx,
      actor,
      sql`
        select named.tag_id from ${stagedTransactions}
        cross join lateral jsonb_array_elements_text(
          jsonb_path_query_array(${stagedTransactions.draft}, ${DRAFT_TAG_IDS})
        ) as named (tag_id)
        where ${stagedTransactions.userId} = ${actor.userId}
          and ${stagedTransactions.status} = 'staged'`,
    );
  }
  if (kinds.has("budgets")) {
    const [row] = await tx
      .select({ total: count() })
      .from(budgetEntries)
      .where(eq(budgetEntries.userId, actor.userId));
    total += row?.total ?? 0;
  }
  if (kinds.has("history")) {
    const [row] = await tx
      .select({
        total: count(),
        bytes: sql<string>`coalesce(sum(coalesce(octet_length(${auditEvents.before}::text), 0) + coalesce(octet_length(${auditEvents.after}::text), 0)), 0)::text`,
      })
      .from(auditEvents)
      .where(and(...historyScope));
    total += row?.total ?? 0;
    contentBytes += Number(row?.bytes ?? 0);
  }
  return { rows: total, contentBytes };
}

/**
 * The legs of every split entry the file carries, by entry, in `ordinal` order.
 *
 * Selected through the entries' own conditions rather than a list of their
 * ids. A hundred thousand ids is past the sixty-five thousand parameters one
 * PostgreSQL statement may bind, and the subquery is the same filter the
 * entries were read with, so the two cannot disagree about which entries those
 * are. A `leg_count` of zero is an entry that is not split now, whatever legs it
 * once had: those are zeroed, and the list a reader sees for it is empty.
 */
async function readLegs(
  tx: DbTransaction,
  actor: Actor,
  entryScope: readonly SQL[],
): Promise<Map<string, TransactionLegRow[]>> {
  const rows = await tx
    .select()
    .from(transactionLegs)
    .where(
      and(
        eq(transactionLegs.userId, actor.userId),
        inArray(
          transactionLegs.transactionId,
          tx
            .select({ id: transactions.id })
            .from(transactions)
            .where(and(...entryScope, gt(transactions.legCount, 0))),
        ),
      ),
    )
    .orderBy(
      asc(transactionLegs.transactionId),
      asc(transactionLegs.ordinal),
      asc(transactionLegs.id),
    );
  const byEntry = new Map<string, TransactionLegRow[]>();
  for (const row of rows) {
    const list = byEntry.get(row.transactionId);
    if (list) list.push(row);
    else byEntry.set(row.transactionId, [row]);
  }
  return byEntry;
}

/**
 * The staged row each of the file's origin-less entries was committed from,
 * when that row had no origin either: by entry, the row's id.
 *
 * A row waiting in Staged is exported under its own id, and a commit gives the
 * entry it becomes no origin when the row had none — a CSV's row, one typed
 * into the queue, a recurrence's proposal. Without this the same entry would
 * be written under the row's id in one file and its own in the next, and a
 * ledger the first file was added to would take the second for a different
 * entry and stage it again, with the duplicate check standing aside because
 * the two origins differ. Kept on the export side rather than stored on the
 * entry, because an entry with an origin reads as having come from a file —
 * to the duplicate check, and to whether a ledger may be moved whole.
 *
 * Selected through the entries' own conditions, as `readLegs` is, and served
 * by `staged_committed_reference_idx`.
 */
async function readCommittedFrom(
  tx: DbTransaction,
  actor: Actor,
  entryScope: readonly SQL[],
): Promise<Map<string, string>> {
  const rows = await tx
    .select({ entryId: stagedTransactions.committedTransactionId, rowId: stagedTransactions.id })
    .from(stagedTransactions)
    .where(
      and(
        eq(stagedTransactions.userId, actor.userId),
        eq(stagedTransactions.status, "committed"),
        isNull(stagedTransactions.importOrigin),
        inArray(
          stagedTransactions.committedTransactionId,
          tx
            .select({ id: transactions.id })
            .from(transactions)
            .where(and(...entryScope, isNull(transactions.importOrigin))),
        ),
      ),
    );
  return new Map(rows.flatMap((row) => (row.entryId === null ? [] : [[row.entryId, row.rowId]])));
}

/**
 * Which counter-account each live deposit and withdrawal actually posted to.
 *
 * Summed per entry and per kind from the postings, and kept only where the sum
 * is not zero. That is the one honest answer after a correction, because a
 * recategorized refund appended a delta to one counter-account and its reverse
 * to the other: the side it first landed on nets to zero and the side it is on
 * now does not. Read off the postings rather than off the category, which is
 * the whole point — the category says what a fresh entry would do, and this is
 * what the old one did.
 */
async function readPostedSides(
  tx: DbTransaction,
  actor: Actor,
  entryScope: readonly SQL[],
): Promise<Map<string, CounterKind[]>> {
  const rows = await tx
    .select({
      transactionId: postings.transactionId,
      kind: ledgerAccounts.systemKind,
    })
    .from(postings)
    .innerJoin(
      ledgerAccounts,
      and(eq(ledgerAccounts.userId, postings.userId), eq(ledgerAccounts.id, postings.accountId)),
    )
    .where(
      and(
        eq(postings.userId, actor.userId),
        inArray(ledgerAccounts.systemKind, [...counterKinds]),
        inArray(
          postings.transactionId,
          tx
            .select({ id: transactions.id })
            .from(transactions)
            .where(
              and(...entryScope, isNull(transactions.deletedAt), ne(transactions.type, "transfer")),
            ),
        ),
      ),
    )
    .groupBy(postings.transactionId, ledgerAccounts.systemKind)
    .having(sql`sum(${postings.amount}) <> 0`);
  const byEntry = new Map<string, CounterKind[]>();
  for (const row of rows) {
    if (row.transactionId === null || row.kind === null) continue;
    const kind = row.kind as CounterKind;
    const list = byEntry.get(row.transactionId);
    if (list) list.push(kind);
    else byEntry.set(row.transactionId, [kind]);
  }
  return byEntry;
}

/**
 * Each record's key by its id, as `assignLedgerKeys` hands them out over rows
 * in the order they were created.
 *
 * One function for the export and for the import's reading of the ledger it
 * lands in, because the import compares a file's records with the ones here
 * by key and resolves a key to the id it stands for: two spellings of the rule
 * would be a key that names one account in the file and another here.
 */
function ledgerKeysById(rows: readonly { id: string; name: string }[]): Map<string, string> {
  const keys = assignLedgerKeys(rows.map((row) => row.name));
  return new Map(rows.map((row, at) => [row.id, keys[at]!]));
}

/** A key carrying a value only when there is one, so blank and absent read alike. */
const present = (key: string, value: unknown): JsonRecord =>
  value === null || value === undefined || value === "" ? {} : { [key]: value };

const isRecord = (value: unknown): value is JsonRecord =>
  value !== null && typeof value === "object" && !Array.isArray(value);

/**
 * A stored amount a file can carry. A staged row may hold anything at all, and
 * a JSON number is the one thing the file refuses, so a number is written as
 * the text JSON would have spelled it: what the row said, minus the claim that
 * it was ever exact.
 */
const stagedAmount = (value: unknown) =>
  typeof value === "number" ? JSON.stringify(value) : value;

/** The staged draft's own fields, passed through as they are. */
const STAGED_PASSTHROUGH = [
  "type",
  "date",
  "payee",
  "description",
  "categoryName",
  "categoryKind",
  "notes",
  "externalId",
  "destinationExternalId",
  "links",
  "adjustment",
] as const;
const STAGED_AMOUNTS = ["amount", "sourceAmount", "destinationAmount"] as const;

/** A template draft's own fields, kept as stored, which is what the format promises. */
const TEMPLATE_PASSTHROUGH = [
  "type",
  "date",
  "payee",
  "amount",
  "destinationAmount",
  "categoryName",
  "description",
  "notes",
] as const;

/** What somebody said about a loan, and nothing for a loan they said nothing about. */
function loanTerms(account: LedgerSnapshot["accounts"][number]): JsonRecord {
  // 0.2.2 leaves them on an account it makes something else.
  if (account.type !== "loan") return {};
  const { interestRate, loanPayment, loanPaymentExtras, interestCompounding } = account;
  const figures = { interestRate, loanPayment, loanPaymentExtras };
  return {
    ...Object.fromEntries(
      Object.entries(figures).flatMap(([field, value]) =>
        value === null ? [] : [[field, canonicalDecimal(value)]],
      ),
    ),
    ...(interestCompounding === "monthly" ? {} : { interestCompounding }),
  };
}

/** Copy the listed keys that hold something, and nothing else. */
function pick(source: JsonRecord, keys: readonly string[]): JsonRecord {
  const out: JsonRecord = {};
  for (const key of keys) if (source[key] !== undefined) out[key] = source[key];
  return out;
}

/**
 * The file a snapshot makes, before the reader has seen it.
 *
 * Exported for the tests that hold each rule to a snapshot built by hand.
 * Callers want `exportLedgerFile`, which reads the snapshot and then runs this
 * through `parseLedgerFile` before a byte of it is written out.
 *
 * Built so that every reference resolves. A record of a kind that was left out
 * is still named wherever something in the file names it, and travels as a
 * reference so the name has something to point at; that is what lets somebody
 * untick a kind without breaking the file. Which records are named is only
 * known once everything that can name one has been built, so the sections are
 * assembled in dependency order — entries and staged rows, then templates,
 * recurrences and budgets, then the categories they name and the groups those
 * belong to, and the accounts last.
 *
 * A uuid that no longer resolves is dropped rather than carried: a deleted
 * account or category in a template's draft or a staged row's, or a deleted
 * template on an entry. A recurrence whose own account is gone cannot be
 * proposed by anything, so it is left out whole, and so is one with a part in an
 * account that is gone.
 */
export function assembleLedgerFile(
  selection: LedgerFileSelection,
  snapshot: LedgerSnapshot,
  exportedAt: Date,
): JsonRecord {
  const kinds = new Set(selection.kinds);
  const chosen = selection.accountIds === undefined ? null : new Set(selection.accountIds);
  const start = selection.start ?? null;

  const keysFor = ledgerKeysById;
  const accountKeys = keysFor(snapshot.accounts);
  const categoryKeys = keysFor(snapshot.categories);
  const groupKeys = keysFor(snapshot.groups);
  const templateKeys = keysFor(snapshot.templates);
  const recurrenceKeys = keysFor(snapshot.recurrences);
  const categoryKinds = new Map(snapshot.categories.map((row) => [row.id, row.kind]));
  const categoryGroup = new Map(snapshot.categories.map((row) => [row.id, row.groupId]));

  // Every id something in the file names, by kind, so the sections written last
  // know which records to carry as references.
  const named = {
    accounts: new Set<string>(),
    categories: new Set<string>(),
    groups: new Set<string>(),
    templates: new Set<string>(),
  };
  const naming =
    (keys: ReadonlyMap<string, string>, into: Set<string>) =>
    (id: unknown): string | undefined => {
      if (typeof id !== "string") return undefined;
      const key = keys.get(id);
      if (key !== undefined) into.add(id);
      return key;
    };
  const account = naming(accountKeys, named.accounts);
  const category = naming(categoryKeys, named.categories);
  const group = naming(groupKeys, named.groups);
  const template = naming(templateKeys, named.templates);

  /** The tags a record carries by name, whether it holds them by id or by name. */
  const tagged = ({ tagIds, tagNames }: { tagIds?: unknown; tagNames?: unknown }) => {
    const ids = Array.isArray(tagIds) ? tagIds.flatMap((id) => snapshot.tags.get(id) ?? []) : [];
    const names = Array.isArray(tagNames) ? [...ids, ...tagNames] : (tagNames ?? ids);
    return Array.isArray(names) && !names.length ? {} : { tagNames: names };
  };

  /**
   * The origin, which is the entry's own id unless it arrived in a Simple
   * Balance file: then it keeps the one it arrived with, so a ledger moved on a
   * second time is still recognized by the copy it started in. One committed
   * from a row that waited in Staged keeps the row's id, which is what every
   * export written while it waited called it.
   */
  const originOf = (row: TransactionRow) =>
    row.importOrigin ?? snapshot.committedFrom.get(row.id) ?? row.id;
  /** Whether an account travels whole, so with what it was reconciled to. */
  const travelsWhole = (id: string) => kinds.has("accounts") && (chosen === null || chosen.has(id));

  const entries = snapshot.entries.map((row) => {
    const draft = transactionToDraft(row, snapshot.legs.get(row.id) ?? []);
    // Only on an account the entry is still on. One moved to another account
    // keeps the tick, which is how the page says what has changed since, and a
    // file whose entry is ticked on an account it is not on is one no copy reads.
    const on = new Set(heldAccountIds(row, snapshot.legs.get(row.id)));
    // By key, because the ticks are read in the order of the accounts' ids, and a
    // ledger moved to another copy would come out of it as a different file.
    const reconciled = [...(snapshot.ticks.get(row.id) ?? [])]
      .flatMap(([id, day]) =>
        on.has(id) && travelsWhole(id) ? [[accountKeys.get(id)!, day] as const] : [],
      )
      .sort(([a], [b]) => (a < b ? -1 : 1));
    const afterBalanceSet = (snapshot.enteredAfter.get(row.id) ?? [])
      .flatMap((id) => (on.has(id) && travelsWhole(id) ? [accountKeys.get(id)!] : []))
      .sort();
    const common = {
      id: originOf(row),
      date: draft.date,
      payee: draft.payee,
      ...present("description", draft.description),
      ...present("notes", draft.notes),
      ...present("externalId", draft.externalId),
      ...tagged(draft),
      ...(draft.links?.length ? { links: draft.links } : {}),
      ...(reconciled.length ? { reconciled: Object.fromEntries(reconciled) } : {}),
      ...(afterBalanceSet.length ? { afterBalanceSet } : {}),
      ...present("template", template(draft.templateId)),
      ...(row.deletedAt === null ? {} : { deleted: true }),
      ...present("category", category(draft.categoryId)),
    };
    if (draft.type === "transfer") {
      return {
        ...common,
        type: "transfer",
        from: account(draft.fromAccountId),
        to: account(draft.toAccountId),
        sourceAmount: draft.sourceAmount,
        destinationAmount: draft.destinationAmount,
        ...present("destinationExternalId", draft.destinationExternalId),
      };
    }
    const legs = draft.legs?.map((leg) => ({
      ...(leg.accountId
        ? { account: account(leg.accountId), ...present("externalId", leg.externalId) }
        : { category: category(leg.categoryId) ?? null }),
      amount: leg.amount,
      ...present("note", leg.note),
      ...tagged(leg),
    }));
    const side =
      draft.type === "deposit"
        ? { type: "deposit", to: account(draft.toAccountId) }
        : { type: "withdrawal", from: account(draft.fromAccountId) };
    return {
      ...common,
      ...side,
      amount: draft.amount,
      ...(draft.adjustment && !onlyMovesMoney(draft) ? { adjustment: true } : {}),
      ...(legs ? { legs } : {}),
      ...present("postedAs", row.deletedAt === null ? postedAs(row.id, draft) : undefined),
    };
  });

  /**
   * The side an entry's postings hit, written only where it is not the side
   * `resolveEntrySide` would choose from the kinds the file gives its
   * categories. That happens when a category was widened to `both` after a
   * refund was filed under it, because widening reposts nothing. Where the
   * kinds no longer resolve at all, the actual side is written, because there
   * is no expected one for it to agree with.
   */
  function postedAs(
    id: string,
    draft: {
      type: EntryType;
      categoryId?: string | null;
      legs?: readonly { categoryId?: string | null }[];
    },
  ): CounterKind | undefined {
    const actual = snapshot.postedSides.get(id);
    if (actual?.length !== 1) return undefined;
    const kindsNamed = [draft.categoryId, ...(draft.legs ?? []).map((leg) => leg.categoryId)]
      .map((categoryId) => (categoryId ? categoryKinds.get(categoryId) : undefined))
      .filter((kind): kind is CategoryKind => kind !== undefined);
    const expected = resolveEntrySide(draft.type, kindsNamed);
    return expected.ok && expected.counterKind === actual[0] ? undefined : actual[0];
  }

  const staged = snapshot.staged.map((row) => {
    const stored = isRecord(row.draft) ? row.draft : {};
    const draft: JsonRecord = {
      ...pick(stored, STAGED_PASSTHROUGH),
      ...present("from", account(stored.fromAccountId)),
      ...present("to", account(stored.toAccountId)),
      ...present("category", category(stored.categoryId)),
      ...present("template", template(stored.templateId)),
      ...tagged(stored),
    };
    for (const field of STAGED_AMOUNTS) {
      if (stored[field] !== undefined) draft[field] = stagedAmount(stored[field]);
    }
    // A split the queue can still repair is carried; anything else in that
    // field is not a split, and the file has no place for whatever it is.
    if (Array.isArray(stored.legs) && stored.legs.every(isRecord)) {
      draft.legs = stored.legs.map((leg) => ({
        ...pick(leg, ["categoryName", "categoryKind", "externalId", "note"]),
        ...present("category", category(leg.categoryId)),
        // Null where nothing here answers to it, and never left out, which
        // would file it as spending under nothing.
        ...(typeof leg.accountId === "string" ? { account: account(leg.accountId) ?? null } : {}),
        ...tagged(leg),
        ...(leg.amount === undefined ? {} : { amount: stagedAmount(leg.amount) }),
      }));
    }
    return { id: row.importOrigin ?? row.id, draft, rawData: row.rawData ?? null };
  });

  const wholeTemplates = kinds.has("templates") && chosen === null;
  const templateRecords = snapshot.templates.flatMap((row) => {
    const key = templateKeys.get(row.id)!;
    if (wholeTemplates) {
      const stored = isRecord(row.draft) ? row.draft : {};
      const notification = snapshot.notifications.get(row.id);
      return [
        {
          key,
          name: row.name,
          detail: "full",
          draft: {
            ...pick(stored, TEMPLATE_PASSTHROUGH),
            ...present("from", account(stored.fromAccountId)),
            ...present("to", account(stored.toAccountId)),
            ...present("category", category(stored.categoryId)),
            ...tagged(stored),
            ...(Array.isArray(stored.legs)
              ? {
                  legs: stored.legs.filter(isRecord).map((leg) => ({
                    ...pick(leg, ["categoryName", "amount", "note"]),
                    ...present("category", category(leg.categoryId)),
                    ...present("account", account(leg.accountId)),
                    ...tagged(leg),
                  })),
                }
              : {}),
          },
          notification: notification
            ? {
                frequency: notification.frequency,
                interval: notification.interval,
                anchorDate: notification.anchorDate,
                monthPolicy: notification.monthPolicy,
                weekendPolicy: notification.weekendPolicy,
                position:
                  notification.positionOrdinal !== null && notification.positionWeekday !== null
                    ? {
                        ordinal: notification.positionOrdinal,
                        weekday: notification.positionWeekday,
                      }
                    : null,
                time: notification.notifyAt,
                // The watermark, and the reason the reminder travels at all
                // rather than being set up again: a one-time reminder the
                // source already sent must not be sent a second time by the
                // copy it moves to.
                lastNotifiedDate: notification.lastNotifiedDate,
              }
            : null,
        },
      ];
    }
    return named.templates.has(row.id) ? [{ key, name: row.name, detail: "reference" }] : [];
  });

  const recurrenceRecords =
    kinds.has("recurrences") && chosen === null
      ? snapshot.recurrences.flatMap((row) => {
          const shape = isRecord(row.shape) ? row.shape : {};
          const type = shape.type;
          // Looked up before anything is marked as named, so a recurrence left
          // out does not leave a reference behind for an account nothing needs.
          const from =
            type === "deposit" ? undefined : accountKeys.get(String(shape.fromAccountId));
          const to = type === "withdrawal" ? undefined : accountKeys.get(String(shape.toAccountId));
          const parts = Array.isArray(shape.legs) ? shape.legs.filter(isRecord) : [];
          if (
            (type !== "deposit" && from === undefined) ||
            (type !== "withdrawal" && to === undefined) ||
            parts.some((leg) => leg.accountId && !accountKeys.has(String(leg.accountId)))
          ) {
            return [];
          }
          return [
            {
              key: recurrenceKeys.get(row.id)!,
              name: row.name,
              shape: {
                type,
                ...(type === "deposit" ? {} : { from: account(shape.fromAccountId) }),
                ...(type === "withdrawal" ? {} : { to: account(shape.toAccountId) }),
                ...pick(shape, [
                  "amount",
                  ...(type === "transfer" ? ["destinationAmount"] : []),
                  "payee",
                  "description",
                  "categoryName",
                  "categoryKind",
                  "notes",
                ]),
                ...present("category", category(shape.categoryId)),
                ...tagged(shape),
                ...(Array.isArray(shape.legs)
                  ? {
                      legs: parts.map((leg) => ({
                        ...pick(leg, ["categoryName", "amount", "note"]),
                        ...present("category", category(leg.categoryId)),
                        ...present("account", account(leg.accountId)),
                        ...tagged(leg),
                      })),
                    }
                  : {}),
              },
              schedule: ruleOf(row),
              notifyOnCreate: row.notifyOnCreate,
              lastOccurrenceDate: row.lastOccurrenceDate,
            },
          ];
        })
      : [];

  const target = (row: { categoryId: string | null; groupId: string | null }) =>
    row.categoryId !== null
      ? { category: category(row.categoryId) }
      : { group: group(row.groupId) };
  const categoryName = new Map(snapshot.categories.map((row) => [row.id, row.name]));
  const groupName = new Map(snapshot.groups.map((row) => [row.id, row.name]));
  const plans = snapshot.plans.map((row) => {
    const view = planView(
      row,
      row.categoryId !== null
        ? { kind: "category", id: row.categoryId, name: categoryName.get(row.categoryId) ?? "" }
        : { kind: "group", id: row.groupId ?? "", name: groupName.get(row.groupId ?? "") ?? "" },
      // The file names a period by its key alone, so the days it covers here are
      // nothing it needs.
      CALENDAR_MONTHS,
    );
    return {
      ...target(row),
      currency: view.currency,
      periodUnit: view.periodUnit,
      amount: view.amount,
      activeFrom: view.activeFrom,
      activeTo: view.activeTo,
      rollover: view.rollover,
      rolloverCap: view.rolloverCap,
      targetAmount: view.targetAmount,
      targetDate: view.targetDate,
      // Written only where it says something, so a file from a ledger with no
      // such fund is one a version from before them still reads.
      ...(view.targetRepeatMonths === null ? {} : { targetRepeatMonths: view.targetRepeatMonths }),
      lookbackPeriods: view.lookbackPeriods,
      percentOfPrevious: view.percentOfPrevious,
      percentOfIncome: view.percentOfIncome,
      priority: view.priority,
    };
  });
  const budgetAmounts = snapshot.budgetEntries.map((row) => ({
    ...target(row),
    currency: row.currency,
    periodUnit: row.periodUnit,
    periodStart: row.periodStart,
    amount: canonicalDecimal(row.amount),
  }));

  // Categories next, because everything above may have named one. In a file
  // of chosen accounts, "categories" means the ones its entries name, whole;
  // otherwise it means all of them. A category travelling either way names its
  // group, so the groups are decided after it.
  const wholeCategories = kinds.has("categories");
  const categoryRecords = snapshot.categories.flatMap((row) => {
    const included = wholeCategories && chosen === null ? true : named.categories.has(row.id);
    if (!included) return [];
    const common = {
      key: categoryKeys.get(row.id)!,
      name: row.name,
      kind: row.kind,
      group: group(categoryGroup.get(row.id)) ?? null,
    };
    return wholeCategories
      ? [{ ...common, detail: "full", archivedAt: row.archivedAt?.toISOString() ?? null }]
      : [{ ...common, detail: "reference" }];
  });
  const groupRecords = snapshot.groups.flatMap((row) => {
    const included = wholeCategories && chosen === null ? true : named.groups.has(row.id);
    if (!included) return [];
    return [
      {
        key: groupKeys.get(row.id)!,
        name: row.name,
        detail: wholeCategories ? "full" : "reference",
        policy: row.policy,
      },
    ];
  });

  // Accounts last, for the same reason. Whole when every account was asked
  // for, whole for the ones somebody chose, and a reference for anything else
  // the file names — the far side of a transfer, most often.
  const origins = new Map(snapshot.entries.map((row) => [row.id, originOf(row)]));
  const accountRecords = snapshot.accounts.flatMap((row) => {
    if (!travelsWhole(row.id)) {
      return named.accounts.has(row.id)
        ? [
            {
              key: accountKeys.get(row.id)!,
              name: row.name,
              detail: "reference",
              type: row.type,
              currency: row.currency,
            },
          ]
        : [];
    }
    const archivedAt = row.archivedAt?.toISOString() ?? null;
    const agreed = snapshot.reconciliations.get(row.id) ?? [];
    return [
      {
        key: accountKeys.get(row.id)!,
        name: row.name,
        detail: "full",
        type: row.type,
        currency: row.currency,
        openingDate: row.openingDate,
        openingBalance: canonicalDecimal(row.openingBalance),
        institution: row.institution,
        notes: row.notes,
        inBudget: row.inBudget,
        archivedAt,
        // Information and nothing more. Whether an account is frozen is the
        // copy it lands in's question to answer, from that copy's own plan.
        inUse: archivedAt === null && !snapshot.frozen.has(row.id),
        carriedForward:
          start !== null && kinds.has("entries")
            ? { date: start, amount: snapshot.carried?.get(row.id) }
            : null,
        ...(snapshot.balances ? { balance: snapshot.balances.get(row.id) } : {}),
        ...loanTerms(row),
        ...(agreed.length
          ? {
              reconciliations: agreed.map((each) => ({
                kind: each.kind,
                statementDate: each.statementDate,
                statementBalance: canonicalDecimal(each.statementBalance),
                finishedAt: each.finishedAt?.toISOString() ?? null,
                ...present("adjustment", origins.get(each.adjustmentId ?? "")),
              })),
            }
          : {}),
      },
    ];
  });

  return {
    format: LEDGER_FILE_FORMAT,
    exportedAt: exportedAt.toISOString(),
    throughDate: snapshot.throughDate,
    producer: { version: APP_VERSION },
    scope: {
      kinds: ledgerFileKinds.filter((kind) => kinds.has(kind)),
      accounts: chosen === null ? "all" : "chosen",
      start,
      end: selection.end ?? null,
    },
    preferences: snapshot.preferences,
    groups: groupRecords,
    categories: categoryRecords,
    accounts: accountRecords,
    templates: templateRecords,
    recurrences: recurrenceRecords,
    budgets: { plans, entries: budgetAmounts },
    entries,
    staged,
    ...(kinds.has("history")
      ? {
          history: snapshot.history.map((row) => ({
            createdAt: row.createdAt.toISOString(),
            actorSource: row.actorSource,
            entityType: row.entityType,
            // An event about the person themselves — a preference saved, the
            // agents a password change disconnected — is about the owner, and
            // says so in a word rather than in their id. Compared with the
            // row's own owner rather than by entity type, so an event about
            // them added later is covered too; a fixed string rather than
            // nothing, because every copy in the field requires the field.
            entityId: row.entityId === row.userId ? HISTORY_OWNER_ENTITY_ID : row.entityId,
            operation: row.operation,
            // The owner id goes for the reason it goes from every agent's
            // reply, and the acting agent's `clientId` with it: both name
            // things on the copy the file is leaving, and neither means
            // anything anywhere else.
            before: withoutUserId(row.before),
            after: withoutUserId(row.after),
          })),
        }
      : {}),
  };
}

// ---------------------------------------------------------------------------
// Adding a file to a ledger that may already hold one.
// ---------------------------------------------------------------------------

/**
 * The kinds a ledger's own records are read in for an import: everything a
 * file's records can be the same as, and nothing that counts toward a row cap.
 * Entries and staged rows are asked about by origin instead, which is one
 * indexed lookup rather than a ledger read into memory.
 */
const HERE_KINDS: readonly LedgerFileKind[] = [
  "categories",
  "accounts",
  "templates",
  "recurrences",
  "budgets",
];

/**
 * Limits that cannot refuse. The export's own are about a download, and a
 * ledger read in so a file can be compared with it is never sent anywhere: its
 * size is the destination's, which the person already has.
 */
const UNBOUNDED: LedgerFileExportLimits = {
  maxRows: Number.MAX_SAFE_INTEGER,
  maxContentBytes: Number.MAX_SAFE_INTEGER,
};

/** What every write of the add says in the history, the way a CSV's say `create_from_csv`. */
const ADD_OPERATION = "create_from_ledger_file";

/**
 * One part of a file, read and held to the part cap, before anything asks the
 * database.
 *
 * The cap is `MAX_BULK_SELECTION_ENTRIES`, the number a mass edit, a mass
 * delete, a commit and a CSV import share, because a part that staged more
 * rows than one commit can clear would be a cap doing damage. The splitter
 * never cuts a part over it; a hand-made file, or a browser download handed
 * whole to an agent, can be, and is refused with `splitLedgerFile`'s rules.
 */
function readPart(text: string): LedgerFile {
  const parsed = parseLedgerFileText(text);
  if (!parsed.ok) {
    // The reader's own sentences, each with the path into the file it is
    // about, so the browser and an agent are told the same thing the page's
    // own reading of the file said before it was ever sent.
    const first = parsed.issues[0]!;
    throw validationError(first.message, { issues: parsed.issues });
  }
  const count = ledgerFileRowCount(parsed.file);
  if (count > MAX_BULK_SELECTION_ENTRIES) {
    throw validationError(
      `This part holds ${count.toLocaleString("en-US")} entries, staged rows and budget amounts, and one part holds at most ${MAX_BULK_SELECTION_ENTRIES.toLocaleString("en-US")}. The import page cuts a larger file into parts; export a larger ledger one date range at a time to send it yourself, or cut this file the way the page does: every part carries every record section whole, the entries go across the parts in date order with budgets.entries and then staged after them, history goes in no part, and only the last part keeps each account's balance. Send every part with the same decisions, its own idempotencyKey, and part saying which it is.`,
      { limit: MAX_BULK_SELECTION_ENTRIES, count },
    );
  }
  // The same number for the records, held apart from the rows: every one is
  // created or matched in this part's one transaction under every namespace
  // lock, and each create reads its whole namespace for a name clash, so an
  // unbounded list would be a part that holds a connection for as long as
  // the list is long.
  const records = ledgerFileRecordCount(parsed.file);
  if (records > MAX_BULK_SELECTION_ENTRIES) {
    throw validationError(
      `This part holds ${records.toLocaleString("en-US")} accounts, reconciliations, categories, groups, templates, recurring transactions and budgets, and one part holds at most ${MAX_BULK_SELECTION_ENTRIES.toLocaleString("en-US")}. Every part carries all of them, so leave some kinds out of the export, such as budgets or categories, to bring it under that.`,
      { limit: MAX_BULK_SELECTION_ENTRIES, count: records },
    );
  }
  return parsed.file;
}

/**
 * Which of these origins this ledger already has, as an entry or as a row
 * still waiting in Staged.
 *
 * Five places, in one statement so a commit landing between two lookups cannot
 * slip an origin past both:
 *
 * - an entry's own id, which is what a file re-imported into the ledger it was
 *   exported from carries;
 * - an entry's `import_origin`, deleted entries included, because deleting an
 *   entry is a decision about it and importing it again would undo that;
 * - a waiting row's own id, which is the origin its export wrote when the row
 *   never had one of its own;
 * - a waiting row's `import_origin`, and either of a row that was joined to
 *   another as one transfer, which is here as half of that transfer;
 * - the id of a row with no origin that has been committed, which is the
 *   origin its entry is exported under from then on (`readCommittedFrom`), so
 *   a file written while the row waited is still skipped once it is in the
 *   books, whether or not the entry was deleted since.
 *
 * Every branch leads with the owner, so nothing of anybody else's is ever
 * matched — a forged origin can at worst make somebody's own import skip an
 * entry of their own — and so Citus routes the statement to one shard group.
 * The array is bound once per branch rather than once, because a bound
 * parameter cannot be named twice in a Drizzle template; five copies of at most
 * twenty thousand ids is a few megabytes at the very worst, against a lookup
 * that each branch answers from an index.
 */
async function findImportOrigins(
  tx: DbTransaction,
  actor: Actor,
  origins: readonly string[],
): Promise<Set<string>> {
  if (!origins.length) return new Set();
  const wanted = () => sql`${sql.param([...origins])}::uuid[]`;
  const found = await tx.execute<{ origin: string }>(sql`
    select id::text as origin from ledger_transaction
     where user_id = ${actor.userId} and id = any(${wanted()})
    union
    select import_origin::text from ledger_transaction
     where user_id = ${actor.userId} and import_origin is not null
       and import_origin = any(${wanted()})
    union
    select id::text from staged_transaction
     where user_id = ${actor.userId} and status in ('staged', 'joined')
       and id = any(${wanted()})
    union
    select import_origin::text from staged_transaction
     where user_id = ${actor.userId} and status in ('staged', 'joined')
       and import_origin is not null and import_origin = any(${wanted()})
    union
    select id::text from staged_transaction
     where user_id = ${actor.userId} and status = 'committed' and import_origin is null
       and id = any(${wanted()})
  `);
  return new Set(found.rows.map((row) => String(row.origin)));
}

/**
 * Which of these origins are here only as a row still waiting in Staged, and
 * not in the books: an earlier add of the same file staged them and nobody has
 * committed or discarded them yet. A move skips an origin it finds anywhere,
 * so it would skip these and leave the books short of them; it refuses while
 * there are any instead, and this is the read that counts them.
 *
 * One statement, for the reason `findImportOrigins` is one: a commit landing
 * between two reads would otherwise count a row that is already an entry. A
 * row committed with no origin of its own is not looked for, because the entry
 * it became has none either and the ledger is no longer one a file can be
 * moved into.
 */
async function findWaitingOrigins(
  tx: DbTransaction,
  actor: Actor,
  origins: readonly string[],
): Promise<Set<string>> {
  if (!origins.length) return new Set();
  const wanted = () => sql`${sql.param([...origins])}::uuid[]`;
  const found = await tx.execute<{ origin: string }>(sql`
    (select id::text as origin from staged_transaction
      where user_id = ${actor.userId} and status = 'staged' and id = any(${wanted()})
     union
     select import_origin::text from staged_transaction
      where user_id = ${actor.userId} and status = 'staged' and import_origin is not null
        and import_origin = any(${wanted()}))
    except
    (select id::text from ledger_transaction
      where user_id = ${actor.userId} and id = any(${wanted()})
     union
     select import_origin::text from ledger_transaction
      where user_id = ${actor.userId} and import_origin is not null
        and import_origin = any(${wanted()}))
  `);
  return new Set(found.rows.map((row) => String(row.origin)));
}

/**
 * Whether this ledger holds anything that did not come from a Simple Balance
 * file: an entry, deleted or not, or a row waiting in Staged, without an
 * origin. Moving a whole ledger straight into the books is offered only where
 * it holds nothing else, and this is the read that says so, for the preview
 * and, under the move's own locks, for the move.
 *
 * A deleted entry counts: one typed by hand and deleted since is still somebody
 * having typed into this ledger. The two are told apart, and the waiting rows
 * counted, because they are different refusals: a waiting row is cured by
 * discarding it, and an entry by nothing. One statement still, so the preview
 * and the move each take one read under their locks.
 */
async function moveBlocked(
  tx: DbTransaction,
  actor: Actor,
): Promise<{ entries: boolean; stagedRows: number }> {
  const result = await tx.execute<{ entries: boolean; staged_rows: number }>(sql`
    select exists (
             select 1 from ledger_transaction
              where user_id = ${actor.userId} and import_origin is null
           ) as entries,
           (select count(*)::int from staged_transaction
             where user_id = ${actor.userId} and status = 'staged' and import_origin is null
           ) as staged_rows
  `);
  const row = result.rows[0];
  return { entries: Boolean(row?.entries), stagedRows: Number(row?.staged_rows ?? 0) };
}

/**
 * `facts.move` from that read. An entry wins when both are there, because
 * discarding the rows would not help then, and `stagedRows` is zero exactly
 * when the rows are not the whole of the answer.
 */
function moveFacts(blocked: { entries: boolean; stagedRows: number }): LedgerFileFacts["move"] {
  if (blocked.entries) {
    return { qualifies: false, reason: LEDGER_FILE_MOVE_BLOCKED, stagedRows: 0 };
  }
  if (blocked.stagedRows > 0) {
    return {
      qualifies: false,
      reason: ledgerFileMoveStagedBlocked(blocked.stagedRows),
      stagedRows: blocked.stagedRows,
    };
  }
  return { qualifies: true, reason: null, stagedRows: 0 };
}

/**
 * What each account here holds, against what this part of a file brought:
 * its live transactions, and how many of those came from the file's entries by
 * origin. Keyed by the account's key here, which is how the plan finds it.
 *
 * For a file whose entries start partway through, only what is dated from its
 * first day: money before it is what the file carries forward, and the earlier
 * ranges that brought it are exactly what a later range is meant to land on.
 * Deleted transactions are left out on both sides, because voided they net to
 * nothing and so cannot keep a balance from coming out.
 */
async function readHeldHere(
  tx: DbTransaction,
  actor: Actor,
  keys: ReadonlyMap<string, string>,
  origins: readonly string[],
  file: LedgerFile,
): Promise<Record<string, { entries: number; fromFile: number }>> {
  const result = await tx.execute<{ id: string; entries: number; from_file: number }>(sql`
    select a.id::text as id,
           count(*)::int as entries,
           count(*) filter (
             where coalesce(t.import_origin, t.id) = any(${sql.param([...origins])}::uuid[])
           )::int as from_file
      from (
        select source_account_id as account_id, id as transaction_id
          from ledger_transaction where user_id = ${actor.userId}
        union
        select destination_account_id, id
          from ledger_transaction where user_id = ${actor.userId}
        union
        select account_id, transaction_id
          from transaction_leg where user_id = ${actor.userId}
      ) touched
      join ledger_account a on a.user_id = ${actor.userId} and a.id = touched.account_id
      join ledger_transaction t on t.user_id = a.user_id and t.id = touched.transaction_id
     where a.user_id = ${actor.userId}
       and a.system_kind is null
       and t.deleted_at is null
       and (${file.scope.start}::date is null or t.date >= ${file.scope.start}::date)
     group by a.id
  `);
  return Object.fromEntries(
    result.rows.flatMap((row) => {
      const key = keys.get(String(row.id));
      return key === undefined
        ? []
        : [[key, { entries: Number(row.entries), fromFile: Number(row.from_file) }] as const];
    }),
  );
}

/**
 * Everything an import asks the database, on the caller's transaction:
 * this ledger's own records in the form a file writes them, the plan's limit
 * and the settings chosen here, and which of the file's entries and staged rows
 * are already here by origin.
 *
 * **The records are read by the exporter itself.** Its snapshot read and its
 * assembly, the same code that wrote the file, write this ledger's records as a
 * file would carry them, so "the same record" means "would export to the same
 * record". That is what makes a record an earlier part of this import created
 * read as the same one when the next part arrives, and a file added twice
 * write nothing the second time, without anything keeping a list of what an
 * import made.
 *
 * Shared by the preview and the add, which reads it under the locks its writes
 * will hold, so what it plans against cannot change before it writes.
 */
async function readLedgerFileFacts(
  tx: DbTransaction,
  actor: Actor,
  file: LedgerFile,
): Promise<LedgerFileFacts> {
  const selection = ledgerFileSelectionSchema.parse({ kinds: HERE_KINDS });
  const snapshot = await readLedgerSnapshot(tx, actor, selection, UNBOUNDED);
  const assembled = parseLedgerFile(assembleLedgerFile(selection, snapshot, new Date()));
  if (!assembled.ok) {
    // The export's defect, met on the way in rather than out, and a 500 for
    // the reason it is one there: nothing the caller sent can fix it. Paths
    // only, because a sentence here quotes somebody's account names.
    const fields = assembled.issues.map((issue) => issue.field || "(file)").join(", ");
    throw new Error(`This ledger's own records failed the Simple Balance file reader at ${fields}`);
  }
  const here = assembled.file;
  const idsByKey = (rows: readonly { id: string; name: string }[]) =>
    Object.fromEntries([...ledgerKeysById(rows)].map(([id, key]) => [key, id]));
  const entitlement = await getEntitlement(actor, tx);
  const stored = await getPreferences(actor, tx);
  const live = file.entries.filter((entry) => !entry.deleted).map((entry) => entry.id);
  const deleted = file.entries.filter((entry) => entry.deleted).map((entry) => entry.id);
  const staged = file.staged.map((row) => row.id);
  const found = await findImportOrigins(tx, actor, [...live, ...deleted, ...staged]);
  const waiting = await findWaitingOrigins(tx, actor, [...live, ...deleted]);
  const blocked = await moveBlocked(tx, actor);
  // The live entries already here, by each account of the file's they name: a
  // move refuses to bring an account in new while any are on another account
  // here, because it passes over them and the new account would never hold
  // them. Not one waiting in Staged, which is on no account yet and which a
  // move refuses over in its own words.
  const alreadyHereOn = new Map<string, number>();
  for (const entry of file.entries) {
    if (entry.deleted || !found.has(entry.id) || waiting.has(entry.id)) continue;
    for (const key of ledgerEntryAccounts(entry))
      alreadyHereOn.set(key, (alreadyHereOn.get(key) ?? 0) + 1);
  }
  // Only where a move is possible at all: a ledger that cannot take one is
  // never asked what its accounts hold, and that is every busy ledger, whose
  // every transaction this would otherwise count on every preview.
  const move = moveFacts(blocked);
  const heldHere = !move.qualifies
    ? {}
    : await readHeldHere(tx, actor, ledgerKeysById(snapshot.accounts), [...live, ...deleted], file);
  return {
    here: {
      groups: here.groups,
      categories: here.categories,
      accounts: here.accounts,
      templates: here.templates,
      recurrences: here.recurrences,
      budgets: here.budgets,
      ids: {
        group: idsByKey(snapshot.groups),
        category: idsByKey(snapshot.categories),
        account: idsByKey(snapshot.accounts),
        template: idsByKey(snapshot.templates),
        recurrence: idsByKey(snapshot.recurrences),
      },
      // A limit only where one is in force: a deployment that sells nothing,
      // and the paid plan, keep every account in use.
      limit:
        entitlement.billing && entitlement.accountLimit !== null ? entitlement.accountLimit : null,
      preferences: {
        chosen: stored.chosen,
        timezone: stored.timezone,
        defaultCurrency: stored.defaultCurrency,
        theme: stored.theme as Theme,
        ...(stored.suggestCategories ? {} : { suggestCategories: false }),
        ...monthStartsSaid(stored.monthStarts),
      },
    },
    rows: {
      alreadyHere: live.filter((origin) => found.has(origin)).length,
      stagedAlreadyHere: staged.filter((origin) => found.has(origin)).length,
      deletedAlreadyHere: deleted.filter((origin) => found.has(origin)).length,
      waiting: waiting.size,
      alreadyHereOn: Object.fromEntries(alreadyHereOn),
      heldHere,
    },
    move,
  };
}

/**
 * What adding one part of a file to this ledger would do, with nothing decided
 * yet. Writes nothing at all, not even an audit row.
 *
 * One snapshot, `REPEATABLE READ, READ ONLY`, like the export, so the records,
 * the places and the origins it reports were all true at the same moment. The
 * plan in the reply is the one the add will run with the same file and no
 * decisions, and `movePlan` the one a move will, and each refuses with exactly
 * its plan's problems until they are decided; a page holding a file of several
 * parts previews each, merges the facts and plans the whole file itself.
 */
export async function previewLedgerFile(actor: Actor, input: unknown): Promise<LedgerFilePreview> {
  const { ledgerFile } = ledgerFilePreviewInputSchema.parse(input);
  const file = readPart(ledgerFile);
  const facts = await getDb().transaction((tx) => readLedgerFileFacts(tx, actor, file), {
    isolationLevel: "repeatable read",
    accessMode: "read only",
  });
  return {
    ...facts,
    plan: planLedgerFileAdd({ file, facts }).plan,
    movePlan: planLedgerFileMove({ file, facts }).plan,
  };
}

/**
 * The accounts an add may write staged rows against without having locked
 * them first: every account here whose name folds onto one the file carries or
 * a decision names, and every account a decision matches by id.
 *
 * Taken before anything else, because the order `helpers.ts` asks for puts the
 * accounts first and the namespaces after them. An account the plan then uses
 * that is not among them can only have come into being or been renamed in
 * between, and the add refuses rather than write against it unlocked.
 */
async function lockNamedAccounts(
  tx: DbTransaction,
  actor: Actor,
  file: LedgerFile,
  decisions: readonly LedgerFileDecision[],
): Promise<Set<string>> {
  const names = new Set(file.accounts.map((account) => normalizeHumanName(account.name)));
  const matched: string[] = [];
  for (const decision of decisions) {
    if (decision.kind !== "account") continue;
    if (decision.action === "rename" || (decision.action === "create" && decision.name)) {
      names.add(normalizeHumanName(decision.name!));
    }
    if (decision.action === "match") matched.push(decision.id);
  }
  const rows = await tx
    .select({ id: ledgerAccounts.id, name: ledgerAccounts.name })
    .from(ledgerAccounts)
    .where(and(eq(ledgerAccounts.userId, actor.userId), isNull(ledgerAccounts.systemKind)));
  const locked = [
    ...rows.filter((row) => names.has(normalizeHumanName(row.name))).map((row) => row.id),
    ...matched,
  ];
  await lockAccountReferences(tx, actor, locked);
  return new Set(locked);
}

/**
 * Every lock a part's writes take, up front and in the order `helpers.ts` asks
 * for, so nothing the services below take afterward can deadlock against
 * another write: each re-takes these for free, and a record a part creates has
 * an id nobody else can know yet. The payee lock is the one that makes what is
 * read under them what the writes meet: every path by which a person or an
 * agent writes an entry or stages a row takes it.
 */
async function lockForPart(
  tx: DbTransaction,
  actor: Actor,
  file: LedgerFile,
  decisions: readonly LedgerFileDecision[],
): Promise<Set<string>> {
  const locked = await lockNamedAccounts(tx, actor, file, decisions);
  await lockAccountNamespace(tx, actor);
  await lockCategoryNamespace(tx, actor);
  await lockPayeeNamespace(tx, actor);
  await lockTransactionTemplateNamespace(tx, actor);
  await lockRecurrenceNamespace(tx, actor);
  return locked;
}

/** What one record a part wrote was, for the rest of the part and for a later try of it. */
type RecordWritten =
  | { readonly kind: "preferences" | "budget_entry" | "reconciliation" }
  | {
      readonly kind: LedgerImportKind;
      readonly key: string;
      readonly id: string;
      /** Archived as it came in, which only a move writes transactions into. */
      readonly archived: boolean;
    };
type RecordStep = (tx: DbTransaction) => Promise<RecordWritten>;

/**
 * A file's archive instant, never later than now. The instant is the file's to
 * say and nothing holds it to anything, so a file edited by hand, or exported
 * by a copy whose clock runs ahead, can name a moment still to come. An account
 * archived then would be out of every total that leaves archived accounts out
 * while still holding its balance on every day before its close, which is the
 * hole closing an archived account to equity exists to prevent. Clamped
 * rather than refused, so such a file still moves, closed today; the balance
 * check is untouched, because the closing pairs are left out of it.
 */
const archivedNoLaterThanNow = (instant: string) =>
  new Date(Math.min(Date.parse(instant), Date.now()));

/**
 * Everything a part writes that is not a transaction, one record to a step and
 * in the order records name each other. Each step leaves its id in `created`
 * under `ledgerCreatedKey`, so `resolve` finds what an earlier one made.
 *
 * One function for the add and the move, because what a record becomes is the
 * plan's to say and how it is created is the services': two copies would be
 * two answers to which create a record goes through, and the add's has already
 * been held to the books once. A move differs in three places, each said where
 * it happens: an archived category arrives archived, at the instant it was
 * archived where the file came from; an account arriving archived keeps that
 * instant too and is closed by the batch that wrote into it; and recurring
 * transactions are left to the end of the file's last part, which is what
 * `last` holds.
 */
function recordSteps(
  actor: Actor,
  input: {
    readonly file: LedgerFile;
    readonly facts: LedgerFileFacts;
    readonly planned: LedgerFilePlanned;
    readonly decisions: readonly LedgerFileDecision[];
    /** Null for an add. */
    readonly move: { readonly lastPart: boolean } | null;
  },
  created: Map<string, string>,
): { first: RecordStep[]; last: RecordStep[] } {
  const { file, facts, planned, decisions, move } = input;
  const { plan } = planned;
  const ref: LedgerRefResolver = (kind, key) => planned.resolve(kind, key, created);
  const audit = { auditOperation: ADD_OPERATION };
  const byKey = <T extends { key: string }>(rows: readonly T[]) =>
    new Map(rows.map((row) => [row.key, row]));
  const steps = (
    kind: LedgerImportKind,
    create: (
      record: LedgerFilePlan["records"][number],
      tx: DbTransaction,
    ) => Promise<{ id: string; archived?: boolean }>,
  ): RecordStep[] =>
    plan.records
      .filter((record) => record.kind === kind && record.action === "create")
      .map((record) => async (tx) => {
        const { id, archived = false } = await create(record, tx);
        created.set(ledgerCreatedKey(kind, record.key), id);
        return { kind, key: record.key, id, archived };
      });

  // Settings first, because the timezone decides the day a recurrence first
  // proposes and the day an account arriving archived is closed on.
  // `ifUnchosen` where nothing was chosen here when this was read, so a
  // choice somebody made since, in another tab, wins over the file.
  // The days its months started on go beside the rest and not in it, because a
  // request may say a day and never the months it counted for.
  const { preferences } = file;
  const settings: RecordStep[] =
    plan.preferences.action === "apply" && preferences !== null
      ? [
          async (tx) => {
            const { monthStarts, ...chosen } = preferences;
            await setPreferences(
              actor,
              { ...chosen, ifUnchosen: !facts.here.preferences.chosen },
              { monthStarts },
              tx,
            );
            return { kind: "preferences" };
          },
        ]
      : [];

  const groups = byKey(file.groups);
  const groupSteps = steps("group", (record, tx) =>
    createCategoryGroup(
      actor,
      ledgerGroupInput(groups.get(record.key)!, record.importName!),
      audit,
      tx,
    ),
  );
  // An add brings a category archived where it came from in use: a row filed
  // under an archived category cannot be committed, and a category takes no
  // place, so nothing is saved by making somebody restore it first, and the
  // plan's message on the record says so. A move writes the transactions
  // filed under it without the queue, so its plan has it arrive archived, at
  // the instant it was archived there.
  const categoryRecords = byKey(file.categories);
  const categorySteps = steps("category", async (record, tx) => {
    const source = categoryRecords.get(record.key)!;
    const archivedAt =
      move !== null && record.arrivesArchived && source.detail === "full" && source.archivedAt
        ? archivedNoLaterThanNow(source.archivedAt)
        : undefined;
    const { id } = await createCategory(
      actor,
      ledgerCategoryInput(source, record.importName!, ref),
      archivedAt === undefined ? audit : { ...audit, archivedAt },
      tx,
    );
    return { id, archived: archivedAt !== undefined };
  });
  const accounts = byKey(file.accounts);
  const openings = openingDatesDecided(decisions);
  const accountSteps = steps("account", async (record, tx) => {
    const source = accounts.get(record.key)!;
    // A move writes an archived account's history into it before closing it,
    // so it can close it on the day it closed where the file came from, and
    // it closes it once for each batch that wrote into it, rather than here
    // and again after every transaction. An add closes it today, because its
    // history waits in Staged. One chosen to arrive archived is archived now
    // either way: it was live where the file came from.
    const archivedAt =
      move !== null && source.detail === "full" && source.archivedAt !== null
        ? archivedNoLaterThanNow(source.archivedAt)
        : undefined;
    const archived = move !== null && record.arrivesArchived;
    const { id } = await createAccount(
      actor,
      ledgerAccountInput(source, record.importName!, file, openings.get(record.key)),
      {
        ...audit,
        arriveArchived: record.arrivesArchived,
        ...(archived
          ? { deferClose: true, ...(archivedAt === undefined ? {} : { archivedAt }) }
          : {}),
      },
      tx,
    );
    return { id, archived };
  });
  // Planned only where the file has the whole of one.
  const templates = new Map(
    file.templates.flatMap((template) =>
      template.detail === "full" ? [[template.key, template] as const] : [],
    ),
  );
  const templateSteps = steps("template", (record, tx) => {
    const { input: template, lastNotifiedDate } = ledgerTemplateInput(
      templates.get(record.key)!,
      record.importName!,
      ref,
    );
    return createTransactionTemplate(actor, template, { ...audit, lastNotifiedDate }, tx);
  });
  const recurrenceRecords = byKey(file.recurrences);
  const recurrenceSteps = steps("recurrence", (record, tx) => {
    const { input: recurrence, lastOccurrenceDate } = ledgerRecurrenceInput(
      recurrenceRecords.get(record.key)!,
      record.importName!,
      ref,
    );
    return createRecurrence(actor, recurrence, { ...audit, lastOccurrenceDate }, tx);
  });
  const plans = new Map(file.budgets.plans.map((each) => [ledgerBudgetPlanKey(each), each]));
  const planSteps = steps("budget_plan", async (record, tx) => {
    const { targetDate, ...plan } = ledgerBudgetPlanInput(plans.get(record.key)!, ref);
    // A fund that saves up once keeps the period it is needed by, and the create
    // takes a day in it. The first day of that period here is the one day that
    // comes back as the period the file named, whatever day months start on.
    const { monthStarts } = await getPreferences(actor, tx);
    const neededBy =
      targetDate && plan.targetRepeatMonths == null
        ? periodAt(monthStarts, plan.periodUnit, targetDate).start
        : targetDate;
    return createBudgetPlan(actor, { ...plan, targetDate: neededBy }, audit, tx);
  });
  const entrySteps = file.budgets.entries
    .filter((entry) => planned.budgetEntryAction(entry) === "create")
    .map((entry): RecordStep => async (tx) => {
      await setBudgetEntry(actor, ledgerBudgetEntryInput(entry, ref), audit, tx);
      return { kind: "budget_entry" };
    });

  // A move's alone. Written before the entries, so that each can be ticked as
  // its part brings it, and settled once the last of them is in: until then
  // there is nothing to say has changed. An account a plan has frozen takes no
  // change, and this is one.
  const frozen = new Set(
    facts.here.accounts.flatMap((account) =>
      account.detail === "full" && !account.inUse && account.archivedAt === null
        ? [facts.here.ids.account[account.key]!]
        : [],
    ),
  );
  const reconciliationSteps = (
    write: typeof bringReconciliation | typeof settleReconciliation,
  ): RecordStep[] =>
    file.accounts.flatMap((account) =>
      (account.detail === "full" ? (account.reconciliations ?? []) : []).map(
        (record): RecordStep =>
          async (tx) => {
            const target = ref("account", account.key);
            if (target && "id" in target && !frozen.has(target.id)) {
              await write(tx, actor, target.id, record, ADD_OPERATION);
            }
            return { kind: "reconciliation" };
          },
      ),
    );

  const before = [...settings, ...groupSteps, ...categorySteps, ...accountSteps, ...templateSteps];
  const after = [...planSteps, ...entrySteps];
  if (move === null) return { first: [...before, ...recurrenceSteps, ...after], last: [] };
  // A move creates them with its last part alone, and after every row of it.
  // One created sooner could propose its next occurrence before the next part
  // lands, and a row nobody imported waiting in Staged is exactly what ends a
  // ledger's taking the rest of the file straight into the books. The plan
  // says so on each, and counts them.
  return {
    first: [...before, ...after, ...reconciliationSteps(bringReconciliation)],
    last: move.lastPart ? [...recurrenceSteps, ...reconciliationSteps(settleReconciliation)] : [],
  };
}

const openingDatesDecided = (decisions: readonly LedgerFileDecision[]) =>
  new Map(
    decisions.flatMap((decision) =>
      decision.kind === "account" && decision.action === "create" && decision.openingDate
        ? [[decision.key, decision.openingDate] as const]
        : [],
    ),
  );

/** Carries out a part's record steps, a batch at a time, and says what each one made. */
async function writeRecords(
  batches: Batches,
  actor: Actor,
  name: string,
  steps: readonly RecordStep[],
  created: Map<string, string>,
  lock: (tx: DbTransaction) => Promise<unknown>,
): Promise<RecordWritten[]> {
  const written: RecordWritten[] = [];
  for (const [index, chunk] of chunksOf(steps).entries()) {
    const batch = await batches.write(
      `${name}-${index}`,
      async (tx) => {
        await lock(tx);
        const made: RecordWritten[] = [];
        for (const step of chunk) made.push(await step(tx));
        // Its transactions come in a later batch, and until they do it holds
        // its opening in a ledger whose totals leave archived accounts out.
        if (batches.divided) await closeWritten(tx, actor, archivedAmong(made, "account"));
        return made;
      },
      { rows: (made) => made.filter((record) => record.kind === "budget_entry").length },
    );
    for (const record of batch) {
      // Where an earlier try wrote the batch, its steps never ran in this one.
      if ("id" in record) created.set(ledgerCreatedKey(record.kind, record.key), record.id);
    }
    written.push(...batch);
  }
  return written;
}

const archivedAmong = (records: readonly RecordWritten[], kind: WrittenReference) =>
  records.flatMap((record) =>
    "id" in record && record.kind === kind && record.archived ? [record.id] : [],
  );

/**
 * Leave each archived account holding nothing, from the day it was archived.
 *
 * Read again for its stored instant, which is the source's for one archived
 * there, now for one chosen to arrive archived, and its own for one archived
 * here; the close anchors on that instant's day in the timezone the settings
 * may just have set. One somebody restored since the plan is theirs, and open.
 */
async function closeWritten(tx: DbTransaction, actor: Actor, ids: Iterable<string>) {
  const wanted = [...new Set(ids)];
  if (!wanted.length) return;
  const accounts = await tx
    .select({
      id: ledgerAccounts.id,
      currency: ledgerAccounts.currency,
      archivedAt: ledgerAccounts.archivedAt,
    })
    .from(ledgerAccounts)
    .where(and(eq(ledgerAccounts.userId, actor.userId), inArray(ledgerAccounts.id, wanted)));
  for (const account of accounts) {
    if (account.archivedAt !== null) await postClosingBalance(tx, actor, account, true);
  }
}

/** The plan a part carried out, with the id of every record it created filled in. */
function withCreatedIds(
  plan: LedgerFilePlan,
  created: ReadonlyMap<string, string>,
): LedgerFilePlan {
  return {
    ...plan,
    records: plan.records.map((record) => {
      const id = created.get(ledgerCreatedKey(record.kind, record.key));
      return id === undefined ? record : { ...record, id };
    }),
  };
}

type FileRow = { draft: Record<string, unknown>; rawData: unknown; importOrigin: string };

/** The file's own staged rows not already here, as the rows they stage again as. */
function stagedRowsOf(
  file: LedgerFile,
  found: ReadonlySet<string>,
  ref: LedgerRefResolver,
): FileRow[] {
  return file.staged
    .filter((row) => !found.has(row.id))
    .map((row) => ({
      draft: ledgerStagedDraft(row, ref),
      rawData: row.rawData,
      importOrigin: row.id,
    }));
}

/**
 * Stage a part's rows under an import batch of their own, of kind
 * `ledger_file`, which the Staged page's batch filter names as a Simple
 * Balance file. A part that stages nothing makes no batch, because a batch of
 * nothing would be a filter that finds nothing.
 */
async function stageFileRows(
  batches: Batches,
  actor: Actor,
  rows: readonly FileRow[],
  batch: { fileName: string; fileHash: string; part: { index: number; count: number } },
  lock: (tx: DbTransaction) => Promise<unknown>,
  onProgress?: (event: ProgressEvent) => void,
): Promise<{ importBatchId: string | null; staged: number; needsReview: number }> {
  if (!rows.length) return { importBatchId: null, staged: 0, needsReview: 0 };
  const importBatchId = await batches.write("batch", async (tx) => {
    const [created] = await tx
      .insert(importBatches)
      .values({
        userId: actor.userId,
        kind: "ledger_file",
        fileName: batch.fileName,
        fileHash: batch.fileHash,
        // A CSV's two columns, which mean nothing for a file of JSON: no
        // delimiter, and in place of a column mapping the format and the part,
        // which is what somebody reading the batch can use.
        delimiter: "",
        mapping: { format: LEDGER_FILE_FORMAT, part: batch.part },
        rowCount: rows.length,
      })
      .returning();
    await writeAudit(tx, actor, {
      entityType: "import_batch",
      entityId: created!.id,
      operation: "create",
      after: serializeRow(created),
    });
    return created!.id;
  });
  const total = { staged: 0, needsReview: 0 };
  let offset = 0;
  for (const [index, chunk] of chunksOf(rows).entries()) {
    const before = offset;
    offset += chunk.length;
    const placed = await batches.write(
      `staged-${index}`,
      async (tx) => {
        await lock(tx);
        // Under the locks: an origin another import brought since the plan was
        // made is passed over here rather than staged twice.
        const found = await findImportOrigins(
          tx,
          actor,
          chunk.map((row) => row.importOrigin),
        );
        const staged = await insertImportedStages(
          tx,
          actor,
          chunk
            .filter((row) => !found.has(row.importOrigin))
            .map((row) => ({ ...row, importBatchId })),
          (event) => onProgress?.({ ...event, done: before + event.done, total: rows.length }),
          { auditOperation: ADD_OPERATION },
        ).catch((error: unknown) => {
          // The waiting-row index refusing a second row for one origin: another
          // import staged it between this one's lookup and its insert, which the
          // locks make rare and the index makes harmless.
          if (isUniqueViolation(error, "staged_user_import_origin_unique")) {
            throw conflict(
              "Another import staged this file's transactions a moment ago. Check file again.",
              undefined,
              "Another import staged this file's transactions a moment ago. Call preview_ledger_file again, and send what it now says.",
            );
          }
          throw error;
        });
        // Rows placed in the queue, for the reasons `stageCsv` counts its own.
        if (staged.length) countAfterCommit(tx, () => ledgerFileRowsStaged.inc(staged.length));
        const freeze = await accountFreeze(tx, actor);
        return {
          staged: staged.length,
          needsReview: staged
            .map((row) => withFreeze(freeze, row))
            .filter(
              (row) => (row.validationIssues as unknown[]).length > 0 || row.duplicateOfId !== null,
            ).length,
        };
      },
      { rows: (written) => written.staged },
    );
    total.staged += placed.staged;
    total.needsReview += placed.needsReview;
  }
  return { importBatchId, ...total };
}

/**
 * The refusal an add or a move answers a plan with a problem with, and nothing
 * written. `forAgent` is a move's sentence for an agent where the first
 * problem is one only a move has.
 */
function planRefusal(plan: LedgerFilePlan, forAgent?: string) {
  const first = plan.problems[0]!;
  const placesFirst = first.field === "arriveArchived" && plan.places.needed > plan.places.chosen;
  const { limit, inUse: current, arriving, needed } = plan.places;
  // The numbers the first problem's sentence says, as fields beside it, so
  // nobody has to read them back out of the message it becomes. Each problem
  // carries its own in `issues` as well.
  const { field: _field, message: _message, kind: _kind, key: _key, ...numbers } = first;
  return validationError(
    first.message,
    {
      issues: plan.problems,
      ...numbers,
      ...(placesFirst ? { limit, current, arriving, needed } : {}),
    },
    // An agent cannot buy anything, so the browser's "or upgrade" is advice it
    // cannot take: it gets the numbers and what it can send, and no way to a
    // bigger plan — the `accountAllowance` precedent, which says why. Only moves that work: a new account
    // takes no decision, so a skip would change nothing.
    forAgent ??
      (placesFirst
        ? `This ledger is on a plan that keeps ${limit} accounts in use and has ${current}, and this file brings ${arriving} more. Name at least ${needed} of the file's new accounts in arriveArchived, or archive or delete accounts here first to free places.`
        : undefined),
  );
}

/**
 * Refuses a plan that uses an account nothing here has locked, which can only
 * have come into being or been renamed since the locks were taken.
 *
 * The diagnosis is one sentence and the advice is two, because the two callers
 * move differently: the page's way back is the button beside the refusal,
 * named in its own words, and an agent's is the preview tool, which has no
 * button to point at.
 */
function assertPlannedUnderLock(plan: LedgerFilePlan, locked: ReadonlySet<string>) {
  const strange = plan.records.some(
    (record) => record.kind === "account" && record.action === "use" && !locked.has(record.id!),
  );
  if (!strange) return;
  throw conflict(
    "This ledger changed while the file was being read. Check file again.",
    undefined,
    "This ledger changed while the file was being read. Call preview_ledger_file again, then send the decisions it asks for.",
  );
}

/**
 * What a part was planned on, kept for a request that has to take up where an
 * earlier one stopped: by then the records it made and its first rows are here,
 * and the plan worked out afresh would be a different one.
 */
type PartPlan = { facts: LedgerFileFacts; found: string[] };

/**
 * Whether the services take a part's records, found out by making them and
 * taking that back. Only for a part whose records are written before its rows,
 * where a refusal would otherwise come once some of them were here to stay, and
 * for no more of them than one transaction writes.
 */
async function rehearseRecords(tx: DbTransaction, steps: readonly RecordStep[]) {
  await undone(tx, async (within) => {
    for (const step of steps.slice(0, BATCH_ROWS)) await step(within);
  });
}

/** The key's payload: the file by its hash rather than its text, which is up to sixteen
 * mebibytes and would be stored again in the key's record otherwise. */
const partPayload = (
  parsed: Pick<
    z.infer<typeof ledgerFileAddInputSchema>,
    "fileName" | "part" | "decisions" | "arriveArchived" | "preferences"
  >,
  fileHash: string,
) => ({
  fileHash,
  fileName: parsed.fileName,
  part: parsed.part,
  decisions: parsed.decisions,
  arriveArchived: parsed.arriveArchived,
  preferences: parsed.preferences ?? null,
});

/** How far a part got, said after the reason it stopped. */
const partUnfinished = (where: string, agentWhere: string) => (written: number, total: number) => {
  const said = (rows: number) => rows.toLocaleString("en-US");
  const soFar = written
    ? `${said(written)} of ${said(total)} rows of this part are ${where} from before that.`
    : "Some of the records in this part are here from before that.";
  return {
    message: `${soFar} Send the same part again to finish it: nothing is brought in twice.`,
    forAgent: `${written ? `${written} of ${total} rows of this part are ${agentWhere} from before that.` : soFar} Send the same call again, with the same idempotencyKey, to finish the part: nothing is brought in twice.`,
  };
};

/**
 * Add one part of a Simple Balance file to this ledger.
 *
 * Records that are not transactions — groups, categories, accounts, templates,
 * recurring transactions, budgets — are created at once when nothing like
 * them is here, and one that is here under the same name is used or left out
 * or brought in renamed, as `decisions` says; nothing here is ever changed.
 * Entries go to Staged like any import, complete wherever every reference
 * resolves, with both sides of a transfer filled in and the origin they arrived
 * with. An entry or staged row whose origin is already here is skipped and
 * counted. Deleted entries are not brought.
 *
 * **Refused before anything is written, then written a batch at a time.** The
 * plan is worked out again here, on facts read under the locks the writes hold,
 * and refused with its problems before the first write. A part of up to five
 * hundred rows is one transaction, so a service refusing something the plan did
 * not foresee leaves nothing; a larger one says how much of it is in, and the
 * same part sent again finishes it (`batches.ts`). A file of several parts is
 * applied a part at a time, each idempotent by its key and by its origins.
 *
 * `ledger:write` on both transports, because it creates records rather than
 * proposing them: `ledger:stage` proposes and never decides.
 */
export async function addLedgerFile(
  actor: Actor,
  input: unknown,
  options: { onProgress?: (event: ProgressEvent) => void } = {},
): Promise<LedgerFileAddResult> {
  const parsed = ledgerFileAddInputSchema.parse(input);
  const { decisions, arriveArchived, preferences, part } = parsed;
  const file = readPart(parsed.ledgerFile);
  const fileHash = createHash("sha256").update(parsed.ledgerFile).digest("hex");
  const lock = (tx: DbTransaction) => lockForPart(tx, actor, file, decisions);
  const planOn = (facts: LedgerFileFacts) =>
    planLedgerFileAdd({ file, facts, decisions, arriveArchived, preferences });
  const live = file.entries.filter((entry) => !entry.deleted);

  const { answer } = await inBatches(
    {
      actor,
      operation: "ledger-file.add",
      key: parsed.idempotencyKey,
      payload: partPayload(parsed, fileHash),
      rows: ledgerFileRowCount(file),
      records: ledgerFileRecordCount(file),
      unfinished: partUnfinished("in Staged", "staged"),
    },
    async (batches): Promise<LedgerFileAddResult> => {
      const { facts, found } = await batches.plan((read) =>
        read(async (tx): Promise<PartPlan> => {
          const locked = await lock(tx);
          const facts = await readLedgerFileFacts(tx, actor, file);
          const planned = planOn(facts);
          if (!planned.plan.ok) throw planRefusal(planned.plan);
          assertPlannedUnderLock(planned.plan, locked);
          if (batches.divided) {
            const input = { file, facts, planned, decisions, move: null };
            await rehearseRecords(tx, recordSteps(actor, input, new Map()).first);
          }
          const found = await findImportOrigins(tx, actor, [
            ...live.map((entry) => entry.id),
            ...file.staged.map((row) => row.id),
          ]);
          return { facts, found: [...found] };
        }),
      );
      const planned = planOn(facts);
      const here = new Set(found);
      const created = new Map<string, string>();
      const ref: LedgerRefResolver = (kind, key) => planned.resolve(kind, key, created);
      const steps = recordSteps(
        actor,
        { file, facts, planned, decisions, move: null },
        created,
      ).first;
      const coming = live.filter((entry) => !here.has(entry.id));
      const budgeted = file.budgets.entries.filter(
        (entry) => planned.budgetEntryAction(entry) === "create",
      ).length;
      batches.covers(
        coming.length + file.staged.filter((row) => !here.has(row.id)).length + budgeted,
      );
      await writeRecords(batches, actor, "records", steps, created, lock);

      const rows = [
        ...coming.map((entry) => ({
          draft: ledgerEntryDraft(entry, ref),
          rawData: null,
          importOrigin: entry.id,
        })),
        ...stagedRowsOf(file, here, ref),
      ];
      const { importBatchId, staged, needsReview } = await stageFileRows(
        batches,
        actor,
        rows,
        { fileName: parsed.fileName, fileHash, part },
        lock,
        options.onProgress,
      );
      return {
        part,
        importBatchId,
        staged,
        needsReview,
        budgetEntries: {
          created: budgeted,
          skipped: file.budgets.entries.length - budgeted,
        },
        plan: withCreatedIds(planned.plan, created),
      };
    },
  );
  return answer;
}

// ---------------------------------------------------------------------------
// Moving a file straight into the books of a ledger that holds nothing else.
// ---------------------------------------------------------------------------

/**
 * What the void of a deleted entry a move brings says in the history: that it
 * arrived deleted, rather than that somebody deleted it today.
 */
const MOVE_VOID_OPERATION = "delete_from_ledger_file";

/**
 * The refusal a move answers a plan with a problem with: the add's, and the
 * agent's half of the three sentences only a move says. An agent cannot add a
 * file through a page offering adding instead, commit or discard rows in a
 * queue it is not looking at, or buy a place, so each is told what it can
 * call instead.
 */
function moveRefusal(plan: LedgerFilePlan, facts: LedgerFileFacts) {
  const first = plan.problems[0]!;
  if (first.field !== "move") return planRefusal(plan);
  let forAgent: string;
  if (!facts.move.qualifies && facts.move.stagedRows > 0) {
    const n = facts.move.stagedRows;
    const them = n === 1 ? "it" : "them";
    forAgent = `${n === 1 ? "A row waiting in Staged did" : `${n} rows waiting in Staged did`} not come from a Simple Balance file, and committing ${them} would rule out a move for good. Discard ${them} with delete_staged_transactions and call preview_ledger_file again to move the file, or call add_ledger_file with the same parts and decisions instead; its transactions go to Staged for review.`;
  } else if (!facts.move.qualifies) {
    forAgent =
      "This ledger holds transactions that did not come from a Simple Balance file, so a file cannot be moved into it. Call add_ledger_file with the same parts and decisions instead; its transactions go to Staged for review.";
  } else if (facts.rows.waiting > 0) {
    // Second whenever it is there, after the one above, so a first problem
    // about moving is this one exactly when rows are waiting.
    const n = facts.rows.waiting;
    const them = n === 1 ? "it" : "them";
    forAgent = `${n === 1 ? "One of this file's transactions is" : `${n} of this file's transactions are`} waiting in Staged from an earlier import of it. Commit ${them} with commit_staged_transactions or discard ${them} with delete_staged_transactions, then call preview_ledger_file again: a move writes each transaction straight into the books, once.`;
  } else if (first.kind === "account") {
    const upgrade = LEDGER_FILE_UPGRADE_AFTER_COMMA;
    forAgent = first.message.endsWith(upgrade)
      ? `${first.message.slice(0, -upgrade.length)}.`
      : first.message.endsWith(LEDGER_FILE_MOVE_ADD_INSTEAD)
        ? `${first.message.slice(0, -LEDGER_FILE_MOVE_ADD_INSTEAD.length)}Call add_ledger_file with this file instead; its transactions go to Staged for review.`
        : first.message;
  } else {
    return planRefusal(plan);
  }
  return planRefusal(plan, forAgent);
}

/**
 * The refusal one transaction is answered with: the service's own reason, said
 * about the transaction by its type, amount, day and payee, and, where nothing
 * of the part is in, that nothing of it was written. The status and the code
 * stay the service's, and so do its details, with where the transaction is in
 * the file beside them.
 *
 * A violation of the one-entry-per-origin index is another import landing the
 * same transaction between this part's lookup and its write, which the locks
 * make rare and the index makes harmless, and it gets a sentence rather than
 * a constraint's name.
 */
function movedEntryRefusal(entry: LedgerFileEntry, error: unknown, partBegun = false): unknown {
  if (isUniqueViolation(error, "transaction_user_import_origin_unique")) {
    return conflict(
      "Another import wrote this file's transactions a moment ago. Check file again.",
      undefined,
      "Another import wrote this file's transactions a moment ago. Call preview_ledger_file again, and send what it now says.",
    );
  }
  const amount = entry.type === "transfer" ? entry.sourceAmount : entry.amount;
  // Ended as a sentence, since the reason is said in the middle of one and a
  // schema's message is a phrase.
  const said = (reason: string) =>
    ledgerMoveEntryRefusal(entry, /[.!?]\s*$/.test(reason) ? reason : `${reason.trim()}.`, {
      partBegun,
    });
  if (error instanceof ZodError) {
    const issues = zodIssues(error);
    return validationError(said(issues[0]?.message ?? "It does not fit"), {
      issues,
      origin: entry.id,
      date: entry.date,
      payee: entry.payee,
      amount,
    });
  }
  if (error instanceof AppError) {
    // The service's own details kept, so a number its sentence states is
    // still a field: a frozen account's limit, for one.
    const details = isRecord(error.details) ? error.details : {};
    return retold(error, said, {
      ...details,
      origin: entry.id,
      date: entry.date,
      payee: entry.payee,
      amount,
    });
  }
  return error;
}

/**
 * Each checked account's balance on the file's last day, from its postings
 * with the closing pairs left out, by the account's key in the file.
 *
 * The pairs are left out because a close is this ledger's own: an account
 * chosen to arrive archived is closed here and never was there, and one
 * archived where the file came from closes on its archive day where this
 * ledger lives. The file's figure for an account live there holds closing
 * pairs that net to nothing on every day, so without them the two are the same
 * question: what its opening and its transactions put in it.
 */
async function readMovedBalances(
  tx: DbTransaction,
  actor: Actor,
  checks: readonly LedgerBalanceCheck[],
  idOf: (key: string) => string | undefined,
  throughDate: string,
): Promise<Map<string, string>> {
  const keysById = new Map<string, string[]>();
  for (const check of checks) {
    const id = idOf(check.key);
    if (id !== undefined) keysById.set(id, [...(keysById.get(id) ?? []), check.key]);
  }
  if (!keysById.size) return new Map();
  const result = await tx.execute<{ id: string; total: string }>(sql`
    select account_id::text as id, coalesce(sum(amount), 0)::text as total
      from posting
     where user_id = ${actor.userId}
       and account_id = any(${sql.param([...keysById.keys()])}::uuid[])
       and date <= ${throughDate}::date
       and closing_account_id is null
     group by account_id
  `);
  const balances = new Map<string, string>();
  for (const row of result.rows) {
    for (const key of keysById.get(String(row.id)) ?? []) balances.set(key, String(row.total));
  }
  return balances;
}

/** The archived accounts and categories here that a move's plan uses, by id. */
function archivedAndUsed(plan: LedgerFilePlan, { here }: LedgerFileFacts) {
  const among = (
    kind: WrittenReference,
    rows: readonly { key: string; detail: string }[],
    ids: Record<string, string>,
  ) => {
    const archived = new Set(
      rows
        .filter((row) => row.detail === "full" && (row as { archivedAt?: unknown }).archivedAt)
        .map((row) => ids[row.key]),
    );
    return plan.records.flatMap((record) =>
      record.kind === kind && record.action === "use" && record.id && archived.has(record.id)
        ? [record.id]
        : [],
    );
  };
  return {
    accounts: among("account", here.accounts, here.ids.account),
    categories: among("category", here.categories, here.ids.category),
  };
}

/** A move's entry as the draft that is posted. */
function movedDraft(entry: LedgerFileEntry, ref: LedgerRefResolver) {
  const draft = ledgerMoveEntryDraft(entry, ref);
  // The plan offers no choice that leaves a transaction without its account or
  // category, so this is the planner's defect and a 500, and the message names
  // a kind rather than a record, because both transports log it and a key is
  // somebody's account name.
  if (!draft.ok) throw new Error(`A move's plan left a transaction unresolved: ${draft.kind}`);
  return transactionDraftSchema.parse(draft.draft);
}

/**
 * Every refusal a part's transactions can meet, met before any is written, and
 * what each account would then hold on the file's last day.
 *
 * Each is prepared exactly as the write prepares it, so what is summed is the
 * postings this ledger would make and no arithmetic of the file's or of this
 * function's. The accounts and categories the part has still to create stand in
 * under ids of their own, which nothing here has.
 */
async function rehearseMove(
  read: Reading,
  actor: Actor,
  {
    file,
    facts,
    planned,
    decisions,
    pending,
  }: {
    file: LedgerFile;
    facts: LedgerFileFacts;
    planned: LedgerFilePlanned;
    decisions: readonly LedgerFileDecision[];
    pending: readonly LedgerFileEntry[];
  },
  checks: readonly LedgerBalanceCheck[],
  onProgress?: (event: ProgressEvent) => void,
): Promise<Map<string, string>> {
  const { plan } = planned;
  const coming = new Map<string, string>();
  const ref: LedgerRefResolver = (kind, key) => planned.resolve(kind, key, coming);
  const accounts = new Map(file.accounts.map((account) => [account.key, account]));
  const categoriesByKey = new Map(file.categories.map((category) => [category.key, category]));
  const openings = openingDatesDecided(decisions);
  const newAccounts: AccountReference[] = [];
  const newCategories: CategoryReference[] = [];
  const newTemplates: string[] = [];
  const holds = new Map<string, Decimal>();
  const hold = (id: string, amount: string | Decimal) =>
    holds.set(id, (holds.get(id) ?? decimal("0")).plus(amount));
  for (const record of plan.records) {
    if (record.action !== "create") continue;
    const id = randomUUID();
    coming.set(ledgerCreatedKey(record.kind, record.key), id);
    if (record.kind === "account") {
      const account = ledgerAccountInput(
        accounts.get(record.key)!,
        record.importName!,
        file,
        openings.get(record.key),
      );
      newAccounts.push({
        id,
        name: account.name,
        currency: account.currency,
        archivedAt: null,
      });
      if (account.openingDate <= file.throughDate) hold(id, account.openingBalance);
    } else if (record.kind === "category") {
      const { kind } = ledgerCategoryInput(
        categoriesByKey.get(record.key)!,
        record.importName!,
        ref,
      );
      newCategories.push({ id, kind, archivedAt: null });
    } else if (record.kind === "template") {
      newTemplates.push(id);
    }
  }
  const archived = archivedAndUsed(plan, facts);
  const allowed = {
    allowedArchivedAccountIds: new Set(archived.accounts),
    allowedArchivedCategoryIds: new Set(archived.categories),
  };
  let checked = 0;
  for (const chunk of chunksOf(pending)) {
    await read(async (tx) => {
      const here = await loadLedgerReferences(tx, actor);
      const references = {
        accounts: new Map([...here.accounts, ...newAccounts.map((row) => [row.id, row] as const)]),
        categories: new Map([
          ...here.categories,
          ...newCategories.map((row) => [row.id, row] as const),
        ]),
        templateIds: new Set([...here.templateIds, ...newTemplates]),
        tags: here.tags,
        freeze: here.freeze,
      };
      for (const entry of chunk) {
        let prepared;
        try {
          prepared = await prepareTransaction(tx, actor, movedDraft(entry, ref), {
            references,
            systemAccounts: "lookup",
            ...allowed,
          });
        } catch (error) {
          throw movedEntryRefusal(entry, error);
        }
        if (!entry.deleted && entry.date <= file.throughDate) {
          for (const posting of prepared.postings) hold(posting.accountId, posting.amount);
        }
        checked += 1;
        onProgress?.({ phase: "validating", done: checked, total: pending.length });
      }
    });
  }
  if (!checks.length) return new Map();
  const idOf = (key: string) => {
    const target = ref("account", key);
    return target !== null && "id" in target ? target.id : undefined;
  };
  const already = await read((tx) => readMovedBalances(tx, actor, checks, idOf, file.throughDate));
  return new Map(
    checks.map(({ key }) => {
      const coming = holds.get(idOf(key) ?? "") ?? decimal("0");
      return [key, canonicalDecimal(coming.plus(already.get(key) ?? "0"))];
    }),
  );
}

type MovedEntry = {
  id: string;
  /** Null for one another import brought since the plan was made. */
  wrote: "entry" | "deleted" | null;
  /** The archived accounts it was written into. */
  into: string[];
};

/**
 * Move one part of a Simple Balance file straight into this ledger's books.
 *
 * Offered only while every entry here, deleted or not, and every row waiting
 * in Staged came from a Simple Balance file — a new sign-up, a fresh install,
 * a ledger part-way through a move — and refused otherwise, read under the
 * locks every path by which a person or an agent writes an entry or stages a
 * row takes. Records are planned exactly as an add plans them, so a resumed
 * move finds what its earlier parts made; the plan narrows the choices so that
 * every transaction has an account and a category to be written to, or the part
 * is refused before anything is written.
 *
 * **Through the services a person's own writes use.** Each transaction is
 * `createTransactionWithinTx`, its postings posted rather than copied and its
 * other half where `resolveEntrySide` puts it from the categories here; a
 * deleted one is written and voided by the void service; an account archived
 * where the file came from arrives archived at that instant, takes the
 * transactions it held, and is closed by `postClosingBalance` once for each
 * batch that wrote into it, before that batch commits. Those archived accounts
 * and categories are the one write into an archived record outside a restore,
 * allowed for this call alone.
 *
 * **Refused before anything is written, then written a batch at a time.**
 * Every transaction is prepared first, against the records here and the ones
 * still to come, so whatever a service would refuse is refused then; and the
 * part carrying the file's balances — the last — is held to them then too, on
 * the postings it is about to make. A part of up to five hundred rows is one
 * transaction. A larger one that stops says how much of it is in, and the same
 * part sent again finishes it (`batches.ts`). Idempotent by its key and by its
 * origins, so a part sent again replays and one applied again after its key
 * has expired writes nothing new.
 *
 * `ledger:write` on both transports: it writes into the books.
 */
export async function moveLedgerFile(
  actor: Actor,
  input: unknown,
  options: { onProgress?: (event: ProgressEvent) => void } = {},
): Promise<LedgerFileMoveResult> {
  const parsed = ledgerFileMoveInputSchema.parse(input);
  const { decisions, arriveArchived, preferences, part } = parsed;
  const file = readPart(parsed.ledgerFile);
  const fileHash = createHash("sha256").update(parsed.ledgerFile).digest("hex");
  const lock = (tx: DbTransaction) => lockForPart(tx, actor, file, decisions);
  const planOn = (facts: LedgerFileFacts) =>
    planLedgerFileMove({ file, facts, decisions, arriveArchived, preferences, part });
  const move = { lastPart: part.index === part.count };
  const notIn = (found: readonly string[]) => {
    const here = new Set(found);
    // In the file's order, which is by day and then origin, so a payee spelled
    // two ways takes the spelling of the earlier transaction, as it would have
    // had they been typed in that order.
    return file.entries.filter((entry) => !here.has(entry.id));
  };

  const { answer } = await inBatches(
    {
      actor,
      operation: "ledger-file.move",
      key: parsed.idempotencyKey,
      payload: partPayload(parsed, fileHash),
      rows: ledgerFileRowCount(file),
      records: ledgerFileRecordCount(file),
      unfinished: partUnfinished("in the books", "in the books"),
    },
    async (batches): Promise<LedgerFileMoveResult> => {
      const { facts, found } = await batches.plan(async (read) => {
        const settled = await read(async (tx): Promise<PartPlan> => {
          const locked = await lock(tx);
          const facts = await readLedgerFileFacts(tx, actor, file);
          const planned = planOn(facts);
          if (!planned.plan.ok) throw moveRefusal(planned.plan, facts);
          assertPlannedUnderLock(planned.plan, locked);
          if (batches.divided) {
            const input = { file, facts, planned, decisions, move };
            const { first, last } = recordSteps(actor, input, new Map());
            await rehearseRecords(tx, [...first, ...last]);
          }
          // One lookup for the transactions and the staged rows alike, so a
          // commit landing between two cannot slip an origin past both; what is
          // found is what an earlier part already wrote.
          const found = await findImportOrigins(tx, actor, [
            ...file.entries.map((entry) => entry.id),
            ...file.staged.map((row) => row.id),
          ]);
          return { facts, found: [...found] };
        });
        const planned = planOn(settled.facts);
        const { checks } = planned.plan.move!;
        const actual = await rehearseMove(
          read,
          actor,
          { file, facts: settled.facts, planned, decisions, pending: notIn(settled.found) },
          checks,
          options.onProgress,
        );
        const mismatches = ledgerBalanceMismatches(file, checks, actual);
        if (mismatches.length) {
          const balance = ledgerBalanceRefusal(mismatches, file.throughDate, {
            part,
            startsOn: file.scope.start,
          });
          throw conflict(balance.message, balance.details, balance.forAgent);
        }
        return settled;
      });

      const planned = planOn(facts);
      const { plan } = planned;
      const { checks } = plan.move!;
      const pending = notIn(found);
      const created = new Map<string, string>();
      const ref: LedgerRefResolver = (kind, key) => planned.resolve(kind, key, created);
      const steps = recordSteps(actor, { file, facts, planned, decisions, move }, created);
      const budgeted = file.budgets.entries.filter(
        (entry) => planned.budgetEntryAction(entry) === "create",
      ).length;
      const waiting = new Set(found);
      batches.covers(
        pending.length + file.staged.filter((row) => !waiting.has(row.id)).length + budgeted,
      );
      const records = await writeRecords(batches, actor, "records", steps.first, created, lock);

      // The archived records the file's transactions are written into: the ones
      // this part created archived, and the ones archived here that the plan
      // uses. Nothing else is let through, and a frozen account never is.
      const archivedHere = archivedAndUsed(plan, facts);
      const arrived = archivedAmong(records, "account");
      const allowArchived = {
        accounts: new Set([...arrived, ...archivedHere.accounts]),
        categories: new Set([...archivedAmong(records, "category"), ...archivedHere.categories]),
      };
      const place = new Map(pending.map((entry, index) => [entry.id, index + 1]));
      const written = await writeRows(
        batches,
        pending,
        async (tx, batch): Promise<MovedEntry[]> => {
          await lock(tx);
          const already = await findImportOrigins(
            tx,
            actor,
            batch.map((entry) => entry.id),
          );
          // Read once for the batch: nothing in it changes a record or which
          // accounts are active (`services.md` 2.8).
          const references = await loadLedgerReferences(tx, actor);
          const moved: MovedEntry[] = [];
          for (const entry of batch) {
            if (already.has(entry.id)) {
              moved.push({ id: entry.id, wrote: null, into: [] });
              continue;
            }
            let row: TransactionRow;
            let draft: TransactionDraft;
            try {
              draft = movedDraft(entry, ref);
              row = await createTransactionWithinTx(
                tx,
                actor,
                draft,
                ADD_OPERATION,
                // Allowed, because origins have already taken out every true repeat
                // and two coffees bought the same morning must not refuse each other.
                true,
                { references, importOrigin: entry.id, allowArchived },
              );
              if (entry.deleted) {
                await setTransactionDeleted(
                  actor,
                  row.id,
                  row.version,
                  true,
                  false,
                  {
                    deferArchivedClose: true,
                    auditOperation: MOVE_VOID_OPERATION,
                    freeze: references.freeze,
                  },
                  tx,
                );
              }
            } catch (error) {
              throw movedEntryRefusal(entry, error, batches.divided);
            }
            moved.push({
              id: entry.id,
              wrote: entry.deleted ? "deleted" : "entry",
              into: heldAccountIds(row, draft.legs).filter((id) => allowArchived.accounts.has(id)),
            });
            options.onProgress?.({
              phase: "posting",
              done: place.get(entry.id)!,
              total: pending.length,
            });
          }
          await closeWritten(tx, actor, [
            // Where the records were a batch of their own, that batch closed them.
            ...(batches.divided ? [] : arrived),
            ...moved.flatMap((entry) => entry.into),
          ]);
          return moved;
        },
        {
          rows: "transactions in this part",
          done: "moved",
          agent: "Call preview_ledger_file again, and send what it now says.",
          // Transactions written or voided into the books, and in
          // `ledger_writes_total` too, the figure named after writes, beside the
          // voids the void service counts there: every transaction a move writes
          // is a create, a deleted one as well, which is created and then voided
          // as one a person typed and deleted would be.
          counted: (done) => {
            const moved = done.filter((entry) => entry.wrote !== null).length;
            if (!moved) return;
            ledgerFileRowsMoved.inc(moved);
            ledgerWrites.inc({ operation: "create" }, moved);
          },
        },
      );

      // The ones already here too: a transfer comes with the first of two
      // accounts' files, and is ticked on the other account by the second.
      const ticks = file.entries.flatMap(({ id, reconciled }) =>
        Object.entries(reconciled ?? {}).flatMap(([key, day]): FileTick[] => {
          const target = ref("account", key);
          return target && "id" in target ? [{ origin: id, account: target.id, day }] : [];
        }),
      );
      for (const [index, chunk] of chunksOf(ticks).entries()) {
        await batches.write(`ticks-${index}`, async (tx) => {
          await lock(tx);
          return tickMovedEntries(tx, actor, chunk);
        });
      }
      const late = file.entries.flatMap(({ id, afterBalanceSet }) =>
        (afterBalanceSet ?? []).flatMap((key): FileLateEntry[] => {
          const target = ref("account", key);
          return target && "id" in target ? [{ origin: id, account: target.id }] : [];
        }),
      );
      for (const [index, chunk] of chunksOf(late).entries()) {
        await batches.write(`set-aside-${index}`, async (tx) => {
          await lock(tx);
          return setAsideMovedEntries(tx, actor, chunk);
        });
      }

      // The file's own staged rows, which stage again as they do in an add.
      const { importBatchId, staged, needsReview } = await stageFileRows(
        batches,
        actor,
        stagedRowsOf(file, waiting, ref),
        { fileName: parsed.fileName, fileHash, part },
        lock,
        options.onProgress,
      );
      await writeRecords(batches, actor, "last", steps.last, created, lock);

      const wrote = (kind: MovedEntry["wrote"]) =>
        written.filter((entry) => entry.wrote === kind).length;
      const deleted = file.entries.filter((entry) => entry.deleted).length;
      const compared = checks.filter((check) => check.compared).length;
      return {
        part,
        written: { entries: wrote("entry"), deleted: wrote("deleted") },
        skipped: {
          entries: file.entries.length - deleted - wrote("entry"),
          deleted: deleted - wrote("deleted"),
          staged: file.staged.length - staged,
        },
        importBatchId,
        staged,
        needsReview,
        budgetEntries: {
          created: budgeted,
          skipped: file.budgets.entries.length - budgeted,
        },
        archived: new Set([...arrived, ...written.flatMap((entry) => entry.into)]).size,
        balances: checks.length
          ? { checked: compared, notCompared: checks.length - compared }
          : null,
        plan: withCreatedIds(plan, created),
      };
    },
  );
  return answer;
}
