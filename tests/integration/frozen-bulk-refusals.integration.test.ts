/**
 * The frozen-account guards nothing held: the bulk paths, the category merge
 * and the commit — and putting a frozen account away, which is held the other
 * way round.
 *
 * `assertAccountsWritable` is called at eight sites and the refusal was proved
 * at five of them. For two of the three left — `bulkDeleteTransactions` and
 * `mergeCategories` — that call is the *only* guard on the path: a bulk delete
 * reaches `repostTransaction`, which consults no freeze, and the merge does not
 * go through `prepareTransaction`. Deleting either line unguarded the path and
 * left all three tiers green.
 *
 * Archiving and deleting a frozen account were guarded too, and are not any
 * more: putting an account away gives it no place, so refusing it only stopped
 * somebody who had downgraded from tidying up. What has to hold instead is
 * that neither hands another frozen account a place, and that an archived one
 * still needs a free place to come back. The last block here holds both.
 *
 * `AGENTS.md` names "a payee **or category** merge that walks the whole ledger"
 * as the pair that must refuse. The payee half is pinned in
 * `frozen-accounts.integration.test.ts`; the twin written from the same
 * sentence was not, which is how a rule loses one of its halves.
 *
 * Two of them are defended in depth and are here for the case that gets past
 * the other guard:
 *
 *   - `bulkEditTransactions` also prepares each row, so a patch that leaves the
 *     accounts alone is refused by `resolveAccounts` regardless. The one that
 *     slips through without the call is a patch moving rows *off* the frozen
 *     account, which is exactly what `updateTransaction`'s own case covers one
 *     row at a time.
 *   - `commitStages` has no `assertAccountsWritable` of its own: it reads the
 *     freeze once and hands it to `validateDraft` and to
 *     `createTransactionWithinTx`, each of which reaches the same guard. So the
 *     refusal arrives as a row issue rather than as the sentence — the commit
 *     says every row must be complete and the frozen sentence is nested inside
 *     `issues`, which is what this asserts, because `/frozen/i` against the
 *     thrown message would quietly not match.
 *
 * Billing on, for this file only — see `account-limit.integration.test.ts` for
 * why this is at module scope and restored afterward.
 */
const billingEnvironment = {
  SB_BILLING_ENABLED: "true",
  STRIPE_SECRET_KEY: "sk_test_frozen_bulk",
  STRIPE_PUBLISHABLE_KEY: "pk_test_frozen_bulk",
  STRIPE_WEBHOOK_SECRET: "whsec_frozen_bulk",
  STRIPE_PRICE_MONTHLY_ID: "price_monthly",
  STRIPE_PRICE_YEARLY_ID: "price_yearly",
} as const;
const originalEnvironment = Object.fromEntries(
  Object.keys(billingEnvironment).map((key) => [key, process.env[key]]),
);
Object.assign(process.env, billingEnvironment);

import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Actor } from "../../src/shared/domain.js";
import { getDb } from "../../src/server/db/client.js";
import { billingOverrides, user } from "../../src/server/db/schema.js";
import {
  createAccount,
  deleteAccount,
  getAccount,
  listAccounts,
  setAccountArchived,
} from "../../src/server/services/accounts.js";
import { createCategory, mergeCategories } from "../../src/server/services/categories.js";
import {
  bulkEditStages,
  commitStages,
  createStage,
  getStage,
  listStages,
  previewBulkStageSelection,
} from "../../src/server/services/staging.js";
import {
  bulkDeleteTransactions,
  bulkEditTransactions,
  createTransaction,
  getBulkTransactionSelection,
} from "../../src/server/services/transactions.js";
import { getTransferMatches, joinTransfer } from "../../src/server/services/transfer-matches.js";
import { scratchDatabase } from "./support/scratch-database.js";

const connection = process.env.TEST_DATABASE_URL;
const integration = describe.skipIf(!connection);
const database = scratchDatabase("frozen_bulk_refusals");

let keySeed = 0;
const nextKey = () => `frozen-bulk-${String((keySeed += 1)).padStart(6, "0")}`;

const far = new Date("2099-01-01");

const freshOwner = async (id: string): Promise<Actor> => {
  await getDb()
    .insert(user)
    .values({ id, name: id, email: `${id}@example.com`, emailVerified: true });
  return { userId: id, source: "web" };
};

/** The paid plan, so four accounts can be opened, then gone again. */
const paidUntil = async (owner: Actor, expiresAt: Date | null) => {
  await getDb().delete(billingOverrides).where(eq(billingOverrides.userId, owner.userId));
  if (expiresAt === null) return;
  await getDb().insert(billingOverrides).values({
    userId: owner.userId,
    plan: "plus",
    expiresAt,
    reason: "frozen-bulk fixture",
    operator: "test",
  });
};

const open = async (owner: Actor, name: string) =>
  (
    await createAccount(owner, {
      name,
      type: "checking",
      currency: "USD",
      openingDate: "2026-01-01",
      openingBalance: "500",
    })
  ).id;

const spend = (owner: Actor, accountId: string, amount: string, payee = "Corner shop") =>
  createTransaction(
    owner,
    {
      type: "withdrawal",
      date: "2026-02-01",
      payee,
      description: null,
      fromAccountId: accountId,
      amount,
    },
    nextKey(),
  );

/**
 * A ledger whose fourth account is frozen, with the rows on it already written.
 *
 * Written while the plan was paid and frozen underneath them, which is the only
 * way a frozen account has rows to act on at all.
 */
const ledgerWithFrozenAccount = async (id: string, rows: readonly string[]) => {
  const owner = await freshOwner(id);
  await paidUntil(owner, far);
  const accounts: Record<string, string> = {};
  for (const name of ["First", "Second", "Third", "Fourth"]) {
    accounts[name] = await open(owner, name);
  }
  const written = [];
  for (const amount of rows) written.push(await spend(owner, accounts.Fourth!, amount));
  await paidUntil(owner, null);
  const frozen = (await listAccounts(owner)).filter((account) => account.frozen);
  expect(frozen.map((account) => account.name)).toEqual(["Fourth"]);
  return { owner, accounts, written };
};

const selection = (rows: readonly { id: string; version: number }[]) => ({
  mode: "ids" as const,
  items: rows.map((row) => ({ id: row.id, expectedVersion: row.version })),
});

integration("what a frozen account refuses when the request never names it", () => {
  beforeAll(async () => {
    await database.create();
  }, 60_000);

  afterAll(async () => {
    await database.drop();
    for (const [key, value] of Object.entries(originalEnvironment)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  it("refuses a mass delete of rows on it, whole rather than row by row", async () => {
    const { owner, written } = await ledgerWithFrozenAccount("frozen-bulk-delete", ["10", "11"]);

    await expect(
      bulkDeleteTransactions(owner, {
        selection: selection(written),
        idempotencyKey: nextKey(),
        dryRun: false,
      }),
    ).rejects.toThrow(/"Fourth" is frozen/);
  });

  it("refuses a mass edit that moves its rows off it", async () => {
    // The case the per-row `prepareTransaction` does not already cover: the
    // patch names a different account, so the row being prepared is about the
    // account it is moving to.
    const { owner, accounts, written } = await ledgerWithFrozenAccount("frozen-bulk-edit", ["12"]);

    await expect(
      bulkEditTransactions(owner, {
        selection: selection(written),
        patch: { accountId: accounts.First! },
        idempotencyKey: nextKey(),
        allowDuplicates: false,
      }),
    ).rejects.toThrow(/frozen/i);
  });

  /**
   * A selection is the one refusal here somebody can get past: the rest of it
   * goes through. So it names every account in the way rather than the first,
   * says what to leave out, and is told of before it is sent.
   */
  describe("over a selection only part of which is on one", () => {
    const mixed = async (id: string) => {
      const owner = await freshOwner(id);
      await paidUntil(owner, far);
      const accounts: Record<string, string> = {};
      for (const name of ["First", "Second", "Third", "Fourth", "Fifth"]) {
        accounts[name] = await open(owner, name);
      }
      const usable = await spend(owner, accounts.First!, "20");
      const closed = [
        await spend(owner, accounts.Fourth!, "21"),
        await spend(owner, accounts.Fourth!, "22"),
        await spend(owner, accounts.Fifth!, "23"),
      ];
      await paidUntil(owner, null);
      return { owner, accounts, usable, closed };
    };

    it("counts the rows on frozen accounts, and names the accounts, before anything is sent", async () => {
      const { owner, accounts, closed } = await mixed("frozen-bulk-preview");
      const snapshot = await getBulkTransactionSelection(owner, { filter: {}, excludedIds: [] });
      expect(snapshot).toMatchObject({ count: 4, frozenCount: 3 });
      expect(snapshot.frozenAccounts.map((account) => account.name).sort()).toEqual([
        "Fifth",
        "Fourth",
      ]);
      const without = await getBulkTransactionSelection(owner, {
        filter: { accountId: accounts.First! },
        excludedIds: closed.map((row) => row.id),
      });
      expect(without).toMatchObject({ count: 1, frozenCount: 0, frozenAccounts: [] });
    });

    it("names every one of them in the refusal, and lets the rest through", async () => {
      const { owner, accounts, usable, closed } = await mixed("frozen-bulk-mixed");
      const remove = (rows: readonly { id: string; version: number }[]) =>
        bulkDeleteTransactions(owner, {
          selection: selection(rows),
          idempotencyKey: nextKey(),
          dryRun: false,
        });
      const refused: unknown = await remove([usable, ...closed]).catch((error: unknown) => error);
      expect(refused).toMatchObject({
        message: expect.stringMatching(
          /^"(?:Fourth" and "Fifth|Fifth" and "Fourth)" are frozen\..* Take the transactions on them out of the selection, and the rest can go through\.$/,
        ),
        agentMessage: expect.stringMatching(/send this again without the transactions on them/),
        details: {
          accounts: expect.arrayContaining([
            { id: accounts.Fourth, name: "Fourth" },
            { id: accounts.Fifth, name: "Fifth" },
          ]),
        },
      });
      await expect(remove([usable])).resolves.toMatchObject({ updatedCount: 1 });
    });

    it("says no such thing when the account frozen is the one every row was to move to", async () => {
      const { owner, accounts, usable } = await mixed("frozen-bulk-onto");
      const refused: unknown = await bulkEditTransactions(owner, {
        selection: selection([usable]),
        patch: { accountId: accounts.Fourth! },
        idempotencyKey: nextKey(),
        allowDuplicates: false,
      }).catch((error: unknown) => error);
      expect(refused).toMatchObject({
        message: expect.stringMatching(/^"Fourth" is frozen\./),
        agentMessage: expect.not.stringMatching(/send this again without/),
      });
      expect((refused as Error).message).not.toMatch(/out of the selection/);
    });
  });

  it("refuses a category merge that would rewrite one of its rows", async () => {
    // The twin of the payee merge, and the same shape: the request names two
    // categories and no account at all, and finds the frozen account by
    // walking the ledger.
    const owner = (await ledgerWithFrozenAccount("frozen-bulk-merge", [])).owner;
    const accounts = (await listAccounts(owner)).reduce<Record<string, string>>(
      (found, account) => ({ ...found, [account.name]: String(account.id) }),
      {},
    );
    await paidUntil(owner, far);
    const groceries = await createCategory(owner, { name: "Groceries", kind: "expense" });
    const market = await createCategory(owner, { name: "Market", kind: "expense" });
    await createTransaction(
      owner,
      {
        type: "withdrawal",
        date: "2026-02-01",
        payee: "Village Stores",
        description: null,
        fromAccountId: accounts.Fourth!,
        amount: "13",
        categoryId: market.id,
      },
      nextKey(),
    );
    await paidUntil(owner, null);

    await expect(
      mergeCategories(owner, {
        sourceCategoryIds: [market.id],
        targetCategoryId: groceries.id,
        expectedVersions: { [market.id]: market.version },
        targetExpectedVersion: groceries.version,
      }),
    ).rejects.toThrow(/frozen/i);

    // Merged with another, there is one to leave out and one that can go on.
    const kiosk = await createCategory(owner, { name: "Kiosk", kind: "expense" });
    const merge = (sources: (typeof market)[]) =>
      mergeCategories(owner, {
        sourceCategoryIds: sources.map((category) => category.id),
        targetCategoryId: groceries.id,
        expectedVersions: Object.fromEntries(
          sources.map((category) => [category.id, category.version]),
        ),
        targetExpectedVersion: groceries.version,
      });
    await expect(merge([market, kiosk])).rejects.toThrow(
      /Leave the categories used on it out of the merge, and the rest can go through\.$/,
    );
    await expect(merge([kiosk])).resolves.toBeDefined();
  });

  it("refuses a commit of a staged row that would land on it, saying it is frozen", async () => {
    // `validateDraft` catches the refusal and files it against the row, and the
    // commit refused with "Every selected row must be complete": the row was, and
    // neither a person nor an agent was told what would let it commit.
    const { owner, accounts } = await ledgerWithFrozenAccount("frozen-bulk-commit", []);
    await paidUntil(owner, far);
    await createStage(owner, {
      draft: {
        type: "withdrawal",
        date: "2026-03-01",
        payee: "Staged while usable",
        description: null,
        fromAccountId: accounts.Fourth!,
        amount: "14",
      },
      idempotencyKey: nextKey(),
    });
    await paidUntil(owner, null);
    const queued = await listStages(owner, { page: 1, pageSize: 100 });

    await expect(
      commitStages(owner, {
        stagedIds: queued.items.map((staged) => staged.id),
        expectedVersions: Object.fromEntries(
          queued.items.map((staged) => [staged.id, staged.version]),
        ),
        idempotencyKey: nextKey(),
      }),
    ).rejects.toMatchObject({
      code: "VALIDATION_ERROR",
      status: 422,
      message: expect.stringMatching(/^"Fourth" is frozen/),
      agentMessage: expect.stringMatching(/whoami reports the plan/),
      details: {
        id: queued.items[0]!.id,
        accountId: accounts.Fourth!,
        issues: expect.arrayContaining([
          expect.objectContaining({ message: expect.stringMatching(/"Fourth" is frozen/) }),
        ]),
      },
    });
  });

  /**
   * A freeze is worked out and never stored, and the queue stored one: a row
   * kept the verdict it was staged with, so one staged before a downgrade read
   * Ready and could not be committed, and one staged after it went on needing
   * review once the account was back in use.
   */
  describe("a row waiting on a frozen account", () => {
    const waitingOn = (owner: Actor, accountId: string, payee: string) =>
      createStage(owner, {
        draft: {
          type: "withdrawal",
          date: "2026-03-01",
          payee,
          fromAccountId: accountId,
          amount: "14",
        },
        idempotencyKey: nextKey(),
      });
    const messages = (row: { validationIssues: { message: string }[] }) =>
      row.validationIssues.map((issue) => issue.message);
    const frozen = expect.stringMatching(/"Fourth" is frozen/);

    it("needs review while the account is frozen and is ready when it is not", async () => {
      const { owner, accounts } = await ledgerWithFrozenAccount("frozen-waiting", []);
      const during = await waitingOn(owner, accounts.Fourth!, "Staged while frozen");
      expect(messages(during)).toEqual([frozen]);
      await paidUntil(owner, far);
      const before = await waitingOn(owner, accounts.Fourth!, "Staged while usable");
      const elsewhere = await waitingOn(owner, accounts.First!, "Another account");
      expect(messages(before)).toEqual([]);

      const read = async () => ({
        valid: (await listStages(owner, { validity: "valid" })).items.map((row) => row.id).sort(),
        invalid: (await listStages(owner, { validity: "invalid" })).items
          .map((row) => row.id)
          .sort(),
        first: messages(await getStage(owner, before.id)),
        order: (await listStages(owner, { sort: "status", direction: "asc" })).items.at(-1)?.id,
        invalidCount: (await previewBulkStageSelection(owner, { filter: {} })).invalidCount,
      });
      const every = [during.id, before.id, elsewhere.id].sort();
      expect(await read()).toMatchObject({ valid: every, invalid: [], first: [], invalidCount: 0 });

      await paidUntil(owner, null);
      expect(await read()).toEqual({
        valid: [elsewhere.id],
        invalid: [during.id, before.id].sort(),
        first: [frozen],
        order: elsewhere.id,
        invalidCount: 2,
      });
      // Nobody edited the row, so a form open on it is not stale.
      expect((await getStage(owner, before.id)).version).toBe(before.version);

      const edited = await bulkEditStages(owner, {
        selection: selection([before]),
        patch: { payee: "Corner shop" },
        idempotencyKey: nextKey(),
      });
      expect(edited).toMatchObject({ updatedCount: 1, invalidCount: 1, validCount: 0 });
      await paidUntil(owner, far);
      expect(messages(await getStage(owner, before.id))).toEqual([]);
    });

    it("is offered no other half, and joins none", async () => {
      const { owner, accounts } = await ledgerWithFrozenAccount("frozen-halves", []);
      await paidUntil(owner, far);
      const out = await waitingOn(owner, accounts.First!, "To savings");
      const into = await createStage(owner, {
        draft: {
          type: "deposit",
          date: "2026-03-02",
          payee: "From checking",
          toAccountId: accounts.Fourth!,
          amount: "14",
        },
        idempotencyKey: nextKey(),
      });
      const offered = async () => ({
        flagged: (await listStages(owner, { validity: "transfer" })).items.length,
        forOut: (await getTransferMatches(owner, out.id, {})).matches.map((match) => match.id),
        forInto: (await getTransferMatches(owner, into.id, {})).matches.map((match) => match.id),
      });
      expect(await offered()).toEqual({ flagged: 2, forOut: [into.id], forInto: [out.id] });

      await paidUntil(owner, null);
      expect(await offered()).toEqual({ flagged: 0, forOut: [], forInto: [] });
      await expect(
        joinTransfer(owner, {
          stagedId: out.id,
          expectedVersion: out.version,
          other: { kind: "staged", id: into.id, expectedVersion: into.version },
          idempotencyKey: nextKey(),
        }),
      ).rejects.toMatchObject({ details: { issues: [{ field: "draft", message: frozen }] } });
    });
  });

  describe("putting a frozen account away", () => {
    const frozenNames = async (owner: Actor) =>
      (await listAccounts(owner))
        .filter((account) => account.frozen)
        .map((account) => account.name)
        .sort();

    /** Five accounts, so archiving or deleting one frozen account leaves another to watch. */
    const ledgerWithTwoFrozen = async (id: string, rowsOnFourth: readonly string[] = []) => {
      const owner = await freshOwner(id);
      await paidUntil(owner, far);
      const accounts: Record<string, string> = {};
      for (const name of ["First", "Second", "Third", "Fourth", "Fifth"]) {
        accounts[name] = await open(owner, name);
      }
      for (const amount of rowsOnFourth) await spend(owner, accounts.Fourth!, amount);
      await paidUntil(owner, null);
      expect(await frozenNames(owner)).toEqual(["Fifth", "Fourth"]);
      return { owner, accounts };
    };

    it("archives one, closing it at zero and giving the other no place", async () => {
      const { owner, accounts } = await ledgerWithTwoFrozen("frozen-archive", ["40"]);
      const fourth = await getAccount(owner, accounts.Fourth!);

      const archived = await setAccountArchived(owner, accounts.Fourth!, fourth.version, true);
      expect(archived.archivedAt).not.toBeNull();
      expect(archived.balance).toMatch(/^0(\.0+)?$/);
      expect(await frozenNames(owner)).toEqual(["Fifth"]);
      expect(
        (await listAccounts(owner))
          .filter((account) => !account.frozen)
          .map((account) => account.name)
          .sort(),
      ).toEqual(["First", "Second", "Third"]);
      // Coming back is where the limit is enforced, so the archive is not the
      // first half of a swap.
      await expect(
        setAccountArchived(owner, accounts.Fourth!, archived.version, false),
      ).rejects.toThrow(/needs one of those places/);
    });

    it("deletes one with nothing on it, giving the other no place", async () => {
      const { owner, accounts } = await ledgerWithTwoFrozen("frozen-delete");
      const fifth = await getAccount(owner, accounts.Fifth!);

      await expect(deleteAccount(owner, accounts.Fifth!, fifth.version)).resolves.toMatchObject({
        deleted: true,
      });
      expect(await frozenNames(owner)).toEqual(["Fourth"]);
      expect((await listAccounts(owner)).map((account) => account.name).sort()).toEqual([
        "First",
        "Fourth",
        "Second",
        "Third",
      ]);
    });

    it("sends one with history to the archive instead, as it would any account", async () => {
      const { owner, accounts } = await ledgerWithTwoFrozen("frozen-delete-used", ["12"]);
      const fourth = await getAccount(owner, accounts.Fourth!);

      await expect(deleteAccount(owner, accounts.Fourth!, fourth.version)).rejects.toThrow(
        /Archive it instead/,
      );
    });

    it("answers a restore of one that is already live with its real standing", async () => {
      // The no-op path used to sit behind the freeze check, which made
      // `frozen: false` true by construction there. Without the check it has
      // to be read.
      const { owner, accounts } = await ledgerWithTwoFrozen("frozen-restore-noop");
      const fourth = await getAccount(owner, accounts.Fourth!);

      const answer = await setAccountArchived(owner, accounts.Fourth!, fourth.version, false);
      expect(answer.frozen).toBe(true);
      expect(answer.version).toBe(fourth.version);
    });
  });
});
