/**
 * Billing on, for this file only — see `account-limit.integration.test.ts` for
 * why this is at module scope and restored afterward.
 */
const billingEnvironment = {
  SB_BILLING_ENABLED: "true",
  STRIPE_SECRET_KEY: "sk_test_account_refusals",
  STRIPE_PUBLISHABLE_KEY: "pk_test_account_refusals",
  STRIPE_WEBHOOK_SECRET: "whsec_account_refusals",
  STRIPE_PRICE_MONTHLY_ID: "price_monthly",
  STRIPE_PRICE_YEARLY_ID: "price_yearly",
} as const;
const originalEnvironment = Object.fromEntries(
  Object.keys(billingEnvironment).map((key) => [key, process.env[key]]),
);
Object.assign(process.env, billingEnvironment);

import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Actor } from "../../src/shared/domain.js";
import { getDb } from "../../src/server/db/client.js";
import { auditEvents, billingOverrides, user } from "../../src/server/db/schema.js";
import { summarizeOwnData } from "../../src/server/services/account-deletion.js";
import {
  createAccount,
  deleteAccount,
  getAccount,
  setAccountArchived,
  setActiveAccounts,
  updateAccount,
} from "../../src/server/services/accounts.js";
import { listPayees } from "../../src/server/services/payees.js";
import { getPreferences, setPreferences } from "../../src/server/services/preferences.js";
import { createStage } from "../../src/server/services/staging.js";
import { createTransactionTemplate } from "../../src/server/services/transaction-templates.js";
import {
  createTransaction,
  getTransaction,
  setTransactionDeleted,
} from "../../src/server/services/transactions.js";
import { scratchDatabase } from "./support/scratch-database.js";

const integration = describe.skipIf(!process.env.TEST_DATABASE_URL);
const database = scratchDatabase("account_refusals");

let keySeed = 0;
const nextKey = () => `refusal-${String((keySeed += 1)).padStart(6, "0")}`;

const owner = async (id: string): Promise<Actor> => {
  await getDb()
    .insert(user)
    .values({ id, name: id, email: `${id}@example.com`, emailVerified: true });
  return { userId: id, source: "web" };
};

const open = async (actor: Actor, name: string, openingBalance = "0") =>
  (
    await createAccount(actor, {
      name,
      type: "checking",
      currency: "USD",
      openingDate: "2026-01-01",
      openingBalance,
    })
  ).id;

const archive = async (actor: Actor, id: string) =>
  setAccountArchived(actor, id, (await getAccount(actor, id)).version, true);

const spend = (actor: Actor, accountId: string, payee: string, date = "2026-02-01") =>
  createTransaction(
    actor,
    {
      type: "withdrawal",
      date,
      payee,
      description: null,
      fromAccountId: accountId,
      amount: "5",
    } as never,
    nextKey(),
  );

const stage = (actor: Actor, accountId: string, payee: string) =>
  createStage(actor, {
    draft: {
      type: "withdrawal",
      date: "2025-11-03",
      payee,
      amount: "7",
      fromAccountId: accountId,
    },
    idempotencyKey: nextKey(),
  });

const preferenceAudits = async (actor: Actor) =>
  (
    await getDb()
      .select({ id: auditEvents.id })
      .from(auditEvents)
      .where(
        and(eq(auditEvents.userId, actor.userId), eq(auditEvents.entityType, "user_preferences")),
      )
  ).length;

/**
 * What an account refuses, and what it says about why: which account, how
 * many of what, and where the numbers are for a program that reads the details.
 */
integration("what an account refusal says", () => {
  beforeAll(async () => {
    await database.create();
  });

  afterAll(async () => {
    await database.drop();
    for (const [key, value] of Object.entries(originalEnvironment)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  /**
   * `current` is places in use on every refusal that carries it. Here it was
   * how many ids the caller had sent, beside a sentence that said the ledger
   * has three.
   */
  it("counts places in use as `current`, and the ids sent under a name of their own", async () => {
    const actor = await owner("refusal-current");
    const ids = [await open(actor, "One"), await open(actor, "Two"), await open(actor, "Three")];
    await expect(setActiveAccounts(actor, { accountIds: ids.slice(0, 2) })).rejects.toMatchObject({
      code: "CONFLICT",
      details: { limit: 3, current: 3, named: 2 },
    });
  });

  it("leaves a frozen account out of `current`", async () => {
    const actor = await owner("refusal-frozen");
    await getDb()
      .insert(billingOverrides)
      .values({
        userId: actor.userId,
        plan: "plus",
        expiresAt: new Date("2099-01-01"),
        reason: "account-refusals fixture",
        operator: "test",
      });
    const ids: string[] = [];
    for (const name of ["One", "Two", "Three", "Four"]) ids.push(await open(actor, name));
    await getDb().delete(billingOverrides).where(eq(billingOverrides.userId, actor.userId));
    await expect(setActiveAccounts(actor, { accountIds: ids })).rejects.toMatchObject({
      code: "CONFLICT",
      details: { limit: 3, current: 3, named: 4 },
    });
  });

  it("says which of the ids it was sent is archived, and which is not here", async () => {
    const actor = await owner("refusal-which");
    const live = await open(actor, "Everyday");
    const away = await open(actor, "Old savings");
    await archive(actor, away);
    await expect(setActiveAccounts(actor, { accountIds: [live, away] })).rejects.toMatchObject({
      code: "VALIDATION_ERROR",
      message: expect.stringContaining('"Old savings" is archived'),
      details: { accountId: away },
    });
    const nobody = "99999999-9999-4999-8999-999999999999";
    await expect(setActiveAccounts(actor, { accountIds: [live, nobody] })).rejects.toMatchObject({
      code: "NOT_FOUND",
      message: expect.stringContaining(nobody),
      details: { accountId: nobody },
    });
  });

  it("says how many staged rows stop an archive", async () => {
    const actor = await owner("refusal-archive");
    const account = await open(actor, "Everyday");
    await stage(actor, account, "Corner shop");
    await expect(archive(actor, account)).rejects.toMatchObject({
      code: "CONFLICT",
      message: expect.stringContaining("1 staged row names this account"),
      details: { stagedTransactionCount: 1 },
    });
    await stage(actor, account, "Bakery");
    await expect(archive(actor, account)).rejects.toMatchObject({
      message: expect.stringContaining("2 staged rows name this account"),
      details: { stagedTransactionCount: 2 },
    });
  });

  it("says what a delete is refused over", async () => {
    const actor = await owner("refusal-delete");
    const account = await open(actor, "Everyday");
    await createTransactionTemplate(actor, {
      name: "Rent",
      draft: { type: "withdrawal", fromAccountId: account, amount: "900" },
    } as never);
    const remove = async () =>
      deleteAccount(actor, account, (await getAccount(actor, account)).version);
    await expect(remove()).rejects.toMatchObject({
      code: "CONFLICT",
      message:
        "This account is used by 1 template. Change that first, or archive the account instead of deleting it.",
      details: { templateCount: 1, transactionCount: 0 },
    });
    await spend(actor, account, "Corner shop");
    await expect(remove()).rejects.toMatchObject({
      message:
        "This account is used by 1 transaction and 1 template. Archive it instead of deleting it.",
      details: { templateCount: 1, transactionCount: 1 },
    });
  });

  it("names the account a new name collides with, and says when it is archived", async () => {
    const actor = await owner("refusal-name");
    await open(actor, "Everyday");
    const away = await open(actor, "Old Savings");
    await archive(actor, away);
    await expect(open(actor, "EVERYDAY")).rejects.toMatchObject({
      code: "DUPLICATE",
      message: "An account called Everyday already exists. Choose another name.",
    });
    await expect(open(actor, "old savings")).rejects.toMatchObject({
      code: "DUPLICATE",
      message:
        "An archived account called Old Savings already exists. Restore it, or choose another name.",
      details: { duplicateAccountId: away },
    });
  });

  it("puts the currency refusal on the currency field", async () => {
    const actor = await owner("refusal-currency");
    const account = await open(actor, "Everyday", "10");
    await expect(
      updateAccount(actor, account, { currency: "EUR", expectedVersion: 1 }),
    ).rejects.toMatchObject({
      code: "CONFLICT",
      details: [
        {
          path: ["currency"],
          message: expect.stringContaining("Currency cannot change after the account is in use"),
        },
      ],
    });
  });

  it("counts payees as the Payees page lists them", async () => {
    const actor = await owner("payee-count");
    const account = await open(actor, "Everyday");
    await spend(actor, account, "Corner shop");
    // Two deleted against one waiting, so counting the wrong set of either
    // cannot come out at the right number.
    for (const [payee, date] of [
      ["Closed shop", "2026-02-02"],
      ["Shut shop", "2026-02-03"],
    ] as const) {
      const gone = await spend(actor, account, payee, date);
      const { version } = await getTransaction(actor, gone.id);
      await setTransactionDeleted(actor, gone.id, version, true, true);
    }
    await stage(actor, account, "Waiting shop");
    const listed = await listPayees(actor);
    expect(listed.map((payee) => payee.name).sort()).toEqual(["Corner shop", "Waiting shop"]);
    expect((await summarizeOwnData(actor)).payees).toBe(listed.length);
  });

  it("writes nothing when a preferences save would change nothing", async () => {
    const actor = await owner("prefs-unchanged");
    await setPreferences(actor, { timezone: "Europe/Paris", defaultCurrency: "EUR" });
    const before = await getPreferences(actor);
    const audited = await preferenceAudits(actor);
    const again = await setPreferences(actor, { timezone: "Europe/Paris", defaultCurrency: "EUR" });
    expect(again).toMatchObject({ timezone: "Europe/Paris", defaultCurrency: "EUR", chosen: true });
    expect((await getPreferences(actor)).updatedAt).toEqual(before.updatedAt);
    expect(await preferenceAudits(actor)).toBe(audited);
  });

  /** Choosing the defaults is a choice, and a row is how it is recorded. */
  it("still records a first choice of preferences that matches the defaults", async () => {
    const actor = await owner("prefs-defaults");
    expect((await getPreferences(actor)).chosen).toBe(false);
    await setPreferences(actor, { timezone: "UTC", defaultCurrency: "USD" });
    expect((await getPreferences(actor)).chosen).toBe(true);
    expect(await preferenceAudits(actor)).toBe(1);
  });

  it("stores a timezone in its own spelling, and never as another name for it", async () => {
    const actor = await owner("prefs-timezone");
    for (const [typed, stored] of [
      ["america/los_angeles", "America/Los_Angeles"],
      ["ASIA/KOLKATA", "Asia/Kolkata"],
      ["Asia/Kolkata", "Asia/Kolkata"],
      ["Europe/Kiev", "Europe/Kiev"],
      ["utc", "UTC"],
      ["US/Pacific", "US/Pacific"],
      ["+05:30", "+05:30"],
    ]) {
      await setPreferences(actor, { timezone: typed });
      expect((await getPreferences(actor)).timezone, typed).toBe(stored);
    }
  });
});
