import { sql } from "drizzle-orm";
import { unfiled } from "../../shared/category-suggestions.js";
import {
  type Actor,
  type CategoryKind,
  reversesEntry,
  type SuggestedCategory,
} from "../../shared/domain.js";
import { validationError } from "./errors.js";
import type { Executor } from "./helpers.js";
import { foldedPayee } from "./payee-sql.js";
import { getPreferences } from "./preferences.js";
import type { LedgerReferences } from "./transactions.js";

/**
 * How many of a payee's latest entries have to agree.
 *
 * Three, because one shop filed two ways is common and a habit is not settled by
 * its last entry. Fewer are enough where there are fewer: a payee filed once was
 * filed by somebody, and the next line from it is the case this is for.
 */
const RECENT_ENTRIES = 3;

/**
 * The category each waiting row's payee was last filed under, for the rows that
 * have none.
 *
 * Worked out when somebody looks and stored nowhere. So it is the same for a row
 * from a file, a schedule, an agent or a form; it follows the books as rows are
 * committed; and there is no list of rules for anybody to keep, or to work out
 * why one of them fired.
 *
 * Entries nobody filed are passed over rather than counted against it. A split is
 * counted against it: the last time was several categories, which is not one to
 * suggest. Entries that went the other way are not asked at all, since a refund
 * from a shop says nothing about what is bought there.
 */
export async function suggestCategories(
  executor: Executor,
  actor: Actor,
  rows: readonly { id: string; draft: unknown }[],
): Promise<Map<string, SuggestedCategory>> {
  const asked = new Map<string, { of: NonNullable<ReturnType<typeof unfiled>>; ids: string[] }>();
  for (const row of rows) {
    const of = unfiled(row.draft);
    if (!of) continue;
    // By the payee as it is spelled. Which spellings are one payee is the
    // database's to say below, and it folds a few letters otherwise than
    // JavaScript does.
    const key = `${of.type} ${of.payee}`;
    const same = asked.get(key);
    if (same) same.ids.push(row.id);
    else asked.set(key, { of, ids: [row.id] });
  }
  if (!asked.size || !(await getPreferences(actor, executor)).suggestCategories) return new Map();

  const questions = [...asked.values()];
  const { rows: recent } = await executor.execute<{
    question: number;
    category_id: string | null;
    name: string | null;
    kind: CategoryKind | null;
    archived: boolean;
  }>(sql`
    select asked.question::int as question, recent.category_id, category.name, category.kind,
      category.archived_at is not null as archived
    from unnest(
      ${sql.param(questions.map(({ of }) => of.payee))}::text[],
      ${sql.param(questions.map(({ of }) => of.type))}::text[]
    ) with ordinality as asked (payee, type, question)
    cross join lateral (
      select category_id
      from ledger_transaction
      where user_id = ${actor.userId}
        and ${foldedPayee(sql`payee`)} = ${foldedPayee(sql`asked.payee`)}
        and type::text = asked.type
        and deleted_at is null
        and (category_id is not null or leg_count > 0)
      order by date desc, created_at desc, id desc
      limit ${RECENT_ENTRIES}
    ) as recent
    left join category on category.user_id = ${actor.userId} and category.id = recent.category_id
  `);

  const suggested = new Map<string, SuggestedCategory>();
  for (const [index, { of, ids }] of questions.entries()) {
    const filed = recent.filter(({ question }) => question === index + 1);
    const [last] = filed;
    if (!last?.category_id || !last.name || !last.kind || last.archived) continue;
    if (filed.some(({ category_id }) => category_id !== last.category_id)) continue;
    if (reversesEntry(of.type, last.kind)) continue;
    const suggestion = { id: last.category_id, name: last.name, entryCount: filed.length };
    for (const id of ids) suggested.set(id, suggestion);
  }
  return suggested;
}

/**
 * A waiting row as the commit is to read it: under the suggestion somebody said
 * to use for it, if they did.
 *
 * Refused where it would do anything a suggestion never does, because what is
 * sent is a category and an id, and nothing says they came from here.
 */
export function filedAsSuggested(
  row: { id: string; draft: unknown },
  categoryId: string | undefined,
  references: LedgerReferences,
): unknown {
  if (!categoryId) return row.draft;
  const asked = unfiled(row.draft);
  if (!asked) {
    throw validationError(
      "A suggested category is only for a row with a payee and no category. Change this one in the queue instead.",
      { field: "suggestedCategories", id: row.id },
    );
  }
  const kind = references.categories.get(categoryId)?.kind;
  if (kind && reversesEntry(asked.type, kind)) {
    throw validationError(
      "That category would make this row a refund, so it was not used. Change the row in the queue if it is one.",
      { field: "suggestedCategories", id: row.id },
    );
  }
  return { ...(row.draft as Record<string, unknown>), categoryId };
}
