import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { Actor } from "../../src/shared/domain.js";
import { todayIn } from "../../src/shared/recurrence-dates.js";
import { getDb } from "../../src/server/db/client.js";
import { user } from "../../src/server/db/schema.js";
import {
  createAccount,
  getAccount,
  setAccountArchived,
} from "../../src/server/services/accounts.js";
import { createCategory } from "../../src/server/services/categories.js";
import { setPreferences } from "../../src/server/services/preferences.js";
import {
  createRecurrence,
  proposeDueOccurrences,
  updateRecurrence,
} from "../../src/server/services/recurrences.js";
import { commitStages, listStages } from "../../src/server/services/staging.js";
import {
  bulkEditTransactionTemplates,
  createTransactionTemplate,
  updateTransactionTemplate,
} from "../../src/server/services/transaction-templates.js";
import { scratchDatabase } from "./support/scratch-database.js";

const integration = describe.skipIf(!process.env.TEST_DATABASE_URL);
const database = scratchDatabase("split_part_templates");

/** A template and a schedule that hold a part in another account, and what they do with it. */
let actor: Actor;
let checking: string;
let spare: string;
let mortgage: string;
let interest: string;
const today = todayIn("UTC");

const person = async (): Promise<Actor> => {
  const id = randomUUID();
  await getDb()
    .insert(user)
    .values({ id, name: id, email: `${id}@example.com`, emailVerified: true });
  return { userId: id, source: "web" };
};
const account = async (who: Actor, name: string, type: string, openingBalance: string) =>
  (
    await createAccount(who, {
      name,
      type,
      currency: "USD",
      openingDate: "2026-01-01",
      openingBalance,
    } as Parameters<typeof createAccount>[1])
  ).id;
const shape = (extra: Record<string, unknown> = {}) => ({
  type: "withdrawal",
  payee: "Home Loan Servicing",
  fromAccountId: checking,
  amount: "1896.20",
  legs: [
    { accountId: mortgage, amount: "271.20" },
    { categoryId: interest, amount: "1625.00" },
  ],
  ...extra,
});
const template = (draft = shape()) =>
  createTransactionTemplate(actor, { name: randomUUID(), draft } as unknown as Parameters<
    typeof createTransactionTemplate
  >[1]);
const recurrence = (extra: Record<string, unknown> = {}) =>
  createRecurrence(actor, {
    name: randomUUID(),
    shape: shape(extra),
    schedule: { frequency: "monthly", anchorDate: today },
  } as unknown as Parameters<typeof createRecurrence>[1]);
const messageOf = async (work: Promise<unknown>) => {
  const error = await work.then(
    () => undefined,
    (thrown: unknown) => thrown as Error & { issues?: { path: unknown[]; message: string }[] },
  );
  if (!error) throw new Error("It was allowed");
  return error.issues?.[0]
    ? `${error.issues[0].path.join(".")}: ${error.issues[0].message}`
    : error.message;
};

integration("a template and a recurring transaction with a part in another account", () => {
  beforeAll(database.create);
  afterAll(database.drop);
  beforeEach(async () => {
    actor = await person();
    await setPreferences(actor, { timezone: "UTC", defaultCurrency: "USD" });
    checking = await account(actor, "Checking", "checking", "10000");
    spare = await account(actor, "Spare", "checking", "0");
    mortgage = await account(actor, "Mortgage", "loan", "0");
    interest = (await createCategory(actor, { name: "Interest", kind: "expense" })).id;
  });

  it("names nobody else's account in a part", async () => {
    const theirs = await account(await person(), "Theirs", "loan", "0");
    const legs = [
      { accountId: theirs, amount: "271.20" },
      { categoryId: interest, amount: "1625.00" },
    ];
    expect(await messageOf(template(shape({ legs })))).toBe("That account is not one of yours");
    expect(await messageOf(recurrence({ legs }))).toBe("That account is not one of yours");
    const mine = await template();
    expect(
      await messageOf(
        updateTransactionTemplate(actor, mine.id, {
          expectedVersion: mine.version,
          draft: shape({ legs }),
        } as unknown as Parameters<typeof updateTransactionTemplate>[2]),
      ),
    ).toBe("That account is not one of yours");
  });

  it("is in no part on its own account, by itself or in a mass edit", async () => {
    expect(await messageOf(template(shape({ fromAccountId: mortgage })))).toMatch(
      /^draft\.legs\.0\.accountId: /,
    );
    const one = await template();
    const other = await template(shape({ legs: undefined }));
    const edit = (patch: Record<string, unknown>) =>
      bulkEditTransactionTemplates(actor, {
        selection: {
          items: [one, other].map(({ id, version }) => ({ id, expectedVersion: version })),
        },
        patch,
        idempotencyKey: randomUUID(),
      });
    const error = await edit({ fromAccountId: mortgage }).catch((thrown: unknown) => thrown);
    expect(error).toMatchObject({
      code: "VALIDATION_ERROR",
      message: expect.stringMatching(/has a part on that account/),
      details: { templateIds: [one.id] },
    });
    expect(await edit({ fromAccountId: spare })).toMatchObject({ changedCount: 2 });
  });

  it("proposes the payment on its day, and committing it pays the loan down", async () => {
    const made = await recurrence();
    expect(await proposeDueOccurrences({ ...actor, source: "schedule" }, made.id, today, 5)).toBe(
      "proposed",
    );
    const [row] = (await listStages(actor, { limit: 10 })).items;
    expect(row).toMatchObject({
      validationIssues: [],
      draft: { legs: [{ accountId: mortgage }, { categoryId: interest }] },
    });
    await commitStages(actor, {
      stagedIds: [row!.id],
      expectedVersions: { [row!.id]: row!.version },
      idempotencyKey: randomUUID(),
    });
    expect(await getAccount(actor, mortgage)).toMatchObject({ balance: "271.2" });
  });

  it("goes on proposing where that account was archived, and says which part", async () => {
    const made = await recurrence();
    await setAccountArchived(actor, mortgage, 1, true);
    await proposeDueOccurrences({ ...actor, source: "schedule" }, made.id, today, 5);
    const [row] = (await listStages(actor, { limit: 10 })).items;
    expect(row!.validationIssues).toEqual(
      expect.arrayContaining([
        {
          field: "legs.0.accountId",
          message: "This recurring transaction names an archived account",
        },
      ]),
    );
    // Its name can still be put right with the account as it is.
    expect(
      await updateRecurrence(actor, made.id, {
        expectedVersion: made.version,
        name: "Paid off",
      } as Parameters<typeof updateRecurrence>[2]),
    ).toMatchObject({ name: "Paid off" });
  });
});
