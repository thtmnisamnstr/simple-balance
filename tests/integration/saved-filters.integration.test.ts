import { and, eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { MAX_SAVED_FILTERS, type Actor } from "../../src/shared/domain.js";
import { getDb } from "../../src/server/db/client.js";
import { auditEvents, savedFilters, user } from "../../src/server/db/schema.js";
import { createAccount, deleteAccount, getAccount } from "../../src/server/services/accounts.js";
import {
  createSavedFilter,
  deleteSavedFilter,
  listSavedFilters,
  rewriteSavedFilterTags,
  tagsInSavedFilters,
  updateSavedFilter,
} from "../../src/server/services/saved-filters.js";
import { scratchDatabase } from "./support/scratch-database.js";

const connection = process.env.TEST_DATABASE_URL;
const integration = describe.skipIf(!connection);
const database = scratchDatabase("saved_filters");
const actor: Actor = { userId: "filters-user", source: "web" };
const stranger: Actor = { userId: "filters-stranger", source: "web" };

const accounts: string[] = [];
const tags: string[] = [];

const eventsAbout = async (id: string) =>
  (
    await getDb()
      .select({ operation: auditEvents.operation })
      .from(auditEvents)
      .where(and(eq(auditEvents.entityType, "saved_filter"), eq(auditEvents.entityId, id)))
      .orderBy(auditEvents.createdAt)
  ).map(({ operation }) => operation);

const save = (name: string, filters: Record<string, unknown> = {}, page = "transactions") =>
  createSavedFilter(actor, { page, name, filters });
const readBack = async (id: string) =>
  (await listSavedFilters(actor)).items.find((filter) => filter.id === id)!;

integration("saved filters", () => {
  beforeAll(async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-06-15T12:00:00Z"));
    await database.create();
    for (const { userId } of [actor, stranger]) {
      await getDb()
        .insert(user)
        .values({ id: userId, name: userId, email: `${userId}@example.com`, emailVerified: true });
    }
    for (const name of ["Business", "Personal"]) {
      accounts.push(
        (
          await createAccount(actor, {
            name,
            type: "checking",
            currency: "USD",
            openingDate: "2026-01-01",
            openingBalance: "0",
          })
        ).id,
      );
    }
    for (const name of ["Work", "Trip", "Client"]) {
      const made = await getDb().execute(sql`
        insert into tag (user_id, name, normalized_name)
        values (${actor.userId}, ${name}, ${name.toLowerCase()}) returning id
      `);
      tags.push(String(made.rows[0]!.id));
    }
  });
  afterAll(async () => {
    vi.useRealTimers();
    await database.drop();
  });

  it("keeps a named range as its name and says which days it is today", async () => {
    const made = await save(
      "Business this month",
      { report: "categories", preset: "this-month", accountIds: [accounts[0]] },
      "reports",
    );
    expect(made).toMatchObject({
      page: "reports",
      filters: { report: "categories", preset: "this-month", accountIds: [accounts[0]] },
      range: { start: "2026-06-01", end: "2026-06-15" },
      missing: { accountIds: [], tagIds: [] },
      version: 1,
    });
    vi.setSystemTime(new Date("2026-08-02T12:00:00Z"));
    expect((await readBack(made.id)).range).toEqual({ start: "2026-08-01", end: "2026-08-02" });
    vi.setSystemTime(new Date("2026-06-15T12:00:00Z"));
  });

  it("keeps the days of one that names them, and says nothing for all time", async () => {
    const fixed = await save("Tax year", { start: "2025-04-06", end: "2026-04-05" });
    expect(fixed.range).toEqual({ start: "2025-04-06", end: "2026-04-05" });
    expect((await save("Everything", { preset: "all-time" })).range).toEqual({
      start: null,
      end: null,
    });
  });

  it("takes one name once on a page, ignoring case and spacing, and again on the other", async () => {
    await save("Quarterly review");
    await expect(save("quarterly  REVIEW")).rejects.toMatchObject({ code: "DUPLICATE" });
    await expect(
      save("Quarterly review", { report: "net-worth" }, "reports"),
    ).resolves.toBeDefined();
  });

  it("refuses what the page has no control for", async () => {
    for (const [page, filters] of [
      ["transactions", { report: "categories" }],
      ["transactions", { bucket: "month" }],
      ["reports", { report: "categories", search: "rent" }],
      ["reports", {}],
      ["reports", { report: "net-worth", tagIds: [tags[0]] }],
      ["transactions", { preset: "this-month", start: "2026-01-01" }],
      // What the page it opens would refuse to run.
      ["transactions", { start: "2026-02-01", end: "2026-01-01" }],
      ["reports", { report: "categories", start: "2026-02-01", end: "2026-01-01" }],
      ["reports", { report: "categories", bucket: "week", compare: "previous-year" }],
    ] as const) {
      await expect(save("Refused", filters, page), JSON.stringify(filters)).rejects.toThrow();
    }
    expect((await listSavedFilters(actor)).items.map(({ name }) => name)).not.toContain("Refused");
  });

  it("refuses an account or a tag that is not here", async () => {
    await expect(
      save("Nowhere", { accountIds: ["0b0f3f1e-0000-4000-8000-000000000001"] }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(
      createSavedFilter(stranger, {
        page: "transactions",
        name: "Theirs",
        filters: { accountIds: [accounts[0]] },
      }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
  });

  it("changes under the version it was read at, and writes nothing for no change", async () => {
    const made = await save("Rename me", { type: "deposit" });
    const same = await updateSavedFilter(actor, made.id, {
      name: "Rename me",
      filters: { type: "deposit" },
      expectedVersion: 1,
    });
    expect(same.version).toBe(1);
    expect(await eventsAbout(made.id)).toEqual(["create"]);

    const renamed = await updateSavedFilter(actor, made.id, {
      name: "Renamed",
      expectedVersion: 1,
    });
    expect(renamed).toMatchObject({ name: "Renamed", version: 2, filters: { type: "deposit" } });
    await expect(
      updateSavedFilter(actor, made.id, { name: "Late", expectedVersion: 1 }),
    ).rejects.toMatchObject({ code: "STALE_VERSION" });
    // Whole, rather than merged: the type it had is gone.
    const replaced = await updateSavedFilter(actor, made.id, {
      filters: { search: "rent" },
      expectedVersion: 2,
    });
    expect(replaced.filters).toEqual({ search: "rent" });
    await expect(
      updateSavedFilter(actor, made.id, { filters: { report: "tags" }, expectedVersion: 3 }),
    ).rejects.toThrow();

    await expect(deleteSavedFilter(actor, made.id, 1)).rejects.toMatchObject({
      code: "STALE_VERSION",
    });
    await deleteSavedFilter(actor, made.id, 3);
    expect(await readBack(made.id)).toBeUndefined();
    expect(await eventsAbout(made.id)).toEqual(["create", "update", "update", "delete"]);
  });

  it("belongs to one person", async () => {
    const made = await save("Mine");
    expect((await listSavedFilters(stranger)).items).toEqual([]);
    await expect(
      updateSavedFilter(stranger, made.id, { name: "Taken", expectedVersion: 1 }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(deleteSavedFilter(stranger, made.id, 1)).rejects.toMatchObject({
      code: "NOT_FOUND",
    });
  });

  it("says an account it names is gone, and can still be changed", async () => {
    const both = await save("Both accounts", { accountIds: [...accounts] });
    const personal = await getAccount(actor, accounts[1]!);
    await deleteAccount(actor, personal.id, personal.version);
    const read = await readBack(both.id);
    expect(read.missing).toEqual({ accountIds: [accounts[1]], tagIds: [] });
    expect(read.filters.accountIds).toEqual(accounts);
    const kept = await updateSavedFilter(actor, both.id, {
      filters: { accountIds: [...accounts], type: "withdrawal" },
      expectedVersion: 1,
    });
    expect(kept.missing.accountIds).toEqual([accounts[1]]);
  });

  it("follows a merged tag, and never widens when the only one is deleted", async () => {
    const [work, trip, client] = tags as [string, string, string];
    const all = await save("All three", { tagIds: [work, trip, client] });
    const only = await save("Only the trip", { tagIds: [trip] });
    const none = await save("No tag at all", { type: "deposit" });
    await getDb().transaction(async (tx) => {
      expect(new Set(await tagsInSavedFilters(tx, actor, [trip]))).toContain(trip);
      expect(await tagsInSavedFilters(tx, stranger, [trip])).toEqual([]);
      expect(await rewriteSavedFilterTags(tx, stranger, [trip], null)).toBe(0);
      expect(await rewriteSavedFilterTags(tx, actor, [work], client)).toBe(1);
    });
    expect((await readBack(all.id)).filters.tagIds).toEqual([client, trip]);

    await getDb().transaction(async (tx) => {
      await rewriteSavedFilterTags(tx, actor, [trip], null);
      await tx.execute(sql`delete from tag where user_id = ${actor.userId} and id = ${trip}::uuid`);
    });
    expect((await readBack(all.id)).filters.tagIds).toEqual([client]);
    expect(await readBack(only.id)).toMatchObject({
      filters: { tagIds: [trip] },
      missing: { tagIds: [trip] },
      version: 1,
    });
    expect((await readBack(none.id)).filters).toEqual({ type: "deposit" });
  });

  it("lets two saves of one name through once, and stops at the limit", async () => {
    const both = await Promise.allSettled([save("At once"), save("at once")]);
    expect(both.map(({ status }) => status).sort()).toEqual(["fulfilled", "rejected"]);

    const held = (await listSavedFilters(actor)).items.length;
    await getDb()
      .insert(savedFilters)
      .values(
        Array.from({ length: MAX_SAVED_FILTERS - held }, (_, index) => ({
          userId: actor.userId,
          page: "transactions" as const,
          name: `Filler ${index}`,
          normalizedName: `filler ${index}`,
          filters: {},
        })),
      );
    await expect(save("One too many")).rejects.toMatchObject({
      code: "CONFLICT",
      details: { limit: MAX_SAVED_FILTERS },
    });
  });
});
