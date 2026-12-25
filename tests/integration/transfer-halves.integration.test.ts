import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Actor } from "../../src/shared/domain.js";
import { getDb } from "../../src/server/db/client.js";
import { stagedTransactions, user } from "../../src/server/db/schema.js";
import { createAccount } from "../../src/server/services/accounts.js";
import {
  commitStages,
  createStage,
  listStages,
  getStagedDuplicateReview,
} from "../../src/server/services/staging.js";
import {
  bulkEditTransactions,
  createTransaction,
  updateTransaction,
} from "../../src/server/services/transactions.js";
import { scratchDatabase } from "./support/scratch-database.js";

const integration = describe.skipIf(!process.env.TEST_DATABASE_URL);
const database = scratchDatabase("halves");
const actor: Actor = { userId: "transfer-halves", source: "web" };

/**
 * A statement has its own account's half of a transfer and calls it money that
 * left, or money that came in. Somebody who made that line a transfer is offered
 * the line again the next time the statement comes in.
 */
integration("a statement's line and the transfer it was made into", () => {
  let checking: string;
  let card: string;
  let savings: string;
  let euros: string;
  let keys = 0;
  const key = () => `halves-${(keys += 1)}`;

  const stage = async (draft: Record<string, unknown>) =>
    (await createStage(actor, { idempotencyKey: key(), draft })) as {
      id: string;
      version: number;
    };
  const listed = async (id: string) =>
    (await listStages(actor, { limit: 200 })).items.find((row) => row.id === id)!;
  const commit = (rows: { id: string; version: number }[], allowDuplicates = false) =>
    commitStages(actor, {
      stagedIds: rows.map((row) => row.id),
      expectedVersions: Object.fromEntries(rows.map((row) => [row.id, row.version])),
      idempotencyKey: key(),
      allowDuplicates,
    });
  const transfer = (date: string, amount: string, extra: Record<string, unknown> = {}) => ({
    type: "transfer" as const,
    date,
    payee: "Card payment",
    description: null,
    fromAccountId: checking,
    toAccountId: card,
    sourceAmount: amount,
    ...extra,
  });
  const left = (date: string, amount: string, extra: Record<string, unknown> = {}) => ({
    type: "withdrawal" as const,
    date,
    payee: "Card payment",
    description: null,
    fromAccountId: checking,
    amount,
    ...extra,
  });
  const reached = (date: string, amount: string, extra: Record<string, unknown> = {}) => ({
    type: "deposit" as const,
    date,
    payee: "Card payment",
    description: null,
    toAccountId: card,
    amount,
    ...extra,
  });

  beforeAll(async () => {
    await database.create();
    await getDb().insert(user).values({
      id: actor.userId,
      name: "Transfer halves",
      email: "transfer-halves@example.com",
      emailVerified: true,
    });
    const opened = [];
    for (const [name, type, currency] of [
      ["Checking", "checking", "USD"],
      ["Card", "credit_card", "USD"],
      ["Savings", "savings", "USD"],
      ["Euros", "checking", "EUR"],
    ] as const) {
      opened.push(
        await createAccount(actor, {
          name,
          type,
          currency,
          openingDate: "2026-01-01",
          openingBalance: "0",
        }),
      );
    }
    [checking, card, savings, euros] = opened.map((account) => account.id) as [
      string,
      string,
      string,
      string,
    ];
  });
  afterAll(() => database.drop());

  it("is badged in the queue from either account's statement, a few days apart", async () => {
    const made = await createTransaction(actor, transfer("2026-02-03", "210.00"), key());
    const from = await stage(left("2026-02-05", "210.00", { payee: "PAYMENT THANK YOU" }));
    const into = await stage(reached("2026-02-02", "210.00", { payee: "Received" }));
    for (const row of [from, into]) {
      expect((await listed(row.id)).likelyDuplicateOfId).toBe(made.id);
      const review = await getStagedDuplicateReview(actor, row.id);
      expect(JSON.stringify(review)).toContain(made.id);
    }
  });

  it("is not matched on the other account, or on another amount", async () => {
    await createTransaction(actor, transfer("2026-02-13", "75.00"), key());
    const rows = [
      await stage(left("2026-02-13", "75.00", { fromAccountId: card })),
      await stage(reached("2026-02-13", "75.00", { toAccountId: checking })),
      await stage(left("2026-02-13", "75.01")),
    ];
    for (const row of rows) expect((await listed(row.id)).likelyDuplicateOfId).toBeNull();
  });

  it("is refused at commit when it is the same day and payee, and allowed when asked", async () => {
    await createTransaction(actor, transfer("2026-03-03", "31.00"), key());
    const again = await stage(left("2026-03-03", "31.00"));
    await expect(commit([again])).rejects.toThrow(/matches a committed transaction/);
    await expect(commit([again], true)).resolves.toBeDefined();
    const arrived = await stage(reached("2026-03-03", "31.00"));
    await expect(commit([arrived])).rejects.toThrow(/matches a committed transaction/);
  });

  it("leaves both open to an edit that moves nothing, once both are in the books", async () => {
    const both = [
      await createTransaction(actor, transfer("2026-03-05", "33.00"), key()),
      await createTransaction(actor, left("2026-03-05", "33.00"), key(), true),
    ] as const;
    const edit = (index: 0 | 1, changed: Record<string, unknown>) =>
      updateTransaction(actor, both[index].id, {
        draft: {
          ...(index ? left("2026-03-05", "33.00") : transfer("2026-03-05", "33.00")),
          ...changed,
        },
        expectedVersion: both[index].version,
      });
    await expect(edit(0, { notes: "Paid early" })).resolves.toMatchObject({ version: 2 });
    await expect(edit(1, { notes: "Paid early" })).resolves.toMatchObject({ version: 2 });
    // One that moves onto another is still asked about.
    const elsewhere = await createTransaction(actor, left("2026-03-06", "33.00"), key());
    await expect(
      updateTransaction(actor, elsewhere.id, {
        draft: left("2026-03-05", "33.00"),
        expectedVersion: elsewhere.version,
      }),
    ).rejects.toThrow(/appears to be a duplicate/);
    // And the same of many at once, which was asked of every row it named.
    const editAll = (rows: { id: string; version: number }[], patch: Record<string, unknown>) =>
      bulkEditTransactions(actor, {
        selection: {
          mode: "ids",
          items: rows.map(({ id, version }) => ({ id, expectedVersion: version })),
        },
        patch,
        idempotencyKey: key(),
      });
    const [whole, half] = both.map(({ id }) => ({ id, version: 2 })) as [
      { id: string; version: number },
      { id: string; version: number },
    ];
    await expect(editAll([half], { notes: "Early" })).resolves.toMatchObject({ updatedCount: 1 });
    half.version += 1;
    await expect(editAll([whole, half], { notes: "Earlier" })).resolves.toMatchObject({
      updatedCount: 2,
    });
    const now = [whole, half].map(({ id, version }) => ({ id, version: version + 1 }));
    for (const rows of [[elsewhere], [elsewhere, ...now], [...now, elsewhere]]) {
      await expect(editAll(rows, { date: "2026-03-05" })).rejects.toMatchObject({
        code: "DUPLICATE",
      });
    }
  });

  it("is refused the other way round, a transfer over the line it was made from", async () => {
    await createTransaction(actor, left("2026-03-13", "32.00"), key());
    await createTransaction(actor, reached("2026-03-14", "33.00"), key());
    const overLeft = await stage(transfer("2026-03-13", "32.00"));
    const overReached = await stage(transfer("2026-03-14", "33.00"));
    expect((await listed(overLeft.id)).likelyDuplicateOfId).not.toBeNull();
    expect((await listed(overReached.id)).likelyDuplicateOfId).not.toBeNull();
    await expect(commit([overLeft])).rejects.toThrow(/matches a committed transaction/);
    await expect(commit([overReached])).rejects.toThrow(/matches a committed transaction/);
  });

  it("compares a conversion on what reached the other account", async () => {
    await createTransaction(
      actor,
      transfer("2026-03-20", "100.00", { toAccountId: euros, destinationAmount: "92.00" }),
      key(),
    );
    const paidIn = await stage(reached("2026-03-20", "92.00", { toAccountId: euros }));
    const sent = await stage(reached("2026-03-20", "100.00", { toAccountId: euros }));
    expect((await listed(paidIn.id)).likelyDuplicateOfId).not.toBeNull();
    expect((await listed(sent.id)).likelyDuplicateOfId).toBeNull();
  });

  it("does not take two transfers sharing one half for the same one", async () => {
    await createTransaction(actor, transfer("2026-04-03", "50.00"), key());
    await expect(
      createTransaction(actor, transfer("2026-04-03", "50.00", { toAccountId: savings }), key()),
    ).resolves.toBeDefined();
  });

  it("is refused between two rows of one commit, whichever id comes first", async () => {
    // Rows are compared in the order of their ids, which are random.
    const lowest = async (row: { id: string; version: number }) => {
      const id = `00000000-0000-4000-8000-${String((keys += 1)).padStart(12, "0")}`;
      await getDb().update(stagedTransactions).set({ id }).where(eq(stagedTransactions.id, row.id));
      return { ...row, id };
    };
    const day = "2026-05-03";
    const whole = await stage(transfer(day, "61.00"));
    const half = await lowest(await stage(left(day, "61.00")));
    await expect(commit([whole, half])).rejects.toThrow(/appear to be duplicates/);
    const lower = await lowest(whole);
    const lowerStill = await stage(left(day, "61.00", { notes: "Again" }));
    await expect(commit([lower, lowerStill])).rejects.toThrow(/appear to be duplicates/);
    // Shares a half with the transfer and is not the same money.
    const elsewhere = await stage(transfer(day, "61.00", { toAccountId: savings }));
    await expect(commit([lower, elsewhere])).resolves.toBeDefined();
  });
});
