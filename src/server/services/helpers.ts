import { createHash } from "node:crypto";
import { Decimal } from "decimal.js";
import { MAX_BULK_SELECTION_ENTRIES, type Actor } from "../../shared/domain.js";
import { getDb, type Database, type DbTransaction } from "../db/client.js";
import { auditEvents, idempotencyRecords } from "../db/schema.js";
import { and, eq, lt, or, sql } from "drizzle-orm";
import { conflict, validationError, walkingWhatWasSent } from "./errors.js";
import { idempotencyReplays } from "../metrics.js";
import { IDEMPOTENCY_SWEEP_BATCH, configuredIdempotencyRetentionHours } from "../config-limits.js";

export type Executor = Database | DbTransaction;

// A stored numeric(44,18) can carry 44 significant digits. Intermediate
// operations need additional headroom: in particular, an FX quotient may have
// up to 44 integer digits before it is rejected as unstoreable and still needs
// 18 fractional digits to be rounded correctly.
Decimal.set({
  precision: 80,
  rounding: Decimal.ROUND_HALF_UP,
});

export const decimal = (value: string | Decimal) => new Decimal(value);

/**
 * Whether two stored values mean the same thing to every screen.
 *
 * Amounts compare as numbers, because a numeric column hands back eighteen
 * places and a request as many as somebody typed. Blank, empty and absent all
 * read as "nothing here", so a form sending `""` for a field the row holds as
 * null is not a change. Objects compare by content with their keys sorted,
 * because a JSON column does not keep the order it was written in.
 */
export function sameStoredValue(left: unknown, right: unknown, numeric = false): boolean {
  const blank = (value: unknown) => value === null || value === undefined || value === "";
  if (blank(left) || blank(right)) return blank(left) && blank(right);
  if (numeric) return decimal(String(left)).equals(String(right));
  if (left instanceof Date || right instanceof Date) {
    return new Date(left as string).getTime() === new Date(right as string).getTime();
  }
  if (typeof left === "object" || typeof right === "object") {
    return walkingWhatWasSent(() => stableJson(left) === stableJson(right));
  }
  return left === right;
}

function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.keys(value)
      .filter((key) => (value as Record<string, unknown>)[key] !== undefined)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${stableJson((value as Record<string, unknown>)[key])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value);
}

/**
 * Whether applying a patch would leave the row exactly as it is.
 *
 * An edit that changes nothing writes nothing: no new version, no audit entry.
 * A bumped version is not free — every other form holding the record goes
 * stale and refuses its next save over a change nobody made — and an audit
 * entry whose before and after agree is a record of nothing. A key the patch
 * leaves out is a field the edit leaves alone, so only the keys it carries are
 * compared.
 */
export function patchChangesNothing(
  stored: Record<string, unknown>,
  patch: Record<string, unknown>,
  numericKeys: readonly string[] = [],
) {
  return Object.entries(patch).every(
    ([key, value]) =>
      value === undefined || sameStoredValue(stored[key], value, numericKeys.includes(key)),
  );
}

const DRAFT_AMOUNT = /^-?\d{1,44}(?:\.\d{1,18})?$/;
const DRAFT_AMOUNT_FIELDS = new Set(["amount", "sourceAmount", "destinationAmount"]);

/**
 * A draft in the form two of them are compared in, for `patchChangesNothing`.
 *
 * A draft is JSON kept the way whoever wrote it sent it. A form sends every
 * field, the blank ones as null, and a file or an agent leaves those out, so the
 * two said the same thing and a save nobody had typed into still wrote a version.
 * Null, blank and an empty list are dropped as absent, an amount is one number
 * however many places it has, and a transfer that received what was sent says so
 * by saying nothing. Between two currencies that last one is a real difference,
 * and the row's own issues change with it.
 */
export const comparableDraft = (draft: unknown): unknown =>
  walkingWhatWasSent(() => withoutBlanks(draft));

function withoutBlanks(draft: unknown): unknown {
  if (Array.isArray(draft)) return draft.map(withoutBlanks);
  if (!draft || typeof draft !== "object") return draft;
  const said: Record<string, unknown> = {};
  for (const [field, value] of Object.entries(draft)) {
    if (value === null || value === undefined || value === "") continue;
    if (Array.isArray(value) && !value.length) continue;
    said[field] =
      DRAFT_AMOUNT_FIELDS.has(field) && typeof value === "string" && DRAFT_AMOUNT.test(value)
        ? canonicalDecimal(value)
        : withoutBlanks(value);
  }
  if (said.sourceAmount === said.destinationAmount) delete said.destinationAmount;
  return said;
}

export function canonicalDecimal(value: string | Decimal): string {
  const result = decimal(value)
    .toFixed(18)
    .replace(/\.?0+$/, "");
  return result === "-0" ? "0" : result;
}

const currenciesKnown = new Set(Intl.supportedValuesOf("currency"));

/**
 * How many decimals a currency is spent in. A code `Intl` does not know is a
 * crypto asset, where two would round a real amount to nothing, and three
 * letters do not make BTC one it knows.
 */
export const currencyPlaces = (currency: string) =>
  currenciesKnown.has(currency)
    ? (new Intl.NumberFormat("en", { style: "currency", currency }).resolvedOptions()
        .maximumFractionDigits ?? 2)
    : 8;

/**
 * What says, in somebody's history, where a record came from. A form and a
 * tool create with `create`; adding a Simple Balance file passes its own, the
 * way a CSV import's categories say `create_from_csv`, so the Activity page can
 * tell a record somebody made from one a file brought.
 */
export type CreateAuditOptions = { readonly auditOperation?: string };

export async function writeAudit(
  tx: DbTransaction,
  actor: Actor,
  event: {
    entityType: string;
    entityId: string;
    operation: string;
    before?: unknown;
    after?: unknown;
  },
) {
  await tx.insert(auditEvents).values({
    userId: actor.userId,
    actorSource: actor.source,
    clientId: actor.clientId,
    entityType: event.entityType,
    entityId: event.entityId,
    operation: event.operation,
    before: event.before ?? null,
    after: event.after ?? null,
  });
}

/**
 * Write many audit events in one statement.
 *
 * A CSV import records one event per staged row. Sent one at a time that is a
 * round trip per row on top of the insert it describes, which is half the
 * write cost of an import for no benefit: they all land in the same
 * transaction and either commit together or not at all.
 */
export async function writeAuditMany(
  tx: DbTransaction,
  actor: Actor,
  events: readonly {
    entityType: string;
    entityId: string;
    operation: string;
    before?: unknown;
    after?: unknown;
  }[],
) {
  if (!events.length) return;
  const CHUNK = 500;
  for (let start = 0; start < events.length; start += CHUNK) {
    await tx.insert(auditEvents).values(
      events.slice(start, start + CHUNK).map((event) => ({
        userId: actor.userId,
        actorSource: actor.source,
        clientId: actor.clientId,
        entityType: event.entityType,
        entityId: event.entityId,
        operation: event.operation,
        before: event.before ?? null,
        after: event.after ?? null,
      })),
    );
  }
}

export async function getIdempotent<T>(
  tx: DbTransaction,
  actor: Actor,
  operation: string,
  key: string,
  requestPayload: unknown,
): Promise<T | null> {
  const [record] = await tx
    .select({
      requestHash: idempotencyRecords.requestHash,
      response: idempotencyRecords.response,
    })
    .from(idempotencyRecords)
    .where(
      and(
        eq(idempotencyRecords.userId, actor.userId),
        eq(idempotencyRecords.operation, operation),
        eq(idempotencyRecords.key, key),
      ),
    )
    .limit(1);
  if (record && record.requestHash !== idempotencyRequestHash(requestPayload)) {
    throw conflict("This idempotency key was already used with a different request", { operation });
  }
  // Counted here rather than at each call site, because this is the one place
  // that knows a replay happened: every caller above treats a stored response
  // and a fresh one identically, which is the point of the record and also why
  // a client retrying every write would otherwise be invisible. Below the
  // conflict check, so a key reused with a different request counts as the
  // refusal it is rather than as a replay it is not.
  if (record) idempotencyReplays.inc({ operation });
  return (record?.response as T | undefined) ?? null;
}

/**
 * Counts that belong to a transaction somebody else will commit.
 *
 * `ledger_writes_total` names the books rather than the traffic, so a count
 * that stands for a write that rolled back is a lie about the books. Every
 * service already counts after *its* transaction settles — but every MCP write
 * hands the service a transaction the transport opened, so "after the service
 * returns" is several statements before the commit. The transport still has an
 * idempotency record to write and the commit itself to survive.
 *
 * Keyed on the transaction object in a `WeakMap`, which is what makes this
 * safe. A module-level queue would be shared between concurrent requests and
 * one request could flush another's counts — the worse bug the comment at the
 * first of these call sites was right to refuse. Two requests hold two
 * transaction objects, so there is nothing to share, and the entry goes when
 * the transaction is collected whether anybody flushed it or not.
 */
const deferredCounts = new WeakMap<DbTransaction, (() => void)[]>();

/**
 * Count now if this call owns its transaction, or when the owner commits.
 *
 * `transaction === undefined` means the service opened its own and has already
 * committed by the time it counts, which is what every caller but MCP does.
 */
export function countAfterCommit(transaction: DbTransaction | undefined, count: () => void) {
  if (transaction === undefined) {
    count();
    return;
  }
  deferredCounts.set(transaction, [...(deferredCounts.get(transaction) ?? []), count]);
}

/**
 * Flush what a committed transaction earned. Called by whoever opened it, after
 * it has committed — never inside, or the rollback case is exactly the one this
 * exists to get right.
 */
export function flushDeferredCounts(transaction: DbTransaction) {
  for (const count of deferredCounts.get(transaction) ?? []) count();
  deferredCounts.delete(transaction);
}

/** What was earned inside a savepoint, once it holds: the transaction around it answers for it. */
export function handUpDeferredCounts(savepoint: DbTransaction, around: DbTransaction) {
  for (const count of deferredCounts.get(savepoint) ?? []) countAfterCommit(around, count);
  deferredCounts.delete(savepoint);
}

function canonicalizeRequestPayload(value: unknown): unknown {
  if (value === undefined) return undefined;
  if (value === null || typeof value === "string" || typeof value === "boolean") {
    return value;
  }
  if (typeof value === "number") {
    if (!Number.isFinite(value)) {
      throw new TypeError("Idempotency payload numbers must be finite");
    }
    return value;
  }
  if (value instanceof Date) return value.toISOString();
  if (Array.isArray(value)) {
    return value.map((item) => canonicalizeRequestPayload(item) ?? null);
  }
  if (typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value)
        .filter(([, item]) => item !== undefined)
        .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
        .map(([key, item]) => [key, canonicalizeRequestPayload(item)]),
    );
  }
  throw new TypeError(`Unsupported idempotency payload value: ${typeof value}`);
}

export function idempotencyRequestHash(requestPayload: unknown): string {
  const canonicalPayload = walkingWhatWasSent(() =>
    JSON.stringify(canonicalizeRequestPayload(requestPayload)),
  );
  if (canonicalPayload === undefined) {
    throw new TypeError("Idempotency payload must be JSON serializable");
  }
  return createHash("sha256").update(canonicalPayload).digest("hex");
}

/**
 * Whether PostgreSQL refused a write for breaking the unique index or
 * constraint whose name starts with `name`.
 *
 * By prefix rather than by equality, because a Citus cluster gives each shard's
 * copy of an index the name with the shard's number after it —
 * `transaction_user_import_origin_unique_102220` — and the refusal names the
 * copy that refused. Read off `cause` as well as the error itself, because
 * Drizzle wraps the driver's error and the code and the name are on the
 * original, one level down (`isMissingUserViolation` in `billing.ts` found that
 * against a real PostgreSQL).
 */
export function isUniqueViolation(error: unknown, name: string): boolean {
  const candidates = [error, (error as { cause?: unknown } | null)?.cause];
  return candidates.some((candidate) => {
    const code = (candidate as { code?: unknown } | null)?.code;
    const constraint = (candidate as { constraint?: unknown } | null)?.constraint;
    return code === "23505" && typeof constraint === "string" && constraint.startsWith(name);
  });
}

/**
 * Serialize an idempotent operation before reading its stored response.
 *
 * The operation name deliberately matches the domain operation used by MCP's
 * outer idempotency record. PostgreSQL transaction advisory locks are
 * reentrant, so an MCP mutation and the service it calls may safely acquire the
 * same key on the same transaction.
 */
export async function lockIdempotencyKey(
  tx: DbTransaction,
  actor: Actor,
  operation: string,
  key: string,
) {
  await tx.execute(
    sql`select pg_advisory_xact_lock(hashtextextended(${`${actor.userId}:${operation}:${key}`}, 0))`,
  );
}

/**
 * Which advisory locks a transaction has already taken.
 *
 * These are xact locks: PostgreSQL holds them until commit and taking one twice
 * in the same transaction does nothing. Asking again was therefore a round trip
 * that could only ever return immediately, which is invisible on one row and
 * expensive on twelve thousand: a CSV import re-took the same account, category
 * and payee locks for every row it staged.
 *
 * Keyed on the transaction object itself, so the memo cannot outlive it or leak
 * into another one.
 */
const locksHeld = new WeakMap<object, Set<string>>();

async function takeTransactionLock(tx: DbTransaction, lockKey: string) {
  let held = locksHeld.get(tx as object);
  if (!held) {
    held = new Set();
    locksHeld.set(tx as object, held);
  }
  if (held.has(lockKey)) return;
  await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${lockKey}, 0))`);
  held.add(lockKey);
}

/**
 * A search box's text as a LIKE pattern that means what was typed.
 *
 * `%` and `_` are wildcards to PostgreSQL and ordinary characters to whoever
 * typed them. Interpolating raw text turns a search for "50% off" into one that
 * matches every row with "50" then anything then " off", and a search for a
 * single `%` into a full scan that matches the whole table. Backslash is
 * escaped first because it is the escape character itself.
 */
export function likePattern(search: string) {
  return `%${search.replace(/[\\%_]/g, (character) => `\\${character}`)}%`;
}

/**
 * Refuses a range that ends before it starts.
 *
 * Every read over a range asks this. The transaction list, the queue and the
 * summary did not, and answered with an empty list or with zeros, which reads
 * as a fact about the ledger rather than as two dates the wrong way round.
 */
export function assertRangeInOrder(range: {
  readonly start?: string | undefined;
  readonly end?: string | undefined;
}) {
  if (range.start && range.end && range.start > range.end) {
    throw validationError("Start date must be on or before end date");
  }
}

/**
 * The one sentence every path that refuses an oversized set says.
 *
 * The cap is the same everywhere on purpose. A person who has met it on a mass
 * edit should not have to discover a different number on an import or a mass
 * delete, and a caller that has to split its work should be able to split it
 * the same way each time.
 */
export function exceedsBulkSelectionCap(noun: string) {
  return (
    `That covers more than ${MAX_BULK_SELECTION_ENTRIES.toLocaleString("en-US")} ${noun}, ` +
    "which is the most one request may change at a time. Narrow it and repeat."
  );
}

/**
 * One `id:version` fingerprint for a selected set, whatever kind of row it is.
 *
 * The fingerprint is what a mass change describes its set with, and the
 * transaction and staged paths have to agree on it byte for byte: two spellings
 * of the same hash is a way for one of them to drift and start accepting a set
 * the other would refuse.
 */
export function selectionFingerprint(rows: readonly { id: string; version: number }[]) {
  const payload = [...rows]
    .sort((left, right) => left.id.localeCompare(right.id))
    .map((row) => `${row.id}:${row.version}`)
    .join("\n");
  return createHash("sha256").update(payload).digest("hex");
}

/**
 * Serialize mutations involving account references that cannot all be
 * represented by foreign keys (notably staged JSON drafts). Always acquire all
 * account locks in sorted order, then the account namespace lock, then the
 * category namespace lock, then the payee namespace lock, then the template,
 * the recurrence and the duplicate locks.
 */
export async function lockAccountReferences(
  tx: DbTransaction,
  actor: Actor,
  accountIds: readonly string[],
) {
  const sortedIds = [...new Set(accountIds)].sort();
  for (const accountId of sortedIds) {
    await takeTransactionLock(tx, `account-reference:${actor.userId}:${accountId}`);
  }
}

/**
 * Serialize changes to the tenant's account names, which are unique.
 *
 * The fifth of these and the last to be written, which is the point: accounts
 * were the one namespace with a name check and no lock behind it, so two
 * concurrent `POST /api/v1/accounts` naming the same account both found the
 * name free and both inserted. Categories, payees, templates and recurrences
 * had all had one since the day their check was written.
 *
 * Taken after the account-reference locks and before the category namespace,
 * so the paths that take both — renaming, archiving or restoring, and deleting
 * an account — take them in the order every other path does.
 */
export async function lockAccountNamespace(tx: DbTransaction, actor: Actor) {
  await takeTransactionLock(tx, `accounts:${actor.userId}`);
}

/** Serialize changes to the tenant's category names, and to its tags' names as well. */
export async function lockCategoryNamespace(tx: DbTransaction, actor: Actor) {
  await takeTransactionLock(tx, `categories:${actor.userId}`);
}

/**
 * Serialize changes to the tenant's template names, which are compared the way
 * category names are and so need the same protection against two requests each
 * finding the name free.
 *
 * Taken after the payee namespace and before the recurrence namespace, with the
 * duplicate lock after both. The template and recurrence services each take
 * only their own of the two, so either alone joins no ordering; adding or
 * moving a Simple Balance file is the path that takes both, and the duplicate
 * lock after them, so a second path taking them the other way round would
 * deadlock against it. This said "taken last, because nothing else ever takes
 * it" until the file's add and move made both halves of that untrue.
 */
export async function lockTransactionTemplateNamespace(tx: DbTransaction, actor: Actor) {
  await takeTransactionLock(tx, `transaction-templates:${actor.userId}`);
}

/**
 * Serialize changes to the tenant's recurrence names, which are unique. Taken
 * after the template namespace and before the duplicate lock.
 */
export async function lockRecurrenceNamespace(tx: DbTransaction, actor: Actor) {
  await takeTransactionLock(tx, `recurrences:${actor.userId}`);
}

/**
 * Serialize changes to the tenant's saved filters: their names, how many there
 * are, and the tags they name. Taken last, by saving a filter and by whatever
 * merges or deletes a tag.
 */
export async function lockSavedFilters(tx: DbTransaction, actor: Actor) {
  await takeTransactionLock(tx, `saved-filters:${actor.userId}`);
}

/**
 * Serialize writes to one person's billing state.
 *
 * Not a name lock, unlike every other lock beside it, and it is here because it
 * is the same mechanism rather than the same purpose. What it protects is the
 * read-decide-write in `reconcileSubscription`: Stripe guarantees no ordering
 * between deliveries, several replicas answer the webhook endpoint, and two of
 * them holding snapshots of the same subscription would otherwise both read the
 * stored row, both decide theirs is newer, and both write.
 *
 * Taken alone. No path takes this and a name lock together, so it joins no
 * ordering — and it must stay that way, because the billing tables and the
 * ledger tables have no reason to be written in one transaction.
 */
export async function lockBillingState(tx: DbTransaction, userId: string) {
  await takeTransactionLock(tx, `billing:${userId}`);
}

/**
 * Serialize changes to the tenant's derived payee namespace. This lock is
 * distinct from category and account locks because payees have no backing
 * table row that PostgreSQL could lock for us.
 */
export async function lockPayeeNamespace(tx: DbTransaction, actor: Actor) {
  await takeTransactionLock(tx, `payees:${actor.userId}`);
}

/**
 * Serialize the duplicate check: the read that asks whether an entry like this
 * one is already in the books, and the write that makes it so.
 *
 * One lock for the tenant, not one per fingerprint. It was one per fingerprint,
 * held to commit, and advisory locks live in PostgreSQL's shared lock table
 * rather than the fast path, which holds about `max_locks_per_transaction`
 * times the connections allowed: a move part or a commit of ten thousand rows
 * took ten to twenty thousand of them, and on the `single` profile's fifty
 * connections that ran the server out of shared memory forty seconds in,
 * refusing every other tenant's writes with it. The per-key locks bought
 * nothing besides, because every path that takes this already holds the payee
 * namespace lock, and every fingerprint is the tenant's, so no two transactions
 * ever waited on one key that the payee lock had not already made one wait for
 * the other. It stays a lock of its own, after the payee lock, so the
 * duplicate check says what it relies on rather than leaning on a lock taken
 * for another reason.
 */
export async function lockTransactionDuplicates(tx: DbTransaction, actor: Actor) {
  await takeTransactionLock(tx, `transaction-duplicates:${actor.userId}`);
}

/** Held while one is added, so the cap is the cap. Taken before every other lock but a key's. */
export async function lockProposals(tx: DbTransaction, actor: Actor) {
  await takeTransactionLock(tx, `proposals:${actor.userId}`);
}

export async function setIdempotent(
  tx: DbTransaction,
  actor: Actor,
  operation: string,
  key: string,
  requestPayload: unknown,
  response: unknown,
) {
  await tx.insert(idempotencyRecords).values({
    userId: actor.userId,
    operation,
    key,
    requestHash: idempotencyRequestHash(requestPayload),
    response,
  });
}

export function serializeRow<T>(row: T): T {
  const written = walkingWhatWasSent(() =>
    JSON.stringify(row, (_key, value) => (value instanceof Date ? value.toISOString() : value)),
  );
  return JSON.parse(written) as T;
}

/**
 * `serializeRow` for an entry's or a staged row's audit snapshot, without its
 * import origin, for the reason `transactionView` and `stageView` leave it out:
 * the history is served over both transports and written into every Simple
 * Balance file that carries it, and a field published by accident is one a
 * later release could only take away behind a deprecation. The merges and the
 * mass delete snapshot raw rows rather than views, so the views' omission never
 * reached them, and a row with no origin carried `"importOrigin": null` from
 * any ledger that never saw a file. Undefined stays undefined, as an audit
 * entry with no before has none.
 */
export function auditedRow<T extends { importOrigin?: unknown }>(
  row: T | undefined,
): Omit<T, "importOrigin"> | undefined {
  if (row === undefined) return undefined;
  const { importOrigin: _importOrigin, ...recorded } = row;
  return serializeRow(recorded);
}

/**
 * Delete idempotency records older than the configured window.
 *
 * Nothing pruned this table, and every create, commit and bulk write stores a
 * full JSONB copy of its response in it — so on a busy deployment it outgrows
 * the ledger it protects. `http.md` calls this the one real gap in that
 * section, and Zalando says why: the key cache "is not intended as request log,
 * and therefore should have a limited lifetime".
 *
 * **Returns without a query when the window is off**, which is the default.
 * A deployment that sets nothing keeps every record exactly as before, so
 * nothing changes on upgrade for anybody who has not asked — the rule
 * `METRICS_ENABLED` already follows. That is what makes offering this safe in a
 * release rather than a decision imposed by one.
 *
 * Bounded per sweep. A deployment turning this on after a year has a year of
 * records to remove, and one unbounded `delete` would hold a lock over the
 * whole table while it ran; the scheduler comes back every few minutes, so a
 * batch that reports having filled its bound is drained rather than rushed.
 * `created_at` carries the index that makes the range read cheap
 * (`0021_idempotency_retention.sql`).
 */
export async function pruneIdempotencyRecords(
  now = new Date(),
): Promise<{ swept: number; capped: boolean }> {
  const hours = configuredIdempotencyRetentionHours();
  if (hours === 0) return { swept: 0, capped: false };
  const cutoff = new Date(now.getTime() - hours * 60 * 60 * 1000);
  const doomed = await getDb()
    .select({
      userId: idempotencyRecords.userId,
      operation: idempotencyRecords.operation,
      key: idempotencyRecords.key,
    })
    .from(idempotencyRecords)
    .where(lt(idempotencyRecords.createdAt, cutoff))
    .limit(IDEMPOTENCY_SWEEP_BATCH);
  if (doomed.length === 0) return { swept: 0, capped: false };
  await getDb()
    .delete(idempotencyRecords)
    .where(
      or(
        ...doomed.map((row) =>
          and(
            eq(idempotencyRecords.userId, row.userId),
            eq(idempotencyRecords.operation, row.operation),
            eq(idempotencyRecords.key, row.key),
          ),
        ),
      ),
    );
  return { swept: doomed.length, capped: doomed.length === IDEMPOTENCY_SWEEP_BATCH };
}

/**
 * Keys whose contents are somebody else's, not this server's.
 *
 * `preview_csv` returns rows keyed by the uploaded file's own headers, so a
 * file with a `userId` column is a person's data rather than this server's
 * constant. Dropping those cells would leave the tool that exists to diagnose a
 * malformed file lying about the file it was called to diagnose, while
 * `headers` still listed the column.
 *
 * A staged row's `rawData` is the same thing one step later: the record the
 * draft was read from, keyed by that file's headers, and on
 * `create_staged_transaction` it is whatever the caller sent. Walking into it
 * would let an agent stage a row and read back a different one.
 *
 * `preview_ledger_file`'s `here.ids` is the third: it maps each record's key,
 * which is the record's own name, to its id. An account somebody called
 * `userId` is a key there like any other, and dropping it left the agent's
 * preview listing the record in `here.accounts` with no id, while the page's
 * preview of the same file had one. Nothing else replies with an `ids` key.
 */
const OWNER_ID_OPAQUE_KEYS = new Set(["rows", "rawData", "ids"]);

/**
 * The owner id, gone from every reply.
 *
 * One walk rather than a mapping per tool: every row a tool returns
 * belongs to the actor that authorized the connection, so `userId` is one
 * constant repeated on every row of every page, and `AGENTS.md`'s "Never accept
 * a public `userId`" means no next call can ever send it back. The output
 * schemas no longer declare it either, and the two halves have to move
 * together, because it is the client that holds them to each other: the SDK
 * client compiles the published JSON Schema and validates every reply against
 * it, so a schema still declaring `userId` as `required` would refuse a payload
 * that had lost it, and a payload still carrying one would break the closed
 * objects that publish `additionalProperties: false`. The server's own check is
 * the Zod schema, which is not strict and would quietly strip a stray key
 * rather than fail, so it cannot be relied on to notice either.
 *
 * Audit `before`/`after` snapshots lose the same constant, which is display
 * only: the stored row and the HTTP surface are untouched.
 *
 * Here rather than in `src/server/mcp.ts`, where it began, because a Simple
 * Balance file's activity history is the second reader. That history leaves
 * the deployment altogether, and the id it would carry names a person on a
 * copy the file is about to stop belonging to; one walk for both is what keeps
 * the file and the tool from disagreeing about which keys are somebody's data.
 */
export const withoutUserId = (node: unknown): unknown => {
  if (Array.isArray(node)) return node.map(withoutUserId);
  if (node === null || typeof node !== "object") return node;
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(node as Record<string, unknown>)) {
    if (key === "userId") continue;
    out[key] = OWNER_ID_OPAQUE_KEYS.has(key) ? value : withoutUserId(value);
  }
  return out;
};
