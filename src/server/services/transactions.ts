import { Decimal } from "decimal.js";
import {
  and,
  count,
  eq,
  getTableColumns,
  ilike,
  inArray,
  isNotNull,
  isNull,
  lte,
  ne,
  notInArray,
  or,
  sql,
  type SQL,
} from "drizzle-orm";
import type {
  Actor,
  BulkTransactionEditInput,
  BulkTransactionEditResult,
  BulkTransactionFilter,
  BulkTransactionPatch,
  BulkTransactionSelectionSnapshot,
  CategoryKind,
  SystemAccountKind,
  PaginatedPage,
  TransactionDraft,
  SortDirection,
  TransactionSortField,
} from "../../shared/domain.js";
import {
  bulkTransactionFilterSelectionRequestSchema,
  bulkTransactionEditResultSchema,
  bulkTransactionDeleteSchema,
  bulkTransactionEditSchema,
  bulkTransactionSelectionSnapshotSchema,
  decimalStringSchema,
  isoDateSchema,
  listQuerySchema,
  MAX_BULK_SELECTION_ENTRIES,
  MAX_ENTRY_TAGS,
  onlyMovesMoney,
  PART_NAMES_OWN_ACCOUNT,
  partInAnotherCurrency,
  positiveDecimalStringSchema,
  reversesEntry,
  transactionDraftSchema,
  transactionUpdateSchema,
  type EntryType,
  type TransactionType,
} from "../../shared/domain.js";
import {
  categorySide,
  otherHalfKinds,
  resolveOtherHalf,
  type OtherHalfKind,
} from "../../shared/adjustment.js";
import { importOriginsDiffer } from "../../shared/ledger-file-import.js";
import { getDb, type Database, type DbTransaction, withTransaction } from "../db/client.js";
import {
  auditEvents,
  categories,
  ledgerAccounts,
  postings,
  stagedTransactions,
  tags,
  transactionLegs,
  transactionTemplates,
  transactions,
  type CategoryRow,
  type TransactionLegRow,
  type TransactionRow,
} from "../db/schema.js";
import { conflict, duplicate, notFound, staleVersion, validationError } from "./errors.js";
import { collectionFingerprint, decodeCursor, encodeCursor } from "./cursor.js";
import {
  assertRangeInOrder,
  type Executor,
  auditedRow,
  canonicalDecimal,
  decimal,
  exceedsBulkSelectionCap,
  getIdempotent,
  likePattern,
  countAfterCommit,
  lockAccountReferences,
  lockCategoryNamespace,
  lockIdempotencyKey,
  lockPayeeNamespace,
  lockTransactionDuplicates,
  patchChangesNothing,
  sameStoredValue,
  selectionFingerprint,
  serializeRow,
  setIdempotent,
  writeAudit,
  writeAuditMany,
} from "./helpers.js";
import { type SortPlan, keysetAfter, ordered } from "./sorting.js";
import {
  type AccountFreeze,
  accountFreeze,
  NOTHING_FROZEN,
  assertAccountsWritable,
  readAccountFreeze,
  ensureSystemAccount,
  findSystemAccount,
  postClosingBalance,
} from "./accounts.js";
import type { EntryCountedIn } from "../../shared/reconciliation.js";
import {
  accountDatesOf,
  agreedAccountWarnings,
  agreedBalanceWarnings,
  countedInOf,
} from "./agreed-balances.js";
import { chunksOf, inBatches, type Reading, rehearse, writeRows } from "./batches.js";
import { pruneOrphanedCategories, resolveDraftCategory } from "./categories.js";
import { normalizeHumanName } from "../../shared/names.js";
import { isPayee } from "./payee-sql.js";
import { resolveCanonicalPayee } from "./payees.js";
import { ledgerWrites } from "../metrics.js";
import { draftAmount, EXTERNAL_KEY } from "./staged-sql.js";
import {
  assertTagsHere,
  loadTags,
  namesATag,
  patchesTags,
  patchTags,
  pruneOrphanedTags,
  resolveDraftTags,
  settleTagPatch,
  tagIdsIn,
  type TagsHere,
  tagsReleasedBy,
} from "./tags.js";
import {
  auditedTransaction,
  entriesWithPartsIn,
  hasPartOn,
  heldAccountIds,
  legsByTransaction,
  partAccountIds,
  partLines,
  partMoved,
  type PartLine,
} from "./transaction-legs.js";

/**
 * A leg as it should end up, before it has a row. `id` names an existing leg;
 * without one this is a new leg.
 */
type LegSeed = {
  id?: string;
  categoryId: string | null;
  accountId: string | null;
  externalId: string | null;
  amount: string;
  note: string | null;
  tagIds: string[] | null;
};

/**
 * A posting before it is filed, naming its leg by position rather than by id.
 *
 * Positions rather than ids because buildPreparedTransaction is pure: staged
 * validation runs it for every queued row, so it must not mint identifiers or
 * touch the database. The caller turns the index into a leg id once the legs
 * have rows.
 */
type PreparedPosting = Omit<typeof postings.$inferInsert, "legId"> & {
  legIndex: number | null;
};

type PreparedTransaction = {
  transaction: typeof transactions.$inferInsert;
  postings: PreparedPosting[];
  legs: LegSeed[];
};

type PostingAccount = {
  id: string;
  currency: string;
  /** What somebody calls it, for a refusal that has to say which one is in the way. */
  name?: string;
};

export type TransactionView = ReturnType<typeof transactionView>;
type WrittenTransaction = TransactionView & { warnings?: string[] };

type AccountLabel = { id: string; name: string; currency: string };
type CategoryLabel = { id: string; name: string; kind: string };
type TagLabel = { id: string; name: string };

/** Tags in the order they were typed, each spelled out. */
const tagLabels = (ids: readonly string[] | null, named: ReadonlyMap<string, TagLabel>) =>
  (ids ?? []).flatMap((id) => named.get(id) ?? []);

/**
 * One leg as a reader sees it: the id it has to send back to keep editing that
 * same leg, and the category or the account spelled out rather than referenced.
 */
function legView(
  leg: TransactionLegRow,
  category: CategoryLabel | null,
  account: AccountLabel | null,
  tags: TagLabel[],
) {
  return {
    id: leg.id,
    categoryId: leg.categoryId,
    category,
    accountId: leg.accountId,
    account,
    externalId: leg.externalId,
    amount: canonicalDecimal(leg.amount),
    note: leg.note,
    tags,
  };
}

export type TransactionLegView = ReturnType<typeof legView>;

function transactionView(
  row: TransactionRow,
  sourceAccount?: AccountLabel | null,
  destinationAccount?: AccountLabel | null,
  category?: CategoryLabel | null,
  legs: TransactionLegView[] = [],
  joinId: string | null = null,
  tags: TagLabel[] = [],
  countedIn?: EntryCountedIn[],
) {
  // An origin is how a ledger recognizes an entry it was handed in a Simple
  // Balance file. No form or tool can act on it, so it is not part of what an
  // entry looks like to anybody, and a field published by accident is one a
  // later release could only take away behind a deprecation.
  const { importOrigin: _importOrigin, tagIds: _tagIds, links, ...shown } = row;
  return {
    ...serializeRow(shown),
    sourceAmount: row.sourceAmount ? canonicalDecimal(row.sourceAmount) : null,
    destinationAmount: row.destinationAmount ? canonicalDecimal(row.destinationAmount) : null,
    effectiveRate: row.effectiveRate ? canonicalDecimal(row.effectiveRate) : null,
    sourceAccount: sourceAccount ?? null,
    destinationAccount: destinationAccount ?? null,
    category: category ?? null,
    tags,
    links: links ?? [],
    legs,
    joinId,
    ...(countedIn ? { countedIn } : {}),
  };
}

/**
 * The legs of each transaction, labeled, with the zeroed ones left out.
 *
 * A leg worth nothing is no longer part of the split; its row survives only
 * because the postings that name it are append-only, and showing it would mean
 * showing a share of nothing.
 */
function legViews(
  legs: readonly TransactionLegRow[] | undefined,
  categoryMap: ReadonlyMap<string, CategoryLabel>,
  accountMap: ReadonlyMap<string, AccountLabel>,
  tagMap: ReadonlyMap<string, TagLabel>,
): TransactionLegView[] {
  if (!legs) return [];
  return legs
    .filter((leg) => !decimal(leg.amount).isZero())
    .map((leg) =>
      legView(
        leg,
        leg.categoryId ? (categoryMap.get(leg.categoryId) ?? null) : null,
        leg.accountId ? (accountMap.get(leg.accountId) ?? null) : null,
        tagLabels(leg.tagIds, tagMap),
      ),
    );
}

const ACCOUNT_UNAVAILABLE =
  "One or more of those accounts is archived or was not found. Choose an account you are using.";

async function getOwnedAccounts(
  tx: DbTransaction,
  actor: Actor,
  ids: string[],
  allowedArchivedIds: ReadonlySet<string> = new Set(),
  preloaded?: ReadonlyMap<string, AccountReference>,
  freeze?: AccountFreeze,
  // Which field of the entry named one, where more than its own accounts are
  // asked about: a split has several, and "one of those" leaves somebody to try
  // each part in turn.
  fieldOf?: (id: string) => string | undefined,
) {
  const rows: AccountReference[] = preloaded
    ? [...new Set(ids)]
        .map((id) => preloaded.get(id))
        .filter((row): row is AccountReference => Boolean(row))
    : await tx
        .select()
        .from(ledgerAccounts)
        .where(
          and(
            eq(ledgerAccounts.userId, actor.userId),
            inArray(ledgerAccounts.id, [...new Set(ids)]),
            // The counter-accounts are the ledger's own, and they never appear
            // in a picker. Naming one directly would post both halves of an
            // entry to the same account, which nets to nothing while the
            // transaction still reads as real money moving.
            isNull(ledgerAccounts.systemKind),
          ),
        );
  const usable = new Set(
    rows
      .filter((row) => row.archivedAt === null || allowedArchivedIds.has(row.id))
      .map((row) => row.id),
  );
  const missing = ids.find((id) => !usable.has(id));
  if (missing !== undefined) {
    const field = fieldOf?.(missing);
    throw validationError(ACCOUNT_UNAVAILABLE, field ? { field } : undefined);
  }
  // Separately, and with its own sentence: "unavailable" is what an account
  // somebody else owns says, and a frozen account is one of theirs that they
  // can have back. There is no allowlist beside this one — an entry already on
  // a frozen account is exactly what must not move.
  if (freeze) assertAccountsWritable(freeze, ids);
  return new Map(rows.map((row) => [row.id, row]));
}

type PrepareTransactionOptions = {
  allowedArchivedAccountIds?: ReadonlySet<string>;
  allowedArchivedCategoryIds?: ReadonlySet<string>;
  /**
   * The tenant's accounts, categories and template ids, read once by a caller
   * about to prepare thousands of drafts.
   *
   * Passed rather than memoized behind the transaction, so nothing has to
   * reason about when a cache goes stale: a caller that reads these and then
   * writes to those tables simply does not pass them. All three are bounded per
   * person, so reading them whole costs three queries instead of three per row.
   */
  references?: LedgerReferences;
  /**
   * Which accounts are frozen, worked out once by a caller preparing a batch.
   *
   * For the callers that need the freeze and none of the rest of
   * `LedgerReferences`: an import, a commit and a recurrence each prepare one
   * draft per row, and without this every one of them asks the entitlement and
   * reads the whole account table again — two billing queries and a scan a
   * row, on exactly the deployments that sell a plan. Passed rather than
   * memoized, for the reason `references` is. A caller that changes which
   * accounts are frozen partway through does not pass it; none of the batch
   * paths can, since nothing in them opens, archives or chooses an account.
   */
  freeze?: AccountFreeze;
  /**
   * Whether a missing counter-account may be opened.
   *
   * `lookup` is for a caller that only wants to know whether a draft would
   * balance — validating a staged row, which is meant to leave the books
   * untouched. A counter-account that does not exist yet is stood in for, so the
   * balance still adds up and the draft is not reported as invalid for a reason
   * that is nothing to do with what somebody typed. The stand-in is never
   * written; whoever commits the row opens the real one.
   */
  systemAccounts?: "ensure" | "lookup";
  /**
   * The template id the entry being edited already carries.
   *
   * Ownership was checked when it was first written, and the id carries no
   * foreign key, so deleting the template leaves it in place by design. Checked
   * again on every edit, it made an entry from a deleted template impossible to
   * edit, restore, or take part in a mass edit — the browser sends the stored id
   * back and has no way to clear it — over an id nobody was changing.
   */
  storedTemplateId?: string | null;
  /**
   * The side the entry being rewritten is already on, from `heldSides`.
   *
   * Only for a rewrite that leaves the type and the categories alone, and only
   * consulted where the categories do not settle it themselves. A category
   * widened to cover both directions agrees with whichever one it is handed, so
   * without this a refund filed before the widening came back as income the next
   * time anybody corrected its notes.
   */
  heldSide?: OtherHalfKind;
};

/**
 * The account a lookup-only prepare uses in place of a counter-account nobody
 * has opened yet. All zeroes, so a posting built against it could not be
 * mistaken for one naming a real account.
 */
const UNOPENED_ACCOUNT_ID = "00000000-0000-0000-0000-000000000000";

/** As much of an account or a category as preparing an entry reads. */
export type AccountReference = Pick<
  typeof ledgerAccounts.$inferSelect,
  "id" | "name" | "currency" | "archivedAt"
>;
export type CategoryReference = Pick<CategoryRow, "id" | "kind" | "archivedAt">;

export type LedgerReferences = {
  accounts: ReadonlyMap<string, AccountReference>;
  categories: ReadonlyMap<string, CategoryReference>;
  templateIds: ReadonlySet<string>;
  /** Grows as a batch makes tags, so that the entries after the first find them. */
  tags: TagsHere;
  /**
   * Which accounts a limited plan has put out of reach, read once here.
   *
   * It belongs with the other three for the same reason they are here: the
   * ranking behind it needs every account this person has, so working it out
   * per draft would be a whole-table read per row of an import.
   */
  freeze: AccountFreeze;
  /**
   * What looking for each counter-account came to, by `systemAccountKey`, for a
   * batch that is only being checked: before a first entry there is none, and
   * every row of a first file would ask again.
   */
  countersSeen?: Map<string, PostingAccount | null>;
};

/** Everything prepareTransaction would otherwise look up per draft. */
export async function loadLedgerReferences(
  tx: DbTransaction,
  actor: Actor,
): Promise<LedgerReferences> {
  // One after another, not Promise.all: a transaction is a single connection,
  // and pipelining queries down it is what pg deprecated.
  const accountRows = await tx
    .select()
    .from(ledgerAccounts)
    .where(and(eq(ledgerAccounts.userId, actor.userId), isNull(ledgerAccounts.systemKind)));
  const categoryRows = await tx
    .select()
    .from(categories)
    .where(eq(categories.userId, actor.userId));
  const templateRows = await tx
    .select({ id: transactionTemplates.id })
    .from(transactionTemplates)
    .where(eq(transactionTemplates.userId, actor.userId));
  const accounts = new Map(accountRows.map((row) => [row.id, row]));
  return {
    accounts,
    categories: new Map(categoryRows.map((row) => [row.id, row])),
    templateIds: new Set(templateRows.map((row) => row.id)),
    tags: await loadTags(tx, actor),
    // From the rows already in hand rather than a query of its own.
    freeze: await accountFreeze(tx, actor, accounts),
    countersSeen: new Map(),
  };
}

/** Counter-accounts keyed by kind and currency. */
export type SystemAccountMap = Map<string, PostingAccount>;

export const systemAccountKey = (kind: SystemAccountKind, currency: string) =>
  `${kind}:${currency}`;

function counterAccount(
  systemAccounts: SystemAccountMap,
  kind: SystemAccountKind,
  currency: string,
) {
  const account = systemAccounts.get(systemAccountKey(kind, currency));
  if (!account) {
    throw validationError(`The ${kind} account for ${currency} is unavailable`);
  }
  return account;
}

/**
 * Which counter-account the non-account half of an entry posts to.
 *
 * The rule itself is `resolveOtherHalf` in the shared contracts, because the
 * browser previews it and this enforces it. All this adds is the refusal: the
 * form shows the sentence beside the field, and here it is a 422. Null for an
 * entry that has no such half, whose every part is in an account.
 */
function counterKindFor(
  draft: Extract<TransactionDraft, { type: EntryType }>,
  namedKinds: ReadonlySet<CategoryKind>,
): SystemAccountKind | null {
  const half = resolveOtherHalf(draft, namedKinds);
  if (!half.ok) throw validationError(half.message);
  return half.kind;
}

/**
 * Half of an entry, before it is filed. The date is stamped on once for the
 * whole entry, because every posting a transaction makes happened on the day
 * the transaction did.
 */
type PostingSeed = Omit<PreparedPosting, "date" | "transactionId">;

function posting(
  actor: Actor,
  accountId: string,
  amount: string | Decimal,
  currency: string,
  legIndex: number | null = null,
): PostingSeed {
  return {
    userId: actor.userId,
    accountId,
    amount: canonicalDecimal(amount),
    currency,
    legIndex,
  };
}

/** Every entry must settle to zero in each currency it touches. */
function assertBalanced(prepared: PreparedTransaction) {
  const totals = new Map<string, Decimal>();
  for (const entry of prepared.postings) {
    totals.set(entry.currency, (totals.get(entry.currency) ?? decimal("0")).plus(entry.amount));
  }
  for (const [currency, total] of totals) {
    if (!total.isZero()) {
      throw validationError(`Postings for ${currency} do not balance to zero`, {
        currency,
        total: canonicalDecimal(total),
      });
    }
  }
  return prepared;
}

/**
 * Refuse a split whose legs do not add up to the amount of the entry.
 *
 * This guarantees nothing that `assertBalanced` does not already guarantee: the
 * legs *are* the counter-account postings, so legs summing to 95 against a
 * total of 100 leave a 5 residual and are refused a few lines later either way.
 * It exists for what it says. `assertBalanced` would report "Postings for USD
 * do not balance to zero", which tells somebody who has just typed a receipt
 * nothing about the receipt. It also runs during staged validation, so an
 * import lands in the queue as a row that can be repaired rather than one that
 * was rejected. Deleting it would cost no correctness and all of the diagnosis.
 */
function assertLegsCoverTotal(draft: TransactionDraft, total: string) {
  if (!draft.legs) return;
  const summed = draft.legs.reduce((running, leg) => running.plus(leg.amount), decimal("0"));
  if (summed.eq(total)) return;
  throw validationError(
    `The split adds up to ${canonicalDecimal(summed)}, but the transaction is ${canonicalDecimal(total)}`,
    {
      field: "legs",
      legTotal: canonicalDecimal(summed),
      transactionAmount: canonicalDecimal(total),
      difference: canonicalDecimal(summed.minus(total)),
    },
  );
}

/**
 * The other side of an entry, as one posting or as one per leg.
 *
 * A split does not add a second record of the money; it cuts the side that was
 * already there into pieces. That is why nothing has to check that the pieces
 * add up: they are the postings the balance check already sums.
 *
 * A piece lands on income or expense, or on the account it names, by the same
 * arithmetic: the entry balances whichever it is. `counter` is asked for only
 * where a piece needs it, so an entry with no such piece opens no account.
 */
function otherSide(
  actor: Actor,
  draft: TransactionDraft,
  own: PostingAccount,
  accounts: ReadonlyMap<string, PostingAccount>,
  counter: () => PostingAccount,
  total: string,
): PostingSeed[] {
  const signed = (amount: string) =>
    draft.type === "withdrawal" ? decimal(amount) : decimal(amount).negated();
  if (!draft.legs) return [posting(actor, counter().id, signed(total), own.currency)];
  return draft.legs.map((leg, index) =>
    posting(
      actor,
      leg.accountId ? partAccount(own, accounts, leg.accountId, index).id : counter().id,
      signed(leg.amount),
      own.currency,
      index,
    ),
  );
}

/**
 * The account one part of a split names, or why it may not name it.
 *
 * One currency through the whole entry, because a part is a share of the amount
 * and an amount has one currency. Said about the part, because the same refusal
 * is what moving the entry to an account in another currency meets, and what is
 * in the way there is a part nobody was looking at.
 */
function partAccount(
  own: PostingAccount,
  accounts: ReadonlyMap<string, PostingAccount>,
  id: string,
  index: number,
) {
  const field = `legs.${index}.accountId`;
  if (id === own.id) throw validationError(PART_NAMES_OWN_ACCOUNT, { field });
  const account = accounts.get(id);
  if (!account) throw validationError(ACCOUNT_UNAVAILABLE, { field });
  if (account.currency !== own.currency) {
    throw validationError(partInAnotherCurrency(account.name, account.currency, own.currency), {
      field,
      currency: own.currency,
      accountCurrency: account.currency,
    });
  }
  return account;
}

/** A list as it is stored: each thing in it once, and null rather than none. */
const storedList = (values: readonly string[] | null | undefined) =>
  values?.length ? [...new Set(values)] : null;

function legSeeds(draft: TransactionDraft): LegSeed[] {
  return (draft.legs ?? []).map((leg) => ({
    ...(leg.id ? { id: leg.id } : {}),
    categoryId: leg.categoryId ?? null,
    accountId: leg.accountId ?? null,
    externalId: leg.externalId || null,
    amount: canonicalDecimal(leg.amount),
    note: leg.note ?? null,
    tagIds: storedList(leg.tagIds),
  }));
}

export function buildPreparedTransaction(
  actor: Actor,
  draft: TransactionDraft,
  accountMap: Map<string, PostingAccount>,
  systemAccounts: SystemAccountMap,
  // The kinds of every category the entry names, which decide which
  // counter-account its other half lands on. Empty means "nothing contradicts
  // the direction", which is what an uncategorized entry is.
  namedKinds: ReadonlySet<CategoryKind> = new Set(),
): PreparedTransaction {
  const common = {
    userId: actor.userId,
    type: draft.type,
    date: draft.date,
    payee: draft.payee,
    description: draft.description ?? null,
    categoryId: draft.categoryId ?? null,
    templateId: draft.templateId ?? null,
    notes: draft.notes ?? null,
    externalId: draft.externalId ?? null,
    adjustment: draft.type !== "transfer" && draft.adjustment === true,
    tagIds: storedList(draft.tagIds),
    links: storedList(draft.links),
  };
  const entries = (seeds: PostingSeed[]): PreparedPosting[] =>
    seeds.map((seed) => ({ ...seed, date: common.date }));

  if (draft.type === "deposit") {
    const destination = accountMap.get(draft.toAccountId);
    if (!destination) {
      throw validationError(
        "The account the money goes to is archived or was not found. Choose another account.",
      );
    }
    assertLegsCoverTotal(draft, draft.amount);
    return {
      transaction: {
        ...common,
        destinationAccountId: destination.id,
        destinationAmount: canonicalDecimal(draft.amount),
        destinationCurrency: destination.currency,
        legCount: draft.legs?.length ?? 0,
      },
      legs: legSeeds(draft),
      postings: entries([
        posting(actor, destination.id, draft.amount, destination.currency),
        // The other half of the entry, as one posting or one per leg. Without
        // it the deposit would create money out of nothing. Income unless a
        // category says this is a refund, in which case it debits expense and
        // the spending it reverses goes down rather than income going up.
        ...otherSide(
          actor,
          draft,
          destination,
          accountMap,
          () =>
            counterAccount(
              systemAccounts,
              counterKindFor(draft, namedKinds)!,
              destination.currency,
            ),
          draft.amount,
        ),
      ]),
    };
  }

  if (draft.type === "withdrawal") {
    const source = accountMap.get(draft.fromAccountId);
    if (!source) {
      throw validationError(
        "The account the money comes from is archived or was not found. Choose another account.",
      );
    }
    assertLegsCoverTotal(draft, draft.amount);
    return {
      transaction: {
        ...common,
        sourceAccountId: source.id,
        sourceAmount: canonicalDecimal(draft.amount),
        sourceCurrency: source.currency,
        legCount: draft.legs?.length ?? 0,
      },
      legs: legSeeds(draft),
      postings: entries([
        posting(actor, source.id, decimal(draft.amount).negated(), source.currency),
        ...otherSide(
          actor,
          draft,
          source,
          accountMap,
          () => counterAccount(systemAccounts, counterKindFor(draft, namedKinds)!, source.currency),
          draft.amount,
        ),
      ]),
    };
  }

  if (draft.fromAccountId === draft.toAccountId) {
    throw validationError("Transfer accounts must be different", { field: "toAccountId" });
  }
  const source = accountMap.get(draft.fromAccountId);
  const destination = accountMap.get(draft.toAccountId);
  if (!source || !destination) {
    throw validationError(
      "One of the transfer's accounts is archived or was not found. Choose another account.",
    );
  }
  if (source.currency !== destination.currency && !draft.destinationAmount) {
    throw validationError("Destination amount is required when transfer currencies differ", {
      field: "destinationAmount",
    });
  }
  if (
    source.currency === destination.currency &&
    draft.destinationAmount &&
    !decimal(draft.destinationAmount).eq(draft.sourceAmount)
  ) {
    throw validationError("Same-currency transfer amounts must match");
  }
  const destinationAmount = draft.destinationAmount ?? draft.sourceAmount;
  const effectiveRate =
    source.currency === destination.currency
      ? "1"
      : canonicalDecimal(decimal(destinationAmount).dividedBy(draft.sourceAmount));
  if (!positiveDecimalStringSchema.safeParse(effectiveRate).success) {
    throw validationError(
      "The implied exchange rate cannot be represented with 26 integer and 18 fractional digits",
      { field: "destinationAmount" },
    );
  }
  return {
    transaction: {
      ...common,
      sourceAccountId: source.id,
      destinationAccountId: destination.id,
      sourceAmount: canonicalDecimal(draft.sourceAmount),
      destinationAmount: canonicalDecimal(destinationAmount),
      sourceCurrency: source.currency,
      destinationCurrency: destination.currency,
      effectiveRate,
      destinationExternalId: draft.destinationExternalId ?? null,
      legCount: 0,
    },
    legs: [],
    postings: entries(
      source.currency === destination.currency
        ? [
            posting(actor, source.id, decimal(draft.sourceAmount).negated(), source.currency),
            posting(actor, destination.id, destinationAmount, destination.currency),
          ]
        : [
            posting(actor, source.id, decimal(draft.sourceAmount).negated(), source.currency),
            posting(
              actor,
              counterAccount(systemAccounts, "exchange", source.currency).id,
              draft.sourceAmount,
              source.currency,
            ),
            posting(
              actor,
              counterAccount(systemAccounts, "exchange", destination.currency).id,
              decimal(destinationAmount).negated(),
              destination.currency,
            ),
            posting(actor, destination.id, destinationAmount, destination.currency),
          ],
    ),
  };
}

/**
 * Every column that describes the shape of a transaction, named explicitly.
 *
 * A prepared transaction only carries the columns its own shape needs, so
 * spreading it into an update leaves the previous shape's columns untouched.
 * Turning a withdrawal into a deposit that way keeps the old source account and
 * amount alongside the new destination ones, which the shape check rejects.
 * Listing them all means the shape being written is the whole shape.
 */
function transactionShapeColumns(values: typeof transactions.$inferInsert) {
  return {
    type: values.type,
    date: values.date,
    payee: values.payee,
    description: values.description ?? null,
    categoryId: values.categoryId ?? null,
    templateId: values.templateId ?? null,
    notes: values.notes ?? null,
    sourceAccountId: values.sourceAccountId ?? null,
    destinationAccountId: values.destinationAccountId ?? null,
    sourceAmount: values.sourceAmount ?? null,
    destinationAmount: values.destinationAmount ?? null,
    sourceCurrency: values.sourceCurrency ?? null,
    destinationCurrency: values.destinationCurrency ?? null,
    effectiveRate: values.effectiveRate ?? null,
    // Part of the shape where the other reference is not, because only a
    // transfer is on a second statement.
    destinationExternalId: values.destinationExternalId ?? null,
    // Editing a split down to one category has to clear this, or the check
    // constraint holds the row to a shape it no longer has.
    legCount: values.legCount ?? 0,
    // A transfer is never one, so an entry made into one stops being it.
    adjustment: values.adjustment ?? false,
    tagIds: values.tagIds ?? null,
    links: values.links ?? null,
  };
}

/** Tags in an order of their own, because the order they were typed in is not a change. */
const asSet = (ids: readonly string[] | null | undefined) => storedList(ids)?.sort() ?? null;

/**
 * Whether saving this draft would leave the entry exactly as it is.
 *
 * `repostTransaction` already writes no posting for an edit that moves no
 * money, but the row itself was still rewritten, its version bumped and an
 * audit entry written for a change that was not one. A bumped version is not
 * harmless: every other form holding this entry is now stale and refuses its
 * next save, over nothing. So an unchanged save writes nothing at all, the
 * way AGENTS.md has always described it.
 *
 * The columns compare the way `sameStoredValue` says. A leg matches only by
 * id: a leg sent without one is a new leg, which moves the money to a new leg
 * id even when the figures agree.
 */
function changesNothing(
  before: typeof transactions.$inferSelect,
  beforeLegs: readonly TransactionLegRow[],
  prepared: PreparedTransaction,
) {
  const compared = (entry: typeof transactions.$inferInsert) => ({
    ...transactionShapeColumns(entry),
    externalId: entry.externalId ?? null,
    tagIds: asSet(entry.tagIds),
  });
  const [current, next] = [compared(before), compared(prepared.transaction)];
  if (!patchChangesNothing(current, next, ["sourceAmount", "destinationAmount", "effectiveRate"])) {
    return false;
  }
  const liveLegs = beforeLegs.filter((leg) => !decimal(leg.amount).isZero());
  if (liveLegs.length !== prepared.legs.length) return false;
  return prepared.legs.every((leg, index) => {
    const stored = liveLegs[index]!;
    return (
      leg.id === stored.id &&
      leg.categoryId === stored.categoryId &&
      leg.accountId === stored.accountId &&
      sameStoredValue(leg.externalId, stored.externalId) &&
      sameStoredValue(leg.amount, stored.amount, true) &&
      sameStoredValue(leg.note, stored.note) &&
      sameStoredValue(asSet(leg.tagIds), asSet(stored.tagIds))
    );
  });
}

/**
 * Bring a transaction's legs to the desired list and hand back where each
 * prepared posting's `legIndex` now points.
 *
 * A leg is never deleted, only zeroed. Its postings reference it and they are
 * append-only, so removing the row would take the history of the money with it.
 * A zeroed leg nets to nothing through `repostTransaction`, disappears from
 * every report through the `sum(amount) <> 0` filters they already have, and is
 * waiting to be reused if that category comes back.
 *
 * Returned by index rather than mutating the seeds, because the seeds come from
 * a pure builder that has no ids to give.
 */
async function resyncLegs(
  tx: DbTransaction,
  actor: Actor,
  transactionId: string,
  desired: readonly LegSeed[],
  /** The legs it has, for a caller that knows: an entry just made has none. */
  known?: readonly (typeof transactionLegs.$inferSelect)[],
): Promise<(string | null)[]> {
  const existing =
    known ??
    (await tx
      .select()
      .from(transactionLegs)
      .where(
        and(
          eq(transactionLegs.userId, actor.userId),
          eq(transactionLegs.transactionId, transactionId),
        ),
      ));
  const byId = new Map(existing.map((leg) => [leg.id, leg]));

  const named = new Set<string>();
  const ids: (string | null)[] = [];
  for (const [ordinal, leg] of desired.entries()) {
    const current = leg.id ? byId.get(leg.id) : undefined;
    if (leg.id && !current) {
      throw validationError(
        "One of these split rows no longer belongs to this transaction. Open it again and retry.",
      );
    }
    if (current) {
      named.add(current.id);
      await tx
        .update(transactionLegs)
        .set({
          categoryId: leg.categoryId,
          accountId: leg.accountId,
          externalId: leg.externalId,
          amount: leg.amount,
          note: leg.note,
          tagIds: leg.tagIds,
          ordinal,
          updatedAt: new Date(),
        })
        .where(and(eq(transactionLegs.id, current.id), eq(transactionLegs.userId, actor.userId)));
      ids.push(current.id);
      continue;
    }
    const [created] = await tx
      .insert(transactionLegs)
      .values({
        userId: actor.userId,
        transactionId,
        categoryId: leg.categoryId,
        accountId: leg.accountId,
        externalId: leg.externalId,
        amount: leg.amount,
        note: leg.note,
        tagIds: leg.tagIds,
        ordinal,
      })
      .returning({ id: transactionLegs.id });
    named.add(created.id);
    ids.push(created.id);
  }

  const dropped = existing.filter((leg) => !named.has(leg.id) && !decimal(leg.amount).isZero());
  if (dropped.length) {
    // What it named goes with the amount: the category, the account and that
    // bank's reference, and the tags. A leg worth nothing belongs to none of
    // them, and leaving one behind would keep a foreign key on a category or an
    // account every screen already reports as unused, so it could never be
    // deleted and nothing on screen would say why.
    await tx
      .update(transactionLegs)
      .set({
        amount: "0",
        categoryId: null,
        accountId: null,
        externalId: null,
        tagIds: null,
        updatedAt: new Date(),
      })
      .where(
        and(
          eq(transactionLegs.userId, actor.userId),
          inArray(
            transactionLegs.id,
            dropped.map((leg) => leg.id),
          ),
        ),
      );
  }
  return ids;
}

/** Stamp each prepared posting with the leg its index resolved to. */
function withLegIds(
  prepared: readonly PreparedPosting[],
  legIds: readonly (string | null)[],
  transactionId: string,
): (typeof postings.$inferInsert)[] {
  return prepared.map(({ legIndex, ...posting }) => ({
    ...posting,
    transactionId,
    legId: legIndex === null ? null : (legIds[legIndex] ?? null),
  }));
}

/**
 * Bring an entry's postings to a desired state without ever editing or deleting
 * one. The difference between what is posted and what should be posted is
 * worked out per account, currency, date, and leg, and only that difference is
 * written.
 *
 * Correcting an amount therefore costs one adjusting posting per side rather
 * than a full reversal plus a full repost, and an edit that changes nothing
 * about the movement writes nothing at all. Recategorizing a leg is exactly
 * that kind of edit: the label lives on the leg row and the leg's identity does
 * not change, so the difference is empty and no posting is written. Changing
 * what a leg is worth does write two, which is right, because the money was
 * divided differently.
 *
 * Passing an empty desired set voids the entry, which is how deletion works.
 * Each leg is negated under its own id, so a split goes to zero one leg at a
 * time and every one of its categories drops out of the reports. Passing its
 * postings back restores it.
 *
 * The rows still sum to the current position, and the path there stays legible.
 * What was added is handed back, being all that the change did to the books.
 */
export async function repostTransaction(
  tx: DbTransaction,
  actor: Actor,
  transactionId: string,
  next: readonly (typeof postings.$inferInsert)[],
  // False only from a move's void of a deleted entry, whose caller closes
  // every archived account it wrote into once, at the end of the part: a
  // re-close here would read the account's postings again for every deleted
  // entry on it, to arrive where the one close at the end arrives anyway.
  options: { reconcile?: boolean } = {},
) {
  const current = await tx
    .select()
    .from(postings)
    .where(and(eq(postings.userId, actor.userId), eq(postings.transactionId, transactionId)));

  type Slot = {
    accountId: string;
    currency: string;
    date: string;
    legId: string | null;
    amount: Decimal;
  };
  const net = new Map<string, Slot>();
  const add = (
    row: {
      accountId: string;
      currency: string;
      date: string;
      legId?: string | null;
    },
    amount: Decimal,
  ) => {
    // The leg belongs in the key. Every leg of a split posts to the same
    // counter-account, in the same currency, on the same date, so without it
    // the legs of a receipt collapse into one slot on the first edit, delete or
    // restore and the split is gone. Postings are append-only, so there would
    // be nothing left to repair it from.
    const key = `${row.accountId}|${row.currency}|${row.date}|${row.legId ?? ""}`;
    const slot = net.get(key);
    if (slot) {
      slot.amount = slot.amount.plus(amount);
      return;
    }
    net.set(key, {
      accountId: row.accountId,
      currency: row.currency,
      date: row.date,
      legId: row.legId ?? null,
      amount,
    });
  };
  for (const row of current) add(row, decimal(row.amount).negated());
  for (const row of next) add(row, decimal(row.amount));

  const rows = [...net.values()]
    .filter((slot) => !slot.amount.isZero())
    .map((slot) => ({
      userId: actor.userId,
      transactionId,
      accountId: slot.accountId,
      date: slot.date,
      legId: slot.legId,
      amount: canonicalDecimal(slot.amount),
      currency: slot.currency,
    }));
  if (!rows.length) return rows;
  await tx.insert(postings).values(rows);

  // An archived account was closed out to zero, and this just posted into it.
  // Editing or deleting a transaction that ran through one would otherwise
  // strand money in an account no total counts, which is the exact hole
  // archiving was changed to close. Re-closing here covers every path, because
  // every repost comes through this function.
  if (options.reconcile !== false) {
    await reconcileClosedAccounts(
      tx,
      actor,
      rows.map((row) => row.accountId),
    );
  }
  return rows;
}

/**
 * Which side of the books each of these entries was last posted on: income,
 * spending, or the adjustments that are neither. Read from the postings, because
 * the entry itself does not say and a category that covers both directions
 * cannot.
 *
 * A live entry nets to something on one side only. A deleted one nets to
 * nothing on every side it was ever on, so for that the last posting written is
 * the answer: the reversal negates the side the entry was on when it went.
 */
export async function heldSides(
  tx: DbTransaction,
  actor: Actor,
  transactionIds: readonly string[],
) {
  const sides = new Map<string, OtherHalfKind>();
  if (!transactionIds.length) return sides;
  const rows = await tx
    .select({
      transactionId: postings.transactionId,
      kind: ledgerAccounts.systemKind,
    })
    .from(postings)
    .innerJoin(
      ledgerAccounts,
      and(
        eq(ledgerAccounts.userId, postings.userId),
        eq(ledgerAccounts.id, postings.accountId),
        inArray(ledgerAccounts.systemKind, [...otherHalfKinds]),
      ),
    )
    .where(
      and(eq(postings.userId, actor.userId), inArray(postings.transactionId, [...transactionIds])),
    )
    .groupBy(postings.transactionId, ledgerAccounts.systemKind)
    // The last word wins the map below, so what is settled comes before what is
    // not, and older before newer.
    .orderBy(sql`sum(${postings.amount}) = 0 desc`, sql`max(${postings.createdAt})`);
  for (const row of rows) {
    if (row.transactionId) sides.set(row.transactionId, row.kind as OtherHalfKind);
  }
  return sides;
}

type Labels = {
  type: string;
  categoryId?: string | null;
  legs?: readonly { categoryId?: string | null; accountId?: string | null }[];
};

/** The categories an entry names, its own and its legs', to compare two states of it. */
const categoriesNamedBy = (entry: Labels) =>
  JSON.stringify(
    [...new Set([entry.categoryId, ...(entry.legs ?? []).map((leg) => leg.categoryId)])]
      .filter((id) => id != null)
      .sort(),
  );

/**
 * Whether one state of an entry leaves the other on the side it is on. One with
 * every part in an account is on neither, so it leaves nothing to keep, though
 * it names the same no categories as an entry nobody filed.
 */
export const sameLabels = (before: Labels, after: Labels) =>
  before.type === after.type &&
  onlyMovesMoney(before) === onlyMovesMoney(after) &&
  categoriesNamedBy(before) === categoriesNamedBy(after);

/**
 * Whether somebody gave a deleted entry another type or category since it was
 * deleted, which is when the side it was deleted on stops being the answer.
 *
 * From its history, because an edit to a deleted entry posts nothing and so its
 * postings cannot say. The time it was last written can say only that something
 * was, and a note corrected or a payee merged is not a new category. A category
 * merged into another is not either: a live entry keeps its side through one.
 * Newest first by version rather than by the clock, back to the deletion.
 */
async function relabeledSinceDeleted(tx: DbTransaction, actor: Actor, id: string) {
  const events = await tx
    .select({
      operation: auditEvents.operation,
      before: auditEvents.before,
      after: auditEvents.after,
    })
    .from(auditEvents)
    .where(
      and(
        eq(auditEvents.userId, actor.userId),
        eq(auditEvents.entityType, "transaction"),
        eq(auditEvents.entityId, id),
      ),
    )
    .orderBy(sql`(${auditEvents.after} ->> 'version')::int desc nulls last`);
  for (const event of events) {
    const before = event.before as (Labels & { deletedAt?: string | null }) | null;
    const after = event.after as Labels | null;
    if (!before?.deletedAt || !after) return false;
    if (event.operation !== "category_merge" && !sameLabels(before, after)) return true;
  }
  return false;
}

/**
 * Put an archived account back at zero after something posted into it.
 *
 * Cheap for the ordinary case: accounts that are not archived are filtered out
 * in one query, and a live one never reaches postClosingBalance.
 */
async function reconcileClosedAccounts(
  tx: DbTransaction,
  actor: Actor,
  accountIds: readonly string[],
) {
  const touched = [...new Set(accountIds)];
  if (!touched.length) return;
  const archived = await tx
    .select({
      id: ledgerAccounts.id,
      currency: ledgerAccounts.currency,
      archivedAt: ledgerAccounts.archivedAt,
    })
    .from(ledgerAccounts)
    .where(
      and(
        eq(ledgerAccounts.userId, actor.userId),
        inArray(ledgerAccounts.id, touched),
        isNotNull(ledgerAccounts.archivedAt),
      ),
    );
  for (const account of archived) {
    await postClosingBalance(tx, actor, account, true);
  }
}

export async function prepareTransaction(
  tx: DbTransaction,
  actor: Actor,
  draftInput: unknown,
  options: PrepareTransactionOptions = {},
): Promise<PreparedTransaction> {
  const draft = transactionDraftSchema.parse(draftInput);
  const accountIds = draftAccountIds(draft);
  await lockAccountReferences(tx, actor, accountIds);
  if (draft.categoryId || draft.legs?.some((leg) => leg.categoryId) || namesATag(draft)) {
    await lockCategoryNamespace(tx, actor);
  }
  await lockPayeeNamespace(tx, actor);
  const canonicalDraft = {
    ...draft,
    payee: await resolveCanonicalPayee(tx, actor, draft.payee),
  };
  const freeze = options.references?.freeze ?? options.freeze ?? (await accountFreeze(tx, actor));
  const accountMap = await getOwnedAccounts(
    tx,
    actor,
    accountIds,
    options.allowedArchivedAccountIds,
    options.references?.accounts,
    freeze,
    (id) => {
      const part = draft.legs?.findIndex((leg) => leg.accountId === id) ?? -1;
      return part < 0 ? undefined : `legs.${part}.accountId`;
    },
  );

  // Every category the entry names, whether it names one or one per leg. The
  // legs of an entry are all shares of the same movement, so they answer to the
  // same rule about which kind of category may carry it. Read before the
  // counter-accounts rather than after, because their kinds decide which
  // counter-account this entry needs: a refund wants the expense account the
  // deposit it reverses would never have asked for.
  const namedCategoryIds = new Set(
    [draft.categoryId, ...(draft.legs ?? []).map((leg) => leg.categoryId)].filter(
      (id) => id != null,
    ),
  );
  const namedKinds = new Set<CategoryKind>();
  for (const categoryId of namedCategoryIds) {
    const category = options.references
      ? options.references.categories.get(categoryId)
      : (
          await tx
            .select()
            .from(categories)
            .where(and(eq(categories.id, categoryId), eq(categories.userId, actor.userId)))
            .limit(1)
        )[0];
    if (
      !category ||
      (category.archivedAt !== null && !options.allowedArchivedCategoryIds?.has(category.id))
    ) {
      throw validationError(
        "That category is archived or was not found. Choose another, or restore it first.",
      );
    }
    namedKinds.add(category.kind);
  }

  if (tagIdsIn(draft).length) {
    assertTagsHere(draft, options.references?.tags ?? (await loadTags(tx, actor)));
  }

  // An entry nobody is recategorizing keeps the side it is on, unless one of
  // its categories says otherwise. One that was an adjustment has no such side
  // to keep: it is one still, or somebody has just said it is not.
  const heldSide = categorySide(options.heldSide);
  if (heldSide && ![...namedKinds].some((kind) => kind !== "both")) {
    namedKinds.add(heldSide);
  }

  // Resolve the counter-accounts this entry needs before building it, so the
  // postings can be assembled without further database access.
  const systemAccounts: SystemAccountMap = new Map();
  const needed: { kind: SystemAccountKind; currency: string }[] = [];
  if (draft.type !== "transfer") {
    const kind = counterKindFor(draft, namedKinds);
    const own = draft.type === "deposit" ? draft.toAccountId : draft.fromAccountId;
    if (kind) needed.push({ kind, currency: accountMap.get(own)!.currency });
  } else {
    const from = accountMap.get(draft.fromAccountId)!.currency;
    const to = accountMap.get(draft.toAccountId)!.currency;
    if (from !== to) {
      needed.push({ kind: "exchange", currency: from });
      needed.push({ kind: "exchange", currency: to });
    }
  }
  const seen = options.references?.countersSeen ?? new Map<string, PostingAccount | null>();
  for (const { kind, currency } of needed) {
    const key = systemAccountKey(kind, currency);
    if (options.systemAccounts !== "lookup") {
      systemAccounts.set(key, await ensureSystemAccount(tx, actor, kind, currency));
      continue;
    }
    if (!seen.has(key)) seen.set(key, (await findSystemAccount(tx, actor, kind, currency)) ?? null);
    systemAccounts.set(key, seen.get(key) ?? { id: UNOPENED_ACCOUNT_ID, currency });
  }

  // A template id carries no foreign key, so ownership is checked here. Without
  // it an entry could name somebody else's template and be counted against it.
  if (draft.templateId && draft.templateId !== options.storedTemplateId) {
    const owned = options.references
      ? options.references.templateIds.has(draft.templateId)
      : (
          await tx
            .select({ id: transactionTemplates.id })
            .from(transactionTemplates)
            .where(
              and(
                eq(transactionTemplates.id, draft.templateId),
                eq(transactionTemplates.userId, actor.userId),
              ),
            )
            .limit(1)
        ).length > 0;
    if (!owned) throw validationError("The template this entry was made from was not found.");
  }

  return assertBalanced(
    buildPreparedTransaction(actor, canonicalDraft, accountMap, systemAccounts, namedKinds),
  );
}

/** An entry prepared from what it says already, on accounts and categories archived since or not. */
const prepareAsStored = (
  tx: DbTransaction,
  actor: Actor,
  row: TransactionRow,
  legs: readonly TransactionLegRow[],
  options: Pick<PrepareTransactionOptions, "heldSide" | "freeze">,
) =>
  prepareTransaction(tx, actor, transactionToDraft(row, legs), {
    ...options,
    storedTemplateId: row.templateId,
    allowedArchivedAccountIds: new Set(heldAccountIds(row, legs)),
    allowedArchivedCategoryIds: new Set(
      [row.categoryId, ...legs.map((leg) => leg.categoryId)].filter(
        (categoryId): categoryId is string => categoryId !== null,
      ),
    ),
  });

/**
 * Appends what a live entry's postings lack of what it says, and hands back
 * what was added: nothing at all for one that is right. No label or leg is
 * written.
 *
 * Nothing counts as frozen here. A plan closes an account to changes somebody
 * makes to what it holds, and this makes none: it puts back what the entry has
 * said all along.
 */
export async function repostAsStored(
  tx: DbTransaction,
  actor: Actor,
  row: TransactionRow,
  legs: readonly TransactionLegRow[],
) {
  const prepared = await prepareAsStored(tx, actor, row, legs, {
    heldSide: (await heldSides(tx, actor, [row.id])).get(row.id),
    freeze: NOTHING_FROZEN,
  });
  const legIds = prepared.legs.map((leg) => leg.id ?? null);
  return repostTransaction(tx, actor, row.id, withLegIds(prepared.postings, legIds, row.id));
}

export async function createTransactionWithinTx(
  tx: DbTransaction,
  actor: Actor,
  input: TransactionDraft,
  auditOperation = "create",
  allowDuplicate = false,
  // `importOrigin` is an option and never a draft field, so no form, tool or
  // staged draft can set one: only the staged commit passes it, copying what
  // a row from a Simple Balance file arrived with onto the entry it becomes,
  // and a move, writing the entry the file carries under the origin it had.
  //
  // `allowArchived` is a move's too, and only a move's: the accounts and
  // categories that arrive archived, or are archived here, which a move writes
  // the file's transactions into and closes again before it commits. A frozen
  // account is refused all the same, because a freeze is about a place on a
  // plan and an archive is not, and nothing here lets one through.
  //
  // `references` is this ledger's records read once for a batch. A category
  // made for this draft by name is not among them, so such a draft is looked up
  // on its own.
  //
  // `storedTemplateId` is the template a waiting row already named, which may
  // have been deleted while it waited (`templateHeldBy` in `staging.ts`).
  options: {
    references?: LedgerReferences;
    importOrigin?: string | null;
    allowArchived?: { accounts: ReadonlySet<string>; categories: ReadonlySet<string> };
    storedTemplateId?: string;
  } = {},
) {
  // A named category or tag becomes a real one here rather than inside
  // prepareTransaction, which is also how a staged row is checked and must
  // stay free of side effects.
  //
  // The account locks come first even though nothing here reads an account
  // yet. Resolving a name takes the category namespace lock, and the order in
  // helpers.ts is accounts, then categories, then payees; taking the category
  // lock ahead of them is the one path that could deadlock against every other
  // write.
  await lockAccountReferences(tx, actor, draftAccountIds(input));
  const draft = await resolveDraftTags(
    tx,
    actor,
    await resolveDraftCategory(tx, actor, input),
    options.references?.tags,
  );
  const named = input.categoryName ?? input.legs?.some((leg) => leg.categoryName);
  const prepared = await prepareTransaction(tx, actor, draft, {
    freeze: options.references?.freeze,
    references: named ? undefined : options.references,
    allowedArchivedAccountIds: options.allowArchived?.accounts,
    allowedArchivedCategoryIds: options.allowArchived?.categories,
    storedTemplateId: options.storedTemplateId,
  });
  const importOrigin = options.importOrigin ?? null;
  await assertDuplicateAllowed(tx, actor, draft, allowDuplicate, undefined, importOrigin);
  const [created] = await tx
    .insert(transactions)
    .values({ ...prepared.transaction, importOrigin })
    .returning();
  const legIds = await resyncLegs(tx, actor, created.id, prepared.legs, []);
  await tx.insert(postings).values(withLegIds(prepared.postings, legIds, created.id));
  await writeAudit(tx, actor, {
    entityType: "transaction",
    entityId: created.id,
    operation: auditOperation,
    after: auditedTransaction(
      created,
      (await legsByTransaction(tx, actor, [created.id])).get(created.id) ?? [],
    ),
  });
  return created;
}

/** Everything an entry has posted, which for one just written is what it does to the books. */
export const postingsOf = (tx: DbTransaction, actor: Actor, transactionId: string) =>
  tx
    .select()
    .from(postings)
    .where(and(eq(postings.userId, actor.userId), eq(postings.transactionId, transactionId)));

export async function createTransaction(
  actor: Actor,
  draft: TransactionDraft,
  idempotencyKey: string,
  allowDuplicate = false,
  transaction?: DbTransaction,
) {
  const parsedDraft = transactionDraftSchema.parse(draft);
  const idempotencyPayload = {
    draft: parsedDraft,
    allowDuplicate,
  };
  let replayed = false;
  const written = await withTransaction(transaction, async (tx): Promise<WrittenTransaction> => {
    await lockIdempotencyKey(tx, actor, "transaction.create", idempotencyKey);
    const existing = await getIdempotent<WrittenTransaction>(
      tx,
      actor,
      "transaction.create",
      idempotencyKey,
      idempotencyPayload,
    );
    if (existing) {
      replayed = true;
      return existing;
    }
    const created = await createTransactionWithinTx(
      tx,
      actor,
      parsedDraft,
      "create",
      allowDuplicate,
    );
    const view = {
      ...(await hydrateTransaction(tx, actor, created)),
      ...(await agreedBalanceWarnings(tx, actor, await postingsOf(tx, actor, created.id))),
    };
    await setIdempotent(tx, actor, "transaction.create", idempotencyKey, idempotencyPayload, view);
    return view;
  });
  // Counted after the transaction has settled rather than inside it, so a write
  // that rolled back is not reported as a write that happened, and not counted
  // at all on a replay: the stored response comes back without a row being
  // written, and `ledger_writes_total` names the books rather than the traffic.
  // The retry is counted separately, as `idempotency_replays_total`, which is
  // the question it actually answers.
  //
  // A caller that supplied its own transaction has not committed by the time
  // this returns. So the count is deferred to whoever owns it, keyed on the
  // transaction object rather than queued in the module, which is what makes it
  // safe under concurrency.
  if (!replayed) countAfterCommit(transaction, () => ledgerWrites.inc({ operation: "create" }));
  return written;
}

/**
 * The join each of these entries came out of, which is what undoing it names.
 */
async function joinIdsOf(tx: DbTransaction, actor: Actor, ids: readonly string[]) {
  const rows = await tx
    .select({ id: stagedTransactions.id, entryId: stagedTransactions.committedTransactionId })
    .from(stagedTransactions)
    .where(
      and(
        eq(stagedTransactions.userId, actor.userId),
        eq(stagedTransactions.status, "joined"),
        inArray(stagedTransactions.committedTransactionId, [...ids]),
      ),
    )
    .orderBy(stagedTransactions.updatedAt, stagedTransactions.id);
  return new Map(rows.map((row) => [row.entryId, row.id]));
}

/**
 * Names for a whole page of rows in one query for each kind of name.
 *
 * Asking per row would be a query each: the rows are read inside one transaction, so they share a
 * single connection and the lookups run one after another rather than at once.
 * A fifty-row page meant a hundred sequential round trips to say what fifty
 * accounts and categories are called.
 */
async function hydrateTransactions(tx: DbTransaction, actor: Actor, rows: TransactionRow[]) {
  if (!rows.length) return [];
  // One query for the legs of the whole page, folded into the same category
  // lookup the rows already needed, so a page of splits costs no more round
  // trips than a page without one.
  const legs = await legsByTransaction(
    tx,
    actor,
    rows.filter((row) => row.legCount > 0).map((row) => row.id),
  );
  const accountIds = [
    ...new Set([
      ...rows.flatMap((row) => [row.sourceAccountId, row.destinationAccountId]),
      ...partAccountIds([...legs.values()].flat()),
    ]),
  ].filter((value): value is string => Boolean(value));
  const categoryIds = [
    ...new Set(
      [
        ...rows.map((row) => row.categoryId),
        ...[...legs.values()].flat().map((leg) => leg.categoryId),
      ].filter((value): value is string => Boolean(value)),
    ),
  ];

  const tagIds = [
    ...new Set([...rows, ...[...legs.values()].flat()].flatMap((labeled) => labeled.tagIds ?? [])),
  ];

  const accountRows = accountIds.length
    ? await tx
        .select({
          id: ledgerAccounts.id,
          name: ledgerAccounts.name,
          currency: ledgerAccounts.currency,
        })
        .from(ledgerAccounts)
        .where(and(eq(ledgerAccounts.userId, actor.userId), inArray(ledgerAccounts.id, accountIds)))
    : [];
  const categoryRows = categoryIds.length
    ? await tx
        .select({ id: categories.id, name: categories.name, kind: categories.kind })
        .from(categories)
        .where(and(eq(categories.userId, actor.userId), inArray(categories.id, categoryIds)))
    : [];

  const tagRows = tagIds.length
    ? await tx
        .select({ id: tags.id, name: tags.name })
        .from(tags)
        .where(and(eq(tags.userId, actor.userId), inArray(tags.id, tagIds)))
    : [];

  const accountMap = new Map(accountRows.map((account) => [account.id, account]));
  const categoryMap = new Map(categoryRows.map((category) => [category.id, category]));
  const tagMap = new Map(tagRows.map((tag) => [tag.id, tag]));
  const ids = rows.map((row) => row.id);
  const joins = await joinIdsOf(tx, actor, ids);
  const countedIn = await countedInOf(tx, actor, ids, { besidesDay: true });
  return rows.map((row) =>
    transactionView(
      row,
      row.sourceAccountId ? accountMap.get(row.sourceAccountId) : null,
      row.destinationAccountId ? accountMap.get(row.destinationAccountId) : null,
      row.categoryId ? categoryMap.get(row.categoryId) : undefined,
      legViews(legs.get(row.id), categoryMap, accountMap, tagMap),
      joins.get(row.id),
      tagLabels(row.tagIds, tagMap),
      countedIn.get(row.id),
    ),
  );
}

const hydrateTransaction = async (tx: DbTransaction, actor: Actor, row: TransactionRow) =>
  (await hydrateTransactions(tx, actor, [row]))[0]!;

export async function getTransaction(actor: Actor, id: string) {
  return getDb().transaction(async (tx) => {
    const [row] = await tx
      .select()
      .from(transactions)
      .where(and(eq(transactions.id, id), eq(transactions.userId, actor.userId)))
      .limit(1);
    if (!row) throw notFound("Transaction not found");
    return hydrateTransaction(tx, actor, row);
  });
}

/**
 * The amount a row shows in the list it is in, so that an order by amount is
 * the order of the figures on screen.
 *
 * On its own that is what left an account, or what arrived where nothing did. A
 * list of one account shows a transfer into it at what that account received,
 * and a loan payment at the part that reached the loan; a list of one category
 * shows a split at that category's share. Read from the legs and not from what
 * they posted, because a deleted entry is shown at what it was and has posted
 * nothing.
 */
function shownAmount({ accountId, categoryId }: { accountId?: string; categoryId?: string }): SQL {
  const whole = accountId
    ? sql`case
          when ${transactions.destinationAccountId} = ${accountId}::uuid
            then ${transactions.destinationAmount}
          when ${transactions.sourceAccountId} = ${accountId}::uuid
            then ${transactions.sourceAmount}
          else (
            select abs(sum(l.amount)) from transaction_leg l
            where l.user_id = ${transactions.userId}
              and l.transaction_id = ${transactions.id}
              and l.account_id = ${accountId}::uuid
          ) end`
    : sql`coalesce(${transactions.sourceAmount}, ${transactions.destinationAmount})`;
  if (!categoryId) return whole;
  return sql`coalesce((
    select sum(l.amount) from transaction_leg l
    where l.user_id = ${transactions.userId}
      and l.transaction_id = ${transactions.id}
      and l.category_id = ${categoryId}::uuid
      and l.amount <> 0
  ), ${whole})`;
}

/**
 * What a cursor is issued under. An order by amount depends on what the list is
 * of, which it did not when 0.2.2 issued one as "amount", so that name still
 * means the order it had then: a walk begun on that release ends in the order it
 * began in, rather than skipping rows part-way or being refused.
 */
const cursorKey = (query: { sort: string; accountId?: string; categoryId?: string }) =>
  query.sort === "amount" && (query.accountId || query.categoryId) ? "amount-shown" : query.sort;

/**
 * The orderings the transaction list offers, one per column it shows.
 *
 * Account and category are reached through another table, so they order by a
 * correlated lookup and cannot be resumed by a keyset cursor. The rest sit on
 * the row itself and can.
 */
function transactionSortPlan({
  sort,
  direction,
  accountId,
  categoryId,
}: {
  sort: TransactionSortField;
  direction: SortDirection;
  accountId?: string;
  categoryId?: string;
}): SortPlan<TransactionRow> {
  const id = sql`${transactions.id}`;
  const tie = ordered(id, direction);
  const resumable = (expression: SQL, parseCursorValue?: (value: string) => void) => ({
    orderBy: [ordered(expression, direction), tie],
    keyset: keysetAfter(expression, id, direction),
    // In SQL of its own, because drizzle takes the table's name off a column it
    // finds at the top of what a select reads, and "id" inside a subquery is
    // then the subquery's.
    sortValue: sql`${expression}`,
    cursorValue: (row: TransactionRow & { cursorSort?: unknown }) => String(row.cursorSort),
    parseCursorValue,
  });
  // Reached through another table, so the value can be absent and the ordering
  // has to say where absent belongs.
  const paged = (expression: SQL) => ({
    orderBy: [ordered(expression, direction, true), tie],
    keyset: null,
    cursorValue: null,
  });

  switch (sort) {
    case "payee":
      return resumable(sql`lower(${transactions.payee})`);
    case "amount":
      return resumable(
        shownAmount({ accountId, categoryId }),
        // Compared against numeric(44,18).
        (value) => {
          decimalStringSchema.parse(value);
        },
      );
    case "account":
      return paged(sql`(
        select lower(name) from ledger_account
        where ledger_account.user_id = ${transactions.userId}
          and ledger_account.id = coalesce(
            ${transactions.sourceAccountId},
            ${transactions.destinationAccountId}
          )
      )`);
    case "category":
      // A split names several categories and sorts under the one its row shows,
      // which is its largest share's, and the first entered of two alike. One
      // whose largest share is unfiled reads "Uncategorized" and sorts there.
      // Money that went to an account is no category's share.
      return paged(sql`(
        select lower(c.name) from category c
        where c.user_id = ${transactions.userId}
          and c.id = case when ${transactions.legCount} = 0 then ${transactions.categoryId} else (
            select l.category_id from transaction_leg l
            where l.user_id = ${transactions.userId}
              and l.transaction_id = ${transactions.id}
              and l.amount <> 0
              and l.account_id is null
            order by l.amount desc, l.ordinal
            limit 1
          ) end
      )`);
    default:
      // Compared against a date column.
      return resumable(sql`${transactions.date}`, (value) => {
        isoDateSchema.parse(value);
      });
  }
}

/**
 * Every transaction a filter matches, in one walk.
 *
 * Separate from `listTransactions` because that one counts the whole filtered
 * set on every call, which is what the browser needs for a page count and what
 * an export asks five hundred times for the same answer. Nothing here needs a
 * total, so nothing here counts one, and every batch's hydration shares a
 * single database transaction rather than opening its own.
 */
export async function listAllTransactions(
  actor: Actor,
  queryInput: unknown,
  maxRows: number,
): Promise<TransactionView[]> {
  const query = listQuerySchema.parse(queryInput);
  const filters = transactionFilterConditions(actor, query);
  const plan = transactionSortPlan(query);
  if (!plan.keyset || !plan.cursorValue) {
    throw validationError("This sort order cannot be exported.", {
      sort: query.sort,
    });
  }
  const batchSize = Math.min(Math.max(query.limit, 200), 500);
  return getDb().transaction(async (tx) => {
    const all: TransactionView[] = [];
    let after: { sort: string; id: string } | undefined;
    for (;;) {
      const conditions = after ? [...filters, plan.keyset!(after.sort, after.id)] : filters;
      const rows = await tx
        .select({
          ...getTableColumns(transactions),
          cursorSort: plan.sortValue ?? sql`null`,
        })
        .from(transactions)
        .where(and(...conditions))
        .orderBy(...plan.orderBy)
        .limit(batchSize);
      if (!rows.length) return all;
      // Stripped before hydration. `transactionView` spreads the row it is
      // given, so an ordering value left on it is published as a field of every
      // transaction the list returns, on both the API and the MCP tool.
      all.push(
        ...(await hydrateTransactions(
          tx,
          actor,
          rows.map(({ cursorSort: _cursorSort, ...row }) => row),
        )),
      );
      if (all.length > maxRows) {
        throw validationError(
          `Export exceeds ${maxRows.toLocaleString("en-US")} rows. Narrow it with a start and end date and export one range at a time.`,
          { limit: maxRows },
        );
      }
      if (rows.length < batchSize) return all;
      const last = rows.at(-1)!;
      after = { sort: plan.cursorValue!(last), id: last.id };
    }
  });
}

export async function listTransactions(
  actor: Actor,
  queryInput: unknown,
): Promise<PaginatedPage<TransactionView>> {
  const query = listQuerySchema.parse(queryInput);
  // The filter alone describes the whole result set, so the total is counted
  // before any cursor or page window narrows it.
  const filters = transactionFilterConditions(actor, query);
  const conditions = [...filters];
  let plan = transactionSortPlan(query);
  let key = cursorKey(query);
  if (query.cursor) {
    if (!plan.keyset) {
      throw validationError("This sort order pages by number rather than by cursor.", {
        sort: query.sort,
      });
    }
    const cursor = decodeCursor(query.cursor, {
      key: [key, query.sort],
      direction: query.direction,
      filters: collectionFingerprint(query),
    });
    if (cursor.key !== key) {
      key = cursor.key;
      plan = transactionSortPlan({ sort: query.sort, direction: query.direction });
    }
    try {
      plan.parseCursorValue?.(cursor.sort);
    } catch {
      throw validationError("This page marker cannot be read. Start again from the first page.");
    }
    conditions.push(plan.keyset!(cursor.sort, cursor.id));
  }

  const db = getDb();
  const [totals] = await db
    .select({ value: count() })
    .from(transactions)
    .where(and(...filters));
  const totalCount = totals?.value ?? 0;
  const totalPages = Math.max(1, Math.ceil(totalCount / query.limit));
  // A cursor keeps its streaming semantics; page numbers drive the browser.
  const page = query.cursor ? 1 : Math.min(query.page, totalPages);
  const offset = query.cursor ? 0 : (page - 1) * query.limit;
  const rows = await db
    .select({
      ...getTableColumns(transactions),
      cursorSort: plan.sortValue ?? sql`null`,
    })
    .from(transactions)
    .where(and(...conditions))
    .orderBy(...plan.orderBy)
    .limit(query.limit + 1)
    .offset(offset);
  const hasMore = rows.length > query.limit;
  const pageRows = rows.slice(0, query.limit);
  const last = pageRows.at(-1);
  const items = await db.transaction(async (tx) =>
    // Stripped before hydration, for the same reason as above: the boundary
    // row's ordering value is all the cursor needs, and `last` still holds it.
    hydrateTransactions(
      tx,
      actor,
      pageRows.map(({ cursorSort: _cursorSort, ...row }) => row),
    ),
  );
  return {
    items,
    nextCursor:
      hasMore && last && plan.cursorValue
        ? encodeCursor({
            key,
            direction: query.direction,
            sort: plan.cursorValue(last),
            id: last.id,
            filters: collectionFingerprint(query),
          })
        : null,
    // Whether this ordering can be resumed at all, said plainly.
    //
    // `nextCursor` is null for two different reasons — this is the last page,
    // or this ordering has no keyset to resume from — and an agent walking a
    // ledger under `sort: "account"` could not tell them apart. It got one page
    // and had to infer from `totalPages` that it was supposed to fall back to
    // numbered paging. This says which world it is in on every page, including
    // the last one, where `nextCursor` is null either way.
    cursorAvailable: Boolean(plan.cursorValue),
    page,
    pageSize: query.limit,
    totalCount,
    totalPages,
  };
}

/** Whether an entry reached one of these accounts through a part of its split. */
const inSomePart = (actor: Actor, accountIds: readonly string[]) =>
  accountIds.length
    ? sql`${transactions.id} = any(${entriesWithPartsIn(
        actor,
        sql.join(
          accountIds.map((id) => sql`${id}::uuid`),
          sql`, `,
        ),
      )})`
    : undefined;

function transactionFilterConditions(actor: Actor, query: BulkTransactionFilter) {
  assertRangeInOrder(query);
  // A report counts a part on the account its entry is on, with its own tags and
  // the entry's. Read any wider, a figure's link opened entries it left out.
  const filed = Boolean(query.categoryId || query.uncategorized);
  const filedPart = query.categoryId
    ? sql`and l.category_id = ${query.categoryId}`
    : query.uncategorized
      ? sql`and l.category_id is null and l.account_id is null`
      : sql.empty();
  const conditions: SQL[] = [eq(transactions.userId, actor.userId)];
  if (!query.includeDeleted) conditions.push(isNull(transactions.deletedAt));
  if (query.start) conditions.push(sql`${transactions.date} >= ${query.start}::date`);
  if (query.end) conditions.push(lte(transactions.date, query.end));
  if (query.type) conditions.push(eq(transactions.type, query.type));
  if (query.categoryId) {
    // An exists rather than a join, so a receipt split two ways across the same
    // category is still one row in the list and counts once toward a mass
    // edit's expected count.
    conditions.push(
      or(
        eq(transactions.categoryId, query.categoryId),
        sql`exists (
          select 1 from transaction_leg l
          where l.user_id = ${transactions.userId}
            and l.transaction_id = ${transactions.id}
            and l.category_id = ${query.categoryId}
            and l.amount <> 0
        )`,
      )!,
    );
  }
  if (query.uncategorized) {
    // What the reports call Uncategorized: a split with an unfiled part, and an
    // entry with no parts at all, which is what null says here, unless it is a
    // balance adjustment, which is waiting for nobody. A part in an account is
    // not unfiled either, because there is nothing to file. The legs with an
    // amount are asked rather than `leg_count`, as everywhere a selection for a
    // mass edit rests on the answer.
    conditions.push(
      ne(transactions.type, "transfer"),
      isNull(transactions.categoryId),
      sql`coalesce((
        select bool_or(l.category_id is null and l.account_id is null) from transaction_leg l
        where l.user_id = ${transactions.userId}
          and l.transaction_id = ${transactions.id}
          and l.amount <> 0
      ), not ${transactions.adjustment})`,
    );
  }
  if (query.templateId) conditions.push(eq(transactions.templateId, query.templateId));
  if (query.payee) {
    conditions.push(isPayee(transactions.payee, query.payee));
  }
  if (query.accountId) {
    conditions.push(
      or(
        eq(transactions.sourceAccountId, query.accountId),
        eq(transactions.destinationAccountId, query.accountId),
        filed ? undefined : inSomePart(actor, [query.accountId]),
      )!,
    );
  }
  if (query.accountIds) {
    conditions.push(
      or(
        inArray(transactions.sourceAccountId, query.accountIds),
        inArray(transactions.destinationAccountId, query.accountIds),
        filed ? undefined : inSomePart(actor, query.accountIds),
      )!,
    );
  }
  if (query.tagIds) {
    // An exists for the reason the category's is: a receipt with the tag on two
    // of its parts is one row, and one toward a mass edit's count.
    const wanted = sql`array[${sql.join(
      query.tagIds.map((id) => sql`${id}::uuid`),
      sql`, `,
    )}]`;
    conditions.push(
      or(
        sql`${transactions.tagIds} && ${wanted}`,
        sql`exists (
          select 1 from transaction_leg l
          where l.user_id = ${transactions.userId}
            and l.transaction_id = ${transactions.id}
            and l.tag_ids && ${wanted}
            and l.amount <> 0
            ${filedPart}
        )`,
      )!,
    );
  }
  if (query.currency) {
    conditions.push(
      or(
        eq(transactions.sourceCurrency, query.currency),
        eq(transactions.destinationCurrency, query.currency),
      )!,
    );
  }
  if (query.search) {
    const pattern = likePattern(query.search);
    conditions.push(
      or(
        ilike(transactions.payee, pattern),
        ilike(transactions.description, pattern),
        ilike(transactions.notes, pattern),
      )!,
    );
  }
  return conditions;
}

/**
 * Which of these transactions are splits, asked of the leg rows themselves.
 *
 * `ledger_transaction.leg_count` would answer faster and is deliberately not
 * used here, where the answer gates a refusal about what a bulk edit may
 * touch. The hydration paths do read `legCount` — as a fetch-avoidance hint
 * for which rows need their legs loaded — so a drifted count already has a
 * visible symptom (a split rendering without its legs); this query keeps the
 * refusal anchored to the rows the money actually sits in either way.
 */
async function splitTransactionIds(
  executor: Database | DbTransaction,
  actor: Actor,
  transactionIds: readonly string[],
): Promise<Set<string>> {
  if (!transactionIds.length) return new Set();
  const rows = await executor
    .selectDistinct({ transactionId: transactionLegs.transactionId })
    .from(transactionLegs)
    .where(
      and(
        eq(transactionLegs.userId, actor.userId),
        inArray(transactionLegs.transactionId, [...transactionIds]),
        ne(transactionLegs.amount, "0"),
      ),
    );
  return new Set(rows.map((row) => row.transactionId));
}

function bulkSelectionSummary(rows: readonly TransactionRow[], splitIds: ReadonlySet<string>) {
  const currencies = new Set<string>();
  let activeCount = 0;
  let deletedCount = 0;
  let transferCount = 0;
  let splitCount = 0;
  for (const row of rows) {
    if (row.deletedAt) deletedCount += 1;
    else activeCount += 1;
    if (row.type === "transfer") transferCount += 1;
    if (splitIds.has(row.id)) splitCount += 1;
    if (row.sourceCurrency) currencies.add(row.sourceCurrency);
    if (row.destinationCurrency) currencies.add(row.destinationCurrency);
  }
  return {
    activeCount,
    deletedCount,
    transferCount,
    splitCount,
    currencies: [...currencies].sort(),
  };
}

/** The summary of a selection, with the split count looked up for it. */
async function bulkSelectionSummaryFor(
  executor: Database | DbTransaction,
  actor: Actor,
  rows: readonly TransactionRow[],
) {
  return bulkSelectionSummary(
    rows,
    await splitTransactionIds(
      executor,
      actor,
      rows.map((row) => row.id),
    ),
  );
}

async function selectBulkFilterRows(
  executor: Database | DbTransaction,
  actor: Actor,
  selection: {
    filter: BulkTransactionFilter;
    excludedIds: readonly string[];
  },
) {
  const conditions = transactionFilterConditions(actor, selection.filter);
  if (selection.excludedIds.length) {
    conditions.push(notInArray(transactions.id, [...selection.excludedIds]));
  }
  const rows = await executor
    .select()
    .from(transactions)
    .where(and(...conditions))
    .orderBy(transactions.id)
    // One past the cap, so the refusal happens in PostgreSQL rather than after
    // a whole ledger has been fetched, fingerprinted and held in memory. An
    // explicit-id selection is bounded by its own schema; a filter is not
    // bounded by anything the caller sends, so it is bounded here.
    .limit(MAX_BULK_SELECTION_ENTRIES + 1);
  if (rows.length > MAX_BULK_SELECTION_ENTRIES) {
    throw validationError(exceedsBulkSelectionCap("transactions"), {
      field: "filter",
      limit: MAX_BULK_SELECTION_ENTRIES,
    });
  }
  return rows;
}

export async function getBulkTransactionSelection(
  actor: Actor,
  input: unknown,
): Promise<BulkTransactionSelectionSnapshot> {
  const parsed = bulkTransactionFilterSelectionRequestSchema.parse(input);
  const rows = await selectBulkFilterRows(getDb(), actor, parsed);
  const { frozen } = await readAccountFreeze(actor);
  // Nothing is frozen on most deployments, and then no part can be in one.
  const legs = frozen.size
    ? await legsByTransaction(
        getDb(),
        actor,
        rows.filter((row) => row.legCount > 0).map((row) => row.id),
      )
    : new Map<string, TransactionLegRow[]>();
  const closed = new Set<string>();
  let frozenCount = 0;
  for (const row of rows) {
    const held = heldAccountIds(row, legs.get(row.id)).filter((id) => frozen.has(id));
    if (held.length) frozenCount += 1;
    for (const id of held) closed.add(id);
  }
  return bulkTransactionSelectionSnapshotSchema.parse({
    count: rows.length,
    fingerprint: selectionFingerprint(rows),
    ...(await bulkSelectionSummaryFor(getDb(), actor, rows)),
    frozenCount,
    frozenAccounts: [...closed].map((id) => ({ id, name: frozen.get(id)! })),
    accountDates: await accountDatesOf(
      getDb(),
      actor,
      rows.map((row) => row.id),
    ),
  });
}

export function applyBulkPatch(
  row: TransactionRow,
  patch: BulkTransactionPatch,
  legs: readonly TransactionLegRow[] = [],
): TransactionDraft {
  if (row.type === "transfer" && (patch.accountId || patch.type)) {
    throw validationError("Bulk account and type changes cannot include transfers", {
      transactionId: row.id,
      fields: ["accountId", "type"],
    });
  }

  const current = patchTags(transactionToDraft(row, legs), patch);
  if ((current.tagIds?.length ?? 0) > MAX_ENTRY_TAGS) {
    throw validationError(
      `That would put more than ${MAX_ENTRY_TAGS} tags on the ${row.payee} transaction of ${row.date}. Take some off it first, or leave it out.`,
      {
        transactionId: row.id,
        payee: row.payee,
        date: row.date,
        limit: MAX_ENTRY_TAGS,
        fields: ["addTagIds", "addTagNames"],
      },
    );
  }
  // A split already says which categories the money went to, one per leg, so
  // there is no single category to set it to and no honest way to guess which
  // leg was meant. Changing the type is refused from the other end: flipping
  // the direction under several legs turns every one of them into a refund at
  // once, which is a claim about what happened rather than a relabeling. Both
  // are refused outright rather than quietly flattening the split, which cannot
  // be undone.
  if (current.legs && (patch.categoryId !== undefined || patch.type)) {
    throw validationError("Bulk category and type changes cannot include split transactions", {
      transactionId: row.id,
      fields: ["categoryId", "type"],
    });
  }
  if (patch.accountId && current.legs?.some((leg) => leg.accountId === patch.accountId)) {
    throw validationError(
      `Part of the ${row.payee} transaction of ${row.date} is already in that account, and a transaction cannot be on an account and have a part in it. Leave that one out, or change its split first.`,
      { transactionId: row.id, payee: row.payee, date: row.date, fields: ["accountId"] },
    );
  }
  const common = {
    date: patch.date ?? current.date,
    payee: patch.payee ?? current.payee,
    description: patch.description !== undefined ? patch.description : current.description,
    // A transfer files under no category and its form shows none, so one put on
    // it here could be neither seen nor taken off, and it stopped the category
    // being deleted. Left as it was; clearing still reaches one that has it.
    categoryId:
      patch.categoryId === undefined || (row.type === "transfer" && patch.categoryId !== null)
        ? current.categoryId
        : patch.categoryId,
    notes: patch.notes !== undefined ? patch.notes : current.notes,
    externalId: current.externalId,
    // Provenance, and a mass edit is not a reason to lose it. Carried here
    // rather than left to the spread: this object is spread last over the
    // deposit and withdrawal shapes, so a field it does not name is a field
    // those two branches drop.
    templateId: current.templateId,
    legs: current.legs,
    tagIds: current.tagIds,
    // Named only where the edit is being described; one being written has none.
    tagNames: current.tagNames,
    links: current.links,
  };
  // An adjustment stays one whichever way it runs, and only the two types that
  // have a side to put it on can hold it.
  const adjustment = current.type === "transfer" ? undefined : current.adjustment;

  if (!patch.type) {
    if (current.type === "deposit") {
      return {
        type: "deposit",
        toAccountId: patch.accountId ?? current.toAccountId,
        amount: current.amount,
        adjustment,
        ...common,
      };
    }
    if (current.type === "withdrawal") {
      return {
        type: "withdrawal",
        fromAccountId: patch.accountId ?? current.fromAccountId,
        amount: current.amount,
        adjustment,
        ...common,
      };
    }
    return { ...current, ...common };
  }

  const currentAccountId =
    current.type === "deposit"
      ? current.toAccountId
      : current.type === "withdrawal"
        ? current.fromAccountId
        : patch.type === "deposit"
          ? current.toAccountId
          : current.fromAccountId;
  const amount =
    current.type === "transfer"
      ? patch.type === "deposit"
        ? (current.destinationAmount ?? current.sourceAmount)
        : current.sourceAmount
      : current.amount;
  const accountId = patch.accountId ?? currentAccountId;
  return patch.type === "deposit"
    ? {
        type: "deposit",
        toAccountId: accountId,
        amount,
        adjustment,
        ...common,
      }
    : {
        type: "withdrawal",
        fromAccountId: accountId,
        amount,
        adjustment,
        ...common,
      };
}

/** Every account a draft would touch: the ones it is on, and the ones its parts name. */
function draftAccountIds(draft: TransactionDraft) {
  if (draft.type === "transfer") return [draft.fromAccountId, draft.toAccountId];
  const own = draft.type === "deposit" ? draft.toAccountId : draft.fromAccountId;
  return [own, ...partAccountIds(draft.legs)];
}

type BulkEditPlan = {
  before: TransactionRow;
  legs: readonly TransactionLegRow[];
  draft: TransactionDraft;
  prepared: PreparedTransaction;
  unchanged: boolean;
};

function assertExpectedFilterSnapshot(
  selection: Extract<BulkTransactionEditInput["selection"], { mode: "filter" }>,
  rows: readonly TransactionRow[],
) {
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

const bulkSelectionSize = (selection: BulkTransactionEditInput["selection"]) =>
  selection.mode === "ids" ? selection.items.length : selection.expectedCount;

function normalizedBulkSelection(selection: BulkTransactionEditInput["selection"]) {
  if (selection.mode === "ids") {
    return {
      mode: selection.mode,
      items: [...selection.items].sort((left, right) => left.id.localeCompare(right.id)),
    };
  }
  return {
    ...selection,
    excludedIds: [...selection.excludedIds].sort(),
  };
}

export async function selectBulkSnapshot(
  tx: DbTransaction,
  actor: Actor,
  selection: BulkTransactionEditInput["selection"],
) {
  if (selection.mode === "filter") {
    const rows = await selectBulkFilterRows(tx, actor, selection);
    assertExpectedFilterSnapshot(selection, rows);
    return rows;
  }

  const ids = selection.items.map((item) => item.id);
  const rows = await tx
    .select()
    .from(transactions)
    .where(and(eq(transactions.userId, actor.userId), inArray(transactions.id, ids)))
    .orderBy(transactions.id);
  if (rows.length !== ids.length) {
    // "They may have been deleted" was false here: deleting voids an entry and
    // the row stays, and this read does not filter deleted rows, so an id that
    // misses is one that was never in this ledger. The ids travel back so an
    // agent sending ten thousand is not left to find the one by listing.
    const found = new Set(rows.map((row) => row.id));
    throw notFound(
      "One or more of those transactions were not found. Reload the list and try again.",
      { transactionIds: ids.filter((id) => !found.has(id)) },
      "These transaction ids are not in this ledger, and details.transactionIds lists them. A deleted entry is still found, so each is an id that was never here. Use ids from list_transactions and send the call again without them.",
    );
  }
  const expectedVersions = new Map(selection.items.map((item) => [item.id, item.expectedVersion]));
  const staleItems = rows
    .filter((row) => expectedVersions.get(row.id) !== row.version)
    .map((row) => ({
      id: row.id,
      expectedVersion: expectedVersions.get(row.id),
      currentVersion: row.version,
    }));
  if (staleItems.length) throw staleVersion({ items: staleItems });
  return rows;
}

/** Which rows of a selection a batch is part of, and the keys its rows have taken. */
type BulkEditClaims = {
  selected: ReadonlySet<string>;
  // The origin rides beside the id, so two entries a Simple Balance file
  // brought from two separate commits — which share a key exactly when they
  // look alike — are not refused as one entry twice (`findDuplicate`).
  byKey: Map<string, BulkEditClaim>;
};
type BulkEditClaim = { origin: string | null; moved: boolean; row: AlikeRow };

type AlikeRow = {
  id: string;
  date: string;
  payee: string;
  amount: string;
  currency: string;
};

/** The row, or what was joined into it (`said`): half of a transfer, or a part's own line. */
const alikeRow = (
  row: TransactionRow,
  said: Pick<TransactionDraft, "type" | "date" | "payee"> & { amount?: string } = row,
): AlikeRow => {
  const arrived = row.sourceAmount === null || (said.type === "deposit" && row.destinationAmount);
  return {
    id: row.id,
    date: said.date,
    payee: said.payee,
    // A line joined to one part of a split is for that part and not for the
    // whole, and a split has one currency.
    amount: canonicalDecimal(
      row.type !== "transfer" && said.amount !== undefined
        ? said.amount
        : (arrived ? row.destinationAmount : row.sourceAmount)!,
    ),
    currency: (arrived ? row.destinationCurrency : row.sourceCurrency)!,
  };
};

async function assertBulkDuplicatesAllowed(
  tx: DbTransaction,
  actor: Actor,
  plans: readonly BulkEditPlan[],
  allowDuplicates: boolean,
  { selected: selectedIds, byKey: selectedByKey }: BulkEditClaims,
) {
  const writtenDates = new Set<string>();
  for (const { before, legs, draft } of plans) {
    if (before.deletedAt !== null) continue;
    const { claims, repeats } = duplicateClaims(draft);
    // Asked only of a row whose money or payee this changes, as an edit of one
    // row asks it (`updateTransaction`). Two that were alike before are not
    // made duplicates by a note on either.
    const moved = comparedBy(transactionToDraft(before, legs)).join() !== comparedBy(draft).join();
    const seen = repeats
      .map((key) => selectedByKey.get(key))
      .find(
        (held) =>
          held !== undefined &&
          (moved || held.moved) &&
          !importOriginsDiffer(held.origin, before.importOrigin),
      );
    const row = alikeRow(before, draft);
    if (seen && !allowDuplicates) {
      throw duplicate("Two selected transactions appear to be duplicates", {
        transactionId: before.id,
        duplicateOfSelectedId: seen.row.id,
        rows: [row, seen.row],
      });
    }
    for (const key of claims) {
      const held = selectedByKey.get(key);
      if (!held || (moved && !held.moved)) {
        selectedByKey.set(key, { row, origin: before.importOrigin, moved });
      }
    }
    // Every duplicate key begins with the draft's own date, so a row on any
    // other date cannot collide with any of these plans. Narrowing to the dates
    // being written is therefore exact rather than a heuristic, and it turns a
    // read of the whole ledger into an indexed read of the days it touches.
    if (moved) writtenDates.add(draft.date);
  }
  if (allowDuplicates || !writtenDates.size) return;

  const activeRows = await tx
    .select()
    .from(transactions)
    .where(
      and(
        eq(transactions.userId, actor.userId),
        isNull(transactions.deletedAt),
        inArray(transactions.date, [...writtenDates]),
      ),
    )
    .orderBy(transactions.id);
  const refuseAlike = (row: AlikeRow, keys: readonly string[], origin: string | null) => {
    const collided = keys
      .map((key) => selectedByKey.get(key))
      .find(
        (seen) =>
          seen?.moved && seen.row.id !== row.id && !importOriginsDiffer(seen.origin, origin),
      );
    if (collided) {
      throw duplicate("A selected transaction matches another transaction", {
        transactionId: collided.row.id,
        duplicateOfId: row.id,
        rows: [collided.row, row],
      });
    }
  };
  const others = activeRows.filter((row) => !selectedIds.has(row.id));
  // Only a split has parts, and only for what they put on another account.
  const legsOf = await legsByTransaction(
    tx,
    actor,
    others.filter((row) => row.legCount > 0).map((row) => row.id),
  );
  for (const row of others) {
    refuseAlike(
      alikeRow(row),
      duplicateClaims(transactionToDraft(row, legsOf.get(row.id))).repeats,
      row.importOrigin,
    );
  }
  // And the halves that went into a transfer, which say a day and a payee that
  // no entry does (`findDuplicate`). The transfer may be selected itself: an
  // edit of it leaves the half as it was.
  const halves = await tx
    .select({ half: stagedTransactions, entry: transactions })
    .from(stagedTransactions)
    .innerJoin(
      transactions,
      and(
        eq(transactions.userId, stagedTransactions.userId),
        eq(transactions.id, stagedTransactions.committedTransactionId),
      ),
    )
    .where(
      and(
        eq(stagedTransactions.userId, actor.userId),
        eq(stagedTransactions.status, "joined"),
        inArray(sql`${stagedTransactions.draft} ->> 'date'`, [...writtenDates]),
        stillHoldsTheHalf(actor.userId),
        isNull(transactions.deletedAt),
      ),
    )
    .orderBy(stagedTransactions.id);
  for (const { half, entry } of halves) {
    const said = half.draft as TransactionDraft;
    const whole = { ...transactionToDraft(entry), date: said.date, payee: said.payee };
    refuseAlike(
      alikeRow(entry, said),
      [...transactionDuplicateKeys(said), transactionHeuristicDuplicateKey(whole)],
      half.importOrigin,
    );
  }
}

type SelectedTransaction = { id: string; version: number };

/** What a bulk result says about its selection, settled before any of it is written. */
async function describeBulkSelection(
  tx: DbTransaction,
  actor: Actor,
  selection: BulkTransactionEditInput["selection"],
  patch: BulkTransactionPatch | null,
) {
  const rows = await selectBulkSnapshot(tx, actor, selection);
  if (!rows.length) throw validationError("Select at least one transaction");
  const refs = rows.map(({ id, version }): SelectedTransaction => ({ id, version }));
  return {
    rows,
    refs,
    summary: {
      selectionCount: rows.length,
      selectionFingerprint: selectionFingerprint(rows),
      ...(await bulkSelectionSummaryFor(tx, actor, rows)),
      ...(await agreedAccountWarnings(tx, actor, { ids: refs.map((ref) => ref.id) }, patch)),
    },
  };
}

/** The transactions a batch names, each still at the version it was selected at. */
async function selectedTransactions(
  tx: DbTransaction,
  actor: Actor,
  refs: readonly SelectedTransaction[],
  lockRows = false,
) {
  const query = tx
    .select()
    .from(transactions)
    .where(
      and(
        eq(transactions.userId, actor.userId),
        inArray(
          transactions.id,
          refs.map((ref) => ref.id),
        ),
      ),
    )
    .orderBy(transactions.id);
  const rows = lockRows ? await query.for("update") : await query;
  const found = new Map(rows.map((row) => [row.id, row]));
  for (const { id, version } of refs) {
    const row = found.get(id);
    if (row?.version !== version) {
      throw staleVersion({ id, ...(row ? { currentVersion: row.version } : {}) });
    }
  }
  return rows;
}

/**
 * Every account a batch touches, held before its rows go in one at a time. A
 * row that has changed is refused in its turn and not here.
 */
async function holdAccountsOf(
  tx: DbTransaction,
  actor: Actor,
  refs: readonly SelectedTransaction[],
  onto?: string,
) {
  const ids = refs.map((ref) => ref.id);
  const rows = await tx
    .select()
    .from(transactions)
    .where(and(eq(transactions.userId, actor.userId), inArray(transactions.id, ids)));
  const legs = await legsByTransaction(tx, actor, ids);
  await lockAccountReferences(tx, actor, [
    ...rows.flatMap((row) => heldAccountIds(row, legs.get(row.id))),
    ...(onto ? [onto] : []),
  ]);
}

/**
 * A category running against an entry's direction makes it a refund, which
 * moves the other half of it from income to expense or back. That is a
 * decision about what happened, and made across a filtered selection it
 * would move money between the two counter-accounts for rows nobody looked
 * at. Refused for the same reason a bulk edit will not flatten a split: not
 * because it cannot be done, but because it cannot be done silently.
 *
 * The check covers both halves of the pair: a patched category against
 * each row's direction, and a patched direction against each row's
 * *retained* category. It used to run only when the patch named a
 * category, so `patch: { type: "withdrawal" }` over deposits that carry
 * income categories flipped every one into a refund with no refusal — the
 * identical reversal the categoryId branch exists to stop, arriving
 * through the other field.
 */
export function assertNoneBecomeRefunds(
  rows: readonly { type: TransactionType; kinds: readonly CategoryKind[] }[],
  patch: { categoryId?: string | null; type?: EntryType },
  what = "transactions",
) {
  if (!patch.categoryId && patch.type === undefined) return;
  const reversed = rows.filter((row) => row.kinds.some((kind) => reversesEntry(row.type, kind)));
  if (!reversed.length) return;
  throw validationError(
    patch.categoryId
      ? `That category runs against the direction of ${reversed.length} of these ${what}, which would make each one a refund. Change those individually.`
      : `That direction runs against the category on ${reversed.length} of these ${what}, which would make each one a refund. Change those individually.`,
    {
      fields: [patch.categoryId ? "categoryId" : "type"],
      reversedCount: reversed.length,
    },
  );
}

/** The direction and the category each row would have, for the check above. */
const asPatched = (
  rows: readonly TransactionRow[],
  patch: BulkTransactionPatch,
  references: LedgerReferences,
) =>
  rows.map((row) => {
    const categoryId = patch.categoryId ?? row.categoryId;
    const kind = categoryId ? references.categories.get(categoryId)?.kind : undefined;
    return { type: patch.type ?? row.type, kinds: kind ? [kind] : [] };
  });

/** What one batch of the edit would write, or with `write` is about to. */
async function planBulkEdits(
  tx: DbTransaction,
  actor: Actor,
  refs: readonly SelectedTransaction[],
  { patch: asked, allowDuplicates }: BulkTransactionEditInput,
  claims: BulkEditClaims,
  write: boolean,
) {
  const snapshotRows = await selectedTransactions(tx, actor, refs);
  const snapshotLegs = await legsByTransaction(
    tx,
    actor,
    snapshotRows.map((row) => row.id),
  );
  const snapshotDrafts = snapshotRows.map((row) => ({
    row,
    draft: applyBulkPatch(row, asked, snapshotLegs.get(row.id)),
  }));

  const editedAccountIds = snapshotDrafts.flatMap(({ row, draft }) => [
    ...heldAccountIds(row, snapshotLegs.get(row.id)),
    ...draftAccountIds(draft),
  ]);
  await lockAccountReferences(tx, actor, editedAccountIds);
  // Both ends of the move, and the whole request or none of it.
  const freeze = await accountFreeze(tx, actor);
  const onto = asked.accountId;
  assertAccountsWritable(
    freeze,
    editedAccountIds,
    // No row left out makes an account they are all moved to a usable one.
    onto && freeze.frozen.has(onto) ? undefined : "transactions",
  );
  // A split row carries its categories on the legs, with `categoryId` null
  // on both the row and the draft — so the legs are part of the question,
  // exactly as `lockStagedDraftReferences` already reads them for staged
  // rows. Missing them here skipped this lock, and `prepareTransaction`
  // then took it per row *after* the payee lock below: the ABBA inversion
  // the ordering comment in helpers.ts exists to prevent.
  if (
    patchesTags(asked) ||
    snapshotDrafts.some(
      ({ row, draft }) =>
        Boolean(row.categoryId || draft.categoryId) ||
        draft.legs?.some((leg) => leg.categoryId) ||
        namesATag(draft),
    )
  ) {
    await lockCategoryNamespace(tx, actor);
  }
  await lockPayeeNamespace(tx, actor);
  await lockTransactionDuplicateKeys(
    tx,
    actor,
    snapshotDrafts.filter(({ row }) => row.deletedAt === null).map(({ draft }) => draft),
  );

  // Under the locks, and the rows themselves held where they are about to be
  // written.
  const rows = write ? await selectedTransactions(tx, actor, refs, true) : snapshotRows;
  const legsOf = write
    ? await legsByTransaction(
        tx,
        actor,
        rows.map((row) => row.id),
      )
    : snapshotLegs;
  // Read once for the whole batch. A mass edit changes no account, no
  // category and no template, so what prepareTransaction would look up per
  // row cannot change underneath the loop, and looking it up per row was
  // three round trips each for an answer already in hand.
  const references = await loadLedgerReferences(tx, actor);
  const patch = await settleTagPatch(tx, actor, asked, references.tags, write);
  assertNoneBecomeRefunds(asPatched(rows, patch, references), patch);
  const sides = await heldSides(
    tx,
    actor,
    rows.map((row) => row.id),
  );

  const plans: BulkEditPlan[] = [];
  for (const before of rows) {
    const legs = legsOf.get(before.id) ?? [];
    const draft = applyBulkPatch(before, patch, legs);
    const prepared = await prepareTransaction(tx, actor, draft, {
      references,
      storedTemplateId: before.templateId,
      heldSide: sameLabels(transactionToDraft(before, legs), draft)
        ? sides.get(before.id)
        : undefined,
      allowedArchivedAccountIds: new Set(heldAccountIds(before, legs)),
      // A category archived since the entry was written still has to be
      // allowed through, or a mass date change fails on a split whose
      // categories were cleaned up months ago.
      allowedArchivedCategoryIds: new Set(
        [before.categoryId, ...legs.map((leg) => leg.categoryId)].filter(
          (id): id is string => id !== null,
        ),
      ),
      // Only a batch that is about to post opens a counter-account.
      ...(write ? {} : { systemAccounts: "lookup" as const }),
    });
    if (patch.accountId && before.type !== "transfer") {
      const previousCurrency =
        before.type === "deposit" ? before.destinationCurrency : before.sourceCurrency;
      const targetCurrency =
        draft.type === "deposit"
          ? prepared.transaction.destinationCurrency
          : prepared.transaction.sourceCurrency;
      if (previousCurrency !== targetCurrency) {
        throw validationError(
          "Bulk account changes must keep the transaction's existing currency",
          {
            transactionId: before.id,
            previousCurrency,
            targetCurrency,
          },
        );
      }
    }
    plans.push({
      before,
      legs,
      prepared,
      draft: { ...draft, payee: prepared.transaction.payee },
      // A row the patch leaves exactly as it was is not written, the way a
      // single unchanged save is not: setting a category on a hundred rows
      // that forty already had bumped all hundred, and every form holding
      // one of the forty went stale over nothing.
      unchanged: changesNothing(before, legs, prepared),
    });
  }
  // Every one, changed or not: a selected row is looked for here and not among
  // the rest of the books, and one the patch leaves alone is still in them.
  await assertBulkDuplicatesAllowed(tx, actor, plans, allowDuplicates, claims);
  return plans;
}

const bulkEditItem = ({ before, draft, unchanged }: BulkEditPlan) => ({
  id: before.id,
  previousVersion: before.version,
  nextVersion: unchanged ? before.version : before.version + 1,
  type: draft.type,
  date: draft.date,
  payee: draft.payee,
});

async function writeBulkEdits(tx: DbTransaction, actor: Actor, plans: readonly BulkEditPlan[]) {
  const changing = plans.filter((plan) => !plan.unchanged);
  const now = new Date();
  const updatedRows: TransactionRow[] = [];
  for (const { before, prepared } of changing) {
    const [updated] = await tx
      .update(transactions)
      .set({
        ...transactionShapeColumns(prepared.transaction),
        externalId: before.externalId,
        version: before.version + 1,
        updatedAt: now,
      })
      .where(
        and(
          eq(transactions.id, before.id),
          eq(transactions.userId, actor.userId),
          eq(transactions.version, before.version),
        ),
      )
      .returning();
    if (!updated) throw staleVersion({ id: before.id });
    updatedRows.push(updated);
  }

  for (const { before, prepared } of changing) {
    const legIds = await resyncLegs(tx, actor, before.id, prepared.legs);
    // A deleted row keeps its labels editable and its ledger void.
    await repostTransaction(
      tx,
      actor,
      before.id,
      before.deletedAt ? [] : withLegIds(prepared.postings, legIds, before.id),
    );
  }
  const editedLegs = await legsByTransaction(
    tx,
    actor,
    changing.map((plan) => plan.before.id),
  );
  // One insert for the batch rather than one per row. They land in this
  // transaction either way, so a round trip each bought nothing.
  await writeAuditMany(
    tx,
    actor,
    changing.map(({ before, legs }, index) => ({
      entityType: "transaction",
      entityId: before.id,
      operation: "bulk_update",
      before: auditedTransaction(before, legs),
      after: auditedTransaction(updatedRows[index]!, editedLegs.get(before.id) ?? []),
    })),
  );

  // The same rule the single-row edit applies, which this path did not: a
  // category every one of these rows has just moved off, and that nothing else
  // uses, goes with the edit. Recategorizing a hundred rows one at a time
  // cleared the category behind them; doing it in one request left it standing.
  // A batch at a time is right too: rows still to come count as uses.
  await pruneOrphanedCategories(
    tx,
    actor,
    changing.flatMap(({ before, legs }, index) =>
      categoriesReleasedBy(
        { categoryId: before.categoryId, legs },
        {
          categoryId: updatedRows[index]!.categoryId,
          legs: editedLegs.get(before.id) ?? [],
        },
      ),
    ),
  );
  await pruneOrphanedTags(
    tx,
    actor,
    changing.flatMap(({ before, legs }, index) =>
      tagsReleasedBy(
        { ...before, legs },
        { ...updatedRows[index]!, legs: editedLegs.get(before.id) ?? [] },
      ),
    ),
  );
}

type BulkItem = ReturnType<typeof bulkEditItem>;

/**
 * The first two hundred of a filtered selection, which nobody named row by row,
 * and every row of one that was named.
 */
const shownItems = (mode: BulkTransactionEditInput["selection"]["mode"], items: BulkItem[]) =>
  mode === "filter" ? items.slice(0, 200) : items;

export async function bulkEditTransactions(
  actor: Actor,
  input: unknown,
  transaction?: DbTransaction,
): Promise<BulkTransactionEditResult> {
  const parsed = bulkTransactionEditSchema.parse(input);
  const { selection, patch, allowDuplicates } = parsed;
  const total = bulkSelectionSize(selection);

  const settle = async (read: Reading, divided: boolean) => {
    const { rows, refs, summary } = await read(async (tx) => {
      const described = await describeBulkSelection(tx, actor, selection, patch);
      const ids = described.refs.map((ref) => ref.id);
      const legs = await legsByTransaction(tx, actor, ids);
      const references = await loadLedgerReferences(tx, actor);
      const settled = await settleTagPatch(tx, actor, patch, references.tags, false);
      // For its refusals of a transfer, a split and too many tags, over the
      // whole selection.
      for (const row of described.rows) applyBulkPatch(row, settled, legs.get(row.id));
      assertNoneBecomeRefunds(asPatched(described.rows, patch, references), patch);
      return described;
    });
    const items: BulkItem[] = [];
    let changing = 0;
    if (divided || parsed.dryRun) {
      const claims: BulkEditClaims = {
        selected: new Set(rows.map((row) => row.id)),
        byKey: new Map(),
      };
      for (const chunk of chunksOf(refs)) {
        const plans = await read((tx) => planBulkEdits(tx, actor, chunk, parsed, claims, false));
        items.push(...plans.map(bulkEditItem));
        changing += plans.filter((plan) => !plan.unchanged).length;
      }
    }
    return { refs, summary, items: shownItems(selection.mode, items), changing };
  };

  const answer = (
    { summary }: Pick<Awaited<ReturnType<typeof settle>>, "summary">,
    items: BulkItem[],
    updatedCount: number,
  ) =>
    bulkTransactionEditResultSchema.parse({
      updatedCount,
      dryRun: parsed.dryRun,
      ...summary,
      itemsTruncated: items.length !== summary.selectionCount,
      items,
    });

  if (parsed.dryRun) {
    const planned = await rehearse(total, settle);
    return answer(planned, planned.items, planned.changing);
  }

  const { answer: edited } = await inBatches(
    {
      actor,
      operation: "transaction.bulk_edit",
      key: parsed.idempotencyKey,
      payload: { selection: normalizedBulkSelection(selection), patch, allowDuplicates },
      rows: total,
      unfinished: (written) => ({
        message: `${written.toLocaleString("en-US")} of ${total.toLocaleString("en-US")} transactions were changed before that. Apply the same change again to finish.`,
        forAgent: `${written} of ${total} transactions were changed before that. Send the same call again, with the same idempotencyKey, to finish the rest.`,
      }),
    },
    async (batches) => {
      const { refs, summary } = await batches.plan(async (read) => {
        const settled = await settle(read, batches.divided);
        return { refs: settled.refs, summary: settled.summary };
      });
      const selected = new Set(refs.map((ref) => ref.id));
      const items = await writeRows(
        batches,
        refs,
        async (tx, batch) => {
          const claims = { selected, byKey: new Map() };
          const plans = await planBulkEdits(tx, actor, batch, parsed, claims, true);
          await writeBulkEdits(tx, actor, plans);
          return plans.map(bulkEditItem);
        },
        {
          rows: "transactions",
          done: "changed",
          agent: "Call list_transactions to read them again.",
          // Rows, not calls. One mass edit of four thousand rows and four
          // thousand single edits are the same amount of ledger changing, and
          // a counter that said "1" for the first would make the busiest thing
          // this product does look like the quietest. Rows the patch left as
          // they were changed nothing and count nothing.
          counted: (done) =>
            ledgerWrites.inc(
              { operation: "bulk_edit" },
              done.filter((item) => item.nextVersion !== item.previousVersion).length,
            ),
        },
        async (tx, batch) => {
          await holdAccountsOf(tx, actor, batch, patch.accountId);
          await lockCategoryNamespace(tx, actor);
        },
      );
      return answer(
        { summary },
        shownItems(selection.mode, items),
        items.filter((item) => item.nextVersion !== item.previousVersion).length,
      );
    },
    transaction,
  );
  return edited;
}

type DeletedItem = BulkItem & { deleted: boolean };

/** What one batch of the delete would void, or with `write` is about to. */
async function planBulkDelete(
  tx: DbTransaction,
  actor: Actor,
  refs: readonly SelectedTransaction[],
  write: boolean,
) {
  const selected = await selectedTransactions(tx, actor, refs);
  const legs = await legsByTransaction(
    tx,
    actor,
    selected.filter((row) => row.legCount > 0).map((row) => row.id),
  );
  const accountIds = selected.flatMap((row) => heldAccountIds(row, legs.get(row.id)));
  await lockAccountReferences(tx, actor, accountIds);
  // Refused whole, never skipped: a mass delete that quietly left some rows
  // alone would report a count nobody could account for, and AGENTS.md asks
  // for a refusal rather than a partial.
  assertAccountsWritable(await accountFreeze(tx, actor), accountIds, "transactions");
  return selectedTransactions(tx, actor, refs, write);
}

const deletedItem = (row: TransactionRow): DeletedItem => ({
  id: row.id,
  previousVersion: row.version,
  nextVersion: row.version + 1,
  type: row.type,
  date: row.date,
  payee: row.payee,
  deleted: row.deletedAt === null,
});

async function voidTransactions(tx: DbTransaction, actor: Actor, rows: readonly TransactionRow[]) {
  const now = new Date();
  const deleted: { before: TransactionRow; after: unknown }[] = [];
  for (const before of rows) {
    if (before.deletedAt !== null) continue;
    const [updated] = await tx
      .update(transactions)
      .set({
        deletedAt: now,
        version: before.version + 1,
        updatedAt: now,
      })
      .where(
        and(
          eq(transactions.id, before.id),
          eq(transactions.userId, actor.userId),
          eq(transactions.version, before.version),
        ),
      )
      .returning();
    if (!updated) throw staleVersion({ id: before.id });
    await repostTransaction(tx, actor, before.id, []);
    deleted.push({ before, after: auditedRow(updated) });
  }
  // Collected rather than sent per row, for the same reason as the edit above.
  await writeAuditMany(
    tx,
    actor,
    deleted.map(({ before, after }) => ({
      entityType: "transaction",
      entityId: before.id,
      operation: "bulk_delete",
      before: auditedRow(before),
      after,
    })),
  );
}

/**
 * Soft-delete every selected transaction. Selection safety matches
 * `bulkEditTransactions`: explicit ids carry their expected version, and a
 * filter selection is re-resolved and fingerprinted before anything is written.
 * Rows already deleted are left untouched so a repeat delete is a no-op rather
 * than a version bump.
 */
export async function bulkDeleteTransactions(
  actor: Actor,
  input: unknown,
  transaction?: DbTransaction,
): Promise<BulkTransactionEditResult> {
  const parsed = bulkTransactionDeleteSchema.parse(input);
  const { selection } = parsed;
  const total = bulkSelectionSize(selection);

  const settle = async (read: Reading, divided: boolean) => {
    const { refs, summary } = await read((tx) => describeBulkSelection(tx, actor, selection, null));
    const items: DeletedItem[] = [];
    if (divided || parsed.dryRun) {
      for (const chunk of chunksOf(refs)) {
        const rows = await read((tx) => planBulkDelete(tx, actor, chunk, false));
        items.push(...rows.map(deletedItem));
      }
    }
    return { refs, summary, items };
  };

  const answer = (
    summary: Awaited<ReturnType<typeof settle>>["summary"],
    items: readonly DeletedItem[],
  ) => {
    const planned = items
      .filter((item) => item.deleted)
      .map(({ deleted: _deleted, ...item }) => item);
    const shown = shownItems(selection.mode, planned);
    return bulkTransactionEditResultSchema.parse({
      updatedCount: planned.length,
      dryRun: parsed.dryRun,
      ...summary,
      itemsTruncated: shown.length !== planned.length,
      items: shown,
    });
  };

  if (parsed.dryRun) {
    const { summary, items } = await rehearse(total, settle);
    return answer(summary, items);
  }

  const { answer: removed } = await inBatches(
    {
      actor,
      operation: "transaction.bulk_delete",
      key: parsed.idempotencyKey,
      payload: { selection: normalizedBulkSelection(selection), operation: "delete" },
      rows: total,
      unfinished: (written) => ({
        message: `${written.toLocaleString("en-US")} of ${total.toLocaleString("en-US")} transactions were deleted before that. Delete the same selection again to finish.`,
        forAgent: `${written} of ${total} transactions were deleted before that. Send the same call again, with the same idempotencyKey, to finish the rest.`,
      }),
    },
    async (batches) => {
      const { refs, summary } = await batches.plan(async (read) => {
        const settled = await settle(read, batches.divided);
        return { refs: settled.refs, summary: settled.summary };
      });
      const items = await writeRows(
        batches,
        refs,
        async (tx, batch) => {
          const rows = await planBulkDelete(tx, actor, batch, true);
          await voidTransactions(tx, actor, rows);
          return rows.map(deletedItem);
        },
        {
          rows: "transactions",
          done: "deleted",
          agent: "Call list_transactions to read them again.",
          counted: (done) =>
            ledgerWrites.inc(
              { operation: "bulk_delete" },
              done.filter((item) => item.deleted).length,
            ),
        },
        (tx, batch) => holdAccountsOf(tx, actor, batch),
      );
      return answer(summary, items);
    },
    transaction,
  );
  return removed;
}

/**
 * `apart` is an undone join's alone: what the entry was before it was a
 * transfer, which its postings and its own row no longer say. It has the side
 * of the books it was on, and a template that may have been deleted since.
 * `joinedTemplateId` is a join's alone: the template the waiting half named, for
 * an entry that names none.
 */
export async function updateTransaction(
  actor: Actor,
  id: string,
  input: unknown,
  {
    apart,
    joinedTemplateId,
  }: {
    apart?: { heldSide: OtherHalfKind | undefined; templateId: string | null };
    joinedTemplateId?: string;
  } = {},
  transaction?: DbTransaction,
) {
  const { draft, expectedVersion, allowDuplicate } = transactionUpdateSchema.parse(input);
  let wrote = true;
  const updated = await withTransaction(transaction, async (tx): Promise<WrittenTransaction> => {
    const [before] = await tx
      .select()
      .from(transactions)
      .where(and(eq(transactions.id, id), eq(transactions.userId, actor.userId)))
      .limit(1);
    if (!before) throw notFound("Transaction not found");
    if (before.version !== expectedVersion) throw staleVersion({ currentVersion: before.version });
    const beforeLegs = (await legsByTransaction(tx, actor, [before.id])).get(before.id);
    const stored = transactionToDraft(before, beforeLegs);
    const kept = withWhatItKeeps(stored, draft);
    if (!apart && (before.type === "transfer" || beforeLegs)) {
      const joined = { column: "committedTransactionId", ids: [id] } as const;
      await assertKeepsJoinedHalf(tx, actor, joined, { before: stored, after: kept });
    }
    const allowedArchivedAccountIds = new Set(heldAccountIds(before, beforeLegs));
    // `prepareTransaction` below checks the accounts the draft names. These are
    // the ones it may be moving OFF, which only the stored row knows and which
    // a move changes just as much.
    assertAccountsWritable(await accountFreeze(tx, actor), allowedArchivedAccountIds);
    // An undone join goes back to the category it was filed under, archived since
    // or not, as any other edit of an entry may keep the one it has.
    const allowedArchivedCategoryIds = new Set(
      [
        before.categoryId,
        apart ? draft.categoryId : null,
        ...(beforeLegs ?? []).map((leg) => leg.categoryId),
      ].filter((id): id is string => typeof id === "string"),
    );
    // Accounts before the category namespace, as in helpers.ts. The entry may
    // be moving between accounts, so both sides of the move are locked.
    await lockAccountReferences(tx, actor, [
      ...draftAccountIds(kept),
      ...allowedArchivedAccountIds,
    ]);
    // The category namespace too, whenever the stored entry names a category,
    // and not only when the new draft does. Moving an entry off its category
    // prunes that category at the end, which takes this lock — after the payee
    // lock `prepareTransaction` takes — and a create naming a category takes
    // the two the other way round: the ABBA inversion helpers.ts orders against,
    // which `bulkEditTransactions` already closed for the rows it reads.
    if (allowedArchivedCategoryIds.size || namesATag(stored)) {
      await lockCategoryNamespace(tx, actor);
    }
    const resolvedDraft = await resolveDraftTags(
      tx,
      actor,
      await resolveDraftCategory(tx, actor, kept),
    );
    const prepared = await prepareTransaction(tx, actor, resolvedDraft, {
      allowedArchivedAccountIds,
      allowedArchivedCategoryIds,
      storedTemplateId: apart ? apart.templateId : (before.templateId ?? joinedTemplateId),
      heldSide: apart
        ? apart.heldSide
        : sameLabels(stored, resolvedDraft)
          ? (await heldSides(tx, actor, [id])).get(id)
          : undefined,
    });
    if (changesNothing(before, beforeLegs ?? [], prepared)) {
      wrote = false;
      return hydrateTransaction(tx, actor, before);
    }
    // Asked only about what has changed. An entry that was let in beside one
    // like it, or that is half of a transfer written before the two were
    // compared, is not made a duplicate by a corrected note, and refusing it
    // left such an entry with nothing about it that could be edited. Nor is it
    // by a corrected reference, which can only repeat another reference, and not
    // the one beside it that was here before.
    const asked = new Set(comparedBy(stored));
    const changed = new Set(comparedBy(resolvedDraft).filter((key) => !asked.has(key)));
    if (changed.size) {
      await assertDuplicateAllowed(
        tx,
        actor,
        resolvedDraft,
        allowDuplicate,
        id,
        before.importOrigin,
        changed,
      );
    }
    const [updated] = await tx
      .update(transactions)
      .set({
        ...transactionShapeColumns(prepared.transaction),
        externalId: prepared.transaction.externalId ?? null,
        version: expectedVersion + 1,
        updatedAt: new Date(),
      })
      .where(
        and(
          eq(transactions.id, id),
          eq(transactions.userId, actor.userId),
          eq(transactions.version, expectedVersion),
        ),
      )
      .returning();
    if (!updated) throw staleVersion();
    const legIds = await resyncLegs(tx, actor, id, prepared.legs);
    // Editing a deleted entry keeps it deleted: the labels change, the ledger
    // stays void until it is restored.
    const added = await repostTransaction(
      tx,
      actor,
      id,
      updated.deletedAt ? [] : withLegIds(prepared.postings, legIds, id),
    );
    const afterLegs = (await legsByTransaction(tx, actor, [id])).get(id) ?? [];
    await writeAudit(tx, actor, {
      entityType: "transaction",
      entityId: id,
      operation: "update",
      before: auditedTransaction(before, beforeLegs ?? []),
      after: auditedTransaction(updated, afterLegs),
    });
    // A category or a tag this entry has stopped using, and that nothing else
    // uses, goes with the edit. Only what it moved off is considered, so a category
    // standing empty on purpose is left where it is.
    await pruneOrphanedCategories(
      tx,
      actor,
      categoriesReleasedBy(
        { categoryId: before.categoryId, legs: beforeLegs ?? [] },
        { categoryId: updated.categoryId, legs: afterLegs },
      ),
    );
    await pruneOrphanedTags(
      tx,
      actor,
      tagsReleasedBy({ ...before, legs: beforeLegs ?? [] }, { ...updated, legs: afterLegs }),
    );
    return {
      ...(await hydrateTransaction(tx, actor, updated)),
      ...(await agreedBalanceWarnings(tx, actor, added)),
    };
  });
  if (wrote) countAfterCommit(transaction, () => ledgerWrites.inc({ operation: "update" }));
  return updated;
}

/**
 * `options` is a move's alone, as an argument rather than a field. A move
 * writes a deleted entry and voids it again, so it is history here as it was
 * where the file came from: `auditOperation` says so in Activity rather than
 * that somebody deleted it today, and `deferArchivedClose` leaves the archived
 * accounts it touched for the move to close once, at the end of the part,
 * which is why it needs the caller's transaction — on one of its own the void
 * would commit with an archived account holding money. `freeze` is the one the
 * move read on that same transaction, so a part's voids read it once.
 */
export async function setTransactionDeleted(
  actor: Actor,
  id: string,
  expectedVersion: number,
  deleted: boolean,
  allowDuplicate = false,
  options: { deferArchivedClose?: boolean; auditOperation?: string; freeze?: AccountFreeze } = {},
  transaction?: DbTransaction,
) {
  if (options.deferArchivedClose && transaction === undefined) {
    throw new Error("A deferred close needs the caller's transaction");
  }
  let wrote = true;
  const changed = await withTransaction(transaction, async (tx): Promise<WrittenTransaction> => {
    const [before] = await tx
      .select()
      .from(transactions)
      .where(and(eq(transactions.id, id), eq(transactions.userId, actor.userId)))
      .limit(1);
    if (!before) throw notFound("Transaction not found");
    if (before.version !== expectedVersion) throw staleVersion({ currentVersion: before.version });
    // Asked for the state it is already in. Deleting a deleted entry used to
    // stamp it again, bump its version and write a second audit entry for a
    // reversal that posted nothing.
    if ((before.deletedAt !== null) === deleted) {
      wrote = false;
      return hydrateTransaction(tx, actor, before);
    }
    // Both directions move money: voiding posts the reversal, restoring posts
    // it back. The accounts come from the stored row and its parts, because the
    // request carries an id and a version and nothing else.
    const storedLegs = (await legsByTransaction(tx, actor, [id])).get(id) ?? [];
    const entryAccountIds = heldAccountIds(before, storedLegs);
    // Namespaces first and rows second, the order every other ledger write
    // takes. Restoring took the duplicate lock and wrote the row before
    // `prepareTransaction` took the account, category and payee locks — the
    // reverse of a mass edit or a payee merge holding those and waiting on this
    // row, which deadlocked and answered a 500. And voiding took no account lock
    // at all, so it could race archiving the same account: each committed
    // without seeing the other's postings, and the archived account was left
    // holding the voided amount until the next start reconciled it.
    await lockAccountReferences(tx, actor, entryAccountIds);
    if (!deleted) {
      if (
        before.categoryId ||
        storedLegs.some((leg) => leg.categoryId) ||
        namesATag({ ...before, legs: storedLegs })
      ) {
        await lockCategoryNamespace(tx, actor);
      }
      await lockPayeeNamespace(tx, actor);
    }
    // A batch that already holds the freeze on this transaction hands it down
    // (`services.md` 2.8): the move voids every entry deleted where its file
    // came from, and reading the entitlement and the whole account table once
    // per entry made a part of ten thousand cost thirty thousand statements it
    // did not need. Safe only because it was read on this same `tx`, and
    // nothing between that read and this one changes which accounts are active.
    assertAccountsWritable(options.freeze ?? (await accountFreeze(tx, actor)), entryAccountIds);
    if (!deleted && before.deletedAt) {
      await assertDuplicateAllowed(
        tx,
        actor,
        transactionToDraft(before, storedLegs),
        allowDuplicate,
        id,
        before.importOrigin,
      );
      const joined = {
        column: "committedTransactionId",
        origins: new Map([[id, before.importOrigin]]),
      } as const;
      for (const half of (await joinedHalvesOf(tx, actor, joined)).get(id) ?? []) {
        await assertDuplicateAllowed(tx, actor, half.draft, allowDuplicate, id, half.importOrigin);
      }
    }
    const now = new Date();
    const [updated] = await tx
      .update(transactions)
      .set({
        deletedAt: deleted ? now : null,
        version: expectedVersion + 1,
        updatedAt: now,
      })
      .where(
        and(
          eq(transactions.id, id),
          eq(transactions.userId, actor.userId),
          eq(transactions.version, expectedVersion),
        ),
      )
      .returning();
    if (!updated) throw staleVersion();
    // A deleted entry is voided in the ledger rather than hidden from it, so
    // no balance or report has to remember to filter it out. Restoring posts
    // the movement back, split and all: deleting negates the postings and
    // leaves the legs alone, so they are still there to be restored onto.
    const legs = (await legsByTransaction(tx, actor, [id])).get(id) ?? [];
    let restored: (typeof postings.$inferInsert)[] = [];
    if (!deleted) {
      const prepared = await prepareAsStored(tx, actor, updated, legs, {
        // One given another category while it was deleted posted nothing for it,
        // so its postings say where the category before that one had it, and the
        // one it has now decides instead.
        heldSide: (await relabeledSinceDeleted(tx, actor, id))
          ? undefined
          : (await heldSides(tx, actor, [id])).get(id),
      });
      const legIds = await resyncLegs(tx, actor, id, prepared.legs);
      restored = withLegIds(prepared.postings, legIds, id);
    }
    const added = await repostTransaction(tx, actor, id, restored, {
      reconcile: options.deferArchivedClose !== true,
    });
    await writeAudit(tx, actor, {
      entityType: "transaction",
      entityId: id,
      operation: options.auditOperation ?? (deleted ? "delete" : "restore"),
      before: auditedTransaction(before, legs),
      after: auditedTransaction(updated, legs),
    });
    return {
      ...(await hydrateTransaction(tx, actor, updated)),
      // A move voids what was deleted where its file came from, and nobody
      // reads an answer about each.
      ...(options.deferArchivedClose ? {} : await agreedBalanceWarnings(tx, actor, added)),
    };
  });
  // Deleting and restoring are one function with a flag, and they are two
  // things to watch: a deployment deleting steadily is somebody cleaning up,
  // and one restoring steadily is somebody undoing a mistake being made
  // repeatedly.
  if (wrote) {
    countAfterCommit(transaction, () =>
      ledgerWrites.inc({ operation: deleted ? "delete" : "restore" }),
    );
  }
  return changed;
}

/**
 * Which categories an edit stopped pointing at.
 *
 * A split makes this more than one field: a receipt cut three ways names three,
 * and relabeling one leg releases only that leg's category. Comparing the two
 * whole sets is what keeps a category that merely moved between legs from
 * looking released.
 */
function categoriesReleasedBy(
  before: { categoryId: string | null; legs: readonly { categoryId: string | null }[] },
  after: { categoryId: string | null; legs: readonly { categoryId: string | null }[] },
) {
  const held = (side: typeof before) =>
    new Set(
      [side.categoryId, ...side.legs.map((leg) => leg.categoryId)].filter(
        (value): value is string => typeof value === "string",
      ),
    );
  const kept = held(after);
  return [...held(before)].filter((id) => !kept.has(id));
}

/**
 * `importOrigin` is the origin of the entry being checked, when it came from a
 * Simple Balance file. Two entries that both carry one and carry different
 * ones are two entries the ledger they came from committed separately — two
 * coffees on one morning — and neither is a candidate for the other, by the
 * external id or by the look of it. An entry without one, typed here or read
 * from a CSV, is compared exactly as before, because nothing else can tell
 * the two apart (`importOriginsDiffer` in `src/shared/ledger-file-import.ts`,
 * which is the same rule written for two values in hand).
 *
 * `about` is the keys to ask about, as `transactionDuplicateKeys` has them, for
 * an edit that changed only some. Left out, all of them.
 */
export async function findDuplicate(
  tx: DbTransaction,
  actor: Actor,
  draft: TransactionDraft,
  excludeTransactionId?: string,
  importOrigin: string | null = null,
  about?: ReadonlySet<string>,
) {
  const asks = (key: string) => about === undefined || about.has(key);
  const asksTheWhole = asks(transactionHeuristicDuplicateKey(draft));
  // A part an edit left as it was is not asked about, as a reference is not.
  const parts = partsElsewhere(draft).filter((part) => asks(transferHalfKey(part)));
  const within = transfersWithin(draft).filter((transfer) => asks(transferPartKey(transfer)));
  const referencesOnly = !asksTheWhole && !parts.length && !within.length;
  const exclusion = excludeTransactionId ? ne(transactions.id, excludeTransactionId) : sql`true`;
  const sameOrigin =
    importOrigin === null
      ? sql`true`
      : or(isNull(transactions.importOrigin), eq(transactions.importOrigin, importOrigin))!;
  const references = referencesOf(draft).filter((reference) => asks(externalKey(reference)));
  if (references.length) {
    const isAPartOf = (named: readonly string[], whose: SQL) =>
      named.length
        ? sql`${transactions.id} = any(array(
            select part.transaction_id from transaction_leg part
            join ledger_transaction whole
              on whole.user_id = part.user_id and whole.id = part.transaction_id
            where part.user_id = ${actor.userId}
              and part.external_id in (${sql.join(
                named.map((reference) => sql`${reference}`),
                sql`, `,
              )})
              and ${whose}
          ))`
        : undefined;
    // A transfer's origin is one record's, and what the receiving bank called it
    // was the other's before the two were joined (`originBehind`). The same of a
    // part of a split and what its own account's bank called that. Two splits
    // that share such a reference have an origin each, and are two.
    const others = references.filter((reference) => otherReferences(draft).includes(reference));
    const itsOwn = references.filter((reference) => !others.includes(reference));
    const samePair = or(
      draft.type === "deposit"
        ? and(
            inArray(transactions.destinationExternalId, references),
            sql`${transactions.externalId} is distinct from ${transactions.destinationExternalId}`,
          )
        : undefined,
      draft.type === "transfer"
        ? undefined
        : isAPartOf(itsOwn, sql`part.external_id is distinct from whole.external_id`),
      others.length
        ? and(
            draft.type === "transfer"
              ? eq(transactions.type, "deposit")
              : ne(transactions.type, "transfer"),
            inArray(transactions.externalId, others),
          )
        : undefined,
    );
    const [exact] = await tx
      .select({ id: transactions.id })
      .from(transactions)
      .where(
        and(
          eq(transactions.userId, actor.userId),
          isNull(transactions.deletedAt),
          exclusion,
          or(
            and(
              sameOrigin,
              or(
                inArray(transactions.externalId, references),
                inArray(transactions.destinationExternalId, references),
                isAPartOf(references, sql`true`),
              ),
            ),
            // Every origin is the same one where this has none.
            importOrigin === null ? undefined : samePair,
          ),
        ),
      )
      .limit(1);
    if (exact) return exact.id;
  }
  if (referencesOnly && !references.length) return null;
  // What left an account and what reached one, as the row that would hold each.
  // A transfer is both at once, so it repeats a withdrawal of the same money
  // and is repeated by one: a statement has only ever its own account's half,
  // and somebody who made that line a transfer would otherwise be offered the
  // whole of it again the next time the statement came in. Two transfers are
  // one only when both halves agree.
  const left = (account: string, amount: string) =>
    and(
      eq(transactions.sourceAccountId, account),
      eq(transactions.sourceAmount, canonicalDecimal(amount)),
    )!;
  const reached = (account: string, amount: string) =>
    and(
      eq(transactions.destinationAccountId, account),
      eq(transactions.destinationAmount, canonicalDecimal(amount)),
    )!;
  const received =
    draft.type === "transfer" ? (draft.destinationAmount ?? draft.sourceAmount) : null;
  const moved = ({ type, accountId, amount }: PartLine) =>
    type === "deposit" ? reached(accountId, amount) : left(accountId, amount);
  const isEntry = (line: PartLine) => and(eq(transactions.type, line.type), moved(line))!;
  // One account's line, which an entry of its own may be, or half of a transfer,
  // or a part of a split: the lender's statement shows the principal of a
  // payment that is in the books as the whole of it.
  const sameMoney =
    draft.type === "transfer"
      ? or(
          and(
            eq(transactions.type, "transfer"),
            left(draft.fromAccountId, draft.sourceAmount),
            reached(draft.toAccountId, received!),
          ),
          isEntry({
            type: "withdrawal",
            accountId: draft.fromAccountId,
            amount: draft.sourceAmount,
          }),
          isEntry({ type: "deposit", accountId: draft.toAccountId, amount: received! }),
          // Or a part of a split between the same two accounts. A part that
          // agrees on one of them is another payment's.
          and(
            eq(transactions.type, "withdrawal"),
            eq(transactions.sourceAccountId, draft.fromAccountId),
            partMoved(actor.userId, sql`${transactions}`, {
              type: "deposit",
              accountId: draft.toAccountId,
              amount: received!,
            }),
          ),
          and(
            eq(transactions.type, "deposit"),
            eq(transactions.destinationAccountId, draft.toAccountId),
            partMoved(actor.userId, sql`${transactions}`, {
              type: "withdrawal",
              accountId: draft.fromAccountId,
              amount: draft.sourceAmount,
            }),
          ),
        )
      : or(
          asksTheWhole
            ? or(
                isEntry(lineOf(draft)),
                and(eq(transactions.type, "transfer"), moved(lineOf(draft))),
                partMoved(actor.userId, sql`${transactions}`, lineOf(draft)),
              )
            : undefined,
          ...parts.map((part) => isEntry(lineOf(part))),
          ...within.map(({ fromAccountId, toAccountId, sourceAmount }) =>
            and(
              eq(transactions.type, "transfer"),
              left(fromAccountId, sourceAmount),
              reached(toAccountId, sourceAmount),
            ),
          ),
        );
  const [match] = referencesOnly
    ? []
    : await tx
        .select({ id: transactions.id })
        .from(transactions)
        .where(
          and(
            eq(transactions.userId, actor.userId),
            isNull(transactions.deletedAt),
            exclusion,
            sameOrigin,
            eq(transactions.date, draft.date),
            isPayee(transactions.payee, draft.payee),
            sameMoney,
          ),
        )
        .limit(1);
  if (match) return match.id;
  // The half of a transfer that went when somebody joined two records into it.
  // Its own day and payee are on no entry, so its statement is recognized by
  // the row it was, and by both of the ways an entry is: one bank's OFX gives a
  // line a reference that its CSV of the same month does not. A transfer
  // repeats it on the same terms as any other, when both sides agree. Only
  // while the entry still holds that half.
  const halfMoved = ({ type, accountId, amount }: PartLine) =>
    and(
      sql`${stagedTransactions.draft} ->> 'type' = ${type}`,
      sql`${stagedTransactions.draft} ->> ${type === "deposit" ? "toAccountId" : "fromAccountId"} = ${accountId}`,
      sql`${draftAmount("amount")} = ${canonicalDecimal(amount)}::numeric`,
    );
  const sameLine = and(
    sql`${stagedTransactions.draft} ->> 'date' = ${draft.date}`,
    isPayee(sql`(${stagedTransactions.draft} ->> 'payee')`, draft.payee),
    draft.type === "transfer"
      ? and(left(draft.fromAccountId, draft.sourceAmount), reached(draft.toAccountId, received!))
      : asksTheWhole
        ? // The line itself, or the split it went into said on that line's day.
          or(halfMoved(lineOf(draft)), isEntry(lineOf(draft)))
        : sql`false`,
  );
  const [half] = await tx
    .select({ id: transactions.id })
    .from(stagedTransactions)
    .innerJoin(
      transactions,
      and(
        eq(transactions.userId, stagedTransactions.userId),
        eq(transactions.id, stagedTransactions.committedTransactionId),
      ),
    )
    .where(
      and(
        eq(stagedTransactions.userId, actor.userId),
        eq(stagedTransactions.status, "joined"),
        or(
          references.length
            ? inArray(stagedTransactions.duplicateKey, references.map(externalKey))
            : undefined,
          referencesOnly ? undefined : sameLine,
        ),
        stillHoldsTheHalf(actor.userId),
        isNull(transactions.deletedAt),
        exclusion,
        importOrigin === null
          ? undefined
          : or(
              isNull(stagedTransactions.importOrigin),
              eq(stagedTransactions.importOrigin, importOrigin),
            ),
      ),
    )
    .limit(1);
  return half?.id ?? null;
}

/**
 * Whether the entry a half was joined into has it still: as a transfer, or as a
 * part of a split on the account that half was on. One somebody has since made a
 * plain withdrawal again has neither.
 */
const stillHoldsTheHalf = (userId: string) => sql`(
  ${transactions.type} = 'transfer'
  or ${hasPartOn(
    userId,
    sql`${transactions}`,
    sql`case ${stagedTransactions.draft} ->> 'type'
      when 'deposit' then ${stagedTransactions.draft} ->> 'toAccountId'
      else ${stagedTransactions.draft} ->> 'fromAccountId'
    end`,
  )}
)`;

/**
 * What a joined row holds where it went into one part of a split rather than
 * into a transfer: which account's part, and the reference that part had before.
 *
 * The split goes on saying everything else it said, so there is no other record
 * to give back, and undoing the join takes off what the join put on and leaves
 * whatever has been edited since.
 */
export type JoinedPart = { accountId: string; externalId: string | null };
export const joinedPartOf = (joinedDraft: unknown) =>
  (joinedDraft as { part?: JoinedPart } | null)?.part;

/** A transfer somebody joined, by the row it waits as or by the entry it is. */
type JoinedTransfer = { column: "joinedIntoId" | "committedTransactionId"; ids: readonly string[] };

const joinedRowsOf = (tx: Executor, actor: Actor, { column, ids }: JoinedTransfer) =>
  ids.length
    ? tx
        .select()
        .from(stagedTransactions)
        .where(
          and(
            eq(stagedTransactions.userId, actor.userId),
            eq(stagedTransactions.status, "joined"),
            inArray(stagedTransactions[column], [...ids]),
          ),
        )
        .orderBy(stagedTransactions.id)
    : Promise.resolve([]);

/**
 * The two records each joined transfer was made of, as their statements have
 * them.
 *
 * The transfer carries one date and one payee, and its halves had their own, so
 * comparing the transfer alone finds nothing where a statement has since
 * brought one of them again, and the money goes in twice. `origins` is each
 * transfer's own.
 *
 * A split that took in the other account's line for one of its parts says its
 * own day and payee still, so only the line that went is on no entry.
 */
export async function joinedHalvesOf(
  tx: Executor,
  actor: Actor,
  transfer: { column: JoinedTransfer["column"]; origins: ReadonlyMap<string, string | null> },
) {
  const { column, origins } = transfer;
  /** `row` is the joined row a half went as, and null for the record that was kept. */
  type JoinedHalf = { row: string | null; draft: TransactionDraft; importOrigin: string | null };
  const halves = new Map<string, JoinedHalf[]>();
  for (const row of await joinedRowsOf(tx, actor, { column, ids: [...origins.keys()] })) {
    const id = row[column]!;
    halves.set(id, [
      ...(halves.get(id) ?? []),
      { row: row.id, draft: row.draft as TransactionDraft, importOrigin: row.importOrigin },
      // The kept record's origin is the transfer's.
      ...(joinedPartOf(row.joinedDraft)
        ? []
        : [
            {
              row: null,
              draft: row.joinedDraft as TransactionDraft,
              importOrigin: origins.get(id) ?? null,
            },
          ]),
    ]);
  }
  return halves;
}

type LoosePart = { id: unknown; reference: string; amount: string; arrived: boolean };

function partsIn(draft: Record<string, unknown>, accountId: string): LoosePart[] {
  if (!Array.isArray(draft.legs)) return [];
  return (draft.legs as (Record<string, unknown> | null)[]).flatMap((leg) => {
    if (leg?.accountId !== accountId || typeof leg.amount !== "string") return [];
    const { success, data } = decimalStringSchema.safeParse(leg.amount);
    return [
      {
        id: leg.id,
        reference: typeof leg.externalId === "string" ? leg.externalId.trim() : "",
        amount: success ? canonicalDecimal(data) : leg.amount,
        arrived: leg.amount.startsWith("-") !== (draft.type === "withdrawal"),
      },
    ];
  });
}

/**
 * A part that was there for no line, and is there still, stands for none now:
 * it is what is left when somebody drops the part beside it. So the parts are
 * told apart as they were before the change, by the line's own reference and
 * then by its amount, and one that was put right since is still the line's.
 */
function holdsJoinedHalves(
  draft: Record<string, unknown>,
  before: Record<string, unknown>,
  accountId: string,
  lines: readonly EntryHalf[],
) {
  if (draft.type === "transfer") {
    return lines.every(
      ({ type }) => (type === "deposit" ? draft.toAccountId : draft.fromAccountId) === accountId,
    );
  }
  const others = partsIn(before, accountId);
  const take = (from: LoosePart[], like: (part: LoosePart) => boolean) => {
    const at = from.findIndex(like);
    if (at >= 0) from.splice(at, 1);
    return at >= 0;
  };
  for (const line of lines) {
    const reference = line.externalId?.trim();
    const amount = canonicalDecimal(line.amount);
    const arrived = line.type === "deposit";
    const own = (part: LoosePart) => part.amount.replace("-", "") === amount;
    const found =
      take(
        others,
        (part) => own(part) && part.arrived === arrived && part.reference === reference,
      ) ||
      take(others, (part) => own(part) && part.arrived === arrived) ||
      take(others, (part) => Boolean(reference) && part.reference === reference);
    // For all of them together, or put right with nothing to know it by since,
    // so any of them may be its own.
    if (!found) others.length = 0;
  }
  const kept = partsIn(draft, accountId);
  for (const other of others) {
    take(kept, (part) =>
      part.id !== undefined && other.id !== undefined
        ? part.id === other.id
        : part.amount === other.amount && part.reference === other.reference,
    );
  }
  return lines.every(({ type }) => take(kept, (part) => part.arrived === (type === "deposit")));
}

/**
 * Refuses an edit that would leave half of a joined transfer on no record.
 *
 * The half that went is kept out of the queue and out of an import because this
 * transfer holds it, or this split has a part for it. Made one-sided again, or
 * moved off the account that half was on, the entry would hold it no longer and
 * nothing would bring it back.
 */
export async function assertKeepsJoinedHalf(
  tx: DbTransaction,
  actor: Actor,
  transfer: JoinedTransfer,
  { before, after }: { before: unknown; after: unknown },
) {
  type Loose = Record<string, unknown>;
  const rows = await joinedRowsOf(tx, actor, transfer);
  const accountOf = (row: (typeof rows)[number]) => lineOf(row.draft as EntryHalf).accountId;
  for (const row of rows) {
    const accountId = accountOf(row);
    const lines = rows
      .filter((one) => accountOf(one) === accountId)
      .map((one) => one.draft as EntryHalf);
    if (holdsJoinedHalves(after as Loose, before as Loose, accountId, lines)) continue;
    if (joinedPartOf(row.joinedDraft)) {
      throw conflict(
        "Another account's own line was joined to one part of this split, and this change would leave that line out. Undo the join to get it back, then make the change.",
        { joinId: row.id },
        "Another account's own line was joined to one part of this split, and this change would leave that line out. Call undo_transfer_join with details.joinId to get it back, then make the change.",
      );
    }
    throw conflict(
      "This transfer was joined from two records, and this change would leave one of them out. Take the transfer apart to get both back, then change the one that is wrong.",
      { joinId: row.id },
      "This transfer was joined from two records, and this change would leave one of them out. Call undo_transfer_join with details.joinId to get both back, then change the one that is wrong.",
    );
  }
}

/**
 * What an edit that says nothing about it leaves as it was: the tags on the
 * entry and on each part of its split, its links, whether it is a balance
 * adjustment, a transfer's second reference, and the account a part of a split
 * is in with that account's own reference.
 *
 * Any other field left out of a draft is cleared. These arrived after clients
 * that send a whole draft back without them, and clearing them there would take
 * off what somebody put on, over a corrected note. An empty list takes them off,
 * and null does.
 */
export function withWhatItKeeps<T extends object>(before: unknown, draft: T): T {
  type Loose = Record<string, unknown>;
  const was = (before ?? {}) as Loose;
  const now = draft as Loose;
  const keptTags = (held: Loose | undefined, said: Loose) =>
    held && said.tagIds === undefined && said.tagNames === undefined
      ? { tagIds: held.tagIds, tagNames: held.tagNames }
      : {};
  // A part said to be filed is no longer in an account, and one sent to another
  // account is not what the first one's bank gave a reference to.
  const keptAccount = (held: Loose | undefined, said: Loose) => {
    if (!held?.accountId || said.categoryId || said.categoryName) return {};
    if (said.accountId !== undefined && said.accountId !== held.accountId) return {};
    return {
      accountId: held.accountId,
      ...(said.externalId === undefined ? { externalId: held.externalId } : {}),
    };
  };
  const heldLegs = Array.isArray(was.legs) ? (was.legs as Loose[]) : [];
  const keptLeg = (leg: Loose, index: number, all: readonly unknown[]) => {
    // By its id, or by its place among as many where the parts have none, which
    // is how a waiting row holds them.
    const held =
      heldLegs.find((one) => one?.id !== undefined && one.id === leg.id) ??
      (heldLegs.length === all.length && heldLegs[index]?.id === undefined
        ? heldLegs[index]
        : undefined);
    return { ...leg, ...keptTags(held, leg), ...keptAccount(held, leg) };
  };
  const legs = Array.isArray(now.legs)
    ? now.legs.map((leg: unknown, index, all) =>
        leg && typeof leg === "object" ? keptLeg(leg as Loose, index, all) : leg,
      )
    : undefined;
  return {
    ...draft,
    ...keptTags(was, now),
    ...(now.links === undefined ? { links: was.links } : {}),
    // Not by one that has come to only move money, which cannot be one.
    ...(was.adjustment !== undefined &&
    now.adjustment === undefined &&
    !onlyMovesMoney({ type: now.type, legs })
      ? { adjustment: was.adjustment }
      : {}),
    ...(legs ? { legs } : {}),
    ...(was.destinationExternalId &&
    now.type === "transfer" &&
    now.destinationExternalId === undefined
      ? { destinationExternalId: was.destinationExternalId }
      : {}),
  };
}

type Referenced = {
  externalId?: string | null;
  destinationExternalId?: string | null;
  legs?: readonly { externalId?: string | null }[] | null;
};
const spelledOut = (given: readonly (string | null | undefined)[]) =>
  given.flatMap((reference) =>
    typeof reference === "string" && reference.trim() ? [reference.trim()] : [],
  );
/** What the banks on either end of the whole entry called it: a transfer has two. */
const wholeReferencesOf = (draft: Referenced) =>
  spelledOut([draft.externalId, draft.destinationExternalId]);
/** Every reference a file or a bank gave this money, a part of a split having its own. */
const referencesOf = (draft: Referenced) => [
  ...wholeReferencesOf(draft),
  ...spelledOut(Array.isArray(draft.legs) ? draft.legs.map((leg) => leg?.externalId) : []),
];

/**
 * Which of these references anything here has already, in the books or on a half
 * that went into a transfer. A file's worth in one question, so that only a row
 * with one of them has to be asked about on its own by `findDuplicate`.
 */
export async function referencesHere(
  tx: DbTransaction,
  actor: Actor,
  drafts: readonly unknown[],
): Promise<(draft: unknown) => boolean> {
  const of = (draft: unknown) => referencesOf((draft ?? {}) as Parameters<typeof referencesOf>[0]);
  const asked = [...new Set(drafts.flatMap(of))];
  if (!asked.length) return () => false;
  const used = await tx
    .select({ left: transactions.externalId, reached: transactions.destinationExternalId })
    .from(transactions)
    .where(
      and(
        eq(transactions.userId, actor.userId),
        isNull(transactions.deletedAt),
        or(
          inArray(transactions.externalId, asked),
          inArray(transactions.destinationExternalId, asked),
        ),
      ),
    );
  const inParts = await tx
    .select({ reference: transactionLegs.externalId })
    .from(transactionLegs)
    .innerJoin(
      transactions,
      and(
        eq(transactions.userId, transactionLegs.userId),
        eq(transactions.id, transactionLegs.transactionId),
      ),
    )
    .where(
      and(
        eq(transactionLegs.userId, actor.userId),
        inArray(transactionLegs.externalId, asked),
        isNull(transactions.deletedAt),
      ),
    );
  const joined = await tx
    .select({ key: stagedTransactions.duplicateKey })
    .from(stagedTransactions)
    .where(
      and(
        eq(stagedTransactions.userId, actor.userId),
        eq(stagedTransactions.status, "joined"),
        inArray(stagedTransactions.duplicateKey, asked.map(externalKey)),
      ),
    );
  const here = new Set([
    ...used.flatMap(({ left, reached }) => [left, reached]),
    ...inParts.map(({ reference }) => reference),
    ...asked.filter((reference) => joined.some(({ key }) => key === externalKey(reference))),
  ]);
  return (draft) => of(draft).some((reference) => here.has(reference));
}

/** What the bank a transfer reached calls it, where the bank it left calls it something else. */
const arrivalReference = (draft: MovedMoney) => {
  const reference = draft.type === "transfer" ? draft.destinationExternalId?.trim() : undefined;
  return reference && reference !== draft.externalId?.trim() ? reference : undefined;
};

/**
 * The references of this entry that some other record's bank gave: what arrived
 * at the far end of a transfer, and what another account called a part of a split.
 */
const otherReferences = (draft: MovedMoney) => {
  const arrival = arrivalReference(draft);
  const own = draft.externalId?.trim();
  return [
    ...(arrival === undefined ? [] : [arrival]),
    ...spelledOut((draft.legs ?? []).map((leg) => leg.externalId)).filter((one) => one !== own),
  ];
};

const externalKey = (reference: string) => `${EXTERNAL_KEY}${reference}`;

/**
 * Whose origin a key was given under, or null where nothing says.
 *
 * Two entries of different origins are two entries, but a transfer made of two
 * records carries the origin of one of them. Its second reference is the
 * other's, so a deposit with that reference is compared with it as a row
 * without an origin is. Taken apart where it was made, that deposit travels
 * under an origin of its own, and a copy already holding the transfer counted
 * its money twice.
 */
export function originBehind(draft: MovedMoney, key: string, origin: string | null) {
  return otherReferences(draft).some((reference) => key === externalKey(reference)) ? null : origin;
}

/** What the keys below read, so a projection can ask them about an entry nobody has written. */
export type MovedMoney = {
  date: string;
  payee: string;
  externalId?: string | null;
  destinationExternalId?: string | null;
  fromAccountId?: string | null;
  toAccountId?: string | null;
  legs?:
    | readonly { accountId?: string | null; amount: string; externalId?: string | null }[]
    | null
    | undefined;
} & (
  | { type: EntryType; amount: string }
  | { type: "transfer"; sourceAmount: string; destinationAmount?: string }
);

/**
 * Legs are deliberately not part of this, and neither is the category.
 *
 * The question this answers is whether the same money moved twice, and how
 * somebody carved up the receipt afterward does not change the answer.
 * Including the split would mean re-importing a statement stopped catching the
 * rows that were split last month, which is exactly when the duplicate check
 * matters most.
 */
export function transactionHeuristicDuplicateKey(draft: MovedMoney) {
  const common = [draft.type, draft.date, normalizeHumanName(draft.payee)];
  if (draft.type === "transfer") {
    return `heuristic:${JSON.stringify([
      ...common,
      draft.fromAccountId,
      canonicalDecimal(draft.sourceAmount),
      draft.toAccountId,
      canonicalDecimal(draft.destinationAmount ?? draft.sourceAmount),
    ])}`;
  }
  return `heuristic:${JSON.stringify([
    ...common,
    draft.type === "deposit" ? draft.toAccountId : draft.fromAccountId,
    canonicalDecimal(draft.amount),
  ])}`;
}

/**
 * What an entry takes for itself among others being written with it, and what it
 * must not find taken: `findDuplicate`'s rule for two drafts in hand.
 *
 * Two lists rather than one key, because the rule is not an equality. A transfer
 * repeats the withdrawal that is half of it, and two transfers sharing that half
 * repeat it too without repeating each other.
 */
export function duplicateClaims(draft: MovedMoney) {
  const own = transactionDuplicateKeys(draft);
  // A split is a line of its own and holds one for each part in an account, so
  // it is both of what a transfer and a payment are.
  const [whole, halves] =
    draft.type === "transfer"
      ? [[], halvesOfTransfer(draft)]
      : [[transferHalfKey(draft)], partsElsewhere(draft)];
  // A split repeats a transfer that is one of its parts, and never another split
  // that has the same part: so each looks for what only the other claims.
  const [said, soughtAs] =
    draft.type === "transfer"
      ? [[`transfer:${transactionHeuristicDuplicateKey(draft)}`], [transferPartKey(draft)]]
      : [
          transfersWithin(draft).map(transferPartKey),
          transfersWithin(draft).map(
            (within) => `transfer:${transactionHeuristicDuplicateKey(within)}`,
          ),
        ];
  return {
    claims: [...own, ...halves.map(transferHalfKey), ...said],
    repeats: [...own, ...whole, ...halves.map(transactionHeuristicDuplicateKey), ...soughtAs],
  };
}

const transferPartKey = (within: MovedMoney) => `part:${transactionHeuristicDuplicateKey(within)}`;

/** Every key saying what an entry is compared by, so an edit can ask about what it changed. */
const comparedBy = (draft: MovedMoney) => duplicateClaims(draft).claims;

type EntryHalf = Exclude<TransactionDraft, { type: "transfer" }>;

/** The one line a deposit or a withdrawal is on its own account's statement. */
const lineOf = (draft: MovedMoney & { type: EntryType }): PartLine => ({
  type: draft.type,
  accountId: (draft.type === "deposit" ? draft.toAccountId : draft.fromAccountId)!,
  amount: draft.amount,
});

/**
 * What a split puts on the statements of the accounts its parts name, as the
 * entries those statements would bring: the lender's line for the principal, on
 * the day and to the payee of the payment.
 */
export const partsElsewhere = (draft: MovedMoney) =>
  partLines(draft).map(({ type, accountId, amount }) => ({
    type,
    date: draft.date,
    payee: draft.payee,
    amount,
    ...(type === "deposit" ? { toAccountId: accountId } : { fromAccountId: accountId }),
  }));

/**
 * The same lines as the transfers they would be if each were an entry of its
 * own. A program's file for the other account has one so, because it names the
 * account the money came from, and so does anybody who writes a payment's
 * principal down apart from its interest.
 */
function transfersWithin(draft: MovedMoney) {
  if (draft.type === "transfer") return [];
  const own = lineOf(draft).accountId;
  return partLines(draft).map(({ type, accountId, amount }) => ({
    type: "transfer" as const,
    date: draft.date,
    payee: draft.payee,
    sourceAmount: amount,
    fromAccountId: type === "deposit" ? own : accountId,
    toAccountId: type === "deposit" ? accountId : own,
  }));
}

/** What a transfer holds for the payment that is one half of it, and a split for one of its parts. */
export const transferHalfKey = (half: MovedMoney) =>
  `half:${transactionHeuristicDuplicateKey(half)}`;

/** The payment out of one account and the one into the other, on the transfer's day. */
export function halvesOfTransfer(draft: MovedMoney & { type: "transfer" }) {
  const common = { date: draft.date, payee: draft.payee };
  return [
    {
      type: "withdrawal",
      ...common,
      fromAccountId: draft.fromAccountId,
      amount: draft.sourceAmount,
    },
    {
      type: "deposit",
      ...common,
      toAccountId: draft.toAccountId,
      amount: draft.destinationAmount ?? draft.sourceAmount,
    },
  ] as const satisfies readonly MovedMoney[];
}

export function transactionDuplicateKeys(draft: MovedMoney) {
  const keys = [transactionHeuristicDuplicateKey(draft)];
  for (const reference of referencesOf(draft)) keys.push(externalKey(reference));
  return [...new Set(keys)].sort();
}

/**
 * The one key a staged row stores, chosen from the keys its draft produces.
 *
 * The external reference wins when there is one: it is an identity rather than a
 * guess, so two rows carrying it are the same transaction whatever else differs.
 * Only the heuristic key depends on the payee, which is why renaming a payee
 * changes the fingerprint of some staged rows and not others.
 *
 * Here rather than beside the column it fills, because two callers need it — the
 * write that records it and the payee merge that has to recompute it — and the
 * rule choosing between the keys is not one to state twice.
 */
export function stagedDuplicateKey(draft: TransactionDraft): string {
  const [reference] = wholeReferencesOf(draft);
  return reference === undefined ? transactionHeuristicDuplicateKey(draft) : externalKey(reference);
}

/**
 * Hold the duplicate check still for these drafts: `lockTransactionDuplicates`,
 * taken only when a draft has a key to be compared by, so an empty batch takes
 * nothing. The drafts are still passed so that stays true, and so the callers
 * say what they are about to compare.
 */
export async function lockTransactionDuplicateKeys(
  tx: DbTransaction,
  actor: Actor,
  drafts: TransactionDraft[],
) {
  if (!drafts.some((draft) => transactionDuplicateKeys(draft).length)) return;
  await lockTransactionDuplicates(tx, actor);
}

async function assertDuplicateAllowed(
  tx: DbTransaction,
  actor: Actor,
  draft: TransactionDraft,
  allowDuplicate: boolean,
  excludeTransactionId?: string,
  importOrigin: string | null = null,
  about?: ReadonlySet<string>,
) {
  await lockTransactionDuplicateKeys(tx, actor, [draft]);
  // Locked even when duplicates are allowed, so a write that does not allow
  // them waits here and then sees this one. The lookup's only use is to
  // refuse, so a write that allows them skips it, as
  // `assertBulkDuplicatesAllowed` does: a move asked it ten thousand times a
  // part and threw every answer away.
  if (allowDuplicate) return;
  const duplicateOfId = await findDuplicate(
    tx,
    actor,
    draft,
    excludeTransactionId,
    importOrigin,
    about,
  );
  if (!duplicateOfId) return;
  const [other] = await tx
    .select({
      externalId: transactions.externalId,
      destinationExternalId: transactions.destinationExternalId,
    })
    .from(transactions)
    .where(and(eq(transactions.id, duplicateOfId), eq(transactions.userId, actor.userId)));
  const legs = (await legsByTransaction(tx, actor, [duplicateOfId])).get(duplicateOfId);
  // Named where a reference is what matched, because that is a field somebody
  // can correct and the look of the entry may be nothing like the other's.
  const taken = new Set(other ? referencesOf({ ...other, legs }) : []);
  const repeats = (reference: string | null | undefined) =>
    spelledOut([reference]).some(
      (one) => taken.has(one) && (about === undefined || about.has(externalKey(one))),
    );
  const part = draft.legs?.findIndex((leg) => repeats(leg.externalId)) ?? -1;
  const field =
    (["externalId", "destinationExternalId"] as const).find((name) =>
      repeats((draft as MovedMoney)[name]),
    ) ?? (part < 0 ? undefined : `legs.${part}.externalId`);
  throw field
    ? duplicate(
        "Another transaction already has this bank reference, so this looks like the same money twice. Check that they are two transactions before keeping both.",
        { duplicateOfId, field },
      )
    : duplicate("This transaction appears to be a duplicate", { duplicateOfId });
}

/**
 * The draft that would produce this row again, legs and all.
 *
 * Legs are passed in rather than fetched, so this stays a pure function of a
 * row; every caller that reposts is already inside a transaction and can read
 * them once for a whole batch. A caller that only wants the duplicate
 * fingerprint passes none, which is right: how a receipt was carved up is not
 * part of whether it is the same money.
 *
 * Passing legs is not optional for anything that reposts. A bulk date change
 * that dropped them would rewrite a split as a flat transaction, and the
 * postings it replaced are append-only.
 */
export function transactionToDraft(
  row: TransactionRow,
  legs: readonly TransactionLegRow[] = [],
): TransactionDraft {
  const live = legs.filter((leg) => !decimal(leg.amount).isZero());
  const common = {
    date: row.date,
    payee: row.payee,
    description: row.description,
    categoryId: row.categoryId,
    templateId: row.templateId,
    notes: row.notes,
    externalId: row.externalId,
    tagIds: row.tagIds ?? [],
    links: row.links ?? [],
    ...(live.length
      ? {
          legs: live.map((leg) => ({
            id: leg.id,
            categoryId: leg.categoryId,
            ...(leg.accountId ? { accountId: leg.accountId, externalId: leg.externalId } : {}),
            amount: canonicalDecimal(leg.amount),
            note: leg.note,
            tagIds: leg.tagIds ?? [],
          })),
        }
      : {}),
  };
  if (row.type === "deposit") {
    return {
      type: "deposit",
      toAccountId: row.destinationAccountId!,
      amount: canonicalDecimal(row.destinationAmount!),
      adjustment: row.adjustment,
      ...common,
    };
  }
  if (row.type === "withdrawal") {
    return {
      type: "withdrawal",
      fromAccountId: row.sourceAccountId!,
      amount: canonicalDecimal(row.sourceAmount!),
      adjustment: row.adjustment,
      ...common,
    };
  }
  return {
    type: "transfer",
    fromAccountId: row.sourceAccountId!,
    toAccountId: row.destinationAccountId!,
    sourceAmount: canonicalDecimal(row.sourceAmount!),
    destinationAmount: canonicalDecimal(row.destinationAmount!),
    destinationExternalId: row.destinationExternalId,
    ...common,
  };
}
