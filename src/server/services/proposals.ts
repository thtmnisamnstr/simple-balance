import { and, asc, eq, getTableColumns, inArray, sql } from "drizzle-orm";
import type {
  Actor,
  EntryType,
  ProposalChangeField,
  ProposalCommitResult,
  ProposalCreateInput,
  ProposalDetail,
  ProposalFieldChange,
  ProposalSummary,
  ProposalValue,
  ProposedTransaction,
  TransactionDraft,
} from "../../shared/domain.js";
import {
  type Page,
  MAX_PROPOSAL_ROWS,
  MAX_PROPOSALS,
  partInWords,
  partWentTo,
  proposalChangeFields,
  proposalCommitSchema,
  proposalCreateSchema,
  withoutSign,
} from "../../shared/domain.js";
import {
  categorySide,
  type OtherHalfKind,
  otherHalfWords,
  resolveOtherHalf,
} from "../../shared/adjustment.js";
import { cleanHumanName, listed, normalizeHumanName } from "../../shared/names.js";
import { movementsOf } from "../../shared/reconciliation.js";
import { getDb, type DbTransaction, withTransaction } from "../db/client.js";
import {
  auditEvents,
  categories,
  changeProposals,
  ledgerAccounts,
  oauthClient,
  stagedTransactions,
  tags,
  transactions,
  transactionTemplates,
  type ChangeProposalRow,
  type TransactionRow,
} from "../db/schema.js";
import { agreedAccountWarnings, countedInOf, movementWarnings } from "./agreed-balances.js";
import { undone } from "./batches.js";
import {
  categoryKindsNamed,
  listCategorySummaries,
  mergeCategories,
  preferredCategory,
} from "./categories.js";
import { AppError, conflict, notFound, staleVersion, validationError } from "./errors.js";
import {
  canonicalDecimal,
  flushDeferredCounts,
  getIdempotent,
  lockIdempotencyKey,
  lockProposals,
  serializeRow,
  setIdempotent,
  writeAudit,
} from "./helpers.js";
import { mergePayees } from "./payees.js";
import {
  applyBulkPatch,
  bulkDeleteTransactions,
  bulkEditTransactions,
  heldSides,
  sameLabels,
  selectBulkSnapshot,
  transactionToDraft,
  updateTransaction,
  withWhatItKeeps,
} from "./transactions.js";
import { knownTagPatch, loadTags, type TagsHere, withTagsFound } from "./tags.js";
import { describeProposedJoin, joinTransfer } from "./transfer-matches.js";
import { legsByTransaction } from "./transaction-legs.js";

/**
 * Changes somebody has asked for and nobody has decided.
 *
 * A proposal is a direct write's own request, kept until a person commits it.
 * Committing makes that call, so it is refused for whatever the call is refused
 * for, and nothing here says a second time what a valid change is. Proposing
 * makes the call too and takes it back, which is the only way to be told every
 * reason it would fail while whoever asked is still there to answer.
 */
type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;
type ProposedChange = DistributiveOmit<ProposalCreateInput, "note" | "idempotencyKey">;
type ProposedSelection = Extract<ProposedChange, { selection: unknown }>["selection"];

const PROPOSAL_NOT_FOUND =
  "That proposal was not found. It may have been committed or discarded already.";

const changeOf = (row: ChangeProposalRow) =>
  ({ kind: row.kind, ...(row.request as object) }) as ProposedChange;

async function makeChange(
  tx: DbTransaction,
  actor: Actor,
  change: ProposedChange,
  { idempotencyKey, allowDuplicate }: { idempotencyKey: string; allowDuplicate: boolean },
) {
  switch (change.kind) {
    case "update_transaction": {
      const { transactionId, expectedVersion, draft } = change;
      const updated = await updateTransaction(
        actor,
        transactionId,
        { draft, expectedVersion, allowDuplicate },
        {},
        tx,
      );
      return {
        updatedTransactionCount: updated.version === expectedVersion ? 0 : 1,
        updatedStagedTransactionCount: 0,
        payee: updated.payee,
        warnings: updated.warnings,
      };
    }
    case "bulk_edit_transactions":
    case "bulk_delete_transactions": {
      const { kind, ...request } = change;
      const write =
        kind === "bulk_delete_transactions" ? bulkDeleteTransactions : bulkEditTransactions;
      const written = await write(
        actor,
        {
          ...request,
          idempotencyKey,
          ...(kind === "bulk_edit_transactions" ? { allowDuplicates: allowDuplicate } : {}),
        },
        tx,
      );
      return {
        updatedTransactionCount: written.updatedCount,
        updatedStagedTransactionCount: 0,
        payee: written.items[0]?.payee,
        warnings: written.warnings,
      };
    }
    case "merge_categories":
    case "merge_payees": {
      const { kind, ...request } = change;
      const merge = kind === "merge_categories" ? mergeCategories : mergePayees;
      const { updatedTransactionCount, updatedStagedTransactionCount } = await merge(
        actor,
        { ...request, idempotencyKey },
        tx,
      );
      return {
        updatedTransactionCount,
        updatedStagedTransactionCount,
        payee: undefined,
        warnings: undefined,
      };
    }
    case "join_transfer": {
      const { kind: _kind, ...request } = change;
      const { warnings } = await joinTransfer(
        actor,
        { ...request, allowDuplicate, idempotencyKey },
        tx,
      );
      const isInTheBooks = request.other.kind === "committed";
      return {
        updatedTransactionCount: isInTheBooks ? 1 : 0,
        updatedStagedTransactionCount: isInTheBooks ? 1 : 2,
        payee: undefined,
        warnings,
      };
    }
  }
}

/** The rows a selection means now, by id, so that one matching it later is not swept in. */
async function namedRows(
  tx: DbTransaction,
  actor: Actor,
  selection: ProposedSelection,
): Promise<ProposedSelection> {
  const rows = await selectBulkSnapshot(tx, actor, selection);
  if (rows.length > MAX_PROPOSAL_ROWS) {
    throw validationError(
      `A proposal can cover at most ${MAX_PROPOSAL_ROWS} transactions, and this names ${rows.length.toLocaleString("en-US")}. Narrow the selection, or make more than one.`,
      { limit: MAX_PROPOSAL_ROWS, selected: rows.length },
    );
  }
  return {
    mode: "ids",
    items: rows.map(({ id, version }) => ({ id, expectedVersion: version })),
  };
}

/**
 * A category or a tag named in words becomes its id where one in use here
 * answers to it, so renaming that one before anybody decides does not make a
 * second. A name nothing answers to stays a name, and committing makes it.
 */
async function withKnownLabels(
  tx: DbTransaction,
  actor: Actor,
  draft: TransactionDraft,
): Promise<TransactionDraft> {
  const owned = await tx.select().from(categories).where(eq(categories.userId, actor.userId));
  const settled = <
    T extends {
      categoryId?: string | null;
      categoryName?: string | null;
      categoryKind?: string | null;
    },
  >(
    named: T,
  ): T => {
    if (named.categoryId || !named.categoryName) return named;
    const name = normalizeHumanName(cleanHumanName(named.categoryName));
    const [known] = owned
      .filter((row) => normalizeHumanName(row.name) === name)
      .sort(preferredCategory);
    if (!known || known.archivedAt) return named;
    const { categoryName: _name, categoryKind: _kind, ...rest } = named;
    return { ...rest, categoryId: known.id } as T;
  };
  return withTagsFound(
    { ...settled(draft), ...(draft.legs ? { legs: draft.legs.map(settled) } : {}) },
    await loadTags(tx, actor),
  );
}

/** What is asked for, in the terms it is stored and shown in. */
async function settled(
  tx: DbTransaction,
  actor: Actor,
  asked: ProposedChange,
): Promise<ProposedChange> {
  const change: ProposedChange =
    "selection" in asked
      ? {
          ...asked,
          ...("patch" in asked
            ? { patch: knownTagPatch(asked.patch, await loadTags(tx, actor)) }
            : {}),
          selection: await namedRows(tx, actor, asked.selection),
        }
      : asked.kind === "update_transaction"
        ? { ...asked, draft: await withKnownLabels(tx, actor, asked.draft) }
        : asked;
  const written = await undone(tx, (within) =>
    // Whether it repeats another entry is a question for whoever commits it.
    makeChange(within, actor, change, { idempotencyKey: "proposal-check", allowDuplicate: true }),
  );
  if ("selection" in change || "transactionId" in change) {
    if (written.updatedTransactionCount === 0) {
      throw validationError("That would change nothing, so there is nothing to propose.");
    }
  }
  // The spelling it was written under, which is the one to show.
  const { payee } = written;
  if (change.kind === "update_transaction" && payee) {
    return { ...change, draft: { ...change.draft, payee } };
  }
  if (change.kind === "bulk_edit_transactions" && change.patch.payee && payee) {
    return { ...change, patch: { ...change.patch, payee } };
  }
  return change;
}

const summaryColumns = {
  id: changeProposals.id,
  kind: changeProposals.kind,
  note: changeProposals.note,
  createdAt: changeProposals.createdAt,
  subject: sql<
    string | null
  >`coalesce(${transactions.payee}, ${stagedTransactions.draft} ->> 'payee', ${categories.name}, ${changeProposals.request} ->> 'targetPayee')`,
  transactionCount: sql<number | null>`case
    when ${changeProposals.kind} = 'update_transaction' then 1
    when ${changeProposals.kind} = 'join_transfer'
      then (${changeProposals.request} -> 'other' ->> 'kind' = 'committed')::int
    else jsonb_array_length(${changeProposals.request} -> 'selection' -> 'items')
  end`,
  clientId: auditEvents.clientId,
  clientName: oauthClient.name,
};

/**
 * What `subject` reads, joined rather than looked up in a subquery of its own:
 * Citus plans a join on the owner and refuses a subquery correlated on it.
 */
const namedTransaction = and(
  eq(transactions.userId, changeProposals.userId),
  sql`${transactions.id} = coalesce(
    ${changeProposals.request} ->> 'transactionId',
    ${changeProposals.request} -> 'other' ->> 'id'
  )::uuid`,
);
const namedStage = and(
  eq(stagedTransactions.userId, changeProposals.userId),
  sql`${stagedTransactions.id} = (${changeProposals.request} ->> 'stagedId')::uuid`,
);
const targetCategory = and(
  eq(categories.userId, changeProposals.userId),
  sql`${categories.id} = (${changeProposals.request} ->> 'targetCategoryId')::uuid`,
);

/** Who asked for it, from the entry its asking left, because the row does not say. */
const itsAsking = and(
  eq(auditEvents.userId, changeProposals.userId),
  eq(auditEvents.entityType, "change_proposal"),
  eq(auditEvents.entityId, sql`${changeProposals.id}::text`),
  eq(auditEvents.operation, "create"),
);
const itsAgent = eq(oauthClient.clientId, auditEvents.clientId);

const dated = <Row extends { createdAt: Date }>(row: Row) => ({
  ...row,
  createdAt: row.createdAt.toISOString(),
});

const owned = (actor: Actor, id: string) =>
  and(eq(changeProposals.id, id), eq(changeProposals.userId, actor.userId));

export async function createProposal(
  actor: Actor,
  input: unknown,
  transaction?: DbTransaction,
): Promise<ProposalSummary> {
  const { note, idempotencyKey, ...asked } = proposalCreateSchema.parse(input);
  const payload = { ...asked, note };
  return withTransaction(transaction, async (tx) => {
    await lockIdempotencyKey(tx, actor, "proposal.create", idempotencyKey);
    const existing = await getIdempotent<ProposalSummary>(
      tx,
      actor,
      "proposal.create",
      idempotencyKey,
      payload,
    );
    if (existing) return existing;
    await lockProposals(tx, actor);
    const waiting = await tx.$count(changeProposals, eq(changeProposals.userId, actor.userId));
    if (waiting >= MAX_PROPOSALS) {
      throw conflict(
        `${MAX_PROPOSALS} proposed changes are already waiting, which is as many as can. Commit or discard some first.`,
        { limit: MAX_PROPOSALS },
      );
    }
    const { kind, ...request } = await settled(tx, actor, asked);
    const [row] = await tx
      .insert(changeProposals)
      .values({ userId: actor.userId, kind, request, note })
      .returning();
    await writeAudit(tx, actor, {
      entityType: "change_proposal",
      entityId: row.id,
      operation: "create",
      after: serializeRow(row),
    });
    const [summary] = await tx
      .select(summaryColumns)
      .from(changeProposals)
      .leftJoin(transactions, namedTransaction)
      .leftJoin(stagedTransactions, namedStage)
      .leftJoin(categories, targetCategory)
      .leftJoin(auditEvents, itsAsking)
      .leftJoin(oauthClient, itsAgent)
      .where(owned(actor, row.id));
    const response = dated(summary);
    await setIdempotent(tx, actor, "proposal.create", idempotencyKey, payload, response);
    return response;
  });
}

/** Oldest first, because a later one may have been proposed with an earlier one in mind. */
export async function listProposals(actor: Actor): Promise<Page<ProposalSummary>> {
  const items = await getDb()
    .select(summaryColumns)
    .from(changeProposals)
    .leftJoin(transactions, namedTransaction)
    .leftJoin(stagedTransactions, namedStage)
    .leftJoin(categories, targetCategory)
    .leftJoin(auditEvents, itsAsking)
    .leftJoin(oauthClient, itsAgent)
    .where(eq(changeProposals.userId, actor.userId))
    .orderBy(asc(changeProposals.createdAt), asc(changeProposals.id));
  // One page always, because `MAX_PROPOSALS` is no more than a page may hold.
  return { items: items.map(dated), nextCursor: null };
}

type Names = {
  accounts: ReadonlyMap<string, { name: string; currency: string }>;
  categories: ReadonlyMap<string, string>;
  tags: ReadonlyMap<string, string>;
  tagsHere: TagsHere;
  templates: ReadonlyMap<string, string>;
  kindsNamed: Awaited<ReturnType<typeof categoryKindsNamed>>;
};

const GONE = "Not here anymore";

async function namesHere(tx: DbTransaction, actor: Actor): Promise<Names> {
  const accounts = await tx
    .select({
      id: ledgerAccounts.id,
      name: ledgerAccounts.name,
      currency: ledgerAccounts.currency,
    })
    .from(ledgerAccounts)
    .where(eq(ledgerAccounts.userId, actor.userId));
  const categoryRows = await tx
    .select({ id: categories.id, name: categories.name })
    .from(categories)
    .where(eq(categories.userId, actor.userId));
  const tagRows = await tx
    .select({ id: tags.id, name: tags.name, normalizedName: tags.normalizedName })
    .from(tags)
    .where(eq(tags.userId, actor.userId));
  const templates = await tx
    .select({ id: transactionTemplates.id, name: transactionTemplates.name })
    .from(transactionTemplates)
    .where(eq(transactionTemplates.userId, actor.userId));
  return {
    accounts: new Map(accounts.map((row) => [row.id, row])),
    categories: new Map(categoryRows.map((row) => [row.id, row.name])),
    tags: new Map(tagRows.map((row) => [row.id, row.name])),
    tagsHere: {
      ids: new Set(tagRows.map((row) => row.id)),
      byName: new Map(tagRows.map((row) => [row.normalizedName, row.id])),
    },
    templates: new Map(templates.map((row) => [row.id, row.name])),
    kindsNamed: await categoryKindsNamed(tx, actor),
  };
}

type Side = Record<ProposalChangeField, ProposalValue[]>;

/**
 * One entry, field by field, in names rather than ids. An entry has one account
 * and one amount, and a transfer two of each, so where either side of a change
 * is a transfer both are described as one.
 */
function sideOf(
  draft: TransactionDraft,
  names: Names,
  asTransfer: boolean,
  held: OtherHalfKind | undefined,
): Side {
  const text = (value: string | null | undefined): ProposalValue[] =>
    value ? [{ text: value }] : [];
  const name = (from: ReadonlyMap<string, string>, id: string | null | undefined) =>
    id ? [{ text: from.get(id) ?? GONE }] : [];
  const account = (id: string | undefined) =>
    id ? [{ text: names.accounts.get(id)?.name ?? GONE }] : [];
  const category = (named: {
    categoryId?: string | null;
    categoryName?: string | null;
  }): ProposalValue[] =>
    named.categoryId
      ? name(names.categories, named.categoryId)
      : named.categoryName
        ? [{ text: named.categoryName, isNew: true }]
        : [];
  const tagsOn = (tagged: Pick<TransactionDraft, "tagIds" | "tagNames">): ProposalValue[] => [
    ...(tagged.tagIds ?? []).map((id) => ({ text: names.tags.get(id) ?? GONE })),
    ...(tagged.tagNames ?? []).map((text) => ({ text, isNew: true as const })),
  ];
  const money = (amount: string | undefined, accountId: string | undefined): ProposalValue[] => {
    if (amount === undefined || accountId === undefined) return [];
    const currency = names.accounts.get(accountId)?.currency;
    return [{ amount: canonicalDecimal(amount), ...(currency ? { currency } : {}) }];
  };

  const from = draft.type === "deposit" ? undefined : draft.fromAccountId;
  const to = draft.type === "withdrawal" ? undefined : draft.toAccountId;
  const sent = draft.type === "transfer" ? draft.sourceAmount : draft.amount;
  const received =
    draft.type === "transfer" ? (draft.destinationAmount ?? draft.sourceAmount) : draft.amount;
  // The side it is on already, wherever its categories leave that open, as the
  // write itself decides it (`prepareTransaction`). Read from the categories
  // alone, a refund under one that has been widened since was described as
  // income, and moving it to another such category said nothing would change.
  const countsAs = (entry: Extract<TransactionDraft, { type: EntryType }>) => {
    const kinds = names.kindsNamed(draft);
    const side = categorySide(held);
    const half = resolveOtherHalf(
      entry,
      side && kinds.every((kind) => kind === "both") ? [side] : kinds,
    );
    // Money that went from one account to others is neither, as a transfer is.
    return half.ok && half.kind ? text(otherHalfWords(entry.type, half.kind)) : [];
  };

  return {
    type: text(draft.type),
    date: text(draft.date),
    payee: text(draft.payee),
    account: asTransfer ? [] : account(from ?? to),
    fromAccount: asTransfer ? account(from) : [],
    toAccount: asTransfer ? account(to) : [],
    amount: asTransfer ? [] : money(sent, from ?? to),
    sourceAmount: asTransfer ? money(sent, from) : [],
    destinationAmount: asTransfer ? money(received, to) : [],
    category: category(draft),
    tags: tagsOn(draft),
    split: (draft.legs ?? []).map((leg) => {
      const [filed = {}] = leg.accountId
        ? [
            {
              text: partInWords(
                partWentTo(draft.type, leg.amount),
                names.accounts.get(leg.accountId)?.name ?? GONE,
              ),
            },
          ]
        : category(leg);
      const tagged = tagsOn(leg).map((tag) => tag.text);
      const label = [
        [filed.text, leg.note].filter(Boolean).join(": "),
        tagged.length ? `(${listed(tagged as string[])})` : "",
      ]
        .filter(Boolean)
        .join(" ");
      return {
        ...filed,
        ...(label ? { text: label } : {}),
        ...money(withoutSign(leg.amount), from ?? to)[0],
      };
    }),
    countsAs: draft.type === "transfer" ? [] : countsAs(draft),
    description: text(draft.description),
    notes: text(draft.notes),
    links: (draft.links ?? []).map((link) => ({ text: link })),
    reference: text(draft.externalId),
    destinationReference: draft.type === "transfer" ? text(draft.destinationExternalId) : [],
    template: name(names.templates, draft.templateId),
  };
}

function changesBetween(
  before: TransactionDraft,
  after: TransactionDraft,
  names: Names,
  held: OtherHalfKind | undefined,
): ProposalFieldChange[] {
  const asTransfer = before.type === "transfer" || after.type === "transfer";
  const from = sideOf(before, names, asTransfer, held);
  // One still named in words is new here, or put away: a proposal is stored
  // with the id of any other (`withKnownLabels`).
  const renamed = [after, ...(after.legs ?? [])].some(
    (named) => !named.categoryId && named.categoryName,
  );
  const kept = !renamed && sameLabels(before, after);
  const to = sideOf(after, names, asTransfer, kept ? held : undefined);
  return proposalChangeFields
    .filter((field) => JSON.stringify(from[field]) !== JSON.stringify(to[field]))
    .map((field) => ({ field, before: from[field], after: to[field] }));
}

/** How much of a proposal one reply carries. A page shows all of it. */
type ProposalLimits = { maxTransactions: number; maxCharacters: number };

type ProposedEntryChange = Extract<
  ProposedChange,
  { selection: unknown } | { transactionId: string }
>;

async function proposedTransactions(
  tx: DbTransaction,
  actor: Actor,
  change: ProposedEntryChange,
  { maxTransactions, maxCharacters }: ProposalLimits,
): Promise<Pick<ProposalDetail, "transactions" | "stale" | "warnings">> {
  const expected = new Map(
    "transactionId" in change
      ? [[change.transactionId, change.expectedVersion]]
      : change.selection.mode === "ids"
        ? change.selection.items.map((item) => [item.id, item.expectedVersion])
        : [],
  );
  const rows = await tx
    .select()
    .from(transactions)
    .where(
      and(eq(transactions.userId, actor.userId), inArray(transactions.id, [...expected.keys()])),
    )
    .orderBy(asc(transactions.date), asc(transactions.id));
  const shown = rows.slice(0, maxTransactions);
  const legs = await legsByTransaction(
    tx,
    actor,
    shown.filter((row) => row.legCount > 0).map((row) => row.id),
  );
  const names = await namesHere(tx, actor);
  const held = await heldSides(
    tx,
    actor,
    shown.map((row) => row.id),
  );
  const isStale = (row: { id: string; version: number }) => expected.get(row.id) !== row.version;
  const described = shown.map((row): ProposedTransaction => {
    const before = transactionToDraft(row, legs.get(row.id));
    const stale = isStale(row);
    // What a changed row would become is not what was proposed for it.
    const after = stale
      ? before
      : change.kind === "update_transaction"
        ? withWhatItKeeps(before, change.draft)
        : change.kind === "bulk_edit_transactions"
          ? applyBulkPatch(row, change.patch, legs.get(row.id))
          : before;
    return {
      id: row.id,
      date: row.date,
      type: row.type,
      payee: row.payee,
      amount: canonicalDecimal(row.sourceAmount ?? row.destinationAmount!),
      currency: row.sourceCurrency ?? row.destinationCurrency!,
      stale,
      // A tag made since this was proposed is one here now, and no longer new.
      changes: changesBetween(
        before,
        withTagsFound(after, names.tagsHere),
        names,
        held.get(row.id),
      ),
    };
  });
  // One at least, however long its notes.
  let characters = 0;
  const past = described.findIndex(
    (row, index) => (characters += JSON.stringify(row).length) > maxCharacters && index > 0,
  );
  const stale = rows.length !== expected.size || rows.some(isStale);
  return {
    stale,
    transactions: past === -1 ? described : described.slice(0, past),
    ...(stale ? {} : await proposedWarnings(tx, actor, change, rows, legs)),
  };
}

async function proposedWarnings(
  tx: DbTransaction,
  actor: Actor,
  change: ProposedEntryChange,
  rows: TransactionRow[],
  legs: Awaited<ReturnType<typeof legsByTransaction>>,
) {
  if (change.kind === "update_transaction") {
    const [row] = rows;
    if (!row || row.deletedAt) return {};
    const before = transactionToDraft(row, legs.get(row.id));
    const after = withWhatItKeeps(before, change.draft);
    const there = (await countedInOf(tx, actor, [row.id])).get(row.id);
    return movementWarnings(tx, actor, movementsOf(before, there), movementsOf(after, there));
  }
  return agreedAccountWarnings(
    tx,
    actor,
    { ids: rows.map((row) => row.id) },
    change.kind === "bulk_edit_transactions" ? change.patch : null,
  );
}

type ProposedMerge = Extract<ProposedChange, { kind: "merge_categories" | "merge_payees" }>;

async function proposedPayeeMerge(
  actor: Actor,
  { sourcePayees, targetPayee }: Extract<ProposedMerge, { kind: "merge_payees" }>,
) {
  const names = [targetPayee, ...sourcePayees];
  const used = await getDb()
    .select({
      name: transactions.payee,
      transactionCount: sql<number>`count(*) filter (where ${transactions.deletedAt} is null)::int`,
    })
    .from(transactions)
    .where(and(eq(transactions.userId, actor.userId), inArray(transactions.payee, names)))
    .groupBy(transactions.payee);
  const stagedPayee = sql<string>`${stagedTransactions.draft} ->> 'payee'`;
  const staged = await getDb()
    .selectDistinct({ name: stagedPayee })
    .from(stagedTransactions)
    .where(and(eq(stagedTransactions.userId, actor.userId), inArray(stagedPayee, names)));
  const counts = new Map(used.map((row) => [row.name, row.transactionCount]));
  const here = new Set([...counts.keys(), ...staged.map((row) => row.name)]);
  return {
    stale: names.some((name) => !here.has(name)),
    merge: {
      target: targetPayee,
      sources: sourcePayees.map((name) => ({ name, transactionCount: counts.get(name) ?? 0 })),
    },
  };
}

async function proposedCategoryMerge(
  actor: Actor,
  change: Extract<ProposedMerge, { kind: "merge_categories" }>,
) {
  const known = new Map((await listCategorySummaries(actor, true)).map((row) => [row.id, row]));
  const expected = {
    ...change.expectedVersions,
    [change.targetCategoryId]: change.targetExpectedVersion,
  };
  return {
    stale: [change.targetCategoryId, ...change.sourceCategoryIds].some(
      (id) => known.get(id)?.version !== expected[id],
    ),
    merge: {
      target: known.get(change.targetCategoryId)?.name ?? GONE,
      sources: change.sourceCategoryIds.map((id) => ({
        name: known.get(id)?.name ?? GONE,
        transactionCount: known.get(id)?.transactionCount ?? 0,
      })),
    },
  };
}

export async function getProposal(
  actor: Actor,
  id: string,
  limits: Partial<ProposalLimits> = {},
): Promise<ProposalDetail> {
  const [row] = await getDb()
    .select({ ...getTableColumns(changeProposals), ...summaryColumns })
    .from(changeProposals)
    .leftJoin(transactions, namedTransaction)
    .leftJoin(stagedTransactions, namedStage)
    .leftJoin(categories, targetCategory)
    .leftJoin(auditEvents, itsAsking)
    .leftJoin(oauthClient, itsAgent)
    .where(owned(actor, id));
  if (!row) throw notFound(PROPOSAL_NOT_FOUND);
  const { userId: _userId, request: _request, ...summary } = dated(row);
  const change = changeOf(row);
  if (change.kind === "merge_categories" || change.kind === "merge_payees") {
    return {
      ...summary,
      ...(await (change.kind === "merge_payees"
        ? proposedPayeeMerge(actor, change)
        : proposedCategoryMerge(actor, change))),
      transactions: [],
      transactionsTruncated: false,
      join: null,
    };
  }
  if (change.kind === "join_transfer") {
    return {
      ...summary,
      ...(await describeProposedJoin(getDb(), actor, change)),
      transactions: [],
      transactionsTruncated: false,
      merge: null,
    };
  }
  // A transaction to make the change in and take it back, though it is a read.
  const { transactions: shown, ...rest } = await getDb().transaction((tx) =>
    proposedTransactions(tx, actor, change, {
      maxTransactions: MAX_PROPOSAL_ROWS,
      maxCharacters: Infinity,
      ...limits,
    }),
  );
  return {
    ...summary,
    ...rest,
    transactions: shown,
    transactionsTruncated: shown.length < (summary.transactionCount ?? 0),
    merge: null,
    join: null,
  };
}

/**
 * Makes the change that was proposed, whole or not at all: it, the proposal's
 * going and the record of who decided are one transaction.
 */
export async function commitProposal(
  actor: Actor,
  input: unknown,
  transaction?: DbTransaction,
): Promise<ProposalCommitResult> {
  const { id, allowDuplicate, idempotencyKey } = proposalCommitSchema.parse(input);
  const payload = { id, allowDuplicate };
  let opened: DbTransaction | undefined;
  const committed = await withTransaction(transaction, async (tx) => {
    opened = tx;
    await lockIdempotencyKey(tx, actor, "proposal.commit", idempotencyKey);
    const existing = await getIdempotent<ProposalCommitResult>(
      tx,
      actor,
      "proposal.commit",
      idempotencyKey,
      payload,
    );
    if (existing) return existing;
    const [row] = await tx.select().from(changeProposals).where(owned(actor, id)).for("update");
    if (!row) throw notFound(PROPOSAL_NOT_FOUND);
    let written: Awaited<ReturnType<typeof makeChange>>;
    try {
      written = await makeChange(tx, actor, changeOf(row), {
        idempotencyKey: `proposal:${row.id}`,
        allowDuplicate,
      });
    } catch (error) {
      if (!(error instanceof AppError)) throw error;
      if (error.code !== "STALE_VERSION" && error.code !== "NOT_FOUND") throw error;
      throw staleVersion({ proposalId: row.id });
    }
    const response: ProposalCommitResult = {
      id: row.id,
      kind: row.kind,
      updatedTransactionCount: written.updatedTransactionCount,
      updatedStagedTransactionCount: written.updatedStagedTransactionCount,
      ...(written.warnings ? { warnings: written.warnings } : {}),
    };
    await tx
      .delete(changeProposals)
      .where(and(eq(changeProposals.userId, actor.userId), eq(changeProposals.id, row.id)));
    await writeAudit(tx, actor, {
      entityType: "change_proposal",
      entityId: row.id,
      operation: "commit",
      before: serializeRow(row),
      after: response,
    });
    await setIdempotent(tx, actor, "proposal.commit", idempotencyKey, payload, response);
    return response;
  });
  // A transaction it was given is not committed yet, and its owner counts it.
  if (opened && !transaction) flushDeferredCounts(opened);
  return committed;
}

export async function discardProposal(actor: Actor, id: string, transaction?: DbTransaction) {
  return withTransaction(transaction, async (tx) => {
    const [row] = await tx
      .delete(changeProposals)
      .where(and(eq(changeProposals.userId, actor.userId), eq(changeProposals.id, id)))
      .returning();
    if (!row) throw notFound(PROPOSAL_NOT_FOUND);
    await writeAudit(tx, actor, {
      entityType: "change_proposal",
      entityId: row.id,
      operation: "discard",
      before: serializeRow(row),
    });
    return { id: row.id, discarded: true as const };
  });
}
