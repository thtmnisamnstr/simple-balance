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
let last: Promise<unknown> = Promise.resolve();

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
    await tx.execute(sql`select pg_advisory_xact_lock(${OAUTH_GRANT_LOCK})`);
    return openTransaction.run(tx, () => write(tx));
  };
  if (transaction) return alone(transaction);
  const turn = last.then(async () => {
    for (let attempt = 1; ; attempt += 1) {
      try {
        return await getDb().transaction(alone);
      } catch (error) {
        if (attempt === ATTEMPTS || !canceledByDeadlock(error)) throw error;
      }
    }
  });
  // The caller is told; whoever is next in line only needs to know it is over.
  last = turn.catch(() => undefined);
  return turn;
}
