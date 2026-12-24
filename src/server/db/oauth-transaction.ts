import { AsyncLocalStorage } from "node:async_hooks";
import { sql } from "drizzle-orm";
import { OAUTH_GRANT_LOCK } from "./advisory-locks.js";
import { type Database, type DbTransaction, getDb } from "./client.js";

/**
 * The one transaction an agent's sign-in is written in.
 *
 * Better Auth rotates a refresh token in several statements of its own, each
 * committed as it goes: the old one is spent, then the new one written. A
 * failure between them leaves an agent holding a spent token and no other,
 * which signs it out. So the library is given `authDatabase`, which is this
 * transaction while one is open, and all of it commits or none does.
 *
 * One at a time across the deployment, because of what a Citus cluster locks.
 * These are reference tables, and a write to one there locks the whole table
 * on every node and then every table it has a foreign key to. Two agents that
 * have nothing to do with each other would take those in different orders, and
 * of twenty-four refreshing together Citus canceled enough to sign out
 * twenty-two. On one node the lock costs an exchange a few milliseconds' wait.
 */
const openTransaction = new AsyncLocalStorage<DbTransaction>();

/** The open OAuth transaction, or the pool when there is none. */
export const oauthDb = (): Database | DbTransaction => openTransaction.getStore() ?? getDb();

/** The database Better Auth's adapter is built over, which asks again on every use. */
export const authDatabase = new Proxy({} as Database, {
  get(_target, property) {
    const database = oauthDb();
    const value: unknown = Reflect.get(database, property);
    return typeof value === "function" ? value.bind(database) : value;
  },
});

/**
 * Whether PostgreSQL ended the transaction to break a deadlock.
 *
 * The second code is what the next statement says after the library has caught
 * the first and carried on, which it does while clearing up after a code used
 * twice.
 */
function canceledByDeadlock(error: unknown): boolean {
  for (let each = error; each; each = (each as { cause?: unknown }).cause) {
    const { code } = each as { code?: unknown };
    if (code === "40P01" || code === "25P02") return true;
  }
  return false;
}

const ATTEMPTS = 3;

/** Runs a transaction again when PostgreSQL ended it to break a deadlock. */
export async function retryingDeadlocks<T>(transaction: () => Promise<T>): Promise<T> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await transaction();
    } catch (error) {
      if (attempt === ATTEMPTS || !canceledByDeadlock(error)) throw error;
    }
  }
}

/**
 * How long a holder may say nothing, and how long anybody waits for one.
 *
 * One lock for the deployment means one lost connection could stop every
 * agent on it. A replica whose machine or network goes away mid-exchange never
 * closes its connection, and PostgreSQL would keep the transaction, and the
 * lock, until TCP gave up: up to two hours. So the server ends a transaction
 * that has gone quiet, which nothing here does for more than an instant, and a
 * wait that has gone on too long is an error its caller can try again.
 */
const QUIET_MS = 15_000;
const LOCK_WAIT_MS = 30_000;

let last: Promise<unknown> = Promise.resolve();

/** Settles with the turn, or once the server would have ended one that hangs. */
const settled = (turn: Promise<unknown>) =>
  new Promise<void>((resolve) => {
    const deadline = setTimeout(resolve, QUIET_MS + 1_000);
    deadline.unref();
    const over = () => {
      clearTimeout(deadline);
      resolve();
    };
    turn.then(over, over);
  });

/**
 * Write to the OAuth tables, alone and all at once.
 *
 * Joins the one already open, and a caller holding a transaction of its own
 * passes it. Otherwise this opens one, after waiting for the others in this
 * process to finish: they wait here rather than on the lock because waiting
 * there holds a connection, and a burst of agents would take the pool.
 *
 * Tried again if a deadlock ends it, so `write` may run more than once and must
 * do nothing the database cannot take back. A 0.2.2 replica beside this one
 * writes the same tables and does not take the lock.
 */
export async function oauthTransaction<T>(
  write: (tx: DbTransaction) => Promise<T>,
  transaction?: DbTransaction,
): Promise<T> {
  const open = openTransaction.getStore();
  if (open) return write(open);
  const alone = async (tx: DbTransaction) => {
    // In this order in one statement, so the wait for the lock is bounded too.
    // Local to the transaction, so the connection goes back as it came.
    await tx.execute(sql`
      select set_config('idle_in_transaction_session_timeout', ${String(QUIET_MS)}, true),
             set_config('lock_timeout', ${String(LOCK_WAIT_MS)}, true),
             pg_advisory_xact_lock(${OAUTH_GRANT_LOCK})
    `);
    return openTransaction.run(tx, () => write(tx));
  };
  if (transaction) return alone(transaction);
  const before = last;
  const turn = before.then(() => retryingDeadlocks(() => getDb().transaction(alone)));
  // The caller is told how it went; whoever is next only needs it to be over.
  // On a connection that hangs it never would be, so the next stops waiting
  // here after a while and asks for the lock, which is what keeps them apart.
  // Timed from when the turn begins: a long line is not a turn that hangs.
  last = before.then(() => settled(turn));
  return turn;
}
