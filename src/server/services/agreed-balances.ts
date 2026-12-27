import { sql } from "drizzle-orm";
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

const latestAgreed = (
  userId: string,
  { accountId, besides }: { accountId?: string; besides?: string } = {},
) => sql`
  select distinct on (r.account_id, r.kind)
    r.account_id, r.kind, r.statement_date, r.statement_balance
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

const warned = (sentences: readonly string[]) =>
  sentences.length ? { warnings: [...sentences] } : {};

/**
 * What the postings a write has just added do to the balances somebody agreed.
 *
 * Asked of the postings, which are the difference the write made and nothing
 * else, so an edit that moved no money says nothing. `besides` is a record the
 * write was made to put right.
 */
export async function agreedBalanceWarnings(
  tx: DbTransaction,
  actor: Actor,
  added: readonly Pick<typeof postings.$inferInsert, "accountId" | "date" | "amount">[],
  besides?: string,
): Promise<{ warnings?: string[] }> {
  if (!added.length) return {};
  const movements = added.map(({ accountId, date, amount }): Movement => ({
    accountId,
    date,
    amount: canonicalDecimal(amount),
  }));
  return movementWarnings(tx, actor, [], movements, besides);
}

export async function movementWarnings(
  tx: Executor,
  actor: Actor,
  before: readonly Movement[],
  after: readonly Movement[],
  besides?: string,
): Promise<{ warnings?: string[] }> {
  return warned(
    agreedBalanceChanges(await agreedAccounts(tx, actor, besides), before, after).map((changed) =>
      agreedBalanceSentence(changed, LEDGER_RAW_FIGURES),
    ),
  );
}

/**
 * The accounts a set of entries moves money on, and the first and last day on
 * each. From the postings, so an entry that is void or that has moved off an
 * account is not on it, and one that moves three accounts is on all three. The
 * days of what only parts of splits did are kept apart, because they answer
 * differently to an edit that moves the entries to another account.
 */
export async function accountDatesOf(
  executor: Executor,
  actor: Actor,
  transactionIds: readonly string[],
): Promise<AccountDates[]> {
  if (!transactionIds.length) return [];
  const { rows } = await executor.execute<Required<AccountDates>>(sql`
    select moved.account_id as "accountId",
      min(moved.date)::text as earliest, max(moved.date)::text as latest, moved.part
    from (
      select p.account_id, p.transaction_id, p.date, p.leg_id is not null as part
      from posting p
      where p.user_id = ${actor.userId}
        and p.transaction_id = any(${sql.param([...transactionIds])}::uuid[])
      group by p.account_id, p.transaction_id, p.date, p.leg_id is not null
      having sum(p.amount) <> 0
    ) moved
    join ledger_account a
      on a.user_id = ${actor.userId} and a.id = moved.account_id and a.system_kind is null
    group by moved.account_id, moved.part
    order by moved.account_id, moved.part
  `);
  return rows.map(({ part, ...dates }) => (part ? { ...dates, part } : dates));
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
