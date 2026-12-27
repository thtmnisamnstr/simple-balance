import { randomUUID } from "node:crypto";
import { and, asc, eq, inArray, or, sql, type SQL } from "drizzle-orm";
import type { AnyPgColumn } from "drizzle-orm/pg-core";
import type { Actor } from "../../shared/domain.js";
import { tagMergeSchema, tagUpdateSchema } from "../../shared/domain.js";
import { cleanHumanName, normalizeHumanName } from "../../shared/names.js";
import { getDb, type DbTransaction, withTransaction } from "../db/client.js";
import { expectRows } from "../db/fair-share.js";
import {
  recurrences,
  stagedTransactions,
  tags,
  transactionLegs,
  transactions,
  transactionTemplates,
  type TagRow,
} from "../db/schema.js";
import { accountFreeze, assertAccountsWritable } from "./accounts.js";
import { chunksOf } from "./batches.js";
import { duplicate, notFound, staleVersion, validationError } from "./errors.js";
import {
  auditedRow,
  getIdempotent,
  lockCategoryNamespace,
  lockIdempotencyKey,
  patchChangesNothing,
  sameStoredValue,
  serializeRow,
  setIdempotent,
  writeAudit,
  writeAuditMany,
} from "./helpers.js";
import { foldedPayee } from "./payee-sql.js";
import { rewriteSavedFilterTags, tagsInSavedFilters } from "./saved-filters.js";
import { DRAFT_TAG_IDS, DRAFT_TAG_NAMES, draftCarriesTag } from "./staged-sql.js";
import { auditedTransaction, heldAccountIds, legsByTransaction } from "./transaction-legs.js";

/**
 * Tags are named under the category namespace lock rather than one of their own.
 * An entry names both, so a second lock would be a second thing to take in the
 * right order on every path that writes one.
 */

type Holder = Record<string, unknown>;
type Named = { ids: string[]; names: string[] };

const isHolder = (value: unknown): value is Holder =>
  value !== null && typeof value === "object" && !Array.isArray(value);
const isTextList = (value: unknown): value is string[] =>
  Array.isArray(value) && value.every((item) => typeof item === "string");

/** What one holder says of its tags, or nothing where it says it unreadably. */
function namedBy({ tagIds, tagNames }: Holder): Named | undefined {
  const [ids, names] = [tagIds ?? [], tagNames ?? []];
  return isTextList(ids) && isTextList(names) ? { ids, names } : undefined;
}

/** An entry and each part of its split, which is everywhere it can carry tags. */
const holdersIn = (entry: unknown): Holder[] =>
  isHolder(entry) ? [entry, ...(Array.isArray(entry.legs) ? entry.legs.filter(isHolder) : [])] : [];

const allNamedIn = (entry: unknown) => holdersIn(entry).flatMap((holder) => namedBy(holder) ?? []);

/** The tags an entry, a draft or a template names by id, on the whole of it or a part. */
export const tagIdsIn = (entry: unknown) => [
  ...new Set(allNamedIn(entry).flatMap((named) => named.ids)),
];

export const namesATag = (entry: unknown) =>
  allNamedIn(entry).some((named) => named.ids.length > 0 || named.names.length > 0);

/** The tags one state of an entry had and the next does not. */
export function tagsReleasedBy(before: unknown, after: unknown) {
  const kept = new Set(tagIdsIn(after));
  return tagIdsIn(before).filter((id) => !kept.has(id));
}

/**
 * A draft with its tags changed, on the whole of it and on each part.
 *
 * One changed to none says nothing of tags rather than holding an empty list,
 * so two drafts that carry the same ones are the same draft. One `change` hands
 * back as it was is left as it was, and so is a list that is not one, for
 * validation to say so.
 */
function retagEach<T>(draft: T, change: (named: Named, whole: boolean) => Named): T {
  if (!isHolder(draft)) return draft;
  const retagged = (holder: Holder, whole: boolean) => {
    const named = namedBy(holder);
    const next = named && change(named, whole);
    if (!next || next === named) return holder;
    const { tagIds: _ids, tagNames: _names, ...rest } = holder;
    const names = new Map(next.names.map((name) => [normalizeHumanName(name), name]));
    return {
      ...rest,
      ...(next.ids.length ? { tagIds: [...new Set(next.ids)] } : {}),
      ...(names.size ? { tagNames: [...names.values()] } : {}),
    };
  };
  return {
    ...retagged(draft, true),
    ...(Array.isArray(draft.legs)
      ? { legs: draft.legs.map((leg) => (isHolder(leg) ? retagged(leg, false) : leg)) }
      : {}),
  } as T;
}

/** The tags here: which ids there are, and which one a name is matched to. */
export type TagsHere = { ids: Set<string>; byName: Map<string, string> };

export async function loadTags(tx: DbTransaction, actor: Actor): Promise<TagsHere> {
  const rows = await tx
    .select({ id: tags.id, normalizedName: tags.normalizedName })
    .from(tags)
    .where(eq(tags.userId, actor.userId));
  return {
    ids: new Set(rows.map((row) => row.id)),
    byName: new Map(rows.map((row) => [row.normalizedName, row.id])),
  };
}

/** Each name that is a tag here as that tag, and the others left as names. */
export const withTagsFound = <T>(draft: T, here: TagsHere): T =>
  retagEach(draft, (named) => {
    if (!named.names.length) return named;
    const found = named.names.map((name) => here.byName.get(normalizeHumanName(name)));
    return {
      ids: [...named.ids, ...found.filter((id) => id !== undefined)],
      names: named.names.filter((_name, index) => found[index] === undefined),
    };
  });

/**
 * A stored draft as a save of it would keep its tags, for comparing the two.
 *
 * A name is kept until there is a tag that answers to it, so a draft written
 * before that tag was made says by name what its next save says by id. That is
 * the same tag, and nobody changed anything.
 */
export async function withStoredTagsFound<T>(tx: DbTransaction, actor: Actor, stored: T) {
  return allNamedIn(stored).some((named) => named.names.length)
    ? withTagsFound(stored, await loadTags(tx, actor))
    : stored;
}

/** A draft's tags as the queue keeps them, where no list and an empty one are the same. */
export const tidyTags = <T>(draft: T): T => retagEach(draft, (named) => ({ ...named }));

/**
 * Settle a draft's tags before anything is written, making the ones it names
 * that are not here.
 *
 * This writes, so only a path that is already committing may call it. What it
 * makes goes into `here`, so the next entry of a batch finds it.
 */
export async function resolveDraftTags<T>(
  tx: DbTransaction,
  actor: Actor,
  draft: T,
  known?: TagsHere,
): Promise<T> {
  const names = allNamedIn(draft).flatMap((named) => named.names);
  if (!names.length) return draft;
  await lockCategoryNamespace(tx, actor);
  const here = known ?? (await loadTags(tx, actor));
  for (const name of names) {
    const normalizedName = normalizeHumanName(name);
    if (here.byName.has(normalizedName)) continue;
    const [created] = await tx
      .insert(tags)
      .values({ userId: actor.userId, name: cleanHumanName(name), normalizedName })
      .returning();
    await writeAudit(tx, actor, {
      entityType: "tag",
      entityId: created!.id,
      operation: "create_from_transaction",
      after: serializeRow(created),
    });
    here.ids.add(created!.id);
    here.byName.set(normalizedName, created!.id);
  }
  return withTagsFound(draft, here);
}

/** Refuses an entry carrying a tag that is not one of this person's. */
export function assertTagsHere(entry: unknown, here: TagsHere) {
  const missing = tagIdsIn(entry).filter((id) => !here.ids.has(id));
  if (missing.length) {
    throw validationError("That tag was not found. It may have been deleted.", { tagIds: missing });
  }
}

/** A template's draft or a recurrence's, with its tags as those are kept. */
export async function keptTags<T>(tx: DbTransaction, actor: Actor, draft: T): Promise<T> {
  if (!namesATag(draft)) return tidyTags(draft);
  const here = await loadTags(tx, actor);
  assertTagsHere(draft, here);
  return tidyTags(withTagsFound(draft, here));
}

/** What a mass edit asks of tags. */
export type TagPatch = {
  addTagIds?: readonly string[];
  addTagNames?: readonly string[];
  removeTagIds?: readonly string[];
};

export const patchesTags = (patch: TagPatch) =>
  Boolean(patch.addTagIds ?? patch.addTagNames ?? patch.removeTagIds);

/**
 * A draft as a mass edit leaves its tags. One added goes on the entry, and one
 * taken off goes from the parts of a split as well, so that afterward none of
 * the rows carries it.
 */
export function patchTags<T>(draft: T, patch: TagPatch): T {
  if (!patchesTags(patch)) return draft;
  const removed = new Set(patch.removeTagIds);
  return retagEach(draft, ({ ids, names }, whole) => ({
    ids: [...ids.filter((id) => !removed.has(id)), ...(whole ? (patch.addTagIds ?? []) : [])],
    names: [...names, ...(whole ? (patch.addTagNames ?? []) : [])],
  }));
}

/**
 * A mass edit's tags with each name that is one here said by its id.
 *
 * Whether the ones to take off are here is for the plan to refuse, before the
 * first batch. A batch being written does not ask again: a tag goes with the
 * last thing that carries it, which may have been in the batch before.
 */
export function knownTagPatch<Patch extends TagPatch>(
  patch: Patch,
  here: TagsHere,
  write = false,
): Patch {
  if (!patchesTags(patch)) return patch;
  const removed = write ? [] : (patch.removeTagIds ?? []);
  assertTagsHere({ tagIds: [...(patch.addTagIds ?? []), ...removed] }, here);
  if (!patch.addTagNames) return patch;
  const { tagIds, tagNames }: { tagIds?: readonly string[]; tagNames?: readonly string[] } =
    withTagsFound({ tagIds: patch.addTagIds, tagNames: patch.addTagNames }, here);
  return { ...patch, addTagIds: tagIds, addTagNames: tagNames };
}

/**
 * A mass edit's tags with each name as the tag it is, made here if it has to be
 * and the edit is being written. Where it is only being worked out, one nobody
 * has made stands in as an id of its own, so that a row it would go on still
 * counts as a row that changes.
 */
export async function settleTagPatch<Patch extends TagPatch>(
  tx: DbTransaction,
  actor: Actor,
  patch: Patch,
  here: TagsHere,
  write: boolean,
): Promise<Patch> {
  const known = knownTagPatch(patch, here, write);
  if (!known.addTagNames) return known;
  if (write) await resolveDraftTags(tx, actor, { tagNames: known.addTagNames }, here);
  else {
    for (const name of known.addTagNames) {
      const standIn = randomUUID();
      here.ids.add(standIn);
      here.byName.set(normalizeHumanName(name), standIn);
    }
  }
  return knownTagPatch(known, here, write);
}

async function everyTag(actor: Actor) {
  const rows = await getDb()
    .select()
    .from(tags)
    .where(eq(tags.userId, actor.userId))
    .orderBy(asc(tags.name), asc(tags.id));
  return rows.map(tagView);
}

const tagView = ({ userId: _userId, normalizedName: _normalizedName, ...row }: TagRow) =>
  serializeRow(row);

/** Every tag here, for a picker. Whole, so there is no page after it. */
export async function listTags(actor: Actor) {
  return { items: await everyTag(actor), nextCursor: null };
}

/**
 * Every tag with how many entries carry it.
 *
 * An entry counts once however many of its parts have the tag, so the number is
 * the length of the list it links to. A waiting row that has the tag by name
 * counts too, for the same reason.
 */
export async function listTagSummaries(actor: Actor) {
  const db = getDb();
  const committed = await db.execute<{ tag_id: string; total: number }>(sql`
    select tag_id, count(distinct id)::int as total
    from (
      select t.id, unnest(t.tag_ids) as tag_id
      from ledger_transaction t
      where t.user_id = ${actor.userId} and t.deleted_at is null and t.tag_ids is not null
      union all
      select t.id, unnest(l.tag_ids)
      from transaction_leg l
      join ledger_transaction t on t.user_id = l.user_id and t.id = l.transaction_id
      where l.user_id = ${actor.userId}
        and t.deleted_at is null
        and l.tag_ids is not null
        and l.amount <> 0
    ) as used
    group by tag_id`);
  const waiting = await db.execute<{ tag_id: string; total: number }>(sql`
    select tag_id, count(distinct id)::int as total
    from (
      select s.id, named.tag_id
      from staged_transaction s
      cross join lateral jsonb_array_elements_text(
        jsonb_path_query_array(s.draft, ${DRAFT_TAG_IDS})
      ) as named (tag_id)
      where s.user_id = ${actor.userId} and s.status = 'staged'
      union all
      select s.id, t.id::text
      from staged_transaction s
      cross join lateral jsonb_array_elements_text(
        jsonb_path_query_array(s.draft, ${DRAFT_TAG_NAMES})
      ) as named (name)
      join tag t
        on t.user_id = s.user_id and ${foldedPayee(sql`t.name`)} = ${foldedPayee(sql`named.name`)}
      where s.user_id = ${actor.userId} and s.status = 'staged'
    ) as used
    group by tag_id`);
  const counts = (rows: { tag_id: string; total: number }[]) =>
    new Map(rows.map((row) => [row.tag_id, row.total]));
  const [inBooks, inQueue] = [counts(committed.rows), counts(waiting.rows)];
  const items = (await everyTag(actor)).map((tag) => {
    const transactionCount = inBooks.get(tag.id) ?? 0;
    const stagedTransactionCount = inQueue.get(tag.id) ?? 0;
    return {
      ...tag,
      transactionCount,
      stagedTransactionCount,
      totalCount: transactionCount + stagedTransactionCount,
    };
  });
  return { items, nextCursor: null };
}

/** The tag to change, held and at the version it was read at. */
async function tagToChange(tx: DbTransaction, actor: Actor, id: string, expectedVersion: number) {
  await lockCategoryNamespace(tx, actor);
  const [row] = await tx
    .select()
    .from(tags)
    .where(and(eq(tags.userId, actor.userId), eq(tags.id, id)))
    .for("update");
  if (!row) throw notFound("Tag not found");
  if (row.version !== expectedVersion) throw staleVersion({ currentVersion: row.version });
  return row;
}

/**
 * Renames a tag. An entry names it by id, so none is touched; a waiting row that
 * has only the old name is given the id, or committing it would make the old
 * name again.
 */
export async function updateTag(
  actor: Actor,
  id: string,
  input: unknown,
  transaction?: DbTransaction,
) {
  const parsed = tagUpdateSchema.parse(input);
  const name = cleanHumanName(parsed.name);
  const normalizedName = normalizeHumanName(name);
  return withTransaction(transaction, async (tx) => {
    const before = await tagToChange(tx, actor, id, parsed.expectedVersion);
    if (patchChangesNothing(before, { name })) return tagView(before);
    const [taken] = await tx
      .select({ id: tags.id })
      .from(tags)
      .where(and(eq(tags.userId, actor.userId), eq(tags.normalizedName, normalizedName)));
    if (taken && taken.id !== id) {
      throw duplicate("A tag with this name already exists. Merge the two instead.", {
        duplicateTagId: taken.id,
      });
    }
    await retagDrafts(tx, actor, [before], id, "tag_rename");
    const [updated] = await tx
      .update(tags)
      .set({ name, normalizedName, version: before.version + 1, updatedAt: new Date() })
      .where(and(eq(tags.userId, actor.userId), eq(tags.id, id)))
      .returning();
    await writeAudit(tx, actor, {
      entityType: "tag",
      entityId: id,
      operation: "update",
      before: serializeRow(before),
      after: serializeRow(updated),
    });
    return tagView(updated!);
  });
}

/**
 * Deletes a tag and takes it off everything that has it, which is what makes it
 * different from a category: an entry with one tag fewer still says what the
 * money was for, so nothing here has to be put somewhere first.
 */
export async function deleteTag(
  actor: Actor,
  id: string,
  expectedVersion: number,
  transaction?: DbTransaction,
) {
  if (!transaction) await expectTagged(actor, [id]);
  return withTransaction(transaction, async (tx) => {
    const before = await tagToChange(tx, actor, id, expectedVersion);
    const { transactionCount, stagedTransactionCount } = await replaceTags(
      tx,
      actor,
      [before],
      null,
      "tag_delete",
    );
    await tx.delete(tags).where(and(eq(tags.userId, actor.userId), eq(tags.id, id)));
    await writeAudit(tx, actor, {
      entityType: "tag",
      entityId: id,
      operation: "delete",
      before: serializeRow(before),
    });
    return {
      id,
      deleted: true as const,
      updatedTransactionCount: transactionCount,
      updatedStagedTransactionCount: stagedTransactionCount,
    };
  });
}

export type TagMergeResult = {
  targetTag: ReturnType<typeof tagView>;
  mergedSourceTagIds: string[];
  updatedTransactionCount: number;
  updatedStagedTransactionCount: number;
};

export async function mergeTags(
  actor: Actor,
  input: unknown,
  transaction?: DbTransaction,
): Promise<TagMergeResult> {
  const { sourceTagIds, targetTagId, expectedVersions, targetExpectedVersion, idempotencyKey } =
    tagMergeSchema.parse(input);
  if (new Set(sourceTagIds).size !== sourceTagIds.length) {
    throw validationError("Source tag IDs must be unique");
  }
  if (sourceTagIds.includes(targetTagId)) {
    throw validationError("The target tag cannot also be a source tag");
  }
  const unversioned = sourceTagIds.find((id) => expectedVersions[id] === undefined);
  if (unversioned) {
    throw validationError("An expected version is required for every source tag", {
      tagId: unversioned,
    });
  }
  // The versions are not part of it, for the reason a category merge's are not.
  const request = { sourceTagIds, targetTagId };
  if (!transaction) await expectTagged(actor, sourceTagIds);
  return withTransaction(transaction, async (tx) => {
    await lockIdempotencyKey(tx, actor, "tag.merge", idempotencyKey);
    const existing = await getIdempotent<TagMergeResult>(
      tx,
      actor,
      "tag.merge",
      idempotencyKey,
      request,
    );
    if (existing) return existing;
    await lockCategoryNamespace(tx, actor);
    const rows = await tx
      .select()
      .from(tags)
      .where(and(eq(tags.userId, actor.userId), inArray(tags.id, [targetTagId, ...sourceTagIds])))
      .orderBy(tags.id)
      .for("update");
    if (rows.length !== sourceTagIds.length + 1) throw notFound("One or more tags were not found");
    for (const row of rows) {
      const expected = row.id === targetTagId ? targetExpectedVersion : expectedVersions[row.id];
      if (row.version !== expected) {
        throw staleVersion({ tagId: row.id, currentVersion: row.version });
      }
    }
    const target = rows.find((row) => row.id === targetTagId)!;
    const sources = rows.filter((row) => row !== target);
    const { transactionCount, stagedTransactionCount } = await replaceTags(
      tx,
      actor,
      sources,
      target.id,
      "tag_merge",
    );
    await tx.delete(tags).where(and(eq(tags.userId, actor.userId), inArray(tags.id, sourceTagIds)));
    const response: TagMergeResult = {
      targetTag: tagView(target),
      mergedSourceTagIds: sourceTagIds,
      updatedTransactionCount: transactionCount,
      updatedStagedTransactionCount: stagedTransactionCount,
    };
    await writeAuditMany(tx, actor, [
      ...sources.map((source) => ({
        entityType: "tag",
        entityId: source.id,
        operation: "merge_into",
        before: serializeRow(source),
        after: { mergedIntoTagId: target.id, mergedIntoTagName: target.name },
      })),
      {
        entityType: "tag",
        entityId: target.id,
        operation: "merge",
        before: serializeRow(target),
        after: {
          ...serializeRow(target),
          mergedSourceTagIds: sourceTagIds,
          updatedTransactionCount: transactionCount,
          updatedStagedTransactionCount: stagedTransactionCount,
        },
      },
    ]);
    await setIdempotent(tx, actor, "tag.merge", idempotencyKey, request, response);
    return response;
  });
}

const uuidArray = (ids: readonly string[]) =>
  sql`array[${sql.join(
    ids.map((id) => sql`${id}::uuid`),
    sql`, `,
  )}]`;

/**
 * The entries that carry one of these, on the whole of the entry or on a part.
 *
 * The parts are asked for by the person and not by the entry's own column. On a
 * cluster that column is not seen to pin them to one shard, and a merge locks
 * what this finds, which Citus does on one shard or not at all.
 */
const carrying = (actor: Actor, ids: readonly string[]) =>
  and(
    eq(transactions.userId, actor.userId),
    or(
      sql`${transactions.tagIds} && ${uuidArray(ids)}`,
      sql`exists (
        select 1 from transaction_leg l
        where l.user_id = ${actor.userId}
          and l.transaction_id = ${transactions.id}
          and l.tag_ids && ${uuidArray(ids)}
      )`,
    ),
  );

/** A tag can be on every entry there is, and one transaction takes it off them all. */
export const expectTagged = async (actor: Actor, ids: readonly string[]) =>
  expectRows(await getDb().$count(transactions, carrying(actor, ids)));

/**
 * Puts one tag in the place of these on everything that names one, or takes them
 * off where there is no other (`services.md` 2.6).
 */
async function replaceTags(
  tx: DbTransaction,
  actor: Actor,
  sources: readonly TagRow[],
  targetId: string | null,
  operation: string,
) {
  const ids = sources.map((tag) => tag.id);
  const before = await tx
    .select()
    .from(transactions)
    .where(carrying(actor, ids))
    .orderBy(transactions.id)
    .for("update");
  // Whole or not at all, as a category merge is: half of one leaves two tags
  // where it reports one.
  const splitIds = before.filter((row) => row.legCount > 0).map((row) => row.id);
  const legsBefore = await legsByTransaction(tx, actor, splitIds);
  assertAccountsWritable(
    await accountFreeze(tx, actor),
    before.flatMap((row) => heldAccountIds(row, legsBefore.get(row.id))),
    targetId !== null && sources.length > 1 ? "tags" : undefined,
  );
  if (before.length) {
    // The entries before their parts, because which entries these are is read
    // off the parts, and once each, because a version moves once for one change.
    const after = await tx
      .update(transactions)
      .set({
        tagIds: replaced(transactions.tagIds, ids, targetId),
        version: sql`${transactions.version} + 1`,
        updatedAt: new Date(),
      })
      .where(and(eq(transactions.userId, actor.userId), carrying(actor, ids)))
      .returning();
    await tx
      .update(transactionLegs)
      .set({ tagIds: replaced(transactionLegs.tagIds, ids, targetId), updatedAt: new Date() })
      .where(
        and(
          eq(transactionLegs.userId, actor.userId),
          sql`${transactionLegs.tagIds} && ${uuidArray(ids)}`,
        ),
      );
    const legsAfter = await legsByTransaction(tx, actor, splitIds);
    const rowBefore = new Map(before.map((row) => [row.id, row]));
    await writeAuditMany(
      tx,
      actor,
      after.map((row) => ({
        entityType: "transaction",
        entityId: row.id,
        operation,
        before: auditedTransaction(rowBefore.get(row.id)!, legsBefore.get(row.id) ?? []),
        after: auditedTransaction(row, legsAfter.get(row.id) ?? []),
      })),
    );
  }
  const stagedTransactionCount = await retagDrafts(tx, actor, sources, targetId, operation);
  await rewriteSavedFilterTags(tx, actor, ids, targetId);
  return { transactionCount: before.length, stagedTransactionCount };
}

/** A column of tags with these taken out, and the target put in once for them. */
function replaced(column: AnyPgColumn, ids: readonly string[], targetId: string | null): SQL {
  const kept = ids.reduce<SQL>(
    (left, id) => sql`array_remove(${left}, ${id}::uuid)`,
    sql`${column}`,
  );
  if (targetId === null) return sql`nullif(${kept}, '{}'::uuid[])`;
  const target = sql`${targetId}::uuid`;
  // The parts that never had one of these keep what they have, null included.
  return sql`case
    when ${column} && ${uuidArray(ids)}
      then array_append(array_remove(${kept}, ${target}), ${target})
    else ${column}
  end`;
}

/**
 * The same in everything that holds a draft: the queue, what a joined half said,
 * templates and recurring transactions. By name as well as by id, because a
 * draft may name a tag that was made after it was.
 *
 * Only a waiting row's version moves. A template or a recurrence says what it
 * was told to say, and nobody who has one open changed anything.
 */
async function retagDrafts(
  tx: DbTransaction,
  actor: Actor,
  sources: readonly TagRow[],
  targetId: string | null,
  operation: string,
) {
  const ids = sources.map((tag) => tag.id);
  const goneIds = new Set(ids.filter((id) => id !== targetId));
  const goneNames = new Set(sources.map((tag) => tag.normalizedName));
  const retagged = <T>(draft: T) =>
    retagEach(draft, (named) => {
      const kept = {
        ids: named.ids.filter((id) => !goneIds.has(id)),
        names: named.names.filter((name) => !goneNames.has(normalizeHumanName(name))),
      };
      const had = kept.ids.length < named.ids.length || kept.names.length < named.names.length;
      return had && targetId !== null ? { ...kept, ids: [...kept.ids, targetId] } : kept;
    });
  const carries = (draft: AnyPgColumn, owner: AnyPgColumn) =>
    draftCarriesTag({ draft, owner }, actor.userId, ids);
  const now = new Date();

  const rows = await tx
    .select()
    .from(stagedTransactions)
    .where(
      and(
        eq(stagedTransactions.userId, actor.userId),
        inArray(stagedTransactions.status, ["staged", "joined"]),
        or(
          carries(stagedTransactions.draft, stagedTransactions.userId),
          carries(stagedTransactions.joinedDraft, stagedTransactions.userId),
        ),
      ),
    )
    .orderBy(stagedTransactions.id)
    .for("update");
  const changing = rows
    .map((row) => ({
      ...row,
      draft: retagged(row.draft),
      joinedDraft: retagged(row.joinedDraft),
      version: row.status === "staged" ? row.version + 1 : row.version,
      updatedAt: now,
    }))
    .filter(
      (row, index) =>
        !sameStoredValue(row.draft, rows[index]!.draft) ||
        !sameStoredValue(row.joinedDraft, rows[index]!.joinedDraft),
    );
  for (const chunk of chunksOf(changing)) {
    const values = chunk.map(
      (row) =>
        sql`(${row.id}::uuid, ${JSON.stringify(row.draft)}::jsonb, ${row.joinedDraft === null ? null : JSON.stringify(row.joinedDraft)}::jsonb, ${row.version}::integer)`,
    );
    await tx
      .update(stagedTransactions)
      .set({
        draft: sql`retagged.draft`,
        joinedDraft: sql`retagged.joined_draft`,
        version: sql`retagged.version`,
        updatedAt: now,
      })
      .from(
        sql`(values ${sql.join(values, sql`, `)}) as retagged (id, draft, joined_draft, version)`,
      )
      .where(
        and(
          eq(stagedTransactions.userId, actor.userId),
          eq(stagedTransactions.id, sql`retagged.id`),
        ),
      );
  }

  // Recurring transactions before templates, the order a merge of categories or
  // of payees takes the same rows in.
  const recurrenceRows = await tx
    .select()
    .from(recurrences)
    .where(
      and(eq(recurrences.userId, actor.userId), carries(recurrences.shape, recurrences.userId)),
    )
    .orderBy(recurrences.id)
    .for("update");
  // A renamed tag keeps its id, so one that names it by id does not change, and
  // a change that changes nothing writes nothing.
  const shapes = recurrenceRows
    .map((before) => ({ before, after: { ...before, shape: retagged(before.shape) } }))
    .filter(({ before, after }) => !sameStoredValue(before.shape, after.shape));
  for (const { after } of shapes) {
    await tx
      .update(recurrences)
      .set({ shape: after.shape, updatedAt: now })
      .where(and(eq(recurrences.userId, actor.userId), eq(recurrences.id, after.id)));
  }

  const templateRows = await tx
    .select()
    .from(transactionTemplates)
    .where(
      and(
        eq(transactionTemplates.userId, actor.userId),
        carries(transactionTemplates.draft, transactionTemplates.userId),
      ),
    )
    .orderBy(transactionTemplates.id)
    .for("update");
  const templates = templateRows
    .map((before) => ({ before, after: { ...before, draft: retagged(before.draft) } }))
    .filter(({ before, after }) => !sameStoredValue(before.draft, after.draft));
  for (const { after } of templates) {
    await tx
      .update(transactionTemplates)
      .set({ draft: after.draft, updatedAt: now })
      .where(
        and(eq(transactionTemplates.userId, actor.userId), eq(transactionTemplates.id, after.id)),
      );
  }

  const waiting = changing.filter((row) => row.status === "staged");
  const rowBefore = new Map(rows.map((row) => [row.id, row]));
  await writeAuditMany(tx, actor, [
    ...waiting.map((row) => ({
      entityType: "staged_transaction",
      entityId: row.id,
      operation,
      before: auditedRow(rowBefore.get(row.id)),
      after: auditedRow(row),
    })),
    ...templates.map(({ before, after }) => ({
      entityType: "transaction_template",
      entityId: after.id,
      operation,
      before: serializeRow(before),
      after: serializeRow(after),
    })),
    ...shapes.map(({ before, after }) => ({
      entityType: "recurrence",
      entityId: after.id,
      operation,
      before: serializeRow(before),
      after: serializeRow(after),
    })),
  ]);
  return waiting.length;
}

/**
 * Which of these tags something still names: a deleted entry counts, and so does
 * a saved filter, and a proposed change, which nobody can edit: without its tag
 * it could never be committed, only turned down.
 */
async function tagsCarried(tx: DbTransaction, actor: Actor, ids: readonly string[]) {
  const wanted = uuidArray(ids);
  const inBooks = await tx.execute<{ tag_id: string }>(sql`
    select unnest(tag_ids) as tag_id from ledger_transaction
    where user_id = ${actor.userId} and tag_ids && ${wanted}
    union
    select unnest(tag_ids) from transaction_leg
    where user_id = ${actor.userId} and tag_ids && ${wanted}`);
  const inDrafts = await tx.execute<{ tag_id: string }>(sql`
    select distinct named.tag_id
    from (
      select draft from staged_transaction
      where user_id = ${actor.userId} and status in ('staged', 'joined')
      union all
      select joined_draft from staged_transaction
      where user_id = ${actor.userId} and status = 'joined'
      union all
      select draft from transaction_template where user_id = ${actor.userId}
      union all
      select shape from recurrence where user_id = ${actor.userId}
    ) as held (draft)
    cross join lateral jsonb_array_elements_text(
      jsonb_path_query_array(held.draft, ${DRAFT_TAG_IDS})
    ) as named (tag_id)
    where named.tag_id = any (${wanted}::text[])
    union
    select named.tag_id
    from change_proposal
    cross join lateral jsonb_array_elements_text(
      jsonb_path_query_array(request, '$.** ? (@.type() == "string")')
    ) as named (tag_id)
    where user_id = ${actor.userId} and named.tag_id = any (${wanted}::text[])`);
  return new Set([
    ...[...inBooks.rows, ...inDrafts.rows].map((row) => row.tag_id),
    ...(await tagsInSavedFilters(tx, actor, ids)),
  ]);
}

/**
 * Removes a tag an edit has just left with nothing carrying it, as
 * `pruneOrphanedCategories` does a category. Typing one is what makes it, so
 * taking the last one off is what unmakes it, and a misspelling does not stay in
 * the list.
 */
export async function pruneOrphanedTags(
  tx: DbTransaction,
  actor: Actor,
  candidateIds: readonly string[],
) {
  if (!candidateIds.length) return;
  await lockCategoryNamespace(tx, actor);
  const carried = await tagsCarried(tx, actor, candidateIds);
  const orphaned = candidateIds.filter((id) => !carried.has(id));
  if (!orphaned.length) return;
  const removed = await tx
    .delete(tags)
    .where(and(eq(tags.userId, actor.userId), inArray(tags.id, orphaned)))
    .returning();
  await writeAuditMany(
    tx,
    actor,
    removed.map((row) => ({
      entityType: "tag",
      entityId: row.id,
      operation: "delete",
      before: serializeRow(row),
    })),
  );
}
