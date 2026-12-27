import { and, eq, isNotNull, like, or, sql } from "drizzle-orm";
import { z } from "zod";
import { atMost, enter, type Actor } from "../../shared/domain.js";
import { getDb } from "../db/client.js";
import { expectRows } from "../db/fair-share.js";
import { retryingDeadlocks } from "../db/deadlocks.js";
import { oauthTransaction } from "../db/oauth-transaction.js";
import {
  auditEvents,
  categories,
  declinedTransfers,
  idempotencyRecords,
  importBatches,
  ledgerAccounts,
  recurrences,
  reconciliationEntries,
  stagedTransactions,
  transactions,
  user,
  verification,
} from "../db/schema.js";
import { notFound, validationError } from "./errors.js";
import { log } from "../log.js";
import { closeBillingForDeletion, hasLiveSubscription } from "./billing.js";
import { listConnectedApps } from "./connected-apps.js";
import { payeeSummaries } from "./payees.js";

/**
 * Deleting an account, and everything that was in it.
 *
 * Every table that holds somebody's data references auth_user with
 * `on delete cascade`, so removing the person's row removes their ledger with
 * it: accounts, transactions, the postings underneath them, categories and the
 * groups they are filed under, budgets and the amounts set for one period,
 * staged rows, import batches, preferences, idempotency records, audit history,
 * sessions, sign-in methods, and any OAuth grant an agent was holding. That is
 * deliberately the whole mechanism. A hand-written list of tables to empty is a
 * list somebody will forget to add to, and the thing it would forget is
 * somebody's data left behind after they asked for it to be gone.
 *
 * `GROWS_WITH_USE` is not that list. It says what to remove first so that
 * nobody else waits, and a table left off it still goes with the person.
 *
 * What the cascade cannot reach is auth_verification, which has no user column:
 * a pending password reset stores the user id in `value`. Those go explicitly.
 *
 * There is no audit event for this. It would be written to the same table the
 * cascade is about to empty, and a record of the deletion that survives it
 * would be the one piece of the person left behind.
 */

const accountDeletionSchema = z
  .object({
    // Typing the address is the "you meant this" gate. It is the only thing on
    // the screen that cannot be produced by clicking, which is the point: an
    // errant click, a stale tab, or a mis-aimed request cannot supply it.
    // The sentences are written rather than left to Zod (`code/errors.md`
    // 3.3), though the page holds its button until the address matches, so it
    // is a hand-made request that meets them.
    confirmEmail: z
      .string()
      .trim()
      .min(1, enter("your email address"))
      .max(320, atMost("An email address", 320)),
  })
  .strict();

export type OwnDataSummary = {
  accounts: number;
  transactions: number;
  categories: number;
  stagedTransactions: number;
  recurrences: number;
  importBatches: number;
  payees: number;
  connectedAgents: number;
  /**
   * Whether a live subscription goes with the account.
   *
   * A count would be the wrong shape — somebody has one or none — and it is
   * here for a different reason from the rest of this summary. Everything else
   * is a number telling somebody how much they are about to lose; this is the
   * one item that costs money and cannot be undone by re-entering it. Deleting
   * the account cancels it at Stripe, immediately, and nothing restores a
   * canceled subscription.
   */
  activeSubscription: boolean;
};

const countOf = async (query: Promise<{ count: number }[]>) => (await query)[0]?.count ?? 0;

/**
 * What is about to be destroyed, in the terms the person put it there.
 *
 * Shown before the confirmation rather than after, because "this will delete
 * 412 transactions across 6 accounts" is the sentence that makes somebody
 * check they are on the right account.
 */
export async function summarizeOwnData(actor: Actor): Promise<OwnDataSummary> {
  const db = getDb();
  const [accounts, transactionCount, categoryCount, staged, recurring, batches] = await Promise.all(
    [
      countOf(
        db
          .select({ count: sql<number>`count(*)::int` })
          .from(ledgerAccounts)
          .where(
            and(
              eq(ledgerAccounts.userId, actor.userId),
              // The counter-accounts belong to the ledger rather than to the
              // person, and they never appeared in a list, so counting them
              // here would name something they have never seen.
              sql`${ledgerAccounts.systemKind} is null`,
            ),
          ),
      ),
      countOf(
        db
          .select({ count: sql<number>`count(*)::int` })
          .from(transactions)
          .where(eq(transactions.userId, actor.userId)),
      ),
      countOf(
        db
          .select({ count: sql<number>`count(*)::int` })
          .from(categories)
          .where(eq(categories.userId, actor.userId)),
      ),
      countOf(
        db
          .select({ count: sql<number>`count(*)::int` })
          .from(stagedTransactions)
          // The queue, not its history. A committed or discarded row stays in
          // the table as provenance and the transactions it became are already
          // counted, so counting every row told somebody whose queue was empty
          // that thousands of staged rows were about to go.
          .where(
            and(
              eq(stagedTransactions.userId, actor.userId),
              eq(stagedTransactions.status, "staged"),
            ),
          ),
      ),
      countOf(
        db
          .select({ count: sql<number>`count(*)::int` })
          .from(recurrences)
          .where(eq(recurrences.userId, actor.userId)),
      ),
      countOf(
        db
          .select({ count: sql<number>`count(*)::int` })
          .from(importBatches)
          .where(eq(importBatches.userId, actor.userId)),
      ),
    ],
  );

  // Payees are text on transactions rather than rows of their own, so the
  // payee list is what says how many there are. A count written out here once
  // took deleted entries in and left waiting ones out, and named a number the
  // Payees page did not show.
  const payees = (await payeeSummaries(getDb(), actor)).length;
  const connectedAgents = (await listConnectedApps(actor)).length;

  return {
    accounts,
    transactions: transactionCount,
    categories: categoryCount,
    stagedTransactions: staged,
    recurrences: recurring,
    importBatches: batches,
    payees,
    connectedAgents,
    activeSubscription: await hasLiveSubscription(actor),
  };
}

/**
 * What somebody has more of the longer they stay, in an order the foreign keys
 * allow: a staged row may name the transaction it became. A transaction's legs
 * and postings go with it.
 */
const GROWS_WITH_USE = [
  // Ahead of the entries it names, which would otherwise look for theirs one at a time.
  reconciliationEntries,
  stagedTransactions,
  transactions,
  declinedTransfers,
  auditEvents,
  idempotencyRecords,
] as const;

export type AccountDeletionResult = {
  deleted: true;
  removed: OwnDataSummary;
};

export async function deleteOwnAccount(
  actor: Actor,
  input: unknown,
): Promise<AccountDeletionResult> {
  const { confirmEmail } = accountDeletionSchema.parse(input);
  const db = getDb();
  const [owner] = await db
    .select({ id: user.id, email: user.email })
    .from(user)
    .where(eq(user.id, actor.userId))
    .limit(1);
  if (!owner) throw notFound("Account not found");
  if (confirmEmail.toLowerCase() !== owner.email.trim().toLowerCase()) {
    throw validationError("Type the email address on this account to confirm deleting it.");
  }

  // The receipt first, because the next statement changes one of its answers:
  // closing the billing marks the live subscriptions canceled, and
  // `activeSubscription` is what this person held when they asked, not what is
  // left once the asking has been acted on.
  const removed = await summarizeOwnData(actor);

  // Before anything is destroyed, and it refuses rather than warns. The
  // `billing_customer` row cascades away with the user, so a subscription left
  // running at Stripe afterward belongs to nobody: it goes on charging
  // somebody who asked to be forgotten, and reconciliation cannot repair it
  // because it compares Stripe against rows that no longer exist.
  await closeBillingForDeletion(actor);
  expectRows(removed.transactions);

  // One transaction, so it is all of it or none of it, in two halves by who
  // else each one keeps waiting. A hundred thousand entries take seconds to
  // remove, and the end of it holds what other people's sign-ins need: the lock
  // in front of the OAuth tables, and on a cluster every table that hangs off
  // `auth_user`. So what grows with use goes first, where the only rows held
  // are this person's.
  //
  // An entry of theirs being written at the same moment holds their row and
  // waits for one of these, which this then waits for: a deadlock, and the one
  // PostgreSQL ends may be this one.
  await retryingDeadlocks(() =>
    db.transaction(async (tx) => {
      for (const table of GROWS_WITH_USE) {
        await tx.delete(table).where(eq(table.userId, actor.userId));
      }
      await oauthTransaction(
        actor.userId,
        async () => {
          // No user column on this one, so the cascade cannot see it, and three
          // different flows land here holding the id three different ways: a
          // pending password reset stores it bare, while an abandoned account
          // link and an unfinished OAuth authorization store JSON with the id
          // inside — and the link payload carries the address as well. Matching
          // only the bare form left somebody's email behind after they asked to
          // be forgotten.
          //
          // The quoted form is what both JSON shapes have in common, so one
          // `like` beside the equality catches them without parsing a column that
          // is not always JSON.
          await tx
            .delete(verification)
            .where(
              and(
                isNotNull(verification.value),
                or(
                  eq(verification.value, actor.userId),
                  like(verification.value, `%"${actor.userId}"%`),
                ),
              ),
            );
          // Everything else goes with this row.
          await tx.delete(user).where(eq(user.id, actor.userId));
        },
        tx,
      );
    }),
  );

  // Their audit history went with them, so this is the only place left that can
  // say it happened. Deliberately without the address: they asked to be gone.
  const count = (value: number, one: string, many = `${one}s`) =>
    `${value} ${value === 1 ? one : many}`;
  log.info(
    `An account was deleted, with ${count(removed.transactions, "transaction")} ` +
      `across ${count(removed.accounts, "account")}.`,
  );

  return { deleted: true, removed };
}
