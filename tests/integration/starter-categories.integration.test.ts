import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { getDb } from "../../src/server/db/client.js";
import { auditEvents, user } from "../../src/server/db/schema.js";
import { getPreferences, setPreferences } from "../../src/server/services/preferences.js";
import type { Actor } from "../../src/shared/domain.js";
import { scratchDatabase } from "./support/scratch-database.js";

/**
 * The starter categories are offered once: an answer given on one device is the
 * answer on every other, so it is stored with the person rather than in a
 * browser.
 */
const connection = process.env.TEST_DATABASE_URL;
const database = scratchDatabase("starter_categories");
const actor: Actor = { userId: "starter-categories", source: "web" };

describe.skipIf(!connection)("whether the starter categories have been answered", () => {
  beforeAll(async () => {
    await database.create();
    await getDb()
      .insert(user)
      .values({ id: actor.userId, name: "New Person", email: "new@example.com" });
  });

  afterAll(async () => {
    await database.drop();
  });

  it("starts unanswered, for a new account and for one from before the column", async () => {
    expect((await getPreferences(actor)).starterCategoriesAnswered).toBe(false);
    await setPreferences(actor, { timezone: "Asia/Tokyo", defaultCurrency: "JPY" });
    expect((await getPreferences(actor)).starterCategoriesAnswered).toBe(false);
  });

  it("records the answer and leaves every setting as it was", async () => {
    await setPreferences(actor, { starterCategoriesAnswered: true });
    expect(await getPreferences(actor)).toMatchObject({
      starterCategoriesAnswered: true,
      timezone: "Asia/Tokyo",
      defaultCurrency: "JPY",
    });
    // And a later change to a setting does not ask again.
    await setPreferences(actor, { theme: "dark" });
    expect((await getPreferences(actor)).starterCategoriesAnswered).toBe(true);
  });

  it("is never taken back", async () => {
    await expect(setPreferences(actor, { starterCategoriesAnswered: false })).rejects.toThrow();
    expect((await getPreferences(actor)).starterCategoriesAnswered).toBe(true);
  });

  it("does not let a browser's guess overwrite a timezone by answering", async () => {
    const events = await getDb()
      .select()
      .from(auditEvents)
      .where(eq(auditEvents.entityId, actor.userId));
    expect(events.length).toBe(3);
    await setPreferences(actor, { timezone: "UTC", ifUnchosen: true });
    expect((await getPreferences(actor)).timezone).toBe("Asia/Tokyo");
  });
});
