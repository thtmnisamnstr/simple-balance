import { sql, type SQL } from "drizzle-orm";
import type { AnyPgColumn } from "drizzle-orm/pg-core";
import { LIKELY_DUPLICATE_DAYS, TRANSFER_MATCH_DAYS } from "../../shared/domain.js";
import { stagedTransactions } from "../db/schema.js";
import { foldedPayee } from "./payee-sql.js";

/**
 * `decimalStringSchema`'s rule, written for PostgreSQL: at most 26 digits before
 * the point and 18 after.
 *
 * The bound is the whole point. Guarding a `::numeric` cast on shape alone
 * admits literals `numeric` cannot hold, and a draft amount of two hundred
 * thousand digits then raises SQLSTATE 22003 and takes the queue down on its
 * default sort — the same failure, and the same dead end, as an impossible date.
 * Anything the domain would accept casts; anything it would not lands as NULL,
 * which is where a draft the person still has to fix belongs anyway.
 */
const DRAFT_DECIMAL = "^-?(0|[1-9][0-9]{0,25})(\\.[0-9]{1,18})?$";

/** An amount in a draft, or null where it holds something that is not one. */
export const draftAmount = (field: string, draft: SQL = sql`${stagedTransactions.draft}`) => sql`(
  case
    when ${draft} ->> ${field} ~ ${DRAFT_DECIMAL}
      then (${draft} ->> ${field})::numeric
  end
)`;

/** Every tag a draft names, by id and by name, on the whole of it or on a part. */
export const DRAFT_TAG_IDS = sql`'$.**.tagIds[*]'`;
export const DRAFT_TAG_NAMES = sql`'$.**.tagNames[*]'`;

/**
 * Whether a draft carries any of these tags. By name as well as by id, because
 * the rows of a file that brought a new tag all name it, and committing the
 * first of them is what makes it.
 *
 * Whose tags is said twice, and a cluster needs both: the row's own column for
 * a list, which Citus plans as a join, and the person for a merge, which locks
 * the rows and so has to be one shard's from the start.
 */
export const draftCarriesTag = (
  { draft, owner }: { draft: AnyPgColumn; owner: AnyPgColumn },
  userId: string,
  tagIds: readonly string[],
) => {
  const ids = sql.join(
    tagIds.map((id) => sql`${id}::text`),
    sql`, `,
  );
  return sql`(
    coalesce(jsonb_path_query_array(${draft}, ${DRAFT_TAG_IDS}) ?| array[${ids}], false)
    or exists (
      select 1
      from tag t
      where t.user_id = ${userId}
        and t.user_id = ${owner}
        and t.id::text in (${ids})
        and ${foldedPayee(sql`t.name`)} in (
          select ${foldedPayee(sql`one.name`)}
          from jsonb_array_elements_text(
            jsonb_path_query_array(${draft}, ${DRAFT_TAG_NAMES})
          ) as one (name)
        )
    )
  )`;
};

/** The account a draft that is not a transfer moves. */
const accountOf = (draft: SQL) => sql`(
  case ${draft} ->> 'type' when 'deposit' then ${draft} ->> 'toAccountId' else ${draft} ->> 'fromAccountId' end
)`;

/** Whether `half`, a row that went into a transfer, moves what this one does, on any day. */
const movesWhatHalfDid = (half: SQL) => sql`(
  ${half}.draft ->> 'type' = ${stagedTransactions.draft} ->> 'type'
  and ${accountOf(sql`${half}.draft`)} = ${accountOf(sql`${stagedTransactions.draft}`)}
  and ${draftAmount("amount", sql`${half}.draft`)} = ${draftAmount("amount")}
)`;

/**
 * Whether this row says what `half` said, as `findDuplicate` asks it: under one
 * reference, or the same money on the same day of the same payee. One bank's
 * OFX and its CSV of one month give a line a reference and none, so the key
 * alone finds a half only in the file it first came from.
 */
const repeatsHalf = (half: SQL) => sql`(
  ${half}.duplicate_key = ${stagedTransactions.duplicateKey}
  or (
    ${half}.draft ->> 'date' = ${stagedTransactions.draft} ->> 'date'
    and ${movesWhatHalfDid(half)}
    and ${foldedPayee(sql`(${half}.draft ->> 'payee')`)}
      = ${foldedPayee(sql`(${stagedTransactions.draft} ->> 'payee')`)}
  )
)`;

/**
 * A row is a possible duplicate when it matches something already committed, or
 * when another row still waiting in the queue carries the same fingerprint.
 * Only the first was recorded before, so two imported copies of one statement
 * were refused at commit while this filter found nothing to show for it.
 *
 * At module scope because it depends on no query, and both the filter and the
 * flag the list reports read it.
 *
 * Two rows that each carry an origin from a Simple Balance file, and different
 * ones, are two entries the ledger they came from committed separately, so
 * neither is "another row still waiting" for the other — the rule
 * `findDuplicate` follows against the books. A row without one is compared as
 * it always was. Equal origins never meet here: a second waiting row for one
 * origin is what `staged_user_import_origin_unique` refuses.
 *
 * A half joined into a transfer that is still waiting counts as waiting, to
 * every row but that transfer: its statement brought it and may again.
 */
const differentOrigins = (other: SQL) => sql`(
  ${other} is not null
  and ${stagedTransactions.importOrigin} is not null
  and ${other} <> ${stagedTransactions.importOrigin}
)`;

const alikeInQueue = sql`
  from staged_transaction other
  where other.user_id = ${stagedTransactions.userId}
    and other.status = 'staged'
    and other.duplicate_key = ${stagedTransactions.duplicateKey}
    and other.id <> ${stagedTransactions.id}
    and not ${differentOrigins(sql`other.import_origin`)}
`;

const halfInQueue = sql`
  from staged_transaction half
  where half.user_id = ${stagedTransactions.userId}
    and half.status = 'joined'
    and half.committed_transaction_id is null
    and half.joined_into_id <> ${stagedTransactions.id}
    and ${repeatsHalf(sql`half`)}
    and not ${differentOrigins(sql`half.import_origin`)}
`;

export const repeatsAnotherStagedRow = sql`(
  exists (select 1 ${alikeInQueue}) or exists (select 1 ${halfInQueue})
)`;

/** The waiting row this one repeats: where that is a half, the transfer it went into. */
export const stagedRowRepeated = sql`coalesce(
  (select other.id ${alikeInQueue} order by other.created_at, other.id limit 1),
  (select half.joined_into_id ${halfInQueue} order by half.created_at, half.id limit 1)
)`;

/** The row that went into this one when the two were made one transfer. */
export const joinedRowOf = sql`(
  select half.id from staged_transaction half
  where half.user_id = ${stagedTransactions.userId}
    and half.joined_into_id = ${stagedTransactions.id}
    and half.status = 'joined'
  order by half.updated_at desc, half.id
  limit 1
)`;

/**
 * Whether a committed transaction looks like the same money as this staged row.
 *
 * Deliberately looser than `findDuplicate`, which is the guard a commit runs and
 * demands the same day and the same payee. Neither survives a real import: the
 * bank posts when it settles rather than when the card was swiped, and it names
 * the merchant its own way. What does survive is the amount, so that is the
 * anchor, with the account and the direction to keep two unrelated spends of the
 * same size apart and a few days of latitude on the date. Payee and category are
 * ignored on purpose, being the two fields most likely to differ.
 *
 * A one-sided row is compared with transfers too, on the side it names. The
 * bank goes on writing a payment to a card as money that left, whatever
 * somebody turned that line into the first time it was imported.
 *
 * Advisory only. It badges the queue and opens the review; the strict guard is
 * what still decides whether a commit is refused, because loosening that would
 * start turning down two genuine coffees bought on one card in one week.
 */
const likelyCommittedMatch = sql`(
  select candidate.id
  from ledger_transaction candidate
  where candidate.user_id = ${stagedTransactions.userId}
    and candidate.deleted_at is null
    and not ${differentOrigins(sql`candidate.import_origin`)}
    and candidate.date
      between (${stagedTransactions.draft} ->> 'date')::date - ${LIKELY_DUPLICATE_DAYS}::int
      and (${stagedTransactions.draft} ->> 'date')::date + ${LIKELY_DUPLICATE_DAYS}::int
    and (
      (
        candidate.type in ('deposit', 'transfer')
        and ${stagedTransactions.draft} ->> 'type' = 'deposit'
        and candidate.destination_account_id::text
          = ${stagedTransactions.draft} ->> 'toAccountId'
        and candidate.destination_amount = ${draftAmount("amount")}
      )
      or (
        candidate.type in ('withdrawal', 'transfer')
        and ${stagedTransactions.draft} ->> 'type' = 'withdrawal'
        and candidate.source_account_id::text
          = ${stagedTransactions.draft} ->> 'fromAccountId'
        and candidate.source_amount = ${draftAmount("amount")}
      )
      or (
        ${stagedTransactions.draft} ->> 'type' = 'transfer'
        and candidate.type = 'withdrawal'
        and candidate.source_account_id::text
          = ${stagedTransactions.draft} ->> 'fromAccountId'
        and candidate.source_amount = ${draftAmount("sourceAmount")}
      )
      or (
        ${stagedTransactions.draft} ->> 'type' = 'transfer'
        and candidate.type = 'deposit'
        and candidate.destination_account_id::text
          = ${stagedTransactions.draft} ->> 'toAccountId'
        and candidate.destination_amount
          = coalesce(${draftAmount("destinationAmount")}, ${draftAmount("sourceAmount")})
      )
      or (
        ${stagedTransactions.draft} ->> 'type' = 'transfer'
        and candidate.type = 'transfer'
        and candidate.source_account_id::text
          = ${stagedTransactions.draft} ->> 'fromAccountId'
        and candidate.destination_account_id::text
          = ${stagedTransactions.draft} ->> 'toAccountId'
        and candidate.source_amount = ${draftAmount("sourceAmount")}
      )
    )
  order by
    abs(candidate.date - (${stagedTransactions.draft} ->> 'date')::date),
    (candidate.type::text = ${stagedTransactions.draft} ->> 'type') desc,
    candidate.date desc,
    candidate.id
  limit 1
)`;

/**
 * The date cast would raise on a row whose draft holds whatever a CSV put in
 * that column, and those are exactly the rows somebody is in the queue to fix.
 * A `case` is the one construct that promises not to evaluate the branch it
 * does not take.
 *
 * The shape of a date is not enough to make it castable: `2026-02-30` and
 * `2026-13-01` both match the pattern and PostgreSQL refuses both, which took
 * the whole queue down with SQLSTATE 22008 for as long as one such row existed
 * — the queue being the only place that row could be seen and fixed. So the
 * guard asks what validation already decided instead of trying to out-guess the
 * calendar: a row reaches the cast only if nothing filed an issue against its
 * date, and only if its type named one of the union branches. The second term
 * is not redundant. An unrecognized type fails the discriminator, so Zod never
 * reaches the date at all and files nothing against it; such a row would carry
 * a bad date and no date issue.
 */
const guardedByDate = (expression: SQL) => sql`(
  case
    when ${stagedTransactions.draft} ->> 'date' ~ '^\\d{4}-\\d{2}-\\d{2}$'
      and ${stagedTransactions.draft} ->> 'type'
        in ('deposit', 'withdrawal', 'transfer')
      and not exists (
        select 1
        from jsonb_array_elements(${stagedTransactions.validationIssues}) as issue
        where issue ->> 'field' = 'date'
      )
      then ${expression}
  end
)`;

/**
 * The same of a transfer somebody joined, by the half that went into it. The
 * transfer says the other half's day, which may be too far from this one's to
 * be found by. The days are compared as text, because a cast could meet a row
 * that holds no day before the status rules it out.
 */
const likelyJoinedMatch = sql`(
  select half.committed_transaction_id
  from staged_transaction half
  join ledger_transaction entry
    on entry.user_id = half.user_id
    and entry.id = half.committed_transaction_id
    and entry.type = 'transfer'
    and entry.deleted_at is null
  where half.user_id = ${stagedTransactions.userId}
    and half.status = 'joined'
    and half.draft ->> 'date'
      between to_char((${stagedTransactions.draft} ->> 'date')::date - ${LIKELY_DUPLICATE_DAYS}::int, 'YYYY-MM-DD')
      and to_char((${stagedTransactions.draft} ->> 'date')::date + ${LIKELY_DUPLICATE_DAYS}::int, 'YYYY-MM-DD')
    and ${movesWhatHalfDid(sql`half`)}
    and not ${differentOrigins(sql`half.import_origin`)}
  order by half.draft ->> 'date', half.id
  limit 1
)`;

export const likelyDuplicateOfId = guardedByDate(
  sql`coalesce(${likelyCommittedMatch}, ${likelyJoinedMatch})`,
);
const repeatsCommittedRow = sql`${guardedByDate(
  sql`(exists ${likelyCommittedMatch} or exists ${likelyJoinedMatch})`,
)} is true`;

export const possiblyDuplicate = sql`(
  ${stagedTransactions.duplicateOfId} is not null
  or ${repeatsAnotherStagedRow}
  or ${repeatsCommittedRow}
)`;

const draftField = (field: string) => sql`(${stagedTransactions.draft} ->> ${field})`;

/**
 * Whether this row's money is in the books already the way the row says it: as
 * an entry of its own type, as a transfer, or as the half of one that somebody
 * has joined. What is left to decide about such a row is whether to keep it.
 *
 * The type is compared because one bank may give both halves of a payment
 * between its own accounts one reference. Each then matches the other as an
 * exact duplicate, and that is the pair rather than a reason not to offer it.
 * A deleted entry settles nothing: what it held is in no balance.
 */
const settledElsewhere = sql`(
  ${repeatsCommittedRow}
  or exists (
    select 1 from ledger_transaction settled
    where settled.user_id = ${stagedTransactions.userId}
      and settled.id = ${stagedTransactions.duplicateOfId}
      and settled.type::text in (${draftField("type")}, 'transfer')
      and settled.deleted_at is null
  )
  or exists (
    select 1 from staged_transaction half
    where half.user_id = ${stagedTransactions.userId}
      and half.status = 'joined'
        and ${repeatsHalf(sql`half`)}
      and not exists (
        select 1 from ledger_transaction gone
        where gone.user_id = half.user_id
          and gone.id = half.committed_transaction_id
          and gone.deleted_at is not null
      )
  )
)`;

/**
 * Every waiting row that could be one half of a transfer, with what a half is
 * compared by. A split is not one: its parts are filed separately, and a
 * transfer is filed under nothing.
 *
 * `known_as` is the id a turned-down pair is remembered by, which for a row in
 * the queue is its own.
 */
const waitingHalves = (userId: string) => sql`
  select
    'staged' as kind,
    ${stagedTransactions.id} as id,
    ${stagedTransactions.version} as version,
    ${stagedTransactions.id} as known_as,
    ${draftField("type")} as type,
    ${guardedByDate(sql`${draftField("date")}::date`)} as day,
    ${draftField("payee")} as payee,
    ${draftField("description")} as description,
    ${draftField("notes")} as notes,
    case ${draftField("type")}
      when 'deposit' then ${draftField("toAccountId")}
      else ${draftField("fromAccountId")}
    end as account_id,
    ${draftAmount("amount")} as amount,
    ${draftField("categoryId")} as category_id,
    ${draftField("categoryName")} as category_name
  from staged_transaction
  where ${stagedTransactions.userId} = ${userId}
    and ${stagedTransactions.status} = 'staged'
    and ${draftField("type")} in ('deposit', 'withdrawal')
    and jsonb_array_length(${stagedTransactions.validationIssues}) = 0
    and coalesce(jsonb_typeof(${stagedTransactions.draft} -> 'legs'), '') <> 'array'
`;

/** The same of an entry in the books, known as the row it was committed from. */
const committedHalves = (userId: string) => sql`
  select
    'committed' as kind,
    entry.id,
    entry.version,
    coalesce(
      (
        select row.id from staged_transaction row
        where row.user_id = ${userId}
          and row.status = 'committed'
          and row.committed_transaction_id = entry.id
        order by row.id
        limit 1
      ),
      entry.id
    ) as known_as,
    entry.type::text as type,
    entry.date as day,
    entry.payee,
    entry.description,
    entry.notes,
    coalesce(entry.destination_account_id, entry.source_account_id)::text as account_id,
    coalesce(entry.destination_amount, entry.source_amount) as amount,
    entry.category_id::text as category_id,
    null::text as category_name
  from ledger_transaction entry
  where entry.user_id = ${userId}
    and entry.deleted_at is null
    and entry.type in ('deposit', 'withdrawal')
    and entry.leg_count = 0
`;

/** The account a half is on, in use, because a transfer has to be able to write to it. */
const halfAccount = (userId: string, half: SQL) => sql`
  join ledger_account account
    on account.user_id = ${userId}
    and account.id::text = ${half}.account_id
    and account.archived_at is null
`;

const declined = (userId: string, one: SQL, other: SQL) => sql`exists (
  select 1 from declined_transfer declined
  where declined.user_id = ${userId}
    and declined.withdrawal_id = case ${one}.type when 'withdrawal' then ${one}.known_as else ${other}.known_as end
    and declined.deposit_id = case ${one}.type when 'withdrawal' then ${other}.known_as else ${one}.known_as end
)`;

const oppositeWays = (one: SQL, other: SQL) => sql`(
  ${other}.type = case ${one}.type when 'deposit' then 'withdrawal' else 'deposit' end
)`;

/**
 * The ids of the waiting rows that may be one half of a transfer whose other
 * half is here, waiting or in the books: the same money, the other way around,
 * on another account, within `TRANSFER_MATCH_DAYS`.
 *
 * Worked out for the whole queue at once and compared by equality, because the
 * same question asked a row at a time reads every other waiting draft for each
 * of them. Whether either side of a pair is settled elsewhere is asked last,
 * and only of rows that are in one.
 *
 * Both lists are materialized. PostgreSQL cannot tell how many rows a draft's
 * fields will match, expects one, and then reads every entry again for each
 * waiting row: two minutes for a thousand of them over a hundred thousand
 * entries.
 */
export const possibleTransferIds = (userId: string) => sql`(
  with waiting as materialized (
    select half.*, account.currency
    from (${waitingHalves(userId)}) half
    ${halfAccount(userId, sql`half`)}
    where half.day is not null and half.amount is not null
  ),
  entry as materialized (
    select half.*, account.currency
    from (${committedHalves(userId)}) half
    ${halfAccount(userId, sql`half`)}
    where half.day between (select min(day) from waiting) - ${TRANSFER_MATCH_DAYS}::int
      and (select max(day) from waiting) + ${TRANSFER_MATCH_DAYS}::int
  ),
  pair as (
    select one.id, other.id as other_id
    from waiting one
    join (select * from waiting union all select * from entry) other
      on other.amount = one.amount
      and other.currency = one.currency
      and other.account_id <> one.account_id
      and ${oppositeWays(sql`one`, sql`other`)}
      and abs(other.day - one.day) <= ${TRANSFER_MATCH_DAYS}
    where not ${declined(userId, sql`one`, sql`other`)}
  ),
  settled as (
    select ${stagedTransactions.id} as id
    from staged_transaction
    where ${stagedTransactions.userId} = ${userId}
      and ${stagedTransactions.id} in (select id from pair)
      and ${settledElsewhere}
  )
  select pair.id from pair
  where pair.id not in (select id from settled)
    and pair.other_id not in (select id from settled)
)`;

/**
 * The records that may be the other half of one waiting row, best first.
 *
 * Wider, it takes in another currency, where the amounts say nothing, and the
 * pairs and rows the queue would not offer. The rows this one was offered
 * beside count themselves in `also_fits`, so that a page can say the record is
 * wanted twice instead of looking like the answer to both.
 */
export const transferMatchesOf = (
  userId: string,
  half: {
    id: string;
    type: string;
    day: string;
    amount: string;
    currency: string;
    accountId: string;
  },
  { wider, limit }: { wider: boolean; limit: number },
) => sql`
  with subject as (
    select ${half.id}::uuid as known_as, ${half.type}::text as type, ${half.day}::date as day,
      ${half.amount}::numeric as amount, ${half.currency}::text as currency,
      ${half.accountId}::text as account_id
  ),
  waiting as materialized (
    select half.*, account.name as account_name, account.currency
    from (${waitingHalves(userId)}) half
    ${halfAccount(userId, sql`half`)}
    where half.day is not null and half.amount is not null
  ),
  entry as materialized (
    select half.*, account.name as account_name, account.currency
    from (${committedHalves(userId)}) half
    ${halfAccount(userId, sql`half`)}
    where half.day between ${half.day}::date - ${TRANSFER_MATCH_DAYS}::int
      and ${half.day}::date + ${TRANSFER_MATCH_DAYS}::int
  ),
  candidate as (
    select other.*,
      abs(other.day - subject.day) as days_apart,
      other.currency <> subject.currency as other_currency,
      ${declined(userId, sql`subject`, sql`other`)} as declined
    from subject
    join (select * from waiting union all select * from entry) other
      on other.account_id <> subject.account_id
      and ${oppositeWays(sql`subject`, sql`other`)}
      and abs(other.day - subject.day) <= ${TRANSFER_MATCH_DAYS}
      and (
        (other.currency = subject.currency and other.amount = subject.amount)
        ${wider ? sql`or other.currency <> subject.currency` : sql``}
      )
  )
  select candidate.*,
    coalesce(category.name, candidate.category_name) as category_name,
    (
      select count(*)::int from waiting rival
      where rival.id <> ${half.id}::uuid
        and rival.type = ${half.type}::text
        and rival.amount = candidate.amount
        and rival.currency = candidate.currency
        and rival.account_id <> candidate.account_id
        and abs(rival.day - candidate.day) <= ${TRANSFER_MATCH_DAYS}
        and not ${declined(userId, sql`rival`, sql`candidate`)}
    ) as also_fits
  from candidate
  left join category
    on category.user_id = ${userId} and category.id::text = candidate.category_id
  ${
    wider
      ? sql``
      : sql`where not candidate.declined
        and candidate.id not in (
          select ${stagedTransactions.id} from staged_transaction
          where ${stagedTransactions.userId} = ${userId}
            and ${stagedTransactions.id} in (select id from candidate where kind = 'staged')
            and ${settledElsewhere}
        )`
  }
  order by candidate.other_currency, candidate.declined, candidate.days_apart, candidate.day,
    candidate.id
  limit ${limit}
`;
