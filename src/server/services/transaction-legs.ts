import { and, eq, inArray, sql, type SQL } from "drizzle-orm";
import type { Actor, EntryType } from "../../shared/domain.js";
import type { Database, DbTransaction } from "../db/client.js";
import { transactionLegs, type TransactionLegRow, type TransactionRow } from "../db/schema.js";
import { chunksOf } from "./batches.js";
import { auditedRow, canonicalDecimal, decimal } from "./helpers.js";

/**
 * A split's legs as they are read and as they are recorded, and what they mean
 * for which accounts an entry touches. Here rather than in `transactions.ts`,
 * which imports the category service that a merge needs these from.
 */

/** As much of a leg as the questions below read, from a row or from a draft. */
type NamesAnAccount = { accountId?: string | null };

/**
 * The accounts the parts of a split name, each once.
 *
 * An entry touches the account it is on and every one of these, so whatever is
 * asked of an entry's accounts — are they frozen, archived, locked, here at all —
 * is asked of these as well.
 */
export const partAccountIds = (legs: readonly NamesAnAccount[] | null | undefined): string[] => [
  ...new Set((legs ?? []).flatMap((leg) => (leg.accountId ? [leg.accountId] : []))),
];

/**
 * The parts an entry has now. One taken out is emptied and never deleted, and a
 * 0.2.2 server that empties one leaves the account it named, where the entry no
 * longer has a part.
 */
export const liveLegs = <Leg extends { amount: string }>(legs: readonly Leg[]): Leg[] =>
  legs.filter((leg) => !decimal(leg.amount).isZero());

/** Every account an entry touches: the ones it is on, and the ones its parts are in. */
export const heldAccountIds = (
  row: Pick<TransactionRow, "sourceAccountId" | "destinationAccountId">,
  legs: readonly (NamesAnAccount & { amount: string })[] | undefined,
): string[] => [
  ...[row.sourceAccountId, row.destinationAccountId].filter((id): id is string => Boolean(id)),
  ...partAccountIds(liveLegs(legs ?? [])),
];

/**
 * The entries with a part in one of these accounts, as a list to compare an id
 * with: `ledger_transaction.id = any(entriesWithPartsIn(…))`.
 *
 * The one way SQL asks whether an entry reached an account through a split. An
 * array worked out once rather than an `exists` per entry, because it is always
 * one arm of an `or` beside the entry's own two accounts, and PostgreSQL uses the
 * index on each arm only where every arm is a comparison with something it
 * already knows. The amount is looked at for `liveLegs`' reason: without it an
 * entry 0.2.2 took a part out of stayed on that account's list, and in a mass
 * edit or a mass delete of it, for good.
 */
export const entriesWithPartsIn = (actor: Actor, accountIds: SQL): SQL => sql`array(
  select part.transaction_id from transaction_leg part
  where part.user_id = ${actor.userId} and part.account_id in (${accountIds})
    and part.amount <> 0
)`;

/**
 * One leg's amount as its account saw it: positive where the money arrived.
 *
 * A withdrawal's parts are where its money went, so a positive one arrived; a
 * deposit's are where its money came from, so a positive one left. `leg` and
 * `entry` are the aliases of the two rows.
 */
export const arrivedInPart = (entry: SQL, leg: SQL): SQL =>
  sql`(case when ${entry}.type = 'withdrawal' then ${leg}.amount else -${leg}.amount end)`;

/** A line another account's statement has for a part of a split. */
export type PartLine = { accountId: string; type: EntryType; amount: string };

/**
 * Whether a split put this much on that account's statement, in one part or in
 * all of its parts there taken together: `partLines`, for a query. The account
 * is compared as text, because a draft may hold anything in its place.
 *
 * The owner is a value rather than the entry's own, though they are the same:
 * `staged-sql.ts` says what a cluster makes of the other.
 */
export const partArrived = (userId: string, entry: SQL, account: SQL, arrived: SQL): SQL => {
  const inPart = arrivedInPart(entry, sql`part`);
  return sql`exists (
    select 1 from transaction_leg part
    where part.user_id = ${userId}
      and part.transaction_id = ${entry}.id
      and part.account_id::text = ${account}
    group by part.account_id
    having sum(${inPart}) = ${arrived} or bool_or(${inPart} = ${arrived})
  )`;
};

export const partMoved = (userId: string, entry: SQL, { accountId, type, amount }: PartLine): SQL =>
  partArrived(
    userId,
    entry,
    sql`${accountId}::text`,
    sql`${type === "deposit" ? amount : `-${amount}`}::numeric`,
  );

/** Whether a split has any part on that account at all. */
export const hasPartOn = (userId: string, entry: SQL, account: SQL): SQL => sql`exists (
  select 1 from transaction_leg part
  where part.user_id = ${userId}
    and part.transaction_id = ${entry}.id
    and part.account_id::text = ${account}
    and part.amount <> 0
)`;

/**
 * What a split put on the statements of the other accounts it reached: each
 * part, and the sum of the parts where one account has several, because a bank
 * may print one line for both.
 *
 * As lines rather than as parts, so that whatever compares an entry with a
 * statement compares these the way it compares the entry itself.
 */
export function partLines(entry: {
  type: string;
  legs?: readonly (NamesAnAccount & { amount: string })[] | null | undefined;
}): PartLine[] {
  if (entry.type !== "deposit" && entry.type !== "withdrawal") return [];
  const arrived = new Map<string, ReturnType<typeof decimal>[]>();
  for (const { accountId, amount } of entry.legs ?? []) {
    if (!accountId) continue;
    const figure = entry.type === "withdrawal" ? decimal(amount) : decimal(amount).negated();
    arrived.set(accountId, [...(arrived.get(accountId) ?? []), figure]);
  }
  const lines = new Map<string, PartLine>();
  for (const [accountId, figures] of arrived) {
    const sum = figures.reduce((total, figure) => total.plus(figure), decimal("0"));
    for (const figure of [...figures, sum]) {
      if (figure.isZero()) continue;
      const line = {
        accountId,
        type: figure.isNegative() ? ("withdrawal" as const) : ("deposit" as const),
        amount: canonicalDecimal(figure.abs()),
      };
      lines.set(`${line.type}|${accountId}|${line.amount}`, line);
    }
  }
  return [...lines.values()];
}

export const arrivedBy = ({ type, amount }: Pick<PartLine, "type" | "amount">) =>
  type === "deposit" ? decimal(amount) : decimal(amount).negated();

/**
 * A part takes one line, and a line for all of an account's parts together
 * leaves room for no other: the same money would have gone in twice.
 *
 * `partHasItsLine` in `staged-sql.ts` is the same rule for a query, so that what
 * is offered is what a join takes.
 */
export function hasRoomForLine(
  split: { type: string; legs?: readonly (NamesAnAccount & { amount: string })[] | null },
  line: PartLine,
  taken: readonly Pick<PartLine, "type" | "amount">[],
) {
  const parts = (split.legs ?? [])
    .filter(({ accountId }) => accountId === line.accountId)
    .map(({ amount }) =>
      split.type === "withdrawal" ? decimal(amount) : decimal(amount).negated(),
    );
  const total = parts.reduce((sum, part) => sum.plus(part), decimal("0"));
  const lines = taken.map(arrivedBy);
  const count = (among: typeof parts, one: (typeof parts)[number]) =>
    among.filter((each) => each.eq(one)).length;
  const places = count(parts, arrivedBy(line));
  if (!places) return !lines.length;
  return (
    lines.length < parts.length &&
    count(lines, arrivedBy(line)) < places &&
    !lines.some((one) => one.eq(total) && !count(parts, one))
  );
}

/**
 * A transaction as the audit log should record it: the row and its legs.
 *
 * The legs carry the categories a split went to, and relabeling one writes no
 * posting and touches no column on the transaction. An audit entry built from
 * the row alone therefore has an identical before and after for exactly the
 * change somebody is most likely to want to look up later.
 *
 * A zeroed leg is left out for the same reason it is left out everywhere else:
 * it is how a leg is removed, and a list of them is what the entry now says.
 */
export function auditedTransaction(row: TransactionRow, legs: readonly TransactionLegRow[]) {
  const live = liveLegs(legs);
  // Without the origin (`auditedRow`), as every snapshot of an entry or a
  // staged row is.
  const serialized = auditedRow(row)!;
  if (!live.length) return serialized;
  return {
    ...serialized,
    legs: live.map((leg) => ({
      id: leg.id,
      categoryId: leg.categoryId,
      ...(leg.accountId ? { accountId: leg.accountId, externalId: leg.externalId } : {}),
      amount: canonicalDecimal(leg.amount),
      note: leg.note,
      tagIds: leg.tagIds,
      ordinal: leg.ordinal,
    })),
  };
}

/**
 * Every transaction's legs, in display order, for a batch of transactions.
 *
 * One query for a page of rows rather than one per row: a mass edit over a
 * whole filter would otherwise issue a lookup per transaction to find out that
 * almost none of them are splits. One per batch of a longer list, because a
 * merge asks about everything that names what it merges, and a statement takes
 * only so many parameters.
 */
export async function legsByTransaction(
  db: Database | DbTransaction,
  actor: Actor,
  transactionIds: readonly string[],
): Promise<Map<string, TransactionLegRow[]>> {
  const byTransaction = new Map<string, TransactionLegRow[]>();
  for (const chunk of chunksOf(transactionIds)) {
    const rows = await db
      .select()
      .from(transactionLegs)
      .where(
        and(
          eq(transactionLegs.userId, actor.userId),
          inArray(transactionLegs.transactionId, chunk),
        ),
      )
      .orderBy(transactionLegs.transactionId, transactionLegs.ordinal);
    for (const row of rows) {
      const legs = byTransaction.get(row.transactionId);
      if (legs) legs.push(row);
      else byTransaction.set(row.transactionId, [row]);
    }
  }
  return byTransaction;
}
