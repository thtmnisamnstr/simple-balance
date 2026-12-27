import { randomUUID } from "node:crypto";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Actor, TransactionDraft } from "../../src/shared/domain.js";
import { getDb } from "../../src/server/db/client.js";
import { stagedTransactions, user } from "../../src/server/db/schema.js";
import { createMcpServer } from "../../src/server/mcp.js";
import { createAccount } from "../../src/server/services/accounts.js";
import { createCategory } from "../../src/server/services/categories.js";
import { exportTransactionsCsv } from "../../src/server/services/import-export.js";
import { getReportEntries } from "../../src/server/services/report-entries.js";
import { createSavedFilter, listSavedFilters } from "../../src/server/services/saved-filters.js";
import {
  bulkEditStages,
  createStage,
  listStages,
  previewBulkStageSelection,
} from "../../src/server/services/staging.js";
import { listTags } from "../../src/server/services/tags.js";
import {
  bulkEditTransactions,
  createTransaction,
  getBulkTransactionSelection,
  listTransactions,
  setTransactionDeleted,
  updateTransaction,
} from "../../src/server/services/transactions.js";
import { scratchDatabase } from "./support/scratch-database.js";

const integration = describe.skipIf(!process.env.TEST_DATABASE_URL);
const database = scratchDatabase("uncategorized_filter");
const key = () => randomUUID();

/**
 * What nobody has filed, asked for by name.
 *
 * Every row here is called after what it is, so a list reads as the answer. The
 * two sets are held to each other as well as to a list written out: what the
 * reports count under Uncategorized is what the filter has to open.
 */
integration("only the uncategorized ones", () => {
  let actor: Actor;
  let checking = "";
  let savings = "";
  let groceries = "";
  let refunds = "";
  const range = { start: "2026-02-01", end: "2026-02-28" };

  const person = async (): Promise<Actor> => {
    const id = randomUUID();
    await getDb()
      .insert(user)
      .values({ id, name: id, email: `${id}@example.com`, emailVerified: true });
    return { userId: id, source: "web" };
  };
  const account = async (owner: Actor, name: string) =>
    (
      await createAccount(owner, {
        name,
        type: "checking",
        currency: "USD",
        openingDate: "2026-01-01",
        openingBalance: "1000",
      })
    ).id;
  const draft = (type: "withdrawal" | "deposit", payee: string, extra: object = {}) =>
    ({
      type,
      date: "2026-02-10",
      payee,
      amount: "30",
      ...(type === "withdrawal" ? { fromAccountId: checking } : { toAccountId: checking }),
      ...extra,
    }) as TransactionDraft;
  const transfer = () =>
    ({
      type: "transfer",
      date: "2026-02-10",
      payee: "To savings",
      sourceAmount: "30",
      destinationAmount: "30",
      fromAccountId: checking,
      toAccountId: savings,
    }) as TransactionDraft;
  const split = (...of: (string | null)[]) => ({
    amount: String(of.length * 10),
    legs: of.map((categoryId) => ({ amount: "10", ...(categoryId ? { categoryId } : {}) })),
  });
  const enter = (entry: TransactionDraft, owner = actor) =>
    createTransaction(owner, entry, key(), true);
  const payees = ({ items }: { items: { payee: string | null }[] }) =>
    items.map(({ payee }) => payee).sort();
  const listed = (query: object) => listTransactions(actor, { ...range, ...query });

  beforeAll(async () => {
    await database.create();
    actor = await person();
    checking = await account(actor, "Checking");
    savings = await account(actor, "Savings");
    groceries = (await createCategory(actor, { name: "Groceries", kind: "expense" })).id;
    refunds = (await createCategory(actor, { name: "Salary", kind: "income" })).id;
    await enter(draft("withdrawal", "Unfiled spending"));
    await enter(draft("deposit", "Unfiled income"));
    await enter(draft("withdrawal", "Filed spending", { categoryId: groceries }));
    await enter(draft("deposit", "Filed income", { categoryId: refunds }));
    await enter(draft("withdrawal", "Split, one part unfiled", split(groceries, null)));
    await enter(draft("withdrawal", "Split, all filed", split(groceries, groceries)));
    await enter(transfer());
    for (const [payee, extra] of [
      ["Once split, now filed", { categoryId: groceries }],
      ["Once split, now unfiled", {}],
    ] as const) {
      const made = await enter(draft("withdrawal", payee, split(groceries, null)));
      await updateTransaction(actor, made.id, {
        draft: draft("withdrawal", payee, extra),
        expectedVersion: made.version,
        allowDuplicate: true,
      });
    }
    const gone = await enter(draft("withdrawal", "Unfiled and deleted"));
    await setTransactionDeleted(actor, gone.id, gone.version, true);
    const stranger = await person();
    const theirs = await account(stranger, "Theirs");
    await enter(draft("withdrawal", "Somebody else's", { fromAccountId: theirs }), stranger);
  }, 60_000);
  afterAll(() => database.drop());

  const unfiledSpending = [
    "Once split, now unfiled",
    "Split, one part unfiled",
    "Unfiled spending",
  ];
  const everyUnfiled = [...unfiledSpending, "Unfiled income"].sort();

  it("lists an entry with no category and a split with a part that has none", async () => {
    expect(payees(await listed({ uncategorized: true }))).toEqual(everyUnfiled);
    expect(payees(await listed({ uncategorized: "true", type: "withdrawal" }))).toEqual(
      unfiledSpending,
    );
    expect(payees(await listed({ uncategorized: true, includeDeleted: true }))).toEqual(
      [...everyUnfiled, "Unfiled and deleted"].sort(),
    );
  });

  it("narrows nothing when it is false or left out", async () => {
    const all = payees(await listed({}));
    expect(all).toHaveLength(9);
    expect(payees(await listed({ uncategorized: false }))).toEqual(all);
    expect(payees(await listed({ uncategorized: "false" }))).toEqual(all);
  });

  it("narrows beside a category to the splits that are in it and unfinished", async () => {
    expect(payees(await listed({ uncategorized: true, categoryId: groceries }))).toEqual([
      "Split, one part unfiled",
    ]);
  });

  it("opens what the report counts under Uncategorized", async () => {
    for (const [side, type] of [
      ["expense", "withdrawal"],
      ["income", "deposit"],
    ] as const) {
      const behind = await getReportEntries(actor, {
        ...range,
        report: "categories",
        row: `${side}:uncategorized`,
      });
      const counted = [...new Set(behind.entries.map(({ transactionId }) => transactionId))].sort();
      const { items } = await listed({ uncategorized: true, type });
      expect(items.map(({ id }) => id).sort()).toEqual(counted);
      expect(counted.length).toBeGreaterThan(0);
    }
  });

  it("opens what a report narrowed to an account or a tag counts, and nothing beside it", async () => {
    const owner = await person();
    const [current, loan] = [await account(owner, "Current"), await account(owner, "Loan")];
    const food = (await createCategory(owner, { name: "Food", kind: "expense" })).id;
    const out = (payee: string, from: string, legs?: object[]) =>
      enter(
        draft("withdrawal", payee, {
          fromAccountId: from,
          ...(legs ? { amount: String(legs.length * 10), legs } : {}),
        }),
        owner,
      );
    const part = (extra: object = {}) => ({ amount: "10", ...extra });
    await out("Loan fee", loan);
    await out("Payment, interest unfiled", current, [part({ accountId: loan }), part()]);
    await out("Payment, food on it", current, [
      part({ accountId: loan }),
      part({ categoryId: food }),
    ]);
    await out("Tag on the filed part", current, [
      part({ categoryId: food, tagNames: ["Trip"] }),
      part(),
    ]);
    await out("Tag on the unfiled part", current, [
      part({ categoryId: food }),
      part({ tagNames: ["Trip"] }),
    ]);
    const trip = (await listTags(owner)).items[0]!.id;

    const opened: Record<string, (string | null)[]> = {};
    for (const [filed, query, row] of [
      ["unfiled", { uncategorized: true }, "expense:uncategorized"],
      ["food", { categoryId: food }, `expense:${food}`],
    ] as const) {
      for (const [on, narrowed] of [
        ["loan", { accountIds: [loan] }],
        ["current", { accountIds: [current] }],
        ["trip", { tagIds: [trip] }],
      ] as const) {
        const { entries } = await getReportEntries(owner, {
          ...range,
          ...narrowed,
          report: "categories",
          row,
        });
        const list = await listTransactions(owner, { ...range, ...narrowed, ...query });
        opened[`${filed}, ${on}`] = payees(list);
        expect(opened[`${filed}, ${on}`]).toEqual(entries.map(({ payee }) => payee).sort());
      }
    }
    expect(opened).toEqual({
      "unfiled, loan": ["Loan fee"],
      "unfiled, current": [
        "Payment, interest unfiled",
        "Tag on the filed part",
        "Tag on the unfiled part",
      ],
      "unfiled, trip": ["Tag on the unfiled part"],
      "food, loan": [],
      "food, current": ["Payment, food on it", "Tag on the filed part", "Tag on the unfiled part"],
      "food, trip": ["Tag on the filed part"],
    });
    expect(payees(await listTransactions(owner, { ...range, accountId: loan }))).toEqual([
      "Loan fee",
      "Payment, food on it",
      "Payment, interest unfiled",
    ]);
    expect(
      payees(await listTransactions(owner, { ...range, accountId: loan, uncategorized: true })),
    ).toEqual(["Loan fee"]);
  });

  it("exports the same rows", async () => {
    const { csv } = await exportTransactionsCsv(actor, { ...range, uncategorized: "true" });
    for (const payee of everyUnfiled) expect(csv).toContain(payee);
    for (const payee of ["Filed spending", "Split, all filed", "To savings"]) {
      expect(csv).not.toContain(payee);
    }
  });

  it("is a filter somebody can save, and one an agent can ask with", async () => {
    const filters = { preset: "all-time" as const, uncategorized: true };
    const made = await createSavedFilter(actor, {
      page: "transactions",
      name: "Left to file",
      filters,
    });
    expect((await listSavedFilters(actor)).items.find(({ id }) => id === made.id)!.filters).toEqual(
      filters,
    );
    await expect(
      createSavedFilter(actor, {
        page: "reports",
        name: "A report has none",
        filters: { report: "categories", uncategorized: true },
      }),
    ).rejects.toThrow();

    const server = createMcpServer(
      { userId: actor.userId, source: "mcp", clientId: "uncategorized" },
      new Set(["ledger:read"]),
    );
    const client = new Client({ name: "uncategorized", version: "1.0.0" });
    const [near, far] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(far), client.connect(near)]);
    await client.listTools();
    const said = async (name: string) =>
      (await client.callTool({ name, arguments: { ...range, uncategorized: true } }))
        .structuredContent as { result: { items: { payee: string }[] } };
    expect(payees((await said("list_transactions")).result)).toEqual(everyUnfiled);
    await client.close();
    await server.close();
  });

  it("files a whole selection of them at once", async () => {
    const filter = { ...range, uncategorized: true, type: "deposit" as const };
    const snapshot = await getBulkTransactionSelection(actor, { filter });
    expect(snapshot.count).toBe(1);
    await bulkEditTransactions(actor, {
      selection: {
        mode: "filter",
        filter,
        excludedIds: [],
        expectedCount: snapshot.count,
        expectedFingerprint: snapshot.fingerprint,
      },
      patch: { categoryId: refunds },
      allowDuplicates: true,
      idempotencyKey: key(),
    });
    expect(payees(await listed({ uncategorized: true }))).toEqual(unfiledSpending);
  });

  describe("in the queue", () => {
    const waiting = (query: object) => listStages(actor, { ...range, ...query });
    const waitingPayees = async (query: object) =>
      (await waiting(query)).items
        .map(({ draft: said }) => (said as { payee?: string }).payee ?? null)
        .sort();
    const stage = (row: object) => createStage(actor, { idempotencyKey: key(), draft: row });

    beforeAll(async () => {
      await stage(draft("withdrawal", "Waiting, unfiled"));
      await stage(draft("withdrawal", "Waiting, filed", { categoryId: groceries }));
      await stage(draft("withdrawal", "Waiting, named", { categoryName: "Books" }));
      await stage(draft("withdrawal", "Waiting, part unfiled", split(groceries, null)));
      await stage(draft("withdrawal", "Waiting, all parts filed", split(groceries, groceries)));
      await stage({ ...transfer(), payee: "Waiting transfer" });
      // Filed before under this payee, so it is offered a category and has none.
      await stage(draft("withdrawal", "Filed spending", { date: "2026-02-20" }));
      // A row as a file can leave one, which no schema has been over.
      await getDb()
        .insert(stagedTransactions)
        .values({
          userId: actor.userId,
          draft: {
            payee: "Waiting, nothing said",
            date: "2026-02-10",
            categoryId: "",
            categoryName: " ",
            legs: "none",
          },
          validationIssues: ["Choose whether this is money in or money out."],
          status: "staged",
          source: "web",
        } as typeof stagedTransactions.$inferInsert);
    });

    const everyWaiting = [
      "Filed spending",
      "Waiting, nothing said",
      "Waiting, part unfiled",
      "Waiting, unfiled",
    ];

    it("is narrowed to an account and a tag as the list of entries is", async () => {
      const owner = await person();
      const [current, loan] = [await account(owner, "Current"), await account(owner, "Loan")];
      await enter(draft("deposit", "Paid", { toAccountId: current, tagNames: ["Trip"] }), owner);
      const tag = (await listTags(owner)).items[0]!.id;
      const food = (await createCategory(owner, { name: "Food", kind: "expense" })).id;
      const wait = (payee: string, legs: object[], extra: object = {}) =>
        createStage(owner, {
          idempotencyKey: key(),
          draft: draft("withdrawal", payee, {
            fromAccountId: current,
            amount: String(legs.length * 10),
            legs,
            ...extra,
          }),
        });
      await wait("Part in the loan", [{ amount: "10", accountId: loan }, { amount: "10" }]);
      await wait("Tag on the filed part", [
        { amount: "10", categoryId: food, tagIds: [tag] },
        { amount: "10" },
      ]);
      await wait("Named tag on the unfiled part", [
        { amount: "10", categoryId: food },
        { amount: "10", tagNames: ["trip"] },
      ]);
      await wait("Tag on all of it", [{ amount: "10", categoryId: food }, { amount: "10" }], {
        tagIds: [tag],
      });
      const found = async (query: object) =>
        (await listStages(owner, { ...range, ...query })).items
          .map(({ draft: said }) => (said as { payee: string }).payee)
          .sort();
      expect(await found({ accountIds: [loan] })).toEqual(["Part in the loan"]);
      expect(await found({ accountIds: [loan], uncategorized: true })).toEqual([]);
      expect(await found({ accountId: loan, uncategorized: true })).toEqual([]);
      expect(await found({ tagIds: [tag], uncategorized: true })).toEqual([
        "Named tag on the unfiled part",
        "Tag on all of it",
      ]);
      expect(await found({ tagIds: [tag], categoryId: food })).toEqual([
        "Tag on all of it",
        "Tag on the filed part",
      ]);
    });

    it("lists what nobody has filed, a suggestion being nobody's answer", async () => {
      expect(await waitingPayees({ uncategorized: true })).toEqual(everyWaiting);
      expect(await waitingPayees({})).toHaveLength(8);
      const { items } = await waiting({ uncategorized: true });
      expect(items.filter(({ suggestedCategory }) => suggestedCategory)).toHaveLength(1);
    });

    it("files a whole selection of them at once", async () => {
      const filter = { ...range, uncategorized: true, search: "Filed spending" };
      const snapshot = await previewBulkStageSelection(actor, { filter });
      expect(snapshot.count).toBe(1);
      await bulkEditStages(
        actor,
        {
          selection: {
            mode: "filter",
            filter,
            excludedIds: [],
            expectedCount: snapshot.count,
            expectedFingerprint: snapshot.fingerprint,
          },
          patch: { categoryId: groceries },
          idempotencyKey: key(),
        },
        { mayEditLedgerRecords: true },
      );
      expect(await waitingPayees({ uncategorized: true })).toEqual(
        everyWaiting.filter((payee) => payee !== "Filed spending"),
      );
    });
  });
});
