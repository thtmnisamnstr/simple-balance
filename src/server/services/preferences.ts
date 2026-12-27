import { and, eq, getTableColumns, inArray, sql } from "drizzle-orm";
import { z } from "zod";
import type { Actor } from "../../shared/domain.js";
import { preferencesSchema } from "../../shared/domain.js";
import { monthStartDaySchema } from "../../shared/month-start.js";
import {
  CALENDAR_MONTHS,
  changeMonthStart,
  type MonthStart,
  type MonthStarts,
  monthStartDayOf,
  periodAt,
  sameMonthStarts,
} from "../../shared/periods.js";
import { todayIn } from "../../shared/recurrence-dates.js";
import { canonicalTimezone } from "../../shared/timezones.js";
import { getDb, type DbTransaction, withTransaction } from "../db/client.js";
import { monthStarts, userPreferences } from "../db/schema.js";
import { validationError } from "./errors.js";
import { patchChangesNothing, serializeRow, writeAudit, type Executor } from "./helpers.js";

/**
 * What a person gets before they have chosen anything. One copy, because the
 * read synthesizes them for a missing row and a partial write has to insert
 * the same ones for the field it was not given.
 */
const unchosenPreferences = {
  timezone: "UTC",
  defaultCurrency: "USD",
  theme: "system",
  suggestCategories: true,
  starterCategoriesAnswered: false,
} as const;

/**
 * The days somebody's months start on, read with the row they belong to: every
 * figure by the month needs them, and one that needed a second query for them
 * would be charging everybody for what most people never choose.
 *
 * Nobody has one without a preferences row, because choosing a day writes it.
 */
const withMonthStarts = (actor: Actor) => ({
  ...getTableColumns(userPreferences),
  monthStarts: sql<MonthStart[]>`(
    select coalesce(
      json_agg(json_build_object('firstMonth', m.first_month, 'day', m.day) order by m.first_month),
      '[]'
    )
    from ${monthStarts} m
    where m.user_id = ${actor.userId}
  )`,
});

/**
 * What everybody reads of them: the day chosen last, which may not have begun
 * yet, and every day there has been with the date it began on. The first of a
 * calendar month is what a month is filed under and not when it starts, so a
 * reader given only that would tell somebody the wrong day.
 */
const shown = <Row extends { monthStarts: MonthStarts }>(row: Row) => ({
  ...row,
  monthStartDay: monthStartDayOf(row.monthStarts),
  monthStarts: row.monthStarts.map((one) => ({
    ...one,
    start: periodAt(row.monthStarts, "month", one.firstMonth).start,
  })),
  chosen: true,
});

/**
 * Takes an executor because a caller inside a transaction must not reach into
 * the pool for a second connection. On a one-connection pool that waits for a
 * connection its own open transaction is holding, which is a deadlock that only
 * appears under a small pool and then never resolves.
 */
export async function getPreferences(actor: Actor, executor: Executor = getDb()) {
  const [preferences] = await executor
    .select(withMonthStarts(actor))
    .from(userPreferences)
    .where(eq(userPreferences.userId, actor.userId))
    .limit(1);
  // `chosen` is the difference between "this person picked UTC" and "nobody has
  // picked anything yet", which the browser needs in order to offer what it
  // knows without ever overriding a decision.
  if (preferences) return shown(preferences);
  return {
    userId: actor.userId,
    ...unchosenPreferences,
    ...shown({ monthStarts: CALENDAR_MONTHS }),
    createdAt: new Date(0),
    updatedAt: new Date(0),
    chosen: false,
  };
}

/**
 * The stored shape needs both fields, but a caller changing only one should not
 * have to send the other back or risk overwriting it with a guess. What is left
 * out keeps whatever is there now.
 */
export const preferencePatchSchema = preferencesSchema
  .partial()
  .extend({ monthStartDay: monthStartDaySchema.optional() });

/**
 * Whether this write is a guess that must lose to a decision.
 *
 * The browser offers the timezone and currency it can detect, and that offer is
 * conditional: only while nobody has chosen. Deciding that on the client means
 * deciding it against the session it loaded with, which may already be stale —
 * somebody changing the timezone in Settings on another tab, or on a phone,
 * while a page is open is enough to have their choice overwritten by a guess.
 *
 * So the condition travels with the write and is checked where the row is, in
 * the same transaction that would do the writing.
 *
 * Read off the input separately from the values, so a browser reporting a zone
 * this server's ICU does not know cannot turn a write that was never going to
 * happen into a 422.
 *
 * Deliberately not part of `preferencePatchSchema`, which is the MCP tool's
 * input contract: an agent has no browser locale and nothing to be tentative
 * about.
 */
const adoptionSchema = z.object({ ifUnchosen: z.boolean().optional() });

/**
 * That the page's offer of starter categories has been answered. Outside
 * `preferencePatchSchema` for the same reason: it is about a panel on a page,
 * and an agent that wants categories creates them. Only ever true, because an
 * offer made once is not made again.
 */
const answeredSchema = z.object({ starterCategoriesAnswered: z.literal(true).optional() });

/**
 * Puts a history in the place of the one there, writing only what differs.
 *
 * Read again here rather than handed in, because this runs with the person's
 * preferences row locked, and two first writers both began with no row to lock.
 */
async function replaceMonthStarts(
  tx: DbTransaction,
  actor: Actor,
  settle: (now: MonthStarts) => MonthStarts,
): Promise<MonthStarts> {
  const now = await tx
    .select({ firstMonth: monthStarts.firstMonth, day: monthStarts.day })
    .from(monthStarts)
    .where(eq(monthStarts.userId, actor.userId))
    .orderBy(monthStarts.firstMonth);
  const next = settle(now);
  const apart = (from: MonthStarts, others: MonthStarts) =>
    from.filter(
      (one) => !others.some((it) => it.firstMonth === one.firstMonth && it.day === one.day),
    );
  const gone = apart(now, next).map((one) => one.firstMonth);
  if (gone.length) {
    await tx
      .delete(monthStarts)
      .where(and(eq(monthStarts.userId, actor.userId), inArray(monthStarts.firstMonth, gone)));
  }
  const added = apart(next, now);
  if (added.length) {
    await tx
      .insert(monthStarts)
      .values(added.map(({ firstMonth, day }) => ({ userId: actor.userId, firstMonth, day })));
  }
  return next;
}

/** A snapshot for the history, which says nothing of a day nobody has chosen. */
const audited = <Row extends object>(row: Row, starts: MonthStarts, ever: boolean) =>
  serializeRow({ ...row, monthStarts: ever ? starts : undefined });

/**
 * `file.monthStarts` is the history a Simple Balance file carries, taken whole.
 * An argument and never a field, because a request says a day and the month it
 * counts from is worked out here: one that could say which months would be one
 * that could move months already behind.
 */
export async function setPreferences(
  actor: Actor,
  input: unknown,
  file: { monthStarts?: MonthStarts | undefined } = {},
  transaction?: DbTransaction,
) {
  const { ifUnchosen } = adoptionSchema.parse(input && typeof input === "object" ? input : {});
  // Takes a transaction rather than always opening one, like every other write
  // here. Opening its own inside a caller's would take a second connection out
  // of the pool and commit on its own terms.
  return withTransaction(transaction, async (tx) => {
    const [found] = await tx
      .select(withMonthStarts(actor))
      .from(userPreferences)
      .where(eq(userPreferences.userId, actor.userId))
      .limit(1)
      .for("update");

    // Somebody has already chosen, so the guess loses and writes nothing: not
    // the values, not `updatedAt`, and no audit event, because nothing happened.
    if (ifUnchosen && found) return shown(serializeRow(found));

    const asked = { ...preferencePatchSchema.parse(input), ...answeredSchema.parse(input) };
    // An empty patch asks for nothing and its only effect would be to record a
    // decision nobody made: it writes a defaults row and flips `chosen` to true,
    // which permanently stops the browser offering the timezone it detected.
    if (!Object.keys(asked).length) {
      throw validationError("Choose at least one preference to change");
    }
    const { monthStartDay, ...patch } = asked;
    // `Intl` ignores case, so `america/los_angeles` passed the check and was
    // stored that way, which the Settings page then listed beside the real one.
    if (patch.timezone !== undefined) patch.timezone = canonicalTimezone(patch.timezone);
    // Today where they will be once this is saved, so that a time zone and a
    // day sent together agree about which month is under way.
    const today = todayIn(patch.timezone ?? found?.timezone ?? unchosenPreferences.timezone);
    const settle = (now: MonthStarts) =>
      file.monthStarts ??
      (monthStartDay === undefined ? now : changeMonthStart(now, monthStartDay, today));
    const { monthStarts: startsBefore = CALENDAR_MONTHS, ...before } = found ?? {};
    // The rule every edit here keeps: one that changes nothing writes nothing.
    // Not on a first write, whatever it says: choosing the defaults is still
    // choosing, and the row is what records it.
    if (
      found &&
      patchChangesNothing(before, patch) &&
      sameMonthStarts(settle(startsBefore), startsBefore)
    ) {
      return shown(serializeRow(found));
    }
    // Merged by PostgreSQL, not here. Reading the row first and writing back
    // both fields made every partial change a read-modify-write: two callers
    // each setting a different field both read the same row and the second one
    // to commit wrote the first one's field back to what it had been.
    //
    // The conflict clause names only the fields this call was given, so a field
    // it was not given is never part of the statement and cannot be
    // overwritten. The insert still needs both, because a row that does not
    // exist yet has no other side to take them from.
    const inserted = {
      ...preferencesSchema.parse({
        timezone: patch.timezone ?? unchosenPreferences.timezone,
        defaultCurrency: patch.defaultCurrency ?? unchosenPreferences.defaultCurrency,
        theme: patch.theme ?? unchosenPreferences.theme,
        suggestCategories: patch.suggestCategories ?? unchosenPreferences.suggestCategories,
      }),
      starterCategoriesAnswered:
        patch.starterCategoriesAnswered ?? unchosenPreferences.starterCategoriesAnswered,
    };
    const insert = tx.insert(userPreferences).values({ userId: actor.userId, ...inserted });
    const [preferences] = ifUnchosen
      ? // `for update` locks nothing on a row that is not there, so two first
        // writers both reach here. Do-nothing rather than do-update, and whoever
        // arrives second reads back what the first one chose.
        await insert.onConflictDoNothing({ target: userPreferences.userId }).returning()
      : await insert
          .onConflictDoUpdate({
            target: userPreferences.userId,
            set: { ...patch, updatedAt: new Date() },
          })
          .returning();
    if (!preferences) return getPreferences(actor, tx);
    const starts = await replaceMonthStarts(tx, actor, settle);
    const ever = startsBefore.length + starts.length > 0;
    await writeAudit(tx, actor, {
      entityType: "user_preferences",
      entityId: actor.userId,
      operation: found ? "update" : "create",
      before: found ? audited(before, startsBefore, ever) : undefined,
      after: audited(preferences, starts, ever),
    });
    // The same shape the read returns, `chosen` included. Setting one is what
    // choosing means, and two shapes for one record would leave a caller
    // reading a field on one path that is missing on the other.
    return shown(serializeRow({ ...preferences, monthStarts: starts }));
  });
}
