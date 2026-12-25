import { and, desc, eq, getTableColumns, inArray, or, sql } from "drizzle-orm";
import { auditListQuerySchema, type Actor } from "../../shared/domain.js";
import { getDb } from "../db/client.js";
import { auditEvents, oauthClient, stagedTransactions } from "../db/schema.js";
import {
  collectionFingerprint,
  cursorInstant,
  decodeCursor,
  encodeCursor,
  instantMarker,
} from "./cursor.js";

/**
 * One transaction's own entries, and those of every staged row it came from: an
 * agent's proposal is where most of them start, and a transfer joined from two
 * records has the row the other half went as.
 *
 * The rows are read first rather than in a subquery, so that both halves of the
 * OR are an equality `audit_user_entity_idx` can start at.
 */
async function ofTransaction(actor: Actor, id: string) {
  const rows = await getDb()
    .select({ id: stagedTransactions.id })
    .from(stagedTransactions)
    .where(
      and(
        eq(stagedTransactions.userId, actor.userId),
        eq(stagedTransactions.committedTransactionId, id),
      ),
    );
  const entry = and(eq(auditEvents.entityType, "transaction"), eq(auditEvents.entityId, id));
  if (!rows.length) return entry;
  return or(
    entry,
    and(
      eq(auditEvents.entityType, "staged_transaction"),
      inArray(
        auditEvents.entityId,
        rows.map((row) => row.id),
      ),
    ),
  );
}

export async function listAuditEvents(actor: Actor, input: unknown = {}) {
  // Parsed here rather than at each transport, which is where the bound used to
  // live twice: HTTP handed this a hand-read `Number(...)` that could be NaN and
  // the tool declared its own inline shape, so the clamp below was a second
  // defense for a value the other caller had already bounded.
  const options = auditListQuerySchema.parse(input);
  const limit = options.limit;
  const filters = collectionFingerprint(options);
  const cursor = options.cursor
    ? decodeCursor(options.cursor, { key: "created", direction: "desc", filters })
    : null;
  // Read for the refusal a marker that is not a date earns, and no further: the
  // comparison below takes the marker's own text, to the microsecond.
  if (cursor) cursorInstant(cursor);
  const rows = await getDb()
    .select({
      ...getTableColumns(auditEvents),
      // Looked up rather than kept on every entry, and still the name it had at
      // the time: a registration's name is written once and nothing here changes
      // it, and one that was ever approved is never deleted
      // (`tests/agent-names.test.ts`).
      clientName: oauthClient.name,
      // The instant to the microsecond, as the column holds it. Every event a
      // transaction writes takes its `now()`, one instant for the lot, and a
      // CSV import writes one per row; a marker written from a JavaScript date
      // kept only the millisecond, so the next page asked for rows earlier than
      // a moment the whole group was later than, and a page boundary inside an
      // import skipped the rest of it.
      cursorSort: instantMarker(auditEvents.createdAt),
    })
    .from(auditEvents)
    .leftJoin(oauthClient, eq(oauthClient.clientId, auditEvents.clientId))
    .where(
      and(
        eq(auditEvents.userId, actor.userId),
        options.clientId ? eq(auditEvents.clientId, options.clientId) : undefined,
        options.transactionId ? await ofTransaction(actor, options.transactionId) : undefined,
        // A row comparison, which `audit_user_created_idx` can start a scan
        // at. The OR it replaces read every newer row and discarded it, so the
        // hundredth page cost a hundred pages. A marker issued before this was
        // a millisecond date, which still reads as a timestamp here.
        cursor
          ? sql`(${auditEvents.createdAt}, ${auditEvents.id}) < (${cursor.sort}::timestamptz, ${cursor.id}::uuid)`
          : undefined,
      ),
    )
    .orderBy(desc(auditEvents.createdAt), desc(auditEvents.id))
    .limit(limit + 1);
  const hasMore = rows.length > limit;
  const page = rows.slice(0, limit);
  const items = page.map((row) => {
    const { cursorSort: _cursorSort, ...event } = row;
    return event;
  });
  return {
    items,
    nextCursor: hasMore
      ? encodeCursor({
          key: "created",
          direction: "desc",
          sort: page.at(-1)!.cursorSort,
          id: page.at(-1)!.id,
          filters,
        })
      : null,
  };
}
