import { and, eq, inArray } from "drizzle-orm";
import type { Actor } from "../../shared/domain.js";
import type { Database, DbTransaction } from "../db/client.js";
import { transactionLegs, type TransactionLegRow, type TransactionRow } from "../db/schema.js";
import { auditedRow, canonicalDecimal, decimal } from "./helpers.js";

/**
 * A split's legs as they are read and as they are recorded. Here rather than in
 * `transactions.ts`, which imports the category service that a merge needs both
 * of these from.
 */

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
  const live = legs.filter((leg) => !decimal(leg.amount).isZero());
  // Without the origin (`auditedRow`), as every snapshot of an entry or a
  // staged row is.
  const serialized = auditedRow(row)!;
  if (!live.length) return serialized;
  return {
    ...serialized,
    legs: live.map((leg) => ({
      id: leg.id,
      categoryId: leg.categoryId,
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
 * almost none of them are splits.
 */
export async function legsByTransaction(
  db: Database | DbTransaction,
  actor: Actor,
  transactionIds: readonly string[],
): Promise<Map<string, TransactionLegRow[]>> {
  const byTransaction = new Map<string, TransactionLegRow[]>();
  if (!transactionIds.length) return byTransaction;
  const rows = await db
    .select()
    .from(transactionLegs)
    .where(
      and(
        eq(transactionLegs.userId, actor.userId),
        inArray(transactionLegs.transactionId, [...transactionIds]),
      ),
    )
    .orderBy(transactionLegs.transactionId, transactionLegs.ordinal);
  for (const row of rows) {
    const legs = byTransaction.get(row.transactionId);
    if (legs) legs.push(row);
    else byTransaction.set(row.transactionId, [row]);
  }
  return byTransaction;
}
