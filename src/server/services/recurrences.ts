import { and, eq, inArray, isNotNull, sql } from "drizzle-orm";
import type { Actor, RecurrenceShape, ValidationIssue } from "../../shared/domain.js";
import {
  draftAccountFields,
  MAX_RECURRENCES,
  recurrenceCreateSchema,
  recurrenceScheduleSchema,
  recurrenceShapeSchema,
  recurrenceUpdateSchema,
} from "../../shared/domain.js";
import {
  addDays,
  laterOf,
  nextOccurrenceAfter,
  occurrencesBetween,
  proposalFloorSwallows,
  scheduleCursor as sharedScheduleCursor,
  todayIn,
  type RecurrenceRule,
} from "../../shared/recurrence-dates.js";
import {
  configuredRecurrenceCatchUpLimit,
  configuredRecurrenceClaimLimit,
} from "../config-limits.js";
import { getDb, type DbTransaction, withTransaction } from "../db/client.js";
import {
  categories,
  ledgerAccounts,
  recurrences,
  stagedTransactions,
  type RecurrenceRow,
} from "../db/schema.js";
import { normalizeHumanName } from "../../shared/names.js";
import { conflict, duplicate, notFound, staleVersion } from "./errors.js";
import { notifyRecurrenceProposed } from "./notifications.js";
import {
  lockAccountReferences,
  lockCategoryNamespace,
  lockRecurrenceNamespace,
  comparableDraft,
  patchChangesNothing,
  serializeRow,
  writeAudit,
} from "./helpers.js";
import { getPreferences } from "./preferences.js";
import { insertRecurringStages, lockStagedDraftReferences } from "./staging.js";
import { keptTags, withStoredTagsFound } from "./tags.js";
import { withWhatItKeeps } from "./transactions.js";
import { log } from "../log.js";
import { partAccountIds } from "./transaction-legs.js";

/** The schedule as the date arithmetic wants it. */
export function ruleOf(row: RecurrenceRow): RecurrenceRule {
  return {
    frequency: row.frequency,
    interval: row.interval,
    anchorDate: row.anchorDate,
    monthPolicy: row.monthPolicy,
    weekendPolicy: row.weekendPolicy,
    position:
      row.positionOrdinal === null || row.positionWeekday === null
        ? null
        : {
            ordinal: row.positionOrdinal as 1 | 2 | 3 | 4 | -1,
            weekday: row.positionWeekday,
          },
  };
}

/**
 * The watermark the next occurrence is measured from, exclusive.
 *
 * Two things push it forward and they answer different questions: what has
 * already been decided, and how far back this recurrence may reach at all.
 * Keeping them in separate columns is what lets "has never run" stay a null
 * check while a backfill stays impossible.
 */
const scheduleCursor = sharedScheduleCursor;

/** The only expression that ever writes `next_occurrence_date`. */
export function nextOccurrenceDateFor(row: RecurrenceRow) {
  return nextOccurrenceAfter(ruleOf(row), scheduleCursor(row)).occurrenceDate;
}

/**
 * The references this shape names that no longer resolve, as row issues.
 *
 * The queue already flags an unavailable account, so the row is proposed either
 * way. Two things that path cannot do: it flattens the ledger's refusal into
 * one issue against `draft` and loses which field was at fault, and when the
 * recurrence carries no amount the draft fails its schema parse before the
 * ledger is consulted at all, so a dead account would stay invisible behind a
 * missing number. Both matter most here, because nobody was watching when this
 * fired and the row itself has to say what to fix.
 */
async function recurrenceReferenceIssues(
  tx: DbTransaction,
  actor: Actor,
  shape: RecurrenceShape,
): Promise<ValidationIssue[]> {
  const issues: ValidationIssue[] = [];
  const sides = [
    ...draftAccountFields.map((field) => ({
      field: field as string,
      id: (shape as Record<string, unknown>)[field],
    })),
    ...(shape.legs ?? []).map((leg, index) => ({
      field: `legs.${index}.accountId`,
      id: leg.accountId,
    })),
  ].filter((side): side is { field: string; id: string } => typeof side.id === "string");
  if (sides.length) {
    const rows = await tx
      .select({ id: ledgerAccounts.id, archivedAt: ledgerAccounts.archivedAt })
      .from(ledgerAccounts)
      .where(
        and(
          eq(ledgerAccounts.userId, actor.userId),
          inArray(
            ledgerAccounts.id,
            sides.map((side) => side.id),
          ),
          sql`${ledgerAccounts.systemKind} is null`,
        ),
      );
    const byId = new Map(rows.map((row) => [row.id, row]));
    for (const side of sides) {
      const account = byId.get(side.id);
      if (!account) {
        issues.push({
          field: side.field,
          message: "This recurring transaction names an account that no longer exists",
        });
      } else if (account.archivedAt) {
        issues.push({
          field: side.field,
          message: "This recurring transaction names an archived account",
        });
      }
    }
  }

  const named = [
    { field: "categoryId", id: shape.categoryId },
    ...(shape.legs ?? []).map((leg, index) => ({
      field: `legs.${index}.categoryId`,
      id: leg.categoryId,
    })),
  ].filter((one): one is { field: string; id: string } => typeof one.id === "string");
  if (named.length) {
    const rows = await tx
      .select({ id: categories.id, archivedAt: categories.archivedAt })
      .from(categories)
      .where(
        and(
          eq(categories.userId, actor.userId),
          inArray(
            categories.id,
            named.map((one) => one.id),
          ),
        ),
      );
    const byId = new Map(rows.map((row) => [row.id, row]));
    for (const one of named) {
      const category = byId.get(one.id);
      if (!category) {
        issues.push({
          field: one.field,
          message: "This recurring transaction names a category that no longer exists",
        });
      } else if (category.archivedAt) {
        issues.push({
          field: one.field,
          message: "This recurring transaction names an archived category",
        });
      }
    }
  }
  return issues;
}

/**
 * The stale id stays in the draft. Rewriting it out would hide from the person
 * what their rule actually says, which is the thing they have to correct.
 */
function draftFor(shape: RecurrenceShape, postedDate: string) {
  const { amount, ...rest } = shape as RecurrenceShape & { amount?: string };
  const draft: Record<string, unknown> =
    shape.type === "transfer"
      ? { ...rest, date: postedDate, sourceAmount: amount }
      : { ...rest, date: postedDate, amount };
  // A key present and undefined is a key the JSON column keeps as null, which
  // reads as "saved as nothing" rather than "not saved".
  for (const [key, value] of Object.entries(draft)) {
    if (value === undefined) delete draft[key];
  }
  return draft;
}

const MISSING_AMOUNT_ISSUE: ValidationIssue = {
  field: "amount",
  message: "This recurring transaction does not set an amount. Fill one in before committing.",
};

export type RecurrenceTickOutcome =
  | "proposed"
  | "nothing_due"
  | "gone"
  | "capped"
  | "claimed_elsewhere";

/**
 * What was written, for a caller that has to tell somebody about it.
 *
 * Handed out through a callback rather than returned, so the mail is sent by the
 * tick after this transaction has committed. A message about rows that were
 * rolled back is worse than no message: it names a queue that has nothing in it.
 */
export type ProposedOccurrences = {
  /**
   * The row's own id, carried so a failed send can name it.
   *
   * The log must not carry the recurrence's name — that is somebody's own text
   * and a log line is not the place for it — but "a recurrence proposal notice
   * could not be sent" names a kind rather than a row, which is no help at all
   * on a deployment with several. An id is neither private nor ambiguous.
   */
  recurrenceId: string;
  recurrenceName: string;
  notifyOnCreate: boolean;
  occurrenceDates: string[];
};

/**
 * Decide everything this recurrence owes up to `today`, in one transaction.
 *
 * One transaction per recurrence, never one for a whole tick. It keeps the
 * write set bounded on a one-connection deployment, it lets somebody's edit
 * land between two recurrences rather than behind all of them, and it keeps one
 * transaction to one tenant, which the payee canonicalization cache requires
 * because it is keyed by transaction and normalized name with no user in it.
 */
export async function proposeDueOccurrences(
  actor: Actor,
  recurrenceId: string,
  today: string,
  limit: number,
  collect?: (proposed: ProposedOccurrences) => void,
): Promise<RecurrenceTickOutcome> {
  return getDb().transaction(async (tx) => {
    const mine = and(eq(recurrences.id, recurrenceId), eq(recurrences.userId, actor.userId));
    // What proposing locks, before the row and in the order every other write
    // takes them. Merging a payee or taking a tag away holds one of these and
    // then waits for this row, so taking the row first ended one of the two in
    // a deadlock, and it could be the person's.
    const [seen] = await tx.select().from(recurrences).where(mine);
    if (!seen) return "gone";
    await lockStagedDraftReferences(tx, actor, [seen.shape]);
    // Skipping rather than queueing is what lets schedulers scale out. Every
    // replica reads the same due list, so without this each row would be worked
    // once and waited on by everybody else, and N replicas would do one
    // replica's work N times as slowly. Skipped here means another replica holds
    // the row and is doing exactly this; there is nothing left to wait for.
    const [row] = await tx
      .select()
      .from(recurrences)
      .where(mine)
      .for("update", { skipLocked: true });
    if (!row) {
      // Absent and locked are the same empty result, so they are told apart by
      // asking again without the lock. A row that is genuinely gone was deleted
      // between the due list and here, and the tick counts the two differently.
      const [exists] = await tx.select({ id: recurrences.id }).from(recurrences).where(mine);
      return exists ? "claimed_elsewhere" : "gone";
    }
    // Edited in between, so the locks above may be for accounts it no longer
    // names. It is still due, and the next tick reads what it says now.
    if (row.version !== seen.version) return "claimed_elsewhere";

    const occurrences = occurrencesBetween(ruleOf(row), scheduleCursor(row), today, limit);
    if (!occurrences.length) return "nothing_due";

    const shape = recurrenceShapeSchema.parse(row.shape);
    // The posted date is floored too, not just the occurrence. proposesFrom
    // exists so nothing is proposed dated before the recurrence was made, and
    // previous_business_day moves a posted date backwards by up to two days:
    // one made on a Sunday would otherwise write its first row dated the Friday
    // before it existed. Only the first occurrence can reach back this way,
    // since every later one is a whole interval further on, and it is skipped
    // rather than clamped for the same reason a month-length skip is: a moved
    // date would be a date the schedule never named.
    const proposable = occurrences.filter(
      (one) => one.postedDate !== null && !proposalFloorSwallows(one.postedDate, row.proposesFrom),
    );
    if (proposable.length) {
      collect?.({
        recurrenceId: row.id,
        recurrenceName: row.name,
        notifyOnCreate: row.notifyOnCreate,
        occurrenceDates: proposable.map((one) => one.occurrenceDate),
      });
      const referenceIssues = await recurrenceReferenceIssues(tx, actor, shape);
      const initialIssues =
        (shape as { amount?: string }).amount === undefined
          ? [MISSING_AMOUNT_ISSUE, ...referenceIssues]
          : referenceIssues;
      await insertRecurringStages(
        tx,
        actor,
        proposable.map((one) => ({
          draft: draftFor(shape, one.postedDate!),
          // The name is the only thing here the columns cannot keep, and it is
          // what a proposed row still knows after its recurrence is deleted.
          rawData: {
            recurrence: {
              recurrenceId: row.id,
              recurrenceName: row.name,
              occurrenceDate: one.occurrenceDate,
            },
          },
          recurrenceId: row.id,
          occurrenceDate: one.occurrenceDate,
          initialIssues: initialIssues.length ? initialIssues : undefined,
        })),
      );
    }

    const lastOccurrenceDate = occurrences.at(-1)!.occurrenceDate;
    await tx
      .update(recurrences)
      .set({
        lastOccurrenceDate,
        nextOccurrenceDate: nextOccurrenceDateFor({ ...row, lastOccurrenceDate }),
        // The version is the token somebody's edit is checked against. A tick
        // advancing a watermark is not a change to what they configured, and
        // bumping it would make every open form stale for a reason nobody can
        // see. The row lock above is what keeps the two apart.
        updatedAt: new Date(),
      })
      .where(and(eq(recurrences.id, row.id), eq(recurrences.userId, actor.userId)));

    return occurrences.length >= limit ? "capped" : "proposed";
  });
}

export type TickSummary = {
  examined: number;
  proposed: number;
  failed: number;
  /** How many people were told, which is never more than `proposed`. */
  notified: number;
  capped: boolean;
};

/**
 * One pass over every recurrence that has come due, for everybody.
 *
 * This is the only query in the product that cannot lead with a tenant: the
 * scheduler has to find the work before it can know whose it is. It reads two
 * columns and a timezone, and every write below it goes through an Actor built
 * from the user id the row carried.
 */
export async function runDueRecurrences(
  stopped: () => boolean = () => false,
): Promise<TickSummary> {
  // The prefilter over-selects by a day, because a calendar date is "today"
  // somewhere on earth from UTC-12 to UTC+14. Whether a row is really due is
  // decided below against that person's own date, which costs a row in a result
  // set rather than a transaction and a row lock.
  const due = await getDb().execute<{
    id: string;
    user_id: string;
    next_occurrence_date: string;
    timezone: string;
  }>(sql`
    select r.id,
           r.user_id,
           r.next_occurrence_date,
           -- Left joined and defaulted, never an inner join: getPreferences
           -- synthesizes UTC for somebody with no row, so an inner join would
           -- silently skip everybody who has never opened settings and would
           -- look exactly like a scheduler that works.
           coalesce(p.timezone, 'UTC') as timezone
      from ${recurrences} r
      left join user_preferences p on p.user_id = r.user_id
     -- The database date here bounds candidates, it decides nothing: +1 is
     -- wide enough to catch every zone ahead of UTC, a zone behind just waits
     -- for a later tick, and whether a row is really due is answered per row
     -- below by todayIn against the person's own timezone. Narrowing this to
     -- "ask the database what day it is for them" is AGENTS.md's forbidden
     -- move, not a fix.
     where r.next_occurrence_date <= ((now() at time zone 'UTC')::date + 1)
     -- Most overdue first, so a page full of rows that are a day early can
     -- never starve one that is a month late.
     order by r.next_occurrence_date, r.user_id, r.id
     limit ${configuredRecurrenceClaimLimit()}
  `);

  const catchUpLimit = configuredRecurrenceCatchUpLimit();
  let examined = 0;
  let proposed = 0;
  let failed = 0;
  let notified = 0;
  let capped = false;
  for (const row of due.rows) {
    if (stopped()) break;
    examined += 1;
    // Read out here, never inside the transaction below, so the deadlock
    // getPreferences warns about on a one-connection pool cannot happen.
    const today = todayIn(String(row.timezone));
    if (String(row.next_occurrence_date) > today) continue;
    try {
      // Collected inside the transaction and written about after it, so nothing
      // is announced that a rollback took back.
      let announce: ProposedOccurrences | undefined;
      const outcome = await proposeDueOccurrences(
        { userId: String(row.user_id), source: "schedule" },
        String(row.id),
        today,
        catchUpLimit,
        (details) => {
          announce = details;
        },
      );
      if (outcome === "proposed" || outcome === "capped") proposed += 1;
      if (outcome === "capped") capped = true;
      if (announce?.notifyOnCreate) {
        // Awaited rather than left running: an unhandled rejection here would
        // take the process down, and a tick that outlives its own mail is a tick
        // whose next run can start while this one is still sending.
        if (await notifyRecurrenceProposed(String(row.user_id), announce)) {
          notified += 1;
        }
      }
    } catch (error) {
      // One recurrence must never be able to end the sweep. This is the only
      // loop in the product that serves every tenant at once, and it runs most
      // overdue first, so a row that throws every time is first every time:
      // unguarded, one person's unparseable shape stops everybody else's
      // schedule on the whole deployment, silently and permanently.
      //
      // Its own transaction has already rolled back, watermark included, so
      // skipping it loses nothing. The recurrence stays past due with nothing
      // proposed, which is exactly what the Recurring page reports.
      failed += 1;
      // log.failure, not the error whole: the failing insert binds the staged
      // draft — payee, amount, notes, the recurrence's own name — and a
      // Drizzle error prints its bound parameters in the message.
      log.failure(`Recurrence ${row.id} could not be proposed`, error);
    }
  }
  return { examined, proposed, failed, notified, capped };
}

async function assertNameAvailable(
  tx: DbTransaction,
  actor: Actor,
  name: string,
  excludeId?: string,
) {
  const rows = await tx
    .select({ id: recurrences.id, name: recurrences.name })
    .from(recurrences)
    .where(eq(recurrences.userId, actor.userId));
  // Compared the way category and template names are: NFKC-folded, interior
  // whitespace collapsed. Bare trim().toLowerCase() let "Rent\u00A0money" and
  // "rent money" stand as two recurrences that read identically on screen.
  const normalized = normalizeHumanName(name);
  const clash = rows.find(
    (row) => row.id !== excludeId && normalizeHumanName(row.name) === normalized,
  );
  if (clash) {
    throw duplicate("A recurrence with this name already exists", {
      recurrenceId: clash.id,
    });
  }
}

/** The accounts a shape names, for the reference lock that comes before the rest. */
function shapeAccountIds(shape: RecurrenceShape) {
  return [
    ...draftAccountFields
      .map((field) => (shape as Record<string, unknown>)[field])
      .filter((id): id is string => typeof id === "string"),
    ...partAccountIds(shape.legs),
  ];
}

/**
 * A recurrence may keep an account that was archived after it was made, but it
 * may never be created naming one that is not this person's.
 */
async function assertReferencesAreOwned(tx: DbTransaction, actor: Actor, shape: RecurrenceShape) {
  const accountIds = shapeAccountIds(shape);
  if (accountIds.length) {
    const owned = await tx
      .select({ id: ledgerAccounts.id })
      .from(ledgerAccounts)
      .where(
        and(
          eq(ledgerAccounts.userId, actor.userId),
          inArray(ledgerAccounts.id, accountIds),
          sql`${ledgerAccounts.systemKind} is null`,
        ),
      );
    const found = new Set(owned.map((row) => row.id));
    if (accountIds.some((id) => !found.has(id))) {
      throw notFound("That account is not one of yours");
    }
  }
  const categoryIds = [shape.categoryId, ...(shape.legs ?? []).map((leg) => leg.categoryId)].filter(
    (id): id is string => typeof id === "string",
  );
  if (categoryIds.length) {
    const owned = await tx
      .select({ id: categories.id })
      .from(categories)
      .where(and(eq(categories.userId, actor.userId), inArray(categories.id, categoryIds)));
    const found = new Set(owned.map((row) => row.id));
    if (categoryIds.some((id) => !found.has(id))) {
      throw notFound("That category is not one of yours");
    }
  }
}

const scheduleColumns = (schedule: {
  frequency: RecurrenceRow["frequency"];
  interval: number;
  anchorDate: string;
  monthPolicy: RecurrenceRow["monthPolicy"];
  weekendPolicy: RecurrenceRow["weekendPolicy"];
  position?: { ordinal: number; weekday: number } | null;
}) => ({
  frequency: schedule.frequency,
  interval: schedule.interval,
  anchorDate: schedule.anchorDate,
  monthPolicy: schedule.monthPolicy,
  weekendPolicy: schedule.weekendPolicy,
  positionOrdinal: schedule.position?.ordinal ?? null,
  positionWeekday: schedule.position?.weekday ?? null,
});

function recurrenceRowView(row: RecurrenceRow) {
  return { ...serializeRow(row), shape: row.shape as RecurrenceShape };
}

/**
 * What only a Simple Balance file's import may ask of a create, as an argument
 * rather than a field, so no form or tool can reach it.
 *
 * `lastOccurrenceDate` is the last occurrence the copy the file came from
 * decided. The recurrence starts proposing after it, and never before today,
 * which is the floor every create already has: arriving on a day that is
 * itself an occurrence the source already proposed would otherwise propose it
 * a second time, and nothing is ever backfilled. It is recorded as this
 * recurrence's watermark too, because it is one — `AGENTS.md`: a recurrence's
 * watermark "records a proposal that really happened", and it happened, in the
 * ledger this one was moved from.
 */
export type RecurrenceCreateOptions = {
  readonly lastOccurrenceDate?: string | null;
  readonly auditOperation?: string;
};

export async function createRecurrence(
  actor: Actor,
  input: unknown,
  options: RecurrenceCreateOptions = {},
  transaction?: DbTransaction,
) {
  const parsed = recurrenceCreateSchema.parse(input);
  return withTransaction(transaction, async (tx) => {
    // Read through the transaction, never off the pool. An MCP write hands its
    // own transaction in so the idempotency record, the mutation and the audit
    // events land together; reaching for a second connection from inside it
    // waits on the one the caller is holding, and on DATABASE_POOL_SIZE=1 that
    // wait never ends and never errors either.
    const { timezone } = await getPreferences(actor, tx);
    const lastOccurrenceDate = options?.lastOccurrenceDate ?? null;
    const proposesFrom =
      lastOccurrenceDate === null
        ? todayIn(timezone)
        : laterOf(todayIn(timezone), addDays(lastOccurrenceDate, 1));
    // The category namespace first, and before the recurrence's own lock —
    // the account -> category -> payee order helpers.ts mandates, extended the
    // way every names-a-category write extends it. Without this, a category
    // delete racing this create counts zero recurrence references while this
    // transaction sits between its ownership check and its insert, and the
    // recurrence lands naming a dead category. The accounts come before it,
    // for the same race against `deleteAccount`, which counts references under
    // that lock; without it an account could be deleted while a recurrence
    // naming it was being created, and every occurrence after was flagged.
    await lockAccountReferences(tx, actor, shapeAccountIds(parsed.shape));
    await lockCategoryNamespace(tx, actor);
    await lockRecurrenceNamespace(tx, actor);
    await assertNameAvailable(tx, actor, parsed.name);
    await assertReferencesAreOwned(tx, actor, parsed.shape);
    const [{ count }] = await tx
      .select({ count: sql<number>`count(*)::int` })
      .from(recurrences)
      .where(eq(recurrences.userId, actor.userId));
    if (count >= MAX_RECURRENCES) {
      throw conflict(
        `You can keep ${MAX_RECURRENCES} recurrences. Delete one you no longer use to make room.`,
        { limit: MAX_RECURRENCES, current: count },
      );
    }
    const columns = scheduleColumns(parsed.schedule);
    const seed = { ...columns, proposesFrom, lastOccurrenceDate } as RecurrenceRow;
    const [created] = await tx
      .insert(recurrences)
      .values({
        userId: actor.userId,
        name: parsed.name,
        shape: await keptTags(tx, actor, parsed.shape),
        notifyOnCreate: parsed.notifyOnCreate,
        ...columns,
        proposesFrom,
        lastOccurrenceDate,
        nextOccurrenceDate: nextOccurrenceDateFor(seed),
      })
      .returning();
    await writeAudit(tx, actor, {
      entityType: "recurrence",
      entityId: created.id,
      operation: options?.auditOperation ?? "create",
      after: recurrenceRowView(created),
    });
    return recurrenceRowView(created);
  });
}

export async function updateRecurrence(
  actor: Actor,
  id: string,
  input: unknown,
  transaction?: DbTransaction,
) {
  const { shape: said, ...changes } = recurrenceUpdateSchema.parse(input);
  return withTransaction(transaction, async (tx) => {
    // Same order as the create, for the same race. A patch with no shape
    // names no account or category and needs neither lock.
    if (said) {
      await lockAccountReferences(tx, actor, shapeAccountIds(said));
      await lockCategoryNamespace(tx, actor);
    }
    await lockRecurrenceNamespace(tx, actor);
    const [before] = await tx
      .select()
      .from(recurrences)
      .where(and(eq(recurrences.id, id), eq(recurrences.userId, actor.userId)))
      .for("update");
    if (!before) throw notFound("Recurrence not found");
    if (before.version !== changes.expectedVersion) {
      throw staleVersion({ currentVersion: before.version });
    }
    if (changes.name !== undefined) {
      await assertNameAvailable(tx, actor, changes.name, id);
    }
    const shape = said && (await keptTags(tx, actor, withWhatItKeeps(before.shape, said)));
    if (shape) await assertReferencesAreOwned(tx, actor, shape);
    // Merged onto what is stored and re-parsed, so leaving a field out keeps
    // it and every refusal the full schema makes still applies to the result.
    const schedule = recurrenceScheduleSchema.parse({
      frequency: changes.schedule?.frequency ?? before.frequency,
      interval: changes.schedule?.interval ?? before.interval,
      anchorDate: changes.schedule?.anchorDate ?? before.anchorDate,
      monthPolicy: changes.schedule?.monthPolicy ?? before.monthPolicy,
      weekendPolicy: changes.schedule?.weekendPolicy ?? before.weekendPolicy,
      position:
        changes.schedule?.position !== undefined
          ? changes.schedule.position
          : before.positionOrdinal === null || before.positionWeekday === null
            ? null
            : { ordinal: before.positionOrdinal, weekday: before.positionWeekday },
    });
    const columns = scheduleColumns(schedule);
    if (
      patchChangesNothing(
        {
          ...before,
          shape: comparableDraft(await withStoredTagsFound(tx, actor, before.shape)),
        },
        {
          name: changes.name,
          shape: comparableDraft(shape),
          notifyOnCreate: changes.notifyOnCreate,
          ...columns,
        },
      )
    ) {
      return recurrenceRowView(before);
    }
    // proposes_from is deliberately untouched. It is how far back this was ever
    // allowed to reach, and an edit today must not conjure rows for months
    // already dealt with.
    const [updated] = await tx
      .update(recurrences)
      .set({
        ...(changes.name !== undefined ? { name: changes.name } : {}),
        ...(shape ? { shape } : {}),
        ...(changes.notifyOnCreate !== undefined ? { notifyOnCreate: changes.notifyOnCreate } : {}),
        ...columns,
        nextOccurrenceDate: nextOccurrenceDateFor({
          ...before,
          ...columns,
        } as RecurrenceRow),
        version: changes.expectedVersion + 1,
        updatedAt: new Date(),
      })
      .where(
        and(
          eq(recurrences.id, id),
          eq(recurrences.userId, actor.userId),
          eq(recurrences.version, changes.expectedVersion),
        ),
      )
      .returning();
    if (!updated) throw staleVersion();
    await writeAudit(tx, actor, {
      entityType: "recurrence",
      entityId: id,
      operation: "update",
      before: recurrenceRowView(before),
      after: recurrenceRowView(updated),
    });
    return recurrenceRowView(updated);
  });
}

/**
 * A hard delete. Nothing points at this table, so nothing cascades, and every
 * row it already proposed keeps its recurrence id, its occurrence date and the
 * recurrence's name in `rawData`.
 */
export async function deleteRecurrence(
  actor: Actor,
  id: string,
  expectedVersion: number,
  transaction?: DbTransaction,
) {
  return withTransaction(transaction, async (tx) => {
    const [before] = await tx
      .select()
      .from(recurrences)
      .where(and(eq(recurrences.id, id), eq(recurrences.userId, actor.userId)))
      .for("update");
    if (!before) throw notFound("Recurrence not found");
    if (before.version !== expectedVersion) {
      throw staleVersion({ currentVersion: before.version });
    }
    await tx
      .delete(recurrences)
      .where(and(eq(recurrences.id, id), eq(recurrences.userId, actor.userId)));
    await writeAudit(tx, actor, {
      entityType: "recurrence",
      entityId: id,
      operation: "delete",
      before: recurrenceRowView(before),
    });
    return { id };
  });
}

type RecurrenceCounts = { proposed: number; committed: number; discarded: number };
const NO_COUNTS: RecurrenceCounts = { proposed: 0, committed: 0, discarded: 0 };

/**
 * What a recurrence has done, and what it will do next.
 *
 * `nextOccurrence` is recomputed from the rule rather than read from the cached
 * column, so a cache that drifted shows up as a recurrence overdue with nothing
 * proposed, which is visible, rather than as a wrong date on a page, which is
 * not. `overdue` is built on the occurrence date and never the posted one, so a
 * recurrence whose next instance a policy will skip still reports overdue when
 * the scheduler has stopped.
 */
function recurrenceView(row: RecurrenceRow, counts: RecurrenceCounts, today: string) {
  const next = nextOccurrenceAfter(ruleOf(row), scheduleCursor(row));
  return {
    ...recurrenceRowView(row),
    nextOccurrence: next,
    overdue: next.occurrenceDate < today,
    proposedCount: counts.proposed,
    committedCount: counts.committed,
    discardedCount: counts.discarded,
  };
}

/**
 * Aggregated before any join, so a recurrence nothing references reports zero.
 *
 * A proposal joined to another record as one transfer counts as that transfer
 * does: waiting until it is committed, and then in the books.
 */
async function countsByRecurrence(actor: Actor) {
  const joined = sql`${stagedTransactions.status} = 'joined'`;
  const inTheBooks = isNotNull(stagedTransactions.committedTransactionId);
  const rows = await getDb()
    .select({
      recurrenceId: stagedTransactions.recurrenceId,
      proposed: sql<number>`count(*) filter (where ${stagedTransactions.status} = 'staged' or (${joined} and not (${inTheBooks})))::int`,
      committed: sql<number>`count(*) filter (where ${stagedTransactions.status} = 'committed' or (${joined} and ${inTheBooks}))::int`,
      discarded: sql<number>`count(*) filter (where ${stagedTransactions.status} = 'deleted')::int`,
    })
    .from(stagedTransactions)
    .where(
      and(
        eq(stagedTransactions.userId, actor.userId),
        sql`${stagedTransactions.recurrenceId} is not null`,
      ),
    )
    .groupBy(stagedTransactions.recurrenceId);
  return new Map(
    rows.map((row) => [
      row.recurrenceId!,
      { proposed: row.proposed, committed: row.committed, discarded: row.discarded },
    ]),
  );
}

export async function listRecurrences(actor: Actor) {
  const { timezone } = await getPreferences(actor);
  const today = todayIn(timezone);
  const [rows, counts] = await Promise.all([
    getDb()
      .select()
      .from(recurrences)
      .where(eq(recurrences.userId, actor.userId))
      .orderBy(recurrences.name),
    countsByRecurrence(actor),
  ]);
  return {
    today,
    items: rows.map((row) => recurrenceView(row, counts.get(row.id) ?? NO_COUNTS, today)),
  };
}

export async function getRecurrence(actor: Actor, id: string) {
  const { timezone } = await getPreferences(actor);
  const today = todayIn(timezone);
  const [row] = await getDb()
    .select()
    .from(recurrences)
    .where(and(eq(recurrences.id, id), eq(recurrences.userId, actor.userId)))
    .limit(1);
  if (!row) throw notFound("Recurrence not found");
  const counts = await countsByRecurrence(actor);
  return recurrenceView(row, counts.get(row.id) ?? NO_COUNTS, today);
}
