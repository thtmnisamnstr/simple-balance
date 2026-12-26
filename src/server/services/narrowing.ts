import { sql, type SQL } from "drizzle-orm";
import type { Actor } from "../../shared/domain.js";
import { notFound } from "./errors.js";
import type { Executor } from "./helpers.js";
import { idList } from "./report-sql.js";

export type Narrowing = {
  readonly accountIds?: readonly string[] | undefined;
  readonly tagIds?: readonly string[] | undefined;
};

export async function missingFrom(db: Executor, actor: Actor, asked: Narrowing) {
  const absent = async (ids: readonly string[] = [], here: SQL) => {
    if (!ids.length) return [];
    const found = await db.execute(sql`${here} and id in (${idList(ids)})`);
    const known = new Set(found.rows.map((row) => String(row.id)));
    return ids.filter((id) => !known.has(id));
  };
  return {
    accountIds: await absent(
      asked.accountIds,
      sql`select id from ledger_account where user_id = ${actor.userId} and system_kind is null`,
    ),
    tagIds: await absent(asked.tagIds, sql`select id from tag where user_id = ${actor.userId}`),
  };
}

/**
 * Refuses accounts and tags that are not here, rather than answering for the
 * rest. A figure missing one of the accounts it was asked for looks exactly
 * like one that is not.
 */
export async function assertHere(db: Executor, actor: Actor, asked: Narrowing) {
  const missing = await missingFrom(db, actor, asked);
  if (missing.accountIds.length) {
    throw notFound("Some of those accounts are not here. They may have been deleted.", { missing });
  }
  if (missing.tagIds.length) {
    throw notFound("Some of those tags are not here. They may have been deleted.", { missing });
  }
}
