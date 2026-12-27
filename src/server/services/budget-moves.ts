import { and, desc, eq, inArray, sql } from "drizzle-orm";
import { randomUUID } from "node:crypto";
import type { Actor, BudgetPeriodUnit, Page } from "../../shared/domain.js";
import {
  budgetMoveCreateSchema,
  budgetMovesQuerySchema,
  MAX_ROLLOVER_PERIODS,
} from "../../shared/domain.js";
import {
  addPeriods,
  type MonthStarts,
  periodNamed,
  periodOf,
  periodsFrom,
} from "../../shared/periods.js";
import { todayIn } from "../../shared/recurrence-dates.js";
import { getDb, type DbTransaction, withTransaction } from "../db/client.js";
import { auditEvents, budgetEntries, type BudgetEntryRow } from "../db/schema.js";
import {
  type BudgetSubject,
  foldFacts,
  readBudgetFacts,
  readBudgets,
  readGroups,
} from "./budget-facts.js";
import {
  periodInWords,
  periodView,
  type PeriodView,
  requireBudgetableTarget,
  writeBudgetEntry,
} from "./budgets.js";
import {
  collectionFingerprint,
  cursorInstant,
  decodeCursor,
  encodeCursor,
  instantMarker,
} from "./cursor.js";
import { AppError, conflict, notFound, validationError } from "./errors.js";
import {
  assertRangeInOrder,
  canonicalDecimal,
  decimal,
  getIdempotent,
  lockCategoryNamespace,
  lockIdempotencyKey,
  setIdempotent,
  writeAudit,
} from "./helpers.js";
import { getPreferences } from "./preferences.js";

/**
 * Planned money moved from one budget to another, for one period.
 *
 * Going over in one category and covering it from another is the thing people
 * do most often to a budget once they have one, and doing it by hand is two
 * edits that have to agree: get the second wrong, or stop after the first, and
 * the month plans more or less than it did. So the two amounts are written
 * together or neither is.
 *
 * What it writes is what somebody would have written: an amount for that one
 * period on each side. The standing budgets are left alone, so next month is
 * what it was going to be.
 *
 * A move is kept as its entry in the history and in no table of its own. It is
 * something that happened to two amounts, and what they are now is on them;
 * what the page wants a list of is what was done, which is what the history is
 * for.
 */

const ENTITY = "budget_move";
const MOVED = "budgetMove.create";
const MOVED_BACK = "budgetMove.undo";

type MoveSide = {
  categoryId: string | null;
  groupId: string | null;
  name: string;
  /** What it planned for the period before the move, and after it. */
  before: string;
  after: string;
};

/** What the history keeps of a move, and what one undoes it by. */
type RecordedMove = {
  periodUnit: BudgetPeriodUnit;
  periodStart: string;
  currency: string;
  amount: string;
  from: MoveSide;
  to: MoveSide;
};

export type BudgetMoveView = PeriodView & {
  id: string;
  periodUnit: BudgetPeriodUnit;
  currency: string;
  amount: string;
  from: MoveSide;
  to: MoveSide;
  /** Whether it has been moved back since. */
  movedBack: boolean;
  movedAt: string;
};

const sideView = ({ categoryId, groupId, name, before, after }: MoveSide): MoveSide => ({
  categoryId,
  groupId,
  name,
  before,
  after,
});

const moveView = (
  monthStarts: MonthStarts,
  id: string,
  move: RecordedMove,
  movedAt: Date,
  movedBack: boolean,
): BudgetMoveView => ({
  id,
  periodUnit: move.periodUnit,
  ...periodView(monthStarts, move.periodUnit, move.periodStart),
  currency: move.currency,
  amount: move.amount,
  from: sideView(move.from),
  to: sideView(move.to),
  movedBack,
  movedAt: movedAt.toISOString(),
});

type Place = { currency: string; periodUnit: BudgetPeriodUnit; periodStart: string };

type Side = BudgetSubject & { name: string };

/** Which months these are, and which of them is under way. */
type When = { monthStarts: MonthStarts; today: string };

async function whenFor(tx: DbTransaction, actor: Actor): Promise<When> {
  const { timezone, monthStarts } = await getPreferences(actor, tx);
  return { monthStarts, today: todayIn(timezone) };
}

const subjectsOf = (side: { categoryId?: string | null; groupId?: string | null }) => ({
  categoryId: side.categoryId ?? null,
  groupId: side.groupId ?? null,
});

/**
 * What one budget plans for one period, by the fold the report uses, and the
 * amount set for that period alone if there is one.
 */
async function plannedIn(
  tx: DbTransaction,
  actor: Actor,
  { monthStarts, today }: When,
  side: Side,
  place: Place,
) {
  const { currency, periodUnit, periodStart } = place;
  const when = periodInWords(monthStarts, periodUnit, periodStart);
  const [budget] = await readBudgets(tx, actor, { subject: side, currency, periodUnit });
  const covered =
    budget?.entries.has(periodStart) ||
    budget?.plans.some(
      ({ activeFrom, activeTo }) =>
        activeFrom <= periodStart && (activeTo === null || activeTo >= periodStart),
    );
  if (!budget || !covered) {
    throw validationError(
      `${side.name} has no ${currency} budget for ${when}. Set one first, and then move an amount.`,
      { periodStart },
    );
  }
  const started = budget.plans[0]?.activeFrom ?? periodStart;
  const furthest = addPeriods(periodUnit, periodStart, -MAX_ROLLOVER_PERIODS);
  const from = started > furthest ? started : furthest;
  const periods = periodsFrom(
    monthStarts,
    periodUnit,
    from < periodStart ? from : periodStart,
    periodStart,
  );
  const folded = foldFacts(
    budget,
    periods,
    await readBudgetFacts(tx, actor, monthStarts, periodUnit, { from: periods[0]!.key, to: today }),
    await readGroups(tx, actor),
    today,
  ).at(-1)!;
  if (folded.limit === null) {
    throw validationError(
      `${side.name} works its amount out from what happens before ${when}, so there is no amount to move yet. Set an amount for ${when} first.`,
      { periodStart },
    );
  }
  return {
    planned: canonicalDecimal(folded.limit),
    carriedIn: folded.carriedIn,
    entry: budget.entries.get(periodStart) ?? null,
  };
}

/** Writes what one side is to plan, on the amount that is there or as a new one. */
async function plan(
  tx: DbTransaction,
  actor: Actor,
  side: Side,
  place: Place,
  entry: BudgetEntryRow | null,
  amount: string,
) {
  await writeBudgetEntry(tx, actor, {
    ...(entry ?? {
      categoryId: side.kind === "category" ? side.id : null,
      groupId: side.kind === "group" ? side.id : null,
      ...place,
    }),
    amount,
  });
}

/**
 * Two readings of one set of spending are not two budgets to move between.
 *
 * A group that holds a budget of its own already covers the categories in it, so
 * what the group plans is there for them to spend. Taking it off the group and
 * putting it on one of them would leave the month planning less than it did,
 * which is the one thing a move says it does not do.
 */
async function assertNotCoveringEachOther(tx: DbTransaction, actor: Actor, from: Side, to: Side) {
  if (from.kind === to.kind) return;
  const [group, category] = from.kind === "group" ? [from, to] : [to, from];
  const { groupOf } = await readGroups(tx, actor);
  if (groupOf.get(category.id) !== group.id) return;
  throw validationError(
    `${category.name} is in ${group.name}, and what ${group.name} plans already covers it, so there is nothing to move between the two. Change ${category.name}'s own amount instead.`,
  );
}

/**
 * Both budgets, under the lock every other write to a budget takes, so that
 * what each side plans is still what it plans when the two amounts are written.
 */
async function sidesOf(
  tx: DbTransaction,
  actor: Actor,
  move: { from: ReturnType<typeof subjectsOf>; to: ReturnType<typeof subjectsOf> },
): Promise<[Side, Side]> {
  await lockCategoryNamespace(tx, actor);
  return [
    await requireBudgetableTarget(tx, actor, move.from),
    await requireBudgetableTarget(tx, actor, move.to),
  ];
}

export async function moveBudgetAmount(
  actor: Actor,
  input: unknown,
  transaction?: DbTransaction,
): Promise<BudgetMoveView> {
  const { idempotencyKey, ...request } = budgetMoveCreateSchema.parse(input);
  return withTransaction(transaction, async (tx) => {
    await lockIdempotencyKey(tx, actor, MOVED, idempotencyKey);
    const existing = await getIdempotent<BudgetMoveView>(tx, actor, MOVED, idempotencyKey, request);
    if (existing) return existing;
    const amount = canonicalDecimal(request.amount);
    const its = await whenFor(tx, actor);
    const place: Place = {
      currency: request.currency,
      periodUnit: request.periodUnit,
      periodStart: periodNamed(its.monthStarts, request.periodUnit, request.periodStart).key,
    };
    const when = periodInWords(its.monthStarts, place.periodUnit, place.periodStart);
    const [from, to] = await sidesOf(tx, actor, {
      from: subjectsOf({ categoryId: request.fromCategoryId, groupId: request.fromGroupId }),
      to: subjectsOf({ categoryId: request.toCategoryId, groupId: request.toGroupId }),
    });
    await assertNotCoveringEachOther(tx, actor, from, to);
    const source = await plannedIn(tx, actor, its, from, place);
    const destination = await plannedIn(tx, actor, its, to, place);
    if (decimal(source.planned).cmp(amount) < 0) {
      const onlyCarried =
        decimal(source.planned).cmp(0) === 0 && decimal(source.carriedIn ?? "0").cmp(0) > 0;
      throw validationError(
        onlyCarried
          ? `${from.name} plans nothing for ${when} itself: what it has was carried in from earlier periods, and only planned money moves. Raise ${to.name}'s amount for ${when} instead.`
          : `${from.name} has ${source.planned} ${place.currency} planned for ${when}, so ${amount} ${place.currency} cannot come out of it.`,
        { planned: source.planned, amount, currency: place.currency, fields: ["amount"] },
      );
    }
    const move: RecordedMove = {
      ...place,
      amount,
      from: {
        ...subjectsOf(columnsOf(from)),
        name: from.name,
        before: source.planned,
        after: canonicalDecimal(decimal(source.planned).minus(amount)),
      },
      to: {
        ...subjectsOf(columnsOf(to)),
        name: to.name,
        before: destination.planned,
        after: canonicalDecimal(decimal(destination.planned).plus(amount)),
      },
    };
    await plan(tx, actor, from, place, source.entry, move.from.after);
    await plan(tx, actor, to, place, destination.entry, move.to.after);
    const id = randomUUID();
    await writeAudit(tx, actor, {
      operation: MOVED,
      entityType: ENTITY,
      entityId: id,
      after: move,
    });
    const response = moveView(its.monthStarts, id, move, new Date(), false);
    await setIdempotent(tx, actor, MOVED, idempotencyKey, request, response);
    return response;
  });
}

const columnsOf = (side: Side) =>
  side.kind === "group" ? { groupId: side.id } : { categoryId: side.id };

/**
 * Whether an amount is only what moves have left, and this is the last of them.
 *
 * A move writes no entry of the amount's own into the history, so one that has
 * any was set, changed or brought in by somebody. Which of the moves made the
 * amount says nothing: they may go back in any order.
 */
async function leftByThisMoveAlone(
  tx: DbTransaction,
  actor: Actor,
  {
    id: entryId,
    categoryId,
    groupId,
    currency,
    periodUnit,
    periodStart,
    createdAt,
  }: BudgetEntryRow,
  moveId: string,
) {
  const about = { categoryId, groupId };
  const { rows } = await tx.execute(sql`
    select 1
    from audit_event e
    where e.user_id = ${actor.userId}
      and e.entity_type = 'budget_entry'
      and e.entity_id = ${entryId}
    union all
    select 1
    from audit_event m
    where m.user_id = ${actor.userId}
      and m.entity_type = ${ENTITY}
      and m.operation = ${MOVED}
      and m.entity_id <> ${moveId}
      and m.created_at >= ${createdAt}
      and m.after @> ${JSON.stringify({ periodUnit, periodStart, currency })}::jsonb
      and (
        m.after->'from' @> ${JSON.stringify(about)}::jsonb
        or m.after->'to' @> ${JSON.stringify(about)}::jsonb
      )
      and not exists (
        select 1
        from audit_event b
        where b.user_id = m.user_id
          and b.entity_type = m.entity_type
          and b.entity_id = m.entity_id
          and b.operation = ${MOVED_BACK}
      )
    limit 1
  `);
  return rows.length === 0;
}

/**
 * The same amount, moved the other way.
 *
 * Worked out from what each side plans now rather than put back to what it was,
 * because somebody may have changed one of them since, and a move is about the
 * amount and not about the two figures it happened to leave. An amount that
 * nobody set and no other move is still in comes off again: left there, it
 * would say what the standing budget says and go on saying it after that budget
 * was changed.
 */
export async function undoBudgetMove(
  actor: Actor,
  id: string,
  transaction?: DbTransaction,
): Promise<BudgetMoveView> {
  return withTransaction(transaction, async (tx) => {
    // Before the history is read, so that two requests to move the same amount
    // back cannot both find that nobody has.
    await lockCategoryNamespace(tx, actor);
    const events = await tx
      .select()
      .from(auditEvents)
      .where(
        and(
          eq(auditEvents.userId, actor.userId),
          eq(auditEvents.entityType, ENTITY),
          eq(auditEvents.entityId, id),
        ),
      );
    const made = events.find((event) => event.operation === MOVED);
    if (!made) throw notFound("Budget move not found");
    if (events.some((event) => event.operation === MOVED_BACK)) {
      throw conflict("That amount has already been moved back.");
    }
    const move = made.after as RecordedMove;
    const { periodUnit, periodStart, currency, amount } = move;
    const place: Place = { periodUnit, periodStart, currency };
    const its = await whenFor(tx, actor);
    const when = periodInWords(its.monthStarts, periodUnit, periodStart);
    const [from, to] = await sidesOf(tx, actor, move).catch((error: unknown) => {
      if (!(error instanceof AppError) || error.code !== "NOT_FOUND") throw error;
      throw conflict(
        `${move.from.name} and ${move.to.name} are not both here anymore, so the amount cannot be moved back.`,
      );
    });
    const source = await plannedIn(tx, actor, its, from, place);
    const destination = await plannedIn(tx, actor, its, to, place);
    if (decimal(destination.planned).cmp(amount) < 0) {
      throw validationError(
        `${to.name} has ${destination.planned} ${currency} planned for ${when} now, so ${amount} ${currency} cannot be moved back out of it.`,
        { planned: destination.planned, amount, currency },
      );
    }
    const after = {
      from: canonicalDecimal(decimal(source.planned).plus(amount)),
      to: canonicalDecimal(decimal(destination.planned).minus(amount)),
    };
    /** What the side plans afterward, or null where no budget stands for the period anymore. */
    const settle = async (side: Side, entry: BudgetEntryRow | null, next: string) => {
      if (entry === null || !(await leftByThisMoveAlone(tx, actor, entry, id))) {
        await plan(tx, actor, side, place, entry, next);
        return next;
      }
      await tx
        .delete(budgetEntries)
        .where(and(eq(budgetEntries.userId, actor.userId), eq(budgetEntries.id, entry.id)));
      return plannedIn(tx, actor, its, side, place).then(
        ({ planned }) => planned,
        (error: unknown) => {
          if (error instanceof AppError) return null;
          throw error;
        },
      );
    };
    const settled = {
      from: await settle(from, source.entry, after.from),
      to: await settle(to, destination.entry, after.to),
    };
    await writeAudit(tx, actor, {
      operation: MOVED_BACK,
      entityType: ENTITY,
      entityId: id,
      before: move,
      after: {
        ...move,
        from: { ...move.from, before: source.planned, after: settled.from },
        to: { ...move.to, before: destination.planned, after: settled.to },
      },
    });
    return moveView(its.monthStarts, id, move, made.createdAt, true);
  });
}

/** What was moved in a run of periods, newest first, and what has been moved back. */
export async function listBudgetMoves(actor: Actor, input: unknown): Promise<Page<BudgetMoveView>> {
  const query = budgetMovesQuerySchema.parse(input);
  assertRangeInOrder(query);
  const { timezone, monthStarts } = await getPreferences(actor);
  const { periodUnit, limit } = query;
  const first = periodOf(monthStarts, periodUnit, query.start ?? todayIn(timezone)).key;
  const last = query.end === undefined ? null : periodOf(monthStarts, periodUnit, query.end).key;
  // Again, for an end with no start, which may be before the period it starts at.
  assertRangeInOrder({ start: first, end: last ?? undefined });
  // The periods and not the days that named them, so a page asked for on the
  // first of a month goes on from one asked for the evening before only where
  // the two really are the same list.
  const filters = collectionFingerprint({ periodUnit, first, last });
  const cursor = query.cursor
    ? decodeCursor(query.cursor, { key: "created", direction: "desc", filters })
    : null;
  if (cursor) cursorInstant(cursor);
  const mine = and(eq(auditEvents.userId, actor.userId), eq(auditEvents.entityType, ENTITY));
  const movedIn = sql`${auditEvents.after}->>'periodStart'`;
  const rows = await getDb()
    .select({
      id: auditEvents.id,
      moveId: auditEvents.entityId,
      after: auditEvents.after,
      createdAt: auditEvents.createdAt,
      cursorSort: instantMarker(auditEvents.createdAt),
    })
    .from(auditEvents)
    .where(
      and(
        mine,
        eq(auditEvents.operation, MOVED),
        sql`${auditEvents.after}->>'periodUnit' = ${periodUnit}`,
        sql`${movedIn} >= ${first}`,
        last === null ? undefined : sql`${movedIn} <= ${last}`,
        cursor
          ? sql`(${auditEvents.createdAt}, ${auditEvents.id}) < (${cursor.sort}::timestamptz, ${cursor.id}::uuid)`
          : undefined,
      ),
    )
    .orderBy(desc(auditEvents.createdAt), desc(auditEvents.id))
    .limit(limit + 1);
  const page = rows.slice(0, limit);
  const undone = await getDb()
    .select({ moveId: auditEvents.entityId })
    .from(auditEvents)
    .where(
      and(
        mine,
        eq(auditEvents.operation, MOVED_BACK),
        inArray(
          auditEvents.entityId,
          page.map(({ moveId }) => moveId),
        ),
      ),
    );
  const movedBack = new Set(undone.map(({ moveId }) => moveId));
  const oldest = page.at(-1);
  return {
    items: page.map(({ moveId, after, createdAt }) =>
      moveView(monthStarts, moveId, after as RecordedMove, createdAt, movedBack.has(moveId)),
    ),
    nextCursor:
      rows.length > limit && oldest
        ? encodeCursor({
            key: "created",
            direction: "desc",
            sort: oldest.cursorSort,
            id: oldest.id,
            filters,
          })
        : null,
  };
}
