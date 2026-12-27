import { and, eq, inArray, isNotNull, isNull, ne, or, sql } from "drizzle-orm";
import type { PgColumn } from "drizzle-orm/pg-core";
import type { Decimal } from "decimal.js";
import {
  accountAllowance,
  accountInUseRefusal,
  accountsToMarkActive,
  activeAccountChange,
  activeAccountsSchema,
  type Actor,
  type Entitlement,
  type FreezableAccount,
  frozenAccountIds,
  ARCHIVED_ACCOUNT_DELETE_REFUSAL,
  frozenAccountRefusal,
  frozenWayBack,
  type FrozenWayBack,
  frozenNames,
  type FrozenLeaveOut,
  restoreAllowance,
} from "../../shared/domain.js";
import {
  accountCreateSchema,
  accountUpdateSchema,
  dateRangeSchema,
  isoDateSchema,
  presentBalance,
  type AccountType,
  type InterestCompounding,
  LOAN_TERMS_REFUSAL,
  type SystemAccountKind,
} from "../../shared/domain.js";
import { getDb, type DbTransaction, withTransaction } from "../db/client.js";
import {
  ledgerAccounts,
  postings,
  recurrences,
  stagedTransactions,
  transactionTemplates,
  transactions,
} from "../db/schema.js";
import {
  agreedBalanceWarnings,
  type AgreedState,
  agreedStates,
  NEVER_AGREED,
} from "./agreed-balances.js";
import { conflict, notFound, staleVersion, validationError, duplicate } from "./errors.js";
import {
  assertRangeInOrder,
  canonicalDecimal,
  decimal,
  type Executor,
  lockAccountNamespace,
  lockAccountReferences,
  patchChangesNothing,
  serializeRow,
  writeAudit,
  writeAuditMany,
} from "./helpers.js";
import { normalizeHumanName } from "../../shared/names.js";
import { getPreferences } from "./preferences.js";
import { getEntitlement } from "./billing.js";
import { calendarDayIn, todayIn } from "../../shared/recurrence-dates.js";
import { draftHasPartIn } from "./staged-sql.js";
import { entriesWithPartsIn } from "./transaction-legs.js";
import { log } from "../log.js";

function stagedAccountReference(accountId: string) {
  return sql`(
    ${stagedTransactions.draft} ->> 'fromAccountId' = ${accountId}
    or ${stagedTransactions.draft} ->> 'toAccountId' = ${accountId}
    or ${draftHasPartIn(stagedTransactions.draft, [accountId])}
  )`;
}

async function activeStagedAccountReferenceCount(
  tx: DbTransaction,
  actor: Actor,
  accountId: string,
) {
  const [{ count }] = await tx
    .select({ count: sql<number>`count(*)::int` })
    .from(stagedTransactions)
    .where(
      and(
        eq(stagedTransactions.userId, actor.userId),
        eq(stagedTransactions.status, "staged"),
        stagedAccountReference(accountId),
      ),
    );
  return count;
}

/**
 * What somebody said about a loan, held to the account it is on.
 *
 * Said of another kind of account it is refused rather than kept where nothing
 * would show it, and an account that stops being a loan drops what it had: kept,
 * a rate nobody can see would come back with the type.
 */
function loanTermsFor(
  type: string,
  said: {
    interestRate?: string | null | undefined;
    loanPayment?: string | null | undefined;
    loanPaymentExtras?: string | null | undefined;
    interestCompounding?: string | undefined;
  },
) {
  if (type === "loan") return {};
  const field =
    LOAN_FIGURES.find((name) => said[name] !== null && said[name] !== undefined) ??
    (said.interestCompounding === "twice_yearly" ? "interestCompounding" : undefined);
  if (field) {
    throw validationError(LOAN_TERMS_REFUSAL, [{ path: [field], message: LOAN_TERMS_REFUSAL }]);
  }
  return NO_LOAN_TERMS;
}

const LOAN_FIGURES = ["interestRate", "loanPayment", "loanPaymentExtras"] as const;
const MONEY_COLUMNS = ["openingBalance", ...LOAN_FIGURES];

const NO_LOAN_TERMS = {
  interestRate: null,
  loanPayment: null,
  loanPaymentExtras: null,
  interestCompounding: "monthly" as const,
};

const CURRENCY_IN_USE_REFUSAL = "Currency cannot change after the account is in use.";

const systemAccountNames: Record<SystemAccountKind, string> = {
  income: "Income",
  expense: "Expenses",
  exchange: "Currency Exchange",
  equity: "Opening Balances",
  adjustment: "Balance Adjustments",
};

/**
 * The counter-accounts a transaction settles against, found once per
 * transaction rather than once per row.
 *
 * There is one of each kind per currency and nothing inside a transaction can
 * remove one, so the second lookup can only return what the first did. On a
 * CSV import that repeated select ran for every row staged.
 */
const systemAccountsByTx = new WeakMap<object, Map<string, typeof ledgerAccounts.$inferSelect>>();

const systemAccountKey = (actor: Actor, kind: SystemAccountKind, currency: string) =>
  `${actor.userId}|${kind}|${currency}`;

function systemAccountsFor(tx: DbTransaction) {
  const known = systemAccountsByTx.get(tx) ?? new Map<string, typeof ledgerAccounts.$inferSelect>();
  systemAccountsByTx.set(tx, known);
  return known;
}

export async function ensureSystemAccount(
  tx: DbTransaction,
  actor: Actor,
  kind: SystemAccountKind,
  currency: string,
) {
  const cacheKey = systemAccountKey(actor, kind, currency);
  const cache = systemAccountsFor(tx);
  const cached = cache.get(cacheKey);
  if (cached) return cached;

  const found = await ensureSystemAccountUncached(tx, actor, kind, currency);
  cache.set(cacheKey, found);
  return found;
}

/**
 * The counter-account if it already exists, without opening one.
 *
 * For a caller that is only checking whether a draft would balance. Validating a
 * staged row went through the create-if-missing path, so proposing a
 * transaction — the one thing a stage-only token is supposed to be able to do
 * without touching the books — inserted a ledger account and put a new zero row
 * in the trial balance.
 */
export async function findSystemAccount(
  tx: DbTransaction,
  actor: Actor,
  kind: SystemAccountKind,
  currency: string,
) {
  const cacheKey = systemAccountKey(actor, kind, currency);
  const cache = systemAccountsFor(tx);
  const cached = cache.get(cacheKey);
  if (cached) return cached;
  const [existing] = await tx
    .select()
    .from(ledgerAccounts)
    .where(
      and(
        eq(ledgerAccounts.userId, actor.userId),
        eq(ledgerAccounts.systemKind, kind),
        eq(ledgerAccounts.currency, currency),
      ),
    )
    .limit(1);
  // One that is not there yet is not kept: opening it is what comes next.
  if (existing) cache.set(cacheKey, existing);
  return existing ?? null;
}

/**
 * Find or create the server-owned counter-account that balances the other side
 * of an entry. One exists per kind and currency, so every currency settles to
 * zero on its own. Creation is a conflict-tolerant insert because two
 * concurrent first-ever transactions in the same currency would otherwise race.
 */
async function ensureSystemAccountUncached(
  tx: DbTransaction,
  actor: Actor,
  kind: SystemAccountKind,
  currency: string,
) {
  const existing = await tx
    .select()
    .from(ledgerAccounts)
    .where(
      and(
        eq(ledgerAccounts.userId, actor.userId),
        eq(ledgerAccounts.systemKind, kind),
        eq(ledgerAccounts.currency, currency),
      ),
    )
    .limit(1);
  if (existing[0]) return existing[0];

  await tx
    .insert(ledgerAccounts)
    .values({
      userId: actor.userId,
      name: `${systemAccountNames[kind]} (${currency})`,
      type: "system",
      systemKind: kind,
      currency,
      openingDate: "1970-01-01",
      openingBalance: "0",
    })
    .onConflictDoNothing();

  const [created] = await tx
    .select()
    .from(ledgerAccounts)
    .where(
      and(
        eq(ledgerAccounts.userId, actor.userId),
        eq(ledgerAccounts.systemKind, kind),
        eq(ledgerAccounts.currency, currency),
      ),
    )
    .limit(1);
  if (!created) {
    throw validationError(`Could not open the ${kind} account for ${currency}`);
  }
  return created;
}

/**
 * Record where an account started in the ledger itself, against the Opening
 * Balances equity account. Without this the starting position would sit outside
 * the books and the ledger as a whole would not sum to zero.
 *
 * The pair carries no transaction, because an opening balance is where an
 * account began rather than something that happened. Both halves name the
 * account they open, so correcting the opening date moves the equity side along
 * with the account side instead of stranding it on the old day.
 *
 * Like every other correction this appends the difference rather than editing
 * what is already posted, and writes nothing when nothing changed. What it
 * wrote is handed back, for what that does to a balance somebody agreed.
 */
async function postOpeningBalance(
  tx: DbTransaction,
  actor: Actor,
  account: {
    id: string;
    currency: string;
    openingBalance: string;
    openingDate: string;
  },
) {
  const equity = await ensureSystemAccount(tx, actor, "equity", account.currency);
  const existing = await tx
    .select()
    .from(postings)
    .where(and(eq(postings.userId, actor.userId), eq(postings.openingAccountId, account.id)));

  const opening = decimal(account.openingBalance);
  const desired = opening.isZero()
    ? []
    : [
        { accountId: account.id, date: account.openingDate, amount: opening },
        {
          accountId: equity.id,
          date: account.openingDate,
          amount: opening.negated(),
        },
      ];

  const net = new Map<string, { accountId: string; date: string; amount: Decimal }>();
  const add = (accountId: string, date: string, amount: Decimal) => {
    const key = `${accountId}|${date}`;
    const slot = net.get(key);
    if (slot) slot.amount = slot.amount.plus(amount);
    else net.set(key, { accountId, date, amount });
  };
  for (const row of existing) add(row.accountId, row.date, decimal(row.amount).negated());
  for (const row of desired) add(row.accountId, row.date, row.amount);

  const rows = [...net.values()]
    .filter((slot) => !slot.amount.isZero())
    .map((slot) => ({
      userId: actor.userId,
      transactionId: null,
      openingAccountId: account.id,
      closingAccountId: null,
      accountId: slot.accountId,
      date: slot.date,
      amount: canonicalDecimal(slot.amount),
      currency: account.currency,
    }));
  if (rows.length) await tx.insert(postings).values(rows);
  return rows;
}

/**
 * Re-close every account that was archived under the old single-entry rule.
 *
 * The date-bucketed close is not self-healing: an account archived before it
 * shipped keeps its one mis-dated pair until something happens to repost into
 * it, and nothing in the archived-account screen does. A person upgrading would
 * go on seeing the same short headline total with nothing saying why.
 *
 * Idempotent, because `postClosingBalance` only ever appends the difference per
 * account and date: over an account that is already right it writes nothing.
 * That is what makes running it on every startup safe rather than a one-shot
 * that has to be remembered.
 */
export async function reconcileArchivedAccountClosings() {
  const archived = await getDb()
    .select({
      id: ledgerAccounts.id,
      userId: ledgerAccounts.userId,
      currency: ledgerAccounts.currency,
      archivedAt: ledgerAccounts.archivedAt,
    })
    .from(ledgerAccounts)
    .where(and(isNotNull(ledgerAccounts.archivedAt), isNull(ledgerAccounts.systemKind)));
  let repaired = 0;
  for (const account of archived) {
    const actor: Actor = { userId: account.userId, source: "web" };
    try {
      // One transaction each. A single one across every tenant would hold every
      // account's lock at once, and one unreadable row would roll the repair
      // back for everybody else.
      const written = await withTransaction(undefined, async (tx) => {
        // The same lock every other write to this account takes. Without it a
        // second replica booting, or somebody pressing Restore while this runs,
        // reads the same state and posts the close twice.
        await lockAccountReferences(tx, actor, [account.id]);
        // Re-read under the lock: the row may have been restored since the list
        // was taken, and closing a live account would take its balance away.
        const [current] = await tx
          .select()
          .from(ledgerAccounts)
          .where(
            and(
              eq(ledgerAccounts.id, account.id),
              eq(ledgerAccounts.userId, account.userId),
              isNotNull(ledgerAccounts.archivedAt),
            ),
          )
          .limit(1);
        if (!current) return false;
        return postClosingBalance(tx, actor, current, true);
      });
      if (written) repaired += 1;
    } catch (error) {
      // One tenant's stored timezone can be a string PostgreSQL will not accept
      // even though Intl did, and this runs before the server starts serving.
      // Letting that reach the caller takes the whole deployment down, for
      // everybody, on every boot.
      // Through log.failure, never whole: the failing insert's bound
      // parameters are this person's balances, and this loop writes into the
      // startup log of a container an operator reads.
      log.failure(
        `Could not re-close archived account ${account.id}. Its balance may be ` +
          "missing from that person's totals until it is archived again.",
        error,
      );
    }
  }
  return repaired;
}

/**
 * Close an account out to equity so it ends at zero, and put it back when the
 * account is reopened.
 *
 * Archiving used to hide an account that still held money. The dashboard then
 * left it out of the balance while the cash-flow and category figures beside it
 * still counted its activity, so the headline total was short by whatever the
 * account held and nothing on the page said so. Deleting is refused for any
 * account with history, which made archiving the only way to retire one, so the
 * ungated path was also the mandatory one.
 *
 * So archiving now records what an opening balance records, in reverse: the
 * remaining balance is posted out of the account and into the same Opening
 * Balances equity account it came from. The money leaves the books the way it
 * entered them, and the ledger still sums to zero.
 *
 * One entry cannot say this. A single pair dated the last posting leaves the
 * account holding money on every day between the archive and that date, while
 * the dashboard has already stopped counting it: the headline total silently
 * drops by whatever was in there. So the close is bucketed by date. Everything
 * dated on or before the archive day collapses onto the archive day, and each
 * later posting gets a mirroring pair on its own day. The account then reads
 * zero as of every date from the archive onward, and the equity side receives
 * the money on the same days.
 *
 * The archive day is the anchor rather than today, because this function re-runs
 * whenever a transaction touching an archived account is reposted. With today as
 * the anchor each re-run would move the collapsed entry onto a new day and
 * reopen the same hole for every date in between.
 *
 * A balance as of a day before the archive is unaffected, because the money
 * really was there then.
 *
 * Reopening appends the reversal rather than deleting the pairs, which is the
 * same rule every other correction in this ledger follows.
 */
export async function postClosingBalance(
  tx: DbTransaction,
  actor: Actor,
  account: { id: string; currency: string; archivedAt: Date | null },
  archived: boolean,
) {
  const existing = await tx
    .select()
    .from(postings)
    .where(and(eq(postings.userId, actor.userId), eq(postings.closingAccountId, account.id)));

  // What the account holds, by the date it holds it on, so the close can mirror
  // it day for day. A closing pair already posted is left out of the sum rather
  // than making the account look like it needs closing twice.
  //
  // The anchor is the archive day where this person lives, worked out in one
  // place rather than asked of PostgreSQL, which reads an offset-form timezone
  // with the opposite sign convention. It has to stay the archive day and not
  // today, or this reconcile re-dates every old closing on the first boot of
  // each new day.
  const desired: { accountId: string; date: string; amount: Decimal }[] = [];
  if (archived) {
    const { timezone } = await getPreferences(actor, tx);
    const anchorDay = calendarDayIn(account.archivedAt ?? new Date(), timezone);
    const measured = await tx.execute(sql`
      select
        greatest(p.date, ${anchorDay}::date)::text as date,
        sum(p.amount)::text as amount
      from posting p
      where p.user_id = ${actor.userId}
        and p.account_id = ${account.id}::uuid
        and p.closing_account_id is null
      group by 1
      having sum(p.amount) <> 0
    `);
    if (measured.rows.length) {
      const equityId = (await ensureSystemAccount(tx, actor, "equity", account.currency)).id;
      for (const row of measured.rows as { date: string; amount: string }[]) {
        const amount = decimal(row.amount);
        desired.push({ accountId: account.id, date: row.date, amount: amount.negated() });
        desired.push({ accountId: equityId, date: row.date, amount });
      }
    }
  }

  const net = new Map<string, { accountId: string; date: string; amount: Decimal }>();
  const add = (accountId: string, date: string, amount: Decimal) => {
    const key = `${accountId}|${date}`;
    const slot = net.get(key);
    if (slot) slot.amount = slot.amount.plus(amount);
    else net.set(key, { accountId, date, amount });
  };
  for (const row of existing) add(row.accountId, row.date, decimal(row.amount).negated());
  for (const row of desired) add(row.accountId, row.date, row.amount);

  const rows = [...net.values()]
    .filter((slot) => !slot.amount.isZero())
    .map((slot) => ({
      userId: actor.userId,
      transactionId: null,
      openingAccountId: null,
      closingAccountId: account.id,
      accountId: slot.accountId,
      date: slot.date,
      amount: canonicalDecimal(slot.amount),
      currency: account.currency,
    }));
  if (rows.length) await tx.insert(postings).values(rows);
  return rows.length > 0;
}

export function presentAccountBalance(type: AccountType, balance: string) {
  const signedBalance = canonicalDecimal(balance);
  return {
    balance: signedBalance,
    balancePresentation: presentBalance(type, signedBalance),
  };
}

/**
 * The where-clause every by-id account read and write shares.
 *
 * The income, expense, exchange and equity accounts are the ledger's own
 * bookkeeping. Every listing hides them, so a path that takes an id must not
 * be the exception that puts them on show — and a path that *writes* by id
 * must not be the exception that hands them over. The clause lives in one
 * place because the defect it closes was exactly the guard existing on the
 * read and not on its sibling writes.
 */
function userAccountById(actor: Actor, id: string) {
  return and(
    eq(ledgerAccounts.id, id),
    eq(ledgerAccounts.userId, actor.userId),
    isNull(ledgerAccounts.systemKind),
  );
}

export async function readOwnAccount(executor: Executor, actor: Actor, id: string) {
  const [account] = await executor
    .select()
    .from(ledgerAccounts)
    .where(userAccountById(actor, id))
    .limit(1);
  if (!account) throw notFound("Account not found");
  return account;
}

/**
 * The balance an account actually holds, summed from its postings.
 *
 * The list query derives this for every account at once. The single-account
 * paths have no such aggregate to draw on, and returning the declared opening
 * balance in its place would report a figure that stopped being true the moment
 * the first transaction landed.
 */
async function currentBalance(tx: Pick<DbTransaction, "execute">, actor: Actor, accountId: string) {
  const result = await tx.execute(sql`
    select coalesce(sum(p.amount), 0)::text as balance
    from posting p
    where p.user_id = ${actor.userId}
      and p.account_id = ${accountId}::uuid
  `);
  return String((result.rows[0] as { balance: string }).balance);
}

function accountView(
  account: typeof ledgerAccounts.$inferSelect,
  balance: string,
  agreed: AgreedState = NEVER_AGREED,
) {
  const { interestRate, loanPayment, loanPaymentExtras, interestCompounding, ...rest } = account;
  const figure = (value: string | null) => (value === null ? null : canonicalDecimal(value));
  return {
    ...serializeRow(rest),
    // Left out rather than null everywhere else: nearly every account is no
    // loan, and a list of them goes into a model's context whole.
    ...(account.type === "loan"
      ? {
          interestRate: figure(interestRate),
          loanPayment: figure(loanPayment),
          loanPaymentExtras: figure(loanPaymentExtras),
          interestCompounding: interestCompounding as InterestCompounding,
        }
      : {}),
    ...presentAccountBalance(account.type as AccountType, balance),
    ...agreed,
  };
}

/** One account as it is now, on the connection that may just have changed it. */
async function currentAccountView(
  tx: Executor,
  actor: Actor,
  account: typeof ledgerAccounts.$inferSelect,
) {
  const agreed = await agreedStates(tx, actor, account.id);
  return accountView(account, await currentBalance(tx, actor, account.id), agreed.get(account.id));
}

export async function listAccounts(
  actor: Actor,
  end?: string,
  includeArchived = false,
  transaction?: DbTransaction,
) {
  // Bound as a parameter below, so this is not an injection, but an unparseable
  // value still reaches PostgreSQL and comes back as a failed cast, which the
  // caller sees as an unexplained 500 rather than as the typo it was.
  const asOf = end === undefined ? undefined : isoDateSchema.parse(end);
  // The caller's transaction when there is one. A caller composing this into a
  // write needs to see what that write did, and a second pooled connection
  // cannot: at READ COMMITTED it reads the state from before, and on a
  // one-connection pool there is no second connection to read it with, so the
  // call waits out `connectionTimeoutMillis` and fails.
  const db = transaction ?? getDb();
  const result = await db.execute(sql`
    select
      a.*,
      coalesce(sum(p.amount), 0)::text as calculated_balance
    from ledger_account a
    left join posting p
      on p.user_id = a.user_id
      and p.account_id = a.id
      and p.date <= ${asOf ?? "9999-12-31"}::date
    where a.user_id = ${actor.userId}
      and a.system_kind is null
      and (${includeArchived} or a.archived_at is null)
    -- The whole primary key, not just the id.
    --
    -- PostgreSQL lets a select list name any column functionally determined by
    -- the GROUP BY, which is why a.name and a.type are allowed here without
    -- being grouped -- but only when the grouping covers the whole primary key.
    -- That key is (id) today and becomes (user_id, id) the moment the ledger is
    -- distributed across a cluster, at which point grouping by the id alone
    -- determines nothing and this query fails with: column "a.name" must appear
    -- in the GROUP BY clause. Naming both is correct under either key and costs
    -- nothing, since user_id is already fixed by the WHERE above.
    group by a.user_id, a.id
    order by a.archived_at nulls first, lower(a.name)
  `);

  // Named column by column rather than spread. The raw query selects a.*, so
  // spreading it would ship the snake_case originals alongside the camelCase
  // names every other account response uses, and a caller could reasonably
  // start depending on either.
  // A raw query hands timestamps back as PostgreSQL writes them, while the
  // Drizzle paths hand back Dates that serialize as ISO 8601. Both describe
  // themselves with the same schema, so a caller reading one and then the other
  // sees the same field in two shapes. These become Dates to match.
  const timestamp = (value: unknown) =>
    value === null || value === undefined ? null : new Date(String(value));

  const agreed = await agreedStates(db, actor);
  const rows: FreezableAccount[] = [];
  const views = result.rows.map((row) => {
    const normalized = {
      id: row.id,
      userId: row.user_id,
      name: row.name,
      type: row.type,
      systemKind: row.system_kind,
      currency: row.currency,
      institution: row.institution,
      notes: row.notes,
      openingDate: row.opening_date,
      openingBalance: String(row.opening_balance),
      inBudget: row.in_budget,
      active: row.active,
      interestRate: row.interest_rate,
      loanPayment: row.loan_payment,
      loanPaymentExtras: row.loan_payment_extras,
      interestCompounding: row.interest_compounding,
      archivedAt: timestamp(row.archived_at),
      version: row.version,
      createdAt: timestamp(row.created_at),
      updatedAt: timestamp(row.updated_at),
    } as unknown as typeof ledgerAccounts.$inferSelect;
    rows.push(normalized);
    return accountView(normalized, String(row.calculated_balance), agreed.get(String(row.id)));
  });
  // Stated on every account rather than left for the browser to work out: a
  // page that re-derived it would be a second implementation of the rule. Asked
  // of the rule directly rather than through `accountFreeze`, because this read
  // holds no transaction and already has every row the ranking needs.
  const entitlement = await getEntitlement(actor, transaction);
  const frozen = frozenAccountIds(entitlement, rows);
  return views.map((view) => ({ ...view, frozen: frozen.has(String(view.id)) }));
}

export async function getAccount(actor: Actor, id: string) {
  const db = getDb();
  const account = await readOwnAccount(db, actor, id);
  // Declared on `accountResultSchema`, so every account response carries it
  // or the tool call fails its own output validation.
  const { frozen } = await readAccountFreeze(actor);
  return {
    ...(await currentAccountView(db, actor, account)),
    frozen: frozen.has(account.id),
  };
}

export async function getAccountBalances(
  actor: Actor,
  id: string,
  input: { start?: string; end?: string },
) {
  const range = dateRangeSchema.parse(input);
  assertRangeInOrder(range);

  const hasStart = Boolean(range.start);
  const start = range.start ?? "0001-01-01";
  const end = range.end ?? "9999-12-31";
  const { timezone } = await getPreferences(actor);
  const today = todayIn(timezone);
  const result = await getDb().execute(sql`
    select
      a.id,
      a.type,
      a.currency,
      coalesce(sum(p.amount) filter (
        where ${hasStart} and p.date < ${start}::date
      ), 0)::text as beginning_balance,
      coalesce(sum(p.amount) filter (
        where p.date <= ${end}::date
      ), 0)::text as ending_balance,
      coalesce(sum(p.amount) filter (
        where p.date <= ${today}::date
      ), 0)::text as current_balance,
      coalesce(sum(p.amount), 0)::text as future_balance
    from ledger_account a
    left join posting p
      on p.account_id = a.id
      and p.user_id = a.user_id
    where a.id = ${id}::uuid
      and a.user_id = ${actor.userId}
      -- The register is for the person's own accounts. A counter-account's
      -- register is the trial balance's business, which reads system rows on
      -- purpose; here the id answers not-found like every other account path.
      and a.system_kind is null
    -- Both key columns, for the reason given on the balances query above.
    group by a.user_id, a.id
  `);
  const row = result.rows[0];
  if (!row) throw notFound("Account not found");

  const type = String(row.type) as AccountType;
  return {
    accountId: String(row.id),
    currency: String(row.currency),
    range: {
      start: range.start ?? null,
      end: range.end ?? null,
      today,
    },
    beginning: presentAccountBalance(type, String(row.beginning_balance)),
    ending: presentAccountBalance(type, String(row.ending_balance)),
    current: presentAccountBalance(type, String(row.current_balance)),
    future: presentAccountBalance(type, String(row.future_balance)),
  };
}

/**
 * Account names are unique among the accounts a person keeps. Checking first
 * turns a clash into a message naming the account it collides with, rather than
 * letting the unique index raise a bare constraint violation that the error
 * handler can only report as an unexpected failure.
 */
async function assertAccountNameAvailable(
  tx: DbTransaction,
  actor: Actor,
  name: string,
  excludeId?: string,
) {
  // Compared the way categories and payees are, ignoring case and spacing, so
  // "Checking" and "CHECKING" cannot sit side by side as two accounts nobody
  // can tell apart in a picker. Decided here rather than by an index on the
  // folded name: a deployment that already holds two such accounts keeps
  // them, and can still rename either one, where a new unique index would
  // have failed the migration that added it. Every caller holds
  // `lockAccountNamespace`, which is what keeps two requests from both
  // reading the folded name as free.
  const wanted = normalizeHumanName(name);
  const rows = await tx
    .select({
      id: ledgerAccounts.id,
      name: ledgerAccounts.name,
      archivedAt: ledgerAccounts.archivedAt,
    })
    .from(ledgerAccounts)
    .where(
      and(
        eq(ledgerAccounts.userId, actor.userId),
        isNull(ledgerAccounts.systemKind),
        excludeId ? ne(ledgerAccounts.id, excludeId) : undefined,
      ),
    );
  const existing = rows.find((row) => normalizeHumanName(row.name) === wanted);
  if (existing) {
    // In the name's own spelling, because the one that was typed may differ
    // from it, and saying when it is archived: the Accounts page hides those,
    // so the name read as taken by an account that was nowhere on it.
    throw duplicate(
      existing.archivedAt
        ? `An archived account called ${existing.name} already exists. Restore it, or choose another name.`
        : `An account called ${existing.name} already exists. Choose another name.`,
      { duplicateAccountId: existing.id },
    );
  }
}

/**
 * Refuses a new account while every place a limited plan keeps is in use.
 *
 * Silent on a deployment that sells nothing, which is the default and every
 * installation upgrading into this release: `getEntitlement` answers
 * `{ billing: false }` without a query and this returns.
 *
 * An account already over the limit is not taken away. Somebody who had five
 * accounts before an operator turned billing on keeps all five, readable and
 * counted in every balance and report; the two the plan cannot keep active are
 * frozen rather than hidden (`frozenAccountIds`), and a sixth waits for a place
 * to open up. Taking data away to sell it back is not a thing this product does.
 */
async function assertAccountAllowance(tx: DbTransaction, actor: Actor) {
  const entitlement = await getEntitlement(actor, tx);
  if (!entitlement.billing || entitlement.accountLimit === null) return;
  // The places in use, not every account ever opened. Under freezing the limit
  // is on how many accounts somebody can *use*, so deleting or archiving one
  // they were using makes room for another — and an account they are not using
  // costs them nothing. The quota it replaced counted archived accounts to stop
  // a reset by archiving and restoring; that cannot happen here, because coming
  // back out of the archive needs a free place too.
  const allowance = accountAllowance(entitlement, await countActiveAccounts(tx, actor));
  if (allowance.ok) return;
  throw conflict(
    allowance.message,
    { limit: allowance.limit, current: allowance.current, plan: entitlement.plan },
    // An agent cannot buy anything, so telling it to upgrade would be telling it
    // to do something it has no way to do. It gets the number and the move it
    // can make — the one the browser's sentence offers beside the upgrade, and
    // the restore refusal and the ledger file name too — and no way to a bigger
    // plan: OpenAI's guidelines let an app say a feature is outside the plan in
    // force and not promote an upgrade, and this sentence is what an assistant
    // relays to the person. The plan tab is theirs to find; `whoami` carries
    // the plan and its ceiling for an agent asked why.
    // "In use", because that is what is counted: a frozen or archived account
    // takes no place, and "has 3" beside a list of five read as a wrong count.
    `This ledger is on a plan that keeps ${allowance.limit} accounts in use and has ${allowance.current} in use. ` +
      "Archiving one of them with archive_account, or deleting one with no history with delete_account, frees a place; confirm either with the person first.",
  );
}

/**
 * Which accounts this person may not write to, and the limit that says why.
 *
 * `limit` travels with the set because the refusal names it and there is no
 * second place to read it from: a deployment configures the plan, not this
 * module. Null means nothing is frozen, and it is the answer every install
 * that sells nothing gets for the cost of one boolean — `getEntitlement`
 * returns before it touches the database.
 *
 * `preloaded` is the whole-tenant account map a bulk caller has already read.
 * The ranking needs every account, not the ones a draft names, so without it
 * this reads them; with it, a ten-thousand-row import pays nothing per row.
 */
export type AccountFreeze = {
  /**
   * Each frozen account's id, mapped to its name.
   *
   * A map rather than a set because the refusal names the account, and one
   * structure rather than a set beside a lookup because two could disagree
   * about which ids are in it. Membership is still the question every caller
   * asks, and `has` answers it the same way it did.
   */
  readonly frozen: ReadonlyMap<string, string>;
  readonly limit: number | null;
  /** What would bring one back now, for the sentence the refusal ends on. */
  readonly wayBack: FrozenWayBack;
};

export const NOTHING_FROZEN: AccountFreeze = {
  frozen: new Map(),
  limit: null,
  wayBack: "full",
};

/**
 * The frozen ids with the names the refusal quotes, from rows already read.
 *
 * `frozenAccountIds` answers in ids because that is all the browser needs and
 * all the rule depends on; the name is beside it in the row either way, so
 * carrying it here costs nothing and saves the refusal a second read.
 */
function freezeOf(
  entitlement: Entitlement,
  limit: number,
  rows: readonly (typeof ledgerAccounts.$inferSelect)[],
): AccountFreeze {
  const frozen = frozenAccountIds(entitlement, rows);
  return {
    frozen: new Map(rows.filter((row) => frozen.has(row.id)).map((row) => [row.id, row.name])),
    limit,
    wayBack: frozenWayBack(limit, rows),
  };
}

/**
 * The same answer for a read that holds no transaction.
 *
 * Separate from `accountFreeze` rather than an optional parameter on it: a
 * helper handed a transaction must never fall back to the pool, because a
 * connection of its own commits independently of the caller that is about to
 * fail, and `tests/service-transactions.test.ts` holds that rule.
 */
export async function readAccountFreeze(actor: Actor): Promise<AccountFreeze> {
  const entitlement = await getEntitlement(actor);
  if (!entitlement.billing || entitlement.accountLimit === null) return NOTHING_FROZEN;
  const rows = await getDb()
    .select()
    .from(ledgerAccounts)
    .where(and(eq(ledgerAccounts.userId, actor.userId), isNull(ledgerAccounts.systemKind)));
  return freezeOf(entitlement, entitlement.accountLimit, rows);
}

export async function accountFreeze(
  tx: DbTransaction,
  actor: Actor,
  preloaded?: ReadonlyMap<string, typeof ledgerAccounts.$inferSelect>,
): Promise<AccountFreeze> {
  const entitlement = await getEntitlement(actor, tx);
  if (!entitlement.billing || entitlement.accountLimit === null) return NOTHING_FROZEN;
  const rows = preloaded
    ? [...preloaded.values()]
    : await tx
        .select()
        .from(ledgerAccounts)
        .where(and(eq(ledgerAccounts.userId, actor.userId), isNull(ledgerAccounts.systemKind)));
  return freezeOf(entitlement, entitlement.accountLimit, rows);
}

/**
 * How many of somebody's accounts are holding a place right now.
 *
 * Live accounts minus the frozen ones, which is the same arithmetic the page
 * shows. Archived accounts hold nothing: they refuse every write already, so a
 * place spent on one would be a place spent on nothing.
 */
async function countActiveAccounts(tx: DbTransaction, actor: Actor): Promise<number> {
  const rows = await tx
    .select()
    .from(ledgerAccounts)
    .where(and(eq(ledgerAccounts.userId, actor.userId), isNull(ledgerAccounts.systemKind)));
  const entitlement = await getEntitlement(actor, tx);
  const frozen = frozenAccountIds(entitlement, rows);
  return rows.filter((row) => row.archivedAt === null && !frozen.has(row.id)).length;
}

/**
 * Refuses a change to an account a limited plan has put out of reach.
 *
 * `validationError` rather than `conflict`, and the choice decides behavior
 * two layers away: `validateDraft` catches a validation error and hands it to
 * the commit as that row's issue, so the refusal names the row. It is also what
 * archiving already throws, and a frozen account is the same kind of no.
 *
 * The refusal names the account. "This account is frozen" was unanswerable
 * where the caller had named two — a transfer's two sides, or a bulk edit's
 * whole selection — and the browser had grown a prefix of its own to say what
 * the server would not, which is the divergence `errors.md` 4 exists to stop.
 *
 * `agentMessage` is the half a person never sees, and the diagnosis in it is
 * the same one: only the advice differs. The person's is to choose on Accounts
 * or to upgrade. An agent cannot buy a plan, and can make the choice, which is
 * made once: so while it is open the advice is to ask the person first, and
 * once it is made and no place is free there is no call that helps.
 *
 * `leaveOut` is for a write over many rows, where going on without is nearly
 * always possible: every frozen account in the way is named, and both sentences
 * say the rest goes through without them.
 */
export function assertAccountsWritable(
  { frozen, limit, wayBack }: AccountFreeze,
  ids: Iterable<string>,
  leaveOut?: FrozenLeaveOut,
) {
  if (limit === null) return;
  const inTheWay = [...new Set(ids)].flatMap((id) => {
    const name = frozen.get(id);
    return name === undefined ? [] : [{ id, name }];
  });
  if (!inTheWay.length) return;
  const names = inTheWay.map((account) => account.name);
  const several = names.length > 1;
  const next = {
    choose: `Nobody has chosen which ${limit} to keep yet, and until somebody does the oldest stand in. The choice is made once and an account chosen cannot be swapped afterward, so ask the person which ${limit} they want and send those to set_active_accounts; do not send the ones in use now without asking.`,
    place: `Fewer than ${limit} are in use, so a place is free: if the person wants ${several ? "one of these accounts" : "this account"} in it, call set_active_accounts with every account list_accounts reports as not frozen, and ${several ? "that" : "this"} one.`,
    full: `${leaveOut ? "Nothing else you can change" : "No argument you can change"} gets past this. A frozen account comes back into use only when somebody archives or deletes an account that is in use.`,
  }[wayBack];
  throw validationError(
    frozenAccountRefusal(limit, names, wayBack, leaveOut),
    { accountId: inTheWay[0]!.id, accounts: inTheWay, limit },
    `${frozenNames(names)} ${several ? "are" : "is"} frozen: the plan in force keeps ${limit} accounts active and closes the rest to every change to what they hold. ${
      leaveOut
        ? `details.accounts lists every one in the way: send this again without the ${leaveOut} on ${several ? "them" : "it"} and the rest go through. `
        : ""
    }${next} whoami reports the plan and its ceiling, and list_accounts reports \`frozen\` on each account. Archiving the frozen account itself, or deleting it while nothing is on it, is allowed and frees no place.`,
  );
}

/**
 * Writes `active=true` on every live account while they all fit on the free
 * plan — `accountsToMarkActive`, which says why the column must not be left
 * saying false there.
 *
 * Called on every change to the live set: after an archive or a delete takes
 * one out, and before a create or a restore puts one in. The second pair is a
 * backstop for the first — the column should already be right by then — and
 * costs one read. Whatever plan is in force when it runs, it writes nothing a
 * limited plan would read differently at that moment, because at or under the
 * free limit that plan freezes nobody whatever the column says.
 *
 * The caller holds the account namespace lock, the one every path that counts
 * places takes, so the set it reads is the set it writes against. Like
 * `setActiveAccounts` it leaves `version` alone and writes an `activate` audit
 * entry for each account it changes, because a person reading their history
 * should see when an account they had frozen came back into use.
 */
async function markFittingAccountsActive(tx: DbTransaction, actor: Actor) {
  const rows = await tx
    .select()
    .from(ledgerAccounts)
    .where(and(eq(ledgerAccounts.userId, actor.userId), isNull(ledgerAccounts.systemKind)));
  const reactivating = new Set(accountsToMarkActive(rows));
  if (!reactivating.size) return;
  await tx
    .update(ledgerAccounts)
    .set({ active: true, updatedAt: new Date() })
    .where(
      and(
        eq(ledgerAccounts.userId, actor.userId),
        isNull(ledgerAccounts.systemKind),
        isNull(ledgerAccounts.archivedAt),
        inArray(ledgerAccounts.id, [...reactivating]),
      ),
    );
  await writeAuditMany(
    tx,
    actor,
    rows
      .filter((row) => reactivating.has(row.id))
      .map((row) => ({
        entityType: "account",
        entityId: row.id,
        operation: "activate",
        before: serializeRow(row),
        after: serializeRow({ ...row, active: true }),
      })),
  );
}

/**
 * Chooses which accounts stay usable while a plan limits how many may be.
 *
 * Under the account namespace lock, for the reason `createAccount` takes it:
 * the cap is only meaningful if the count it reads cannot change underneath
 * it. The whole set arrives at once and the write is one statement, so there
 * is no moment where somebody has four active accounts.
 *
 * **It does not bump `version`.** Every other change to an account does, and
 * this one deliberately does not: `active` is not part of `accountUpdateSchema`
 * and nothing edits it through that path, so a bump here would invalidate the
 * expected version in every form somebody had open for a reason that has
 * nothing to do with what they were editing. The category-group rule in
 * `AGENTS.md` makes the same trade for the same reason.
 *
 * Archived accounts are left alone. They already refuse every write, so a
 * place spent on one would be a place spent on nothing.
 */
export async function setActiveAccounts(actor: Actor, input: unknown, transaction?: DbTransaction) {
  const { accountIds } = activeAccountsSchema.parse(input);
  const wanted = new Set(accountIds);
  return withTransaction(transaction, async (tx) => {
    await lockAccountNamespace(tx, actor);
    const rows = await tx
      .select()
      .from(ledgerAccounts)
      .where(and(eq(ledgerAccounts.userId, actor.userId), isNull(ledgerAccounts.systemKind)));
    const byId = new Map(rows.map((row) => [row.id, row] as const));
    for (const id of wanted) {
      const row = byId.get(id);
      // Not found rather than forbidden, the way every other account read
      // answers for an account somebody does not own. Both say which: this is
      // the one account call that takes a list, and "Account not found" left
      // the caller to look every id up to learn which was wrong.
      if (!row) throw notFound(`Account ${id} was not found.`, { accountId: id });
      if (row.archivedAt) {
        throw validationError(
          `"${row.name}" is archived, so it is already closed to changes and does not use up a place. Restore it first if you want it active.`,
          { accountId: id },
        );
      }
    }

    const entitlement = await getEntitlement(actor, tx);
    const limit = entitlement.billing ? entitlement.accountLimit : null;
    // The shared rule, so the page grays out the same boxes the server would
    // refuse: choose once, and afterward only fill a place that opened up.
    const change = activeAccountChange({ entitlement, accounts: rows, wanted });
    if (!change.ok) {
      throw conflict(
        change.message,
        // Null where nothing is sold, the way `whoami` says it: a deployment
        // with no plans has no "free" plan to name, and an agent repeats this.
        // `current` is places in use, as on every other refusal that carries
        // it, and how many ids this call named is a field of its own.
        {
          limit,
          current:
            rows.filter((row) => row.archivedAt === null).length -
            frozenAccountIds(entitlement, rows).size,
          named: wanted.size,
          plan: entitlement.billing ? entitlement.plan : null,
        },
        // An agent can make this call, so the refusal has to say what a valid
        // one looks like rather than hand the job back to a person — and when
        // there is nothing to choose, that no list is valid, so it stops
        // trying different ones.
        change.reason === "nothing-frozen"
          ? `${change.message} whoami reports accountLimit and list_accounts reports \`frozen\` on every account; call set_active_accounts only while one of them is frozen.`
          : limit !== null && frozenWayBack(limit, rows) === "choose"
            ? // Naming the ones in use now would close the one-time choice on
              // the stand-in, which nobody picked.
              `${change.message} Nobody has chosen which ${limit} to keep yet, and the choice is made once. Ask the person which ones they want, and name only those.`
            : `${change.message} list_accounts reports \`frozen\` on every account: name each one where it is false, and add a frozen account only where fewer than ${limit ?? 0} are in use.`,
      );
    }

    const live = rows.filter((row) => row.archivedAt === null);
    const changing = live.filter((row) => row.active !== wanted.has(row.id));
    if (changing.length) {
      const mine = and(
        eq(ledgerAccounts.userId, actor.userId),
        isNull(ledgerAccounts.systemKind),
        isNull(ledgerAccounts.archivedAt),
      );
      const now = new Date();
      const activating = changing.filter((row) => wanted.has(row.id)).map((row) => row.id);
      const freezing = changing.filter((row) => !wanted.has(row.id)).map((row) => row.id);
      if (activating.length) {
        await tx
          .update(ledgerAccounts)
          .set({ active: true, updatedAt: now })
          .where(and(mine, inArray(ledgerAccounts.id, activating)));
      }
      if (freezing.length) {
        await tx
          .update(ledgerAccounts)
          .set({ active: false, updatedAt: now })
          .where(and(mine, inArray(ledgerAccounts.id, freezing)));
      }
      await writeAuditMany(
        tx,
        actor,
        changing.map((row) => ({
          entityType: "account",
          entityId: row.id,
          operation: wanted.has(row.id) ? "activate" : "freeze",
          before: serializeRow(row),
          after: serializeRow({ ...row, active: wanted.has(row.id) }),
        })),
      );
    }
    // Inside the transaction and on its connection, which is the only way the
    // answer describes the change this call just made. `withTransaction` hands
    // a supplied transaction straight through, so a caller composing this —
    // the shape every other mutation here takes — would otherwise get the list
    // as it was before, every `frozen` flag with it, and on a one-connection
    // pool would wait out `connectionTimeoutMillis` for a connection that is
    // already held and then fail.
    return listAccounts(actor, undefined, false, tx);
  });
}

/**
 * What only a Simple Balance file's import may ask of a create, as an argument
 * rather than a field: `accountCreateSchema` is what a form and a tool send,
 * and an account that arrives archived is not something either can ask for.
 *
 * `arriveArchived` is D4 of the import: a free plan that keeps fewer accounts
 * in use than a file brings has somebody choose which arrive archived, and an
 * account archived where the file came from arrives archived anyway. Either
 * way it holds no place, so it is not counted against the plan — the same
 * reason `setAccountArchived` gives for archiving needing no free place.
 */
export type AccountCreateOptions = {
  readonly arriveArchived?: boolean;
  readonly auditOperation?: string;
  /**
   * When an account arriving archived was archived, for a move: the instant it
   * was archived where the file came from, rather than now. The close is
   * anchored to that instant's day where the person lives, so an account
   * moved with its history closes on the day it closed there, and every later
   * re-close — a restore and a second archive, the startup reconcile — keeps
   * that day. A form cannot backdate an archive, which is why this is an
   * argument and never a field.
   */
  readonly archivedAt?: Date;
  /**
   * Leave the close to the caller, for a move: the account's transactions are
   * written into it after it exists, and closing it after each one would read
   * its postings once per transaction. The caller closes it with
   * `postClosingBalance` before its transaction commits, which is why this
   * needs one: on a transaction of its own the create would commit an
   * archived account still holding its opening.
   */
  readonly deferClose?: boolean;
};

export async function createAccount(
  actor: Actor,
  input: unknown,
  options: AccountCreateOptions = {},
  transaction?: DbTransaction,
) {
  const parsed = accountCreateSchema.parse(input);
  const archived = options?.arriveArchived === true;
  // A defect in the caller rather than a refusal, so a plain Error: nothing a
  // person or an agent sends reaches either option, and an instant or a
  // deferred close on a live account would be a close nobody asked for, or
  // one nobody will post.
  if (options?.archivedAt !== undefined && !archived) {
    throw new Error("An archive instant is only for an account that arrives archived");
  }
  // An account archived later than now is out of every total that leaves
  // archived accounts out while it still holds its balance until its close,
  // the hole archiving's close to equity exists to prevent. The import clamps
  // a file's instant before it gets here; this keeps any later caller to it.
  if (options?.archivedAt !== undefined && options.archivedAt.getTime() > Date.now()) {
    throw new Error("An archive instant cannot be later than now");
  }
  if (options?.deferClose && (!archived || transaction === undefined)) {
    throw new Error("A deferred close needs an archived account and a transaction");
  }
  return withTransaction(transaction, async (tx) => {
    // Before the check, not after it. Without the lock two requests naming the
    // same account both read a free name and both insert, which is the race
    // every other namespace here has been protected from since its check was
    // written.
    await lockAccountNamespace(tx, actor);
    // Before the new account joins the live set, so an account opened on the
    // paid plan lands beside a column that says what is really in use.
    await markFittingAccountsActive(tx, actor);
    // Inside the lock that is already here, and before the name check, because
    // the cap is the refusal no different name gets around. The lock is what
    // makes the count mean something: two requests for somebody's fourth
    // account would otherwise both read three and both insert. Every path that
    // counts places holds it for the same reason — restoring an archived
    // account included, which for a while did not.
    //
    // Not for one that arrives archived, which takes no place: restoring it
    // later is where it asks for one, like any account coming out of the
    // archive, so this cannot be the first half of a way around the limit.
    if (!archived) await assertAccountAllowance(tx, actor);
    await assertAccountNameAvailable(tx, actor, parsed.name);
    const [created] = await tx
      .insert(ledgerAccounts)
      .values({
        userId: actor.userId,
        ...parsed,
        ...loanTermsFor(parsed.type, parsed),
        ...(archived ? { archivedAt: options?.archivedAt ?? new Date() } : {}),
      })
      .returning();
    await postOpeningBalance(tx, actor, created);
    // Opened, then closed out to equity on today's date where the person
    // lives, the way archiving any account closes it: the opening pair and the
    // closing pair are both on the books, so restoring it posts the balance
    // back exactly as a restore of anything else does. Created already closed,
    // with no opening, would leave a restore nothing to put back. A move
    // closes it itself, once its transactions are in.
    if (archived && !options?.deferClose) await postClosingBalance(tx, actor, created, true);
    const balance = await currentBalance(tx, actor, created.id);
    await writeAudit(tx, actor, {
      entityType: "account",
      entityId: created.id,
      operation: options?.auditOperation ?? "create",
      after: serializeRow(created),
    });
    // An account archived now leaves the live set as it joins, which is a
    // change to the live set like any archive, so the column is rewritten
    // against what is left, as `setAccountArchived` does after an archive.
    if (archived) await markFittingAccountsActive(tx, actor);
    // Just created: within the cap and active by default, or archived, which
    // is never frozen.
    return { ...accountView(created, balance), frozen: false };
  });
}

export async function updateAccount(
  actor: Actor,
  id: string,
  input: unknown,
  transaction?: DbTransaction,
) {
  const parsed = accountUpdateSchema.parse(input);
  const { expectedVersion, ...said } = parsed;
  return withTransaction(transaction, async (tx) => {
    await lockAccountReferences(tx, actor, [id]);
    const [before] = await tx
      .select()
      .from(ledgerAccounts)
      // The same exclusion `getAccount` carries, and here it is load-bearing
      // rather than cosmetic: the trial balance publishes counter-account ids
      // to their own owner, and a stale-version refusal reveals the current
      // version to retry with. Without this line, that pair of facts lets a
      // person rename the ledger's own income account, give it an opening
      // balance (which posts real money against equity), archive it (which
      // sweeps every income posting to equity on each later repost), or delete
      // it. Counter-accounts are server-owned; every write answers "not found"
      // exactly as the reads do, so their existence is never confirmed.
      .where(userAccountById(actor, id))
      .limit(1);
    if (!before) throw notFound("Account not found");
    if (before.version !== expectedVersion) throw staleVersion({ currentVersion: before.version });
    // After the version, before anything is written. A frozen account refuses
    // every change, not only the ones that move money: a rename is a change,
    // and an opening-balance edit posts twice.
    assertAccountsWritable(await accountFreeze(tx, actor), [id]);
    const changes = { ...said, ...loanTermsFor(said.type ?? before.type, said) };
    if (patchChangesNothing(before, changes, MONEY_COLUMNS)) {
      return { ...(await currentAccountView(tx, actor, before)), frozen: false };
    }

    if (changes.name && changes.name !== before.name) {
      // The reference lock above is per account id and does not serialize two
      // different accounts being renamed to the same name.
      await lockAccountNamespace(tx, actor);
      await assertAccountNameAvailable(tx, actor, changes.name, id);
    }

    if (changes.currency && changes.currency !== before.currency) {
      const [{ count: postingCount }] = await tx
        .select({ count: sql<number>`count(*)::int` })
        .from(postings)
        .where(and(eq(postings.userId, actor.userId), eq(postings.accountId, id)));
      const stageCount = await activeStagedAccountReferenceCount(tx, actor, id);
      if (decimal(before.openingBalance).isZero() === false || postingCount > 0 || stageCount > 0) {
        // On the field, in the shape a schema's own refusal takes, so the form
        // puts it beside the currency that was just picked. In the summary
        // alone, the balance had already been relabeled in the new currency
        // and nothing near it said that it was refused.
        throw conflict(CURRENCY_IN_USE_REFUSAL, [
          { path: ["currency"], message: CURRENCY_IN_USE_REFUSAL },
        ]);
      }
    }

    const [updated] = await tx
      .update(ledgerAccounts)
      .set({ ...changes, version: expectedVersion + 1, updatedAt: new Date() })
      .where(
        and(
          eq(ledgerAccounts.id, id),
          eq(ledgerAccounts.userId, actor.userId),
          eq(ledgerAccounts.version, expectedVersion),
        ),
      )
      .returning();
    if (!updated) throw staleVersion();
    // Keeps the ledger in step when the declared opening balance changes.
    const moved = await postOpeningBalance(tx, actor, updated);
    // Re-posting the opening balance of an archived account would otherwise put
    // money back into one that is supposed to hold nothing, where no total
    // counts it.
    await postClosingBalance(tx, actor, updated, updated.archivedAt !== null);
    await writeAudit(tx, actor, {
      entityType: "account",
      entityId: id,
      operation: "update",
      before: serializeRow(before),
      after: serializeRow(updated),
    });
    // `assertAccountsWritable` above refused if it were frozen.
    return {
      ...(await currentAccountView(tx, actor, updated)),
      ...(await agreedBalanceWarnings(tx, actor, moved)),
      frozen: false,
    };
  });
}

export async function setAccountArchived(
  actor: Actor,
  id: string,
  expectedVersion: number,
  archived: boolean,
  transaction?: DbTransaction,
) {
  return withTransaction(transaction, async (tx) => {
    await lockAccountReferences(tx, actor, [id]);
    // Both directions change the live set, and every path that counts places
    // or rewrites `active` holds this. Restoring counts the free places, and
    // without the lock a restore racing a create, another restore or the
    // chooser read the same count and both took the last place — four marked
    // active, which reopens the one-time choice. After the reference lock, the
    // order `updateAccount` already takes the two in, so neither can deadlock.
    await lockAccountNamespace(tx, actor);
    const [before] = await tx
      .select()
      .from(ledgerAccounts)
      // Archiving a counter-account would post its whole balance out to
      // equity and re-close it on every later repost — see `updateAccount`
      // for why the id can be known and the version guessed.
      .where(userAccountById(actor, id))
      .limit(1);
    if (!before) throw notFound("Account not found");
    if (before.version !== expectedVersion) throw staleVersion({ currentVersion: before.version });
    // No freeze check, in either direction. A frozen account takes no change
    // to what it holds, but putting it away is not one of those: archiving
    // gives up a place it never had, and the limit is enforced where an
    // account comes back, by the restore check below, so an archive can never
    // be the first half of a swap. Refusing it left somebody who downgraded
    // with a page of accounts they could read and could not tidy away. A
    // restore had nothing to refuse here anyway: an archived account is never
    // frozen.
    // Asked for the state it is already in: nothing moves, so nothing is written.
    if ((before.archivedAt !== null) === archived) {
      return {
        ...(await currentAccountView(tx, actor, before)),
        frozen: (await accountFreeze(tx, actor)).frozen.has(id),
      };
    }
    const stageCount = archived ? await activeStagedAccountReferenceCount(tx, actor, id) : 0;
    if (stageCount > 0) {
      // How many, because Staged opens on this month and the rows may be
      // older: a page showing none of them is not what "resolve" sounded like.
      throw conflict(
        `${stageCount} staged ${stageCount === 1 ? "row names" : "rows name"} this account. Commit or discard ${stageCount === 1 ? "it" : "them"}, or choose another account there, before archiving it.`,
        { stagedTransactionCount: stageCount },
      );
    }
    if (!archived) {
      await markFittingAccountsActive(tx, actor);
      // Coming back out of the archive needs a free place, the same as any
      // other account would. Without this the restore would land as a fourth
      // active account and the ordering rule would quietly freeze somebody
      // else's — a swap through the back door, which is the one thing the
      // choose-once rule exists to stop.
      const entitlement = await getEntitlement(actor, tx);
      if (entitlement.billing && entitlement.accountLimit !== null) {
        const allowance = restoreAllowance(entitlement, await countActiveAccounts(tx, actor));
        if (!allowance.ok) {
          throw conflict(
            allowance.message,
            { limit: allowance.limit, current: allowance.current, plan: entitlement.plan },
            `This ledger's plan keeps ${allowance.limit} accounts active and all of them are in use. Deleting one with delete_account or archiving one with archive_account frees a place.`,
          );
        }
      }
    }
    const [updated] = await tx
      .update(ledgerAccounts)
      .set({
        archivedAt: archived ? new Date() : null,
        // A restore takes the place the check above found free, which only
        // happens if the row says it is in use. It can have been archived
        // while marked inactive — on the paid plan, which freezes nothing
        // whatever the column says — and coming back that way it would be
        // frozen again at once, with the place it was allowed standing empty.
        ...(archived ? {} : { active: true }),
        version: expectedVersion + 1,
        updatedAt: new Date(),
      })
      .where(
        and(
          eq(ledgerAccounts.id, id),
          eq(ledgerAccounts.userId, actor.userId),
          eq(ledgerAccounts.version, expectedVersion),
        ),
      )
      .returning();
    if (!updated) throw staleVersion();
    // After the flag is set, so the closing pair and the state it reflects are
    // written in the same transaction or neither is.
    await postClosingBalance(tx, actor, updated, archived);
    await writeAudit(tx, actor, {
      entityType: "account",
      entityId: id,
      operation: archived ? "archive" : "unarchive",
      before: serializeRow(before),
      after: serializeRow(updated),
    });
    if (archived) await markFittingAccountsActive(tx, actor);
    // Archived now, which is never frozen, or restored, which has just been
    // written active into a place that was free.
    return { ...(await currentAccountView(tx, actor, updated)), frozen: false };
  });
}

export async function deleteAccount(
  actor: Actor,
  id: string,
  expectedVersion: number,
  transaction?: DbTransaction,
) {
  return withTransaction(transaction, async (tx) => {
    await lockAccountReferences(tx, actor, [id]);
    // For `markFittingAccountsActive` at the end: a delete takes an account
    // out of the live set, and the column is rewritten against that set.
    await lockAccountNamespace(tx, actor);
    const [before] = await tx
      .select()
      .from(ledgerAccounts)
      // Counter-accounts are excluded here too; see `updateAccount`.
      .where(userAccountById(actor, id))
      .limit(1);
    if (!before) throw notFound("Account not found");
    if (before.version !== expectedVersion) throw staleVersion({ currentVersion: before.version });
    // No freeze check, for the reason `setAccountArchived` gives: a frozen
    // account held no place, so deleting it frees none for anything else.
    if (before.archivedAt) {
      // "Restore", the word the Accounts page uses for it. This said
      // "Unarchive", which is a button nowhere in the product.
      throw conflict(ARCHIVED_ACCOUNT_DELETE_REFUSAL);
    }

    const [{ count: transactionCount }] = await tx
      .select({ count: sql<number>`count(*)::int` })
      .from(transactions)
      .where(
        and(
          eq(transactions.userId, actor.userId),
          sql`(
            ${transactions.sourceAccountId} = ${id}::uuid
            or ${transactions.destinationAccountId} = ${id}::uuid
            or ${transactions.id} = any(${entriesWithPartsIn(actor, sql`${id}::uuid`)})
          )`,
        ),
      );
    const stageCount = await activeStagedAccountReferenceCount(tx, actor, id);
    // Ledger history outlives the transaction that made it. Moving a
    // transaction to another account leaves the adjusting postings behind here,
    // so the account is still part of the books even though nothing points at
    // it anymore. Counting postings catches that; counting transactions alone
    // would let the delete through and fail on the foreign key instead.
    const [{ count: postingCount }] = await tx
      .select({ count: sql<number>`count(*)::int` })
      .from(postings)
      .where(
        and(
          eq(postings.userId, actor.userId),
          eq(postings.accountId, id),
          isNotNull(postings.transactionId),
        ),
      );
    // A recurrence's shape and a template's draft both name accounts in jsonb
    // with no foreign key, so neither count above sees them. A recurrence that
    // outlives its account proposes a flagged row on every occurrence from here
    // on, for as long as nobody notices; a template becomes unusable.
    const jsonNamesAccount = (column: PgColumn) =>
      or(
        sql`${column} ->> 'fromAccountId' = ${id}`,
        sql`${column} ->> 'toAccountId' = ${id}`,
        draftHasPartIn(column, [id]),
      )!;
    const [{ count: recurrenceCount }] = await tx
      .select({ count: sql<number>`count(*)::int` })
      .from(recurrences)
      .where(and(eq(recurrences.userId, actor.userId), jsonNamesAccount(recurrences.shape)));
    const [{ count: templateCount }] = await tx
      .select({ count: sql<number>`count(*)::int` })
      .from(transactionTemplates)
      .where(
        and(
          eq(transactionTemplates.userId, actor.userId),
          jsonNamesAccount(transactionTemplates.draft),
        ),
      );
    if (transactionCount || stageCount || postingCount || recurrenceCount || templateCount) {
      const used = {
        transactionCount,
        stagedTransactionCount: stageCount,
        postingCount,
        recurrenceCount,
        templateCount,
      };
      throw conflict(accountInUseRefusal(used), used);
    }
    // Deleting is only allowed while an account has no transactions, so the
    // opening pair and any closing pair are all it holds. An account that was
    // archived and restored still has the closing rows, netting to zero;
    // leaving them behind made the delete fail on a foreign key with a raw
    // database error rather than an answer. Both halves of each pair name this
    // account, so they come out together and no equity side is stranded.
    await tx.delete(postings).where(
      and(
        eq(postings.userId, actor.userId),
        sql`(${postings.openingAccountId} = ${id}::uuid
            or ${postings.closingAccountId} = ${id}::uuid)`,
      ),
    );

    const [deleted] = await tx
      .delete(ledgerAccounts)
      .where(
        and(
          eq(ledgerAccounts.id, id),
          eq(ledgerAccounts.userId, actor.userId),
          eq(ledgerAccounts.version, expectedVersion),
          isNull(ledgerAccounts.archivedAt),
        ),
      )
      .returning({ id: ledgerAccounts.id });
    if (!deleted) throw staleVersion();
    await writeAudit(tx, actor, {
      entityType: "account",
      entityId: id,
      operation: "delete",
      before: serializeRow(before),
    });
    await markFittingAccountsActive(tx, actor);
    return { id: deleted.id, deleted: true };
  });
}
