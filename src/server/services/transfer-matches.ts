import { and, eq, inArray, sql } from "drizzle-orm";
import type { OtherHalfKind } from "../../shared/adjustment.js";
import {
  declineTransferSchema,
  joinTransferSchema,
  MAX_ENTRY_LINKS,
  MAX_ENTRY_TAGS,
  MAX_TRANSFER_MATCHES,
  transactionDraftSchema,
  transferMatchQuerySchema,
  type Actor,
  type DuplicateSideKind,
  type JoinedHalf,
  type JoinTransferInput,
  type TransactionDraft,
  type TransferHalf,
  type TransferJoin,
  type TransferMatches,
} from "../../shared/domain.js";
import { getDb, type DbTransaction, withTransaction } from "../db/client.js";
import {
  categories,
  declinedTransfers,
  ledgerAccounts,
  stagedTransactions,
  transactions,
  type StagedTransactionRow,
} from "../db/schema.js";
import { accountFreeze, readAccountFreeze } from "./accounts.js";
import {
  conflict,
  duplicate,
  notFound,
  staleVersion,
  validationError,
  zodIssues,
} from "./errors.js";
import {
  canonicalDecimal,
  decimal,
  flushDeferredCounts,
  getIdempotent,
  lockIdempotencyKey,
  setIdempotent,
  writeAudit,
  type Executor,
} from "./helpers.js";
import { transferMatchesOf } from "./staged-sql.js";
import {
  lockStagedDraftReferences,
  stageView,
  templateHeldBy,
  validateDraft,
  withFreeze,
} from "./staging.js";
import { legsByTransaction } from "./transaction-legs.js";
import {
  findDuplicate,
  heldSides,
  lockTransactionDuplicateKeys,
  transactionToDraft,
  updateTransaction,
} from "./transactions.js";

/**
 * Two records of one transfer, made into that transfer.
 *
 * A card payment is on the checking account's statement and on the card's, so
 * it arrives as money out and money in, and counts as spending and as income
 * until somebody says it was neither. Nothing here says so for them. What it
 * keeps is what each record said: the one that goes stays on file as a `joined`
 * row, which is how importing its statement again finds it and how undoing the
 * join gives it back.
 */
type Pair = Pick<JoinTransferInput, "stagedId"> & {
  other: { kind: DuplicateSideKind; id: string };
};
type EntryHalf = Exclude<TransactionDraft, { type: "transfer" }>;
type Withdrawal = Extract<TransactionDraft, { type: "withdrawal" }>;
type Deposit = Extract<TransactionDraft, { type: "deposit" }>;

const STAGED_ROW_GONE =
  "That staged row was not found. It may have been committed or deleted already.";
const JOIN_NOT_FOUND = "That join was not found. It may have been undone already.";

const accountOf = (half: EntryHalf) =>
  half.type === "deposit" ? half.toAccountId : half.fromAccountId;

/** A record as one half of a transfer, or why it cannot be one. */
function halfOf(draft: unknown, id: string): EntryHalf {
  const parsed = transactionDraftSchema.safeParse(draft);
  if (!parsed.success) {
    throw validationError("Fix what is wrong with this row before joining it to another.", {
      id,
      issues: zodIssues(parsed.error, draft),
    });
  }
  if (parsed.data.type === "transfer") {
    throw validationError(
      "This is a transfer already. Only a deposit or a withdrawal can be one half of one.",
      { id },
    );
  }
  if (parsed.data.legs) {
    throw validationError(
      "A split is filed under several categories and a transfer under none, so joining it would lose the split. Put it under one category first.",
      { id },
    );
  }
  return parsed.data;
}

type HalfRow = {
  kind: DuplicateSideKind;
  id: string;
  version: number;
  type: EntryHalf["type"];
  day: string;
  payee: string;
  description: string | null;
  notes: string | null;
  account_id: string;
  account_name: string;
  amount: string;
  currency: string;
  category_name: string | null;
};

const halfView = (row: HalfRow): TransferHalf => ({
  kind: row.kind,
  id: row.id,
  version: row.version,
  type: row.type,
  date: row.day,
  payee: row.payee,
  description: row.description,
  notes: row.notes,
  accountId: row.account_id,
  accountName: row.account_name,
  amount: canonicalDecimal(row.amount),
  currency: row.currency,
  categoryName: row.category_name,
});

type Names = {
  accounts: ReadonlyMap<string, { name: string; currency: string }>;
  categories: ReadonlyMap<string, string>;
};

async function namesIn(
  db: Executor,
  actor: Actor,
  drafts: readonly TransactionDraft[],
): Promise<Names> {
  const accountIds = drafts.flatMap((draft) =>
    draft.type === "transfer" ? [draft.fromAccountId, draft.toAccountId] : [accountOf(draft)],
  );
  const categoryIds = drafts.flatMap((draft) => (draft.categoryId ? [draft.categoryId] : []));
  const accounts = await db
    .select({
      id: ledgerAccounts.id,
      name: ledgerAccounts.name,
      currency: ledgerAccounts.currency,
    })
    .from(ledgerAccounts)
    .where(and(eq(ledgerAccounts.userId, actor.userId), inArray(ledgerAccounts.id, accountIds)));
  const named = categoryIds.length
    ? await db
        .select({ id: categories.id, name: categories.name })
        .from(categories)
        .where(and(eq(categories.userId, actor.userId), inArray(categories.id, categoryIds)))
    : [];
  return {
    accounts: new Map(accounts.map((row) => [row.id, row])),
    categories: new Map(named.map((row) => [row.id, row.name])),
  };
}

const describeHalf = (half: EntryHalf, names: Names): JoinedHalf => {
  const account = names.accounts.get(accountOf(half));
  return {
    type: half.type,
    date: half.date,
    payee: half.payee,
    description: half.description ?? null,
    notes: half.notes ?? null,
    accountName: account?.name ?? null,
    amount: canonicalDecimal(half.amount),
    currency: account?.currency ?? null,
    categoryName:
      (half.categoryId ? names.categories.get(half.categoryId) : half.categoryName) ?? null,
  };
};

const waitingRow = async (db: Executor, actor: Actor, id: string) => {
  const [row] = await db
    .select()
    .from(stagedTransactions)
    .where(
      and(
        eq(stagedTransactions.userId, actor.userId),
        eq(stagedTransactions.id, id),
        eq(stagedTransactions.status, "staged"),
      ),
    );
  if (!row) throw notFound(STAGED_ROW_GONE);
  return row;
};

/** The records that may be the other half of one waiting row. None is picked. */
export async function getTransferMatches(
  actor: Actor,
  stagedId: string,
  input: unknown,
): Promise<TransferMatches> {
  const { wider } = transferMatchQuerySchema.parse(input);
  const db = getDb();
  const row = await waitingRow(db, actor, stagedId);
  const half = halfOf(row.draft, row.id);
  const names = await namesIn(db, actor, [half]);
  const described = describeHalf(half, names);
  if (described.accountName === null || described.currency === null) {
    throw validationError("Choose an account for this row before joining it to another.", {
      id: row.id,
    });
  }
  const freeze = await readAccountFreeze(actor);
  const found = await db.execute<
    HalfRow & {
      days_apart: number;
      other_currency: boolean;
      declined: boolean;
      also_fits: number;
    }
  >(
    transferMatchesOf(
      actor.userId,
      {
        id: row.id,
        type: half.type,
        day: half.date,
        amount: canonicalDecimal(half.amount),
        currency: described.currency,
        accountId: accountOf(half),
      },
      { wider, limit: MAX_TRANSFER_MATCHES + 1, frozen: [...freeze.frozen.keys()] },
    ),
  );
  return {
    half: {
      ...described,
      kind: "staged",
      id: row.id,
      version: row.version,
      accountId: accountOf(half),
      accountName: described.accountName,
      currency: described.currency,
    },
    matches: found.rows.slice(0, MAX_TRANSFER_MATCHES).map((match) => ({
      ...halfView(match),
      daysApart: Number(match.days_apart),
      otherCurrency: match.other_currency,
      declined: match.declined,
      alsoFitsCount: match.also_fits,
    })),
    matchesTruncated: found.rows.length > MAX_TRANSFER_MATCHES,
  };
}

type EntryRow = typeof transactions.$inferSelect;
type Halves = {
  staged: StagedTransactionRow;
  other:
    | { kind: "staged"; row: StagedTransactionRow }
    | { kind: "committed"; row: EntryRow; draft: TransactionDraft };
  withdrawal: Withdrawal;
  deposit: Deposit;
};

/** Both records as they are now, or why they cannot be one transfer. */
async function readHalves(db: Executor, actor: Actor, { stagedId, other }: Pair): Promise<Halves> {
  if (other.kind === "staged" && other.id === stagedId) {
    throw validationError("A row cannot be both halves of one transfer.", { id: stagedId });
  }
  const staged = await waitingRow(db, actor, stagedId);
  const mine = halfOf(staged.draft, staged.id);
  let partner: Halves["other"];
  let theirs: EntryHalf;
  if (other.kind === "staged") {
    const row = await waitingRow(db, actor, other.id);
    partner = { kind: "staged", row };
    theirs = halfOf(row.draft, row.id);
  } else {
    const [row] = await db
      .select()
      .from(transactions)
      .where(and(eq(transactions.userId, actor.userId), eq(transactions.id, other.id)));
    if (!row) throw notFound("Transaction not found");
    if (row.deletedAt) {
      throw conflict("That transaction has been deleted. Restore it before joining it.", {
        id: row.id,
      });
    }
    const draft = transactionToDraft(
      row,
      (await legsByTransaction(db, actor, [row.id])).get(row.id),
    );
    partner = { kind: "committed", row, draft };
    theirs = halfOf(draft, row.id);
  }
  const [withdrawal, deposit] = mine.type === "withdrawal" ? [mine, theirs] : [theirs, mine];
  if (withdrawal.type !== "withdrawal" || deposit.type !== "deposit") {
    throw validationError(
      "One half of a transfer is money out and the other is money in. These two go the same way.",
      { stagedId, otherId: other.id },
    );
  }
  if (withdrawal.fromAccountId === deposit.toAccountId) {
    throw validationError("Both of these are on one account. A transfer is between two.", {
      stagedId,
      otherId: other.id,
    });
  }
  const { accounts } = await namesIn(db, actor, [withdrawal, deposit]);
  const [left, arrived] = [withdrawal.fromAccountId, deposit.toAccountId].map(
    (id) => accounts.get(id)?.currency,
  );
  if (left === arrived && !decimal(withdrawal.amount).eq(deposit.amount)) {
    throw validationError(
      "These two amounts differ. Within one currency, a transfer leaves and arrives as one amount.",
      { stagedId, otherId: other.id },
    );
  }
  return { staged, other: partner, withdrawal, deposit };
}

/**
 * What two halves come to as one transfer.
 *
 * The record that stays decides everything only one can say: an entry's own
 * date and payee, because balances have been read off it, and otherwise the
 * withdrawal's, because that is the day the money left. Notes, tags and links
 * are the exception and both are kept, since somebody may have written them.
 */
function transferOf(withdrawal: Withdrawal, deposit: Deposit, kept: EntryHalf): TransactionDraft {
  const gone = kept.type === "withdrawal" ? deposit : withdrawal;
  const notes = [...new Set([kept.notes, gone.notes].filter(Boolean))].join("\n\n");
  const both = (field: "tagIds" | "tagNames" | "links") => [
    ...new Set([...(kept[field] ?? []), ...(gone[field] ?? [])]),
  ];
  const [tagIds, tagNames, links] = [both("tagIds"), both("tagNames"), both("links")];
  for (const [noun, count, most] of [
    ["tags", tagIds.length + tagNames.length, MAX_ENTRY_TAGS],
    ["links", links.length, MAX_ENTRY_LINKS],
  ] as const) {
    if (count <= most) continue;
    throw validationError(
      `Together these two have ${count} ${noun}, and one transaction holds ${most}. Take some off one of them first.`,
      { limit: most, count },
    );
  }
  return {
    type: "transfer",
    date: kept.date,
    payee: kept.payee,
    description: kept.description || gone.description || null,
    notes: (notes.length <= 4_000 ? notes : kept.notes) || null,
    externalId: withdrawal.externalId ?? null,
    destinationExternalId: deposit.externalId ?? null,
    templateId: kept.templateId ?? gone.templateId ?? null,
    tagIds,
    tagNames,
    links,
    fromAccountId: withdrawal.fromAccountId,
    toAccountId: deposit.toAccountId,
    sourceAmount: withdrawal.amount,
    destinationAmount: deposit.amount,
  };
}

/** The category's name beside its id, for a record that may outlive the category. */
async function withCategoryNamed<Half extends EntryHalf>(
  tx: DbTransaction,
  actor: Actor,
  draft: Half,
): Promise<Half> {
  if (!draft.categoryId) return draft;
  const [category] = await tx
    .select({ name: categories.name, kind: categories.kind })
    .from(categories)
    .where(and(eq(categories.userId, actor.userId), eq(categories.id, draft.categoryId)));
  return category ? { ...draft, categoryName: category.name, categoryKind: category.kind } : draft;
}

/** That draft with whichever of the two still means something. */
async function withCategoryFound(
  tx: DbTransaction,
  actor: Actor,
  draft: EntryHalf,
): Promise<EntryHalf> {
  const { categoryId, categoryName, categoryKind, ...rest } = draft;
  if (!categoryId) return draft;
  const [here] = await tx
    .select({ id: categories.id })
    .from(categories)
    .where(and(eq(categories.userId, actor.userId), eq(categories.id, categoryId)));
  return here ? { ...rest, categoryId } : { ...rest, categoryName, categoryKind };
}

const versionOf = (row: { version: number }, expected: number, id: string) => {
  if (row.version !== expected) throw staleVersion({ id, currentVersion: row.version });
};

/** One staged row written at the version it was read at. */
async function writeStage(
  tx: DbTransaction,
  actor: Actor,
  before: StagedTransactionRow,
  values: Partial<typeof stagedTransactions.$inferInsert>,
  operation: string,
) {
  const [after] = await tx
    .update(stagedTransactions)
    .set({ ...values, version: before.version + 1, updatedAt: new Date() })
    .where(
      and(
        eq(stagedTransactions.userId, actor.userId),
        eq(stagedTransactions.id, before.id),
        eq(stagedTransactions.version, before.version),
        eq(stagedTransactions.status, before.status),
      ),
    )
    .returning();
  if (!after) throw staleVersion({ id: before.id });
  await writeAudit(tx, actor, {
    entityType: "staged_transaction",
    entityId: before.id,
    operation,
    before: stageView(before),
    after: stageView(after),
  });
  return after;
}

/** A draft put back in the queue, checked again against the ledger as it is now. */
async function asWaiting(
  tx: DbTransaction,
  actor: Actor,
  draft: unknown,
  importOrigin: string | null,
) {
  const { issues, duplicateOfId, duplicateKey } = await validateDraft(tx, actor, draft, {
    importOrigin,
    keepsWaiting: true,
    storedTemplateId: await templateHeldBy(tx, actor, draft),
  });
  return { draft, validationIssues: issues, duplicateOfId, duplicateKey };
}

/**
 * Refuses a waiting half that a commit would refuse as in the books already.
 *
 * Asked of each half, because the transfer they make carries one date and one
 * payee and would hide the other's.
 */
async function assertNeitherIsHere(tx: DbTransaction, actor: Actor, halves: Halves) {
  const { staged, other, withdrawal, deposit } = halves;
  await lockTransactionDuplicateKeys(tx, actor, [withdrawal, deposit]);
  const waiting = other.kind === "staged" ? [staged, other.row] : [staged];
  const joining = other.kind === "committed" ? other.row.id : undefined;
  for (const row of waiting) {
    const half = halfOf(row.draft, row.id);
    const duplicateOfId = await findDuplicate(tx, actor, half, joining, row.importOrigin);
    if (duplicateOfId) {
      throw duplicate(
        "One of these two looks like a transaction that is in the books already, so joining them would count it twice.",
        { id: row.id, duplicateOfId },
      );
    }
  }
}

/**
 * Makes one transfer of a waiting row and its other half.
 *
 * With another waiting row, that is a waiting transfer, and nothing is in the
 * books until it is committed. With an entry, it is the edit a person would
 * make to that entry, made by the service that makes it, so whatever that edit
 * is refused for refuses this.
 */
export async function joinTransfer(
  actor: Actor,
  input: unknown,
  transaction?: DbTransaction,
): Promise<TransferJoin> {
  const { idempotencyKey, ...request } = joinTransferSchema.parse(input);
  const { stagedId, expectedVersion, other, allowDuplicate } = request;
  let opened: DbTransaction | undefined;
  const joinedAs = await withTransaction(transaction, async (tx) => {
    opened = tx;
    await lockIdempotencyKey(tx, actor, "transfer.join", idempotencyKey);
    const existing = await getIdempotent<TransferJoin>(
      tx,
      actor,
      "transfer.join",
      idempotencyKey,
      request,
    );
    if (existing) return existing;
    // Read once to know what to lock, and again under the locks to act on.
    const first = await readHalves(tx, actor, request);
    await lockStagedDraftReferences(tx, actor, [first.withdrawal, first.deposit]);
    // Both rows in the order a delete of the two takes them.
    const waiting = other.kind === "staged" ? [stagedId, other.id].sort() : [stagedId];
    await tx
      .select({ id: stagedTransactions.id })
      .from(stagedTransactions)
      .where(
        and(eq(stagedTransactions.userId, actor.userId), inArray(stagedTransactions.id, waiting)),
      )
      .orderBy(stagedTransactions.id)
      .for("update");
    const halves = await readHalves(tx, actor, request);
    versionOf(halves.staged, expectedVersion, stagedId);
    versionOf(halves.other.row, other.expectedVersion, other.id);
    const { withdrawal, deposit } = halves;
    if (!allowDuplicate) await assertNeitherIsHere(tx, actor, halves);

    let goes = halves.staged;
    let joined: Partial<typeof stagedTransactions.$inferInsert>;
    let warnings: string[] | undefined;
    if (halves.other.kind === "committed") {
      const kept = halfOf(halves.other.draft, other.id);
      // Both before the edit, which takes away a category nothing else is filed
      // under and moves the entry off the side of the books it was on.
      const joinedDraft = {
        ...(await withCategoryNamed(tx, actor, kept)),
        heldSide: (await heldSides(tx, actor, [other.id])).get(other.id),
      };
      ({ warnings } = await updateTransaction(
        actor,
        other.id,
        {
          draft: transferOf(withdrawal, deposit, kept),
          expectedVersion: other.expectedVersion,
          allowDuplicate,
        },
        { joinedTemplateId: await templateHeldBy(tx, actor, halves.staged.draft) },
        tx,
      ));
      joined = {
        committedTransactionId: other.id,
        joinedIntoId: null,
        joinedDraft,
      };
    } else {
      const own = halfOf(halves.staged.draft, stagedId);
      const kept = own.type === "withdrawal" ? halves.staged : halves.other.row;
      goes = own.type === "withdrawal" ? halves.other.row : halves.staged;
      const draft = transferOf(withdrawal, deposit, withdrawal);
      const transfer = await asWaiting(tx, actor, draft, kept.importOrigin);
      const { validationIssues: issues } = withFreeze(await accountFreeze(tx, actor), {
        ...transfer,
        status: "staged",
      });
      if (issues.length) {
        throw validationError("These two cannot be made one transfer as they are.", {
          id: stagedId,
          issues,
        });
      }
      await writeStage(tx, actor, kept, transfer, "update");
      const joinedDraft = await withCategoryNamed(tx, actor, halfOf(kept.draft, kept.id));
      joined = { joinedIntoId: kept.id, joinedDraft };
    }
    // Named for the same reason: nothing counts a joined row's category as used.
    const draft = await withCategoryNamed(tx, actor, halfOf(goes.draft, goes.id));
    await writeStage(tx, actor, goes, { ...joined, draft, status: "joined" }, "join");
    await forgetDecline(tx, actor, request);
    const response = {
      ...(await describeJoin(tx, actor, goes.id)),
      ...(warnings ? { warnings } : {}),
    };
    await setIdempotent(tx, actor, "transfer.join", idempotencyKey, request, response);
    return response;
  });
  // A transaction it was given is not committed yet, and its owner counts it.
  if (opened && !transaction) flushDeferredCounts(opened);
  return joinedAs;
}

/**
 * The two ids a turned-down pair is kept under: a row's own, and an entry's
 * only where no row was behind it, so that committing one half does not make a
 * new question of a pair already answered (`known_as` in `staged-sql.ts`).
 */
async function knownAs(tx: DbTransaction, actor: Actor, { stagedId, other }: Pair) {
  const [row] =
    other.kind === "staged"
      ? []
      : await tx
          .select({ id: stagedTransactions.id })
          .from(stagedTransactions)
          .where(
            and(
              eq(stagedTransactions.userId, actor.userId),
              eq(stagedTransactions.status, "committed"),
              eq(stagedTransactions.committedTransactionId, other.id),
            ),
          )
          .orderBy(stagedTransactions.id)
          .limit(1);
  return { mine: stagedId, theirs: row?.id ?? other.id };
}

/** Joining two records answers whatever was said about them before. */
async function forgetDecline(tx: DbTransaction, actor: Actor, pair: Pair) {
  const { mine, theirs } = await knownAs(tx, actor, pair);
  await tx
    .delete(declinedTransfers)
    .where(
      and(
        eq(declinedTransfers.userId, actor.userId),
        inArray(declinedTransfers.withdrawalId, [mine, theirs]),
        inArray(declinedTransfers.depositId, [mine, theirs]),
      ),
    );
}

/** Two records that are not one transfer, so that they are not offered as one again. */
export async function declineTransfer(actor: Actor, input: unknown, transaction?: DbTransaction) {
  const pair = declineTransferSchema.parse(input);
  return withTransaction(transaction, async (tx) => {
    const { staged } = await readHalves(tx, actor, pair);
    const { mine, theirs } = await knownAs(tx, actor, pair);
    const own = halfOf(staged.draft, staged.id);
    const isOut = own.type === "withdrawal";
    const answer = {
      withdrawalId: isOut ? mine : theirs,
      depositId: isOut ? theirs : mine,
    };
    const written = await tx
      .insert(declinedTransfers)
      .values({ userId: actor.userId, ...answer })
      .onConflictDoNothing();
    if (written.rowCount) {
      await writeAudit(tx, actor, {
        entityType: "staged_transaction",
        entityId: pair.stagedId,
        operation: "decline_transfer",
        after: { ...answer, payee: own.payee },
      });
    }
    return { stagedId: pair.stagedId, other: pair.other, declined: true as const };
  });
}

/** The row that went, and the transfer the two became, as both are now. */
async function readJoin(db: Executor, actor: Actor, id: string) {
  const [gone] = await db
    .select()
    .from(stagedTransactions)
    .where(
      and(
        eq(stagedTransactions.userId, actor.userId),
        eq(stagedTransactions.id, id),
        eq(stagedTransactions.status, "joined"),
      ),
    );
  if (!gone) throw notFound(JOIN_NOT_FOUND);
  const [kept] = gone.joinedIntoId
    ? await db
        .select()
        .from(stagedTransactions)
        .where(
          and(
            eq(stagedTransactions.userId, actor.userId),
            eq(stagedTransactions.id, gone.joinedIntoId),
          ),
        )
    : [];
  // The entry the waiting transfer became, which it says itself where a
  // replica of the release before this one committed it.
  const entryId = gone.committedTransactionId ?? kept?.committedTransactionId ?? null;
  if (!entryId) {
    if (kept?.status !== "staged") throw notFound(JOIN_NOT_FOUND);
    return { gone, transfer: { kind: "staged" as const, row: kept } };
  }
  const [entry] = await db
    .select()
    .from(transactions)
    .where(and(eq(transactions.userId, actor.userId), eq(transactions.id, entryId)));
  if (!entry) throw notFound(JOIN_NOT_FOUND);
  return { gone, transfer: { kind: "committed" as const, row: entry } };
}

async function describeJoin(db: Executor, actor: Actor, id: string): Promise<TransferJoin> {
  const { gone, transfer } = await readJoin(db, actor, id);
  const halves = [halfOf(gone.draft, gone.id), halfOf(gone.joinedDraft, transfer.row.id)];
  const names = await namesIn(db, actor, halves);
  const [from, to] = ["withdrawal", "deposit"].map((type) =>
    describeHalf(
      halves.find((half) => half.type === type)!,
      names,
    ),
  );
  return {
    id: gone.id,
    transfer: { kind: transfer.kind, id: transfer.row.id, version: transfer.row.version },
    from: from!,
    to: to!,
  };
}

export async function getTransferJoin(actor: Actor, id: string): Promise<TransferJoin> {
  return describeJoin(getDb(), actor, id);
}

/**
 * Gives back the two records a join was made of.
 *
 * The one that went is waiting again. The one that became the transfer says
 * what it said before: a waiting row waits as it did, and an entry is edited
 * back, so what is in the books stays in the books and somebody who wants that
 * half out of them deletes it.
 */
export async function undoTransferJoin(
  actor: Actor,
  id: string,
  expectedVersion: number,
  transaction?: DbTransaction,
) {
  let opened: DbTransaction | undefined;
  const apart = await withTransaction(transaction, async (tx) => {
    opened = tx;
    const first = await readJoin(tx, actor, id);
    await lockStagedDraftReferences(tx, actor, [
      first.gone.draft,
      first.gone.joinedDraft,
      first.transfer.kind === "staged"
        ? first.transfer.row.draft
        : transactionToDraft(first.transfer.row),
    ]);
    const { gone, transfer } = await readJoin(tx, actor, id);
    versionOf(transfer.row, expectedVersion, transfer.row.id);
    const before = halfOf(gone.joinedDraft, transfer.row.id);
    let warnings: string[] | undefined;
    if (transfer.kind === "committed") {
      if (transfer.row.deletedAt) {
        throw conflict("That transfer has been deleted. Restore it before undoing the join.", {
          id: transfer.row.id,
        });
      }
      ({ warnings } = await updateTransaction(
        actor,
        transfer.row.id,
        {
          draft: {
            ...(await withCategoryFound(tx, actor, before)),
            // Said outright, because an edit that says nothing of them keeps
            // the ones the transfer has from both halves.
            tagIds: before.tagIds ?? [],
            links: before.links ?? [],
          },
          expectedVersion,
          // What it goes back to was in the books before anybody joined it.
          allowDuplicate: true,
        },
        {
          apart: {
            heldSide: (gone.joinedDraft as { heldSide?: OtherHalfKind }).heldSide,
            templateId: before.templateId ?? null,
          },
        },
        tx,
      ));
    } else {
      const kept = transfer.row;
      const draft = await withCategoryFound(tx, actor, before);
      await writeStage(
        tx,
        actor,
        kept,
        await asWaiting(tx, actor, draft, kept.importOrigin),
        "update",
      );
    }
    const draft = await withCategoryFound(tx, actor, halfOf(gone.draft, gone.id));
    const back = await writeStage(
      tx,
      actor,
      gone,
      {
        ...(await asWaiting(tx, actor, draft, gone.importOrigin)),
        status: "staged",
        committedTransactionId: null,
        joinedIntoId: null,
        joinedDraft: null,
      },
      "unjoin",
    );
    return {
      staged: { id: back.id, version: back.version },
      other: { kind: transfer.kind, id: transfer.row.id },
      ...(warnings ? { warnings } : {}),
    };
  });
  if (opened && !transaction) flushDeferredCounts(opened);
  return apart;
}

/** The two records a proposed join names, as they are now, and whether either has moved. */
export async function describeProposedJoin(
  db: Executor,
  actor: Actor,
  {
    stagedId,
    expectedVersion,
    other,
  }: Omit<JoinTransferInput, "allowDuplicate" | "idempotencyKey">,
) {
  const rows = await Promise.all([
    halfAsItIs(db, actor, "staged", stagedId),
    halfAsItIs(db, actor, other.kind, other.id),
  ]);
  return {
    stale: rows[0]?.version !== expectedVersion || rows[1]?.version !== other.expectedVersion,
    join: {
      from: rows.find((row) => row?.type === "withdrawal") ?? null,
      to: rows.find((row) => row?.type === "deposit") ?? null,
    },
  };
}

async function halfAsItIs(
  db: Executor,
  actor: Actor,
  kind: DuplicateSideKind,
  id: string,
): Promise<TransferHalf | null> {
  const [row] =
    kind === "staged"
      ? await db
          .select({ version: stagedTransactions.version, draft: stagedTransactions.draft })
          .from(stagedTransactions)
          .where(
            and(
              eq(stagedTransactions.userId, actor.userId),
              eq(stagedTransactions.id, id),
              eq(stagedTransactions.status, "staged"),
            ),
          )
      : (
          await db
            .select()
            .from(transactions)
            .where(
              and(
                eq(transactions.userId, actor.userId),
                eq(transactions.id, id),
                sql`${transactions.deletedAt} is null`,
              ),
            )
        ).map((entry) => ({ version: entry.version, draft: transactionToDraft(entry) }));
  const parsed = transactionDraftSchema.safeParse(row?.draft);
  if (!row || !parsed.success || parsed.data.type === "transfer") return null;
  const half = describeHalf(parsed.data, await namesIn(db, actor, [parsed.data]));
  if (half.accountName === null || half.currency === null) return null;
  return {
    ...half,
    accountName: half.accountName,
    currency: half.currency,
    kind,
    id,
    version: row.version,
    accountId: accountOf(parsed.data),
  };
}
