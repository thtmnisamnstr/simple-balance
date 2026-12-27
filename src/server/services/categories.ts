import { and, eq, getTableColumns, inArray, or, sql } from "drizzle-orm";
import type { AnyPgColumn } from "drizzle-orm/pg-core";
import type { Actor, CategoryKind, TransactionDraft } from "../../shared/domain.js";
import {
  categoryKinds,
  categoryCreateSchema,
  categoryMergeSchema,
  categoryUpdateSchema,
} from "../../shared/domain.js";
import { getDb, type DbTransaction, withTransaction } from "../db/client.js";
import { expectRows } from "../db/fair-share.js";
import {
  auditEvents,
  categories,
  budgetEntries,
  budgetPlans,
  changeProposals,
  ledgerAccounts,
  postings,
  recurrences,
  stagedTransactions,
  transactionLegs,
  transactionTemplates,
  transactions,
  type CategoryRow,
} from "../db/schema.js";
import { accountFreeze, assertAccountsWritable } from "./accounts.js";
import { chunksOf } from "./batches.js";
import { conflict, duplicate, notFound, staleVersion, validationError } from "./errors.js";
import {
  auditedRow,
  getIdempotent,
  lockCategoryNamespace,
  lockIdempotencyKey,
  patchChangesNothing,
  serializeRow,
  setIdempotent,
  writeAudit,
  writeAuditMany,
  type CreateAuditOptions,
} from "./helpers.js";
import { cleanHumanName, normalizeHumanName } from "../../shared/names.js";
import { resolveCategoryGroup } from "./category-groups.js";
import { auditedTransaction, heldAccountIds, legsByTransaction } from "./transaction-legs.js";

async function findNormalizedNameConflict(
  tx: DbTransaction,
  actor: Actor,
  name: string,
  excludeId?: string,
) {
  const rows = await tx
    .select({ id: categories.id, name: categories.name, archivedAt: categories.archivedAt })
    .from(categories)
    .where(eq(categories.userId, actor.userId));
  const normalizedName = normalizeHumanName(name);
  // The live one first, where a ledger from before this rule holds two: it is
  // the one on the page, so it is the one to be told about.
  return rows
    .filter((row) => row.id !== excludeId && normalizeHumanName(row.name) === normalizedName)
    .sort(preferredCategory)[0];
}

async function assertNormalizedNameAvailable(
  tx: DbTransaction,
  actor: Actor,
  name: string,
  excludeId?: string,
) {
  const existing = await findNormalizedNameConflict(tx, actor, name, excludeId);
  if (!existing) return;
  const details = {
    duplicateCategoryId: existing.id,
    normalizedName: normalizeHumanName(name),
    archived: existing.archivedAt !== null,
  };
  // By the name it has, which is not always the one that was typed, and said to
  // be archived where it is: Categories leaves those out, so a person was told
  // of a category they could not find.
  if (existing.archivedAt === null) {
    throw duplicate(`A category called ${existing.name} already exists.`, details);
  }
  throw duplicate(
    `A category called ${existing.name} already exists and is archived. Turn on Show archived on Categories to restore it, or choose another name.`,
    details,
    `A category called ${existing.name} already exists and is archived. Restore it with archive_category and archived set to false, or choose another name.`,
  );
}

/** The kind an entry of this type needs a category to cover. */
function categoryKindForDraft(draft: TransactionDraft): CategoryKind {
  if (draft.type === "deposit") return "income";
  if (draft.type === "withdrawal") return "expense";
  return "both";
}

/**
 * Which kind a new category is, from how many entries naming it run each way.
 *
 * Whichever most of them do, because a refund is the smaller number by its
 * nature, and spending on a tie. Counted over every row in hand rather than
 * read off one, so the answer is a fact about the entries and not about which
 * of them came first. Undefined when none of them has a direction.
 */
export function kindOfMost(counted: {
  deposits: number;
  withdrawals: number;
}): CategoryKind | undefined {
  if (!counted.deposits && !counted.withdrawals) return undefined;
  return counted.withdrawals >= counted.deposits ? "expense" : "income";
}

/** Live categories first, then a stable order, so a match never depends on row order. */
export function preferredCategory(
  left: Pick<CategoryRow, "archivedAt" | "name" | "id">,
  right: Pick<CategoryRow, "archivedAt" | "name" | "id">,
) {
  if (Boolean(left.archivedAt) !== Boolean(right.archivedAt)) {
    return left.archivedAt ? 1 : -1;
  }
  return left.name.localeCompare(right.name) || left.id.localeCompare(right.id);
}

/**
 * Turn a category the caller named into one this ledger owns.
 *
 * Matching ignores case and surrounding space, so "groceries" typed against an
 * existing "Groceries" files the entry under the category already there. It is
 * the same rule a CSV import follows, and it is the reason a ledger does not
 * accumulate three spellings of the same thing.
 *
 * Two things follow from matching a category that does not currently fit:
 *
 * A category that already exists keeps the kind it has. Naming "Groceries" on
 * a deposit is a refund, not a statement that Groceries covers both directions,
 * and widening it on the strength of one entry breaks every refund after it:
 * a category covering both agrees with whichever direction it is handed, so the
 * next refund credits income and the budget it should lower never moves. A
 * category genuinely used both ways is said so on the category, once, where it
 * can be seen.
 *
 * The cost is real and worth stating: somebody who pays a fee out of a category
 * they had filed under income gets a reversal rather than a widening, and has
 * to widen the category themselves if that is what they meant. That is a
 * correction they can make and see; the other way round is a figure that stops
 * moving and says nothing.
 *
 * An archived one is brought back. The user just named it, which is a clearer
 * statement that they want it than the archiving was that they did not.
 *
 * This writes, so it belongs only on paths that are already committing. Callers
 * that merely validate must not use it.
 */
async function resolveCategoryByName(
  tx: DbTransaction,
  actor: Actor,
  name: string,
  kind: CategoryKind,
): Promise<CategoryRow> {
  const parsed = categoryCreateSchema.parse({ name: cleanHumanName(name), kind });
  await lockCategoryNamespace(tx, actor);
  const owned = await tx.select().from(categories).where(eq(categories.userId, actor.userId));
  const normalizedName = normalizeHumanName(parsed.name);
  const [existing] = owned
    .filter((row) => normalizeHumanName(row.name) === normalizedName)
    .sort(preferredCategory);

  if (!existing) {
    const [created] = await tx
      .insert(categories)
      .values({ userId: actor.userId, ...parsed })
      .returning();
    await writeAudit(tx, actor, {
      entityType: "category",
      entityId: created.id,
      operation: "create_from_transaction",
      after: serializeRow(created),
    });
    return created;
  }

  // Never widened by a reference. Only unarchiving is left to do here.
  const resolvedKind = existing.kind;
  if (existing.archivedAt === null) {
    return existing;
  }
  const [updated] = await tx
    .update(categories)
    .set({
      kind: resolvedKind,
      archivedAt: null,
      version: existing.version + 1,
      updatedAt: new Date(),
    })
    .where(
      and(
        eq(categories.id, existing.id),
        eq(categories.userId, actor.userId),
        eq(categories.version, existing.version),
      ),
    )
    .returning();
  if (!updated) throw staleVersion();
  await writeAudit(tx, actor, {
    entityType: "category",
    entityId: existing.id,
    operation: "update_from_transaction",
    before: serializeRow(existing),
    after: serializeRow(updated),
  });
  return updated;
}

/**
 * Settle a draft's categories before anything is written, the entry's own and
 * every leg's.
 *
 * An id the caller supplied wins outright; a name is only consulted when there
 * is no id. The name is dropped on the way out so everything downstream sees a
 * draft with exactly one way of saying which category this is.
 *
 * Legs resolve one at a time rather than in a batch, so that two legs naming
 * the same new category end up on one category rather than two: the second
 * lookup sees what the first created. Every leg of an entry takes the entry's
 * kind, since they are all shares of the same movement.
 */
export async function resolveDraftCategory<T extends TransactionDraft>(
  tx: DbTransaction,
  actor: Actor,
  draft: T,
): Promise<T> {
  const { categoryName, categoryKind, ...rest } = draft;
  // What the caller said, if it said anything, and otherwise what the direction
  // implies. A CSV import says it because the file decided from all its rows
  // and the commit sees one row at a time; without it the kind of a category a
  // mixed-direction file creates depended on which row committed first.
  const kind = categoryKind ?? categoryKindForDraft(draft);
  const resolved = { ...rest } as T;

  if (draft.legs?.some((leg) => leg.categoryName && !leg.categoryId)) {
    const legs = [];
    for (const { categoryName: legName, categoryKind: legKind, ...leg } of draft.legs) {
      if (!legName || leg.categoryId) {
        legs.push(leg);
        continue;
      }
      // A leg's own answer first. One split can name two new categories whose
      // kinds differ — a purchase leg beside a refund leg in the same file —
      // and a single row-level kind gave whichever group wrote last to every
      // leg of the row.
      const category = await resolveCategoryByName(tx, actor, legName, legKind ?? kind);
      legs.push({ ...leg, categoryId: category.id });
    }
    resolved.legs = legs;
  }

  if (!categoryName || draft.categoryId) return resolved;
  const category = await resolveCategoryByName(tx, actor, categoryName, kind);
  return { ...resolved, categoryId: category.id };
}

/** Every category's kind, by its id and by the name a draft would find it under. */
export async function categoryKindsHere(tx: DbTransaction, actor: Actor) {
  const owned = await tx.select().from(categories).where(eq(categories.userId, actor.userId));
  const byName = new Map<string, CategoryKind>();
  for (const row of [...owned].sort(preferredCategory)) {
    const name = normalizeHumanName(row.name);
    if (!byName.has(name)) byName.set(name, row.kind);
  }
  return { byId: new Map(owned.map((row) => [row.id, row.kind])), byName };
}

/**
 * The kind of every category a run of drafts names, by id or by a name that
 * nothing here has yet, as `resolveDraftCategory` would settle them one after
 * another. Nothing is made: this answers for drafts whose posting comes later.
 */
export async function categoryKindsNamed(tx: DbTransaction, actor: Actor) {
  const { byId, byName } = await categoryKindsHere(tx, actor);
  return (draft: TransactionDraft): CategoryKind[] => {
    const fallback = draft.categoryKind ?? categoryKindForDraft(draft);
    const kinds: CategoryKind[] = [];
    for (const named of [...(draft.legs ?? []), draft]) {
      if (named.categoryId) {
        const kind = byId.get(named.categoryId);
        if (kind) kinds.push(kind);
      } else if (named.categoryName) {
        const name = normalizeHumanName(cleanHumanName(named.categoryName));
        const kind = byName.get(name) ?? named.categoryKind ?? fallback;
        byName.set(name, kind);
        kinds.push(kind);
      }
    }
    return kinds;
  };
}

type NamedDraft = {
  type?: unknown;
  categoryId?: unknown;
  categoryName?: unknown;
  categoryKind?: unknown;
  legs?: unknown;
};

/**
 * Every new category a draft names, with what the draft says about its kind.
 * A queued draft holds whatever a file or an agent put there, so nothing in it
 * is taken to be the shape it should be.
 */
function newNamesIn(draft: NamedDraft) {
  const legs = Array.isArray(draft.legs) ? (draft.legs as (NamedDraft | null)[]) : [];
  return [...legs, draft].flatMap((named) => {
    if (!named || named.categoryId || typeof named.categoryName !== "string") return [];
    const name = normalizeHumanName(cleanHumanName(named.categoryName));
    // A word that is no kind is an issue on the row holding it, and nobody's
    // answer about the rows that are being committed.
    const stated = [named.categoryKind, draft.categoryKind]
      .map((said) => categoryKinds.find((kind) => kind === said))
      .find((kind) => kind !== undefined);
    return name ? [{ name, stated }] : [];
  });
}

type NewCategoryVotes = {
  committing: Map<CategoryKind, number>;
  waiting: Map<CategoryKind, number>;
  deposits: number;
  withdrawals: number;
};

/** The kind a row's direction implies, which is what a form offers first. */
const forwardKind = (type: unknown) =>
  type === "deposit" ? "income" : type === "withdrawal" ? "expense" : undefined;

/**
 * The kind most of these rows gave a category. Two of them can say different
 * things and one has to win, which may not be whichever id is lower; spending
 * on a tie, for the reason `kindOfMost` gives.
 */
function mostSaid(said: ReadonlyMap<CategoryKind, number>): CategoryKind | undefined {
  const [first] = [...said].sort(
    ([left, times], [right, others]) =>
      others - times || Number(right === "expense") - Number(left === "expense"),
  );
  return first?.[0];
}

/**
 * What to create each new category as when rows leave the queue, settled from
 * everything waiting rather than from the row that happens to be first.
 *
 * Rows commit one at a time in the order of their ids, which are random. A
 * refund and four purchases naming one new category used to make it a spending
 * category or an income one depending on which id sorted first, and every entry
 * after that was filed against the answer. So the queue is asked as a whole:
 * what the rows being committed say about the category, then what the rows
 * staying behind say, and where nobody said, the way most of them all run.
 *
 * A row staying behind has said something only where it goes against its own
 * direction. A form sends the kind a row's direction implies when nobody
 * touched the question, so one waiting deposit filed under a new name said
 * "income" for every purchase committed beside it.
 *
 * `selected` is the whole commit and not one batch of it. A batch asking about
 * its own rows would let the first five hundred ids answer for the rest, which
 * is the same defect with a larger row.
 *
 * Returns the draft with the answer on it, for each name nothing here has yet.
 */
export async function settleNewCategoryKinds(
  tx: DbTransaction,
  actor: Actor,
  drafts: readonly TransactionDraft[],
  selected: ReadonlySet<string>,
): Promise<(draft: TransactionDraft) => TransactionDraft> {
  const asked = new Set(drafts.flatMap(newNamesIn).map(({ name }) => name));
  if (!asked.size) return (draft) => draft;
  for (const name of (await categoryKindsHere(tx, actor)).byName.keys()) asked.delete(name);
  if (!asked.size) return (draft) => draft;

  const waiting = await tx
    .select({ id: stagedTransactions.id, draft: stagedTransactions.draft })
    .from(stagedTransactions)
    .where(
      and(
        eq(stagedTransactions.userId, actor.userId),
        eq(stagedTransactions.status, "staged"),
        or(
          sql`jsonb_typeof(${stagedTransactions.draft} -> 'categoryName') = 'string'`,
          sql`jsonb_typeof(${stagedTransactions.draft} -> 'legs') = 'array'`,
        )!,
      ),
    );
  const votes = new Map<string, NewCategoryVotes>();
  for (const { id, draft } of waiting) {
    const row = draft as NamedDraft;
    for (const { name, stated } of newNamesIn(row)) {
      if (!asked.has(name)) continue;
      const vote: NewCategoryVotes = votes.get(name) ?? {
        committing: new Map(),
        waiting: new Map(),
        deposits: 0,
        withdrawals: 0,
      };
      votes.set(name, vote);
      const chosen = selected.has(id)
        ? vote.committing
        : stated !== forwardKind(row.type) && vote.waiting;
      if (stated && chosen) chosen.set(stated, (chosen.get(stated) ?? 0) + 1);
      if (row.type === "deposit") vote.deposits += 1;
      if (row.type === "withdrawal") vote.withdrawals += 1;
    }
  }
  const settled = new Map<string, CategoryKind>();
  for (const [name, vote] of votes) {
    const kind = mostSaid(vote.committing) ?? mostSaid(vote.waiting) ?? kindOfMost(vote);
    if (kind) settled.set(name, kind);
  }
  const answered = <T extends { categoryId?: string | null; categoryName?: string | null }>(
    named: T,
  ): T => {
    const kind =
      named.categoryId || !named.categoryName
        ? undefined
        : settled.get(normalizeHumanName(cleanHumanName(named.categoryName)));
    return kind ? { ...named, categoryKind: kind } : named;
  };
  return (draft) => {
    const whole = answered(draft);
    return whole.legs ? { ...whole, legs: whole.legs.map(answered) } : whole;
  };
}

async function activeStagedCategoryReferenceCount(
  tx: DbTransaction,
  actor: Actor,
  categoryId: string,
) {
  const [{ count }] = await tx
    .select({ count: sql<number>`count(*)::int` })
    .from(stagedTransactions)
    .where(
      and(
        eq(stagedTransactions.userId, actor.userId),
        eq(stagedTransactions.status, "staged"),
        or(
          sql`${stagedTransactions.draft} ->> 'categoryId' = ${categoryId}`,
          sql`exists (
            select 1
            from jsonb_array_elements(
              case
                when jsonb_typeof(${stagedTransactions.draft} -> 'legs') = 'array'
                  then ${stagedTransactions.draft} -> 'legs'
                else '[]'::jsonb
              end
            ) as leg
            where leg ->> 'categoryId' = ${categoryId}
          )`,
        )!,
      ),
    );
  return count;
}

async function assertCategoryKindCompatible(
  tx: DbTransaction,
  actor: Actor,
  categoryId: string,
  kind: CategoryRow["kind"],
) {
  if (kind === "both") return;

  const incompatibleType = kind === "income" ? "withdrawal" : "deposit";
  // Counted by the side an entry is posted on and not by its direction. A refund
  // runs against its category's direction and is on the right side already, so
  // counting directions refused to put back a spending category that had been
  // widened for a moment while a refund sat in it. And counted only where its
  // direction runs against the kind as well: purchases filed under a category
  // made for income by mistake are on the income side, and correcting the
  // category is how that is put right. What this is here to stop is income under
  // a spending category, which its next edit would turn into a refund.
  // A deleted entry nets to nothing on any side, so one that was ever on the
  // wrong one counts: restoring it would file it by the kind it finds.
  //
  // A leg names this category as squarely as the column does, and an entry's
  // legs are all on its one side.
  const otherSide = kind === "income" ? "expense" : "income";
  const held = tx
    .select({ id: transactions.id })
    .from(transactions)
    .innerJoin(
      postings,
      and(eq(postings.userId, transactions.userId), eq(postings.transactionId, transactions.id)),
    )
    .innerJoin(
      ledgerAccounts,
      and(
        eq(ledgerAccounts.userId, postings.userId),
        eq(ledgerAccounts.id, postings.accountId),
        eq(ledgerAccounts.systemKind, otherSide),
      ),
    )
    .where(
      and(
        eq(transactions.userId, actor.userId),
        eq(transactions.type, incompatibleType),
        or(
          eq(transactions.categoryId, categoryId),
          sql`exists (
            select 1 from transaction_leg l
            where l.user_id = ${transactions.userId}
              and l.transaction_id = ${transactions.id}
              and l.category_id = ${categoryId}
          )`,
        )!,
      ),
    )
    .groupBy(transactions.userId, transactions.id, transactions.deletedAt)
    .having(sql`sum(${postings.amount}) <> 0 or ${transactions.deletedAt} is not null`)
    .as("held");
  const [{ count: transactionCount }] = await tx
    .select({ count: sql<number>`count(*)::int` })
    .from(held);
  const [{ count: stagedCount }] = await tx
    .select({ count: sql<number>`count(*)::int` })
    .from(stagedTransactions)
    .where(
      and(
        eq(stagedTransactions.userId, actor.userId),
        eq(stagedTransactions.status, "staged"),
        or(
          sql`${stagedTransactions.draft} ->> 'categoryId' = ${categoryId}`,
          sql`exists (
            select 1
            from jsonb_array_elements(
              case
                when jsonb_typeof(${stagedTransactions.draft} -> 'legs') = 'array'
                  then ${stagedTransactions.draft} -> 'legs'
                else '[]'::jsonb
              end
            ) as leg
            where leg ->> 'categoryId' = ${categoryId}
          )`,
        )!,
        sql`${stagedTransactions.draft} ->> 'type' = ${incompatibleType}`,
      ),
    );
  // What two records said before somebody made one transfer of them, which files
  // under nothing. Undoing that gives both back as they were, so this counts
  // them as it counts a deleted entry.
  const saidIn = (half: AnyPgColumn) =>
    and(
      sql`${half} ->> 'categoryId' = ${categoryId}`,
      sql`${half} ->> 'type' = ${incompatibleType}`,
    );
  const [{ count: joinedCount }] = await tx
    .select({ count: sql<number>`count(*)::int` })
    .from(stagedTransactions)
    .where(
      and(
        eq(stagedTransactions.userId, actor.userId),
        eq(stagedTransactions.status, "joined"),
        or(saidIn(stagedTransactions.draft), saidIn(stagedTransactions.joinedDraft)),
      ),
    );

  if (transactionCount || stagedCount || joinedCount) {
    throw conflict(
      transactionCount || stagedCount
        ? "This category's applicability conflicts with transactions that use it. Use Both or recategorize them first."
        : "This category's applicability conflicts with a transaction that used it before you joined it into a transfer. Use Both, or undo the join first.",
      {
        incompatibleType,
        transactionCount,
        stagedTransactionCount: stagedCount,
      },
    );
  }
}

export async function listCategories(actor: Actor, includeArchived = false) {
  return getDb()
    .select()
    .from(categories)
    .where(
      and(
        eq(categories.userId, actor.userId),
        includeArchived ? sql`true` : sql`${categories.archivedAt} is null`,
      ),
    )
    .orderBy(categories.kind, categories.name);
}

/**
 * The same list, plus how much each category is actually used.
 *
 * Kept apart from `listCategories` because most callers of that are pickers -
 * the category select on every transaction form, the mass edit modals, the
 * staging queue - and they would be paying for two aggregates to render a
 * dropdown. The browser holds this list under three separate cache keys and
 * every category, import, or staging write invalidates all of them, so the
 * waste would land on nearly every page.
 *
 * Counts are ledger-wide. Neither this page nor the payee list carries a date
 * range, so a range-scoped number would be one the reader could not explain or
 * change. A category detail page does have a range bar, and shows it, so a
 * badge reading 43 landing on a list of 7 is a difference the reader can see
 * the reason for.
 */
export async function listCategorySummaries(actor: Actor, includeArchived = false) {
  const db = getDb();
  // Aggregated before the join rather than counted across it: `count(*)` over a
  // left join reports 1 for a category nothing references, and the product of
  // the two sides when both match.
  //
  // A union over both places a committed row can name a category: its own
  // column, or one of its legs. `union` rather than `union all`, and then
  // `count(distinct)`, so a receipt split twice into the same category is one
  // transaction against that category rather than two. Without both, the badge
  // over a category would disagree with the list of transactions underneath it.
  const committedUse = db
    .select({
      categoryId: sql<string>`category_id`.as("category_id"),
      total: sql<number>`count(distinct transaction_id)::int`.as("committed_count"),
    })
    .from(
      sql`(
        select t.category_id, t.id as transaction_id
        from ledger_transaction t
        where t.user_id = ${actor.userId}
          and t.deleted_at is null
          and t.category_id is not null
        union
        select l.category_id, l.transaction_id
        from transaction_leg l
        join ledger_transaction t
          on t.user_id = l.user_id and t.id = l.transaction_id
        where l.user_id = ${actor.userId}
          and t.deleted_at is null
          and l.category_id is not null
          and l.amount <> 0
      ) as committed_category_use`,
    )
    .groupBy(sql`category_id`)
    .as("committed_use");
  //
  // Both places a queued draft can name a category, unioned and counted
  // distinct for the same reason the committed side is: a split names one per
  // leg, and the number over a category has to agree with the guard that
  // refuses to archive or delete it.
  //
  // The user filter is load-bearing in a way its twin on the committed side is
  // not. A transaction's category is held to the same owner by a foreign key; a
  // draft names its category as free JSON text that nothing constrains, so
  // somebody else's staged row can carry this person's category id and only
  // that line keeps it out of their count. The jsonb_typeof guards are there
  // because a staged draft is unvalidated and these slots can hold anything at
  // all, including a scalar that would make jsonb_array_elements raise.
  const stagedUse = db
    .select({
      categoryId: sql<string>`staged_category_id`.as("staged_category_id"),
      total: sql<number>`count(distinct staged_id)::int`.as("staged_count"),
    })
    .from(
      sql`(
        select s.draft ->> 'categoryId' as staged_category_id, s.id as staged_id
        from staged_transaction s
        where s.user_id = ${actor.userId}
          and s.status = 'staged'
          and jsonb_typeof(s.draft -> 'categoryId') = 'string'
        union
        select leg ->> 'categoryId' as staged_category_id, s.id as staged_id
        from staged_transaction s
        cross join lateral jsonb_array_elements(
          case
            when jsonb_typeof(s.draft -> 'legs') = 'array' then s.draft -> 'legs'
            else '[]'::jsonb
          end
        ) as leg
        where s.user_id = ${actor.userId}
          and s.status = 'staged'
          and jsonb_typeof(leg -> 'categoryId') = 'string'
      ) as staged_category_use`,
    )
    .groupBy(sql`staged_category_id`)
    .as("staged_use");

  const rows = await db
    .select({
      ...getTableColumns(categories),
      transactionCount: sql<number>`coalesce(${committedUse.total}, 0)::int`,
      stagedTransactionCount: sql<number>`coalesce(${stagedUse.total}, 0)::int`,
    })
    .from(categories)
    // Left joined so a category nothing references still appears, reported as
    // zero. That is the row somebody came here to find.
    .leftJoin(committedUse, eq(committedUse.categoryId, categories.id))
    // The id is cast to text rather than the draft to uuid. Casting the other
    // way raises on the first draft holding something that is not a uuid, and
    // staging accepts those on purpose, so one bad import would take the whole
    // page down with no way back from the UI.
    .leftJoin(stagedUse, sql`${stagedUse.categoryId} = ${categories.id}::text`)
    .where(
      and(
        eq(categories.userId, actor.userId),
        includeArchived ? sql`true` : sql`${categories.archivedAt} is null`,
      ),
    )
    .orderBy(categories.kind, categories.name);

  return rows.map((row) => {
    const transactionCount = referenceCount(row.transactionCount);
    const stagedTransactionCount = referenceCount(row.stagedTransactionCount);
    return {
      ...row,
      transactionCount,
      stagedTransactionCount,
      totalCount: transactionCount + stagedTransactionCount,
    };
  });
}

/**
 * `count(*)` is a bigint, and node-postgres hands those back as strings, so a
 * missing cast would make the total the two counts concatenated rather than
 * added. The casts above are what prevent that; this is the check that says so
 * out loud if one is ever dropped.
 */
function referenceCount(value: unknown) {
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 0) {
    throw new Error("Database returned an invalid category reference count");
  }
  return parsed;
}

export async function getCategory(actor: Actor, id: string) {
  const [category] = await getDb()
    .select()
    .from(categories)
    .where(and(eq(categories.id, id), eq(categories.userId, actor.userId)))
    .limit(1);
  if (!category) throw notFound("Category not found");
  return category;
}

export async function listDuplicateCategories(actor: Actor) {
  const rows = await getDb()
    .select()
    .from(categories)
    .where(eq(categories.userId, actor.userId))
    .orderBy(categories.name, categories.id);
  const grouped = new Map<string, CategoryRow[]>();

  for (const row of rows) {
    const normalizedName = normalizeHumanName(row.name);
    const group = grouped.get(normalizedName);
    if (group) {
      group.push(row);
    } else {
      grouped.set(normalizedName, [row]);
    }
  }

  return [...grouped.entries()]
    .filter(([, group]) => group.length > 1)
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([normalizedName, group]) => ({
      normalizedName,
      count: group.length,
      // The first entry is the one a merge keeps, so this is preferredCategory
      // and not a copy of it: two spellings of one comparator is two answers
      // to which category survives.
      categories: group.sort(preferredCategory).map((category) => serializeRow(category)),
    }));
}

/**
 * What only a Simple Balance file's move may ask of a create, as an argument
 * rather than a field: a category archived where the file came from arrives
 * archived at the instant it was archived there, with the transactions filed
 * under it written beside it. `categoryCreateSchema` is what a form and a tool
 * send, and neither can create a category already archived, let alone backdate
 * when it was.
 */
export type CategoryCreateOptions = CreateAuditOptions & { readonly archivedAt?: Date };

export async function createCategory(
  actor: Actor,
  input: unknown,
  options: CategoryCreateOptions = {},
  transaction?: DbTransaction,
) {
  const parsed = categoryCreateSchema.parse(input);
  return withTransaction(transaction, async (tx) => {
    await lockCategoryNamespace(tx, actor);
    await assertNormalizedNameAvailable(tx, actor, parsed.name);
    // Checked rather than trusted: a group id that is not this person's must
    // come back as not found rather than as a foreign key error, and the check
    // has to happen under the same lock that keeps the namespace still.
    const groupId = await resolveCategoryGroup(tx, actor, parsed.groupId);
    const [created] = await tx
      .insert(categories)
      .values({
        userId: actor.userId,
        ...parsed,
        groupId,
        ...(options?.archivedAt === undefined ? {} : { archivedAt: options.archivedAt }),
      })
      .returning();
    await writeAudit(tx, actor, {
      entityType: "category",
      entityId: created.id,
      operation: options?.auditOperation ?? "create",
      after: serializeRow(created),
    });
    return serializeRow(created);
  });
}

export async function updateCategory(
  actor: Actor,
  id: string,
  input: unknown,
  transaction?: DbTransaction,
) {
  const parsed = categoryUpdateSchema.parse(input);
  const { expectedVersion, ...changes } = parsed;
  return withTransaction(transaction, async (tx) => {
    await lockCategoryNamespace(tx, actor);
    const [before] = await tx
      .select()
      .from(categories)
      .where(and(eq(categories.id, id), eq(categories.userId, actor.userId)))
      .limit(1);
    if (!before) throw notFound("Category not found");
    if (before.version !== expectedVersion) throw staleVersion({ currentVersion: before.version });
    if (patchChangesNothing(before, changes)) return serializeRow(before);
    if (changes.name !== undefined) {
      await assertNormalizedNameAvailable(tx, actor, changes.name, id);
    }
    if (changes.kind !== undefined && changes.kind !== before.kind) {
      await assertCategoryKindCompatible(tx, actor, id, changes.kind);
    }
    // Absent leaves the group alone, null takes the category out of one, and an
    // id moves it. The same three-way patch every other nullable field here
    // uses, so it reads the same way.
    const groupId =
      changes.groupId === undefined
        ? before.groupId
        : await resolveCategoryGroup(tx, actor, changes.groupId);
    const [updated] = await tx
      .update(categories)
      .set({ ...changes, groupId, version: expectedVersion + 1, updatedAt: new Date() })
      .where(
        and(
          eq(categories.id, id),
          eq(categories.userId, actor.userId),
          eq(categories.version, expectedVersion),
        ),
      )
      .returning();
    if (!updated) throw staleVersion();
    await writeAudit(tx, actor, {
      entityType: "category",
      entityId: id,
      operation: "update",
      before: serializeRow(before),
      after: serializeRow(updated),
    });
    return serializeRow(updated);
  });
}

export async function setCategoryArchived(
  actor: Actor,
  id: string,
  expectedVersion: number,
  archived: boolean,
  transaction?: DbTransaction,
) {
  return withTransaction(transaction, async (tx) => {
    await lockCategoryNamespace(tx, actor);
    const [before] = await tx
      .select()
      .from(categories)
      .where(and(eq(categories.id, id), eq(categories.userId, actor.userId)))
      .limit(1);
    if (!before) throw notFound("Category not found");
    if (before.version !== expectedVersion) throw staleVersion({ currentVersion: before.version });
    // Asked for the state it is already in: nothing moves, so nothing is written.
    if ((before.archivedAt !== null) === archived) return serializeRow(before);
    if (archived && (await activeStagedCategoryReferenceCount(tx, actor, id)) > 0) {
      throw conflict(
        "Resolve staged transactions that reference this category before archiving it.",
      );
    }
    const [updated] = await tx
      .update(categories)
      .set({
        archivedAt: archived ? new Date() : null,
        version: expectedVersion + 1,
        updatedAt: new Date(),
      })
      .where(
        and(
          eq(categories.id, id),
          eq(categories.userId, actor.userId),
          eq(categories.version, expectedVersion),
        ),
      )
      .returning();
    if (!updated) throw staleVersion();
    await writeAudit(tx, actor, {
      entityType: "category",
      entityId: id,
      operation: archived ? "archive" : "unarchive",
      before: serializeRow(before),
      after: serializeRow(updated),
    });
    return serializeRow(updated);
  });
}

/**
 * Everything that would still point at a category if it went, counted for the
 * sentence that refuses to delete it.
 *
 * `categoriesInUse` asks the same of many at once, for cleaning up after an
 * edit, and what counts here has to count there. A recurrence and a template
 * both do: neither holds a foreign key, so nothing in the database would stop
 * the delete, and what is left is a standing instruction or a saved form naming
 * a category that no longer exists.
 */
async function countCategoryUses(tx: DbTransaction, actor: Actor, id: string) {
  // Legs count whatever they are worth, including the zeroed ones. A retired
  // leg keeps the category it was filed under, so the foreign key still holds
  // it: without this the guard would pass and the delete below would fail
  // with a database error instead of the sentence offering to archive.
  const [{ count: transactionCount }] = await tx
    .select({ count: sql<number>`count(*)::int` })
    .from(transactions)
    .where(
      and(
        eq(transactions.userId, actor.userId),
        or(
          eq(transactions.categoryId, id),
          sql`exists (
              select 1 from transaction_leg l
              where l.user_id = ${transactions.userId}
                and l.transaction_id = ${transactions.id}
                and l.category_id = ${id}
            )`,
        )!,
      ),
    );
  // Only rows still in the queue. A row that has been committed keeps its
  // draft, and the transaction it became is already counted above, so
  // counting both left a category that nothing uses permanently undeletable
  // with nothing on screen to explain why.
  const [{ count: stagedCount }] = await tx
    .select({ count: sql<number>`count(*)::int` })
    .from(stagedTransactions)
    .where(
      and(
        eq(stagedTransactions.userId, actor.userId),
        eq(stagedTransactions.status, "staged"),
        or(
          sql`${stagedTransactions.draft} ->> 'categoryId' = ${id}`,
          sql`exists (
              select 1
              from jsonb_array_elements(
                case
                  when jsonb_typeof(${stagedTransactions.draft} -> 'legs') = 'array'
                    then ${stagedTransactions.draft} -> 'legs'
                  else '[]'::jsonb
                end
              ) as leg
              where leg ->> 'categoryId' = ${id}
            )`,
        )!,
      ),
    );
  // A standing instruction is a use like any other, and the one nothing else
  // would catch: it holds no row today and writes one on every occurrence
  // from here on. Deleting underneath it turns every future proposal into a
  // flagged row naming a category that no longer exists.
  const [{ count: recurrenceCount }] = await tx
    .select({ count: sql<number>`count(*)::int` })
    .from(recurrences)
    .where(
      and(
        eq(recurrences.userId, actor.userId),
        or(
          sql`${recurrences.shape} ->> 'categoryId' = ${id}`,
          sql`exists (
              select 1
              from jsonb_array_elements(
                case
                  when jsonb_typeof(${recurrences.shape} -> 'legs') = 'array'
                    then ${recurrences.shape} -> 'legs'
                  else '[]'::jsonb
                end
              ) as leg
              where leg ->> 'categoryId' = ${id}
            )`,
        )!,
      ),
    );
  // A template's draft names a category in jsonb with no foreign key, so
  // nothing above sees it and nothing stops the delete. What is left is a
  // template that cannot be saved and cannot be used, and no sentence
  // anywhere saying which category went missing.
  const [{ count: templateCount }] = await tx
    .select({ count: sql<number>`count(*)::int` })
    .from(transactionTemplates)
    .where(
      and(
        eq(transactionTemplates.userId, actor.userId),
        or(
          sql`${transactionTemplates.draft} ->> 'categoryId' = ${id}`,
          sql`exists (
              select 1
              from jsonb_array_elements(
                case
                  when jsonb_typeof(${transactionTemplates.draft} -> 'legs') = 'array'
                    then ${transactionTemplates.draft} -> 'legs'
                  else '[]'::jsonb
                end
              ) as leg
              where leg ->> 'categoryId' = ${id}
            )`,
        )!,
      ),
    );
  return {
    transactionCount,
    stagedCount,
    recurrenceCount,
    templateCount,
  };
}

export async function deleteCategory(
  actor: Actor,
  id: string,
  expectedVersion: number,
  transaction?: DbTransaction,
) {
  return withTransaction(transaction, async (tx) => {
    await lockCategoryNamespace(tx, actor);
    const [before] = await tx
      .select()
      .from(categories)
      .where(and(eq(categories.id, id), eq(categories.userId, actor.userId)))
      .limit(1);
    if (!before) throw notFound("Category not found");
    if (before.version !== expectedVersion) throw staleVersion({ currentVersion: before.version });
    const { transactionCount, stagedCount, recurrenceCount, templateCount } =
      await countCategoryUses(tx, actor, id);
    if (transactionCount || stagedCount || recurrenceCount || templateCount) {
      // The advice depends on where the category already is: "archive it
      // instead" was returned for an archived one too, a move it had made.
      throw conflict(
        before.archivedAt
          ? "This category is still in use, so it cannot be deleted. It is archived already, which keeps it out of every picker."
          : "This category is in use. Archive it instead of deleting it.",
        {
          transactionCount,
          stagedTransactionCount: stagedCount,
          recurrenceCount,
          templateCount,
        },
      );
    }
    const deleted = await tx
      .delete(categories)
      .where(
        and(
          eq(categories.id, id),
          eq(categories.userId, actor.userId),
          eq(categories.version, expectedVersion),
        ),
      )
      .returning({ id: categories.id });
    if (!deleted.length) throw staleVersion();
    await writeAudit(tx, actor, {
      entityType: "category",
      entityId: id,
      operation: "delete",
      before: serializeRow(before),
    });
    return { id, deleted: true };
  });
}

const categoriesNamedIn = (column: AnyPgColumn) =>
  sql`jsonb_array_elements_text(
    jsonb_path_query_array(${column}, '$.**.categoryId ? (@.type() == "string")')
  )`;

/**
 * Which of these something still points at, each kind of record asked once.
 *
 * Once for all of them, because a file whose category column was the memo
 * brings a category a row, and `countCategoryUses` for each of a thousand read
 * a whole ledger a thousand times.
 *
 * Two things hold a category here that do not hold it against an explicit
 * delete, because there somebody asked for it to go. A budget is a figure that
 * would disappear from a page nobody was looking at. A proposed change is one
 * nobody can edit, so without the category it names it could never be
 * committed, only turned down.
 */
async function categoriesInUse(tx: DbTransaction, actor: Actor, ids: readonly string[]) {
  const isOne = sql`in (${sql.join(
    ids.map((id) => sql`${id}`),
    sql`, `,
  )})`;
  const used = await tx.execute<{ id: string }>(sql`
    select category_id::text as id from ${transactions}
    where user_id = ${actor.userId} and category_id ${isOne}
    union
    select category_id::text from ${transactionLegs}
    where user_id = ${actor.userId} and category_id ${isOne}
    union
    select category_id::text from ${budgetPlans}
    where user_id = ${actor.userId} and category_id ${isOne}
    union
    select category_id::text from ${budgetEntries}
    where user_id = ${actor.userId} and category_id ${isOne}
    union
    select named.id
    from ${stagedTransactions}
    cross join lateral ${categoriesNamedIn(stagedTransactions.draft)} as named (id)
    where user_id = ${actor.userId} and status = 'staged' and named.id ${isOne}
    union
    select named.id
    from ${recurrences}
    cross join lateral ${categoriesNamedIn(recurrences.shape)} as named (id)
    where user_id = ${actor.userId} and named.id ${isOne}
    union
    select named.id
    from ${transactionTemplates}
    cross join lateral ${categoriesNamedIn(transactionTemplates.draft)} as named (id)
    where user_id = ${actor.userId} and named.id ${isOne}
    union
    select named.id
    from ${changeProposals}
    cross join lateral jsonb_array_elements_text(
      jsonb_path_query_array(${changeProposals.request}, '$.** ? (@.type() == "string")')
    ) as named (id)
    where user_id = ${actor.userId} and named.id ${isOne}
  `);
  return new Set(used.rows.map((row) => row.id));
}

/**
 * Removes a category an edit has just left with nothing pointing at it.
 *
 * Called with the categories a transaction or staged row referenced *before* the
 * write, so the only ones considered are ones somebody moved money off. A
 * category that was already empty is left alone, because nobody has touched it
 * and it may well be there on purpose, waiting for next month.
 *
 * Anything still in use survives, templates and recurrences included: the
 * question asked here is nearly the one `deleteCategory` asks, and a category
 * held only by a standing instruction is held all the same. `categoriesInUse`
 * says where the two part.
 */
export async function pruneOrphanedCategories(
  tx: DbTransaction,
  actor: Actor,
  candidateIds: readonly string[],
) {
  const unique = [...new Set(candidateIds.filter(Boolean))];
  if (!unique.length) return [];

  await lockCategoryNamespace(tx, actor);
  const used = await categoriesInUse(tx, actor, unique);
  const orphaned = unique.filter((id) => !used.has(id));
  if (!orphaned.length) return [];
  const removed = await tx
    .delete(categories)
    .where(and(eq(categories.userId, actor.userId), inArray(categories.id, orphaned)))
    .returning();
  await writeAuditMany(
    tx,
    actor,
    removed.map((before) => ({
      entityType: "category",
      entityId: before.id,
      operation: "delete",
      before: serializeRow(before),
    })),
  );
  return removed.map((row) => row.id);
}

/**
 * Removes the categories a file brought with it, once the last of its rows has
 * been dropped from the queue.
 *
 * Narrower than what an edit clears, because dropping a row files nothing
 * anywhere else and so says nothing about a category somebody made by hand. Only
 * one an import created goes, and only while nobody has changed it since.
 */
export async function pruneImportedCategories(
  tx: DbTransaction,
  actor: Actor,
  candidateIds: readonly string[],
) {
  const unique = [...new Set(candidateIds)];
  if (!unique.length) return [];
  await lockCategoryNamespace(tx, actor);
  const imported = await tx
    .select({ id: categories.id })
    .from(categories)
    .where(
      and(
        eq(categories.userId, actor.userId),
        inArray(categories.id, unique),
        eq(categories.version, 1),
        sql`exists (
          select 1 from ${auditEvents}
          where ${auditEvents.userId} = ${categories.userId}
            and ${auditEvents.entityType} = 'category'
            and ${auditEvents.entityId} = ${categories.id}::text
            and ${auditEvents.operation} in ('create_from_csv', 'create_from_statement')
        )`,
      ),
    );
  return pruneOrphanedCategories(
    tx,
    actor,
    imported.map((row) => row.id),
  );
}

function mergedCategoryKind(rows: CategoryRow[]) {
  const kinds = new Set(rows.map((row) => row.kind));
  return kinds.size === 1 ? rows[0]!.kind : "both";
}

/**
 * A stored draft or shape with every source category in it renamed to the
 * target, on the entry itself and on each of its legs.
 *
 * It rewrites the text because Citus refuses the other way: taking `legs` apart
 * and putting it back needs `jsonb_agg`, which is not immutable, and inside a
 * CASE that is an error. The text of a jsonb value is written one way only, and
 * a quote inside one of its strings is escaped, so a note that spells this out
 * is not matched. A `categoryId` of null or none is not either, which keeps a
 * split from gaining a category of its own.
 */
function recategorized(column: AnyPgColumn, sourceIds: string[], targetId: string) {
  const named = `"categoryId": "(${sourceIds.join("|")})"`;
  return sql`regexp_replace(${column}::text, ${named}, ${`"categoryId": "${targetId}"`}, 'g')::jsonb`;
}

/**
 * What a merge returns, named because a replay has to return it too.
 *
 * The counts are of what that merge moved when it ran, so a stored reply is a
 * record of the first attempt rather than a fresh count — which is the point:
 * the caller asked once, and both answers describe the same one merge.
 */
export type CategoryMergeResult = {
  targetCategory: ReturnType<typeof serializeRow<CategoryRow>>;
  mergedSourceCategoryIds: string[];
  updatedTransactionCount: number;
  updatedStagedTransactionCount: number;
};

const listOf = (ids: readonly string[]) =>
  sql.join(
    ids.map((id) => sql`${id}`),
    sql`, `,
  );

const filedUnder = (actor: Actor, ids: readonly string[]) => ({
  entries: and(
    eq(transactions.userId, actor.userId),
    or(
      inArray(transactions.categoryId, [...ids]),
      // The person said again and not the entry's own column, which a cluster
      // does not see as one shard's inside an `or`.
      sql`exists (
        select 1 from transaction_leg l
        where l.user_id = ${actor.userId}
          and l.transaction_id = ${transactions.id}
          and l.category_id in (${listOf(ids)})
      )`,
    ),
  ),
  waiting: and(
    eq(stagedTransactions.userId, actor.userId),
    or(
      inArray(sql<string>`${stagedTransactions.draft} ->> 'categoryId'`, [...ids]),
      sql`exists (
        select 1
        from jsonb_array_elements(
          case
            when jsonb_typeof(${stagedTransactions.draft} -> 'legs') = 'array'
              then ${stagedTransactions.draft} -> 'legs'
            else '[]'::jsonb
          end
        ) as leg
        where leg ->> 'categoryId' in (${listOf(ids)})
      )`,
    ),
  ),
});

/** A category can be on every entry there is, and one transaction refiles them all. */
export const expectFiled = async (actor: Actor, ids: readonly string[]) => {
  const { entries, waiting } = filedUnder(actor, ids);
  expectRows(
    (await getDb().$count(transactions, entries)) +
      (await getDb().$count(stagedTransactions, waiting)),
  );
};

export async function mergeCategories(
  actor: Actor,
  input: unknown,
  transaction?: DbTransaction,
): Promise<CategoryMergeResult> {
  const parsed = categoryMergeSchema.parse(input);
  const sourceCategoryIds = [...new Set(parsed.sourceCategoryIds)];

  if (sourceCategoryIds.length !== parsed.sourceCategoryIds.length) {
    throw validationError("Source category IDs must be unique");
  }
  if (sourceCategoryIds.includes(parsed.targetCategoryId)) {
    throw validationError("The target category cannot also be a source category");
  }
  for (const sourceId of sourceCategoryIds) {
    if (parsed.expectedVersions[sourceId] === undefined) {
      throw validationError("An expected version is required for every source category", {
        categoryId: sourceId,
      });
    }
  }

  // What the key is a key *to*. A replay is the same merge asked for twice, so
  // the payload carries the sources and the target and not the versions: the
  // versions are what the caller had read when it first asked, and a retry that
  // sent them again would be told its own successful merge was somebody else's
  // change.
  const idempotencyPayload = {
    sourceCategoryIds,
    targetCategoryId: parsed.targetCategoryId,
  };

  if (!transaction) await expectFiled(actor, sourceCategoryIds);

  return withTransaction(transaction, async (tx) => {
    if (parsed.idempotencyKey !== undefined) {
      await lockIdempotencyKey(tx, actor, "category.merge", parsed.idempotencyKey);
      const existing = await getIdempotent<CategoryMergeResult>(
        tx,
        actor,
        "category.merge",
        parsed.idempotencyKey,
        idempotencyPayload,
      );
      if (existing) return existing;
    }
    await lockCategoryNamespace(tx, actor);

    const requestedIds = [parsed.targetCategoryId, ...sourceCategoryIds];
    const requestedCategories = await tx
      .select()
      .from(categories)
      .where(and(eq(categories.userId, actor.userId), inArray(categories.id, requestedIds)))
      .for("update");

    if (requestedCategories.length !== requestedIds.length) {
      throw notFound("One or more categories were not found");
    }

    const categoryById = new Map(requestedCategories.map((category) => [category.id, category]));
    const target = categoryById.get(parsed.targetCategoryId)!;
    if (target.version !== parsed.targetExpectedVersion) {
      throw staleVersion({
        categoryId: target.id,
        currentVersion: target.version,
      });
    }

    const sources = sourceCategoryIds.map((sourceId) => {
      const source = categoryById.get(sourceId)!;
      const expectedVersion = parsed.expectedVersions[sourceId];
      if (source.version !== expectedVersion) {
        throw staleVersion({
          categoryId: source.id,
          currentVersion: source.version,
        });
      }
      return source;
    });

    const sourceIdList = listOf(sourceCategoryIds);
    // A split files its money by leg, so the rows answering to a merged
    // category are found through the legs as well as through the column. A leg
    // still pointing at a source when the delete below runs breaks its foreign
    // key, taking the whole merge with it.
    //
    // Both at once and in id order, as a mass delete and a payee merge take the
    // same rows, or each could hold one the other is waiting for.
    const { entries, waiting } = filedUnder(actor, sourceCategoryIds);
    const rowsBefore = await tx
      .select()
      .from(transactions)
      .where(entries)
      .orderBy(transactions.id)
      .for("update");
    // A split never has a category of its own, so a row is in one of these.
    const [transactionRowsBefore, legTransactionRowsBefore] = [
      rowsBefore.filter((row) => row.categoryId !== null),
      rowsBefore.filter((row) => row.categoryId === null),
    ];
    // Read before the rewrite, for the audit entries below: the label on a leg
    // is all a merge changes about most splits, and no column of the row says so.
    const legsBefore = await legsByTransaction(
      tx,
      actor,
      legTransactionRowsBefore.map((row) => row.id),
    );
    // Both sets, because a merge rewrites the column on one and the legs on the
    // other, and both bump the parent transaction's version. A row on a frozen
    // account, or with a part in one, may not change, and the merge is refused
    // whole rather than applied to the rest: half a merge leaves two categories
    // where it reports one.
    assertAccountsWritable(
      await accountFreeze(tx, actor),
      rowsBefore.flatMap((row) => heldAccountIds(row, legsBefore.get(row.id))),
      sourceCategoryIds.length > 1 ? "categories" : undefined,
    );
    const stagedRowsBefore = await tx
      .select()
      .from(stagedTransactions)
      .where(waiting)
      .orderBy(stagedTransactions.id)
      .for("update");

    const [updatedTarget] = await tx
      .update(categories)
      .set({
        kind: mergedCategoryKind([target, ...sources]),
        version: parsed.targetExpectedVersion + 1,
        updatedAt: new Date(),
      })
      .where(
        and(
          eq(categories.id, target.id),
          eq(categories.userId, actor.userId),
          eq(categories.version, parsed.targetExpectedVersion),
        ),
      )
      .returning();
    if (!updatedTarget) throw staleVersion();

    const updatedTransactions = transactionRowsBefore.length
      ? await tx
          .update(transactions)
          .set({
            categoryId: target.id,
            version: sql`${transactions.version} + 1`,
            updatedAt: new Date(),
          })
          .where(
            and(
              eq(transactions.userId, actor.userId),
              inArray(transactions.categoryId, sourceCategoryIds),
            ),
          )
          .returning()
      : [];
    const updatedLegTransactions: typeof legTransactionRowsBefore = [];
    if (legTransactionRowsBefore.length) {
      await tx
        .update(transactionLegs)
        .set({ categoryId: target.id, updatedAt: new Date() })
        .where(
          and(
            eq(transactionLegs.userId, actor.userId),
            inArray(transactionLegs.categoryId, sourceCategoryIds),
          ),
        );
      // The version has to move with the label. A mass edit describes the set
      // it is about to change by id and version, so a leg relabeled underneath
      // one would leave that description agreeing about a row that changed.
      // A batch of rows to a statement, here and for the queue below, because a
      // category can be on every row ever imported and one takes 65,535 values.
      for (const chunk of chunksOf(legTransactionRowsBefore)) {
        updatedLegTransactions.push(
          ...(await tx
            .update(transactions)
            .set({
              version: sql`${transactions.version} + 1`,
              updatedAt: new Date(),
            })
            .where(
              and(
                eq(transactions.userId, actor.userId),
                inArray(
                  transactions.id,
                  chunk.map((row) => row.id),
                ),
              ),
            )
            .returning()),
        );
      }
    }
    const updatedStages: typeof stagedRowsBefore = [];
    for (const chunk of chunksOf(stagedRowsBefore)) {
      updatedStages.push(
        ...(await tx
          .update(stagedTransactions)
          .set({
            draft: recategorized(stagedTransactions.draft, sourceCategoryIds, target.id),
            version: sql`${stagedTransactions.version} + 1`,
            updatedAt: new Date(),
          })
          .where(
            and(
              eq(stagedTransactions.userId, actor.userId),
              inArray(
                stagedTransactions.id,
                chunk.map((row) => row.id),
              ),
            ),
          )
          .returning()),
      );
    }

    // And what an entry said before it was joined into a transfer, which is
    // where undoing the join looks. It is never a split.
    await tx
      .update(stagedTransactions)
      .set({
        joinedDraft: recategorized(stagedTransactions.joinedDraft, sourceCategoryIds, target.id),
      })
      .where(
        and(
          eq(stagedTransactions.userId, actor.userId),
          eq(stagedTransactions.status, "joined"),
          inArray(
            sql<string>`${stagedTransactions.joinedDraft} ->> 'categoryId'`,
            sourceCategoryIds,
          ),
        ),
      );

    // A standing instruction is a reference too, and one that keeps producing
    // rows after the merge. Left naming a hard-deleted id it would propose a
    // flagged row on every occurrence from here on. The version is
    // deliberately not bumped: a merge relabels what a recurrence points at
    // without changing what somebody configured, and bumping it would make
    // every open form stale for a reason nobody can see. Selected first, and
    // for update, so the audit entry below can say what each one held —
    // the transaction and staged rewrites already do, and a rewrite that
    // leaves no record is invisible to the person wondering why their
    // recurrence changed category.
    const recurrenceRowsBefore = await tx
      .select()
      .from(recurrences)
      .where(
        and(
          eq(recurrences.userId, actor.userId),
          or(
            sql`${recurrences.shape} ->> 'categoryId' in (${sourceIdList})`,
            sql`exists (
              select 1
              from jsonb_array_elements(
                case
                  when jsonb_typeof(${recurrences.shape} -> 'legs') = 'array'
                    then ${recurrences.shape} -> 'legs'
                  else '[]'::jsonb
                end
              ) as leg
              where leg ->> 'categoryId' in (${sourceIdList})
            )`,
          )!,
        ),
      )
      .orderBy(recurrences.id)
      .for("update");
    const updatedRecurrences = await tx
      .update(recurrences)
      .set({
        shape: recategorized(recurrences.shape, sourceCategoryIds, target.id),
        updatedAt: new Date(),
      })
      .where(
        and(
          eq(recurrences.userId, actor.userId),
          inArray(
            recurrences.id,
            recurrenceRowsBefore.map((row) => row.id),
          ),
        ),
      )
      .returning();

    // A template is the same standing reference one door along. deleteCategory
    // refuses while a template names the category — "what is left is a
    // template that cannot be saved and cannot be used" — and a merge that
    // hard-deletes the source produces exactly that state unless it rewrites
    // the draft too. The predicate is countCategoryUses' own, and the rewrite
    // is the staged-draft rewrite's shape; the version stays where it is for
    // the recurrence's reason.
    const templateRowsBefore = await tx
      .select()
      .from(transactionTemplates)
      .where(
        and(
          eq(transactionTemplates.userId, actor.userId),
          or(
            sql`${transactionTemplates.draft} ->> 'categoryId' in (${sourceIdList})`,
            sql`exists (
              select 1
              from jsonb_array_elements(
                case
                  when jsonb_typeof(${transactionTemplates.draft} -> 'legs') = 'array'
                    then ${transactionTemplates.draft} -> 'legs'
                  else '[]'::jsonb
                end
              ) as leg
              where leg ->> 'categoryId' in (${sourceIdList})
            )`,
          )!,
        ),
      )
      .orderBy(transactionTemplates.id)
      .for("update");
    const updatedTemplates = templateRowsBefore.length
      ? await tx
          .update(transactionTemplates)
          .set({
            draft: recategorized(transactionTemplates.draft, sourceCategoryIds, target.id),
            updatedAt: new Date(),
          })
          .where(
            and(
              eq(transactionTemplates.userId, actor.userId),
              inArray(
                transactionTemplates.id,
                templateRowsBefore.map((row) => row.id),
              ),
            ),
          )
          .returning()
      : [];

    // A merge moves what a source held onto the target, and a budget is
    // something it held. Left alone, the composite foreign key took every plan
    // and every override with the source row, silently and with nothing in the
    // audit log naming a budget.
    //
    // Moving them means the target must still satisfy the rule that no two
    // plans for one category, period unit and currency may cover the same
    // period. Checking each source against the target alone was not enough:
    // two budgeted sources merged into one target both passed and landed
    // together, producing exactly the double-budget the rule exists to
    // prevent. So the check is over the whole set the target will end up with.
    const movingPlans = await tx
      .select()
      .from(budgetPlans)
      .where(
        and(
          eq(budgetPlans.userId, actor.userId),
          inArray(budgetPlans.categoryId, sourceCategoryIds),
        ),
      );
    if (movingPlans.length > 0) {
      const targetPlans = await tx
        .select()
        .from(budgetPlans)
        .where(
          and(
            eq(budgetPlans.userId, actor.userId),
            eq(budgetPlans.categoryId, parsed.targetCategoryId),
          ),
        );
      // Grouped by what a window is scoped to, then compared window by window,
      // because two plans on one unit and currency are perfectly legal when
      // one ends before the other starts. Keying on unit and currency alone
      // refused a 2025 budget merging into a 2026 one.
      const byScope = new Map<string, { activeFrom: string; activeTo: string | null }[]>();
      for (const plan of [...targetPlans, ...movingPlans]) {
        const key = `${plan.periodUnit}:${plan.currency}`;
        const group = byScope.get(key) ?? [];
        const overlaps = group.find(
          (other) =>
            !(other.activeTo !== null && other.activeTo < plan.activeFrom) &&
            !(plan.activeTo !== null && other.activeFrom > plan.activeTo),
        );
        if (overlaps) {
          throw conflict(
            "Both categories are budgeted over the same periods, so merging them would leave two budgets for one period. End or delete one of the budgets first, then merge.",
            {
              periodUnit: plan.periodUnit,
              currency: plan.currency,
              activeFrom: plan.activeFrom,
            },
          );
        }
        group.push({ activeFrom: plan.activeFrom, activeTo: plan.activeTo });
        byScope.set(key, group);
      }
      for (const plan of movingPlans) {
        await tx
          .update(budgetPlans)
          .set({
            categoryId: parsed.targetCategoryId,
            version: plan.version + 1,
            updatedAt: new Date(),
          })
          .where(and(eq(budgetPlans.id, plan.id), eq(budgetPlans.userId, actor.userId)));
      }
      await writeAuditMany(
        tx,
        actor,
        movingPlans.map((plan) => ({
          entityType: "budget_plan",
          entityId: plan.id,
          operation: "budgetPlan.moveOnMerge",
          before: serializeRow(plan),
          after: serializeRow({
            ...plan,
            categoryId: parsed.targetCategoryId,
            version: plan.version + 1,
          }),
        })),
      );
    }

    // An override is scoped to one period as well, so two of them collide only
    // when they name the same one.
    const movingEntries = await tx
      .select()
      .from(budgetEntries)
      .where(
        and(
          eq(budgetEntries.userId, actor.userId),
          inArray(budgetEntries.categoryId, sourceCategoryIds),
        ),
      );
    if (movingEntries.length > 0) {
      const targetEntries = await tx
        .select()
        .from(budgetEntries)
        .where(
          and(
            eq(budgetEntries.userId, actor.userId),
            eq(budgetEntries.categoryId, parsed.targetCategoryId),
          ),
        );
      const seen = new Set<string>();
      for (const entry of [...targetEntries, ...movingEntries]) {
        const key = `${entry.periodUnit}:${entry.currency}:${entry.periodStart}`;
        if (seen.has(key)) {
          throw conflict(
            "Both categories have an amount set for the same period, so merging them would leave two. Remove one of them first, then merge.",
            { periodStart: entry.periodStart, currency: entry.currency },
          );
        }
        seen.add(key);
      }
      for (const entry of movingEntries) {
        await tx
          .update(budgetEntries)
          .set({
            categoryId: parsed.targetCategoryId,
            version: entry.version + 1,
            updatedAt: new Date(),
          })
          .where(and(eq(budgetEntries.id, entry.id), eq(budgetEntries.userId, actor.userId)));
      }
      await writeAuditMany(
        tx,
        actor,
        movingEntries.map((entry) => ({
          entityType: "budget_entry",
          entityId: entry.id,
          operation: "budgetEntry.moveOnMerge",
          before: serializeRow(entry),
          after: serializeRow({
            ...entry,
            categoryId: parsed.targetCategoryId,
            version: entry.version + 1,
          }),
        })),
      );
    }

    const deletedSources = await tx
      .delete(categories)
      .where(and(eq(categories.userId, actor.userId), inArray(categories.id, sourceCategoryIds)))
      .returning({ id: categories.id });
    if (deletedSources.length !== sourceCategoryIds.length) {
      throw staleVersion();
    }

    // Transactions, not references. A row whose column named one source and
    // whose legs named another is one transaction updated, which is what the
    // screen reporting this number says it means.
    const updatedTransactionCount = new Set(
      [...updatedTransactions, ...updatedLegTransactions].map((row) => row.id),
    ).size;

    const legsAfter = (id: string) =>
      (legsBefore.get(id) ?? []).map((leg) =>
        leg.categoryId && sourceCategoryIds.includes(leg.categoryId)
          ? { ...leg, categoryId: target.id }
          : leg,
      );
    const transactionBeforeById = new Map(
      [...transactionRowsBefore, ...legTransactionRowsBefore].map((row) => [row.id, row]),
    );
    const stagedBeforeById = new Map(stagedRowsBefore.map((row) => [row.id, row]));
    // The merge itself is set-based: a statement a batch at the most. The
    // audit trail it leaves has one row per affected transaction, and writing
    // those one insert at a time made a merge of a well-used category cost
    // tens of thousands of sequential round trips more than the merge did.
    await writeAuditMany(tx, actor, [
      ...[...updatedTransactions, ...updatedLegTransactions].map((updated) => ({
        entityType: "transaction",
        entityId: updated.id,
        operation: "category_merge",
        before: auditedTransaction(
          transactionBeforeById.get(updated.id)!,
          legsBefore.get(updated.id) ?? [],
        ),
        after: auditedTransaction(updated, legsAfter(updated.id)),
      })),
      ...updatedStages.map((updated) => ({
        entityType: "staged_transaction",
        entityId: updated.id,
        operation: "category_merge",
        before: auditedRow(stagedBeforeById.get(updated.id)),
        after: auditedRow(updated),
      })),
      ...updatedRecurrences.map((updated) => ({
        entityType: "recurrence",
        entityId: updated.id,
        operation: "category_merge",
        before: serializeRow(recurrenceRowsBefore.find((row) => row.id === updated.id)),
        after: serializeRow(updated),
      })),
      ...updatedTemplates.map((updated) => ({
        entityType: "transaction_template",
        entityId: updated.id,
        operation: "category_merge",
        before: serializeRow(templateRowsBefore.find((row) => row.id === updated.id)),
        after: serializeRow(updated),
      })),
      ...sources.map((source) => ({
        entityType: "category",
        entityId: source.id,
        operation: "merge_into",
        before: serializeRow(source),
        after: {
          mergedIntoCategoryId: updatedTarget.id,
          mergedIntoCategoryName: updatedTarget.name,
        },
      })),
    ]);
    await writeAudit(tx, actor, {
      entityType: "category",
      entityId: updatedTarget.id,
      operation: "merge",
      before: serializeRow(target),
      after: {
        ...serializeRow(updatedTarget),
        mergedSourceCategoryIds: sourceCategoryIds,
        updatedTransactionCount,
        updatedStagedTransactionCount: updatedStages.length,
      },
    });

    const response: CategoryMergeResult = {
      targetCategory: serializeRow(updatedTarget),
      mergedSourceCategoryIds: sourceCategoryIds,
      updatedTransactionCount,
      updatedStagedTransactionCount: updatedStages.length,
    };
    if (parsed.idempotencyKey !== undefined) {
      await setIdempotent(
        tx,
        actor,
        "category.merge",
        parsed.idempotencyKey,
        idempotencyPayload,
        response,
      );
    }
    return response;
  });
}
