import { sql } from "drizzle-orm";
import {
  MAX_REGISTER_ENTRIES,
  reportEntriesQuerySchema,
  type Actor,
  type FlowReportName,
} from "../../shared/domain.js";
import { getDb } from "../db/client.js";
import { validationError } from "./errors.js";
import { canonicalDecimal } from "./helpers.js";
import { assertHere } from "./narrowing.js";
import { flowPostings, flowRow, withClause } from "./report-sql.js";
import { daysAsked } from "./reports.js";

/**
 * One row of a report as the filter that finds it, or a refusal where the row
 * belongs to another report. Answering with nothing would say the figure has
 * nothing behind it.
 */
function rowFilter(report: FlowReportName, key: string | undefined, subject: { id: unknown }) {
  if (!key) return sql.empty();
  const [kind, named] = key.split(":") as [string, string | undefined];
  const ofKind = sql`and a.system_kind::text = ${kind}`;
  if (named === undefined) return ofKind;
  const unfiled = flowRow(report, kind, { id: null, name: null }).key;
  // An id, or the word for having none, which the schema has held it to.
  const isId = named.includes("-");
  if (report === "income-expense" || (!isId && key !== unfiled)) {
    throw validationError("That row is not on this report. Use a key the report itself returned.", {
      report,
      row: key,
    });
  }
  return key === unfiled
    ? sql`${ofKind} and ${subject.id} is null`
    : sql`${ofKind} and ${subject.id} = ${named}::uuid`;
}

/**
 * The entries behind a figure on a report of income and spending.
 *
 * Read from the same postings by the same rule as the figure, and netted per
 * entry and part, so an entry corrected three times is one line at what it says
 * now and the lines add up to the figure exactly. An entry whose date was
 * changed has nothing left on the old day, and one that was deleted has nothing
 * left at all.
 */
export async function getReportEntries(
  actor: Actor,
  input: unknown,
  includeArchived = false,
  maxEntries: number = MAX_REGISTER_ENTRIES,
) {
  const query = reportEntriesQuerySchema.parse(input);
  const { start, asOf } = await daysAsked(actor, query);
  await assertHere(getDb(), actor, query);
  const flow = flowPostings(query.report, {
    userId: actor.userId,
    start,
    asOf,
    includeArchived,
    ...(query.accountIds ? { accountIds: query.accountIds } : {}),
    ...(query.tagIds ? { tagIds: query.tagIds } : {}),
  });
  const shares = sql`
    select
      p.transaction_id,
      p.leg_id,
      p.date,
      p.currency,
      ${flow.kind} as kind,
      ${flow.subject.id} as subject_id,
      ${flow.subject.name} as subject_name,
      ${flow.value} as value,
      min(p.created_at) as written
    ${flow.from}
      ${rowFilter(query.report, query.row, flow.subject)}
      ${query.currency ? sql`and p.currency = ${query.currency}` : sql.empty()}
    group by p.transaction_id, p.leg_id, p.date, p.currency, a.system_kind, 6, 7
    having sum(p.amount) <> 0
  `;
  const found =
    start > asOf
      ? []
      : (
          await getDb().execute(sql`
            ${withClause(...flow.ctes, sql`shares as (${shares})`)}
            select
              s.transaction_id,
              s.leg_id,
              s.date::text as date,
              s.currency,
              s.kind,
              s.subject_id,
              s.subject_name,
              s.value::text as value,
              e.payee,
              coalesce(part.note, e.description) as description,
              held.id as account_id,
              held.name as account_name,
              count(*) over ()::int as entry_count
            from shares s
            join ledger_transaction e
              on e.user_id = ${actor.userId} and e.id = s.transaction_id
            left join transaction_leg part
              on part.user_id = ${actor.userId} and part.id = s.leg_id
            join ledger_account held
              on held.user_id = ${actor.userId}
              and held.id = coalesce(e.source_account_id, e.destination_account_id)
            order by s.date, s.written, s.transaction_id, part.ordinal, s.kind, lower(s.subject_name)
            limit ${maxEntries}
          `)
        ).rows;
  const total = Number(found[0]?.entry_count ?? 0);
  if (total > maxEntries) {
    throw validationError(
      `There are ${total} entries behind that, and ${maxEntries} is the most that will be listed. Ask for a shorter range or for one row of the report.`,
      { limit: maxEntries, entryCount: total },
    );
  }
  return {
    report: query.report,
    range: { start: query.start ?? null, end: query.end ?? null },
    asOf,
    includesArchived: includeArchived,
    entries: found.map((row) => {
      const on = flowRow(query.report, String(row.kind), {
        id: row.subject_id,
        name: row.subject_name,
      });
      return {
        transactionId: String(row.transaction_id),
        legId: row.leg_id ? String(row.leg_id) : null,
        date: String(row.date),
        payee: String(row.payee),
        description: row.description ? String(row.description) : null,
        accountId: String(row.account_id),
        accountName: String(row.account_name),
        row: on.key,
        rowLabel: on.label,
        currency: String(row.currency),
        amount: canonicalDecimal(String(row.value)),
      };
    }),
  };
}
