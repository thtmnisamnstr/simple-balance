import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { Actor } from "../../src/shared/domain.js";
import { defaultLedgerFileKinds, parseLedgerFileText } from "../../src/shared/ledger-file.js";
import { LEDGER_FILE_CONTENT_MAX_BYTES } from "../../src/server/config-limits.js";
import { getDb } from "../../src/server/db/client.js";
import { user } from "../../src/server/db/schema.js";
import { getBudgetYear } from "../../src/server/services/budget-year.js";
import { getBudgetReport, listBudgetPlans } from "../../src/server/services/budgets.js";
import {
  addLedgerFile,
  exportLedgerFile,
  moveLedgerFile,
  previewLedgerFile,
} from "../../src/server/services/ledger-file.js";
import { getPreferences, setPreferences } from "../../src/server/services/preferences.js";
import { type Books, nextKey, openBooks } from "./support/budget-books.js";
import { scratchDatabase } from "./support/scratch-database.js";

/**
 * The day a month starts on in a Simple Balance file: every one there has been,
 * so that the budgets that come with it say what they said where they were.
 *
 * The clock is held at the tenth of June 2026 unless a test moves it.
 */
const connection = process.env.TEST_DATABASE_URL;
const integration = describe.skipIf(!connection);
const database = scratchDatabase("month_start_file");
const LIMITS = { maxRows: 100_000, maxContentBytes: LEDGER_FILE_CONTENT_MAX_BYTES };

const at = (day: string) => vi.setSystemTime(new Date(`${day}T12:00:00Z`));
const kinds = defaultLedgerFileKinds.filter((kind) => kind !== "history");
const fileOf = async ({ actor }: Books) =>
  (await exportLedgerFile(actor, { kinds }, LIMITS)).ledgerFile;
const settingsIn = (text: string) => {
  const parsed = parseLedgerFileText(text);
  if (!parsed.ok) throw new Error(JSON.stringify(parsed.issues));
  return parsed.file.preferences;
};
let people = 0;
async function nobodyYet(): Promise<Actor> {
  const id = `month-file-${(people += 1)}`;
  await getDb()
    .insert(user)
    .values({ id, name: "Somebody", email: `${id}@example.test`, emailVerified: true });
  return { userId: id, source: "web" };
}
const sent = (ledgerFile: string, rest: Record<string, unknown> = {}) => ({
  ledgerFile,
  fileName: "simple-balance.json",
  idempotencyKey: nextKey(),
  ...rest,
});
/** Without the ids, which are the one thing two copies of a ledger do not share. */
const withoutIds = (value: unknown): unknown =>
  JSON.parse(
    JSON.stringify(value, (key, one) => (key === "id" || key.endsWith("Id") ? undefined : one)),
  );
const everyFigure = async (actor: Actor) =>
  withoutIds([
    await getBudgetReport(actor, { start: "2026-01-01", end: "2026-06-10" }),
    await getBudgetReport(actor, {
      periodUnit: "quarter",
      start: "2026-01-01",
      end: "2026-06-10",
    }),
    await getBudgetYear(actor, { year: 2026 }),
    // Two budgets of one category from one day are listed by their ids, which
    // each copy has its own of.
    (await listBudgetPlans(actor))
      .map(({ version: _version, ...plan }) => plan)
      .sort((left, right) =>
        `${left.targetName} ${left.periodUnit}`.localeCompare(
          `${right.targetName} ${right.periodUnit}`,
        ),
      ),
  ]);

/** Months from the 25th since March and from the 10th since May, with budgets over all of them. */
async function movedTwice() {
  at("2026-01-20");
  const books = await openBooks();
  const [food, trip, insurance] = [
    await books.category("Food"),
    await books.category("Trip"),
    await books.category("Insurance"),
  ];
  await setPreferences(books.actor, { monthStartDay: 25 });
  at("2026-04-26");
  await setPreferences(books.actor, { monthStartDay: 10 });
  at("2026-06-10");
  await books.budget({ categoryId: food.id }, "100.00", { rollover: true });
  await books.budget({ categoryId: food.id }, "300.00", { periodUnit: "quarter" });
  // The first of November is in October here, and the 28th of July in July.
  await books.budget({ categoryId: trip.id }, "0", {
    rollover: true,
    targetAmount: "1000.00",
    targetDate: "2026-11-01",
  });
  await books.budget({ categoryId: insurance.id }, "0", {
    rollover: true,
    targetAmount: "600.00",
    targetDate: "2026-07-28",
    targetRepeatMonths: 6,
  });
  await books.only({ categoryId: food.id }, "2026-05-28", "130.00");
  for (const day of ["2026-01-24", "2026-01-25", "2026-02-24", "2026-04-30", "2026-06-09"]) {
    await books.spend(day, "17.00", food.id);
  }
  return books;
}

integration("the day a month starts on, in a file", () => {
  beforeAll(database.create);
  afterAll(database.drop);
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    at("2026-06-10");
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("says nothing of it for somebody who never chose", async () => {
    const books = await openBooks();
    // The one before this one refuses a setting it does not know, and most
    // people's files have to go on being ones it can read.
    expect(settingsIn(await fileOf(books))).not.toHaveProperty("monthStarts");
  });

  it("carries every day there has been, and each figure comes out as it was", async () => {
    const books = await movedTwice();
    const text = await fileOf(books);
    expect(settingsIn(text)?.monthStarts).toEqual([
      { firstMonth: "2026-02-01", day: 25 },
      { firstMonth: "2026-06-01", day: 10 },
    ]);
    const other = await nobodyYet();
    await moveLedgerFile(other, sent(text));
    expect((await getPreferences(other)).monthStarts).toEqual(
      (await getPreferences(books.actor)).monthStarts,
    );
    expect(await everyFigure(other)).toEqual(await everyFigure(books.actor));
    // And out again as it came in.
    expect(settingsIn((await exportLedgerFile(other, { kinds }, LIMITS)).ledgerFile)).toEqual(
      settingsIn(text),
    );
  });

  it("asks before it takes the place of a day somebody chose here", async () => {
    const text = await fileOf(await movedTwice());
    const mine = await nobodyYet();
    await setPreferences(mine, { timezone: "UTC", defaultCurrency: "USD", monthStartDay: 15 });
    const before = (await getPreferences(mine)).monthStarts;
    const preview = await previewLedgerFile(mine, { ledgerFile: text });
    expect(preview.plan.preferences).toMatchObject({ differs: true, action: "undecided" });
    await expect(addLedgerFile(mine, sent(text))).rejects.toThrow();
    await addLedgerFile(mine, sent(text, { preferences: "keep" }));
    expect((await getPreferences(mine)).monthStarts).toEqual(before);
    await addLedgerFile(mine, sent(text, { preferences: "file" }));
    expect((await getPreferences(mine)).monthStarts.map(({ day }) => day)).toEqual([25, 10]);
    // With the same days on both sides there is nothing left to ask.
    const again = await previewLedgerFile(mine, { ledgerFile: text });
    expect(again.plan.preferences).toMatchObject({ differs: false, action: "none" });
  });

  it("keeps the day here when the file has none to say", async () => {
    const books = await openBooks();
    await books.spend("2026-06-01", "5.00", (await books.category("Food")).id);
    const text = await fileOf(books);
    const mine = await nobodyYet();
    await setPreferences(mine, { timezone: "UTC", defaultCurrency: "USD", monthStartDay: 25 });
    const preview = await previewLedgerFile(mine, { ledgerFile: text });
    expect(preview.plan.preferences.action).toBe("none");
    await addLedgerFile(mine, sent(text));
    expect((await getPreferences(mine)).monthStartDay).toBe(25);
  });
});
