import { and, eq, sql, type SQL } from "drizzle-orm";
import type { Actor } from "../../shared/domain.js";
import { getDb, type DbTransaction, withTransaction } from "../db/client.js";
import { transactions } from "../db/schema.js";
import { log } from "../log.js";
import { ledgerWrites, postingRepairs } from "../metrics.js";
import {
  canonicalDecimal,
  countAfterCommit,
  lockAccountReferences,
  lockCategoryNamespace,
  lockPayeeNamespace,
  writeAudit,
} from "./helpers.js";
import { auditedTransaction, heldAccountIds, legsByTransaction } from "./transaction-legs.js";
import { repostAsStored } from "./transactions.js";

/**
 * How many entries one pass puts right. Each is a transaction of its own, so
 * this bounds how long a start waits and how long a tick runs, and nothing is
 * lost by it: a pass that was full is followed by another.
 */
const REPAIRS_PER_PASS = 200;

/**
 * How long an entry that was tried and not put right waits before it is tried
 * again. It would otherwise be first in every pass, and enough of them would be
 * the whole of every pass there is.
 */
const RETRY_AFTER_MS = 60 * 60 * 1000;

/** Which entries are waiting, and until when. In memory: a restart may try them again. */
const waiting = new Map<string, number>();

/** What somebody reads in their history, and an agent in `list_audit_events`. */
export const REPAIR_NOTE =
  "An older version of the server recorded part of this entry in the wrong place. Put right.";

/**
 * Live entries whose postings are not what they say.
 *
 * 0.2.2 may run beside this version while a deployment changes over, or again
 * after one goes back to it, and it has never heard of two things an entry can
 * say. It posts a part that is in an account to income or expense, and the other
 * half of a balance adjustment there too. Both happen in every write of it that
 * posts at all: an edit, a restore, a mass edit. The entry keeps what it says,
 * because 0.2.2 leaves alone a column it does not know, so the two can be told
 * apart from it for certain: nothing of theirs is left where they say it is.
 *
 * Asked of that and not of the amount or the day. 0.2.2 always takes back the
 * whole of what was there before it posts its own, whatever else it changed.
 *
 * The parts are worked out first and by themselves. Joined to the entries in one
 * step, PostgreSQL started from the entries and read every one there is, on
 * every pass, to find that none has a part; begun from the parts it reads their
 * own partial index, which is empty on most ledgers.
 *
 * Where one entry is asked about, its owner is named on every table and not only
 * on the two the rest are joined to, because Citus refuses the query otherwise.
 */
const misposted = (one?: { userId: string; id: string }) => {
  const owned = (owner: SQL) => (one ? sql`and ${owner} = ${one.userId}` : sql``);
  const only = (owner: SQL, entry: SQL) =>
    one ? sql`${owned(owner)} and ${entry} = ${one.id}::uuid` : sql``;
  return sql`
    with part as materialized (
      select l.user_id, l.transaction_id
      from transaction_leg l
      where l.account_id is not null and l.amount <> 0
        ${only(sql`l.user_id`, sql`l.transaction_id`)}
        and not exists (
          select 1 from posting p
          where p.user_id = l.user_id and p.leg_id = l.id and p.account_id = l.account_id
            ${owned(sql`p.user_id`)}
          having sum(p.amount) <> 0
        )
    )
    select t.user_id, t.id
    from part
    join ledger_transaction t on t.user_id = part.user_id and t.id = part.transaction_id
    where t.deleted_at is null ${owned(sql`t.user_id`)}
    union
    select t.user_id, t.id
    from ledger_transaction t
    where t.adjustment and t.category_id is null and t.deleted_at is null
      and t.type <> 'transfer'
      ${only(sql`t.user_id`, sql`t.id`)}
      and not exists (
        select 1 from transaction_leg l
        where l.user_id = t.user_id and l.transaction_id = t.id and l.amount <> 0
          ${owned(sql`l.user_id`)}
      )
      and not exists (
        select 1 from posting p
        join ledger_account a on a.user_id = p.user_id and a.id = p.account_id
        where p.user_id = t.user_id and p.transaction_id = t.id
          and a.system_kind = 'adjustment'
          ${owned(sql`p.user_id`)} ${owned(sql`a.user_id`)}
        having sum(p.amount) <> 0
      )
  `;
};

const isMisposted = async (tx: DbTransaction, actor: Actor, id: string) =>
  (await tx.execute(misposted({ userId: actor.userId, id }))).rows.length > 0;

async function readEntry(tx: DbTransaction, actor: Actor, id: string, lock = false) {
  const read = tx
    .select()
    .from(transactions)
    .where(and(eq(transactions.id, id), eq(transactions.userId, actor.userId)));
  const [row] = lock ? await read.for("update") : await read;
  if (!row) return null;
  return { row, legs: (await legsByTransaction(tx, actor, [id])).get(id) ?? [] };
}

/**
 * Puts one entry right, in a transaction and under the locks every other write
 * to it takes, in their order: its accounts, the categories, the payees, and the
 * row last. It is asked again under them whether anything is wrong, because
 * another replica or the person themselves may have put it right meanwhile, and
 * one that moved to other accounts since is left for a later pass.
 *
 * Its version stays what it was. Nothing it says has changed, so a form
 * somebody has open on it is as current as it was, and a mass edit describing it
 * by id and version describes the same entry. The row's lock is what keeps an
 * edit made at the same moment apart from this.
 */
async function putRight(actor: Actor, id: string): Promise<boolean> {
  return withTransaction(undefined, async (tx) => {
    const seen = await readEntry(tx, actor, id);
    if (!seen) return false;
    const accountIds = heldAccountIds(seen.row, seen.legs);
    await lockAccountReferences(tx, actor, accountIds);
    await lockCategoryNamespace(tx, actor);
    await lockPayeeNamespace(tx, actor);
    const entry = await readEntry(tx, actor, id, true);
    if (!entry || !(await isMisposted(tx, actor, id))) return false;
    if (heldAccountIds(entry.row, entry.legs).some((held) => !accountIds.includes(held))) {
      return false;
    }
    const added = await repostAsStored(tx, actor, entry.row, entry.legs);
    if (!added.length) return false;
    const entrySays = auditedTransaction(entry.row, entry.legs);
    await writeAudit(tx, actor, {
      entityType: "transaction",
      entityId: id,
      operation: "repair",
      before: entrySays,
      // The entry is the same before and after, so what was posted is said.
      after: {
        ...entrySays,
        note: REPAIR_NOTE,
        posted: added.map(({ accountId, date, amount, currency }) => ({
          accountId,
          date,
          amount: canonicalDecimal(amount),
          currency,
        })),
      },
    });
    return true;
  });
}

export type RepairSummary = { repaired: number; failed: number; capped: boolean };

/**
 * One pass over every ledger, putting right what 0.2.2 posted in the wrong place.
 *
 * Run as the API starts, and then on every tick of the scheduler, because a
 * start is too early to be the end of it: a new replica is up before the last
 * old one stops, and what that one still writes is found by the next tick. A
 * deployment with the scheduler off everywhere gets the pass at each start of
 * the API and no other, so what an old replica wrote after the last start waits
 * for the next. One whose API has it off beside a scheduler process gets both.
 *
 * It costs two partial indexes and a lookup for each entry they hold, and next
 * to nothing on a ledger with neither kind. It can go once no supported upgrade
 * starts from 0.2.2.
 */
export async function repairMispostedEntries(
  stopped: () => boolean = () => false,
  atMost: number = REPAIRS_PER_PASS,
): Promise<RepairSummary> {
  for (const [id, until] of waiting) if (until <= Date.now()) waiting.delete(id);
  const { rows } = await getDb().execute<{ user_id: string; id: string }>(
    sql`${misposted()} order by user_id, id limit ${atMost + waiting.size}`,
  );
  const due = rows.filter(({ id }) => !waiting.has(id)).slice(0, atMost);
  let repaired = 0;
  let failed = 0;
  for (const { user_id: userId, id } of due) {
    if (stopped()) break;
    try {
      if (await putRight({ userId, source: "schedule" }, id)) repaired += 1;
      else waiting.set(id, Date.now() + RETRY_AFTER_MS);
    } catch (error) {
      failed += 1;
      waiting.set(id, Date.now() + RETRY_AFTER_MS);
      log.failure(
        `Could not put entry ${id} right after an older version of the server recorded part of ` +
          "it in the wrong place. A balance and a report may be out by that part until it is " +
          "edited",
        error,
      );
    }
  }
  countAfterCommit(undefined, () => {
    ledgerWrites.inc({ operation: "repair" }, repaired);
    postingRepairs.inc({ outcome: "repaired" }, repaired);
    postingRepairs.inc({ outcome: "failed" }, failed);
  });
  return { repaired, failed, capped: due.length === atMost };
}
