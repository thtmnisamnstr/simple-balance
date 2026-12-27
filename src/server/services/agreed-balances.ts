import { sql, type SQL } from "drizzle-orm";
import type { Actor, TransactionDraft } from "../../shared/domain.js";
import { LEDGER_RAW_FIGURES } from "../../shared/ledger-file-import.js";
import { todayIn } from "../../shared/recurrence-dates.js";
import {
  type AccountDates,
  accountDatesIn,
  type AgreedAccount,
  agreedAccountsSentence,
  agreedBalanceChanges,
  agreedBalancesAmong,
  type AgreedBalance,
  agreedBalanceSentence,
  type CountedIn,
  type EntryCountedIn,
  type Movement,
  type ReconciliationKind,
} from "../../shared/reconciliation.js";
import type { DbTransaction } from "../db/client.js";
import type { postings } from "../db/schema.js";
import { canonicalDecimal, type Executor } from "./helpers.js";
import { getPreferences } from "./preferences.js";

/**
 * The balances somebody has agreed, and what a write does to one.
 *
 * Its own module, below the accounts and the transactions, because both ask it
 * and the reconciliation service calls them.
 */

export type AgreedState = {
  reconciledTo: AgreedBalance | null;
  balanceSetTo: AgreedBalance | null;
  unreconciledCount: number | null;
};

export const NEVER_AGREED: AgreedState = {
  reconciledTo: null,
  balanceSetTo: null,
  unreconciledCount: null,
};

/**
 * Whether a balance somebody set, `r`, had in it an entry `p` of its own day.
 *
 * It is what they saw at that moment, so money spent later the same day comes
 * after it. Told by the postings, which are only ever added and say when: an
 * entry was there if it moved this account, up to that day, by then.
 */
const wasThere = sql`(
  p.transaction_id is null
  or (
    p.transaction_id <> all(coalesce(r.later_entries, '{}'::uuid[]))
    and (
      r.noted_at is null
      or exists (
        select 1 from posting o
        where o.user_id = p.user_id and o.account_id = p.account_id
          and o.transaction_id = p.transaction_id
          and o.date <= r.statement_date and o.created_at <= r.noted_at
        group by o.transaction_id
        having sum(o.amount) <> 0
      )
    )
  )
)`;

/** Whether the statement `checked` counts the entry `p`: ticked on it, or on one before it. */
const isTicked = sql`exists (
  select 1 from reconciliation_entry e
  join reconciliation s on s.user_id = e.user_id and s.id = e.reconciliation_id
  where e.user_id = p.user_id and e.account_id = p.account_id
    and e.transaction_id = p.transaction_id
    and s.finished_at is not null and s.statement_date <= checked.statement_date
)`;

/**
 * The entries dated the very day a balance was set for that came after it was
 * set, and what each does to the account: the ones that balance does not count.
 */
export async function enteredAfterSet(executor: Executor, actor: Actor, accountId?: string) {
  const { rows } = await executor.execute<{
    record_id: string;
    account_id: string;
    transaction_id: string;
    amount: string;
  }>(sql`
    select r.id as record_id, p.account_id, p.transaction_id, sum(p.amount)::text as amount
    from reconciliation r
    join posting p
      on p.user_id = r.user_id and p.account_id = r.account_id and p.date = r.statement_date
    where r.user_id = ${actor.userId} and r.kind = 'stated'
      ${accountId === undefined ? sql`` : sql`and r.account_id = ${accountId}::uuid`}
      and p.transaction_id is not null and not ${wasThere}
    group by r.id, p.account_id, p.transaction_id
    having sum(p.amount) <> 0
  `);
  return rows;
}

const latestAgreed = (
  userId: string,
  { accountId, besides }: { accountId?: string; besides?: string } = {},
) => sql`
  select distinct on (r.account_id, r.kind)
    r.account_id, r.kind, r.statement_date, r.statement_balance, r.noted_at, r.later_entries
  from reconciliation r
  where r.user_id = ${userId} and r.finished_at is not null
    ${accountId === undefined ? sql`` : sql`and r.account_id = ${accountId}::uuid`}
    ${besides === undefined ? sql`` : sql`and r.id <> ${besides}::uuid`}
  order by r.account_id, r.kind, r.statement_date desc, r.finished_at desc, r.id
`;

type AgreedRow = {
  account_id: string;
  kind: ReconciliationKind;
  statement_date: string;
  statement_balance: string;
};

const agreedBalance = (row: AgreedRow): AgreedBalance => ({
  date: String(row.statement_date),
  balance: canonicalDecimal(String(row.statement_balance)),
});

const agreedField = { statement: "reconciledTo", stated: "balanceSetTo" } as const;

/**
 * What each account was last agreed at, and how many of its entries no finished
 * reconciliation has ticked.
 *
 * One question for the whole list. An account nobody has reconciled is not
 * counted at all: "2,000 entries are not reconciled" is no news to somebody who
 * never meant to. The ticked ones are left out before anything is added up,
 * because on an account that is kept up they are nearly all of it.
 */
export async function agreedStates(
  executor: Executor,
  actor: Actor,
  accountId?: string,
): Promise<ReadonlyMap<string, AgreedState>> {
  const latest = await executor.execute<AgreedRow>(latestAgreed(actor.userId, { accountId }));
  const states = new Map<string, AgreedState>();
  for (const row of latest.rows) {
    states.set(row.account_id, {
      ...(states.get(row.account_id) ?? NEVER_AGREED),
      [agreedField[row.kind]]: agreedBalance(row),
    });
  }
  const reconciled = [...states].flatMap(([id, state]) => (state.reconciledTo ? [id] : []));
  if (!reconciled.length) return states;
  const { timezone } = await getPreferences(actor, executor);
  const counted = await executor.execute<{ account_id: string; entries: number }>(sql`
    select open.account_id, count(*)::int as entries
    from (
      select p.account_id, p.transaction_id
      from posting p
      where p.user_id = ${actor.userId}
        and p.account_id = any(${sql.param(reconciled)}::uuid[])
        and p.transaction_id is not null
        and p.date <= ${todayIn(timezone)}::date
        and not exists (
          select 1
          from reconciliation_entry e
          join reconciliation r on r.user_id = e.user_id and r.id = e.reconciliation_id
          where e.user_id = p.user_id
            and e.account_id = p.account_id
            and e.transaction_id = p.transaction_id
            and r.finished_at is not null
        )
      group by p.account_id, p.transaction_id
      having sum(p.amount) <> 0
    ) open
    group by open.account_id
  `);
  const counts = new Map(counted.rows.map((row) => [row.account_id, row.entries]));
  for (const id of reconciled) {
    states.set(id, { ...states.get(id)!, unreconciledCount: counts.get(id) ?? 0 });
  }
  return states;
}

export async function agreedAccounts(
  tx: Executor,
  actor: Actor,
  besides?: string,
): Promise<AgreedAccount[]> {
  const { rows } = await tx.execute<AgreedRow & Pick<AgreedAccount, "name" | "type" | "currency">>(
    sql`
      select latest.*, a.name, a.type::text as type, a.currency
      from (${latestAgreed(actor.userId, { besides })}) latest
      join ledger_account a on a.user_id = ${actor.userId} and a.id = latest.account_id
      order by lower(a.name), a.id
    `,
  );
  const accounts = new Map<string, AgreedAccount>();
  for (const row of rows) {
    const { account_id: id, name, type, currency } = row;
    accounts.set(id, {
      ...(accounts.get(id) ?? { id, name, type, currency }),
      [agreedField[row.kind]]: agreedBalance(row),
    });
  }
  return [...accounts.values()];
}

/** The rows of `p`, each beside the statement and the set balance last agreed on its account. */
const besideAgreed = (actor: Actor, p: SQL, besides?: string) => sql`
  (${p}) p
  left join (${latestAgreed(actor.userId, { besides })}) checked
    on checked.account_id = p.account_id and checked.kind = 'statement'
  left join (${latestAgreed(actor.userId, { besides })}) r
    on r.account_id = p.account_id and r.kind = 'stated'
`;

const HAD_IT = sql`
  case when checked.account_id is not null then ${isTicked} end as statement,
  case when r.account_id is not null then ${wasThere} end as stated
`;

type HadIt = { statement: boolean | null; stated: boolean | null };

const saidOf = ({ statement, stated }: HadIt): CountedIn => ({
  ...(statement === null ? {} : { statement }),
  ...(stated === null ? {} : { stated }),
});

/**
 * What the balances last agreed had of each of these entries, on every account
 * it has been on. For whoever reads an entry, `besidesDay` leaves out what the
 * day it is on says by itself, which for nearly every entry is all of it.
 */
export async function countedInOf(
  executor: Executor,
  actor: Actor,
  transactionIds: readonly string[],
  { besides, besidesDay = false }: { besides?: string; besidesDay?: boolean } = {},
): Promise<ReadonlyMap<string, EntryCountedIn[]>> {
  const said = new Map<string, EntryCountedIn[]>();
  if (!transactionIds.length) return said;
  const moved = sql`
    select p.user_id, p.account_id, p.transaction_id, sum(p.amount) <> 0 as live
    from posting p
    where p.user_id = ${actor.userId}
      and p.transaction_id = any(${sql.param([...transactionIds])}::uuid[])
    group by p.user_id, p.account_id, p.transaction_id
  `;
  const { rows } = await executor.execute<
    HadIt & { id: string; account_id: string; after_statement: boolean; up_to_day: boolean }
  >(sql`
    select p.transaction_id as id, p.account_id, ${HAD_IT},
      t.date > checked.statement_date as after_statement,
      p.live and t.date <= r.statement_date as up_to_day
    from ${besideAgreed(actor, moved, besides)}
    join ledger_transaction t on t.user_id = p.user_id and t.id = p.transaction_id
    where checked.account_id is not null or r.account_id is not null
    order by p.transaction_id, p.account_id
  `);
  for (const { id, account_id: accountId, statement, stated, ...day } of rows) {
    const countedIn = saidOf({
      statement: besidesDay && !(statement && day.after_statement) ? null : statement,
      stated: besidesDay && stated === day.up_to_day ? null : stated,
    });
    if (!Object.keys(countedIn).length) continue;
    said.set(id, [...(said.get(id) ?? []), { accountId, ...countedIn }]);
  }
  return said;
}

const warned = (sentences: readonly string[]) =>
  sentences.length ? { warnings: [...sentences] } : {};

/**
 * What the postings a write has just added do to the balances somebody agreed.
 *
 * Asked of the postings, which are the difference the write made and nothing
 * else, so an edit that moved no money says nothing. Whether a balance had an
 * entry in it was settled when it was agreed, and no write since changes that,
 * so it is the same for what was taken out as for what was put in. `besides` is a
 * record the write was made to put right.
 */
export async function agreedBalanceWarnings(
  tx: DbTransaction,
  actor: Actor,
  added: readonly Pick<
    typeof postings.$inferInsert,
    "accountId" | "date" | "amount" | "transactionId"
  >[],
  besides?: string,
): Promise<{ warnings?: string[] }> {
  if (!added.length) return {};
  const accounts = await agreedAccounts(tx, actor, besides);
  if (!accounts.length) return {};
  const ids = [...new Set(added.flatMap(({ transactionId }) => transactionId ?? []))];
  const known = await countedInOf(tx, actor, ids, { besides });
  const movements = added.map(({ accountId, date, amount, transactionId }): Movement => ({
    accountId,
    date,
    amount: canonicalDecimal(amount),
    // An opening balance is of no entry, and is under every balance after it.
    countedIn: transactionId
      ? known.get(transactionId)?.find((one) => one.accountId === accountId)
      : { stated: true },
  }));
  return sentencesOf(agreedBalanceChanges(accounts, [], movements));
}

const sentencesOf = (changes: ReturnType<typeof agreedBalanceChanges>) =>
  warned(changes.map((changed) => agreedBalanceSentence(changed, LEDGER_RAW_FIGURES)));

export async function movementWarnings(
  tx: Executor,
  actor: Actor,
  before: readonly Movement[],
  after: readonly Movement[],
): Promise<{ warnings?: string[] }> {
  return sentencesOf(agreedBalanceChanges(await agreedAccounts(tx, actor), before, after));
}

/**
 * The accounts a set of entries moves money on, and the first and last day on
 * each. From the postings, so an entry that is void or that has moved off an
 * account is not on it, and one that moves three accounts is on all three. The
 * days of what only parts of splits did are kept apart, because they answer
 * differently to an edit that moves the entries to another account, and so are
 * the days of entries that a balance agreed there had in it.
 */
export async function accountDatesOf(
  executor: Executor,
  actor: Actor,
  transactionIds: readonly string[],
): Promise<AccountDates[]> {
  if (!transactionIds.length) return [];
  const moved = sql`
    select p.user_id, p.account_id, p.transaction_id, p.date, p.leg_id is not null as part
    from posting p
    join ledger_account a
      on a.user_id = p.user_id and a.id = p.account_id and a.system_kind is null
    where p.user_id = ${actor.userId}
      and p.transaction_id = any(${sql.param([...transactionIds])}::uuid[])
    group by p.user_id, p.account_id, p.transaction_id, p.date, p.leg_id is not null
    having sum(p.amount) <> 0
  `;
  const { rows } = await executor.execute<
    HadIt & { accountId: string; earliest: string; latest: string; part: boolean }
  >(sql`
    select one.account_id as "accountId",
      min(one.date)::text as earliest, max(one.date)::text as latest,
      one.part, one.statement, one.stated
    from (
      select p.account_id, p.date, p.part, ${HAD_IT}
      from ${besideAgreed(actor, moved)}
    ) one
    group by one.account_id, one.part, one.statement, one.stated
    order by one.account_id, one.part, one.statement, one.stated
  `);
  return rows.map(({ part, statement, stated, ...dates }) => {
    const countedIn = saidOf({ statement, stated });
    return {
      ...dates,
      ...(part ? { part } : {}),
      ...(Object.keys(countedIn).length ? { countedIn } : {}),
    };
  });
}

/** The same warning for many entries at once: ones in the books by id, or the drafts of new ones. */
export async function agreedAccountWarnings(
  tx: Executor,
  actor: Actor,
  entries: { ids: readonly string[] } | { drafts: readonly TransactionDraft[] },
  patch: Parameters<typeof agreedBalancesAmong>[2] = null,
): Promise<{ warnings?: string[] }> {
  const accounts = await agreedAccounts(tx, actor);
  if (!accounts.length) return {};
  const dates =
    "ids" in entries
      ? await accountDatesOf(tx, actor, entries.ids)
      : accountDatesIn(entries.drafts);
  const sentence = agreedAccountsSentence(
    agreedBalancesAmong(accounts, dates, patch),
    LEDGER_RAW_FIGURES,
  );
  return warned(sentence === null ? [] : [sentence]);
}
