import { EventEmitter } from "node:events";
import type { Pool, PoolClient } from "pg";
import { describe, expect, it } from "vitest";
import { expectRows, inTurn, onBehalfOf, shareFairly } from "../src/server/db/fair-share.js";

type Callback = (error: Error | undefined, client?: PoolClient, release?: () => void) => void;

/** As much of a pool as handing out a connection needs, with no end of them. */
class EndlessPool extends EventEmitter {
  out = 0;
  most = 0;
  refuse = false;

  private hand() {
    if (this.refuse) return undefined;
    this.out += 1;
    this.most = Math.max(this.most, this.out);
    const client = {} as PoolClient;
    client.release = () => {
      this.out -= 1;
      this.emit("release", undefined, client);
    };
    return client;
  }
  connect(callback?: Callback) {
    const client = this.hand();
    const error = client ? undefined : new Error("refused");
    if (callback) return callback(error, client, () => client?.release());
    return client ? Promise.resolve(client) : Promise.reject(error!);
  }
}

const sharedPool = (size: number) => {
  const endless = new EndlessPool();
  shareFairly(endless as unknown as Pool, size);
  return { endless, pool: endless as unknown as Pool };
};
const settled = () => new Promise((resolve) => setImmediate(resolve));

describe("a person's share of the connections", () => {
  it("is a third of the pool, and never none of it", async () => {
    for (const [size, share] of [
      [1, 1],
      [3, 1],
      [5, 1],
      [10, 3],
      [100, 33],
    ] as const) {
      const { endless, pool } = sharedPool(size);
      for (let each = 0; each < 50; each += 1) void onBehalfOf("a", () => pool.connect());
      await settled();
      expect(endless.out, `of ${size}`).toBe(share);
    }
  });

  it("holds the rest of one person's back and nobody else's", async () => {
    const { endless, pool } = sharedPool(6);
    const got: string[] = [];
    const ask = (userId: string, name: string) =>
      onBehalfOf(userId, () =>
        pool.connect().then((client) => {
          got.push(name);
          return client;
        }),
      );
    const first = ask("a", "a1");
    void ask("a", "a2");
    void ask("a", "a3");
    // The other shape `pool.query` asks in, in the same line as the rest.
    onBehalfOf("a", () => pool.connect((_error, _client) => got.push("a4")));
    void ask("b", "b1");
    // Signing in, or the scheduler: nobody's, and never held back.
    void pool.connect().then(() => got.push("nobody's"));
    await settled();
    expect([...got].sort()).toEqual(["a1", "a2", "b1", "nobody's"]);

    (await first).release();
    await settled();
    expect(got.slice(4)).toEqual(["a3"]);
    expect(endless.out).toBe(4);
  });

  it("is given back by a connection that could not be made", async () => {
    const { endless, pool } = sharedPool(3);
    endless.refuse = true;
    const asked = [1, 2, 3].map(() => onBehalfOf("a", () => pool.connect()));
    const outcomes = await Promise.allSettled(asked);
    expect(outcomes.map(({ status }) => status)).toEqual(["rejected", "rejected", "rejected"]);
    const refused = await new Promise((resolve) => {
      onBehalfOf("a", () => pool.connect((error) => resolve(error?.message)));
    });
    expect(refused).toBe("refused");

    endless.refuse = false;
    const client = await onBehalfOf("a", () => pool.connect());
    client.release();
    expect(endless).toMatchObject({ out: 0, most: 1 });
  });

  it("is one large write at a time, and half the pool for everybody's", async () => {
    const { endless, pool } = sharedPool(10);
    const got: string[] = [];
    const ask = (userId: string, rows: number) =>
      onBehalfOf(userId, () => {
        expectRows(rows);
        return pool.connect().then((client) => {
          got.push(`${userId} ${rows}`);
          return client;
        });
      });
    const first = ask("a", 501);
    void ask("a", 600);
    for (const userId of ["b", "c", "d", "e", "f"]) void ask(userId, 10_000);
    await settled();
    expect(got).toEqual(["a 501", "b 10000", "c 10000", "d 10000", "e 10000"]);

    // Five hundred rows wait for none of that, whoever they belong to.
    void ask("a", 500);
    void ask("f", 1);
    await settled();
    expect(got.slice(5)).toEqual(["a 500", "f 1"]);

    // The place goes to the person who has been waiting, not back to the first.
    (await first).release();
    await settled();
    expect(got.slice(7)).toEqual(["f 10000"]);
    expect(endless.out).toBe(7);
  });

  it("is not asked of a write no request is behind", () => {
    expect(() => expectRows(10_000)).not.toThrow();
  });
});

describe("work done one piece at a time", () => {
  it("puts somebody else's behind one of a person's, not all of them", async () => {
    const order: string[] = [];
    let running = 0;
    const work = (userId: string, name: string) =>
      onBehalfOf(userId, () =>
        inTurn("test", async () => {
          running += 1;
          expect(running, "one at a time").toBe(1);
          await settled();
          order.push(name);
          running -= 1;
        }),
      );
    await Promise.all([work("a", "a1"), work("a", "a2"), work("a", "a3"), work("b", "b1")]);
    expect(order).toEqual(["a1", "b1", "a2", "a3"]);
  });

  it("passes the turn on when one fails", async () => {
    const failed = inTurn("test", () => Promise.reject(new Error("no")));
    const next = inTurn("test", () => Promise.resolve("next"));
    await expect(failed).rejects.toThrow("no");
    await expect(next).resolves.toBe("next");
  });
});
