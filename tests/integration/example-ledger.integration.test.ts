import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { exampleFrom } from "../../scripts/demo-ledger/example-ledger.mjs";
import { demoLedgerMove, monthEnd, shiftDay } from "../../scripts/demo-ledger/rebase.mjs";
import recorded from "../../src/client/example-ledger.json" with { type: "json" };
import { getDb } from "../../src/server/db/client.js";
import { user } from "../../src/server/db/schema.js";
import { listAccounts } from "../../src/server/services/accounts.js";
import { listCategories } from "../../src/server/services/categories.js";
import { moveLedgerFile } from "../../src/server/services/ledger-file.js";
import { listStages } from "../../src/server/services/staging.js";
import { getSummary } from "../../src/server/services/summary.js";
import { listTransactions } from "../../src/server/services/transactions.js";
import type { Actor } from "../../src/shared/domain.js";
import { todayIn } from "../../src/shared/recurrence-dates.js";
import { scratchDatabase } from "./support/scratch-database.js";

/**
 * The example page's recording, worked out again.
 *
 * The page asks no server for anything, so nothing about it goes wrong when the
 * demo ledger grows or a figure is worked out another way: it goes on showing
 * what was true when it was recorded. This moves the file in and compares, and
 * never writes the recording, because a check that rewrites what it is checking
 * is not one. `scripts/demo-ledger/record-example.mjs` is what records it.
 */
const connection = process.env.TEST_DATABASE_URL;
const database = scratchDatabase("example_ledger");
const actor: Actor = { userId: "example-ledger", source: "web" };

describe.skipIf(!connection)("the example page's recording", () => {
  beforeAll(async () => {
    await database.create();
    await getDb()
      .insert(user)
      .values({ id: actor.userId, name: "Alex Rivera", email: "alex@example.com" });
  });

  afterAll(async () => {
    await database.drop();
  });

  it("is what this application makes of the demo ledger's last finished month", async () => {
    const today = todayIn("UTC");
    await moveLedgerFile(actor, demoLedgerMove({ today, monthsBack: 1 }));
    const end = monthEnd(shiftDay(today, -1));
    const month = { start: `${end.slice(0, 8)}01`, end };
    const [summary, transactions, staged, accounts, categories] = await Promise.all([
      getSummary(actor, month),
      listTransactions(actor, { ...month, limit: "100" }),
      listStages(actor, { ...month, limit: "100" }),
      listAccounts(actor, today),
      listCategories(actor),
    ]);
    expect(transactions.nextCursor, "the month fits in one page").toBeNull();
    expect(
      exampleFrom({
        summary,
        transactions: transactions.items,
        staged: staged.items,
        accounts,
        categories,
      }),
      "record it again: npx tsx scripts/demo-ledger/record-example.mjs",
    ).toEqual(recorded);
  }, 60_000);
});
