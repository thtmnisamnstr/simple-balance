import { randomUUID } from "node:crypto";
import { inArray } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { type Actor, transactionDraftSchema } from "../../src/shared/domain.js";
import { accountDatesIn, agreedBalancesAmong } from "../../src/shared/reconciliation.js";
import { getDb } from "../../src/server/db/client.js";
import { stagedTransactions, user } from "../../src/server/db/schema.js";
import { createAccount, getAccount, listAccounts } from "../../src/server/services/accounts.js";
import { createCategory } from "../../src/server/services/categories.js";
import {
  alignAdjustment,
  finishReconciliation,
  getReconciliation,
  listReconciliationEntries,
  setStatedBalance,
  startReconciliation,
  tickReconciliationEntries,
} from "../../src/server/services/reconciliations.js";
import {
  commitStages,
  createStage,
  deleteStages,
  updateStage,
} from "../../src/server/services/staging.js";
import { stageStatementFile } from "../../src/server/services/statement-file.js";
import {
  bulkDeleteTransactions,
  bulkEditTransactions,
  createTransaction,
  getTransaction,
  setTransactionDeleted,
  getBulkTransactionSelection,
  updateTransaction,
} from "../../src/server/services/transactions.js";
import { joinTransfer, undoTransferJoin } from "../../src/server/services/transfer-matches.js";
import { ofxFile } from "../support/statement-files.js";
import { scratchDatabase } from "./support/scratch-database.js";

const integration = describe.skipIf(!process.env.TEST_DATABASE_URL);
const database = scratchDatabase("split_part_reconciling");
const key = () => randomUUID();

/**
 * A loan payment as two statements have it: $1,896.20 on the checking account's
 * and $271.20 on the lender's. It is one entry, and each account agrees to its
 * own figure for it.
 */
let actor: Actor;
let checking: string;
let mortgage: string;
let interest: string;

type Extra = Record<string, unknown>;
type Row = { id: string; version: number };
const account = async (name: string, type: string, openingBalance: string) =>
  (
    await createAccount(actor, {
      name,
      type,
      currency: "USD",
      openingDate: "2026-01-01",
      openingBalance,
    } as Parameters<typeof createAccount>[1])
  ).id;
const payment = (extra: Extra = {}) => ({
  type: "withdrawal",
  date: "2026-03-01",
  payee: "Home Loan Servicing",
  fromAccountId: checking,
  amount: "1896.20",
  legs: [
    { accountId: mortgage, amount: "271.20" },
    { categoryId: interest, amount: "1625.00" },
  ],
  ...extra,
});
const enter = (draft: Extra) =>
  createTransaction(
    actor,
    draft as unknown as Parameters<typeof createTransaction>[1],
    key(),
    true,
  );
const edit = async (id: string, draft: Extra) =>
  updateTransaction(actor, id, {
    expectedVersion: (await getTransaction(actor, id)).version,
    allowDuplicate: true,
    draft,
  } as unknown as Parameters<typeof updateTransaction>[2]);
const stage = async (draft: Extra) =>
  (await createStage(actor, { idempotencyKey: key(), draft })) as unknown as Row;
const versionsOf = async (ids: readonly string[]) =>
  Object.fromEntries(
    (
      await getDb()
        .select({ id: stagedTransactions.id, version: stagedTransactions.version })
        .from(stagedTransactions)
        .where(inArray(stagedTransactions.id, [...ids]))
    ).map((row) => [row.id, row.version]),
  );
const commit = async (ids: string[], extra: Extra = {}) =>
  (await commitStages(actor, {
    stagedIds: ids,
    expectedVersions: await versionsOf(ids),
    allowDuplicates: true,
    idempotencyKey: key(),
    ...extra,
  })) as { warnings?: string[]; committed: { transactionId: string }[] };
/** The rows a bank's own file with one line in it leaves in the queue. */
const brought = async (
  number: string,
  accountId: string,
  line: { date: string; amount: string; id: string; name: string },
) =>
  (
    (await stageStatementFile(actor, {
      file: ofxFile([
        { account: number, lines: [line], days: { from: "2026-03-01", through: "2026-03-31" } },
      ]),
      fileName: `${line.id}.ofx`,
      idempotencyKey: key(),
      accountDecisions: [{ key: number, action: "match", id: accountId }],
    })) as { stagedIds: string[] }
  ).stagedIds;
const start = (accountId: string, statementBalance: string, statementDate = "2026-03-31") =>
  startReconciliation(actor, accountId, { statementDate, statementBalance });
const tick = (id: string, ...transactionIds: string[]) =>
  tickReconciliationEntries(actor, id, { ticked: true, transactionIds });
const finish = async (id: string, extra: Extra = {}) => {
  const { version, difference } = await getReconciliation(actor, id);
  return finishReconciliation(actor, id, {
    expectedVersion: version,
    difference,
    idempotencyKey: key(),
    ...extra,
  });
};
const shown = async (id: string) =>
  (await listReconciliationEntries(actor, id, {})).items.map(
    ({ payee, amount, ticked, inFile }) => [payee, amount, ticked, inFile],
  );
/** Both accounts agreed at the end of March, with the payment ticked on each. */
const agreed = async () => {
  const entry = await enter(payment());
  const records: Record<string, string> = {};
  for (const [accountId, balance] of [
    [checking, "8103.80"],
    [mortgage, "-299728.80"],
  ] as const) {
    const { id } = await start(accountId, balance);
    await tick(id, entry.id);
    await finish(id);
    records[accountId] = id;
  }
  return { entry, records };
};
/** Which accounts a set of warnings is about. */
const about = (warnings: readonly string[] | undefined) =>
  (warnings ?? [])
    .flatMap((said) => [...said.matchAll(/reconciled (.+?) to /g)].map(([, name]) => name))
    .sort();

integration("agreeing a loan with its lender, a part of a payment at a time", () => {
  beforeAll(database.create, 60_000);
  afterAll(database.drop, 60_000);
  beforeEach(async () => {
    const id = randomUUID();
    await getDb()
      .insert(user)
      .values({ id, name: id, email: `${id}@example.com`, emailVerified: true });
    actor = { userId: id, source: "web" };
    checking = await account("Checking", "checking", "10000");
    mortgage = await account("Mortgage", "loan", "-300000");
    interest = (await createCategory(actor, { name: "Interest", kind: "expense" })).id;
  });

  it("ticks one payment on each account it reaches, for what it did there", async () => {
    const entry = await enter(payment());
    const onChecking = await start(checking, "8103.80");
    const onLoan = await start(mortgage, "-299728.80");
    expect(await shown(onChecking.id)).toEqual([["Home Loan Servicing", "-1896.2", false, null]]);
    expect(await shown(onLoan.id)).toEqual([["Home Loan Servicing", "271.2", false, null]]);

    await tick(onLoan.id, entry.id);
    expect(await getReconciliation(actor, onLoan.id)).toMatchObject({
      difference: "0",
      counts: { ticked: 1, unticked: 0 },
    });
    // A tick on one of them says nothing about the other.
    expect(await getReconciliation(actor, onChecking.id)).toMatchObject({
      counts: { ticked: 0, unticked: 1 },
    });
    await finish(onLoan.id);
    await tick(onChecking.id, entry.id);
    await finish(onChecking.id);

    const next = await enter(payment({ date: "2026-04-01" }));
    for (const id of [checking, mortgage]) {
      expect((await getAccount(actor, id)).unreconciledCount, id).toBe(1);
    }
    const april = await start(mortgage, "-299457.60", "2026-04-30");
    expect(await shown(april.id)).toEqual([["Home Loan Servicing", "271.2", false, null]]);
    await tick(april.id, next.id);
    await finish(april.id);
    expect((await getAccount(actor, mortgage)).unreconciledCount).toBe(0);
    expect((await getAccount(actor, checking)).unreconciledCount).toBe(1);
  });

  it("counts two parts in one account as the one line its statement has", async () => {
    const entry = await enter(
      payment({
        legs: [
          { accountId: mortgage, amount: "271.20" },
          { accountId: mortgage, amount: "100", note: "Extra" },
          { categoryId: interest, amount: "1525.00" },
        ],
      }),
    );
    const { id } = await start(mortgage, "-299628.80");
    expect(await shown(id)).toEqual([["Home Loan Servicing", "371.2", false, null]]);
    await tick(id, entry.id);
    expect((await getReconciliation(actor, id)).difference).toBe("0");
  });

  it("says which of the two a change puts out, on an edit, a delete and a restore", async () => {
    const { entry, records } = await agreed();
    const corrected = await edit(
      entry.id,
      payment({
        legs: [
          { accountId: mortgage, amount: "272.20" },
          { categoryId: interest, amount: "1624.00" },
        ],
      }),
    );
    expect(corrected.warnings).toEqual([
      "You reconciled Mortgage to 299728.8 USD owed on 2026-03-31. This takes 1 USD off what was owed then.",
    ]);
    expect(await getReconciliation(actor, records[mortgage]!)).toMatchObject({
      difference: "-1",
      changes: {
        count: 1,
        rows: [
          {
            was: { date: "2026-03-01", amount: "271.2" },
            is: { date: "2026-03-01", amount: "272.2" },
          },
        ],
      },
    });
    expect(await getReconciliation(actor, records[checking]!)).toMatchObject({
      difference: "0",
      changes: { count: 0 },
    });

    expect((await edit(entry.id, payment())).warnings).toHaveLength(1);
    // Filing the interest elsewhere changes what neither of them held.
    const other = await createCategory(actor, { name: "Housing", kind: "expense" });
    const legs = [
      { accountId: mortgage, amount: "271.20" },
      { categoryId: other.id, amount: "1625.00" },
    ];
    expect((await edit(entry.id, payment({ legs }))).warnings).toBeUndefined();

    const { version } = await getTransaction(actor, entry.id);
    const gone = await setTransactionDeleted(actor, entry.id, version, true);
    expect(about(gone.warnings)).toEqual(["Checking", "Mortgage"]);
    const back = await setTransactionDeleted(actor, entry.id, gone.version, false);
    expect(about(back.warnings)).toEqual(["Checking", "Mortgage"]);
    for (const id of Object.values(records)) {
      expect((await getReconciliation(actor, id)).difference).toBe("0");
    }
  });

  it("says it of a mass edit and a mass delete, the same before as after", async () => {
    const { entry } = await agreed();
    const savings = await account("Savings", "savings", "0");
    const preview = await getBulkTransactionSelection(actor, { filter: {} });
    // What the browser works out from the selection it was given.
    const inTheBrowser = async (patch: { date?: string; accountId?: string } | null) =>
      agreedBalancesAmong(await listAccounts(actor), preview.accountDates!, patch)
        .map(({ account: { name } }) => name)
        .sort();
    const selection = {
      mode: "ids" as const,
      items: [{ id: entry.id, expectedVersion: entry.version }],
    };
    for (const [patch, expected] of [
      [{ date: "2026-04-02" }, ["Checking", "Mortgage"]],
      [{ date: "2026-03-02" }, []],
      // The part stays where it is.
      [{ accountId: savings }, ["Checking"]],
    ] as const) {
      const { warnings } = await bulkEditTransactions(actor, {
        selection,
        patch,
        dryRun: true,
        idempotencyKey: key(),
      });
      expect(about(warnings), JSON.stringify(patch)).toEqual(expected);
      expect(await inTheBrowser(patch), JSON.stringify(patch)).toEqual(expected);
    }
    expect(await inTheBrowser(null)).toEqual(["Checking", "Mortgage"]);
    const removed = await bulkDeleteTransactions(actor, { selection, idempotencyKey: key() });
    expect(about(removed.warnings)).toEqual(["Checking", "Mortgage"]);
  });

  it("says it of a payment committed from the queue, before and after", async () => {
    await agreed();
    const late = await stage(payment({ date: "2026-03-20" }));
    const { warnings } = await commit([late.id], { dryRun: true });
    expect(about(warnings)).toEqual(["Checking", "Mortgage"]);
    const [row] = await getDb()
      .select({ draft: stagedTransactions.draft })
      .from(stagedTransactions)
      .where(inArray(stagedTransactions.id, [late.id]));
    expect(
      agreedBalancesAmong(
        await listAccounts(actor),
        accountDatesIn([transactionDraftSchema.parse(row!.draft)]),
        null,
      )
        .map(({ account: { name } }) => name)
        .sort(),
    ).toEqual(["Checking", "Mortgage"]);
    expect((await commit([late.id])).warnings).toEqual(warnings);
  });

  it("names a waiting payment on the loan at its part, and one thrown out", async () => {
    await stage(payment({ date: "2026-03-10" }));
    await stage(
      payment({
        date: "2026-03-11",
        legs: [
          { accountId: mortgage, amount: "200" },
          { accountId: mortgage, amount: "71.20" },
          { categoryId: interest, amount: "1625.00" },
        ],
      }),
    );
    // Somebody has put it in the loan and has yet to say how much.
    await stage(
      payment({
        date: "2026-03-12",
        legs: [{ accountId: mortgage }, { categoryId: interest, amount: "1625.00" }],
      }),
    );
    await stage(payment({ date: "2026-03-13", legs: undefined, categoryId: interest }));
    await stage({
      type: "deposit",
      date: "2026-03-14",
      payee: "Refinanced",
      toAccountId: checking,
      amount: "500",
      legs: [
        { accountId: mortgage, amount: "600" },
        { categoryId: interest, amount: "-100" },
      ],
    });
    const { id } = await start(mortgage, "-299728.80");
    const { waiting } = await getReconciliation(actor, id);
    expect(waiting.count).toBe(4);
    expect(waiting.rows.map(({ date, amount }) => [date, amount])).toEqual([
      ["2026-03-10", "271.2"],
      ["2026-03-11", "271.2"],
      ["2026-03-12", null],
      ["2026-03-14", "-600"],
    ]);

    // The bank's own line, split in the queue and then thrown out.
    const [line] = await brought("111", checking, {
      date: "2026-03-20",
      amount: "-300.00",
      id: "C-1",
      name: "Home Loan Servicing",
    });
    await updateStage(actor, line!, {
      expectedVersion: 1,
      draft: payment({
        date: "2026-03-20",
        amount: "300",
        legs: [
          { accountId: mortgage, amount: "100" },
          { categoryId: interest, amount: "200" },
        ],
      }),
    } as unknown as Parameters<typeof updateStage>[2]);
    await deleteStages(actor, { stagedIds: [line!], expectedVersions: await versionsOf([line!]) });
    expect((await getReconciliation(actor, id)).thrownOut).toMatchObject({
      count: 1,
      rows: [{ payee: "Home Loan Servicing", amount: "100" }],
    });
  });

  it("finds a payment in the lender's file once the lender's line is joined to its part", async () => {
    const lender = async (date: string, id: string) =>
      (await brought("222", mortgage, { date, amount: "271.20", id, name: "PRINCIPAL" }))[0]!;
    const join = async (line: string, kind: "staged" | "committed", other: Row) =>
      joinTransfer(actor, {
        stagedId: line,
        expectedVersion: (await versionsOf([line]))[line],
        other: { kind, id: other.id, expectedVersion: other.version },
        idempotencyKey: key(),
      });
    // Joined to a payment in the books, and to one still waiting.
    const march = await enter(payment());
    const joined = await join(await lender("2026-03-01", "P-1"), "committed", march);
    const april = await stage(payment({ date: "2026-04-01" }));
    await join(await lender("2026-04-03", "P-2"), "staged", april);
    const waiting = await start(mortgage, "-299457.60", "2026-04-30");
    expect(await shown(waiting.id)).toEqual([["Home Loan Servicing", "271.2", true, true]]);
    expect((await getReconciliation(actor, waiting.id)).waiting).toMatchObject({
      count: 1,
      rows: [{ id: april.id, amount: "271.2" }],
    });
    await commit([april.id]);
    // One the lender's file has no line for, in the days it covers.
    await enter(payment({ date: "2026-03-20", payee: "Typed by hand" }));
    expect((await shown(waiting.id)).map(([payee, , , inFile]) => [payee, inFile])).toEqual([
      ["Home Loan Servicing", true],
      ["Typed by hand", false],
      ["Home Loan Servicing", true],
    ]);
    expect((await getReconciliation(actor, waiting.id)).counts).toMatchObject({ notInFile: 1 });

    // The lender's file says nothing about checking.
    const onChecking = await start(checking, "1", "2026-04-30");
    expect((await getReconciliation(actor, onChecking.id)).imported).toBeNull();
    expect((await shown(onChecking.id)).every(([, , ticked]) => !ticked)).toBe(true);
    // Apart again, the entry stays and nothing in a file speaks for it.
    await undoTransferJoin(actor, joined.id, (await getTransaction(actor, march.id)).version);
    expect((await shown(waiting.id))[0]).toEqual(["Home Loan Servicing", "271.2", true, false]);
  });

  it("keeps every tick when the lender's line is joined to a part, and when it is taken out", async () => {
    const { entry, records } = await agreed();
    const line = await stage({
      type: "deposit",
      date: "2026-03-03",
      payee: "PAYMENT RECEIVED - PRINCIPAL",
      toAccountId: mortgage,
      amount: "271.20",
    });
    const joined = (await joinTransfer(actor, {
      stagedId: line.id,
      expectedVersion: line.version,
      other: { kind: "committed", id: entry.id, expectedVersion: entry.version },
      idempotencyKey: key(),
    })) as unknown as { id: string; transfer: Row; warnings?: string[] };
    expect(joined).not.toHaveProperty("warnings");
    const same = async () => {
      for (const id of Object.values(records)) {
        expect(await getReconciliation(actor, id)).toMatchObject({
          difference: "0",
          counts: { ticked: 1 },
          changes: { count: 0 },
        });
      }
    };
    await same();
    const apart = await undoTransferJoin(
      actor,
      joined.id,
      (await getTransaction(actor, entry.id)).version,
    );
    expect(apart).not.toHaveProperty("warnings");
    await same();
  });

  it("brings the loan's adjustment into line after a part of a payment changes", async () => {
    const entry = await enter(payment());
    const { id } = await start(mortgage, "-299700");
    await tick(id, entry.id);
    await finish(id, { adjust: true });
    const { adjustmentId } = await getReconciliation(actor, id);
    expect(await getTransaction(actor, adjustmentId!)).toMatchObject({ destinationAmount: "28.8" });

    await edit(
      entry.id,
      payment({
        legs: [
          { accountId: mortgage, amount: "281.20" },
          { categoryId: interest, amount: "1615.00" },
        ],
      }),
    );
    const { version, difference } = await getReconciliation(actor, id);
    expect(difference).toBe("-10");
    expect(
      await alignAdjustment(actor, id, { expectedVersion: version, difference }),
    ).toMatchObject({ difference: "0" });
    expect(await getTransaction(actor, adjustmentId!)).toMatchObject({ destinationAmount: "18.8" });
  });

  it("leaves an adjustment somebody has split alone", async () => {
    const entry = await enter(payment({ date: "2026-02-01" }));
    const { id } = await start(checking, "8000");
    await tick(id, entry.id);
    await finish(id, { adjust: true });
    const { adjustmentId } = await getReconciliation(actor, id);
    // Half of the 103.80 nobody could explain turns out to have gone to the loan.
    const split = {
      type: "withdrawal",
      date: "2026-03-31",
      payee: "Balance adjustment",
      fromAccountId: checking,
      amount: "103.80",
      legs: [{ accountId: mortgage, amount: "50" }, { amount: "53.80" }],
    };
    await edit(adjustmentId!, split);
    await edit(entry.id, payment({ date: "2026-02-01", amount: "1900", legs: undefined }));
    const { version, difference } = await getReconciliation(actor, id);
    await expect(
      alignAdjustment(actor, id, { expectedVersion: version, difference }),
    ).rejects.toMatchObject({ message: expect.stringContaining("no adjusting entry left") });

    // For a balance somebody states there is nothing to reopen, so it is made
    // right by an entry of its own.
    const savings = await account("Savings", "savings", "100");
    const stated = await setStatedBalance(actor, savings, {
      date: "2026-03-31",
      balance: "90",
      idempotencyKey: key(),
    } as Parameters<typeof setStatedBalance>[2]);
    const record = (stated as unknown as { id: string }).id;
    const made = (await getReconciliation(actor, record)).adjustmentId!;
    await edit(made, {
      ...split,
      fromAccountId: savings,
      amount: "12",
      legs: [{ accountId: mortgage, amount: "5" }, { amount: "7" }],
    });
    const now = await getReconciliation(actor, record);
    expect(now.difference).toBe("2");
    const aligned = await alignAdjustment(actor, record, {
      expectedVersion: now.version,
      difference: now.difference,
    });
    expect(aligned).toMatchObject({ difference: "0" });
    expect(aligned.adjustmentId).not.toBe(made);
  });
});
