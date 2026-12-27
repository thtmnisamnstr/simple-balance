import { randomUUID } from "node:crypto";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Actor } from "../../src/shared/domain.js";
import { getDb } from "../../src/server/db/client.js";
import { user } from "../../src/server/db/schema.js";
import { createMcpServer } from "../../src/server/mcp.js";
import { scratchDatabase } from "./support/scratch-database.js";

/**
 * A loan, over a real connection: its terms, the installment as one entry whose
 * principal lands on it, the same as a template, a schedule, a proposal and a
 * waiting row, and when it ends. The client lists the tools first, so each
 * answer is held to the schema an agent is given as well as to the server's.
 */
const integration = describe.skipIf(!process.env.TEST_DATABASE_URL);
const database = scratchDatabase("mcp_split_parts");
const actor: Actor = { userId: "mcp-split-parts", source: "mcp", clientId: "installments" };

let client: Client;
let server: ReturnType<typeof createMcpServer>;
let checking: string;
let mortgage: string;
let interest: string;

type Row = { id: string; version: number };
const key = () => ({ idempotencyKey: randomUUID() });

async function ask(name: string, args: Record<string, unknown> = {}) {
  const answer = await client.callTool({ name, arguments: args });
  return { failed: answer.isError === true, answer };
}
async function call<T>(name: string, args: Record<string, unknown> = {}) {
  const { failed, answer } = await ask(name, args);
  expect(failed, `${name}: ${JSON.stringify(answer)}`).toBe(false);
  return (answer.structuredContent as { result: T }).result;
}

const legs = (tags: Record<string, unknown> = {}) => [
  { accountId: mortgage, amount: "271.20", note: "Principal", ...tags },
  { categoryId: interest, amount: "1625.00" },
];
const installment = (extra: Record<string, unknown> = {}) => ({
  type: "withdrawal",
  payee: "Home Loan Servicing",
  fromAccountId: checking,
  amount: "1896.20",
  legs: legs(),
  ...extra,
});

integration("a loan, as an agent keeps one", () => {
  beforeAll(async () => {
    await database.create();
    await getDb().insert(user).values({
      id: actor.userId,
      name: "Installments",
      email: "installments@example.com",
      emailVerified: true,
    });
    server = createMcpServer(actor, new Set(["ledger:read", "ledger:stage", "ledger:write"]));
    client = new Client({ name: "installments", version: "1.0.0" });
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    await server.connect(serverSide);
    await client.connect(clientSide);
    await client.listTools();

    const open = async (name: string, type: string, openingBalance: string, extra = {}) =>
      (
        await call<Row>("create_account", {
          name,
          type,
          currency: "USD",
          openingDate: "2026-01-01",
          openingBalance,
          ...extra,
          ...key(),
        })
      ).id;
    checking = await open("Checking", "checking", "10000");
    mortgage = await open("Mortgage", "loan", "-300000", {
      interestRate: "6.5",
      loanPayment: "1896.20",
    });
    interest = (
      await call<Row>("create_category", { name: "Mortgage interest", kind: "expense", ...key() })
    ).id;
  });
  afterAll(async () => {
    await client?.close();
    await server?.close();
    await database.drop();
  });

  it("reads and changes the terms, and says when it ends", async () => {
    expect(
      await call("update_account", {
        id: mortgage,
        input: { expectedVersion: 1, loanPaymentExtras: "412.50" },
        ...key(),
      }),
    ).toMatchObject({ interestRate: "6.5", loanPayment: "1896.2", loanPaymentExtras: "412.5" });
    expect(await call("list_accounts")).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: mortgage, interestCompounding: "monthly" }),
      ]),
    );
    expect(await call("get_loan", { id: mortgage, date: "2026-02-01" })).toMatchObject({
      projection: { status: "projected", monthsLeft: 360 },
      withExtra: { extra: "100", monthsLeft: 312 },
      next: { interest: "1625", principal: "271.2" },
      alreadyPaidOn: null,
      recorded: null,
    });
    const refused = await ask("get_loan", { id: checking });
    expect(refused.failed).toBe(true);
    expect(JSON.stringify(refused.answer)).toMatch(/not an account of type Loan/);
  });

  it("records the installment as one entry, and shows each account its own part", async () => {
    const entry = await call<Row>("create_transaction", {
      draft: installment({ date: "2026-02-01" }),
      ...key(),
    });
    expect(await call("get_loan", { id: mortgage, date: "2026-02-20" })).toMatchObject({
      next: null,
      alreadyPaidOn: "2026-02-01",
    });
    const part = {
      accountId: mortgage,
      account: expect.objectContaining({ name: "Mortgage" }),
      amount: "271.2",
      note: "Principal",
    };
    expect(await call("get_transaction", { id: entry.id })).toMatchObject({
      legs: expect.arrayContaining([
        expect.objectContaining(part),
        expect.objectContaining({ categoryId: interest, accountId: null }),
      ]),
    });
    const listed = await call<{ items: unknown[] }>("list_transactions", { accountId: mortgage });
    expect(listed.items).toEqual([expect.objectContaining({ id: entry.id })]);
    expect(
      await call("get_account_statement", { id: mortgage, start: "2026-01-15" }),
    ).toMatchObject({ entries: [{ amount: "271.2", otherAccount: "Checking" }] });
    expect(
      await call("get_account_statement", { id: checking, start: "2026-01-15" }),
    ).toMatchObject({
      entries: [{ amount: "-1896.2", partAccounts: [{ accountName: "Mortgage" }] }],
    });

    const proposed = await call<Row>("propose_transaction_update", {
      transactionId: entry.id,
      expectedVersion: entry.version,
      draft: installment({
        date: "2026-02-01",
        legs: [
          { accountId: mortgage, amount: "272.20" },
          { categoryId: interest, amount: "1624.00" },
        ],
      }),
      ...key(),
    });
    expect(await call("get_proposal", { id: proposed.id })).toMatchObject({
      transactions: [
        {
          changes: [
            {
              field: "split",
              before: [{ text: "To Mortgage: Principal", amount: "271.2" }, { amount: "1625" }],
              after: [{ text: "To Mortgage", amount: "272.2" }, { amount: "1624" }],
            },
          ],
        },
      ],
    });
    await call("commit_proposal", {
      id: proposed.id,
      ...key(),
    });
    expect(await call("get_account", { id: mortgage })).toMatchObject({ balance: "-299727.8" });
  });

  it("keeps it as a template and as a schedule, tags on the whole and on a part", async () => {
    const shape = installment({ tagNames: ["Home"], legs: legs({ tagNames: ["Escrow"] }) });
    const template = await call<Row>("create_transaction_template", {
      name: "Mortgage",
      draft: shape,
      ...key(),
    });
    const kept = [
      expect.objectContaining({ accountId: mortgage }),
      expect.objectContaining({ categoryId: interest }),
    ];
    expect(await call("get_transaction_template", { id: template.id })).toMatchObject({
      draft: { legs: kept },
    });
    const recurrence = await call<Row>("create_recurrence", {
      name: "Mortgage",
      shape,
      schedule: { frequency: "monthly", anchorDate: "2027-01-01" },
      ...key(),
    });
    expect(await call("get_recurrence", { id: recurrence.id })).toMatchObject({
      shape: { legs: kept },
    });
    expect(await call("list_recurrences")).toMatchObject({ items: [{ shape: { legs: kept } }] });
  });

  it("stages it and commits it, and joins the loan's own line to its part", async () => {
    const staged = await call<Row>("create_staged_transaction", {
      draft: installment({ date: "2026-03-01" }),
      ...key(),
    });
    expect(await call("get_staged_transaction", { id: staged.id })).toMatchObject({
      validationIssues: [],
      draft: { legs: [{ accountId: mortgage, amount: "271.20" }, { categoryId: interest }] },
    });
    await call("commit_staged_transactions", {
      stagedIds: [staged.id],
      expectedVersions: { [staged.id]: staged.version },
      ...key(),
    });
    const line = await call<Row>("create_staged_transaction", {
      draft: {
        type: "deposit",
        date: "2026-03-02",
        payee: "PAYMENT RECEIVED",
        toAccountId: mortgage,
        amount: "271.20",
        externalId: "loan-line-1",
      },
      ...key(),
    });
    const matches = await call<{ matches: { kind: string; id: string; version: number }[] }>(
      "get_transfer_matches",
      { id: line.id },
    );
    const [match] = matches.matches;
    expect(match).toMatchObject({ splitTotal: "1896.2", amount: "271.2" });
    const join = await call<Row>("join_transfer", {
      stagedId: line.id,
      expectedVersion: line.version,
      other: { kind: match!.kind, id: match!.id, expectedVersion: match!.version },
      ...key(),
    });
    expect(await call("get_transfer_join", { id: join.id })).toMatchObject({
      transfer: { kind: "committed", id: match!.id },
      from: { splitTotal: "1896.2", amount: "271.2" },
      to: { splitTotal: null, amount: "271.2" },
    });
  });

  it("refuses a part with a category beside its account, naming the field", async () => {
    const refused = await ask("create_transaction", {
      draft: installment({
        date: "2026-04-01",
        legs: [
          { accountId: mortgage, categoryId: interest, amount: "271.20" },
          { categoryId: interest, amount: "1625.00" },
        ],
      }),
      ...key(),
    });
    expect(refused.failed).toBe(true);
    expect(JSON.stringify(refused.answer)).toMatch(/legs/);
  });
});
