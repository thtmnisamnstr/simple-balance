import { sql, type SQL } from "drizzle-orm";
import type { AnyPgColumn } from "drizzle-orm/pg-core";
import { LIKELY_DUPLICATE_DAYS, TRANSFER_MATCH_DAYS } from "../../shared/domain.js";
import { stagedTransactions } from "../db/schema.js";
import { foldedPayee } from "./payee-sql.js";
import { arrivedInPart, hasPartOn, partArrived } from "./transaction-legs.js";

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

export const EXTERNAL_KEY = "external:";

/** An amount in a draft, or null where it holds something that is not one. */
export const draftAmount = (field: string, draft: SQL = sql`${stagedTransactions.draft}`) => sql`(
  case
    when ${draft} ->> ${field} ~ ${DRAFT_DECIMAL}
      then (${draft} ->> ${field})::numeric
  end
)`;

/** The parts of a draft's split, or none where it holds something that is not a list of them. */
const draftLegs = (draft: SQL | AnyPgColumn) => sql`case
  when jsonb_typeof(${draft} -> 'legs') = 'array' then ${draft} -> 'legs'
  else '[]'::jsonb
end`;

/** Whether a part of a draft's split is in one of these accounts. */
export const draftHasPartIn = (draft: SQL | AnyPgColumn, accountIds: readonly string[]) =>
  accountIds.length
    ? sql`coalesce(
        jsonb_path_query_array(${draft}, '$.legs[*].accountId') ?| array[${sql.join(
          accountIds.map((id) => sql`${id}::text`),
          sql`, `,
        )}],
        false
      )`
    : sql`false`;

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
  { draft, owner }: { draft: SQL | AnyPgColumn; owner: AnyPgColumn },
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

/**
 * Whether nobody has said what a draft is for, or what one part of it is for.
 *
 * `unfiled` asks the same of a draft that can be offered a category, and reads
 * a name the same way: a category nothing here answers to yet is still somebody
 * saying. A suggestion is not, so a row showing one is here. A balance
 * adjustment is waiting for nobody, so it is not, and neither is a part in an
 * account, which is money that moved.
 */
export const draftUncategorized = (draft: AnyPgColumn) => {
  const legs = draftLegs(draft);
  return sql`(
    coalesce(${draft} ->> 'type', '') <> 'transfer'
    and case
      when jsonb_array_length(${legs}) = 0
        then ${unsaid(sql`${draft}`)}
          and coalesce(${draft} ->> 'adjustment', '') <> 'true'
      else exists (
        select 1 from jsonb_array_elements(${legs}) as leg
        where ${unfiledPart}
      )
    end
  )`;
};

const unsaid = (of: SQL) => sql`(
  coalesce(${of} ->> 'categoryId', '') !~ '\\S'
  and coalesce(${of} ->> 'categoryName', '') !~ '\\S'
)`;
const unfiledPart = sql`${unsaid(sql`leg`)} and leg ->> 'accountId' is null`;

/** Built up rather than cut down: PostgreSQL takes no key out of a draft that is not an object. */
export const draftOfPartsFiled = (draft: AnyPgColumn, categoryId: string | undefined) =>
  sql`jsonb_build_object(
    'tagIds', ${draft} -> 'tagIds',
    'tagNames', ${draft} -> 'tagNames',
    'legs', (
      select jsonb_agg(leg) from jsonb_array_elements(${draftLegs(draft)}) as leg
      where ${categoryId ? sql`leg ->> 'categoryId' = ${categoryId}` : unfiledPart}
    )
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
export const dayOf = (row: SQL) => sql`(
  case
    when ${row}.draft ->> 'date' ~ '^\\d{4}-\\d{2}-\\d{2}$'
      and ${row}.draft ->> 'type' in ('deposit', 'withdrawal', 'transfer')
      and not exists (
        select 1
        from jsonb_array_elements(${row}.validation_issues) as issue
        where issue ->> 'field' = 'date'
      )
      then (${row}.draft ->> 'date')::date
  end
)`;

/**
 * What a draft moves, in the terms every comparison below is made in: what left
 * one account, what reached another, the day and the payee. A transfer is both
 * sides at once, and a deposit or a withdrawal is one of them.
 *
 * One projection for a row in the list and for the whole queue at once, so the
 * badge on a row and the filter that finds it cannot come to compare different
 * things.
 */
const movedBy = ({
  draft,
  key,
  origin,
  standsFor = "whole",
}: {
  draft: SQL;
  key: SQL;
  origin: SQL;
  standsFor?: "whole" | "half";
}) => {
  const field = (name: string) => sql`(${draft} ->> ${name})`;
  const amount = (name: string) => draftAmount(name, draft);
  return sql`
    ${standsFor}::text as stands_for,
    ${key} as duplicate_key,
    case when ${field("type")} = 'transfer'
      then ${EXTERNAL_KEY} || nullif(btrim(${field("destinationExternalId")}), '')
    end as arrival_key,
    ${origin} as origin,
    ${field("type")} as type,
    ${field("date")} as said_day,
    ${foldedPayee(field("payee"))} as payee,
    case when ${field("type")} in ('withdrawal', 'transfer') then ${field("fromAccountId")} end
      as left_account,
    case ${field("type")}
      when 'withdrawal' then ${amount("amount")}
      when 'transfer' then ${amount("sourceAmount")}
    end as left_amount,
    case when ${field("type")} in ('deposit', 'transfer') then ${field("toAccountId")} end
      as reached_account,
    case ${field("type")}
      when 'deposit' then ${amount("amount")}
      when 'transfer' then coalesce(${amount("destinationAmount")}, ${amount("sourceAmount")})
    end as reached_amount,
    null::text as split_account`;
};

/** What these comparisons read of one row in the queue, or of one that would be. */
const readOf = (row: SQL) => sql`
  select
    ${row}.id,
    ${row}.duplicate_of_id,
    ${dayOf(row)} as day,
    ${movedBy({
      draft: sql`${row}.draft`,
      key: sql`${row}.duplicate_key`,
      origin: sql`${row}.import_origin`,
    })}`;

const partsBeside = (account: SQL, part: SQL, arrived: SQL) => {
  const one = sql`case when grouping(${part}) = 0 then sum(${arrived}) end`;
  return sql`
    array_remove(array_agg(${one}) over (partition by ${account}), null) as parts,
    sum(${one}) over (partition by ${account}) as total`;
};

/**
 * What the split a draft holds puts on the statements of the accounts its parts
 * name, a line for each part and one for all of an account's together:
 * `partLines`, for a query.
 */
export const draftPartLines = (draft: SQL) => sql`(
  select said.account, sum(said.arrived) as arrived, grouping(said.place) = 1 as whole,
    case when grouping(said.place) = 0 then max(said.reference) end as reference,
    ${partsBeside(sql`said.account`, sql`said.place`, sql`said.arrived`)}
  from (
    select one.leg ->> 'accountId' as account, one.place,
      nullif(btrim(one.leg ->> 'externalId'), '') as reference,
      case ${draft} ->> 'type'
        when 'withdrawal' then ${draftAmount("amount", sql`one.leg`)}
        when 'deposit' then -${draftAmount("amount", sql`one.leg`)}
      end as arrived
    from jsonb_array_elements(${draftLegs(draft)}) with ordinality as one (leg, place)
    where one.leg ->> 'accountId' is not null
  ) said
  group by grouping sets ((said.account, said.place), (said.account))
  having sum(said.arrived) <> 0
)`;

/**
 * A row for each of those lines, beside the rows for the records themselves and
 * read the same way, so that whatever finds one record repeating another finds a
 * lender's line repeating the part of a payment it is the other end of.
 */
const partRowsOf = (row: SQL) => sql`
  select
    ${row}.id,
    ${row}.duplicate_of_id,
    ${dayOf(row)} as day,
    'part'::text as stands_for,
    ${EXTERNAL_KEY} || part.reference as duplicate_key,
    null::text as arrival_key,
    ${row}.import_origin as origin,
    case when part.arrived > 0 then 'deposit' else 'withdrawal' end as type,
    ${row}.draft ->> 'date' as said_day,
    ${foldedPayee(sql`(${row}.draft ->> 'payee')`)} as payee,
    case when part.arrived < 0 then part.account end as left_account,
    case when part.arrived < 0 then -part.arrived end as left_amount,
    case when part.arrived > 0 then part.account end as reached_account,
    case when part.arrived > 0 then part.arrived end as reached_amount,
    case ${row}.draft ->> 'type'
      when 'withdrawal' then ${row}.draft ->> 'fromAccountId'
      else ${row}.draft ->> 'toAccountId'
    end as split_account`;

/** Those rows of whatever is `named` in `from`. Only a split has any, and few rows are one. */
const withPartRows = ({ named, from, where }: { named: SQL; from: SQL; where: SQL }) => sql`
  ${readOf(named)} from ${from} where ${where}
  union all
  ${partRowsOf(named)}
  from ${from} cross join lateral ${draftPartLines(sql`${named}.draft`)} part
  where ${where} and jsonb_typeof(${named}.draft -> 'legs') = 'array'`;

/**
 * This row of the queue as these comparisons read one, and beside it what its
 * parts say on other accounts. Read again by its id rather than taken from the
 * row being listed, because a cluster refuses a correlated subquery whose own
 * `from` names no table.
 *
 * Whose row it is comes as a value, here and in everything below, and never from
 * the row being listed or the entry beside it. A cluster sends a query to one
 * person's shard only where it can read the person in every part of it; one that
 * asks a row whose it is goes to a planner that refuses `grouping sets`, and then
 * the queue answers nothing at all.
 */
const isThisRow = (userId: string) => sql`
  waiting.user_id = ${userId} and waiting.id = ${stagedTransactions.id}`;
const thisRow = (userId: string) =>
  withPartRows({
    named: sql`waiting`,
    from: sql`staged_transaction waiting`,
    where: isThisRow(userId),
  });
/** The same without its parts, for what is asked of the record and not of its money. */
const thisWhole = (userId: string) => sql`
  ${readOf(sql`waiting`)} from staged_transaction waiting where ${isThisRow(userId)}`;

/**
 * The two records each joined transfer was made of, as their statements have
 * them: `joinedHalvesOf`, for a query. The transfer says one half's day and
 * payee, so the other's are only here, and each statement may bring its own
 * again. A split a line was joined to says its own, so there is only the line.
 */
const joinedHalves = (userId: string) => sql`
  select half.joined_into_id as transfer_id, half.committed_transaction_id as entry_id,
    half.created_at,
    ${movedBy({
      draft: sql`half.draft`,
      key: sql`half.duplicate_key`,
      origin: sql`half.import_origin`,
      standsFor: "half",
    })}
  from staged_transaction half
  where half.user_id = ${userId} and half.status = 'joined'
  union all
  select kept.joined_into_id, kept.committed_transaction_id, kept.created_at,
    ${movedBy({
      draft: sql`kept.joined_draft`,
      key: sql`null::text`,
      // The kept record's origin is the transfer's.
      origin: sql`(
        select transfer.import_origin from staged_transaction transfer
        where transfer.user_id = ${userId} and transfer.id = kept.joined_into_id
      )`,
      standsFor: "half",
    })}
  from staged_transaction kept
  where kept.user_id = ${userId} and kept.status = 'joined'
    and kept.joined_draft -> 'part' is null
`;

/** The other rows still waiting beside this one. */
const waitingBeside = (userId: string) =>
  withPartRows({
    named: sql`beside`,
    from: sql`staged_transaction beside`,
    where: sql`
      beside.user_id = ${userId}
      and beside.status = 'staged'
      and beside.id <> ${stagedTransactions.id}`,
  });

/**
 * Two rows that each carry an origin from a Simple Balance file, and different
 * ones, are two entries the ledger they came from committed separately, so
 * neither repeats the other — the rule `findDuplicate` follows against the
 * books. A row without one is compared as it always was. Equal origins never
 * meet in the queue: a second waiting row for one origin is what
 * `staged_user_import_origin_unique` refuses.
 */
const differentOrigins = (one: SQL, other: SQL) => sql`(
  ${one}.origin is not null and ${other}.origin is not null and ${one}.origin <> ${other}.origin
)`;

/**
 * What a part of a split is compared with: the one line it is the other end of,
 * or the transfer between the same two accounts that says the same as it. Two
 * payments that put the same principal on a loan are two, and a transfer from
 * some other account is no part of either.
 */
const comparable = (one: SQL, other: SQL) => {
  const asPartOf = (part: SQL, row: SQL) => sql`(
    ${part}.stands_for <> 'part'
    or (
      ${row}.stands_for = 'whole'
      and (
        ${row}.type <> 'transfer'
        or ${part}.split_account = ${farSide(part, sql`${row}.left_account`, sql`${row}.reached_account`)}
      )
    )
  )`;
  return sql`${asPartOf(one, other)} and ${asPartOf(other, one)}`;
};

/** The side of a transfer that the split's own account would be, for a part of it. */
const farSide = (part: SQL, left: SQL, reached: SQL) =>
  sql`(case ${part}.type when 'deposit' then ${left} else ${reached} end)`;

/**
 * The ways a record is said to hold the money another one does, as
 * `duplicateClaims` has them for two drafts in hand: the money that left, and
 * the money that arrived. A transfer repeats the payment that is half of it and
 * is repeated by one, and two transfers are one only when both halves agree.
 *
 * Apart rather than one condition with an `or` in it, because each is then an
 * equality PostgreSQL can hash. As one, comparing a queue of 13,800 rows with
 * 200,000 entries read every entry near its date again for every row, and took
 * over a minute.
 */
const sameMoney = (one: SQL, other: SQL) => [
  sql`(
    ${other}.left_account = ${one}.left_account
    and ${other}.left_amount = ${one}.left_amount
    and ${comparable(one, other)}
    and (
      'withdrawal' in (${one}.type, ${other}.type)
      or (
        ${other}.reached_account = ${one}.reached_account
        and ${other}.reached_amount = ${one}.reached_amount
      )
    )
  )`,
  sql`(
    ${other}.reached_account = ${one}.reached_account
    and ${other}.reached_amount = ${one}.reached_amount
    and ${comparable(one, other)}
    and 'deposit' in (${one}.type, ${other}.type)
  )`,
];

/**
 * The ways two rows say one thing, as a commit of both would ask it: under one
 * reference, or the same money on the same day of the same payee. One bank's
 * OFX and its CSV of one month give a line a reference and none, so the stored
 * key alone finds a repeat only in the file it first came from.
 */
const saysTheSame = (one: SQL, other: SQL) => [
  sql`(${other}.duplicate_key = ${one}.duplicate_key)`,
  ...sameMoney(one, other).map(
    (same) =>
      sql`(${other}.said_day = ${one}.said_day and ${other}.payee = ${one}.payee and ${same})`,
  ),
];

const anyOf = (ways: SQL[]) => sql`(${sql.join(ways, sql` or `)})`;
const [MINE, OTHER] = [sql.raw("mine"), sql.raw("other")];
/** Both of a transfer's: its row stores the first it has, and its draft holds the second. */
const OWN_REFERENCES = [sql`mine.duplicate_key`, sql`mine.arrival_key`];

/**
 * The waiting row this one repeats: where that is a half joined into a transfer
 * that is still waiting, the transfer it went into. Every row but that transfer
 * counts the half as waiting, because its statement brought it and may again.
 */
export const stagedRowRepeated = (userId: string) => sql`coalesce(
  (
    select other.id from (${thisRow(userId)}) mine cross join (${waitingBeside(userId)}) other
    join staged_transaction dated on dated.user_id = ${userId}
      and dated.id = other.id
    where ${anyOf(saysTheSame(MINE, OTHER))} and not ${differentOrigins(MINE, OTHER)}
    order by dated.created_at, other.id
    limit 1
  ),
  (
    select other.transfer_id
    from (${thisRow(userId)}) mine, (${joinedHalves(userId)}) other
    where other.entry_id is null and other.transfer_id <> mine.id
      and ${anyOf(saysTheSame(MINE, OTHER))} and not ${differentOrigins(MINE, OTHER)}
    order by other.created_at, other.transfer_id
    limit 1
  )
)`;

/** The row that went into this one when the two were made one transfer. */
export const joinedRowOf = (userId: string) => sql`(
  select half.id from staged_transaction half
  where half.user_id = ${userId}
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
 * somebody turned that line into the first time it was imported. And with the
 * parts of a split, on the account each is in, for the same reason: the lender
 * writes the principal as money that arrived.
 *
 * Advisory only. It badges the queue and opens the review; the strict guard is
 * what still decides whether a commit is refused, because loosening that would
 * start turning down two genuine coffees bought on one card in one week.
 */
const likeAnEntry = (mine: SQL, entryIs: "whole" | "part" = "whole") => {
  const oneLine =
    entryIs === "part"
      ? sql`(
          ${mine}.stands_for = 'whole'
          and (
            ${mine}.type <> 'transfer'
            or entry.split_account = ${farSide(sql`entry`, sql`${mine}.left_account`, sql`${mine}.reached_account`)}
          )
        )`
      : sql`(
          ${mine}.stands_for <> 'part'
          or entry.type::text <> 'transfer'
          or ${mine}.split_account = ${farSide(mine, sql`entry.source_account_id::text`, sql`entry.destination_account_id::text`)}
        )`;
  return [
    sql`(
    entry.source_account_id::text = ${mine}.left_account
    and entry.source_amount = ${mine}.left_amount
    and ${oneLine}
    and (
      'withdrawal' in (${mine}.type, entry.type::text)
      or entry.destination_account_id::text = ${mine}.reached_account
    )
  )`,
    sql`(
    entry.destination_account_id::text = ${mine}.reached_account
    and entry.destination_amount = ${mine}.reached_amount
    and ${oneLine}
    and 'deposit' in (${mine}.type, entry.type::text)
  )`,
  ];
};

/** The same of one entry at a time, where its parts have no rows of their own. */
const likeAPartOf = (userId: string, mine: SQL) => {
  const partIs = (account: SQL, arrived: SQL) => partArrived(userId, sql`entry`, account, arrived);
  return sql`(
  entry.leg_count > 0
  and ${mine}.stands_for = 'whole'
  and case
    when ${mine}.type <> 'transfer' then ${partIs(
      sql`coalesce(${mine}.reached_account, ${mine}.left_account)`,
      sql`coalesce(${mine}.reached_amount, -${mine}.left_amount)`,
    )}
    when entry.type = 'withdrawal' then entry.source_account_id::text = ${mine}.left_account
      and ${partIs(sql`${mine}.reached_account`, sql`${mine}.reached_amount`)}
    else entry.destination_account_id::text = ${mine}.reached_account
      and ${partIs(sql`${mine}.left_account`, sql`-${mine}.left_amount`)}
  end
)`;
};

const fromAnotherEntry = (mine: SQL) => sql`(
  entry.import_origin is not null
  and ${mine}.origin is not null
  and entry.import_origin <> ${mine}.origin
)`;

const inTheBooksNear = (mine: SQL) => sql`
  entry.deleted_at is null
  and entry.date between ${mine}.day - ${LIKELY_DUPLICATE_DAYS}::int
    and ${mine}.day + ${LIKELY_DUPLICATE_DAYS}::int
  and not ${fromAnotherEntry(mine)}
`;

const committedMatch = (userId: string, row: SQL, alike: SQL[]) => sql`(
  select entry.id
  from (${row}) mine, ledger_transaction entry
  where entry.user_id = ${userId}
    and ${inTheBooksNear(MINE)}
    and ${anyOf(alike)}
  order by abs(entry.date - mine.day), (entry.type::text = mine.type) desc, entry.date desc,
    entry.id
  limit 1
)`;
const likelyCommittedMatch = (userId: string) =>
  committedMatch(userId, thisRow(userId), [...likeAnEntry(MINE), likeAPartOf(userId, MINE)]);

/**
 * The same of a transfer somebody joined, by either of the records it was made
 * of. The transfer says one half's day, which may be too far from this row's to
 * be found by. The days are compared as text, because a cast could meet a row
 * that holds no day before the status rules it out.
 */
const nearAJoinedHalf = (mine: SQL, half: SQL) => sql`
  ${half}.said_day
    between to_char(${mine}.day - ${LIKELY_DUPLICATE_DAYS}::int, 'YYYY-MM-DD')
    and to_char(${mine}.day + ${LIKELY_DUPLICATE_DAYS}::int, 'YYYY-MM-DD')
  and not ${differentOrigins(mine, half)}
`;

/**
 * Whether what that half went into is a transfer still, or a split with a part
 * on that account still, and the transfer this row says where it is one itself:
 * two that share a half are two unless they agree on the other one too.
 */
const holdsTheHalf = (mine: SQL, half: SQL, userId: string) => sql`exists (
  select 1 from ledger_transaction entry
  where entry.user_id = ${userId}
    and entry.id = ${half}.entry_id
    and (
      entry.type = 'transfer'
      or ${hasPartOn(userId, sql`entry`, sql`coalesce(${half}.reached_account, ${half}.left_account)`)}
    )
    and entry.deleted_at is null
    and (
      ${mine}.type = ${half}.type
      or (
        entry.source_account_id::text = ${mine}.left_account
        and entry.source_amount = ${mine}.left_amount
        and entry.destination_account_id::text = ${mine}.reached_account
        and entry.destination_amount = ${mine}.reached_amount
      )
    )
)`;

const likelyJoinedMatch = (userId: string) => sql`(
  select other.entry_id
  from (${thisRow(userId)}) mine, (${joinedHalves(userId)}) other
  where ${nearAJoinedHalf(MINE, OTHER)}
    and ${anyOf(sameMoney(MINE, OTHER))}
    and ${holdsTheHalf(MINE, OTHER, userId)}
  order by other.said_day, other.entry_id
  limit 1
)`;

/**
 * The entry a row's own reference is already on. Its day and its amount are not
 * asked about, as a commit does not ask: a bank gives a reference once. A row is
 * compared as it is staged, and this is what says so of one that was waiting
 * before the entry was here.
 */
const referencedMatch = (userId: string) => sql`(
  select entry.id
  from (${thisRow(userId)}) mine, ledger_transaction entry
  where entry.user_id = ${userId}
    and entry.deleted_at is null
    and ${anyOf(
      OWN_REFERENCES.flatMap((own) =>
        [sql`entry.external_id`, sql`entry.destination_external_id`].map(
          (reference) => sql`(
            starts_with(${own}, ${EXTERNAL_KEY})
            and ${reference} = substr(${own}, ${EXTERNAL_KEY.length + 1})
          )`,
        ),
      ),
    )}
    and not ${fromAnotherEntry(MINE)}
  order by abs(entry.date - mine.day), entry.id
  limit 1
)`;

/**
 * The same where a part of a split has the reference. Apart, and from the parts
 * rather than from the entries, because an index answers each and neither would
 * be used for the two asked as one.
 */
const referencedPart = (userId: string) => sql`(
  select entry.id
  from (${thisRow(userId)}) mine, transaction_leg part, ledger_transaction entry
  where part.user_id = ${userId}
    and starts_with(mine.duplicate_key, ${EXTERNAL_KEY})
    and part.external_id = substr(mine.duplicate_key, ${EXTERNAL_KEY.length + 1})
    and entry.user_id = ${userId}
    and entry.id = part.transaction_id
    and entry.deleted_at is null
    and not ${fromAnotherEntry(MINE)}
  order by abs(entry.date - mine.day), entry.id
  limit 1
)`;

export const likelyDuplicateOfId = (userId: string) => sql`coalesce(
  ${referencedMatch(userId)}, ${referencedPart(userId)}, ${likelyCommittedMatch(userId)},
  ${likelyJoinedMatch(userId)}
)`;
/**
 * Without the parts of a split. A line that is the other end of one is in no
 * record of its own yet, and offering to join the two is how it gets there.
 */
const repeatsCommittedRow = (userId: string) => sql`(
  exists ${committedMatch(userId, thisWhole(userId), likeAnEntry(MINE))}
  or exists ${likelyJoinedMatch(userId)}
)`;

/**
 * Rows for a full join to compare. A reference or a side one does not have is
 * its own id here, which is equal to nothing. Left null it would still match
 * nothing, and only after the join had compared every row without one with every
 * other.
 */
const toCompare = (rows: SQL) => sql`
  select id, duplicate_of_id, day, said_day, type, stands_for, payee, origin, left_amount,
    reached_amount, split_account,
    coalesce(duplicate_key, id::text) as duplicate_key,
    coalesce(arrival_key, id::text) as arrival_key,
    coalesce(left_account, id::text) as left_account,
    coalesce(reached_account, id::text) as reached_account
  from (${rows}) one
`;

/**
 * The queue with what its splits put on other accounts, and the halves that went
 * into transfers, each read once for all of it.
 */
const wholeQueue = (userId: string) => sql`
  waiting as materialized (${toCompare(
    withPartRows({
      named: sql`waiting`,
      from: sql`staged_transaction waiting`,
      where: sql`waiting.user_id = ${userId} and waiting.status = 'staged'`,
    }),
  )}),
  half as materialized (${joinedHalves(userId)})
`;

/**
 * What keeps the pairs of a full join and drops the rest, so that it says what
 * a join would.
 *
 * A full join is written for the one thing it cannot be: a loop over every
 * pair. Rows that have just been imported are in no statistics yet, so the
 * planner expects one of them and loops, which for a queue of ten thousand is a
 * hundred million comparisons in the minutes when somebody is certain to be
 * reading it. Two `is not null` would let the planner see the join in it and go
 * back to looping.
 */
const paired = (one: SQL, other: SQL) => sql`num_nonnulls(${one}, ${other}) = 2`;

const matching = (asked: SQL, other: SQL, id: SQL, on: SQL) => sql`
  select mine.id from ${asked} mine full join ${other} on ${on}
  where ${paired(sql`mine.id`, id)}`;

/**
 * Whether this row is in a set worked out for the whole queue.
 *
 * `is true` is what works it out once. A bare `in` is a join to the planner,
 * and the row it expects of a queue nobody has counted is worth a loop, which
 * works the whole set out again for each row there really is.
 */
export const isAmong = (ids: SQL) => sql<boolean>`((${stagedTransactions.id} in ${ids}) is true)`;

const WAITING = sql.raw("waiting");

/** Every way one of the rows asked about repeats one of the others, one query for each. */
const repeatsAmong = (asked: SQL, others: SQL) => [
  ...saysTheSame(MINE, OTHER).map((same) =>
    matching(
      asked,
      sql`${others} other`,
      sql`other.id`,
      sql`${same} and other.id <> mine.id and not ${differentOrigins(MINE, OTHER)}`,
    ),
  ),
  ...saysTheSame(MINE, OTHER).map((same) =>
    matching(
      asked,
      sql`half other`,
      sql`other.transfer_id`,
      sql`${same} and other.entry_id is null and other.transfer_id <> mine.id
        and not ${differentOrigins(MINE, OTHER)}`,
    ),
  ),
];

const unionOf = (queries: SQL[]) => sql.join(queries, sql` union all `);

/**
 * The ids of the waiting rows that repeat another row still waiting.
 *
 * Only a match with the books was recorded before, so two imported copies of
 * one statement were refused at commit while the filter found nothing to show
 * for it.
 *
 * Worked out for the whole queue at once, as `possibleTransferIds` is and for
 * its reason, and used the same way by the flag on a row and by the filter.
 */
export const repeatedInQueueIds = (userId: string) => sql`(
  with ${wholeQueue(userId)}
  ${unionOf(repeatsAmong(WAITING, WAITING))}
)`;

/** The possible duplicates among the rows asked about, for a query that has `wholeQueue`. */
const possibleDuplicates = (userId: string, asked: SQL, others: SQL) => sql`
  entry as materialized (
    select entry.id, entry.type, entry.date, entry.deleted_at, entry.import_origin,
      entry.source_account_id, entry.source_amount,
      entry.destination_account_id, entry.destination_amount
    from ledger_transaction entry
    where entry.user_id = ${userId}
      and entry.date between (select min(day) from ${asked}) - ${LIKELY_DUPLICATE_DAYS}::int
        and (select max(day) from ${asked}) + ${LIKELY_DUPLICATE_DAYS}::int
  ),
  entry_part as materialized (
    select entry.id, line.type, entry.date, entry.deleted_at, entry.import_origin,
      line.source_account_id, line.source_amount,
      line.destination_account_id, line.destination_amount,
      coalesce(entry.source_account_id, entry.destination_account_id)::text as split_account
    from (
      select entry.id, part.account_id, sum(${arrivedInPart(sql`entry`, sql`part`)}) as arrived
      from entry
      join transaction_leg part
        on part.user_id = ${userId} and part.transaction_id = entry.id
        and part.account_id is not null
      group by grouping sets ((entry.id, part.account_id, part.id), (entry.id, part.account_id))
    ) sums
    join entry on entry.id = sums.id
    cross join lateral (
      select
        case when sums.arrived > 0 then 'deposit' else 'withdrawal' end as type,
        case when sums.arrived < 0 then sums.account_id end as source_account_id,
        case when sums.arrived < 0 then -sums.arrived end as source_amount,
        case when sums.arrived > 0 then sums.account_id end as destination_account_id,
        case when sums.arrived > 0 then sums.arrived end as destination_amount
    ) line
    where sums.arrived <> 0
  ),
  referenced as materialized (
    select entry.id, ${EXTERNAL_KEY} || named.reference as duplicate_key,
      entry.import_origin as origin
    from ledger_transaction entry
    cross join lateral (
      select entry.external_id
      union all select entry.destination_external_id
      union all
      select part.external_id from transaction_leg part
      where entry.leg_count > 0 and part.user_id = ${userId}
        and part.transaction_id = entry.id
    ) as named (reference)
    where entry.user_id = ${userId}
      and entry.deleted_at is null
      and named.reference is not null
      -- Asked once, so a queue with no reference in it reads no entries for one.
      and exists (
        select 1 from ${asked} mine
        where ${anyOf(OWN_REFERENCES.map((own) => sql`starts_with(${own}, ${EXTERNAL_KEY})`))}
      )
  )
  select id from ${asked} where duplicate_of_id is not null
  union all ${unionOf(
    OWN_REFERENCES.map((own) =>
      matching(
        asked,
        sql`referenced other`,
        sql`other.id`,
        sql`other.duplicate_key = ${own} and not ${differentOrigins(MINE, OTHER)}`,
      ),
    ),
  )}
  union all ${unionOf(repeatsAmong(asked, others))}
  union all ${unionOf(
    (["whole", "part"] as const).flatMap((entryIs) =>
      likeAnEntry(MINE, entryIs).map((same) =>
        matching(
          asked,
          entryIs === "part" ? sql`entry_part entry` : sql`entry`,
          sql`entry.id`,
          sql`${same} and ${inTheBooksNear(MINE)}`,
        ),
      ),
    ),
  )}
  union all ${unionOf(
    sameMoney(MINE, OTHER).map((same) =>
      matching(
        asked,
        sql`half other`,
        sql`other.entry_id`,
        sql`${same} and ${nearAJoinedHalf(MINE, OTHER)}
          and ${holdsTheHalf(MINE, OTHER, userId)}`,
      ),
    ),
  )}
`;

/**
 * The ids of the waiting rows that are possible duplicates: one the commit has
 * already matched, one that repeats another still waiting, or one that looks
 * like something in the books.
 */
export const possibleDuplicateIds = (userId: string) => sql`(
  with ${wholeQueue(userId)}, ${possibleDuplicates(userId, WAITING, WAITING)}
)`;

/**
 * The same of rows an import would stage, each beside the queue and the rest of
 * its file. They have the queue's columns and are in no table, so whose they
 * are is said by what they are compared with.
 */
export const possibleDuplicatesProposed = (
  userId: string,
  rows: readonly { id: string; draft: unknown; issues: unknown; duplicateKey: string | null }[],
) => sql`
  with ${wholeQueue(userId)},
  sent as materialized (
    select one.*, null::uuid as duplicate_of_id, null::uuid as import_origin
    from jsonb_to_recordset(${JSON.stringify(
      rows.map(({ id, draft, issues, duplicateKey }) => ({
        id,
        draft,
        validation_issues: issues,
        duplicate_key: duplicateKey,
      })),
    )}::jsonb) as one (id uuid, draft jsonb, validation_issues jsonb, duplicate_key text)
  ),
  proposed as materialized (${toCompare(
    withPartRows({ named: sql`sent`, from: sql`sent`, where: sql`true` }),
  )}),
  beside as materialized (select * from waiting union all select * from proposed),
  ${possibleDuplicates(userId, sql.raw("proposed"), sql.raw("beside"))}
`;

const draftField = (field: string) => sql`(${stagedTransactions.draft} ->> ${field})`;

/**
 * Whether this row's money is in the books already the way the row says it: as
 * an entry of its own type, as a transfer, or as the half of one that somebody
 * has joined. What is left to decide about such a row is whether to keep it.
 *
 * The type is compared because one bank may give both halves of a payment
 * between its own accounts one reference. Each then matches the other as an
 * exact duplicate, and that is the pair rather than a reason not to offer it.
 * A split with a part on this row's account is the pair too. A deleted entry
 * settles nothing: what it held is in no balance.
 */
const settledElsewhere = (userId: string) => sql`(
  ${repeatsCommittedRow(userId)}
  or exists (
    select 1 from ledger_transaction settled
    where settled.user_id = ${userId}
      and settled.id = ${stagedTransactions.duplicateOfId}
      and settled.type::text in (${draftField("type")}, 'transfer')
      and settled.deleted_at is null
      and not ${hasPartOn(
        userId,
        sql`settled`,
        sql`coalesce(${draftField("toAccountId")}, ${draftField("fromAccountId")})`,
      )}
  )
  or exists (
    select 1
    from (${thisWhole(userId)}) mine, (${joinedHalves(userId)}) other
    where ${anyOf(saysTheSame(MINE, OTHER))}
      and not exists (
        select 1 from ledger_transaction gone
        where gone.user_id = ${userId}
          and gone.id = other.entry_id
          and gone.deleted_at is not null
      )
  )
)`;

/** `hasRoomForLine`, for a query and the other way about. */
const partHasItsLine = (userId: string, wentInto: SQL, part: SQL) => sql`(
  select case
      when ${part}.arrived = any(${part}.parts) then
        count(*)::int >= cardinality(${part}.parts)
        or count(*) filter (where went.arrived = ${part}.arrived)::int
          >= cardinality(array_positions(${part}.parts, ${part}.arrived))
        or coalesce(bool_or(
          went.arrived <> all(${part}.parts)
          and went.arrived = ${part}.total
        ), false)
      else count(*)::int > 0
    end
  from (
    select case went.draft ->> 'type'
        when 'deposit' then ${draftAmount("amount", sql`went.draft`)}
        else -${draftAmount("amount", sql`went.draft`)}
      end as arrived
    from staged_transaction went
    where went.user_id = ${userId}
      and went.status = 'joined'
      and ${wentInto}
      and coalesce(went.draft ->> 'toAccountId', went.draft ->> 'fromAccountId') = ${part}.account
  ) went
)`;

/**
 * Every waiting row that could be one half of a transfer, with what a half is
 * compared by. A split as a whole is not one: its parts are filed separately,
 * and a transfer is filed under nothing. Each part it has in another account is:
 * the other half is that account's own line for it, and goes into the part.
 * `part_account` names the account, and is null for a record that is a half as
 * it stands.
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
    ${dayOf(sql`staged_transaction`)} as day,
    ${draftField("payee")} as payee,
    ${draftField("description")} as description,
    ${draftField("notes")} as notes,
    case ${draftField("type")}
      when 'deposit' then ${draftField("toAccountId")}
      else ${draftField("fromAccountId")}
    end as account_id,
    ${draftAmount("amount")} as amount,
    ${draftField("categoryId")} as category_id,
    ${draftField("categoryName")} as category_name,
    null::text as part_account,
    null::numeric as split_total
  from staged_transaction
  where ${stagedTransactions.userId} = ${userId}
    and ${stagedTransactions.status} = 'staged'
    and ${draftField("type")} in ('deposit', 'withdrawal')
    and jsonb_array_length(${stagedTransactions.validationIssues}) = 0
    and coalesce(jsonb_typeof(${stagedTransactions.draft} -> 'legs'), '') <> 'array'
  union
  select
    'staged',
    split.id,
    split.version,
    split.id,
    case when part.arrived > 0 then 'withdrawal' else 'deposit' end,
    ${dayOf(sql`split`)},
    split.draft ->> 'payee',
    split.draft ->> 'description',
    split.draft ->> 'notes',
    case split.draft ->> 'type'
      when 'deposit' then split.draft ->> 'toAccountId'
      else split.draft ->> 'fromAccountId'
    end,
    abs(part.arrived),
    null,
    null,
    part.account,
    ${draftAmount("amount", sql`split.draft`)}
  from staged_transaction split
  cross join lateral ${draftPartLines(sql`split.draft`)} part
  where split.user_id = ${userId}
    and split.status = 'staged'
    and split.draft ->> 'type' in ('deposit', 'withdrawal')
    and jsonb_array_length(split.validation_issues) = 0
    and jsonb_typeof(split.draft -> 'legs') = 'array'
    and not ${partHasItsLine(userId, sql`went.joined_into_id = split.id`, sql`part`)}
`;

/** The same of an entry in the books, known as the row it was committed from. */
const committedAs = (userId: string) => sql`coalesce(
  (
    select row.id from staged_transaction row
    where row.user_id = ${userId}
      and row.status = 'committed'
      and row.committed_transaction_id = entry.id
    order by row.id
    limit 1
  ),
  entry.id
)`;
const committedHalves = (userId: string) => sql`
  select
    'committed' as kind,
    entry.id,
    entry.version,
    ${committedAs(userId)} as known_as,
    entry.type::text as type,
    entry.date as day,
    entry.payee,
    entry.description,
    entry.notes,
    coalesce(entry.destination_account_id, entry.source_account_id)::text as account_id,
    coalesce(entry.destination_amount, entry.source_amount) as amount,
    entry.category_id::text as category_id,
    null::text as category_name,
    null::text as part_account,
    null::numeric as split_total
  from ledger_transaction entry
  where entry.user_id = ${userId}
    and entry.deleted_at is null
    and entry.type in ('deposit', 'withdrawal')
    and entry.leg_count = 0
  union
  select
    'committed',
    entry.id,
    entry.version,
    ${committedAs(userId)},
    case when part.arrived > 0 then 'withdrawal' else 'deposit' end,
    entry.date,
    entry.payee,
    entry.description,
    entry.notes,
    coalesce(entry.destination_account_id, entry.source_account_id)::text,
    abs(part.arrived),
    null,
    null,
    part.account,
    coalesce(entry.destination_amount, entry.source_amount)
  from ledger_transaction entry
  cross join lateral (
    select leg.account_id::text as account,
      sum(${arrivedInPart(sql`entry`, sql`leg`)}) as arrived,
      ${partsBeside(sql`leg.account_id`, sql`leg.id`, arrivedInPart(sql`entry`, sql`leg`))}
    from transaction_leg leg
    where leg.user_id = ${userId} and leg.transaction_id = entry.id
      and leg.account_id is not null
    group by grouping sets ((leg.account_id, leg.id), (leg.account_id))
  ) part
  where entry.user_id = ${userId}
    and entry.deleted_at is null
    and entry.type in ('deposit', 'withdrawal')
    and entry.leg_count > 0
    and part.arrived <> 0
    and not ${partHasItsLine(userId, sql`went.committed_transaction_id = entry.id`, sql`part`)}
`;

const amongIds = (value: SQL, ids: readonly string[]) =>
  ids.length
    ? sql`coalesce(${value} in (${sql.join(
        ids.map((id) => sql`${id}`),
        sql`, `,
      )}), false)`
    : sql`false`;

/**
 * Whether something keeps this row out of the books: what was wrong with it when
 * it was last checked, or an account of its, or of a part of it, that a limited
 * plan has frozen since. A freeze is worked out and never stored, so it is asked here.
 */
export const hasIssues = (frozen: readonly string[]) => sql`(
  jsonb_array_length(${stagedTransactions.validationIssues}) > 0
  or ${amongIds(sql`${stagedTransactions.draft} ->> 'fromAccountId'`, frozen)}
  or ${amongIds(sql`${stagedTransactions.draft} ->> 'toAccountId'`, frozen)}
  or ${draftHasPartIn(stagedTransactions.draft, frozen)}
)`;

/**
 * The account a half is on, in use, because a transfer has to be able to write
 * to it: neither archived nor frozen.
 */
const halfAccount = (userId: string, half: SQL, frozen: readonly string[]) => sql`
  join ledger_account account
    on account.user_id = ${userId}
    and account.id::text = ${half}.account_id
    and account.archived_at is null
    and not ${amongIds(sql`${half}.account_id`, frozen)}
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
 * Whether two halves are on the accounts they would have to be on: two of them
 * for a transfer, and for a part of a split the line of the very account that
 * part is in. That line has to be waiting still, because it is what goes. One in
 * the books already is there twice over, and says so as a duplicate.
 */
const couldBePair = (one: SQL, other: SQL) => sql`(
  case
    when ${one}.part_account is not null and ${other}.part_account is not null then false
    when ${one}.part_account is not null
      then ${other}.kind = 'staged' and ${other}.account_id = ${one}.part_account
    when ${other}.part_account is not null
      then ${one}.kind = 'staged' and ${one}.account_id = ${other}.part_account
    else ${other}.account_id <> ${one}.account_id
  end
)`;

/**
 * The ids of the waiting rows that may be one half of a transfer whose other
 * half is here, waiting or in the books: the same money, the other way around,
 * on another account, within `TRANSFER_MATCH_DAYS`. Or that account's own line
 * for a part of a split, or the split.
 *
 * Worked out for the whole queue at once and compared by equality, because the
 * same question asked a row at a time reads every other waiting draft for each
 * of them. Whether either side of a pair is settled elsewhere is asked last,
 * and only of rows that are in one.
 *
 * Both lists are materialized, and joined as `paired` says. PostgreSQL cannot
 * tell how many rows a draft's fields will match, expects one, and then reads
 * every entry again for each waiting row: two minutes for a thousand of them
 * over a hundred thousand entries.
 */
export const possibleTransferIds = (userId: string, frozen: readonly string[]) => sql`(
  with waiting as materialized (
    select half.*, account.currency
    from (${waitingHalves(userId)}) half
    ${halfAccount(userId, sql`half`, frozen)}
    where half.day is not null and half.amount is not null
  ),
  entry as materialized (
    select half.*, account.currency
    from (${committedHalves(userId)}) half
    ${halfAccount(userId, sql`half`, frozen)}
    where half.day between (select min(day) from waiting) - ${TRANSFER_MATCH_DAYS}::int
      and (select max(day) from waiting) + ${TRANSFER_MATCH_DAYS}::int
  ),
  pair as (
    select one.id, other.id as other_id
    from waiting one
    full join (select * from waiting union all select * from entry) other
      on other.amount = one.amount
      and other.currency = one.currency
      and ${couldBePair(sql`one`, sql`other`)}
      and ${oppositeWays(sql`one`, sql`other`)}
      and abs(other.day - one.day) <= ${TRANSFER_MATCH_DAYS}
    where ${paired(sql`one.id`, sql`other.id`)}
      and not ${declined(userId, sql`one`, sql`other`)}
  ),
  settled as (
    select ${stagedTransactions.id} as id
    from (select distinct id from pair) in_a_pair
    join staged_transaction
      on staged_transaction.user_id = ${userId} and staged_transaction.id = in_a_pair.id
    where ${settledElsewhere(userId)}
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
  row: { id: string; day: string; currency: string; accountId: string },
  // One for a deposit or a withdrawal, and one for each part a split has in
  // another account, whose own line is what is looked for.
  halves: readonly { type: string; amount: string; partAccountId: string | null }[],
  { wider, limit, frozen }: { wider: boolean; limit: number; frozen: readonly string[] },
) => sql`
  with subject as (
    select 'staged' as kind, ${row.id}::uuid as known_as, half.type, ${row.day}::date as day,
      half.amount, ${row.currency}::text as currency,
      ${row.accountId}::text as account_id, half.part_account
    from (values ${sql.join(
      halves.map(
        (half) => sql`(${half.type}::text, ${half.amount}::numeric, ${half.partAccountId}::text)`,
      ),
      sql`, `,
    )}) as half (type, amount, part_account)
    where not ${amongIds(sql`${row.accountId}`, frozen)}
  ),
  waiting as materialized (
    select half.*, account.name as account_name, account.currency
    from (${waitingHalves(userId)}) half
    ${halfAccount(userId, sql`half`, frozen)}
    where half.day is not null and half.amount is not null
  ),
  entry as materialized (
    select half.*, account.name as account_name, account.currency
    from (${committedHalves(userId)}) half
    ${halfAccount(userId, sql`half`, frozen)}
    where half.day between ${row.day}::date - ${TRANSFER_MATCH_DAYS}::int
      and ${row.day}::date + ${TRANSFER_MATCH_DAYS}::int
  ),
  candidate as (
    select other.*,
      abs(other.day - subject.day) as days_apart,
      other.currency <> subject.currency as other_currency,
      ${declined(userId, sql`subject`, sql`other`)} as declined
    from subject
    join (select * from waiting union all select * from entry) other
      on ${couldBePair(sql`subject`, sql`other`)}
      and other.id <> ${row.id}::uuid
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
      select count(distinct rival.id)::int from waiting rival
      where rival.id <> ${row.id}::uuid
        and ${oppositeWays(sql`rival`, sql`candidate`)}
        and rival.amount = candidate.amount
        and rival.currency = candidate.currency
        and ${couldBePair(sql`rival`, sql`candidate`)}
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
            and ${settledElsewhere(userId)}
        )`
  }
  order by candidate.other_currency, candidate.declined, candidate.days_apart, candidate.day,
    candidate.id
  limit ${limit}
`;
