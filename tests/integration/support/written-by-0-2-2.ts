import { sql } from "drizzle-orm";
import type { Actor } from "../../../src/shared/domain.js";
import { getDb } from "../../../src/server/db/client.js";
import { ensureSystemAccount, postClosingBalance } from "../../../src/server/services/accounts.js";

/**
 * Leaves an entry the way a 0.2.2 server leaves one it has written: edited, mass
 * edited or restored, which are one thing to its postings. It takes back all it
 * finds and posts the entry again by the rules it knows, on which every part and
 * every other half is income or spending, and appends the difference. It bumps
 * the version and touches no column it has not heard of, and it closes an
 * archived account it posted to.
 *
 * Seen of 0.2.2's own services run against this schema, and written out here
 * because the release is not in this repository to be run.
 */
export async function writtenBy022(
  actor: Actor,
  id: string,
  changed: { date?: string; sourceAccountId?: string } = {},
) {
  await getDb().transaction(async (tx) => {
    const { rows } = await tx.execute<{ type: string; currency: string }>(sql`
      update ledger_transaction set
        date = coalesce(${changed.date ?? null}::date, date),
        source_account_id = coalesce(${changed.sourceAccountId ?? null}::uuid, source_account_id),
        deleted_at = null, version = version + 1, updated_at = now()
      where user_id = ${actor.userId} and id = ${id}::uuid
      returning type::text, coalesce(source_currency, destination_currency) as currency
    `);
    const { type, currency } = rows[0]!;
    // The side it is on, which a refund keeps, and its direction's where it is
    // on neither.
    const { rows: held } = await tx.execute<{ kind: "income" | "expense" }>(sql`
      select a.system_kind::text as kind
      from posting p join ledger_account a on a.user_id = p.user_id and a.id = p.account_id
      where p.user_id = ${actor.userId} and p.transaction_id = ${id}::uuid
        and a.system_kind in ('income', 'expense')
      group by 1 order by sum(p.amount) = 0, max(p.created_at) desc
    `);
    const kind = held[0]?.kind ?? (type === "deposit" ? "income" : "expense");
    const side = await ensureSystemAccount(tx, actor, kind, currency);
    const { rows: posted } = await tx.execute<{ account_id: string }>(sql`
      with entry as (
        select t.*, coalesce(t.source_account_id, t.destination_account_id) as own,
          coalesce(-t.source_amount, t.destination_amount) as moved
        from ledger_transaction t where t.user_id = ${actor.userId} and t.id = ${id}::uuid
      ),
      parts as (
        select l.* from transaction_leg l join entry on l.transaction_id = entry.id
        where l.user_id = ${actor.userId} and l.amount <> 0
      ),
      slots as (
        select p.account_id, p.date, p.leg_id, -p.amount as amount
        from posting p where p.user_id = ${actor.userId} and p.transaction_id = ${id}::uuid
        union all select own, date, null, moved from entry
        union all select ${side.id}::uuid, date, null, -moved from entry
          where not exists (select 1 from parts)
        union all select ${side.id}::uuid, entry.date, parts.id, -sign(moved) * parts.amount
          from entry cross join parts
      )
      insert into posting (user_id, transaction_id, account_id, date, leg_id, amount, currency)
      select ${actor.userId}, ${id}::uuid, account_id, date, leg_id, sum(amount), ${currency}
      from slots group by account_id, date, leg_id having sum(amount) <> 0
      returning account_id
    `);
    const { rows: closed } = await tx.execute<{ id: string; currency: string; at: string }>(sql`
      select id, currency, archived_at::text as at from ledger_account
      where user_id = ${actor.userId} and archived_at is not null
    `);
    for (const account of closed) {
      if (!posted.some((row) => row.account_id === account.id)) continue;
      const archived = { ...account, archivedAt: new Date(account.at) };
      await postClosingBalance(tx, actor, archived, true);
    }
  });
}

/**
 * Takes the parts in accounts out of a split the way 0.2.2 does, whether what is
 * left is a split of the rest or an entry filed whole. It empties the part and
 * says nothing of the account it named, a column it has not heard of.
 */
export async function partsTakenOutBy022(actor: Actor, id: string, categoryId: string) {
  await getDb().execute(sql`
    update transaction_leg set amount = 0
    where user_id = ${actor.userId} and transaction_id = ${id}::uuid and account_id is not null
  `);
  await getDb().execute(sql`
    with live as (
      select count(*)::int as parts, sum(amount) as total from transaction_leg
      where user_id = ${actor.userId} and transaction_id = ${id}::uuid and amount <> 0
    )
    update ledger_transaction set
      leg_count = case when parts > 1 then parts else 0 end,
      category_id = case when parts > 1 then null else ${categoryId}::uuid end,
      source_amount = total
    from live where user_id = ${actor.userId} and id = ${id}::uuid
  `);
  await getDb().execute(sql`
    update transaction_leg set amount = 0
    where user_id = ${actor.userId} and transaction_id = ${id}::uuid
      and not exists (
        select 1 from ledger_transaction t
        where t.user_id = ${actor.userId} and t.id = ${id}::uuid and t.leg_count > 0
      )
  `);
  await writtenBy022(actor, id);
}
