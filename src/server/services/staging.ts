import { randomUUID } from "node:crypto";
import { and, count, eq, inArray, notInArray, sql, type SQL, getTableColumns } from "drizzle-orm";
import { z, ZodError } from "zod";
import type {
  Actor,
  BulkStageEditResult,
  BulkStagePatch,
  CategoryKind,
  PaginatedPage,
  SuggestedCategory,
  TransactionDraft,
  ValidationIssue,
  SortDirection,
  StageSortField,
} from "../../shared/domain.js";
import {
  bulkDeleteStageSchema,
  bulkStageEditSchema,
  bulkStageFilterSelectionRequestSchema,
  bulkStageSelectionSnapshotSchema,
  commitStageSchema,
  frozenAccountRefusal,
  MAX_BULK_SELECTION_ENTRIES,
  resolveEntrySide,
  stageCreateSchema,
  stageListQuerySchema,
  stageUpdateSchema,
  transactionDraftSchema,
} from "../../shared/domain.js";
import { getDb, type Database, type DbTransaction, withTransaction } from "../db/client.js";
import {
  auditEvents,
  stagedTransactions,
  transactions,
  type StagedTransactionRow,
} from "../db/schema.js";
import {
  conflict,
  duplicate,
  notFound,
  retold,
  staleVersion,
  validationError,
  zodIssues,
  AppError,
} from "./errors.js";
import { collectionFingerprint, decodeCursor, encodeCursor } from "./cursor.js";
import {
  assertRangeInOrder,
  type Executor,
  exceedsBulkSelectionCap,
  getIdempotent,
  likePattern,
  idempotencyRequestHash,
  isUniqueViolation,
  lockAccountReferences,
  lockCategoryNamespace,
  lockIdempotencyKey,
  lockPayeeNamespace,
  comparableDraft,
  patchChangesNothing,
  selectionFingerprint,
  serializeRow,
  setIdempotent,
  writeAudit,
  writeAuditMany,
} from "./helpers.js";
import { type SortPlan, keysetAfter, ordered } from "./sorting.js";
import {
  draftAmount,
  draftCarriesTag,
  draftHasPartIn,
  draftOfPartsFiled,
  draftUncategorized,
  hasIssues,
  joinedRowOf,
  isAmong,
  likelyDuplicateOfId,
  possibleTransferIds,
  possibleDuplicateIds,
  possibleDuplicatesProposed,
  repeatedInQueueIds,
  stagedRowRepeated,
} from "./staged-sql.js";
import { ledgerWrites, stagedRowsCommitted } from "../metrics.js";
import { plainAmount } from "../../shared/amounts.js";
import { importOriginsDiffer } from "../../shared/ledger-file-import.js";
import { normalizeHumanName } from "../../shared/names.js";
import type { ProgressEvent } from "../../shared/progress.js";
import {
  accountFreeze,
  type AccountFreeze,
  NOTHING_FROZEN,
  readAccountFreeze,
} from "./accounts.js";
import { agreedAccountWarnings } from "./agreed-balances.js";
import { chunksOf, inBatches, type Reading, rehearse, writeRows } from "./batches.js";
import {
  categoryKindsHere,
  categoryKindsNamed,
  pruneImportedCategories,
  pruneOrphanedCategories,
  settleNewCategoryKinds,
} from "./categories.js";
import { filedAsSuggested, suggestCategories } from "./category-suggestions.js";
import { isPayee } from "./payee-sql.js";
import { canonicalizeStagedDraftPayee } from "./payees.js";
import {
  knownTagPatch,
  loadTags,
  namesATag,
  patchesTags,
  patchTags,
  pruneOrphanedTags,
  tagsReleasedBy,
  tidyTags,
  withStoredTagsFound,
  withTagsFound,
} from "./tags.js";
import {
  assertNoneBecomeRefunds,
  createTransactionWithinTx,
  assertKeepsJoinedHalf,
  duplicateClaims,
  findDuplicate,
  joinedHalvesOf,
  getTransaction,
  type LedgerReferences,
  loadLedgerReferences,
  lockTransactionDuplicateKeys,
  originBehind,
  stagedDuplicateKey,
  prepareTransaction,
  referencesHere,
  withWhatItKeeps,
} from "./transactions.js";

export type StageView = ReturnType<typeof stageView>;
const referenceUuidSchema = z.string().uuid();

export function stageView(
  row: StagedTransactionRow & {
    repeatsStagedRow?: boolean;
    possibleTransfer?: boolean;
    likelyDuplicateOfId?: string | null;
    joinId?: string | null;
    cursorSort?: unknown;
  },
  suggestions?: ReadonlyMap<string, SuggestedCategory>,
) {
  // The fingerprint itself is an internal detail; what a caller needs is
  // whether the row repeats something, and which something.
  const {
    duplicateKey: _duplicateKey,
    repeatsStagedRow,
    possibleTransfer,
    likelyDuplicateOfId: likely,
    joinId,
    // What another record said before a join, which `getTransferJoin` answers
    // with in words rather than as somebody else's draft beside this one.
    joinedIntoId,
    joinedDraft: _joinedDraft,
    // An ordering expression is presentation, not a row: the committed list
    // strips its copy for the same reason, and leaving it here published a
    // column of internals on every staged row over HTTP and MCP.
    cursorSort: _cursorSort,
    // How an import recognizes a row it already staged, which no form or
    // tool acts on; `transactionView` leaves the entry's out for the same
    // reason.
    importOrigin: _importOrigin,
    ...rest
  } = row;
  return {
    ...serializeRow(rest as StagedTransactionRow),
    validationIssues: row.validationIssues as ValidationIssue[],
    draft: row.draft as Partial<TransactionDraft>,
    // Only the list query works this out, because it is a comparison against
    // the rest of the queue. Where it was not computed the answer is unknown
    // rather than no, and saying `false` there contradicted what the same row
    // reports in a list.
    repeatsStagedRow: repeatsStagedRow ?? null,
    possibleTransfer: possibleTransfer ?? null,
    // A row that went into a transfer is what its join is known by, and the
    // transfer it went into names that row.
    joinId: row.status === "joined" ? row.id : (joinId ?? null),
    ...(joinedIntoId === null ? {} : { joinedIntoId }),
    // Same rule as above, but two callers compare against the ledger rather than
    // one: the list, and the duplicate review on the row it was asked about.
    // Where neither did the answer is unknown rather than none.
    likelyDuplicateOfId: likely === undefined ? null : likely,
    suggestedCategory: suggestions?.get(row.id) ?? null,
  };
}

/**
 * A waiting row with what a limited plan says of it now among its issues.
 *
 * A freeze is worked out and never stored, because plans change with nobody
 * present: a verdict kept from when the row was staged went on reading Ready
 * after a downgrade, for a row the commit then refused.
 */
export function withFreeze<
  Row extends { status: string; draft: unknown; validationIssues: unknown },
>({ frozen, limit, wayBack }: AccountFreeze, row: Row): Row {
  if (limit === null || row.status !== "staged") return row;
  const name = accountsNamedBy(row.draft)
    .map((id) => frozen.get(id))
    .find((held) => held !== undefined);
  if (name === undefined) return row;
  const message = frozenAccountRefusal(limit, name, wayBack);
  // Releases before this one stored the freeze, so a row of theirs may say it,
  // and in the words it had then.
  const stored = (row.validationIssues as ValidationIssue[]).filter(
    (issue) => !issue.message.startsWith(`"${name}" is frozen. `),
  );
  return { ...row, validationIssues: [...stored, { field: "draft", message }] };
}

type Reference = "fromAccountId" | "toAccountId" | "accountId" | "categoryId";
function referenceValue(draft: unknown, field: Reference) {
  if (!draft || typeof draft !== "object" || Array.isArray(draft)) return null;
  const value = (draft as Record<string, unknown>)[field];
  const parsed = referenceUuidSchema.safeParse(value);
  return parsed.success ? parsed.data : null;
}

const legsIn = (draft: unknown): unknown[] => {
  const legs = (draft as { legs?: unknown } | null)?.legs;
  return Array.isArray(legs) ? legs : [];
};

/** Every account a waiting draft names, for itself or for a part of its split. */
const accountsNamedBy = (draft: unknown) =>
  [
    referenceValue(draft, "fromAccountId"),
    referenceValue(draft, "toAccountId"),
    ...legsIn(draft).map((leg) => referenceValue(leg, "accountId")),
  ].filter((id) => id !== null);

export async function lockStagedDraftReferences(
  tx: DbTransaction,
  actor: Actor,
  drafts: readonly unknown[],
) {
  await lockAccountReferences(tx, actor, drafts.flatMap(accountsNamedBy));
  // A split names its categories on the legs rather than in the column, so both
  // are looked at. Without the lock, two rows staged at once naming the same new
  // category or tag by name would each create it.
  const namesACategory = (draft: unknown) =>
    Boolean(referenceValue(draft, "categoryId")) ||
    // A name and no id is a category this commit may create, which takes the
    // same namespace lock. `referenceValue` parses uuids, so it cannot see one.
    typeof (draft as { categoryName?: unknown })?.categoryName === "string" ||
    legsIn(draft).some(
      (leg) =>
        referenceValue(leg, "categoryId") ?? (leg as { categoryName?: unknown })?.categoryName,
    );
  if (drafts.some((draft) => namesACategory(draft) || namesATag(draft))) {
    await lockCategoryNamespace(tx, actor);
  }
  await lockPayeeNamespace(tx, actor);
}

const partNamed = (details: unknown) => {
  const field = (details as { field?: unknown } | undefined)?.field;
  return typeof field === "string" && field.startsWith("legs.") ? field : undefined;
};

export async function validateDraft(
  tx: DbTransaction,
  actor: Actor,
  input: unknown,
  options: {
    withDuplicate?: boolean;
    references?: LedgerReferences;
    importOrigin?: string | null;
    /** For a row that goes on waiting, whose freeze `withFreeze` adds as it is read. */
    keepsWaiting?: boolean;
    storedTemplateId?: string;
  } = {},
): Promise<{
  draft: TransactionDraft | null;
  issues: ValidationIssue[];
  duplicateOfId: string | null;
  duplicateKey: string | null;
  /** The refusal an issue stands for, where it has something of its own to tell an agent. */
  refusal?: AppError;
}> {
  // A staged row always becomes a NEW transaction, so a leg identity carried in
  // its draft names nothing. Left in, the ledger refuses it with "Leg is
  // unavailable" at commit rather than at stage, and because a commit is atomic
  // one such row fails the whole batch somebody selected. Dropped here, where
  // every staged path already passes through, rather than in each of them.
  const withoutLegIds =
    input && typeof input === "object" && Array.isArray((input as { legs?: unknown }).legs)
      ? {
          ...(input as Record<string, unknown>),
          legs: (input as { legs: unknown[] }).legs.map((leg) =>
            leg && typeof leg === "object" && "id" in leg
              ? Object.fromEntries(
                  Object.entries(leg as Record<string, unknown>).filter(([key]) => key !== "id"),
                )
              : leg,
          ),
        }
      : input;
  const parsed = transactionDraftSchema.safeParse(withoutLegIds);
  if (!parsed.success) {
    return {
      draft: null,
      issues: zodIssues(parsed.error, withoutLegIds),
      duplicateOfId: null,
      duplicateKey: null,
    };
  }
  // Recorded even when the row has other problems, so a queue full of
  // near-identical rows can still be sorted out before anything is committed.
  //
  // One column holds one key, and a draft can have two: the heuristic
  // fingerprint and, when the bank gave it a reference, `external:<id>`. The
  // external one is preferred because it is an identity rather than a guess -
  // two rows carrying it are the same transaction whatever else differs.
  // Taking the first of the sorted pair instead chose between them by
  // alphabet, which flagged neither reliably.
  //
  // This is the queue's badge, not the guard. Committing compares every key of
  // every selected row against every other (commitStages), so a pair this
  // misses - one row with a reference and one without, alike enough to share a
  // heuristic key - is still refused at the point it would matter.
  const duplicateKey = stagedDuplicateKey(parsed.data);
  try {
    // Lookup rather than ensure: validating a draft answers whether it would
    // balance, and a question about the books should not add to them.
    await prepareTransaction(tx, actor, parsed.data, {
      systemAccounts: "lookup",
      ...(options.keepsWaiting
        ? {
            references: options.references && { ...options.references, freeze: NOTHING_FROZEN },
            freeze: NOTHING_FROZEN,
          }
        : { references: options.references }),
      storedTemplateId: options.storedTemplateId,
    });
    // Skipped where the caller is about to take the duplicate lock and ask
    // again under it. The unlocked answer is a badge for the queue, not a
    // decision, so computing it for a commit is a lookup per row whose result
    // is thrown away a few lines later.
    // With the row's origin, so a row a Simple Balance file brought is not
    // badged as the entry another file brought from a separate commit.
    const duplicateOfId =
      options.withDuplicate === false
        ? null
        : await findDuplicate(tx, actor, parsed.data, undefined, options.importOrigin ?? null);
    return { draft: parsed.data, issues: [], duplicateOfId, duplicateKey };
  } catch (error) {
    if (error instanceof ZodError) {
      return {
        draft: parsed.data,
        issues: zodIssues(error),
        duplicateOfId: null,
        duplicateKey,
      };
    }
    // Only a genuine problem with the row becomes a row issue. A database or
    // network failure caught here would be filed against the person's data as
    // though they had typed something wrong, and would never reach the logs.
    if (error instanceof AppError && error.code === "VALIDATION_ERROR") {
      return {
        draft: parsed.data,
        // A refusal about one part of a split says which, as a parse of one does.
        issues: [{ field: partNamed(error.details) ?? "draft", message: error.message }],
        duplicateOfId: null,
        duplicateKey,
        refusal: error.agentMessage === undefined ? undefined : error,
      };
    }
    throw error;
  }
}

/**
 * The template a waiting row goes on naming once it is deleted: the one it names
 * already, if it was ever this person's.
 *
 * Asked of the history, because the row cannot say. A draft may name anything,
 * and the issue that says a template is nobody's here is missing whenever
 * something else was wrong with the row first.
 */
export async function templateHeldBy(
  tx: DbTransaction,
  actor: Actor,
  draft: unknown,
  references?: LedgerReferences,
): Promise<string | undefined> {
  const id = (draft as { templateId?: unknown } | null)?.templateId;
  if (!referenceUuidSchema.safeParse(id).success) return undefined;
  if (references?.templateIds.has(id as string)) return id as string;
  const [had] = await tx
    .select({ id: auditEvents.entityId })
    .from(auditEvents)
    .where(
      and(
        eq(auditEvents.userId, actor.userId),
        eq(auditEvents.entityType, "transaction_template"),
        eq(auditEvents.entityId, id as string),
      ),
    )
    .limit(1);
  return had?.id;
}

export async function createStage(actor: Actor, input: unknown, transaction?: DbTransaction) {
  const parsed = stageCreateSchema.parse(input);
  const idempotencyPayload = {
    draft: parsed.draft,
    rawData: parsed.rawData,
  };
  return withTransaction(transaction, async (tx) => {
    await lockIdempotencyKey(tx, actor, "stage.create", parsed.idempotencyKey);
    const existing = await getIdempotent<StageView>(
      tx,
      actor,
      "stage.create",
      parsed.idempotencyKey,
      idempotencyPayload,
    );
    if (existing) return existing;
    await lockStagedDraftReferences(tx, actor, [parsed.draft]);
    const canonicalDraft = await storedStagedDraft(tx, actor, parsed.draft);
    const validation = await validateDraft(tx, actor, canonicalDraft, { keepsWaiting: true });
    const [created] = await tx
      .insert(stagedTransactions)
      .values({
        userId: actor.userId,
        draft: canonicalDraft,
        rawData: parsed.rawData,
        validationIssues: validation.issues,
        duplicateOfId: validation.duplicateOfId,
        duplicateKey: validation.duplicateKey,
      })
      .returning();
    const view = await viewWithSuggestion(tx, actor, created, await accountFreeze(tx, actor));
    await writeAudit(tx, actor, {
      entityType: "staged_transaction",
      entityId: created.id,
      operation: "create",
      after: stageView(created),
    });
    await setIdempotent(tx, actor, "stage.create", parsed.idempotencyKey, idempotencyPayload, view);
    return view;
  });
}

type GeneratedStageInput = {
  draft: unknown;
  rawData: unknown;
  importBatchId: string | null;
  recurrenceId: string | null;
  occurrenceDate: string | null;
  initialIssues?: ValidationIssue[];
  /**
   * The origin of the entry this row will become, when it came from a Simple
   * Balance file, and an argument for the reason provenance is one: a draft
   * field anybody could send would let a caller claim an origin and have a
   * real entry skipped as already here.
   */
  importOrigin?: string | null;
};

/**
 * What every row of a batch is checked against, read once for all of them.
 *
 * Under every lock the batch's rows will take, taken here at once and in the
 * order `helpers.ts` asks for. Each row takes its own again, which costs
 * nothing: a lock this transaction already holds is not asked for twice. The
 * freeze is a tenant-wide answer — which accounts are in use ranks all of them
 * — so a row's own lock was never what made it true, and reading it per row
 * was an entitlement check and a whole-table read for every line of a file.
 */
async function referencesForBatch(tx: DbTransaction, actor: Actor, drafts: readonly unknown[]) {
  await lockStagedDraftReferences(tx, actor, drafts);
  return loadLedgerReferences(tx, actor);
}

/** Every field of a draft that is an amount of money, a leg's own aside. */
const DRAFT_AMOUNTS = ["amount", "sourceAmount", "destinationAmount"] as const;

const withPlainAmount = (holder: Record<string, unknown>, field: string) =>
  typeof holder[field] === "string" ? { [field]: plainAmount(holder[field]) } : {};

/**
 * A proposed draft in the form the queue keeps it: the payee as this ledger
 * already spells it, each tag that is one here by its id, and each amount as a
 * plain decimal string.
 *
 * A draft may say anything, so "8,40" would otherwise wait here as it was typed.
 * It would commit, because the commit reads it the same way, but the queue sorts
 * it as no amount at all and the browser cannot add it up. What reads two ways
 * is left as it came, with the issue that asks about it.
 */
async function storedStagedDraft(
  tx: DbTransaction,
  actor: Actor,
  input: unknown,
  known?: LedgerReferences,
) {
  const named = await canonicalizeStagedDraftPayee(tx, actor, input);
  const draft = tidyTags(
    namesATag(named) ? withTagsFound(named, known?.tags ?? (await loadTags(tx, actor))) : named,
  );
  if (!draft || typeof draft !== "object" || Array.isArray(draft)) return draft;
  const { links, ...said } = draft as Record<string, unknown>;
  return {
    ...said,
    ...(Array.isArray(links) && !links.length ? {} : { links }),
    ...Object.assign({}, ...DRAFT_AMOUNTS.map((field) => withPlainAmount(said, field))),
    ...(Array.isArray(said.legs)
      ? {
          legs: said.legs.map((leg: unknown) =>
            leg && typeof leg === "object" && !Array.isArray(leg)
              ? { ...leg, ...withPlainAmount(leg as Record<string, unknown>, "amount") }
              : leg,
          ),
        }
      : {}),
  };
}

/** Whether an edit would leave a waiting row, and what is said about it, as it is. */
const sameStagedRow = (
  before: StagedTransactionRow,
  next: Pick<StagedTransactionRow, "draft" | "validationIssues" | "duplicateOfId" | "duplicateKey">,
) =>
  patchChangesNothing(
    { ...before, draft: comparableDraft(before.draft) },
    { ...next, draft: comparableDraft(next.draft) },
  );

/** The draft fields that what a reader said about a file's own column is about. */
const COLUMN_IS_ABOUT: Readonly<Record<string, readonly string[]>> = {
  amount: DRAFT_AMOUNTS,
  debit: DRAFT_AMOUNTS,
  credit: DRAFT_AMOUNTS,
  account: ["fromAccountId", "toAccountId"],
};

/**
 * What the reader said about a row, then what checking it adds.
 *
 * A field the reader could not make out is missing from the draft, so checking
 * it asks for a date to somebody whose file has one, beside the sentence that
 * says what was wrong with it.
 */
function withoutRepeats(
  said: readonly ValidationIssue[],
  found: readonly ValidationIssue[],
  draft: unknown,
) {
  const about = new Set(said.flatMap(({ field }) => COLUMN_IS_ABOUT[field] ?? [field]));
  const missing = (field: string) =>
    (draft as Record<string, unknown> | null)?.[field] === undefined;
  const repeats = ({ field, message }: ValidationIssue) =>
    said.some((issue) => issue.field === field && issue.message === message);
  return [
    ...said,
    ...found.filter(
      (issue) => !(about.has(issue.field) && missing(issue.field)) && !repeats(issue),
    ),
  ];
}

/** Everything a staged row needs decided, with nothing written yet. */
async function prepareGeneratedStage(
  tx: DbTransaction,
  actor: Actor,
  input: GeneratedStageInput,
  references: LedgerReferences,
  options: { withDuplicate?: boolean } = {},
) {
  await lockStagedDraftReferences(tx, actor, [input.draft]);
  const canonicalDraft = await storedStagedDraft(tx, actor, input.draft, references);
  const importOrigin = input.importOrigin ?? null;
  const draftValidation = await validateDraft(tx, actor, canonicalDraft, {
    references,
    importOrigin,
    keepsWaiting: true,
    ...options,
  });
  return {
    userId: actor.userId,
    draft: canonicalDraft ?? {},
    rawData: input.rawData,
    importBatchId: input.importBatchId,
    recurrenceId: input.recurrenceId,
    occurrenceDate: input.occurrenceDate,
    importOrigin,
    validationIssues: withoutRepeats(
      input.initialIssues ?? [],
      draftValidation.issues,
      canonicalDraft,
    ),
    duplicateOfId: draftValidation.duplicateOfId,
    duplicateKey: draftValidation.duplicateKey,
  };
}

/**
 * Stage what a recurrence has decided is due.
 *
 * There is no idempotency key because there is a better one: the occurrence a
 * row belongs to is unique at the schema level, so a second tick, a second
 * replica and a half-restored backup all arrive at that constraint and the
 * second one writes nothing.
 *
 * Provenance is an argument rather than a field on the draft, and
 * stageCreateSchema stays strict. A caller able to name a recurrence could
 * forge "the scheduler proposed this" in the audit trail, and could take the
 * occurrence key so the real proposal could never be written at all.
 */
export async function insertRecurringStages(
  tx: DbTransaction,
  actor: Actor,
  inputs: readonly Omit<GeneratedStageInput, "importBatchId">[],
) {
  if (!inputs.length) return [];
  const references = await referencesForBatch(
    tx,
    actor,
    inputs.map((input) => input.draft),
  );
  const values = [];
  for (const input of inputs) {
    values.push(
      await prepareGeneratedStage(tx, actor, { ...input, importBatchId: null }, references),
    );
  }
  const created = await tx.insert(stagedTransactions).values(values).returning();
  await writeAuditMany(
    tx,
    actor,
    created.map((row) => ({
      entityType: "staged_transaction",
      entityId: row.id,
      operation: "create_from_recurrence",
      after: stageView(row),
    })),
  );
  return created;
}

/**
 * Stage a whole file's worth of rows with two statements per chunk instead of
 * two per row.
 *
 * Each row still has to be checked against the ledger on its own, because that
 * is what the review queue is for. What it does not need is its own insert and
 * its own audit round trip: those are the same statement repeated, and on a
 * twelve-thousand-row import they were most of the wall clock.
 */
export async function insertImportedStages(
  tx: DbTransaction,
  actor: Actor,
  inputs: readonly Omit<GeneratedStageInput, "recurrenceId" | "occurrenceDate">[],
  onProgress?: (event: ProgressEvent) => void,
  // Which import wrote the rows, as the history says it: a CSV's, unless a
  // Simple Balance file's add says otherwise.
  options: { auditOperation?: string } = {},
) {
  if (!inputs.length) return [];
  const references = await referencesForBatch(
    tx,
    actor,
    inputs.map((input) => input.draft),
  );
  const values = [];
  for (const input of inputs) {
    values.push(
      await prepareGeneratedStage(
        tx,
        actor,
        {
          ...input,
          recurrenceId: null,
          occurrenceDate: null,
        },
        references,
      ),
    );
    // The whole per-row cost of an import is here: canonicalizing and
    // validating each row, whose locks and freeze were taken once above.
    // Everything before this resolves the file as a whole, and the inserts
    // below are five hundred rows a statement, so this loop is what a person
    // is actually waiting on.
    onProgress?.({ phase: "staging", done: values.length, total: inputs.length });
  }

  // Bounded so one enormous file cannot build a statement PostgreSQL refuses
  // for having too many bind parameters.
  const CHUNK = 500;
  const created: (typeof stagedTransactions.$inferSelect)[] = [];
  for (let start = 0; start < values.length; start += CHUNK) {
    const inserted = await tx
      .insert(stagedTransactions)
      .values(values.slice(start, start + CHUNK))
      .returning();
    created.push(...inserted);
  }

  await writeAuditMany(
    tx,
    actor,
    created.map((row) => ({
      entityType: "staged_transaction",
      entityId: row.id,
      operation: options.auditOperation ?? "create_from_csv",
      after: stageView(row),
    })),
  );
  return created;
}

export type ForeseenStage = {
  draft: unknown;
  issues: ValidationIssue[];
  duplicateKey: string | null;
  /** Whether it brings a bank's reference that something here has already. */
  referenceUsed: boolean;
};

/** What staging these rows would find wrong with each, with nothing written. */
export async function foreseeImportedStages(
  tx: DbTransaction,
  actor: Actor,
  inputs: readonly Pick<GeneratedStageInput, "draft" | "initialIssues">[],
  /** The accounts and categories here now, as the import would leave them. */
  asLeft: (here: LedgerReferences) => LedgerReferences,
  makesCategories: boolean,
): Promise<ForeseenStage[]> {
  if (!inputs.length) return [];
  const drafts = inputs.map((input) => input.draft);
  const references = asLeft(await referencesForBatch(tx, actor, drafts));
  const referenceUsed = await referencesHere(tx, actor, drafts);
  const kindsNamed = makesCategories ? await categoryKindsNamed(tx, actor) : undefined;
  const foreseen: ForeseenStage[] = [];
  for (const input of inputs) {
    const row = await prepareGeneratedStage(
      tx,
      actor,
      { ...input, rawData: null, importBatchId: null, recurrenceId: null, occurrenceDate: null },
      references,
      { withDuplicate: false },
    );
    const draft = row.draft as TransactionDraft;
    if (kindsNamed && !row.validationIssues.length && draft.type !== "transfer") {
      const side = resolveEntrySide(draft.type, kindsNamed(draft));
      if (!side.ok) row.validationIssues = [{ field: "draft", message: side.message }];
    }
    foreseen.push({
      draft: row.draft,
      issues: withFreeze(references.freeze, { ...row, status: "staged" }).validationIssues,
      duplicateKey: row.duplicateKey,
      referenceUsed: referenceUsed(row.draft),
    });
  }
  return foreseen;
}

/**
 * Which rows of an import, by place, the queue would mark as recorded already.
 *
 * Asked of the whole file at once, as the queue asks it of itself: a row at a
 * time is minutes for ten thousand of them, with somebody waiting and no bar to
 * watch. That finds everything `findDuplicate` does but a bank's reference used
 * before for other money, and only a row with one of those goes on to it.
 */
export async function foreseenDuplicates(
  tx: DbTransaction,
  actor: Actor,
  foreseen: readonly ForeseenStage[],
): Promise<Set<number>> {
  const rows = foreseen.map((row) => ({ ...row, id: randomUUID() }));
  const { rows: alike } = await tx.execute<{ id: string }>(
    possibleDuplicatesProposed(actor.userId, rows),
  );
  const ids = new Set(alike.map(({ id }) => id));
  const places = new Set<number>();
  for (const [place, { id, draft, issues, referenceUsed }] of rows.entries()) {
    const repeats =
      ids.has(id) ||
      (referenceUsed &&
        !issues.length &&
        (await findDuplicate(tx, actor, draft as TransactionDraft)) !== null);
    if (repeats) places.add(place);
  }
  return places;
}

/** How an import's rows stand in the queue, and what it says of the first of them. */
export async function importedStagesStand(
  tx: DbTransaction,
  actor: Actor,
  importBatchId: string,
  firstIds: readonly string[],
) {
  const freeze = await accountFreeze(tx, actor);
  const mine = and(
    eq(stagedTransactions.userId, actor.userId),
    eq(stagedTransactions.importBatchId, importBatchId),
  );
  const stood = await tx
    .select({
      id: stagedTransactions.id,
      wrong: sql<boolean>`${hasIssues([...freeze.frozen.keys()])}`,
      possibleDuplicate: isAmong(possibleDuplicateIds(actor.userId)),
    })
    .from(stagedTransactions)
    .where(mine);
  const first = firstIds.length
    ? await tx
        .select()
        .from(stagedTransactions)
        .where(and(mine, inArray(stagedTransactions.id, [...firstIds])))
    : [];
  const standing = new Map(stood.map((row) => [row.id, row]));
  const shown = new Map(first.map((row) => [row.id, withFreeze(freeze, row)]));
  return {
    invalidCount: stood.filter(({ wrong }) => wrong).length,
    duplicateCount: stood.filter(({ wrong, possibleDuplicate }) => !wrong && possibleDuplicate)
      .length,
    first: firstIds.map((id) => ({
      issues: (shown.get(id)?.validationIssues ?? []) as ValidationIssue[],
      possibleDuplicate: standing.get(id)?.possibleDuplicate ?? false,
    })),
  };
}

/**
 * A staged row is a draft, so the columns the queue shows live inside unvalidated
 * JSON. Every expression here reads that JSON as text and compares it as text,
 * which keeps a malformed draft from turning a sort into a cast error.
 */
function stageSortPlan(
  userId: string,
  sort: StageSortField,
  direction: SortDirection,
  frozen: readonly string[],
): SortPlan<StagedTransactionRow> {
  const id = sql`${stagedTransactions.id}`;
  const tie = ordered(id, direction);
  const draft = sql`${stagedTransactions.draft}`;
  // Draft fields are optional, so absent values need a defined place to land.
  // A computed key that is never null says so: AGENTS.md asks for `nulls last`
  // only on a key that can be null.
  const paged = (expression: SQL, nullable = true) => ({
    orderBy: [ordered(expression, direction, nullable), tie],
    keyset: null,
    cursorValue: null,
  });

  switch (sort) {
    case "payee":
      return paged(sql`lower(${draft} ->> 'payee')`);
    case "account":
      return paged(sql`(
        select lower(name) from ledger_account
        where ledger_account.user_id = ${userId}
          and ledger_account.id::text = coalesce(
            ${draft} ->> 'fromAccountId',
            ${draft} ->> 'toAccountId'
          )
      )`);
    case "category": {
      // What the queue shows (`stagedCategoryLabel`): the category by its id, or
      // the name a draft gives one nobody has made yet, from the largest part of
      // a split. By the id alone those two sorted in among the blank rows. A
      // transfer is filed under nothing, whatever its draft says.
      // Said twice rather than selected once and read by name, because a cluster
      // refuses a subquery like this one whose own `from` holds a bare `select`.
      const shown = sql`coalesce(
        (
          select leg.part
          from jsonb_array_elements(
            case jsonb_typeof(${draft} -> 'legs')
              when 'array' then ${draft} -> 'legs'
              else '[]'::jsonb
            end
          ) with ordinality as leg(part, place)
          where jsonb_typeof(leg.part) = 'object'
            and leg.part ->> 'accountId' is null
          order by ${draftAmount("amount", sql`leg.part`)} desc nulls first, leg.place
          limit 1
        ),
        ${draft}
      )`;
      return paged(sql`case when coalesce(${draft} ->> 'type', '') <> 'transfer' then lower(coalesce(
        (
          select category.name from category
          where category.user_id = ${userId}
            and category.id::text = ${shown} ->> 'categoryId'
        ),
        nullif(btrim(${shown} ->> 'categoryName'), '')
      )) end`);
    }
    case "status":
      // The order the queue reads in: what needs a person, then what might be a
      // repeat, then what is ready to go.
      //
      // "Might be a repeat" is the same three ways the badge and the filter mean
      // it — a strict match, another row still waiting, or something already
      // committed that looks like the same money. Asking only about the strict
      // match sorted a badged row in among the ready ones.
      return paged(
        sql`case
        when ${hasIssues(frozen)} then 0
        when ${isAmong(possibleDuplicateIds(userId))} then 1
        else 2
      end`,
        false,
      );
    case "amount":
      // A transfer states its amount as `sourceAmount`, which is what the queue
      // shows for one, so sorting on `amount` alone left every transfer with no
      // value to sort by and sent them all to one end.
      return paged(sql`case
        when ${draft} ->> 'type' = 'transfer' then ${draftAmount("sourceAmount")}
        else ${draftAmount("amount")}
      end`);
    default: {
      // ISO dates sort the same as text, so this ordering can be resumed.
      //
      // A staged row need not carry a date at all: a CSV line the parser could
      // not read is stored with whatever it managed, and those are exactly the
      // rows somebody is here to fix. Left as NULL, such a row makes the keyset
      // row comparison evaluate to NULL and drop out of every resumed page,
      // while the cursor written for it says "" and matches nothing after it.
      // Coalescing to "" gives them one real place in the order: first
      // ascending, last descending, and visible either way.
      const expression = sql`coalesce(${draft} ->> 'date', '')`;
      return {
        orderBy: [ordered(expression, direction), tie],
        keyset: keysetAfter(expression, id, direction),
        // Selected alongside the row, for the reason SortPlan's own docblock
        // gives: recomputing it here looked equivalent and was not. A draft's
        // `date` is unvalidated JSON — the schema types it `unknown`, because a
        // CSV import stores what it read — so `->>` renders a number 20260101 as
        // "20260101" where this returned "" for anything not a string. The cursor
        // then remembered a boundary the ordering had never used, and the next
        // page skipped rows or repeated one, quietly, with the count still right.
        sortValue: expression,
        cursorValue: (row: StagedTransactionRow & { cursorSort?: unknown }) =>
          String(row.cursorSort ?? ""),
      };
    }
  }
}

export type StageFilterQuery = Pick<
  z.infer<typeof stageListQuerySchema>,
  | "importBatchId"
  | "recurrenceId"
  | "clientId"
  | "search"
  | "accountId"
  | "accountIds"
  | "type"
  | "categoryId"
  | "uncategorized"
  | "tagIds"
  | "templateId"
  | "payee"
  | "start"
  | "end"
  | "validity"
>;

/**
 * The rows a staged view is showing, as SQL.
 *
 * Lifted out of listStages so a bulk selection resolves exactly what the list
 * resolved. A second copy of these predicates is a second definition of "the
 * rows you are looking at", and the day they drift is the day a mass edit
 * touches something that was never on screen.
 */
export function stageFilterConditions(
  actor: Actor,
  query: StageFilterQuery,
  frozen: readonly string[],
) {
  assertRangeInOrder(query);
  const conditions: SQL[] = [
    eq(stagedTransactions.userId, actor.userId),
    eq(stagedTransactions.status, "staged"),
  ];
  if (query.recurrenceId) {
    conditions.push(eq(stagedTransactions.recurrenceId, query.recurrenceId));
  }
  if (query.importBatchId) {
    conditions.push(eq(stagedTransactions.importBatchId, query.importBatchId));
  }
  if (query.clientId) {
    // Who brought a row is on its history and not on the row, so an agent that
    // merely edited one a person typed is not counted as having asked for it.
    // The id is compared as text because the log names every kind of record.
    conditions.push(
      sql`${stagedTransactions.id}::text in (
        select ${auditEvents.entityId} from ${auditEvents}
        where ${auditEvents.userId} = ${actor.userId}
          and ${auditEvents.clientId} = ${query.clientId}
          and ${auditEvents.entityType} = 'staged_transaction'
          and ${auditEvents.operation} like 'create%'
      )`,
    );
  }
  if (query.search) {
    // The human fields, exactly as the committed list searches them. Matching
    // the whole draft as text made a search for "date" or "type" match every
    // row in the queue, because JSON keys are text too.
    conditions.push(
      sql`(${stagedTransactions.draft} ->> 'payee' ilike ${likePattern(query.search)}
        or ${stagedTransactions.draft} ->> 'description' ilike ${likePattern(query.search)}
        or ${stagedTransactions.draft} ->> 'notes' ilike ${likePattern(query.search)})`,
    );
  }
  const filed = Boolean(query.categoryId || query.uncategorized);
  if (query.accountId) {
    // The keys an account can appear under, compared exactly. A LIKE over
    // the raw JSON matched the UUID wherever it appeared — a category id, a
    // duplicate reference — and a filter that can match the wrong field is a
    // list quietly holding somebody else's answer.
    conditions.push(
      sql`(${stagedTransactions.draft} ->> 'fromAccountId' = ${query.accountId}
        or ${stagedTransactions.draft} ->> 'toAccountId' = ${query.accountId}
        or ${filed ? sql`false` : draftHasPartIn(stagedTransactions.draft, [query.accountId])})`,
    );
  }
  if (query.accountIds) {
    const among = sql.join(
      query.accountIds.map((id) => sql`${id}`),
      sql`, `,
    );
    conditions.push(
      sql`(${stagedTransactions.draft} ->> 'fromAccountId' in (${among})
        or ${stagedTransactions.draft} ->> 'toAccountId' in (${among})
        or ${filed ? sql`false` : draftHasPartIn(stagedTransactions.draft, query.accountIds)})`,
    );
  }
  if (query.tagIds) {
    const { draft: whole, userId: owner } = stagedTransactions;
    const draft = filed ? draftOfPartsFiled(whole, query.categoryId) : whole;
    conditions.push(draftCarriesTag({ draft, owner }, actor.userId, query.tagIds));
  }
  if (query.type) {
    conditions.push(sql`${stagedTransactions.draft}->>'type' = ${query.type}`);
  }
  if (query.categoryId) {
    // Legs as well as the entry's own category, because everything else that
    // counts a category counts them: the archive guard, the delete guard and
    // the category page's own badge. Reading only the top-level key made a
    // staged split show in the count and then be missing from the list the
    // count links to.
    conditions.push(
      sql`(
        ${stagedTransactions.draft}->>'categoryId' = ${query.categoryId}
        or exists (
          select 1
          from jsonb_array_elements(
            case
              when jsonb_typeof(${stagedTransactions.draft} -> 'legs') = 'array'
                then ${stagedTransactions.draft} -> 'legs'
              else '[]'::jsonb
            end
          ) as leg
          where leg ->> 'categoryId' = ${query.categoryId}
        )
      )`,
    );
  }
  if (query.uncategorized) conditions.push(draftUncategorized(stagedTransactions.draft));
  if (query.templateId) {
    conditions.push(sql`${stagedTransactions.draft}->>'templateId' = ${query.templateId}`);
  }
  if (query.payee) {
    conditions.push(isPayee(sql`${stagedTransactions.draft} ->> 'payee'`, query.payee));
  }
  if (query.start) {
    conditions.push(sql`${stagedTransactions.draft}->>'date' >= ${query.start}`);
  }
  if (query.end) {
    conditions.push(sql`${stagedTransactions.draft}->>'date' <= ${query.end}`);
  }

  if (query.validity === "valid") {
    conditions.push(
      sql`not ${hasIssues(frozen)}`,
      sql`not ${isAmong(possibleDuplicateIds(actor.userId))}`,
    );
  } else if (query.validity === "invalid") {
    conditions.push(hasIssues(frozen));
  } else if (query.validity === "duplicate") {
    conditions.push(isAmong(possibleDuplicateIds(actor.userId)));
  } else if (query.validity === "transfer") {
    conditions.push(isAmong(possibleTransferIds(actor.userId, frozen)));
  }
  return conditions;
}

/**
 * A bulk call named staged rows that are not waiting here: committed, deleted,
 * or never in this ledger's queue. The ids that missed travel in the details,
 * because a commit names up to ten thousand and "one or more" left an agent
 * listing the whole queue to find which. Each id the caller sent is echoed
 * back only if it missed, so another tenant's id and one that never existed
 * read the same — not found, never forbidden.
 */
function stagedRowsMissing(requested: readonly string[], rows: readonly { id: string }[]) {
  const found = new Set(rows.map((row) => row.id));
  return notFound(
    "One or more of those staged rows were not found; they may have been committed or deleted. Reload the queue and try again.",
    { stagedIds: requested.filter((id) => !found.has(id)) },
    "Some of these staged rows are not waiting in this ledger's queue, and details.stagedIds lists them: they may have been committed or deleted. Call list_staged_transactions and send only rows still staged, each once.",
  );
}

export async function listStages(actor: Actor, input: unknown): Promise<PaginatedPage<StageView>> {
  const query = stageListQuerySchema.parse(input);
  // Keep the cursor window out of `conditions` until the filters are complete,
  // so the total can be counted against the filters alone.
  const freeze = await readAccountFreeze(actor);
  const frozen = [...freeze.frozen.keys()];
  const conditions = stageFilterConditions(actor, query, frozen);
  const filters = [...conditions];
  const plan = stageSortPlan(actor.userId, query.sort, query.direction, frozen);
  if (query.cursor) {
    if (!plan.keyset) {
      throw validationError("This sort order pages by number rather than by cursor.", {
        sort: query.sort,
      });
    }
    const cursor = decodeCursor(query.cursor, {
      key: query.sort,
      direction: query.direction,
      filters: collectionFingerprint(query),
    });
    conditions.push(plan.keyset(cursor.sort, cursor.id));
  }

  const db = getDb();
  const [totals] = await db
    .select({ value: count() })
    .from(stagedTransactions)
    .where(and(...filters));
  const totalCount = totals?.value ?? 0;
  const totalPages = Math.max(1, Math.ceil(totalCount / query.limit));
  const page = query.cursor ? 1 : Math.min(query.page, totalPages);
  const offset = query.cursor ? 0 : (page - 1) * query.limit;
  const rows = await db
    .select({
      ...getTableColumns(stagedTransactions),
      // Whether this row repeats another that is still waiting. It depends on
      // the rest of the queue, not on the row, so it is answered here rather
      // than stored.
      repeatsStagedRow: isAmong(repeatedInQueueIds(actor.userId)),
      // Whether its other half is here, waiting or in the books.
      possibleTransfer: isAmong(possibleTransferIds(actor.userId, frozen)),
      joinId: sql<string | null>`${joinedRowOf(actor.userId)}`,
      // Which committed transaction it looks like, so the review can open the
      // pair without asking again.
      likelyDuplicateOfId: sql<string | null>`${likelyDuplicateOfId(actor.userId)}`,
      // The ordering expression itself, so a cursor carries the value the
      // comparison was actually made against.
      cursorSort: plan.sortValue ?? sql`null`,
    })
    .from(stagedTransactions)
    .where(and(...conditions))
    .orderBy(...plan.orderBy)
    .limit(query.limit + 1)
    .offset(offset);
  const hasMore = rows.length > query.limit;
  const pageRows = rows.slice(0, query.limit);
  const last = pageRows.at(-1);
  const suggestions = await suggestCategories(db, actor, pageRows);
  return {
    items: pageRows.map((row) => stageView(withFreeze(freeze, row), suggestions)),
    nextCursor:
      hasMore && last && plan.cursorValue
        ? encodeCursor({
            key: query.sort,
            direction: query.direction,
            sort: plan.cursorValue(last),
            id: last.id,
            filters: collectionFingerprint(query),
          })
        : null,
    // See the same field on the transaction listing: null `nextCursor` means
    // "last page" or "this ordering cannot be resumed", and only this tells
    // them apart.
    cursorAvailable: Boolean(plan.cursorValue),
    page,
    pageSize: query.limit,
    totalCount,
    totalPages,
  };
}

export async function getStage(actor: Actor, id: string) {
  const [row] = await getDb()
    .select({
      ...getTableColumns(stagedTransactions),
      joinId: sql<string | null>`${joinedRowOf(actor.userId)}`,
    })
    .from(stagedTransactions)
    .where(and(eq(stagedTransactions.id, id), eq(stagedTransactions.userId, actor.userId)))
    .limit(1);
  if (!row) throw notFound("Staged transaction not found");
  return viewWithSuggestion(getDb(), actor, row, await readAccountFreeze(actor));
}

/** One waiting row as a list of them shows it, less what only a list can compare. */
async function viewWithSuggestion(
  executor: Executor,
  actor: Actor,
  row: Parameters<typeof stageView>[0],
  freeze: AccountFreeze,
) {
  if (row.status !== "staged") return stageView(row);
  return stageView(withFreeze(freeze, row), await suggestCategories(executor, actor, [row]));
}

/**
 * A staged row and the one thing it looks like a repeat of, ordered for review.
 *
 * The older of the two sits second, and a committed transaction is always second
 * whatever its date: it is the one already in the books, and the staged row is
 * the one still up for a decision. That is also why only a staged side may be
 * deleted from the review — the way out of a duplicate is to drop the copy that
 * has not been recorded yet.
 *
 * A counterpart is looked for in the order the queue itself trusts: what the
 * commit guard already matched, then what merely looks alike, then another row
 * still waiting under the same fingerprint. `null` where nothing matches any
 * more, which is what an already-resolved pair looks like.
 */
export async function getStagedDuplicateReview(actor: Actor, id: string) {
  const db = getDb();
  const [row] = await db
    .select({
      ...getTableColumns(stagedTransactions),
      likelyDuplicateOfId: sql<string | null>`${likelyDuplicateOfId(actor.userId)}`,
      repeats: sql<string | null>`${stagedRowRepeated(actor.userId)}`,
    })
    .from(stagedTransactions)
    .where(and(eq(stagedTransactions.id, id), eq(stagedTransactions.userId, actor.userId)))
    .limit(1);
  // Still in the queue, not merely still on file. A row that has been dropped
  // or committed opens a review whose forms every save would refuse, and the
  // pair it was half of is already resolved.
  if (!row || row.status !== "staged") {
    throw notFound("Staged transaction not found");
  }

  const freeze = await readAccountFreeze(actor);
  const subject = stageView(withFreeze(freeze, row));
  const committedId = row.duplicateOfId ?? row.likelyDuplicateOfId ?? null;
  const committed = committedId
    ? await getTransaction(actor, committedId).catch((error: unknown) => {
        // Not found is a pair that has already gone: the entry went with its
        // owner's account between the two reads. Anything else is a failed
        // read — a pool timeout, a dropped connection — which answering null
        // reported as "nothing repeats this anymore", a resolved pair, with
        // nothing in the log. It propagates now, and the transport logs it.
        if (error instanceof AppError && error.code === "NOT_FOUND") return null;
        throw error;
      })
    : null;

  if (committed) {
    return {
      first: { kind: "staged" as const, staged: subject, committed: null },
      second: { kind: "committed" as const, staged: null, committed },
    };
  }

  const [sibling] = row.repeats
    ? await db
        .select()
        .from(stagedTransactions)
        .where(
          and(eq(stagedTransactions.userId, actor.userId), eq(stagedTransactions.id, row.repeats)),
        )
    : [];

  if (!sibling) {
    return {
      first: { kind: "staged" as const, staged: subject, committed: null },
      second: null,
    };
  }

  const other = stageView(withFreeze(freeze, sibling));
  const subjectIsOlder =
    row.createdAt.getTime() === sibling.createdAt.getTime()
      ? row.id < sibling.id
      : row.createdAt.getTime() < sibling.createdAt.getTime();
  return subjectIsOlder
    ? {
        first: { kind: "staged" as const, staged: other, committed: null },
        second: { kind: "staged" as const, staged: subject, committed: null },
      }
    : {
        first: { kind: "staged" as const, staged: subject, committed: null },
        second: { kind: "staged" as const, staged: other, committed: null },
      };
}

export async function updateStage(
  actor: Actor,
  id: string,
  input: unknown,
  options: { mayEditLedgerRecords?: boolean } = {},
  transaction?: DbTransaction,
) {
  const { draft, expectedVersion } = stageUpdateSchema.parse(input);
  return withTransaction(transaction, async (tx) => {
    // The stored draft as well as the new one: the category it may be moving
    // off is pruned at the end under the category lock, which has to be taken
    // here, before the payee lock, or this and a create naming a category take
    // the two in opposite orders. Read without a lock; the version check below
    // refuses the edit if the row changed in between.
    const [prior] = await tx
      .select({ draft: stagedTransactions.draft })
      .from(stagedTransactions)
      .where(and(eq(stagedTransactions.id, id), eq(stagedTransactions.userId, actor.userId)))
      .limit(1);
    await lockStagedDraftReferences(tx, actor, prior ? [draft, prior.draft] : [draft]);
    const canonicalDraft = await storedStagedDraft(tx, actor, withWhatItKeeps(prior?.draft, draft));
    const [before] = await tx
      .select()
      .from(stagedTransactions)
      .where(and(eq(stagedTransactions.id, id), eq(stagedTransactions.userId, actor.userId)))
      .limit(1);
    if (!before || before.status !== "staged") throw notFound("Staged transaction not found");
    if (before.version !== expectedVersion) throw staleVersion({ currentVersion: before.version });
    const joined = { column: "joinedIntoId", ids: [id] } as const;
    const change = { before: before.draft, after: canonicalDraft };
    await assertKeepsJoinedHalf(tx, actor, joined, change);
    const validation = await validateDraft(tx, actor, canonicalDraft, {
      importOrigin: before.importOrigin,
      keepsWaiting: true,
      storedTemplateId: await templateHeldBy(tx, actor, before.draft),
    });
    const next = {
      draft: canonicalDraft,
      validationIssues: validation.issues,
      duplicateOfId: validation.duplicateOfId,
      duplicateKey: validation.duplicateKey,
    };
    const freeze = await accountFreeze(tx, actor);
    const stored = { ...before, draft: await withStoredTagsFound(tx, actor, before.draft) };
    if (sameStagedRow(stored, next)) return viewWithSuggestion(tx, actor, before, freeze);
    const [updated] = await tx
      .update(stagedTransactions)
      .set({
        ...next,
        version: expectedVersion + 1,
        updatedAt: new Date(),
      })
      .where(
        and(
          eq(stagedTransactions.id, id),
          eq(stagedTransactions.userId, actor.userId),
          eq(stagedTransactions.version, expectedVersion),
          eq(stagedTransactions.status, "staged"),
        ),
      )
      .returning();
    if (!updated) throw staleVersion();
    await writeAudit(tx, actor, {
      entityType: "staged_transaction",
      entityId: id,
      operation: "update",
      before: stageView(before),
      after: stageView(updated),
    });
    // Only for a caller who could delete the category or the tag outright. A queue token
    // proposes and never decides, and removing one of the ledger's own records
    // is a decision however small it looks.
    if (options.mayEditLedgerRecords !== false) {
      await pruneOrphanedCategories(
        tx,
        actor,
        draftCategoriesReleasedBy(before.draft, canonicalDraft),
      );
      await pruneOrphanedTags(tx, actor, tagsReleasedBy(before.draft, canonicalDraft));
    }
    return viewWithSuggestion(tx, actor, updated, freeze);
  });
}

/**
 * Which categories a staged edit stopped pointing at.
 *
 * A draft is whatever a CSV or an agent put there, so every field is read
 * defensively: a category is only considered released if it was a uuid before
 * and is not one of the uuids the draft carries now.
 */
function draftCategoriesReleasedBy(before: unknown, after: unknown) {
  const held = (draft: unknown) => {
    const ids = new Set<string>();
    if (!draft || typeof draft !== "object") return ids;
    const record = draft as Record<string, unknown>;
    const add = (value: unknown) => {
      if (referenceUuidSchema.safeParse(value).success) ids.add(value as string);
    };
    add(record.categoryId);
    if (Array.isArray(record.legs)) {
      for (const leg of record.legs) {
        if (leg && typeof leg === "object") {
          add((leg as Record<string, unknown>).categoryId);
        }
      }
    }
    return ids;
  };
  const kept = held(after);
  return [...held(before)].filter((id) => !kept.has(id));
}

/**
 * The two halves of a staged selection, checked against each other.
 *
 * `stagedIds` and `expectedVersions` describe one set twice and can disagree,
 * and neither Zod nor the database notices: an id with no entry in the map used
 * to compare `undefined` against the row's version and throw `STALE_VERSION`.
 * Safe, and the wrong fault named — nothing had gone stale, the request arrived
 * incomplete, and an agent told to read the row again and retry sends back the
 * same payload with the same hole in it.
 *
 * Only the first offender of each kind is reported. A selection may carry ten
 * thousand rows and a refusal listing ten thousand issues is a refusal nobody
 * reads. `mergeCategories` names the same two faults the same way, and, like it,
 * this deliberately does not refuse a map that names more rows than were
 * selected: a superset harms nothing, and refusing one would turn a request that
 * works today into a 422.
 */
function requireExpectedVersionForEach(parsed: {
  stagedIds: string[];
  expectedVersions: Record<string, number>;
}) {
  const seen = new Set<string>();
  for (const id of parsed.stagedIds) {
    if (seen.has(id)) {
      throw validationError("Staged transaction IDs must be unique", { stagedId: id });
    }
    seen.add(id);
  }
  for (const id of parsed.stagedIds) {
    // `hasOwn` rather than a lookup against undefined: the ids are validated
    // UUIDs so nothing inherited can collide, but this says what is meant.
    if (!Object.hasOwn(parsed.expectedVersions, id)) {
      throw validationError(
        "Every selected staged transaction needs the version you last read for it",
        {
          stagedId: id,
        },
      );
    }
  }
}

const stagedRowsNamed = (tx: DbTransaction, actor: Actor, ids: readonly string[]) =>
  tx
    .select()
    .from(stagedTransactions)
    .where(
      and(
        eq(stagedTransactions.userId, actor.userId),
        inArray(stagedTransactions.id, [...ids]),
        eq(stagedTransactions.status, "staged"),
      ),
    )
    // Each row is written in this order, which is the order its row lock is
    // taken in. A commit and a delete over the same rows could otherwise each
    // hold one the other wanted and deadlock, the loser getting a 500 where it
    // would have found the rows gone.
    .orderBy(stagedTransactions.id);

/** The named rows, all still waiting and at the versions the caller read. */
function assertRowsAsRead(
  ids: readonly string[],
  expectedVersions: Record<string, number>,
  rows: readonly { id: string; version: number }[],
) {
  if (rows.length !== ids.length) throw stagedRowsMissing(ids, rows);
  for (const row of rows) {
    if (expectedVersions[row.id] !== row.version) {
      throw staleVersion({ id: row.id, currentVersion: row.version });
    }
  }
}

/** The whole selection held to what the caller read, before any batch is. */
const assertSelectionAsRead = async (
  tx: DbTransaction,
  actor: Actor,
  ids: readonly string[],
  expectedVersions: Record<string, number>,
) =>
  assertRowsAsRead(
    ids,
    expectedVersions,
    await tx
      .select({ id: stagedTransactions.id, version: stagedTransactions.version })
      .from(stagedTransactions)
      .where(
        and(
          eq(stagedTransactions.userId, actor.userId),
          inArray(stagedTransactions.id, [...ids]),
          eq(stagedTransactions.status, "staged"),
        ),
      )
      .orderBy(stagedTransactions.id),
  );

/** In the order the batches lock and write them. */
const inIdOrder = (ids: readonly string[]) => [...ids].sort().map((id) => ({ id }));

export async function deleteStages(
  actor: Actor,
  input: unknown,
  // The tool's own key and the payload it is recorded against. The route takes
  // none, so a request that is divided is told from another by what it asks for.
  retry?: { key: string; payload: unknown },
  options: { mayEditLedgerRecords?: boolean } = {},
) {
  const parsed = bulkDeleteStageSchema.parse(input);
  requireExpectedVersionForEach(parsed);
  const rows = inIdOrder(parsed.stagedIds);
  const ids = rows.map((row) => row.id);
  if (parsed.dryRun) {
    await rehearse(rows.length, (read) =>
      read((tx) => assertSelectionAsRead(tx, actor, ids, parsed.expectedVersions)),
    );
    return { deletedIds: ids, dryRun: true };
  }
  const { answer } = await inBatches(
    {
      actor,
      // The tool's as the transport recorded it before the service took the key,
      // so a retry across an upgrade still finds its answer.
      operation: retry ? "mcp.stage.delete" : "stage.delete",
      key: retry?.key ?? idempotencyRequestHash(parsed),
      payload: retry?.payload ?? parsed,
      rows: rows.length,
      keepsAnswer: retry !== undefined,
      unfinished: (written) => ({
        message: `${written.toLocaleString("en-US")} of ${rows.length.toLocaleString("en-US")} staged rows were deleted before that. Delete the rest again to finish.`,
        forAgent: `${written} of ${rows.length} staged rows were deleted before that. Send the same call again, with the same idempotencyKey, to finish the rest.`,
      }),
    },
    async (batches) => {
      await batches.plan(async (read) => {
        if (batches.divided) {
          await read((tx) => assertSelectionAsRead(tx, actor, ids, parsed.expectedVersions));
        }
      });
      const deletedIds = await writeRows(
        batches,
        rows,
        (tx, batch) =>
          deleteStageBatch(
            tx,
            actor,
            batch,
            parsed.expectedVersions,
            options.mayEditLedgerRecords !== false,
          ),
        {
          rows: "staged rows",
          done: "deleted",
          agent: "Call list_staged_transactions to read them again.",
        },
      );
      return { deletedIds, dryRun: false };
    },
  );
  return answer;
}

async function deleteStageBatch(
  tx: DbTransaction,
  actor: Actor,
  batch: readonly { id: string }[],
  expectedVersions: Record<string, number>,
  mayEditLedgerRecords: boolean,
) {
  const ids = batch.map((row) => row.id);
  // Before the rows, as every other staged write takes it.
  if (mayEditLedgerRecords) await lockCategoryNamespace(tx, actor);
  const rows = await stagedRowsNamed(tx, actor, ids).for("update");
  assertRowsAsRead(ids, expectedVersions, rows);
  const now = new Date();
  const written = await tx
    .update(stagedTransactions)
    .set({
      status: "deleted",
      deletedAt: now,
      version: sql`${stagedTransactions.version} + 1`,
      updatedAt: now,
    })
    .where(
      and(
        eq(stagedTransactions.userId, actor.userId),
        inArray(stagedTransactions.id, ids),
        eq(stagedTransactions.status, "staged"),
      ),
    );
  if (written.rowCount !== ids.length) {
    throw staleVersion({ expectedCount: ids.length, currentCount: written.rowCount });
  }
  await writeAuditMany(
    tx,
    actor,
    rows.map((row) => ({
      entityType: "staged_transaction",
      entityId: row.id,
      operation: "delete",
      before: stageView(row),
    })),
  );
  await settleJoinedHalves(tx, actor, new Map(rows.map((row) => [row.id, null])));
  if (mayEditLedgerRecords) {
    await pruneImportedCategories(
      tx,
      actor,
      rows.flatMap((row) => draftCategoriesReleasedBy(row.draft, null)),
    );
  }
  return ids;
}

/**
 * The halves that went into these waiting transfers, taken where the transfers
 * go: into the books as part of the entry each became, or out of the queue.
 */
async function settleJoinedHalves(
  tx: DbTransaction,
  actor: Actor,
  entries: ReadonlyMap<string, string | null>,
) {
  if (!entries.size) return;
  const halves = await tx
    .select()
    .from(stagedTransactions)
    .where(
      and(
        eq(stagedTransactions.userId, actor.userId),
        eq(stagedTransactions.status, "joined"),
        inArray(stagedTransactions.joinedIntoId, [...entries.keys()]),
      ),
    )
    .orderBy(stagedTransactions.id)
    .for("update");
  const now = new Date();
  const settled = [];
  for (const half of halves) {
    const entryId = entries.get(half.joinedIntoId!) ?? null;
    const [after] = await tx
      .update(stagedTransactions)
      .set({
        ...(entryId === null
          ? { status: "deleted" as const, deletedAt: now }
          : { committedTransactionId: entryId }),
        version: half.version + 1,
        updatedAt: now,
      })
      .where(and(eq(stagedTransactions.userId, actor.userId), eq(stagedTransactions.id, half.id)))
      .returning();
    settled.push({ half, after: after!, operation: entryId === null ? "delete" : "commit" });
  }
  await writeAuditMany(
    tx,
    actor,
    settled.map(({ half, after, operation }) => ({
      entityType: "staged_transaction",
      entityId: half.id,
      operation,
      before: stageView(half),
      after: stageView(after),
    })),
  );
}

type StageCommit = z.infer<typeof commitStageSchema>;

type StageToCommit = {
  row: StagedTransactionRow;
  draft: TransactionDraft;
  canonicalStagedDraft: unknown;
  storedTemplateId: string | undefined;
};

/**
 * A batch of rows ready to post, or a refusal, with nothing written.
 *
 * Under the locks the posting needs, taken here in the order `helpers.ts` asks
 * for, and with this ledger's own records read once beneath them: nothing
 * between here and the last insert of this transaction can change those.
 */
/**
 * What a commit of these rows takes its locks for. A suggestion taken is on no
 * draft yet, and a row filed under it takes the category lock all the same,
 * which has to come before the payee one.
 */
const namedInCommit = (
  rows: readonly { id: string; draft: unknown }[],
  suggestedCategories: StageCommit["suggestedCategories"],
) => [
  ...rows.map((row) => row.draft),
  ...rows.flatMap(({ id }) =>
    suggestedCategories?.[id] ? [{ categoryId: suggestedCategories[id] }] : [],
  ),
];

async function readyToCommit(
  tx: DbTransaction,
  actor: Actor,
  ids: readonly string[],
  {
    expectedVersions,
    suggestedCategories,
  }: Pick<StageCommit, "expectedVersions" | "suggestedCategories">,
  onChecked: () => void = () => {},
): Promise<{ ready: StageToCommit[]; references: LedgerReferences }> {
  const rows = await stagedRowsNamed(tx, actor, ids);
  if (rows.length !== ids.length) throw stagedRowsMissing(ids, rows);
  const references = await referencesForBatch(tx, actor, namedInCommit(rows, suggestedCategories));
  const checked: StageToCommit[] = [];
  for (const row of rows) {
    if (expectedVersions[row.id] !== row.version) {
      throw staleVersion({ id: row.id, currentVersion: row.version });
    }
    const canonicalStagedDraft = await storedStagedDraft(
      tx,
      actor,
      filedAsSuggested(row, suggestedCategories?.[row.id], references),
      references,
    );
    // Validity only. Whether this row duplicates a committed one is asked by
    // `assertNoneRepeats`, once the duplicate lock is held and the answer can
    // be acted on.
    const storedTemplateId = await templateHeldBy(tx, actor, row.draft, references);
    const result = await validateDraft(tx, actor, canonicalStagedDraft, {
      withDuplicate: false,
      references,
      storedTemplateId,
    });
    if (!result.draft || result.issues.length) {
      const about = { id: row.id, issues: result.issues };
      // A row on a frozen account is complete, and what would let it commit is in
      // the refusal's own two sentences rather than in this one.
      if (result.refusal) {
        throw retold(result.refusal, (said) => said, {
          ...(result.refusal.details as object | undefined),
          ...about,
        });
      }
      throw validationError("Every selected row must be complete before it can commit.", about);
    }
    checked.push({ row, draft: result.draft, canonicalStagedDraft, storedTemplateId });
    onChecked();
  }
  // Every id of the commit, which is what the versions are keyed by, so each
  // batch of it reaches the same answer about a category none has made yet.
  const settled = await settleNewCategoryKinds(
    tx,
    actor,
    checked.map(({ draft }) => draft),
    new Set(Object.keys(expectedVersions)),
  );
  const ready = checked.map((entry) => ({ ...entry, draft: settled(entry.draft) }));
  return { ready, references };
}

/**
 * Each key keeps the origin of the row that claimed it beside the row, so two
 * rows a Simple Balance file brought from two separate commits — two coffees on
 * one morning, alike in every field the key reads — are not refused as one
 * entry twice. A row without an origin is compared as it always was
 * (`importOriginsDiffer`).
 */
type ClaimedKeys = Map<string, { id: string; origin: string | null }>;

async function assertNoneRepeats(
  tx: DbTransaction,
  actor: Actor,
  rows: readonly StageToCommit[],
  allowDuplicates: boolean,
  claimed: ClaimedKeys,
  onCompared: () => void = () => {},
) {
  await lockTransactionDuplicateKeys(
    tx,
    actor,
    rows.map(({ draft }) => draft),
  );
  // Asked only when the answer can refuse, for the reason
  // `assertDuplicateAllowed` gives.
  if (allowDuplicates) {
    for (const _ of rows) onCompared();
    return;
  }
  const halves = await joinedHalvesOf(tx, actor, {
    column: "joinedIntoId",
    origins: new Map(rows.map(({ row }) => [row.id, row.importOrigin])),
  });
  for (const { row, draft } of rows) {
    const compared = [{ draft, importOrigin: row.importOrigin }, ...(halves.get(row.id) ?? [])].map(
      (each) => ({ ...each, ...duplicateClaims(each.draft) }),
    );
    for (const { draft: money, importOrigin, repeats } of compared) {
      const duplicateOfId = await findDuplicate(tx, actor, money, undefined, importOrigin);
      if (duplicateOfId) {
        throw duplicate("A selected staged transaction matches a committed transaction", {
          id: row.id,
          duplicateOfId,
        });
      }
      const duplicateOfStagedId = repeats
        .map((key) => ({ key, seen: claimed.get(key) }))
        .find(
          ({ key, seen }) =>
            seen !== undefined &&
            !importOriginsDiffer(seen.origin, originBehind(money, key, importOrigin)),
        )?.seen?.id;
      if (duplicateOfStagedId) {
        throw duplicate("Two selected staged transactions appear to be duplicates", {
          id: row.id,
          duplicateOfStagedId,
        });
      }
    }
    // Claimed only once all of it has been compared, since a transfer's halves
    // would otherwise be found repeating the transfer.
    for (const { draft: money, claims, importOrigin } of compared) {
      for (const key of claims) {
        if (claimed.has(key)) continue;
        claimed.set(key, { id: row.id, origin: originBehind(money, key, importOrigin) });
      }
    }
    onCompared();
  }
}

/**
 * The two refusals only the write itself could otherwise raise, found before
 * the first batch: a split whose new categories, made as it is posted, would
 * leave it both income and spending, and an entry another path has already put
 * in the books.
 */
async function assertNoneRefusedAsPosted(
  tx: DbTransaction,
  actor: Actor,
  rows: readonly StageToCommit[],
  kindsNamed: (draft: TransactionDraft) => CategoryKind[],
) {
  for (const { draft } of rows) {
    if (draft.type === "transfer") continue;
    const side = resolveEntrySide(draft.type, kindsNamed(draft));
    if (!side.ok) throw validationError(side.message);
  }
  const origins = rows.flatMap(({ row }) => (row.importOrigin ? [row.importOrigin] : []));
  if (!origins.length) return;
  const [here] = await tx
    .select({ origin: transactions.importOrigin })
    .from(transactions)
    .where(and(eq(transactions.userId, actor.userId), inArray(transactions.importOrigin, origins)))
    .limit(1);
  if (here) {
    throw alreadyInLedger(rows.find(({ row }) => row.importOrigin === here.origin)!.row.id);
  }
}

const alreadyInLedger = (id: string) =>
  conflict("This entry is already in the ledger, so it was not committed again.", { id });

async function commitBatch(
  tx: DbTransaction,
  actor: Actor,
  { ready, references }: { ready: readonly StageToCommit[]; references: LedgerReferences },
  allowDuplicates: boolean,
  onPosted: () => void,
) {
  const committed: { stagedId: string; transactionId: string }[] = [];
  for (const { row, draft, canonicalStagedDraft, storedTemplateId } of ready) {
    // The row's origin goes onto the entry it becomes, which is what lets
    // the next import of the same file recognize the entry as already here
    // once the row that carried it is gone from the queue.
    const transaction = await createTransactionWithinTx(
      tx,
      actor,
      draft,
      "create_from_stage",
      allowDuplicates,
      { references, importOrigin: row.importOrigin, storedTemplateId },
    ).catch((error: unknown) => {
      // The entry's unique origin index refusing it: another path put the
      // same entry in the books first. Rare under the locks — an import
      // skips an origin already here before staging it — so the index is the
      // guarantee rather than the mechanism, and its refusal is said as what
      // it means rather than as a bare constraint name. Matched by prefix,
      // because a Citus cluster names each shard's copy with a suffix.
      if (isUniqueViolation(error, "transaction_user_import_origin_unique")) {
        throw alreadyInLedger(row.id);
      }
      throw error;
    });
    const [updated] = await tx
      .update(stagedTransactions)
      .set({
        draft: canonicalStagedDraft,
        status: "committed",
        committedTransactionId: transaction.id,
        version: row.version + 1,
        updatedAt: new Date(),
      })
      .where(
        and(
          eq(stagedTransactions.id, row.id),
          eq(stagedTransactions.userId, actor.userId),
          eq(stagedTransactions.version, row.version),
          eq(stagedTransactions.status, "staged"),
        ),
      )
      .returning();
    if (!updated) throw staleVersion({ id: row.id });
    await writeAudit(tx, actor, {
      entityType: "staged_transaction",
      entityId: row.id,
      operation: "commit",
      before: stageView(row),
      after: stageView(updated),
    });
    committed.push({ stagedId: row.id, transactionId: transaction.id });
    onPosted();
  }
  await settleJoinedHalves(
    tx,
    actor,
    new Map(committed.map(({ stagedId, transactionId }) => [stagedId, transactionId])),
  );
  return committed;
}

export async function commitStages(
  actor: Actor,
  input: unknown,
  options: { onProgress?: (event: ProgressEvent) => void } = {},
) {
  const parsed = commitStageSchema.parse(input);
  // Deliberately not awaited and deliberately unable to fail: it writes three
  // numbers into an object the transport is watching, and returns. Anything
  // that touched a socket here would put a slow reader inside the transaction,
  // where it could hold the connection open or roll the commit back — and a
  // person who closed their laptop must not be able to undo somebody's books.
  const report = options.onProgress ?? (() => {});
  // Before the transaction, because this asks nothing of the database: it is a
  // request that contradicts itself, and it should not cost a connection or an
  // advisory lock to say so.
  requireExpectedVersionForEach(parsed);
  const { allowDuplicates, expectedVersions, suggestedCategories } = parsed;
  const selected = new Set(parsed.stagedIds);
  const unselected = Object.keys(suggestedCategories ?? {}).find((id) => !selected.has(id));
  if (unselected) {
    throw validationError("A category was sent for a row that is not among those to commit.", {
      field: "suggestedCategories",
      id: unselected,
    });
  }
  const rows = inIdOrder(parsed.stagedIds);
  const total = rows.length;
  const counting = (phase: ProgressEvent["phase"]) => {
    let done = 0;
    return () => report({ phase, done: (done += 1), total });
  };

  /**
   * Every row checked and none written, each check over the whole selection
   * before the next begins, so what is refused is what one transaction over all
   * of it would have refused.
   */
  const checkAll = async (read: Reading) => {
    const onChecked = counting("validating");
    const onCompared = counting("duplicates");
    await read((tx) =>
      assertSelectionAsRead(
        tx,
        actor,
        rows.map((row) => row.id),
        expectedVersions,
      ),
    );
    const checked: StageToCommit[][] = [];
    for (const chunk of chunksOf(rows)) {
      const ids = chunk.map((row) => row.id);
      const { ready } = await read((tx) => readyToCommit(tx, actor, ids, parsed, onChecked));
      checked.push(ready);
    }
    const claimed: ClaimedKeys = new Map();
    const kindsNamed = await read((tx) => categoryKindsNamed(tx, actor));
    for (const ready of checked) {
      await read(async (tx) => {
        await assertNoneRepeats(tx, actor, ready, allowDuplicates, claimed, onCompared);
        await assertNoneRefusedAsPosted(tx, actor, ready, kindsNamed);
      });
    }
    return checked.flat();
  };

  if (parsed.dryRun) {
    return rehearse(total, async (read) => {
      const checked = await checkAll(read);
      // As they are now, not as they were when somebody listed them: a row
      // committed since is one more entry its payee was filed under.
      const suggested = await read((tx) =>
        suggestCategories(
          tx,
          actor,
          checked.flatMap(({ row }) => (suggestedCategories?.[row.id] ? [] : [row])),
        ),
      );
      return {
        valid: true,
        count: checked.length,
        items: checked.map(({ row, draft }) => {
          const suggestedCategory = suggested.get(row.id);
          return { stagedId: row.id, draft, ...(suggestedCategory && { suggestedCategory }) };
        }),
        ...(await read((tx) =>
          agreedAccountWarnings(tx, actor, { drafts: checked.map(({ draft }) => draft) }),
        )),
      };
    });
  }

  const { answer } = await inBatches(
    {
      actor,
      operation: "stage.commit",
      key: parsed.idempotencyKey,
      payload: {
        stagedIds: parsed.stagedIds,
        expectedVersions,
        allowDuplicates,
        // Only where there are any, so that a commit an earlier release left
        // part-way is still the same request when it is sent again.
        ...(suggestedCategories ? { suggestedCategories } : {}),
        dryRun: false,
      },
      rows: total,
      unfinished: (written) => ({
        message: `${written.toLocaleString("en-US")} of ${total.toLocaleString("en-US")} rows were committed before that and are in the books. Commit the rest again to finish.`,
        forAgent: `${written} of ${total} rows were committed before that and are in the books. Send the same call again, with the same idempotencyKey, to finish the rest: none is written twice.`,
      }),
    },
    async (batches) => {
      await batches.plan(async (read) => {
        if (batches.divided) await checkAll(read);
      });
      const onChecked = batches.divided ? undefined : counting("validating");
      const onCompared = batches.divided ? undefined : counting("duplicates");
      const onPosted = counting("posting");
      const committed = await writeRows(
        batches,
        rows,
        async (tx, batch) => {
          const ids = batch.map((row) => row.id);
          const checked = await readyToCommit(tx, actor, ids, parsed, onChecked);
          await assertNoneRepeats(tx, actor, checked.ready, allowDuplicates, new Map(), onCompared);
          return commitBatch(tx, actor, checked, allowDuplicates, onPosted);
        },
        {
          rows: "rows",
          done: "committed",
          agent: "Call list_staged_transactions to read them again.",
          // The queue's whole point is that rows wait here until somebody says
          // so, so the number worth watching is how many made it out. Both
          // counters, because a commit is the answer to two questions: how many
          // rows left the queue, and how many the books gained. Every CSV
          // import and accepted recurrence reaches the ledger this way.
          counted: (done) => {
            stagedRowsCommitted.inc(done.length);
            ledgerWrites.inc({ operation: "create" }, done.length);
          },
        },
        async (tx, batch) => {
          const waiting = await stagedRowsNamed(
            tx,
            actor,
            batch.map((row) => row.id),
          );
          await lockStagedDraftReferences(tx, actor, namedInCommit(waiting, suggestedCategories));
        },
      );
      // Written in id order, for the lock order above, and answered in the order
      // the request named the rows, which is the order this reply always had.
      const requested = new Map(parsed.stagedIds.map((stagedId, index) => [stagedId, index]));
      committed.sort((a, b) => requested.get(a.stagedId)! - requested.get(b.stagedId)!);
      const ids = committed.map((row) => row.transactionId);
      return {
        committed,
        ...(await batches.read((tx) => agreedAccountWarnings(tx, actor, { ids }))),
      };
    },
  );
  return answer;
}

function stageSelectionSummary(
  rows: readonly (typeof stagedTransactions.$inferSelect)[],
  alike: ReadonlySet<string>,
) {
  let invalidCount = 0;
  let duplicateCount = 0;
  let transferCount = 0;
  let splitCount = 0;
  for (const row of rows) {
    if ((row.validationIssues as unknown[]).length) invalidCount += 1;
    if (alike.has(row.id)) duplicateCount += 1;
    const draft = row.draft as { type?: unknown; legs?: unknown };
    if (draft.type === "transfer") transferCount += 1;
    if (Array.isArray(draft.legs) && draft.legs.length) splitCount += 1;
  }
  return { invalidCount, duplicateCount, transferCount, splitCount };
}

async function selectStageFilterRows(
  runner: DbTransaction | Database,
  actor: Actor,
  request: { filter: StageFilterQuery; excludedIds: string[] },
  { frozen }: AccountFreeze,
) {
  const conditions = stageFilterConditions(actor, request.filter, [...frozen.keys()]);
  if (request.excludedIds.length) {
    conditions.push(notInArray(stagedTransactions.id, request.excludedIds));
  }
  const rows = await runner
    .select()
    .from(stagedTransactions)
    .where(and(...conditions))
    .orderBy(stagedTransactions.id)
    // One past the cap, so an oversized queue is refused by PostgreSQL rather
    // than after every row has been read.
    .limit(MAX_BULK_SELECTION_ENTRIES + 1);
  if (rows.length > MAX_BULK_SELECTION_ENTRIES) {
    throw validationError(exceedsBulkSelectionCap("staged rows"), {
      field: "filter",
      limit: MAX_BULK_SELECTION_ENTRIES,
    });
  }
  return rows;
}

/**
 * The count and fingerprint the browser sends back with a filter selection, so
 * the server can tell whether it is about to change the set it was shown.
 */
export async function previewBulkStageSelection(actor: Actor, input: unknown) {
  const parsed = bulkStageFilterSelectionRequestSchema.parse(input);
  const freeze = await readAccountFreeze(actor);
  const rows = await selectStageFilterRows(getDb(), actor, parsed, freeze);
  const marked = await getDb().execute<{ id: string }>(possibleDuplicateIds(actor.userId));
  return bulkStageSelectionSnapshotSchema.parse({
    count: rows.length,
    fingerprint: selectionFingerprint(rows),
    ...stageSelectionSummary(
      rows.map((row) => withFreeze(freeze, row)),
      new Set(marked.rows.map(({ id }) => id)),
    ),
  });
}

/** Apply one patch to one draft, leaving anything it does not mention alone. */
function patchedStageDraft(draft: Record<string, unknown>, patch: BulkStagePatch) {
  // The same refusal committed rows get, for the same reason: a split already
  // says which categories the money went to, and the direction of the entry is
  // what every leg's category was checked against. Setting either in bulk would
  // have to flatten the split to mean anything, which nothing here asked for.
  const isSplit = Array.isArray(draft.legs) && draft.legs.length > 0;
  if (isSplit && (patch.categoryId !== undefined || patch.type !== undefined)) {
    throw validationError("Bulk category and type changes cannot include split transactions", {
      fields: ["categoryId", "type"],
    });
  }

  const next: Record<string, unknown> = { ...patchTags(draft, patch) };
  if (patch.date !== undefined) next.date = patch.date;
  if (patch.payee !== undefined) next.payee = patch.payee;
  // A transfer has no category and its form shows none, so one set here would
  // be neither seen nor taken off. The rest of the selection still gets it.
  if (patch.categoryId === null || (patch.categoryId && draft.type !== "transfer")) {
    if ((draft.categoryId ?? null) !== patch.categoryId) next.categoryId = patch.categoryId;
    // The name a row carried was the other way of saying which category, and an
    // id beats it. Kept under a cleared id, it brought back at commit the very
    // category somebody had just cleared. Only where there was one: written onto
    // a row that had neither, two nulls read as a change and bumped the version
    // of a row already on the category it was given.
    if (draft.categoryName != null) next.categoryName = null;
    if (draft.categoryKind != null) next.categoryKind = null;
  }
  if (patch.description !== undefined) next.description = patch.description;
  if (patch.notes !== undefined) next.notes = patch.notes;

  // Type and account move together, because which account field a draft carries
  // is decided by its type. A transfer has two sides and no single account to
  // move, so both are refused for one rather than guessed at.
  const currentType = patch.type ?? (next.type as string | undefined);
  if (patch.type !== undefined) next.type = patch.type;
  if (patch.accountId !== undefined) {
    if (currentType === "deposit") {
      next.toAccountId = patch.accountId;
      delete next.fromAccountId;
    } else if (currentType === "withdrawal") {
      next.fromAccountId = patch.accountId;
      delete next.toAccountId;
    }
  } else if (patch.type !== undefined) {
    // Changed type with no new account: carry the account it already had over
    // to the side the new type reads, so the row does not silently lose it.
    if (patch.type === "deposit" && next.fromAccountId !== undefined) {
      next.toAccountId = next.fromAccountId;
      delete next.fromAccountId;
    }
    if (patch.type === "withdrawal" && next.toAccountId !== undefined) {
      next.fromAccountId = next.toAccountId;
      delete next.toAccountId;
    }
  }
  return next;
}

/**
 * The two things a mass edit of the books refuses, refused in the queue as well.
 *
 * A category or a direction that would make rows into refunds, and an account in
 * another currency than the one a row is in, which leaves the number and changes
 * what it is a number of. Neither puts an issue on the row, so the queue wrote
 * both and committed them, and a hundred dollars went into the books as a
 * hundred euros. A row that names no account yet has no currency to keep.
 */
async function assertEditKeepsMeaning(
  tx: DbTransaction,
  actor: Actor,
  rows: readonly StagedTransactionRow[],
  patch: BulkStagePatch,
) {
  const kinds = await categoryKindsHere(tx, actor);
  assertNoneBecomeRefunds(
    rows.flatMap((row) => {
      const draft = patchedStageDraft(row.draft as Record<string, unknown>, patch);
      const { type, categoryId, categoryName, categoryKind } = draft;
      if (type !== "deposit" && type !== "withdrawal") return [];
      // A name nothing here has yet, with nobody's answer about it, is made to
      // suit the rows and so runs against none of them.
      const kind =
        typeof categoryId === "string"
          ? kinds.byId.get(categoryId)
          : typeof categoryName === "string"
            ? (kinds.byName.get(normalizeHumanName(categoryName)) ?? (categoryKind as CategoryKind))
            : undefined;
      return [{ type, kinds: kind ? [kind] : [] }];
    }),
    patch,
    "staged rows",
  );

  if (patch.accountId === undefined) return;
  const { accounts } = await loadLedgerReferences(tx, actor);
  const target = accounts.get(patch.accountId);
  // An account that is not here at all is an issue on each row, as it is on one.
  if (!target) return;
  const moved = rows.flatMap((row) => {
    const { fromAccountId, toAccountId } = row.draft as Record<string, unknown>;
    const held = [fromAccountId, toAccountId]
      .map((id) => (typeof id === "string" ? accounts.get(id) : undefined))
      .find((account) => account !== undefined);
    return held && held.currency !== target.currency ? [{ id: row.id, held }] : [];
  });
  if (moved.length) {
    throw validationError(
      `${moved.length} of these staged rows ${moved.length === 1 ? "is" : "are"} in ${moved[0]!.held.currency}, and that account is in ${target.currency}. Choose an account in the same currency, or change those rows one at a time.`,
      {
        fields: ["accountId"],
        transactionIds: moved.map(({ id }) => id),
        movedCount: moved.length,
        previousCurrency: moved[0]!.held.currency,
        targetCurrency: target.currency,
      },
    );
  }
}

type StagedEditRow = { id: string; version: number };

/**
 * The rows a staged mass edit covers, held to what the caller was shown, and
 * every refusal the whole selection can meet. A staged row is a draft, so once
 * these pass nothing about one refuses it: what is wrong with it is recorded on
 * it, which is what the queue is for.
 */
async function selectStagesToEdit(
  tx: DbTransaction,
  actor: Actor,
  { selection, patch }: z.infer<typeof bulkStageEditSchema>,
): Promise<StagedEditRow[]> {
  let rows: StagedTransactionRow[];
  if (selection.mode === "ids") {
    const ids = selection.items.map((item) => item.id);
    rows = await stagedRowsNamed(tx, actor, ids);
    assertRowsAsRead(
      ids,
      Object.fromEntries(selection.items.map((item) => [item.id, item.expectedVersion])),
      rows,
    );
  } else {
    rows = await selectStageFilterRows(tx, actor, selection, await accountFreeze(tx, actor));
    const fingerprint = selectionFingerprint(rows);
    if (rows.length !== selection.expectedCount || fingerprint !== selection.expectedFingerprint) {
      throw staleVersion({
        expectedCount: selection.expectedCount,
        currentCount: rows.length,
        expectedFingerprint: selection.expectedFingerprint,
        currentFingerprint: fingerprint,
      });
    }
  }

  // Which account field a draft carries is decided by its type, so a row whose
  // type gives no answer is refused rather than silently skipped: quietly
  // leaving one out would report a number of rows changed that does not match
  // what was selected.
  const draftType = (row: StagedTransactionRow) => (row.draft as { type?: unknown }).type;
  if (patch.accountId !== undefined || patch.type !== undefined) {
    // A transfer has two accounts and no single one to move, and no answer for
    // which of them survives becoming a one-sided type.
    const transfers = rows.filter((row) => draftType(row) === "transfer");
    if (transfers.length) {
      throw validationError(
        "Account and type cannot be changed on a transfer. Deselect the transfers in this selection, or change only the fields they share.",
        { transferIds: transfers.map((row) => row.id) },
      );
    }
  }
  if (patch.accountId !== undefined && patch.type === undefined) {
    // A row the parser could not read may carry no type at all, and there is
    // no side to write an account to until it has one.
    const untyped = rows.filter(
      (row) => draftType(row) !== "deposit" && draftType(row) !== "withdrawal",
    );
    if (untyped.length) {
      throw validationError(
        "Some of these rows do not say whether money came in or went out, so an account cannot be set on them. Set the type in the same edit.",
        { untypedIds: untyped.map((row) => row.id) },
      );
    }
  }
  if (patchesTags(patch)) knownTagPatch(patch, await loadTags(tx, actor));
  // For its refusal of a split, which reads the draft and nothing else.
  for (const row of rows) patchedStageDraft(row.draft as Record<string, unknown>, patch);
  if (patch.accountId !== undefined || patch.categoryId || patch.type !== undefined) {
    await assertEditKeepsMeaning(tx, actor, rows, patch);
  }
  return rows.map(({ id, version }) => ({ id, version }));
}

/** What an edit of these rows takes its locks for: their stored drafts too, for the reason `updateStage` gives. */
const namedInEdit = (rows: readonly { draft: unknown }[], patch: BulkStagePatch) =>
  rows.flatMap(({ draft }) => [patchedStageDraft(draft as Record<string, unknown>, patch), draft]);

/** What one batch of the edit would write, or with `write` is about to. */
async function planStageEdits(
  tx: DbTransaction,
  actor: Actor,
  refs: readonly StagedEditRow[],
  patch: BulkStagePatch,
  write: boolean,
) {
  const ids = refs.map((ref) => ref.id);
  const versions = Object.fromEntries(refs.map((ref) => [ref.id, ref.version]));

  // Read WITHOUT row locks first. The advisory namespace locks have to come
  // before any FOR UPDATE, because every other staged path — createStage,
  // updateStage, commitStages — takes the namespaces first and rows second,
  // and this function taking them in the other order was half of an ABBA
  // deadlock: it held a row and waited on the payee namespace while an
  // updateStage held the namespace and waited on the row.
  let rows = await stagedRowsNamed(tx, actor, ids);
  assertRowsAsRead(ids, versions, rows);
  await lockStagedDraftReferences(tx, actor, namedInEdit(rows, patch));
  if (write) {
    // Now the rows, under the locks, and held to their versions again: one
    // edited between the read and here is stale, not a row to silently edit on
    // top of.
    rows = await stagedRowsNamed(tx, actor, ids).for("update");
    assertRowsAsRead(ids, versions, rows);
  }
  const references = await loadLedgerReferences(tx, actor);
  // A tag nobody has made stays a name, because a waiting row makes nothing.
  // One a row has by a name that is a tag now is found first, or taking that
  // tag off would leave the name on the row to make it again.
  const known = knownTagPatch(patch, references.tags, write);
  const planned = [];
  for (const row of rows) {
    const held = withTagsFound(row.draft as Record<string, unknown>, references.tags);
    const draft = await storedStagedDraft(tx, actor, patchedStageDraft(held, known), references);
    const { issues, duplicateOfId, duplicateKey } = await validateDraft(tx, actor, draft, {
      references,
      importOrigin: row.importOrigin,
      keepsWaiting: true,
      storedTemplateId: await templateHeldBy(tx, actor, row.draft, references),
    });
    planned.push({
      row,
      draft,
      issues,
      issuesNow: withFreeze(references.freeze, { ...row, draft, validationIssues: issues })
        .validationIssues as ValidationIssue[],
      duplicateOfId,
      duplicateKey,
      // A row the patch leaves as it was, issues and all, is not written: the
      // same rule a single unchanged save follows, for the same reason.
      changes: !sameStagedRow(row, {
        draft,
        validationIssues: issues,
        duplicateOfId,
        duplicateKey,
      }),
    });
  }
  return planned;
}

type PlannedStageEdit = Awaited<ReturnType<typeof planStageEdits>>[number];

const stageEditItem = (entry: PlannedStageEdit, written: boolean) => ({
  id: entry.row.id,
  version: entry.row.version + (written && entry.changes ? 1 : 0),
  issueCount: entry.issuesNow.length,
  possiblyDuplicate: entry.duplicateOfId !== null,
  changed: entry.changes,
});

function stageEditResult(
  edited: readonly ReturnType<typeof stageEditItem>[],
  dryRun: boolean,
): BulkStageEditResult {
  const invalidCount = edited.filter((entry) => entry.issueCount > 0).length;
  return {
    dryRun,
    updatedCount: edited.filter((entry) => entry.changed).length,
    validCount: edited.length - invalidCount,
    invalidCount,
    items: edited.map(({ changed: _changed, ...item }) => item),
  };
}

async function writeStageEdits(
  tx: DbTransaction,
  actor: Actor,
  planned: readonly PlannedStageEdit[],
  mayEditLedgerRecords: boolean,
) {
  const changing = planned.filter((entry) => entry.changes);
  if (changing.length) {
    const patches = sql.join(
      changing.map(
        (entry) =>
          sql`(${entry.row.id}::uuid, ${JSON.stringify(entry.draft)}::jsonb, ${JSON.stringify(entry.issues)}::jsonb, ${entry.duplicateOfId}::uuid, ${entry.duplicateKey}::text, ${entry.row.version}::integer)`,
      ),
      sql`, `,
    );
    // Returned rather than assumed, so an audit record says what actually landed.
    const written = await tx
      .update(stagedTransactions)
      .set({
        draft: sql`patched.draft`,
        validationIssues: sql`patched.validation_issues`,
        duplicateOfId: sql`patched.duplicate_of_id`,
        duplicateKey: sql`patched.duplicate_key`,
        version: sql`${stagedTransactions.version} + 1`,
        updatedAt: new Date(),
      })
      .from(
        sql`(values ${patches}) as patched (id, draft, validation_issues, duplicate_of_id, duplicate_key, expected_version)`,
      )
      .where(
        and(
          eq(stagedTransactions.id, sql`patched.id`),
          eq(stagedTransactions.userId, actor.userId),
          eq(stagedTransactions.version, sql`patched.expected_version`),
          eq(stagedTransactions.status, "staged"),
        ),
      )
      .returning(getTableColumns(stagedTransactions));
    // Every row was locked `for update` above, so a short write means one of
    // them stopped matching between the read and the write.
    if (written.length !== changing.length) {
      throw staleVersion({ expectedCount: changing.length, currentCount: written.length });
    }
    const before = new Map(changing.map((entry) => [entry.row.id, entry.row]));
    await writeAuditMany(
      tx,
      actor,
      written.map((row) => ({
        entityType: "staged_transaction",
        entityId: row.id,
        operation: "bulk_edit",
        before: stageView(before.get(row.id)!),
        after: stageView(row),
      })),
    );
  }
  // The same rule the single-row edit applies, which this path did not:
  // recategorizing the last row off a category clears the category behind it,
  // and doing the identical edit to a hundred rows in one request left it
  // standing. Gated the same way too — a queue token proposes and never
  // decides, and removing one of the ledger's own records is a decision.
  if (mayEditLedgerRecords) {
    await pruneOrphanedCategories(
      tx,
      actor,
      planned.flatMap((entry) => draftCategoriesReleasedBy(entry.row.draft, entry.draft)),
    );
    await pruneOrphanedTags(
      tx,
      actor,
      planned.flatMap((entry) => tagsReleasedBy(entry.row.draft, entry.draft)),
    );
  }
  return planned.map((entry) => stageEditItem(entry, true));
}

/**
 * Changing many staged rows at once.
 *
 * The safety model is the committed one, because a person selecting rows should
 * not have to learn two of them: a list of ids each carrying the version it was
 * read at, or "everything matching this view" carrying a count and a
 * fingerprint of the exact id:version set. Either way a selection that moved
 * underneath makes the whole request stale rather than quietly taking a value
 * somebody never saw.
 *
 * What differs from the committed version is what happens after the selection
 * is settled, and it is simpler: a staged row is a draft, so nothing here posts,
 * reverses, or touches a balance. The patch is written into the draft, the payee
 * is canonicalized the way a single edit does it, and the row is validated
 * again so the queue's own verdict on it is current. A patch that turns an
 * invalid row valid is the ordinary reason to do this at all.
 */
export async function bulkEditStages(
  actor: Actor,
  input: unknown,
  options: { mayEditLedgerRecords?: boolean } = {},
) {
  const parsed = bulkStageEditSchema.parse(input);
  const { selection, patch } = parsed;
  // Sorted before hashing, exactly as the committed twin normalizes its own:
  // a retry that lists the same rows in another order is the same request,
  // and refusing it as a conflict tells a caller its edit did not happen
  // about one that did.
  const idempotencySelection =
    selection.mode === "ids"
      ? {
          mode: selection.mode,
          items: [...selection.items].sort((left, right) => left.id.localeCompare(right.id)),
        }
      : { ...selection, excludedIds: [...selection.excludedIds].sort() };
  const total = selection.mode === "ids" ? selection.items.length : selection.expectedCount;

  if (parsed.dryRun) {
    return rehearse(total, async (read) => {
      const refs = await read((tx) => selectStagesToEdit(tx, actor, parsed));
      const edited = [];
      for (const chunk of chunksOf(refs)) {
        const planned = await read((tx) => planStageEdits(tx, actor, chunk, patch, false));
        edited.push(...planned.map((entry) => stageEditItem(entry, false)));
      }
      return stageEditResult(edited, true);
    });
  }

  const { answer } = await inBatches(
    {
      actor,
      operation: "stage.bulkEdit",
      key: parsed.idempotencyKey,
      payload: { selection: idempotencySelection, patch },
      rows: total,
      unfinished: (written) => ({
        message: `${written.toLocaleString("en-US")} of ${total.toLocaleString("en-US")} staged rows were changed before that. Apply the same change again to finish.`,
        forAgent: `${written} of ${total} staged rows were changed before that. Send the same call again, with the same idempotencyKey, to finish the rest.`,
      }),
    },
    async (batches) => {
      const refs = await batches.plan((read) =>
        read((tx) => selectStagesToEdit(tx, actor, parsed)),
      );
      const edited = await writeRows(
        batches,
        refs,
        async (tx, batch) =>
          writeStageEdits(
            tx,
            actor,
            await planStageEdits(tx, actor, batch, patch, true),
            options.mayEditLedgerRecords !== false,
          ),
        {
          rows: "staged rows",
          done: "changed",
          agent: "Call list_staged_transactions to read them again.",
        },
        async (tx, batch) => {
          const waiting = await stagedRowsNamed(
            tx,
            actor,
            batch.map((row) => row.id),
          );
          // One that changed is refused in its turn. Asked of here, a row that is
          // a split by now would refuse the rest of the batch with it.
          const versions = new Map(batch.map(({ id, version }) => [id, version]));
          const unchanged = waiting.filter((row) => row.version === versions.get(row.id));
          await lockStagedDraftReferences(tx, actor, namedInEdit(unchanged, patch));
        },
      );
      return stageEditResult(edited, false);
    },
  );
  return answer;
}
