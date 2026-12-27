import { and, eq, inArray, sql, type SQL } from "drizzle-orm";
import type { Actor, PayeeMergeResult, PayeeSummary } from "../../shared/domain.js";
import {
  payeeDuplicateGroupSchema,
  payeeListQuerySchema,
  payeeMergeResultSchema,
  payeeMergeSchema,
  payeeNameSchema,
  payeeSummarySchema,
  transactionDraftSchema,
} from "../../shared/domain.js";
import { getDb, type DbTransaction, withTransaction } from "../db/client.js";
import { expectRows } from "../db/fair-share.js";
import {
  recurrences,
  stagedTransactions,
  transactionTemplates,
  transactions,
} from "../db/schema.js";
import { accountFreeze, assertAccountsWritable } from "./accounts.js";
import { chunksOf } from "./batches.js";
import { notFound, validationError } from "./errors.js";
import { isPayee } from "./payee-sql.js";
import { heldAccountIds, legsByTransaction } from "./transaction-legs.js";
import { stagedDuplicateKey } from "./transactions.js";
import {
  auditedRow,
  getIdempotent,
  lockIdempotencyKey,
  lockPayeeNamespace,
  serializeRow,
  setIdempotent,
  writeAudit,
  writeAuditMany,
  type Executor,
} from "./helpers.js";
import { cleanHumanName, cutText, nameSearch, normalizeHumanName } from "../../shared/names.js";

type PayeeCountRow = {
  name: unknown;
  transaction_count: unknown;
  staged_transaction_count: unknown;
};

const canonicalPayeeCache = new WeakMap<
  object,
  { names: Map<string, string>; complete: boolean }
>();

/** Preload canonical names for a bulk operation sharing one transaction. */
export function seedCanonicalPayeeCache(
  tx: DbTransaction,
  canonicalByNormalized: ReadonlyMap<string, string>,
) {
  canonicalPayeeCache.set(tx, {
    names: new Map(canonicalByNormalized),
    complete: true,
  });
}

function count(value: unknown) {
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 0) {
    throw new Error("Database returned an invalid payee reference count");
  }
  return parsed;
}

/**
 * List exact stored spellings. Logical duplicate grouping is deliberately done
 * in JavaScript so Unicode NFKC normalization is identical to browser/import
 * canonicalization rather than dependent on database collation behavior.
 */
export async function payeeSummaries(executor: Executor, actor: Actor) {
  return summariesWhere(executor, actor, sql`true`, sql`true`);
}

/**
 * The one logical payee a name belongs to, rather than all of them.
 *
 * The normalization is spelled out in SQL here and in JavaScript everywhere
 * else. It has to be the same rule, and it is the same rule findDuplicate
 * already uses on the same column, so the two spellings are checked against
 * each other in tests rather than trusted.
 */
export async function payeeSummariesMatching(executor: Executor, actor: Actor, name: string) {
  const rows = await summariesWhere(
    executor,
    actor,
    isPayee(sql`payee`, name),
    isPayee(sql`draft ->> 'payee'`, name),
  );
  // Re-checked with the JavaScript rule before anything groups by it. The SQL
  // spelling exists for the expression indexes and matches it for every name
  // anybody has hit, but PostgreSQL's lower() and [[:space:]] are not
  // character-for-character toLowerCase() and \s — Turkish İ and the NEL
  // control differ — and the dangerous direction is SQL matching MORE than
  // JavaScript would: a group would then hold a spelling the merge's own rule
  // says is a different payee. The filter closes that direction.
  const normalizedName = normalizeHumanName(name);
  return rows.filter((row) => normalizeHumanName(row.name) === normalizedName);
}

async function summariesWhere(
  executor: Executor,
  actor: Actor,
  transactionCondition: SQL,
  stagedCondition: SQL,
) {
  const result = await executor.execute(sql`
    select
      payee_name as name,
      sum(transaction_count)::int as transaction_count,
      sum(staged_transaction_count)::int as staged_transaction_count
    from (
      select
        payee as payee_name,
        count(*)::int as transaction_count,
        0::int as staged_transaction_count
      from ledger_transaction
      where user_id = ${actor.userId}
        and deleted_at is null
        and char_length(trim(payee)) between 1 and 160
        and ${transactionCondition}
      group by payee

      union all

      select
        draft ->> 'payee' as payee_name,
        0::int as transaction_count,
        count(*)::int as staged_transaction_count
      from staged_transaction
      where user_id = ${actor.userId}
        and status = 'staged'
        and jsonb_typeof(draft -> 'payee') = 'string'
        and char_length(trim(draft ->> 'payee')) between 1 and 160
        and ${stagedCondition}
      group by draft ->> 'payee'
    ) as payee_references
    group by payee_name
    order by payee_name
  `);

  return payeeSummarySchema.array().parse(
    (result.rows as PayeeCountRow[])
      .map((row): PayeeSummary => {
        const name = String(row.name);
        const transactionCount = count(row.transaction_count);
        const stagedTransactionCount = count(row.staged_transaction_count);
        return {
          name,
          normalizedName: normalizeHumanName(name),
          transactionCount,
          stagedTransactionCount,
          totalCount: transactionCount + stagedTransactionCount,
        };
      })
      .sort(
        (left, right) =>
          left.normalizedName.localeCompare(right.normalizedName) ||
          left.name.localeCompare(right.name),
      ),
  );
}

export async function listPayees(actor: Actor, input: unknown = {}) {
  const query = payeeListQuerySchema.parse(input ?? {});
  const matches = nameSearch(query.search ?? "");
  const summaries = await payeeSummaries(getDb(), actor);
  return summaries.filter((payee) => matches(payee.normalizedName));
}

export async function listDuplicatePayees(actor: Actor) {
  const summaries = await payeeSummaries(getDb(), actor);
  const grouped = new Map<string, PayeeSummary[]>();
  for (const summary of summaries) {
    const group = grouped.get(summary.normalizedName);
    if (group) group.push(summary);
    else grouped.set(summary.normalizedName, [summary]);
  }

  return payeeDuplicateGroupSchema.array().parse(
    [...grouped.entries()]
      .filter(([, payees]) => payees.length > 1)
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([normalizedName, payees]) => ({
        normalizedName,
        count: payees.length,
        payees: [...payees].sort(preferredPayeeOrder),
      })),
  );
}

/**
 * Which spelling of one payee the ledger treats as the real one.
 *
 * Most used first, and on a tie the one that is already tidy: a name equal to
 * its own cleaned form beats one that only differs by the spaces around it.
 * Written once because two copies of this rule is two answers to the same
 * question, and a duplicate group listing them in a different order than this
 * invites a merge into the untidy spelling.
 */
function preferredPayeeOrder(left: PayeeSummary, right: PayeeSummary) {
  const leftClean = left.name === cleanHumanName(left.name) ? 1 : 0;
  const rightClean = right.name === cleanHumanName(right.name) ? 1 : 0;
  return (
    right.totalCount - left.totalCount ||
    rightClean - leftClean ||
    left.name.localeCompare(right.name)
  );
}

export function preferredPayee(payees: readonly PayeeSummary[]) {
  return [...payees].sort(preferredPayeeOrder)[0];
}

export async function listPayeeSuggestions(actor: Actor, searchInput: unknown) {
  const { search = "" } = payeeListQuerySchema.parse({ search: searchInput });
  const matches = nameSearch(search);
  const grouped = new Map<string, PayeeSummary[]>();
  for (const summary of await payeeSummaries(getDb(), actor)) {
    if (!matches(summary.normalizedName)) continue;
    const group = grouped.get(summary.normalizedName);
    if (group) group.push(summary);
    else grouped.set(summary.normalizedName, [summary]);
  }

  // Ranked by how often each spelling is actually used, then alphabetically to
  // break a tie. It sorted alphabetically alone, which contradicted what both
  // the browser and the MCP tool say this returns — and mattered rather than
  // reading badly: the list is capped at a hundred, so above a hundred payees a
  // name late in the alphabet was never suggested at all, however often it was
  // used. The group's total is the sum of its spellings, since they are one payee.
  const groups = [...grouped.values()].map((payees) => ({
    preferred: preferredPayee(payees)!,
    total: payees.reduce((sum, payee) => sum + payee.totalCount, 0),
  }));
  return groups
    .sort(
      (left, right) =>
        right.total - left.total ||
        left.preferred.normalizedName.localeCompare(right.preferred.normalizedName) ||
        left.preferred.name.localeCompare(right.preferred.name),
    )
    .slice(0, 100)
    .map((group) => cleanHumanName(group.preferred.name));
}

/**
 * Reuse the preferred spelling of an existing logical payee. The caller must
 * hold the tenant payee namespace lock before using the returned value in a
 * mutation.
 */
export async function resolveCanonicalPayee(tx: DbTransaction, actor: Actor, input: string) {
  const cleaned = payeeNameSchema.parse(cleanHumanName(input));
  const normalizedName = normalizeHumanName(cleaned);
  let cache = canonicalPayeeCache.get(tx);
  if (!cache) {
    cache = { names: new Map<string, string>(), complete: false };
    canonicalPayeeCache.set(tx, cache);
  }
  const cached = cache.names.get(normalizedName);
  if (cached) return cached;
  // A seeded cache already holds every payee this tenant has, so a miss in one
  // is a new payee and asking again would answer nothing. Without a seed the
  // one name in hand is asked about directly: this runs on every single
  // transaction write, and grouping the tenant's whole ledger to answer for one
  // payee is a scan per saved entry.
  const matches = cache.complete ? [] : await payeeSummariesMatching(tx, actor, cleaned);
  const resolved = matches.length ? cleanHumanName(preferredPayee(matches)!.name) : cleaned;
  cache.names.set(normalizedName, resolved);
  return resolved;
}

/** PostgreSQL refuses an index entry over 2,704 bytes, and with it every row of the file. */
const WAITING_PAYEE_LIMIT = 500;

export async function canonicalizeStagedDraftPayee(
  tx: DbTransaction,
  actor: Actor,
  input: unknown,
) {
  if (!input || typeof input !== "object" || Array.isArray(input)) return input;
  const draft = input as Record<string, unknown>;
  if (typeof draft.payee !== "string") return input;
  const cleaned = cleanHumanName(draft.payee);
  if (cleaned.length > WAITING_PAYEE_LIMIT) {
    return { ...draft, payee: cutText(cleaned, WAITING_PAYEE_LIMIT) };
  }
  if (!payeeNameSchema.safeParse(cleaned).success) return input;
  return {
    ...draft,
    payee: await resolveCanonicalPayee(tx, actor, cleaned),
  };
}

const waitingFor = (payees: string[]) =>
  and(
    sql`jsonb_typeof(${stagedTransactions.draft} -> 'payee') = 'string'`,
    inArray(sql<string>`${stagedTransactions.draft} ->> 'payee'`, payees),
  );

export async function mergePayees(actor: Actor, input: unknown, transaction?: DbTransaction) {
  const parsed = payeeMergeSchema.parse(input);
  const sourcePayees = [...new Set(parsed.sourcePayees)];
  if (sourcePayees.length !== parsed.sourcePayees.length) {
    throw validationError("Source payees must be unique");
  }
  if (sourcePayees.includes(parsed.targetPayee)) {
    throw validationError("The target payee cannot also be a source payee");
  }
  const idempotencyPayload = {
    sourcePayees,
    targetPayee: parsed.targetPayee,
  };

  // A payee can be on every entry there is, and one transaction renames them all.
  if (!transaction) {
    expectRows(
      (await getDb().$count(
        transactions,
        and(eq(transactions.userId, actor.userId), inArray(transactions.payee, sourcePayees)),
      )) +
        (await getDb().$count(
          stagedTransactions,
          and(eq(stagedTransactions.userId, actor.userId), waitingFor(sourcePayees)),
        )),
    );
  }
  return withTransaction(transaction, async (tx) => {
    await lockIdempotencyKey(tx, actor, "payee.merge", parsed.idempotencyKey);
    const existing = await getIdempotent<PayeeMergeResult>(
      tx,
      actor,
      "payee.merge",
      parsed.idempotencyKey,
      idempotencyPayload,
    );
    if (existing) return existing;

    await lockPayeeNamespace(tx, actor);
    canonicalPayeeCache.delete(tx);
    const requestedPayees = [parsed.targetPayee, ...sourcePayees];
    const transactionRows = await tx
      .select()
      .from(transactions)
      .where(
        and(eq(transactions.userId, actor.userId), inArray(transactions.payee, requestedPayees)),
      )
      .orderBy(transactions.id)
      .for("update");
    const stagedRows = await tx
      .select()
      .from(stagedTransactions)
      .where(and(eq(stagedTransactions.userId, actor.userId), waitingFor(requestedPayees)))
      .orderBy(stagedTransactions.id)
      .for("update");

    const referencedNames = new Set<string>([
      ...transactionRows.map((row) => row.payee),
      ...stagedRows.map((row) => String((row.draft as Record<string, unknown>).payee)),
    ]);
    if (requestedPayees.some((payee) => !referencedNames.has(payee))) {
      throw notFound("One or more payees were not found");
    }

    const transactionRowsBefore = transactionRows.filter((row) => sourcePayees.includes(row.payee));
    // A merge renames a payee on rows all over the ledger and bumps each one's
    // version, and a row on a frozen account is a row that may not change.
    // Refused whole rather than applied to the rest: a merge that left some
    // rows behind would leave two spellings of one payee and report that it
    // had joined them. A part of a split in a frozen account is on it as well.
    const splitLegs = await legsByTransaction(
      tx,
      actor,
      transactionRowsBefore.filter((row) => row.legCount > 0).map((row) => row.id),
    );
    assertAccountsWritable(
      await accountFreeze(tx, actor),
      transactionRowsBefore.flatMap((row) => heldAccountIds(row, splitLegs.get(row.id))),
      sourcePayees.length > 1 ? "payees" : undefined,
    );
    const stagedRowsBefore = stagedRows.filter((row) =>
      sourcePayees.includes(String((row.draft as Record<string, unknown>).payee)),
    );
    const now = new Date();
    const updatedTransactions = transactionRowsBefore.length
      ? await tx
          .update(transactions)
          .set({
            payee: parsed.targetPayee,
            version: sql`${transactions.version} + 1`,
            updatedAt: now,
          })
          .where(
            and(eq(transactions.userId, actor.userId), inArray(transactions.payee, sourcePayees)),
          )
          .returning()
      : [];
    const updatedStages = stagedRowsBefore.length
      ? await tx
          .update(stagedTransactions)
          .set({
            draft: sql`jsonb_set(
              ${stagedTransactions.draft},
              '{payee}',
              to_jsonb(${parsed.targetPayee}::text),
              true
            )`,
            version: sql`${stagedTransactions.version} + 1`,
            updatedAt: now,
          })
          .where(and(eq(stagedTransactions.userId, actor.userId), waitingFor(sourcePayees)))
          .returning()
      : [];

    // What a joined entry said before is what undoing the join puts back, so a
    // spelling left in it would bring the merged one back with it.
    await tx
      .update(stagedTransactions)
      .set({
        joinedDraft: sql`jsonb_set(
          ${stagedTransactions.joinedDraft},
          '{payee}',
          to_jsonb(${parsed.targetPayee}::text)
        )`,
      })
      .where(
        and(
          eq(stagedTransactions.userId, actor.userId),
          eq(stagedTransactions.status, "joined"),
          inArray(sql<string>`${stagedTransactions.joinedDraft} ->> 'payee'`, sourcePayees),
        ),
      );

    const transactionBeforeById = new Map(transactionRowsBefore.map((row) => [row.id, row]));
    await writeAuditMany(
      tx,
      actor,
      updatedTransactions.map((updated) => ({
        entityType: "transaction",
        entityId: updated.id,
        operation: "payee_merge",
        before: auditedRow(transactionBeforeById.get(updated.id)),
        after: auditedRow(updated),
      })),
    );
    // The fingerprint the queue flags repeats by includes the payee, so renaming
    // one leaves it describing a payee the draft no longer has: two rows that
    // have just become identical stop being reported as repeating each other.
    // Only rows whose key is the heuristic one move — a row carrying a bank
    // reference is keyed on that and does not care what the payee is called.
    const rekeyed = updatedStages
      .map((row) => {
        const parsed = transactionDraftSchema.safeParse(row.draft);
        if (!parsed.success) return null;
        const key = stagedDuplicateKey(parsed.data);
        return key === row.duplicateKey ? null : { id: row.id, key };
      })
      .filter((entry): entry is { id: string; key: string } => entry !== null);
    // One statement for each batch: a merge can cover every row ever imported,
    // and a statement takes 65,535 values.
    for (const chunk of chunksOf(rekeyed)) {
      await tx.execute(sql`
        update staged_transaction as s
        set duplicate_key = v.key
        from (values ${sql.join(
          chunk.map((entry) => sql`(${entry.id}::uuid, ${entry.key}::text)`),
          sql`, `,
        )}) as v(id, key)
        where s.id = v.id and s.user_id = ${actor.userId}
      `);
    }

    const stagedBeforeById = new Map(stagedRowsBefore.map((row) => [row.id, row]));
    await writeAuditMany(
      tx,
      actor,
      updatedStages.map((updated) => ({
        entityType: "staged_transaction",
        entityId: updated.id,
        operation: "payee_merge",
        before: auditedRow(stagedBeforeById.get(updated.id)),
        after: auditedRow(updated),
      })),
    );

    // The standing references. A recurrence's shape and a template's draft
    // both carry a payee spelling, and a payee is nothing but its spelling —
    // there is no id to survive the merge. Left alone, a recurrence re-creates
    // the merged-away spelling on its next occurrence and the merge undoes
    // itself; a template refills the form with it. The category merge learned
    // this the hard way for its own references, and the version stays where it
    // is for the reason given there: a merge relabels what the row points at
    // without changing what somebody configured.
    const recurrenceRowsBefore = await tx
      .select()
      .from(recurrences)
      .where(
        and(
          eq(recurrences.userId, actor.userId),
          inArray(sql<string>`${recurrences.shape} ->> 'payee'`, sourcePayees),
        ),
      )
      .orderBy(recurrences.id)
      .for("update");
    const updatedRecurrences = recurrenceRowsBefore.length
      ? await tx
          .update(recurrences)
          .set({
            shape: sql`jsonb_set(
              ${recurrences.shape},
              '{payee}',
              to_jsonb(${parsed.targetPayee}::text),
              true
            )`,
            updatedAt: now,
          })
          .where(
            and(
              eq(recurrences.userId, actor.userId),
              inArray(
                recurrences.id,
                recurrenceRowsBefore.map((row) => row.id),
              ),
            ),
          )
          .returning()
      : [];
    for (const updated of updatedRecurrences) {
      await writeAudit(tx, actor, {
        entityType: "recurrence",
        entityId: updated.id,
        operation: "payee_merge",
        before: serializeRow(recurrenceRowsBefore.find((row) => row.id === updated.id)),
        after: serializeRow(updated),
      });
    }
    // A template's payee is optional, so only rows that carry one match.
    const templateRowsBefore = await tx
      .select()
      .from(transactionTemplates)
      .where(
        and(
          eq(transactionTemplates.userId, actor.userId),
          sql`jsonb_typeof(${transactionTemplates.draft} -> 'payee') = 'string'`,
          inArray(sql<string>`${transactionTemplates.draft} ->> 'payee'`, sourcePayees),
        ),
      )
      .orderBy(transactionTemplates.id)
      .for("update");
    const updatedTemplates = templateRowsBefore.length
      ? await tx
          .update(transactionTemplates)
          .set({
            draft: sql`jsonb_set(
              ${transactionTemplates.draft},
              '{payee}',
              to_jsonb(${parsed.targetPayee}::text),
              true
            )`,
            updatedAt: now,
          })
          .where(
            and(
              eq(transactionTemplates.userId, actor.userId),
              inArray(
                transactionTemplates.id,
                templateRowsBefore.map((row) => row.id),
              ),
            ),
          )
          .returning()
      : [];
    for (const updated of updatedTemplates) {
      await writeAudit(tx, actor, {
        entityType: "transaction_template",
        entityId: updated.id,
        operation: "payee_merge",
        before: serializeRow(templateRowsBefore.find((row) => row.id === updated.id)),
        after: serializeRow(updated),
      });
    }

    const response = payeeMergeResultSchema.parse({
      targetPayee: parsed.targetPayee,
      mergedSourcePayees: sourcePayees,
      updatedTransactionCount: updatedTransactions.length,
      updatedStagedTransactionCount: updatedStages.length,
    });
    await writeAudit(tx, actor, {
      entityType: "payee",
      entityId: parsed.targetPayee,
      operation: "merge",
      before: { sourcePayees },
      after: response,
    });
    await setIdempotent(
      tx,
      actor,
      "payee.merge",
      parsed.idempotencyKey,
      idempotencyPayload,
      response,
    );
    return response;
  });
}
