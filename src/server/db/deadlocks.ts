/**
 * Whether PostgreSQL ended the transaction to break a deadlock.
 *
 * The second code is what the next statement says after somebody has caught the
 * first and carried on, which Better Auth does while clearing up after a code
 * used twice.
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
