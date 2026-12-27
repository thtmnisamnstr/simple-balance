import { and, eq, inArray } from "drizzle-orm";
import type { Actor } from "../../shared/domain.js";
import { getDb, withTransaction, type DbTransaction } from "../db/client.js";
import { BATCH_ROWS, expectRows } from "../db/fair-share.js";
import { idempotencyRecords } from "../db/schema.js";
import { log } from "../log.js";
import { AppError, conflict, INTERNAL_ERROR_MESSAGE } from "./errors.js";
import {
  countAfterCommit,
  flushDeferredCounts,
  getIdempotent,
  handUpDeferredCounts,
  idempotencyRequestHash,
  lockIdempotencyKey,
  setIdempotent,
} from "./helpers.js";

/**
 * Bulk writes, five hundred rows to a transaction.
 *
 * One action may cover ten thousand rows, and as one transaction that held a
 * connection, its locks and its row versions for most of a minute on a database
 * everybody shares. So a large one is divided: what is asked for is checked
 * whole, then written a batch at a time, each batch all of its rows or none.
 * An action that fits in one batch is still one transaction.
 *
 * What a batch wrote stays written, because postings are never taken back. So
 * each batch leaves a record of itself under the caller's key, in the
 * transaction that wrote it, and the same request sent again reads those
 * records instead of writing twice. The answer replaces them at the end.
 */
type BulkRequest = {
  actor: Actor;
  operation: string;
  key: string;
  payload: unknown;
  rows: number;
  /** What is written beside the rows and capped on its own, which divides a request as they do. */
  records?: number;
  /**
   * False where the caller sends no key and the key was made from the request:
   * the batches still have to find each other, and a request sent again after it
   * finished is answered as it always was rather than from a record.
   */
  keepsAnswer?: boolean;
  /** What to say, after the reason, when a batch fails and others are in. */
  unfinished: (written: number, total: number) => { message: string; forAgent: string };
};

export type Reading = <T>(look: (tx: DbTransaction) => Promise<T>) => Promise<T>;

export type Batches = {
  /** Whether there is more than one, so whether the checks have to come first. */
  readonly divided: boolean;
  /** A look at the ledger that no batch depends on. */
  read: Reading;
  /** How many rows there turned out to be to write, where some of the request's are here already. */
  covers(rows: number): void;
  /**
   * Everything that can refuse the action, and what the batches need from it.
   * Once for the action: a request taking up where another stopped is given what
   * that one settled, because the ledger it was settled on has since changed.
   */
  plan<T>(settle: (read: Reading) => Promise<T>): Promise<T>;
  /**
   * One batch, once. `before` is what an earlier try recorded for it where
   * `complete` says some of it is still to do.
   */
  write<T>(
    name: string,
    batch: (tx: DbTransaction, before: T | null) => Promise<T>,
    options?: {
      /** How many of the request's rows a batch wrote, for saying how far it got. */
      rows?: (written: T) => number;
      complete?: (recorded: T) => boolean;
    },
  ): Promise<T>;
};

/** Another request with the same key finished while this one was between batches. */
class Answered extends Error {
  readonly answer: unknown;

  constructor(answer: unknown) {
    super("Answered by another request");
    this.answer = answer;
  }
}

export function chunksOf<T>(rows: readonly T[], size = BATCH_ROWS): T[][] {
  const chunks: T[][] = [];
  for (let start = 0; start < rows.length; start += size) {
    chunks.push(rows.slice(start, start + size));
  }
  return chunks;
}

/** One transaction of its own, and what it earned counted once it has committed. */
const transactionOf: Reading = async (work) => {
  let opened: DbTransaction | undefined;
  const value = await getDb().transaction((tx) => {
    opened = tx;
    return work(tx);
  });
  if (opened) flushDeferredCounts(opened);
  return value;
};

/** A check that writes nothing: the same reads a write makes, divided the same way. */
export async function rehearse<T>(
  rows: number,
  look: (read: Reading, divided: boolean) => Promise<T>,
): Promise<T> {
  expectRows(rows);
  if (rows > BATCH_ROWS) return look(transactionOf, true);
  return transactionOf((tx) => look((one) => one(tx), false));
}

/** Does the work and takes it back, for refusals nothing but doing it can find. */
export async function undone<T>(
  tx: DbTransaction,
  work: (within: DbTransaction) => Promise<T>,
): Promise<T> {
  const takenBack = Symbol("taken back");
  let value: T | undefined;
  try {
    await tx.transaction(async (within) => {
      value = await work(within);
      throw takenBack;
    });
  } catch (error) {
    if (error !== takenBack) throw error;
  }
  return value as T;
}

const recordOf = (operation: string, name: string) => `${operation}#${name}`;
const PLAN = "plan";

export async function inBatches<Answer>(
  request: BulkRequest,
  work: (batches: Batches) => Promise<Answer>,
  /** The caller's own, for a write that is part of a larger one. It has to fit in one batch. */
  transaction?: DbTransaction,
): Promise<{ answer: Answer; replayed: boolean }> {
  const { actor, operation, key, payload, records = 0, keepsAnswer = true, unfinished } = request;
  const size = Math.max(request.rows, records);
  expectRows(size);

  /** Under the key's lock, so two requests with one key take their batches in turn. */
  const claim = async (tx: DbTransaction) => {
    await lockIdempotencyKey(tx, actor, operation, key);
    return keepsAnswer ? getIdempotent<Answer>(tx, actor, operation, key, payload) : null;
  };

  if (transaction && size > BATCH_ROWS) {
    throw new Error("A write in batches cannot join a transaction");
  }
  const requestHash = idempotencyRequestHash(payload);
  const named = (name: string) =>
    and(
      eq(idempotencyRecords.userId, actor.userId),
      eq(idempotencyRecords.operation, recordOf(operation, name)),
      eq(idempotencyRecords.key, key),
    );
  const recorded = async (tx: DbTransaction, name: string) => {
    const [record] = await tx
      .select({
        requestHash: idempotencyRecords.requestHash,
        response: idempotencyRecords.response,
      })
      .from(idempotencyRecords)
      .where(named(name));
    if (record && record.requestHash !== requestHash) {
      throw conflict("This idempotency key was already used with a different request", {
        operation,
      });
    }
    return record;
  };
  if (size <= BATCH_ROWS) {
    let opened: DbTransaction | undefined;
    const done = await withTransaction(transaction, async (tx) => {
      opened = tx;
      const existing = keepsAnswer ? await claim(tx) : null;
      if (existing) return { answer: existing, replayed: true };
      // A large request that stopped part-way holds its key before it has an
      // answer, and finishes under it. Taking the key left the rest of it to a
      // request sent under another, which writes its first half twice.
      if (keepsAnswer) await recorded(tx, PLAN);
      const answer = await work({
        divided: false,
        read: (look) => look(tx),
        covers: () => {},
        plan: (settle) => settle((look) => look(tx)),
        write: (_name, batch) => batch(tx, null),
      });
      if (keepsAnswer) await setIdempotent(tx, actor, operation, key, payload, answer);
      return { answer, replayed: false };
    });
    // A caller's own transaction is counted by the caller, once it commits.
    if (opened && !transaction) flushDeferredCounts(opened);
    return done;
  }

  const record = async (tx: DbTransaction, name: string, response: unknown) => {
    await tx
      .insert(idempotencyRecords)
      .values({
        userId: actor.userId,
        operation: recordOf(operation, name),
        key,
        requestHash,
        // Wrapped, because the column takes no null and a plan may settle nothing.
        response: { value: response ?? null },
      })
      .onConflictDoUpdate({
        target: [idempotencyRecords.userId, idempotencyRecords.operation, idempotencyRecords.key],
        set: { response: { value: response ?? null } },
      });
  };
  const valueOf = <T>(stored: { response: unknown }) => (stored.response as { value: T }).value;
  // What a later request would read back, so the first is given the same.
  const asRecorded = <T>(value: T): T => JSON.parse(JSON.stringify(value ?? null)) as T;

  const names = [PLAN];
  let total = request.rows;
  let written = 0;
  // Apart from the count, because what is in may be records and no rows yet.
  let begun = false;

  const batches: Batches = {
    divided: true,
    read: transactionOf,
    covers(rows) {
      total = rows;
    },
    async plan<T>(settle: (read: Reading) => Promise<T>) {
      const earlier = await transactionOf(async (tx) => {
        const existing = await claim(tx);
        if (existing) throw new Answered(existing);
        return recorded(tx, PLAN);
      });
      if (earlier) return valueOf<T>(earlier);
      const settled = asRecorded(await settle(transactionOf));
      return transactionOf(async (tx) => {
        const existing = await claim(tx);
        if (existing) throw new Answered(existing);
        const meanwhile = await recorded(tx, PLAN);
        if (meanwhile) return valueOf<T>(meanwhile);
        await record(tx, PLAN, settled);
        return settled;
      });
    },
    async write<T>(
      name: string,
      batch: (tx: DbTransaction, before: T | null) => Promise<T>,
      { rows = () => 0, complete = () => true }: Parameters<typeof batches.write<T>>[2] = {},
    ) {
      names.push(name);
      try {
        const value = await transactionOf(async (tx) => {
          const existing = await claim(tx);
          if (existing) throw new Answered(existing);
          const stored = await recorded(tx, name);
          const before = stored ? valueOf<T>(stored) : null;
          if (stored && complete(before!)) return before!;
          const value = asRecorded(await batch(tx, before));
          await record(tx, name, value);
          return value;
        });
        begun = true;
        written += rows(value);
        return value;
      } catch (error) {
        if (error instanceof Answered || !begun) throw error;
        throw stoppedPartWay(error, written, total, unfinished(written, total));
      }
    },
  };

  try {
    const answer = await work(batches);
    return await transactionOf(async (tx) => {
      const existing = await claim(tx);
      if (existing) return { answer: existing, replayed: true };
      if (keepsAnswer) await setIdempotent(tx, actor, operation, key, payload, answer);
      await tx.delete(idempotencyRecords).where(
        and(
          eq(idempotencyRecords.userId, actor.userId),
          eq(idempotencyRecords.key, key),
          inArray(
            idempotencyRecords.operation,
            names.map((name) => recordOf(operation, name)),
          ),
        ),
      );
      return { answer, replayed: false };
    });
  } catch (error) {
    if (error instanceof Answered) return { answer: error.answer as Answer, replayed: true };
    throw error;
  }
}

/**
 * The reason a batch failed, then how far the action got and how to finish it.
 * A failure of the server's own is told the same way, because "try again" alone
 * leaves somebody guessing whether that writes the first half twice.
 */
function stoppedPartWay(
  error: unknown,
  written: number,
  total: number,
  { message, forAgent }: { message: string; forAgent: string },
): AppError {
  const known = error instanceof AppError ? error : null;
  if (!known) log.failure("A bulk write stopped part-way", error);
  const why = known?.message ?? INTERNAL_ERROR_MESSAGE.split(". ")[0]!.concat(".");
  const details =
    known && typeof known.details === "object" && known.details !== null ? known.details : {};
  return new AppError(
    known?.code ?? "INTERNAL_ERROR",
    `${why} ${message}`,
    known?.status ?? 500,
    { ...details, written, unwritten: total - written },
    `${known?.agentMessage ?? why} ${forAgent}`,
  );
}

type RefusedRow = { id: string; code: string; message: string };
type RowsBatch<Done> = { done: Done[]; refused: RefusedRow[] };

/** The words for what is being done, and for what it counts toward. */
type RowsWritten<Done> = {
  /** What the rows are called, and the participle for what happened to them. */
  rows: string;
  done: string;
  /** Where an agent looks next about a row that was left. A page reads its list again. */
  agent: string;
  /** Rows, not calls, and only once the batch holding them has committed. */
  counted?: (rows: readonly Done[]) => void;
};

/**
 * Rows written a batch at a time, each named by its id.
 *
 * The plan has already refused everything that could be known, so a row turned
 * down here changed while the batches before it were being written. Undivided,
 * that refuses the action and nothing is written. Divided, the rest of its
 * batch still goes in and the row is named at the end, because one row somebody
 * touched must not leave thousands that nobody did unwritten.
 *
 * `hold` takes the locks the whole batch needs, in the order `helpers.ts` gives,
 * and is asked before the rows go in one at a time. Each row's own come with it,
 * and all of them are kept until the batch commits, so without this the second
 * row's account was taken after the first row's payees. A write that takes the
 * same locks for every row has none to hold.
 */
export async function writeRows<Row extends { id: string }, Done>(
  batches: Batches,
  rows: readonly Row[],
  put: (tx: DbTransaction, rows: readonly Row[]) => Promise<Done[]>,
  words: RowsWritten<Done>,
  hold?: (tx: DbTransaction, rows: readonly Row[]) => Promise<void>,
): Promise<Done[]> {
  const count = (tx: DbTransaction, done: readonly Done[]) => {
    if (words.counted) countAfterCommit(tx, () => words.counted!(done));
  };
  if (!batches.divided) {
    return batches.write("rows", async (tx) => {
      const done = await put(tx, rows);
      count(tx, done);
      return done;
    });
  }
  const all: Done[] = [];
  const refused: RefusedRow[] = [];
  for (const [index, chunk] of chunksOf(rows).entries()) {
    const batch = await batches.write<RowsBatch<Done>>(
      `rows-${index}`,
      async (tx, before) => {
        const left = before
          ? chunk.filter((row) => before.refused.some(({ id }) => id === row.id))
          : chunk;
        const next = await putWhatCanBe(tx, left, put, hold);
        count(tx, next.done);
        return { done: [...(before?.done ?? []), ...next.done], refused: next.refused };
      },
      {
        rows: (written) => written.done.length,
        complete: (recorded) => recorded.refused.length === 0,
      },
    );
    // One at a time: a spread of ten thousand is ten thousand arguments.
    for (const done of batch.done) all.push(done);
    refused.push(...batch.refused);
  }
  if (refused.length) throw rowsLeftOut(refused, all.length, words);
  return all;
}

async function putWhatCanBe<Row extends { id: string }, Done>(
  tx: DbTransaction,
  rows: readonly Row[],
  put: (tx: DbTransaction, rows: readonly Row[]) => Promise<Done[]>,
  hold?: (tx: DbTransaction, rows: readonly Row[]) => Promise<void>,
): Promise<RowsBatch<Done>> {
  try {
    let savepoint: DbTransaction | undefined;
    const done = await tx.transaction((within) => {
      savepoint = within;
      return put(within, rows);
    });
    handUpDeferredCounts(savepoint!, tx);
    return { done, refused: [] };
  } catch (error) {
    if (!(error instanceof AppError)) throw error;
    if (rows.length === 1) {
      return {
        done: [],
        refused: [{ id: rows[0]!.id, code: error.code, message: error.message }],
      };
    }
  }
  await hold?.(tx, rows);
  const done: Done[] = [];
  const refused: RefusedRow[] = [];
  for (const row of rows) {
    const one = await putWhatCanBe(tx, [row], put);
    done.push(...one.done);
    refused.push(...one.refused);
  }
  return { done, refused };
}

/** The first reason in the sentence and every one in the details, by the row it is about. */
function rowsLeftOut(refused: readonly RefusedRow[], written: number, words: RowsWritten<never>) {
  const said = (count: number) => count.toLocaleString("en-US");
  const [first] = refused as [RefusedRow];
  const diagnosis = `${said(written)} of ${said(written + refused.length)} ${words.rows} were ${words.done}. ${refused.length === 1 ? "One could not be" : `${said(refused.length)} could not be, the first for this reason`}: ${first.message}`;
  return conflict(
    diagnosis,
    { written, unwritten: refused.length, refused },
    `${diagnosis} details.refused names every one and why. ${words.agent}`,
  );
}
