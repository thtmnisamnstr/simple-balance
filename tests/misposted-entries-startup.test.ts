import { afterEach, describe, expect, it, vi } from "vitest";

/**
 * The API looks for what a 0.2.2 server posted in the wrong place before it
 * listens, and starts whatever comes of that: it is a repair of some figures,
 * and refusing to start over it would keep everybody out of theirs.
 *
 * The scheduler process makes no pass as it starts, because its first tick does.
 */
const seen = vi.hoisted(() => ({
  order: [] as string[],
  find: async () => ({ repaired: 0, failed: 0, capped: false }),
}));

vi.mock("@hono/node-server", () => ({
  serve: () => {
    seen.order.push("serve");
    return {};
  },
}));
vi.mock("../src/server/db/migrate.js", () => ({
  runMigrations: async () => {
    seen.order.push("migrate");
  },
}));
vi.mock("../src/server/db/client.js", () => ({ closeDb: async () => {}, getDb: () => ({}) }));
vi.mock("../src/server/services/accounts.js", () => ({
  reconcileArchivedAccountClosings: async () => 0,
}));
vi.mock("../src/server/services/posting-repairs.js", () => ({
  repairMispostedEntries: () => {
    seen.order.push("repair");
    return seen.find();
  },
}));
vi.mock("../src/server/api.js", () => ({ default: { fetch: () => new Response() } }));
vi.mock("../src/server/recurrence-scheduler.js", () => ({
  createRecurrenceScheduler: () => ({ enabled: true, stop: async () => {} }),
}));
vi.mock("../src/server/server-lifecycle.js", () => ({
  createGracefulShutdown: () => {
    seen.order.push("up");
    return () => {};
  },
}));

afterEach(() => {
  vi.resetModules();
  vi.restoreAllMocks();
  seen.order.length = 0;
  seen.find = async () => ({ repaired: 0, failed: 0, capped: false });
  process.exitCode = 0;
});

async function start(entrypoint: string) {
  const lines: string[] = [];
  const keep = (...parts: unknown[]) => void lines.push(parts.map(String).join(" "));
  vi.spyOn(console, "info").mockImplementation(keep);
  vi.spyOn(console, "warn").mockImplementation(keep);
  vi.spyOn(console, "error").mockImplementation(keep);
  vi.spyOn(process, "on").mockImplementation(() => process);
  await import(entrypoint);
  await vi.waitFor(() => expect(seen.order).toContain("up"));
  return lines.join("\n");
}

describe("looking for misposted entries as a server starts", () => {
  it("comes after the migrations and before the port is open, and is quiet about nothing", async () => {
    const said = await start("../src/server/index.js");
    expect(seen.order).toEqual(["migrate", "repair", "serve", "up"]);
    expect(said).not.toContain("wrong place");
  });

  it("says how many it put right", async () => {
    seen.find = async () => ({ repaired: 2, failed: 0, capped: false });
    expect(await start("../src/server/index.js")).toContain(
      "Put right 2 entries an older version of the server had recorded in the wrong place.",
    );
  });

  it("starts all the same when it cannot look", async () => {
    seen.find = async () => {
      throw new Error("the database is having a bad minute");
    };
    const said = await start("../src/server/index.js");
    expect(said).toContain("Could not look for entries");
    expect(seen.order).toContain("serve");
    expect(process.exitCode).not.toBe(1);
  });

  it("is left to the first tick in the scheduler process", async () => {
    await start("../src/server/scheduler.js");
    expect(seen.order).toEqual(["migrate", "serve", "up"]);
  });
});
