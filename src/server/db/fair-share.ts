import { AsyncLocalStorage } from "node:async_hooks";
import type { Pool, PoolClient } from "pg";

/**
 * Nobody's requests hold the connections everybody else needs.
 *
 * The pool hands connections out in the order they are asked for, and a write
 * of ten thousand rows keeps one for half a minute. So ten of those took all
 * ten, whether one person sent them or ten did, and somebody whose page needs
 * one for a millisecond waited ten seconds and was then told no.
 *
 * - One person's requests hold a third of the pool between them.
 * - Large writes hold half of it between everybody, and one person makes one at
 *   a time. They were already waiting for each other in the database, each with
 *   a connection in its hand.
 *
 * What is over waits its turn. It is never refused, because a client that sends
 * ten at once has always been answered.
 *
 * A request cannot end up waiting here for itself: nothing in this application
 * takes a second connection while it has a first, which is what lets a
 * deployment run on a pool of one.
 */
type Asking = { userId: string; large: boolean };
const asking = new AsyncLocalStorage<Asking>();

/** Answers a request as this person's, down to the last connection it asks for. */
export const onBehalfOf = <T>(userId: string, answer: () => T): T =>
  asking.run({ userId, large: false }, answer);

/** The most rows one transaction of a bulk write touches: safe on a database many people share. */
export const BATCH_ROWS = 500;

/**
 * Says how many rows this request is about to write, before it asks for the
 * connection to write them on. A few rows never wait behind somebody's import.
 */
export function expectRows(rows: number) {
  const request = asking.getStore();
  if (request && rows > BATCH_ROWS) request.large = true;
}

const part = (poolSize: number, of: number) => Math.max(1, Math.floor(poolSize / of));

/** Lines of people waiting, each for one of a number of places. */
function waitingLines() {
  const lines = new Map<string, { taken: number; waiting: (() => void)[] }>();
  return {
    take(name: string, places: number, begin: () => void) {
      const line = lines.get(name) ?? { taken: 0, waiting: [] };
      lines.set(name, line);
      if (line.taken === places) {
        line.waiting.push(begin);
        return;
      }
      line.taken += 1;
      begin();
    },
    giveBack(name: string) {
      const line = lines.get(name)!;
      // The place passes straight to whoever is next, so the count stands.
      const next = line.waiting.shift();
      if (next) next();
      else if ((line.taken -= 1) === 0) lines.delete(name);
    },
  };
}

const turns = waitingLines();

/**
 * Work whose cost is memory rather than a connection, one piece at a time in
 * this process. One person has one place in the line however many they send, so
 * somebody else's file waits behind one of theirs and never behind all of them.
 */
export async function inTurn<T>(work: string, begin: () => Promise<T>): Promise<T> {
  const person = asking.getStore()?.userId;
  const places = person ? [`${work} ${person}`, work] : [work];
  for (const place of places) {
    await new Promise<void>((ready) => turns.take(place, 1, ready));
  }
  try {
    return await begin();
  } finally {
    places.forEach((place) => turns.giveBack(place));
  }
}

type AcquireCallback = (
  error: Error | undefined,
  client: PoolClient | undefined,
  release: (release?: unknown) => void,
) => void;

/** On the pool's one door, in both the shapes `measureAcquire` describes. */
export function shareFairly(pool: Pool, poolSize: number) {
  const lines = waitingLines();
  const holders = new WeakMap<PoolClient, string[]>();
  const acquire = pool.connect.bind(pool) as Pool["connect"];

  /** Takes every place this request needs, in one order for everybody. */
  const enter = ({ userId, large }: Asking, begin: (places: string[]) => void) => {
    const needed: [string, number][] = [[userId, part(poolSize, 3)]];
    if (large) needed.unshift([`large ${userId}`, 1], ["large", part(poolSize, 2)]);
    const names = needed.map(([name]) => name);
    const step = (index: number) => {
      const next = needed[index];
      if (next) lines.take(...next, () => step(index + 1));
      else begin(names);
    };
    step(0);
  };
  const leave = (places: string[]) => places.forEach((name) => lines.giveBack(name));
  pool.on("release", (_error, client) => {
    const places = holders.get(client);
    if (!places) return;
    holders.delete(client);
    leave(places);
  });

  pool.connect = function sharedConnect(callback?: AcquireCallback) {
    const request = asking.getStore();
    // Signing in, the scheduler, a health check: nobody's in particular.
    if (!request) return callback ? acquire(callback) : acquire();
    if (callback) {
      enter(request, (places) => {
        acquire((error, client, release) => {
          if (client) holders.set(client, places);
          else leave(places);
          callback(error, client, release);
        });
      });
      return;
    }
    return new Promise<string[]>((begin) => enter(request, begin)).then(async (places) => {
      try {
        const client = await acquire();
        holders.set(client, places);
        return client;
      } catch (error) {
        leave(places);
        throw error;
      }
    });
  } as Pool["connect"];
}
