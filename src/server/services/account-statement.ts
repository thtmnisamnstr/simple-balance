import { sql } from "drizzle-orm";
import { MAX_REGISTER_ENTRIES, dateRangeSchema, type Actor } from "../../shared/domain.js";
import { todayIn } from "../../shared/recurrence-dates.js";
import { getDb } from "../db/client.js";
import { notFound, validationError } from "./errors.js";
import { assertRangeInOrder, canonicalDecimal, decimal } from "./helpers.js";
import { getPreferences } from "./preferences.js";
import { arrivedInPart } from "./transaction-legs.js";

/** An account that parts of a split reached, and what they put there: less than nothing where it came from it. */
type PartAccount = { accountName: string; amount: string };

/**
 * One account between two days, as a bank would write it out.
 *
 * The register beside this lists every posting, which is what finds a mistake:
 * an entry put right twice is three lines there. Here it is one, netted per
 * entry and day, because a statement says what happened and not how it came to
 * be written down. An entry that was deleted nets to nothing and is not listed.
 *
 * Opening an account with a balance and archiving one are neither money in nor
 * money out: nobody was paid. They are figures of their own, so the statement
 * still adds up across a window that holds either. The opening comes before the
 * rest of its day, for the reason the register gives.
 *
 * A loan's statement holds the principal of a payment and says where it came
 * from. What the rest of that payment was for is on the statement of the account
 * that paid it, which names the loan beside the categories of the other parts.
 */
export async function getAccountStatement(
  actor: Actor,
  id: string,
  input: unknown,
  maxEntries: number = MAX_REGISTER_ENTRIES,
) {
  const range = dateRangeSchema.parse(input);
  assertRangeInOrder(range);
  const { timezone } = await getPreferences(actor);
  const today = todayIn(timezone);
  const requestedEnd = range.end ?? "9999-12-31";
  const asOf = requestedEnd < today ? requestedEnd : today;
  const start = range.start ?? "0001-01-01";

  const account = await getDb().execute(sql`
    select a.id, a.name, a.type::text as type, a.currency, a.archived_at
    from ledger_account a
    where a.id = ${id}::uuid
      and a.user_id = ${actor.userId}
      and a.system_kind is null
  `);
  const details = account.rows[0];
  if (!details) throw notFound("Account not found");

  const before = await getDb().execute(sql`
    select coalesce(sum(p.amount), 0)::text as opening
    from posting p
    where p.user_id = ${actor.userId}
      and p.account_id = ${id}::uuid
      and p.date < ${start}::date
      and p.date <= ${asOf}::date
  `);
  const openingBalance = canonicalDecimal(String(before.rows[0]?.opening ?? "0"));

  const isPart = sql`(
    e.source_account_id is distinct from ${id}::uuid
    and e.destination_account_id is distinct from ${id}::uuid
  )`;
  const found = await getDb().execute(sql`
    with lines as (
      select
        p.transaction_id,
        p.opening_account_id is not null as opens,
        p.closing_account_id is not null as closes,
        p.date,
        sum(p.amount) as amount,
        min(p.created_at) as written
      from posting p
      where p.user_id = ${actor.userId}
        and p.account_id = ${id}::uuid
        and p.date between ${start}::date and ${asOf}::date
      group by 1, 2, 3, 4
      having sum(p.amount) <> 0
    ),
    reached as (
      select
        one.transaction_id,
        jsonb_agg(
          jsonb_build_object('accountName', one.name, 'amount', one.arrived::text)
          order by one.position
        ) as parts
      from (
        select
          l.transaction_id,
          a.name,
          min(l.ordinal) as position,
          sum(${arrivedInPart(sql`t`, sql`l`)}) as arrived
        from transaction_leg l
        join ledger_transaction t on t.user_id = l.user_id and t.id = l.transaction_id
        join ledger_account a on a.user_id = l.user_id and a.id = l.account_id
        where l.user_id = ${actor.userId}
          and l.amount <> 0
          and l.transaction_id in (select transaction_id from lines)
        group by 1, 2
      ) one
      group by 1
    ),
    filed as (
      select one.transaction_id, array_agg(one.name order by one.position) as names
      from (
        select l.transaction_id, c.name, min(l.ordinal) as position
        from transaction_leg l
        join category c on c.user_id = l.user_id and c.id = l.category_id
        where l.user_id = ${actor.userId}
          and l.amount <> 0
          and l.transaction_id in (select transaction_id from lines)
        group by 1, 2
      ) one
      group by 1
    )
    select
      s.transaction_id,
      s.opens,
      s.closes,
      s.date::text as date,
      s.amount::text as amount,
      (sum(s.amount) over (
        order by s.date, not s.opens, s.written, s.transaction_id
        rows between unbounded preceding and current row
      ))::text as running,
      e.payee,
      e.description,
      other.name as other_account,
      e.adjustment and e.category_id is null and e.leg_count = 0 as adjusts,
      case when ${isPart} then null
        else coalesce(filed.names, case when c.name is not null then array[c.name] end)
      end as categories,
      case when not ${isPart} then reached.parts end as part_accounts,
      count(*) over ()::int as entry_count
    from lines s
    left join ledger_transaction e
      on e.user_id = ${actor.userId} and e.id = s.transaction_id
    left join ledger_account other
      on other.user_id = ${actor.userId}
      and other.id = case
        when ${isPart} then coalesce(e.source_account_id, e.destination_account_id)
        when e.source_account_id = ${id}::uuid then e.destination_account_id
        else e.source_account_id
      end
    left join category c
      on c.user_id = ${actor.userId} and c.id = e.category_id and e.leg_count = 0
    left join filed on filed.transaction_id = s.transaction_id
    left join reached on reached.transaction_id = s.transaction_id
    order by s.date, not s.opens, s.written, s.transaction_id
    limit ${maxEntries}
  `);
  const total = Number(found.rows[0]?.entry_count ?? 0);
  if (total > maxEntries) {
    throw validationError(
      `That range holds ${total} entries, and ${maxEntries} is the most a statement will list. Ask for a shorter range.`,
      { limit: maxEntries, entryCount: total },
    );
  }

  const entries = found.rows.map((row) => ({
    transactionId: row.transaction_id ? String(row.transaction_id) : null,
    origin: row.opens ? "opening" : row.closes ? "closing" : "transaction",
    date: String(row.date),
    payee: row.payee ? String(row.payee) : null,
    description: row.description ? String(row.description) : null,
    categories: ((row.categories as string[] | null) ?? []).map(String),
    otherAccount: row.other_account ? String(row.other_account) : null,
    ...(row.adjusts ? { adjustment: true } : {}),
    partAccounts: ((row.part_accounts as PartAccount[] | null) ?? []).map((part) => ({
      accountName: part.accountName,
      amount: canonicalDecimal(part.amount),
    })),
    amount: canonicalDecimal(String(row.amount)),
    balance: canonicalDecimal(decimal(openingBalance).plus(String(row.running))),
  }));
  const sum = (kept: (entry: (typeof entries)[number]) => boolean) =>
    canonicalDecimal(
      entries.filter(kept).reduce((sofar, entry) => sofar.plus(entry.amount), decimal("0")),
    );
  const moved = (inward: boolean) => (entry: (typeof entries)[number]) =>
    entry.origin === "transaction" && decimal(entry.amount).isPositive() === inward;

  return {
    accountId: String(details.id),
    accountName: String(details.name),
    type: String(details.type),
    currency: String(details.currency),
    archivedAt: details.archived_at ? new Date(String(details.archived_at)).toISOString() : null,
    range: { start: range.start ?? null, end: range.end ?? null },
    asOf,
    openingBalance,
    openedWith: sum((entry) => entry.origin === "opening"),
    moneyIn: sum(moved(true)),
    moneyOut: canonicalDecimal(decimal(sum(moved(false))).negated()),
    closedOut: sum((entry) => entry.origin === "closing"),
    closingBalance: entries.at(-1)?.balance ?? openingBalance,
    entries,
  };
}
