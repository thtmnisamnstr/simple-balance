import { AsyncLocalStorage } from "node:async_hooks";
import { sql } from "drizzle-orm";
import { OAUTH_GRANT_LOCK } from "./advisory-locks.js";
import { type Database, type DbTransaction, getDb } from "./client.js";
import { retryingDeadlocks } from "./deadlocks.js";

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

/** The last turn taken in each line, by whose it is, and in the one everybody shares. */
const lines = new Map<string | typeof EVERYBODY, Promise<unknown>>();
const EVERYBODY = Symbol("everybody");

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
 * Run `work` once what came before it in one line is over.
 *
 * The caller is told how it went; whoever is next only needs it to be over. On
 * a connection that hangs it never would be, so the next stops waiting here
 * after a while and asks for the lock, which is what keeps them apart. Timed
 * from when the turn begins: a long line is not a turn that hangs.
 */
function inLine<T>(line: string | typeof EVERYBODY, work: () => Promise<T>): Promise<T> {
  const before = lines.get(line) ?? Promise.resolve();
  const turn = before.then(work);
  const over = before.then(() => settled(turn));
  lines.set(line, over);
  void over.then(() => {
    if (lines.get(line) === over) lines.delete(line);
  });
  return turn;
}

/**
 * Write to the OAuth tables, alone and all at once.
 *
 * Joins the one already open, and a caller holding a transaction of its own
 * passes it. Otherwise this opens one, after waiting for the others in this
 * process to finish: they wait here rather than on the lock because waiting
 * there holds a connection, and a burst of agents would take the pool.
 *
 * `person` is whose agent it is for, and null only for work that is nobody's.
 * A person's own turns wait for each other before any joins the shared line, so
 * an agent that sends the same request a hundred times is one turn ahead of
 * somebody else rather than a hundred.
 *
 * Tried again if a deadlock ends it, so `write` may run more than once and must
 * do nothing the database cannot take back. A 0.2.2 replica beside this one
 * writes the same tables and does not take the lock.
 */
export async function oauthTransaction<T>(
  person: string | null,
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
  const turn = () => inLine(EVERYBODY, () => retryingDeadlocks(() => getDb().transaction(alone)));
  return person ? inLine(person, turn) : turn();
}
