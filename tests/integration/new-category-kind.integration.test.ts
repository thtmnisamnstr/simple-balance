import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Actor } from "../../src/shared/domain.js";
import { getDb } from "../../src/server/db/client.js";
import { categories, stagedTransactions, user } from "../../src/server/db/schema.js";
import { createAccount } from "../../src/server/services/accounts.js";
import { commitStages, createStage } from "../../src/server/services/staging.js";
import { scratchDatabase } from "./support/scratch-database.js";

const integration = describe.skipIf(!process.env.TEST_DATABASE_URL);
const database = scratchDatabase("newkind");
const actor: Actor = { userId: "new-category-kind", source: "web" };

/**
 * Rows commit in the order of their ids, which are random, so every case here
 * gives the odd row out the lowest id there is.
 */
integration("the kind of a category made by committing the queue", () => {
  let accountId: string;
  let keys = 0;
  const key = () => `new-kind-${(keys += 1)}`;

  const stage = async (
    direction: "deposit" | "withdrawal",
    categoryName: string,
    extra: Record<string, unknown> = {},
  ) => {
    keys += 1;
    const created = await createStage(actor, {
      idempotencyKey: key(),
      draft: {
        type: direction,
        date: "2026-04-02",
        payee: `Shop ${keys}`,
        amount: `${keys}.00`,
        [direction === "deposit" ? "toAccountId" : "fromAccountId"]: accountId,
        categoryName,
        ...extra,
      },
    });
    return created as { id: string; version: number };
  };
  /** The same row under an id every other sorts after. */
  const first = async (row: { id: string; version: number }) => {
    const id = `00000000-0000-4000-8000-${String((keys += 1)).padStart(12, "0")}`;
    await getDb().update(stagedTransactions).set({ id }).where(eq(stagedTransactions.id, row.id));
    return { ...row, id };
  };
  const commit = (rows: { id: string; version: number }[]) =>
    commitStages(actor, {
      stagedIds: rows.map((row) => row.id),
      expectedVersions: Object.fromEntries(rows.map((row) => [row.id, row.version])),
      idempotencyKey: key(),
    });
  const kindOf = async (name: string) => {
    const [row] = await getDb()
      .select({ kind: categories.kind })
      .from(categories)
      .where(and(eq(categories.userId, actor.userId), eq(categories.name, name)));
    return row?.kind;
  };

  beforeAll(async () => {
    await database.create();
    await getDb().insert(user).values({
      id: actor.userId,
      name: "New kind",
      email: "new-kind@example.com",
      emailVerified: true,
    });
    accountId = (
      await createAccount(actor, {
        name: "Checking",
        type: "checking",
        currency: "USD",
        openingDate: "2026-01-01",
        openingBalance: "0",
      })
    ).id;
  });
  afterAll(() => database.drop());

  it("is the way most of the rows run, whichever commits first", async () => {
    const refund = await first(await stage("deposit", "Pharmacy"));
    const bought = [await stage("withdrawal", "Pharmacy"), await stage("withdrawal", "pharmacy ")];
    await commit([refund, ...bought]);
    expect(await kindOf("Pharmacy")).toBe("expense");
  });

  it("counts the rows left waiting, so a refund committed alone does not decide", async () => {
    const refund = await stage("deposit", "Hardware");
    await stage("withdrawal", "Hardware");
    await stage("withdrawal", "Hardware");
    await commit([refund]);
    expect(await kindOf("Hardware")).toBe("expense");
  });

  it("is what somebody said, over the count and over what the other rows say", async () => {
    const said = await stage("deposit", "Rebates", { categoryKind: "income" });
    await stage("withdrawal", "Rebates", { categoryKind: "expense" });
    await stage("withdrawal", "Rebates", { categoryKind: "expense" });
    await commit([said]);
    expect(await kindOf("Rebates")).toBe("income");
  });

  it("takes the answer of a row left waiting over a count, where it says something", async () => {
    // A withdrawal somebody called income coming back.
    await stage("withdrawal", "Stipend", { categoryKind: "income" });
    const quiet = await stage("withdrawal", "Stipend");
    await commit([quiet]);
    expect(await kindOf("Stipend")).toBe("income");
    // A form sends the kind a direction implies when nobody touched the
    // question, so this deposit says no more than that it is a deposit.
    await stage("deposit", "Kiosk", { categoryKind: "income" });
    await commit([await stage("withdrawal", "Kiosk"), await stage("withdrawal", "Kiosk")]);
    expect(await kindOf("Kiosk")).toBe("expense");
  });

  it("is not a word that is no kind, on a row left waiting for it", async () => {
    await stage("withdrawal", "Bakery", { categoryKind: "Expense" });
    await commit([await stage("withdrawal", "Bakery")]);
    expect(await kindOf("Bakery")).toBe("expense");
  });

  it("counts a split's categories, one by one", async () => {
    const split = await first(
      await stage("deposit", "", {
        amount: "12.00",
        categoryName: null,
        legs: [
          { categoryName: "Lunch", amount: "7.00" },
          { categoryName: "Parking", amount: "5.00" },
        ],
      }),
    );
    const others = [
      await stage("withdrawal", "Lunch"),
      await stage("withdrawal", "Lunch"),
      await stage("withdrawal", "Parking"),
      await stage("withdrawal", "Parking"),
    ];
    await commit([split, ...others]);
    expect([await kindOf("Lunch"), await kindOf("Parking")]).toEqual(["expense", "expense"]);
  });

  it("answers for the whole commit when it is written in batches", async () => {
    const refunds = [];
    for (let index = 0; index < 3; index += 1) {
      refunds.push(await first(await stage("deposit", "Groceries")));
    }
    const rows = await getDb()
      .insert(stagedTransactions)
      .values(
        Array.from({ length: 600 }, (_, index) => ({
          userId: actor.userId,
          draft: {
            type: "withdrawal",
            date: "2026-05-02",
            payee: `Market ${index}`,
            amount: `${index + 1}.25`,
            fromAccountId: accountId,
            ...(index > 550 ? { categoryName: "Groceries" } : {}),
          },
          validationIssues: [],
        })),
      )
      .returning({ id: stagedTransactions.id, version: stagedTransactions.version });
    await commit([...refunds, ...rows]);
    expect(await kindOf("Groceries")).toBe("expense");
  }, 60_000);
});
