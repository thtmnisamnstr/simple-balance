import { randomUUID } from "node:crypto";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Actor, Page, ProposalDetail, ProposalSummary } from "../../src/shared/domain.js";
import { MCP_PROPOSAL_MAX_TRANSACTIONS } from "../../src/server/config-limits.js";
import { getDb } from "../../src/server/db/client.js";
import { user } from "../../src/server/db/schema.js";
import { createMcpServer } from "../../src/server/mcp.js";
import { createAccount } from "../../src/server/services/accounts.js";
import { createCategory } from "../../src/server/services/categories.js";
import { createTransaction, getTransaction } from "../../src/server/services/transactions.js";
import { scratchDatabase } from "./support/scratch-database.js";

/**
 * The proposals, over a real connection and by two agents: one that may only
 * propose, and one that may decide. The client lists the tools first, so every
 * answer is held to the schema an agent is given as well as to the server's.
 */
const integration = describe.skipIf(!process.env.TEST_DATABASE_URL);
const database = scratchDatabase("mcp_proposals");
const actor: Actor = { userId: "mcp-proposals", source: "mcp", clientId: "proposing" };

const connections: { close: () => Promise<void> }[] = [];
let proposing: Client;
let deciding: Client;
let checking: string;
let food: string;
let groceries: string;

async function connect(...scopes: string[]) {
  const server = createMcpServer(actor, new Set(scopes));
  const client = new Client({ name: scopes.join(" "), version: "1.0.0" });
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await server.connect(serverSide);
  await client.connect(clientSide);
  await client.listTools();
  connections.push(client, server);
  return client;
}

async function call<T>(client: Client, name: string, args: Record<string, unknown> = {}) {
  const answer = await client.callTool({ name, arguments: args });
  expect(answer.isError, `${name}: ${JSON.stringify(answer)}`).toBeFalsy();
  return (answer.structuredContent as { result: T }).result;
}
const key = () => ({ idempotencyKey: randomUUID() });

const spend = (payee: string) =>
  createTransaction(
    actor,
    {
      type: "withdrawal",
      date: "2026-03-01",
      payee,
      description: null,
      fromAccountId: checking,
      amount: "10.00",
      categoryId: food,
    },
    randomUUID(),
  );
const category = async (name: string) =>
  (await createCategory(actor, { name, kind: "expense" })).id;

integration("proposing a change over MCP", () => {
  beforeAll(async () => {
    await database.create();
    await getDb().insert(user).values({
      id: actor.userId,
      name: "Proposals",
      email: "proposals@example.com",
      emailVerified: true,
    });
    checking = (
      await createAccount(actor, {
        name: "Checking",
        type: "checking",
        currency: "USD",
        openingDate: "2026-01-01",
        openingBalance: "1000",
      })
    ).id;
    food = await category("Food");
    groceries = await category("Groceries");
    proposing = await connect("ledger:stage");
    deciding = await connect("ledger:write");
  });

  afterAll(async () => {
    for (const connection of connections) await connection.close();
    await database.drop();
  });

  it("lets an agent that may not write propose every kind of change, and nothing moves", async () => {
    const { tools } = await proposing.listTools();
    expect(tools.map((tool) => tool.name)).not.toContain("commit_proposal");
    const market = await spend("Market");
    const twice = await spend("Market twice");
    const spelled = await spend("MARKET  St");

    const proposed: ProposalSummary[] = [
      await call(proposing, "propose_transaction_update", {
        transactionId: market.id,
        expectedVersion: market.version,
        draft: {
          type: "withdrawal",
          date: "2026-03-01",
          payee: "Market",
          fromAccountId: checking,
          amount: "11.00",
          categoryId: groceries,
        },
        note: "The receipt says eleven.",
        ...key(),
      }),
      await call(proposing, "propose_bulk_edit", {
        selection: {
          mode: "ids",
          items: [{ id: twice.id, expectedVersion: twice.version }],
        },
        patch: { categoryId: groceries },
        ...key(),
      }),
      await call(proposing, "propose_bulk_delete", {
        selection: {
          mode: "ids",
          items: [{ id: twice.id, expectedVersion: twice.version }],
        },
        ...key(),
      }),
      await call(proposing, "propose_category_merge", {
        sourceCategoryIds: [groceries],
        targetCategoryId: food,
        expectedVersions: { [groceries]: 1 },
        targetExpectedVersion: 1,
        ...key(),
      }),
      await call(proposing, "propose_payee_merge", {
        sourcePayees: [spelled.payee],
        targetPayee: "Market",
        ...key(),
      }),
    ];

    const waiting = await call<Page<ProposalSummary>>(proposing, "list_proposals");
    expect(waiting.items).toEqual(proposed);
    expect(waiting.nextCursor).toBeNull();
    const details: ProposalDetail[] = [];
    for (const { id } of proposed) details.push(await call(proposing, "get_proposal", { id }));
    expect(details[0]!.transactions[0]!.changes.map((change) => change.field)).toEqual([
      "amount",
      "category",
    ]);
    expect(details[3]!.merge).toEqual({
      target: "Food",
      sources: [{ name: "Groceries", transactionCount: 0 }],
    });
    expect(await getTransaction(actor, market.id)).toMatchObject({ version: market.version });

    for (const { id } of proposed) {
      expect(await call(proposing, "discard_proposal", { id, ...key() })).toEqual({
        id,
        discarded: true,
      });
    }
    expect(await call(proposing, "list_proposals")).toEqual({ items: [], nextCursor: null });
  });

  it("commits one for an agent that may write, and refuses one out of date", async () => {
    const entry = await spend("Bakery");
    const change = {
      selection: { mode: "ids", items: [{ id: entry.id, expectedVersion: entry.version }] },
      patch: { payee: "The Bakery" },
    };
    const first = await call<ProposalSummary>(proposing, "propose_bulk_edit", {
      ...change,
      ...key(),
    });
    const second = await call<ProposalSummary>(proposing, "propose_bulk_edit", {
      ...change,
      ...key(),
    });

    expect(await call(deciding, "commit_proposal", { id: first.id, ...key() })).toMatchObject({
      id: first.id,
      updatedTransactionCount: 1,
    });
    expect(await getTransaction(actor, entry.id)).toMatchObject({ payee: "The Bakery" });

    const refused = await deciding.callTool({
      name: "commit_proposal",
      arguments: { id: second.id, ...key() },
    });
    expect(refused.isError).toBe(true);
    expect(refused.structuredContent).toMatchObject({
      result: { error: { code: "STALE_VERSION" } },
    });
    expect(await call(proposing, "get_proposal", { id: second.id })).toMatchObject({
      stale: true,
    });
  });

  it("lists as many transactions as a reply should carry, and says there are more", async () => {
    const items = [];
    for (let index = 0; index <= MCP_PROPOSAL_MAX_TRANSACTIONS; index += 1) {
      const { id, version } = await spend(`Shop ${index}`);
      items.push({ id, expectedVersion: version });
    }
    const { id } = await call<ProposalSummary>(proposing, "propose_bulk_edit", {
      selection: { mode: "ids", items },
      patch: { categoryId: groceries },
      ...key(),
    });
    const detail = await call<ProposalDetail>(proposing, "get_proposal", { id });
    expect(detail.transactions).toHaveLength(MCP_PROPOSAL_MAX_TRANSACTIONS);
    expect(detail).toMatchObject({ transactionsTruncated: true, transactionCount: items.length });
  });
});
