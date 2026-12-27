import { and, asc, eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { Actor } from "../../src/shared/domain.js";
import { getDb } from "../../src/server/db/client.js";
import { auditEvents, monthStarts, user, userPreferences } from "../../src/server/db/schema.js";
import { preferencesResultSchema } from "../../src/server/mcp-output-schemas.js";
import { getPreferences, setPreferences } from "../../src/server/services/preferences.js";
import { expectDeclared } from "./support/budget-books.js";
import { scratchDatabase } from "./support/scratch-database.js";

/**
 * Choosing the day a month starts on: what is kept, from when it counts, and
 * what is left alone.
 *
 * The clock is held at noon on the tenth of June 2026 unless a test moves it,
 * because which day it is decides which month a choice counts from.
 */
const connection = process.env.TEST_DATABASE_URL;
const integration = describe.skipIf(!connection);
const database = scratchDatabase("month_start");

let people = 0;
async function somebody(): Promise<Actor> {
  const id = `month-start-${(people += 1)}`;
  await getDb()
    .insert(user)
    .values({ id, name: "Somebody", email: `${id}@example.test`, emailVerified: true });
  return { userId: id, source: "web" };
}
const historyOf = ({ userId }: Actor) =>
  getDb()
    .select({ firstMonth: monthStarts.firstMonth, day: monthStarts.day })
    .from(monthStarts)
    .where(eq(monthStarts.userId, userId))
    .orderBy(asc(monthStarts.firstMonth));
const auditOf = ({ userId }: Actor) =>
  getDb()
    .select()
    .from(auditEvents)
    .where(and(eq(auditEvents.userId, userId), eq(auditEvents.entityType, "user_preferences")))
    .orderBy(asc(auditEvents.createdAt));
const at = (instant: string) => vi.setSystemTime(new Date(instant));

integration("the day a month starts on", () => {
  beforeAll(database.create);
  afterAll(database.drop);
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    at("2026-06-10T12:00:00Z");
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("is the 1st for somebody who never chose, and nothing is kept about it", async () => {
    const actor = await somebody();
    expect(await getPreferences(actor)).toMatchObject({
      chosen: false,
      monthStartDay: 1,
      monthStarts: [],
    });
    const saved = await setPreferences(actor, { timezone: "UTC", defaultCurrency: "USD" });
    expect(saved).toMatchObject({ chosen: true, monthStartDay: 1, monthStarts: [] });
    expect(await historyOf(actor)).toEqual([]);
    // An audit entry that named a day would be one for a day nobody chose.
    expect(JSON.stringify(await auditOf(actor))).not.toContain("monthStarts");
  });

  it("counts from the next month that has not begun, and says the day that is", async () => {
    const actor = await somebody();
    await setPreferences(actor, { timezone: "UTC", defaultCurrency: "EUR", theme: "dark" });
    const saved = expectDeclared(
      preferencesResultSchema,
      await setPreferences(actor, { monthStartDay: 25 }),
    );
    expect(saved).toMatchObject({
      // The rest of what was chosen stays.
      timezone: "UTC",
      defaultCurrency: "EUR",
      theme: "dark",
      monthStartDay: 25,
      monthStarts: [{ firstMonth: "2026-07-01", day: 25, start: "2026-06-25" }],
    });
    expect(await getPreferences(actor)).toEqual(
      expect.objectContaining({ monthStartDay: 25, monthStarts: saved.monthStarts }),
    );
    expect((await auditOf(actor)).at(-1)).toMatchObject({
      operation: "update",
      before: { monthStarts: [] },
      after: { monthStarts: [{ firstMonth: "2026-07-01", day: 25 }] },
    });
  });

  it("writes nothing when the same day is sent again, however much later", async () => {
    const actor = await somebody();
    const saved = await setPreferences(actor, { timezone: "UTC", monthStartDay: 25 });
    at("2026-09-28T12:00:00Z");
    const again = await setPreferences(actor, { monthStartDay: 25 });
    expect(again.monthStarts).toEqual(saved.monthStarts);
    expect(again.updatedAt).toEqual(saved.updatedAt);
    expect(await auditOf(actor)).toHaveLength(1);
  });

  it("replaces a choice that had not begun, and leaves nothing when it is taken back", async () => {
    const actor = await somebody();
    await setPreferences(actor, { timezone: "UTC", monthStartDay: 25 });
    expect((await setPreferences(actor, { monthStartDay: 15 })).monthStarts).toEqual([
      { firstMonth: "2026-07-01", day: 15, start: "2026-07-15" },
    ]);
    expect((await setPreferences(actor, { monthStartDay: 1 })).monthStarts).toEqual([]);
    expect(await historyOf(actor)).toEqual([]);
    // Three changes, and the last of them is on record like the other two.
    expect((await auditOf(actor)).at(-1)).toMatchObject({
      before: { monthStarts: [{ firstMonth: "2026-07-01", day: 15 }] },
      after: { monthStarts: [] },
    });
  });

  it("keeps every day that has begun when another is chosen", async () => {
    const actor = await somebody();
    await setPreferences(actor, { timezone: "UTC", monthStartDay: 25 });
    at("2026-08-05T12:00:00Z");
    const saved = await setPreferences(actor, { monthStartDay: 1 });
    expect(saved.monthStartDay).toBe(1);
    expect(await historyOf(actor)).toEqual([
      { firstMonth: "2026-07-01", day: 25 },
      { firstMonth: "2026-09-01", day: 1 },
    ]);
  });

  it("goes by the day it is where the person lives", async () => {
    // The evening of the 24th in Los Angeles is already the 25th in Tokyo, and
    // only one of them can still have a month that starts on the 25th of June.
    at("2026-06-25T02:00:00Z");
    const [west, east] = [await somebody(), await somebody()];
    await setPreferences(west, { timezone: "America/Los_Angeles", monthStartDay: 25 });
    await setPreferences(east, { timezone: "Asia/Tokyo", monthStartDay: 25 });
    expect(await historyOf(west)).toEqual([{ firstMonth: "2026-07-01", day: 25 }]);
    expect(await historyOf(east)).toEqual([{ firstMonth: "2026-08-01", day: 25 }]);
    // A time zone sent with the day is the one the day is read in.
    const mover = await somebody();
    await setPreferences(mover, { timezone: "Asia/Tokyo" });
    await setPreferences(mover, { timezone: "America/Los_Angeles", monthStartDay: 25 });
    expect(await historyOf(mover)).toEqual([{ firstMonth: "2026-07-01", day: 25 }]);
  });

  it("does not move a month when only the time zone changes", async () => {
    const actor = await somebody();
    await setPreferences(actor, { timezone: "UTC", monthStartDay: 25 });
    await setPreferences(actor, { timezone: "Asia/Tokyo" });
    expect(await historyOf(actor)).toEqual([{ firstMonth: "2026-07-01", day: 25 }]);
  });

  it("is a choice, so what a browser guesses afterward is not taken", async () => {
    const actor = await somebody();
    await setPreferences(actor, { monthStartDay: 25 });
    const guessed = await setPreferences(actor, { timezone: "Asia/Tokyo", ifUnchosen: true });
    expect(guessed).toMatchObject({ timezone: "UTC", monthStartDay: 25, chosen: true });
  });

  it.each([0, 32, 1.5, "25", null])("refuses %s as a day", async (monthStartDay) => {
    const actor = await somebody();
    await expect(setPreferences(actor, { monthStartDay })).rejects.toThrow();
    expect(await getPreferences(actor)).toMatchObject({ chosen: false, monthStartDay: 1 });
  });

  it("takes no months from a request, only a day", async () => {
    const actor = await somebody();
    await setPreferences(actor, {
      monthStartDay: 25,
      monthStarts: [{ firstMonth: "2020-01-01", day: 3 }],
    });
    expect(await historyOf(actor)).toEqual([{ firstMonth: "2026-07-01", day: 25 }]);
  });

  it("belongs to one person, and goes with their account", async () => {
    const [one, other] = [await somebody(), await somebody()];
    await setPreferences(one, { monthStartDay: 25 });
    await setPreferences(other, { monthStartDay: 10 });
    expect((await getPreferences(one)).monthStarts).toEqual([
      { firstMonth: "2026-07-01", day: 25, start: "2026-06-25" },
    ]);
    await getDb().delete(user).where(eq(user.id, one.userId));
    expect(await historyOf(one)).toEqual([]);
    expect(await historyOf(other)).toHaveLength(1);
  });

  it("is kept once when two first choices arrive together", async () => {
    const actor = await somebody();
    await Promise.all([
      setPreferences(actor, { monthStartDay: 25 }),
      setPreferences(actor, { monthStartDay: 10 }),
    ]);
    expect(await historyOf(actor)).toHaveLength(1);
    const [row] = await getDb()
      .select({ userId: userPreferences.userId })
      .from(userPreferences)
      .where(eq(userPreferences.userId, actor.userId));
    expect(row).toBeDefined();
  });
});
