import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ROUTE_QUERIES } from "../../src/server/http-scopes.js";
import { createMcpServer } from "../../src/server/mcp.js";
import { agentDeployment, BASE } from "./support/agent-sign-in.js";

const integration = process.env.TEST_DATABASE_URL ? describe : describe.skip;

/**
 * A range that ends before it starts, asked of everything that reads one.
 *
 * The transaction list, the queue and the summary answered it with an empty list
 * or with zeros while every report refused it, so which of the two somebody got
 * depended on the page. The routes and tools are found from their own registers,
 * so a new read over a range is asked the day it is written.
 */
integration("a range that ends before it starts", () => {
  const server = agentDeployment("reversed_ranges");
  const reversed = { start: "2026-02-02", end: "2026-02-01" };
  const inOrder = { start: "2026-02-01", end: "2026-02-02" };
  const saysSo = /on or before end date|cannot end before it starts/;
  let person: { cookie: string; userId: string };
  let token = "";
  let accountId = "";
  let client: Client;
  let mcp: ReturnType<typeof createMcpServer>;

  beforeAll(async () => {
    await server.start();
    person = await server.person("reversed");
    const { tokens } = await server.connect(person.cookie, "openid offline_access ledger:write");
    token = tokens.access_token;
    const created = await server.program(token, "POST", "/api/v1/accounts", {
      name: "Checking",
      type: "checking",
      currency: "USD",
      openingBalance: "100.00",
      openingDate: "2026-01-01",
    });
    accountId = ((await created.json()) as { id: string }).id;
    mcp = createMcpServer(
      { userId: person.userId, source: "mcp", clientId: "reversed" },
      new Set(["ledger:read", "ledger:stage", "ledger:write"]),
    );
    client = new Client({ name: "reversed-ranges", version: "1.0.0" });
    const [near, far] = InMemoryTransport.createLinkedPair();
    await Promise.all([mcp.connect(far), client.connect(near)]);
  }, 60_000);
  afterAll(async () => {
    await client?.close();
    await mcp?.close();
    await server.stop();
  });

  /** What a read needs beside its dates, by the name it takes it under. */
  const also = (names: readonly string[]) => ({
    ...(names.includes("id") ? { id: accountId } : {}),
    ...(names.includes("format") ? { format: "qif" } : {}),
    ...(names.includes("report") ? { report: "income-expense" } : {}),
    ...(names.includes("kinds") ? { kinds: "entries" } : {}),
  });

  it("is refused by every route that reads one", async () => {
    const ranged = [...ROUTE_QUERIES].filter(
      ([, names]) => names.includes("start") && names.includes("end"),
    );
    expect(ranged.length).toBeGreaterThanOrEqual(11);
    const wrong: string[] = [];
    for (const [route, names] of ranged) {
      const path = route.split(" ")[1]!.replace(":id", accountId).replace(":report", "categories");
      const ask = (range: typeof reversed) =>
        server.program(
          token,
          "GET",
          `${path}?${new URLSearchParams({ ...range, ...also(names) }).toString()}`,
        );
      const refused = await ask(reversed);
      const said = await refused.text();
      if (refused.status !== 422 || !saysSo.test(said)) wrong.push(`${route}: ${said}`);
      const answered = await ask(inOrder);
      if (answered.status !== 200) wrong.push(`${route}, in order: ${await answered.text()}`);
    }
    expect(wrong).toEqual([]);
  });

  it("is refused by every tool that reads one", async () => {
    const { tools } = await client.listTools();
    const ranged = tools.filter(({ inputSchema }) => {
      const names = Object.keys(inputSchema.properties ?? {});
      return names.includes("start") && names.includes("end");
    });
    expect(ranged.length).toBeGreaterThanOrEqual(12);
    const wrong: string[] = [];
    for (const { name, inputSchema } of ranged) {
      const ask = async (range: typeof reversed) => {
        const answer = await client.callTool({
          name,
          arguments: {
            ...range,
            ...also(Object.keys(inputSchema.properties ?? {})),
            ...("kinds" in (inputSchema.properties ?? {}) ? { kinds: ["entries"] } : {}),
          },
        });
        return { refused: answer.isError === true, said: JSON.stringify(answer.content) };
      };
      const backwards = await ask(reversed);
      if (!backwards.refused || !saysSo.test(backwards.said))
        wrong.push(`${name}: ${backwards.said}`);
      const forwards = await ask(inOrder);
      if (forwards.refused) wrong.push(`${name}, in order: ${forwards.said}`);
    }
    expect(wrong).toEqual([]);
  });

  it.each(["transactions", "staged-transactions"])(
    "is refused in the filter a mass edit of %s selects by",
    async (rows) => {
      const response = await server.request(`/api/v1/${rows}/bulk-selection`, {
        method: "POST",
        cookie: person.cookie,
        headers: { origin: BASE, "content-type": "application/json" },
        body: JSON.stringify({ filter: reversed }),
      });
      expect(response.status).toBe(422);
      expect(await response.text()).toMatch(saysSo);
    },
  );
});
