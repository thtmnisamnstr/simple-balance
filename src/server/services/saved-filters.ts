import { and, asc, eq, sql } from "drizzle-orm";
import { z } from "zod";
import { rangeForPresetOn } from "../../shared/date-presets.js";
import {
  MAX_SAVED_FILTERS,
  savedFilterCreateSchema,
  savedFilterListQuerySchema,
  savedFilterSchemas,
  savedFilterUpdateSchema,
  type Actor,
  type SavedFilterFields,
  type SavedFilterPage,
} from "../../shared/domain.js";
import { normalizeHumanName } from "../../shared/names.js";
import { CALENDAR_MONTHS } from "../../shared/periods.js";
import { todayIn } from "../../shared/recurrence-dates.js";
import { getDb, type DbTransaction, withTransaction } from "../db/client.js";
import { savedFilters } from "../db/schema.js";
import { conflict, duplicate, notFound, staleVersion } from "./errors.js";
import { type Executor, lockSavedFilters, patchChangesNothing, writeAudit } from "./helpers.js";
import { assertHere, missingFrom, type Narrowing } from "./narrowing.js";
import { getPreferences } from "./preferences.js";

/**
 * The filters somebody named to come back to, on Transactions and on Reports.
 *
 * A filter holds what a page's own controls can hold and nothing else, so what
 * an agent saves opens as exactly that. A range kept by name moves with the
 * calendar, which is the difference between this month and October.
 *
 * It names accounts and tags by id with no foreign key, and one that has been
 * deleted is reported beside the filter rather than dropped from it: without
 * the account it was about, a filter for one account is a filter for all of
 * them, and its figures would be wrong with nothing to say so.
 */

type SavedFilterRow = typeof savedFilters.$inferSelect;

const fieldsOf = (row: SavedFilterRow) => row.filters as SavedFilterFields;

async function views(db: Executor, actor: Actor, rows: readonly SavedFilterRow[]) {
  const { timezone, monthStarts } = await getPreferences(actor, db);
  const today = todayIn(timezone);
  const named = (key: keyof Narrowing) => [
    ...new Set(rows.flatMap((row) => fieldsOf(row)[key] ?? [])),
  ];
  const missing = await missingFrom(db, actor, {
    accountIds: named("accountIds"),
    tagIds: named("tagIds"),
  });
  const gone = (key: keyof Narrowing, filters: SavedFilterFields) =>
    (filters[key] ?? []).filter((id) => missing[key].includes(id));
  return rows.map((row) => {
    const filters = fieldsOf(row);
    // The year summary goes by the calendar's months and years, whatever a
    // person's own are, because a tax return does.
    const months = filters.report === "year-summary" ? CALENDAR_MONTHS : monthStarts;
    const range = filters.preset ? rangeForPresetOn(filters.preset, today, months) : filters;
    return {
      id: row.id,
      page: row.page,
      name: row.name,
      filters,
      range: { start: range.start || null, end: range.end || null },
      missing: { accountIds: gone("accountIds", filters), tagIds: gone("tagIds", filters) },
      version: row.version,
    };
  });
}

export async function listSavedFilters(actor: Actor, input: unknown = {}) {
  const { page } = savedFilterListQuerySchema.parse(input);
  const rows = await getDb()
    .select()
    .from(savedFilters)
    .where(
      and(eq(savedFilters.userId, actor.userId), page ? eq(savedFilters.page, page) : undefined),
    )
    .orderBy(asc(savedFilters.page), asc(savedFilters.normalizedName));
  return { items: await views(getDb(), actor, rows), nextCursor: null };
}

/** Held to the page it is on, and refused under the name the caller gave the field. */
const filtersFor = (page: SavedFilterPage, filters: unknown): SavedFilterFields =>
  z.object({ filters: savedFilterSchemas[page] }).parse({ filters }).filters;

async function assertNameFree(
  tx: DbTransaction,
  actor: Actor,
  page: SavedFilterPage,
  normalizedName: string,
) {
  const [taken] = await tx
    .select({ id: savedFilters.id, name: savedFilters.name })
    .from(savedFilters)
    .where(
      and(
        eq(savedFilters.userId, actor.userId),
        eq(savedFilters.page, page),
        eq(savedFilters.normalizedName, normalizedName),
      ),
    )
    .limit(1);
  if (taken) {
    throw duplicate(`A filter called ${taken.name} already exists.`, {
      duplicateSavedFilterId: taken.id,
    });
  }
}

async function savedFilterAt(tx: DbTransaction, actor: Actor, id: string, expectedVersion: number) {
  const [before] = await tx
    .select()
    .from(savedFilters)
    .where(and(eq(savedFilters.id, id), eq(savedFilters.userId, actor.userId)))
    .limit(1);
  if (!before) throw notFound("Saved filter not found");
  if (before.version !== expectedVersion) throw staleVersion({ currentVersion: before.version });
  return before;
}

export async function createSavedFilter(actor: Actor, input: unknown, transaction?: DbTransaction) {
  const parsed = savedFilterCreateSchema.parse(input);
  const filters = filtersFor(parsed.page, parsed.filters);
  const normalizedName = normalizeHumanName(parsed.name);
  return withTransaction(transaction, async (tx) => {
    await lockSavedFilters(tx, actor);
    await assertNameFree(tx, actor, parsed.page, normalizedName);
    await assertHere(tx, actor, filters);
    const [{ count }] = await tx
      .select({ count: sql<number>`count(*)::int` })
      .from(savedFilters)
      .where(eq(savedFilters.userId, actor.userId));
    if (count >= MAX_SAVED_FILTERS) {
      throw conflict(
        `You can keep ${MAX_SAVED_FILTERS} saved filters. Delete one you no longer use to make room.`,
        { limit: MAX_SAVED_FILTERS, current: count },
      );
    }
    const [created] = await tx
      .insert(savedFilters)
      .values({
        userId: actor.userId,
        page: parsed.page,
        name: parsed.name,
        normalizedName,
        filters,
      })
      .returning();
    if (!created) throw new Error("Saved filter insert returned no row");
    await writeAudit(tx, actor, {
      operation: "create",
      entityType: "saved_filter",
      entityId: created.id,
      after: created,
    });
    return (await views(tx, actor, [created]))[0]!;
  });
}

export async function updateSavedFilter(
  actor: Actor,
  id: string,
  input: unknown,
  transaction?: DbTransaction,
) {
  const parsed = savedFilterUpdateSchema.parse(input);
  return withTransaction(transaction, async (tx) => {
    await lockSavedFilters(tx, actor);
    const before = await savedFilterAt(tx, actor, id, parsed.expectedVersion);
    const filters = parsed.filters && filtersFor(before.page, parsed.filters);
    if (patchChangesNothing(before, { name: parsed.name, filters })) {
      return (await views(tx, actor, [before]))[0]!;
    }
    const name = parsed.name ?? before.name;
    const normalizedName = normalizeHumanName(name);
    if (normalizedName !== before.normalizedName) {
      await assertNameFree(tx, actor, before.page, normalizedName);
    }
    if (filters) await assertHere(tx, actor, newlyNamed(filters, fieldsOf(before)));
    const [updated] = await tx
      .update(savedFilters)
      .set({
        name,
        normalizedName,
        filters: filters ?? before.filters,
        version: before.version + 1,
        updatedAt: new Date(),
      })
      .where(
        and(
          eq(savedFilters.id, id),
          eq(savedFilters.userId, actor.userId),
          eq(savedFilters.version, before.version),
        ),
      )
      .returning();
    if (!updated) throw staleVersion({ currentVersion: before.version });
    await writeAudit(tx, actor, {
      operation: "update",
      entityType: "saved_filter",
      entityId: id,
      before,
      after: updated,
    });
    return (await views(tx, actor, [updated]))[0]!;
  });
}

/**
 * Only what an edit adds is looked for. An account deleted since the filter was
 * saved is one it already reports, and refusing it here would leave a filter
 * that cannot be changed in any other way until it is put right in this one.
 */
function newlyNamed(filters: SavedFilterFields, before: SavedFilterFields) {
  const added = (key: keyof Narrowing) => filters[key]?.filter((id) => !before[key]?.includes(id));
  return { accountIds: added("accountIds"), tagIds: added("tagIds") };
}

export async function deleteSavedFilter(
  actor: Actor,
  id: string,
  expectedVersion: number,
  transaction?: DbTransaction,
) {
  return withTransaction(transaction, async (tx) => {
    await lockSavedFilters(tx, actor);
    const before = await savedFilterAt(tx, actor, id, expectedVersion);
    await tx
      .delete(savedFilters)
      .where(
        and(
          eq(savedFilters.id, id),
          eq(savedFilters.userId, actor.userId),
          eq(savedFilters.version, expectedVersion),
        ),
      );
    await writeAudit(tx, actor, {
      operation: "delete",
      entityType: "saved_filter",
      entityId: id,
      before,
    });
    return { id, deleted: true as const };
  });
}

const naming = async (tx: DbTransaction, actor: Actor, tagIds: readonly string[]) =>
  (await tx.select().from(savedFilters).where(eq(savedFilters.userId, actor.userId))).filter(
    (row) => fieldsOf(row).tagIds?.some((id) => tagIds.includes(id)),
  );

/** The tags saved filters name, which an edit may not delete from under them. */
export const tagsInSavedFilters = async (
  tx: DbTransaction,
  actor: Actor,
  tagIds: readonly string[],
) => (await naming(tx, actor, tagIds)).flatMap((row) => fieldsOf(row).tagIds ?? []);

/**
 * Follows a merge or a deletion of tags into the filters that name them.
 *
 * Merged, they name the tag that was kept. Deleted, they lose it, but for a
 * filter that named nothing else: with no tag left it would show every entry
 * under a name that says otherwise, so it keeps the one it had and says that it
 * is gone.
 *
 * The version stays where it is. The caller's own audit entry says what
 * happened, and somebody renaming a filter in another tab has nothing to decide
 * again.
 */
export async function rewriteSavedFilterTags(
  tx: DbTransaction,
  actor: Actor,
  sourceIds: readonly string[],
  targetId: string | null,
) {
  await lockSavedFilters(tx, actor);
  let changed = 0;
  for (const row of await naming(tx, actor, sourceIds)) {
    const filters = fieldsOf(row);
    const tagIds = [
      ...new Set(filters.tagIds!.flatMap((id) => (sourceIds.includes(id) ? (targetId ?? []) : id))),
    ];
    if (!tagIds.length) continue;
    await tx
      .update(savedFilters)
      .set({ filters: { ...filters, tagIds }, updatedAt: new Date() })
      .where(and(eq(savedFilters.id, row.id), eq(savedFilters.userId, actor.userId)));
    changed += 1;
  }
  return changed;
}
