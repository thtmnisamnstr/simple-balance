import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { createMcpServer } from "../src/server/mcp.js";
import { withoutUserId } from "../src/server/services/helpers.js";
import { withWhatItKeeps } from "../src/server/services/transactions.js";
import { actorSources, PLAN_LABELS, plans, serviceErrorCodes } from "../src/shared/domain.js";
import {
  auditEventResultSchema,
  identityResultSchema,
  mcpOutputSchema,
} from "../src/server/mcp-output-schemas.js";

describe("MCP output contracts", () => {
  const resources: {
    client?: Client;
    server?: ReturnType<typeof createMcpServer>;
  } = {};

  afterEach(async () => {
    await resources.client?.close();
    await resources.server?.close();
    resources.client = undefined;
    resources.server = undefined;
  });

  it("publishes concrete, operation-specific schemas for every tool", async () => {
    resources.server = createMcpServer(
      { userId: "schema-user", source: "mcp", clientId: "schema-test" },
      new Set(["ledger:read", "ledger:stage", "ledger:write"]),
    );
    resources.client = new Client({
      name: "output-schema-test",
      version: "1.0.0",
    });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await resources.server.connect(serverTransport);
    await resources.client.connect(clientTransport);

    const { tools } = await resources.client.listTools();
    expect(tools.length).toBeGreaterThan(20);
    for (const tool of tools) {
      const output = tool.outputSchema as {
        properties?: {
          result?: {
            anyOf?: unknown[];
          };
        };
      };
      const variants = output.properties?.result?.anyOf;
      expect(variants, `${tool.name} must declare success and error results`).toHaveLength(2);
      expect(variants?.[0], `${tool.name} success result must be concrete`).not.toEqual({});
    }

    const byName = new Map(tools.map((tool) => [tool.name, tool]));
    const listAccountSchema = JSON.stringify(byName.get("list_accounts")?.outputSchema);
    const createAccountSchema = JSON.stringify(byName.get("create_account")?.outputSchema);
    const transactionSchema = JSON.stringify(byName.get("create_transaction")?.outputSchema);
    const payeeSchema = JSON.stringify(byName.get("list_payees")?.outputSchema);
    const categorySchema = JSON.stringify(byName.get("list_categories")?.outputSchema);
    const mergePayeeSchema = JSON.stringify(byName.get("merge_payees")?.outputSchema);
    const bulkPreviewSchema = JSON.stringify(
      byName.get("preview_bulk_transaction_selection")?.outputSchema,
    );
    const bulkEditSchema = JSON.stringify(byName.get("bulk_edit_transactions")?.outputSchema);
    const bulkEditInputSchema = JSON.stringify(byName.get("bulk_edit_transactions")?.inputSchema);
    expect(listAccountSchema).toContain('"type":"array"');
    expect(createAccountSchema).toContain('"openingBalance"');
    expect(transactionSchema).toContain('"destinationAmount"');
    expect(payeeSchema).toContain('"stagedTransactionCount"');
    // Published rather than merely tolerated: the result schema passes unknown
    // keys through, so a count that is not declared here is one no agent can
    // discover from the tool listing.
    expect(categorySchema).toContain('"transactionCount"');
    expect(categorySchema).toContain('"stagedTransactionCount"');
    expect(categorySchema).toContain('"totalCount"');
    expect(mergePayeeSchema).toContain('"mergedSourcePayees"');
    expect(bulkPreviewSchema).toContain('"fingerprint"');
    expect(bulkPreviewSchema).toContain('"transferCount"');
    expect(bulkEditSchema).toContain('"selectionFingerprint"');
    expect(bulkEditSchema).toContain('"itemsTruncated"');
    expect(bulkEditInputSchema).toContain('"expectedFingerprint"');
    expect(byName.get("preview_bulk_transaction_selection")?.annotations?.readOnlyHint).toBe(true);
    expect(byName.get("bulk_edit_transactions")?.annotations?.destructiveHint).toBe(true);
    expect(createAccountSchema).not.toEqual(transactionSchema);
  });
});

/**
 * The envelope a collection comes back in, and the eleven that predate the rule.
 *
 * `http.md`: "A single resource is returned as the object itself, with no
 * envelope. A collection is returned as one of two envelopes and no third."
 * That rule was stated and never checked, and eleven listings return a bare
 * array — which is the third shape, arrived at by there being no rule when they
 * were written.
 *
 * **They stay.** Turning `[…]` into `{items: […]}` removes nothing and adds
 * nothing to a field: it changes the type of the whole response, so every
 * client reading `response[0]` breaks. `http.md`'s own breaking-change list
 * names that, and `AGENTS.md` forbids a release from doing it. Closing this
 * needs either `/api/v2` or a deprecation cycle, and it is a later release's
 * job.
 *
 * So this is a register, and the value is the twelfth. A listing added now has
 * to use an envelope, because adding one to the list below is a decision
 * somebody makes in a diff rather than a shape that arrives by not thinking
 * about it.
 */
describe("the envelope a collection arrives in", () => {
  const resources: {
    client?: Client;
    server?: ReturnType<typeof createMcpServer>;
  } = {};

  afterEach(async () => {
    await resources.client?.close();
    await resources.server?.close();
    resources.client = undefined;
    resources.server = undefined;
  });

  /**
   * Eleven bare arrays and one third envelope, each predating the rule.
   *
   * `list_recurrences` is the odd one: `{today, items}` rather than an array,
   * because a schedule read on Tuesday means something different from one read
   * on Wednesday and `AGENTS.md` requires a summary to report the day it used.
   * That datum is real; the shape around it is still not one of the two.
   */
  const BEFORE_THE_RULE = new Set([
    "list_accounts",
    "list_categories",
    "list_payees",
    "list_payee_suggestions",
    "list_transaction_templates",
    "list_category_groups",
    "list_budget_plans",
    "list_budget_entries",
    "list_duplicate_categories",
    "list_duplicate_payees",
    "list_connected_agents",
    "list_recurrences",
  ]);

  it("is one of the two envelopes, or is on the list of the ones that predate the rule", async () => {
    resources.server = createMcpServer(
      { userId: "envelope-user", source: "mcp", clientId: "envelope-test" },
      new Set(["ledger:read", "ledger:stage", "ledger:write"]),
    );
    resources.client = new Client({ name: "envelope", version: "1.0.0" });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await resources.server.connect(serverTransport);
    await resources.client.connect(clientTransport);
    const { tools } = await resources.client.listTools();

    const wrong: string[] = [];
    let enveloped = 0;
    for (const tool of tools) {
      if (!tool.name.startsWith("list_")) continue;
      // The success arm of the two-member `anyOf` every output schema is.
      const success = (tool.outputSchema as { properties?: { result?: { anyOf?: unknown[] } } })
        ?.properties?.result?.anyOf?.[0] as
        | { type?: string; properties?: Record<string, unknown> }
        | undefined;
      const isEnvelope =
        success?.type === "object" &&
        Boolean(success.properties?.["items"]) &&
        Boolean(success.properties?.["nextCursor"]);
      if (isEnvelope) {
        enveloped += 1;
        continue;
      }
      if (BEFORE_THE_RULE.has(tool.name)) continue;
      wrong.push(`${tool.name} returns neither Page nor PaginatedPage`);
    }
    // Four are enveloped today, so this is not passing by finding no listings.
    expect(enveloped).toBeGreaterThan(3);
    expect(wrong, "use Page or PaginatedPage, or say why in BEFORE_THE_RULE").toEqual([]);

    // And every name on the register is still a listing. One left behind after
    // the tool it excused was renamed is the register drifting the way the
    // shapes did.
    const listings = new Set(tools.map((tool) => tool.name));
    expect([...BEFORE_THE_RULE].filter((name) => !listings.has(name))).toEqual([]);
  });
});

describe("revoking an agent over MCP", () => {
  const resources: {
    client?: Client;
    server?: ReturnType<typeof createMcpServer>;
  } = {};

  afterEach(async () => {
    await resources.client?.close();
    await resources.server?.close();
    resources.client = undefined;
    resources.server = undefined;
  });

  async function toolsFor(scopes: string[]) {
    resources.server = createMcpServer(
      { userId: "revoke-scope-user", source: "mcp", clientId: "revoke-scope" },
      new Set(scopes),
    );
    resources.client = new Client({ name: "revoke-scope-test", version: "1.0.0" });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await resources.server.connect(serverTransport);
    await resources.client.connect(clientTransport);
    const { tools } = await resources.client.listTools();
    return tools.map((tool) => tool.name);
  }

  // The listing was registered outside every scope check, so a token holding no
  // ledger scope at all could enumerate somebody's connected agents. With it
  // back inside the read gate such a token has no tools whatsoever, and a
  // server with none does not offer tools/list at all.
  it("offers neither to a token with no ledger scope", async () => {
    const names = await toolsFor(["openid", "profile", "email"]).catch((error: Error) => error);
    // Empty, not merely missing the two this was written for. Naming them left
    // the branch accepting any other tool reaching a token with no ledger scope
    // at all, which is the failure the assertion exists to catch.
    if (Array.isArray(names)) {
      expect(names).toEqual([]);
      return;
    }
    expect(String(names)).toMatch(/Method not found/);
  });

  // Seeing what has access is a read. Taking it away is not, so an agent given
  // only read cannot lock the other agents out.
  it("offers the listing at read scope but not the revoke", async () => {
    const names = await toolsFor(["ledger:read"]);
    expect(names).toContain("list_connected_agents");
    expect(names).not.toContain("revoke_connected_agent");
  });

  it("offers both at write scope", async () => {
    const names = await toolsFor(["ledger:read", "ledger:write"]);
    expect(names).toContain("list_connected_agents");
    expect(names).toContain("revoke_connected_agent");
  });

  it("does not offer the revoke at stage scope", async () => {
    const names = await toolsFor(["ledger:stage"]);
    expect(names).toContain("list_connected_agents");
    expect(names).not.toContain("revoke_connected_agent");
  });
});

describe("every actor source an audit row can carry", () => {
  /**
   * A result that fails its declared output schema is dropped without an error,
   * so an enum pinned to a subset of the sources does not fail loudly: it makes
   * every page of the audit log containing a new source come back empty. This
   * is what stops the two lists drifting apart again.
   */
  it("parses through the declared audit schema", () => {
    for (const source of actorSources) {
      const event = {
        id: "11111111-1111-4111-8111-111111111111",
        userId: "u1",
        actorSource: source,
        clientId: null,
        clientName: null,
        entityType: "transaction",
        entityId: "22222222-2222-4222-8222-222222222222",
        operation: "create",
        before: null,
        after: null,
        createdAt: "2026-01-01T00:00:00.000Z",
      };
      expect(auditEventResultSchema.safeParse(event).success, source).toBe(true);
    }
  });
});

/** Every node of a published schema, so a rule means "anywhere", not "at the top". */
function walkSchema(node: unknown, visit: (node: Record<string, unknown>) => void): void {
  if (!node || typeof node !== "object") return;
  visit(node as Record<string, unknown>);
  for (const value of Object.values(node)) {
    if (Array.isArray(value)) for (const item of value) walkSchema(item, visit);
    else walkSchema(value, visit);
  }
}

async function publishedTools() {
  const server = createMcpServer(
    { userId: "output-rules", source: "mcp", clientId: "output-rules" },
    new Set(["ledger:read", "ledger:stage", "ledger:write"]),
  );
  const client = new Client({ name: "output-rules", version: "1.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  const { tools } = await client.listTools();
  await client.close();
  await server.close();
  return tools;
}

/**
 * The owner id, which this surface published on 34 of its 71 tools and then
 * refused to read back.
 *
 * Every row belongs to the actor that authorized the connection, so it was one
 * constant repeated on every row of every page, and no next call could send it
 * anywhere. It is gone from the schemas and gone from the payload, and both had
 * to move together: whoami's result is the one closed object of the four, so a
 * schema that still declared it would have published a contract the reply broke.
 */
describe("the owner id no agent can use", () => {
  /**
   * A named-exception set rather than a flat ban, following the shape
   * `tests/mcp-parity.test.ts` uses for its browser-only routes. Shared
   * accounts (SB-022) are the story where a row's owner stops being a constant
   * and becomes what a next call needs; that story should add a reason here
   * rather than delete the rule.
   */
  const OWNER_ID_EXCEPTIONS = new Set<string>();

  it("is declared by no output schema", async () => {
    const tools = await publishedTools();
    const declaring: string[] = [];
    for (const tool of tools) {
      walkSchema(tool.outputSchema, (node) => {
        const properties = node["properties"];
        if (properties && typeof properties === "object" && "userId" in properties) {
          declaring.push(tool.name);
        }
      });
    }
    expect([...new Set(declaring)].filter((name) => !OWNER_ID_EXCEPTIONS.has(name))).toEqual([]);
  });

  it("is dropped from a reply at every depth", () => {
    expect(
      withoutUserId({
        userId: "u",
        name: "Groceries",
        legs: [{ userId: "u", amount: "1.00" }],
      }),
    ).toEqual({ name: "Groceries", legs: [{ amount: "1.00" }] });
  });

  /**
   * The one place the key is somebody's data rather than this server's
   * constant: a CSV preview's rows are keyed by the uploaded file's own
   * headers. Dropping those cells would leave the tool that exists to diagnose
   * a malformed file lying about the file, with `headers` still listing the
   * column.
   */
  it("keeps a userId column that came out of somebody's CSV", () => {
    expect(
      withoutUserId({
        delimiter: ",",
        headers: ["userId", "amount"],
        rows: [{ userId: "abc", amount: "1.00" }],
        errors: [],
      }),
    ).toEqual({
      delimiter: ",",
      headers: ["userId", "amount"],
      rows: [{ userId: "abc", amount: "1.00" }],
      errors: [],
    });
  });

  /**
   * The same file one step later, and the case with a round trip to break.
   *
   * `rawData` is the record a staged draft was read from, kept beside it so
   * somebody repairing the row can see what arrived — and on
   * `create_staged_transaction` it is whatever the caller sent, an open
   * `record(string, unknown)`. Walking into it would let an agent stage a row
   * and read back a different one.
   */
  it("keeps a userId key inside a staged row's rawData", () => {
    expect(
      withoutUserId({
        userId: "u",
        id: "row",
        rawData: { userId: "1042", Payee: "Cafe", Amount: "4.20" },
      }),
    ).toEqual({ id: "row", rawData: { userId: "1042", Payee: "Cafe", Amount: "4.20" } });
  });

  it("keeps a record called userId in a ledger file preview's ids", () => {
    // Keyed by each record's own name, so an account somebody called userId is
    // a person's data, and the page's preview of the same file has its id.
    const ids = { userId: "00000000-0000-4000-8000-000000000001", Checking: "c" };
    expect(
      withoutUserId({
        userId: "u",
        here: { ids: { account: ids, category: { userId: "k" }, group: {} } },
      }),
    ).toEqual({ here: { ids: { account: ids, category: { userId: "k" }, group: {} } } });
  });

  it("leaves whoami's reply satisfying whoami's own closed schema", () => {
    const identity = {
      userId: "u1",
      name: "Sam",
      email: "sam@example.com",
      clientId: "agent",
      source: "mcp",
      notificationsAvailable: false,
      scopes: ["ledger:read"],
      withheldScopes: [],
      plan: null,
      planLabel: null,
      accountLimit: null,
      accountsUsed: null,
      activeChoicePending: false,
    };
    const stripped = withoutUserId(identity);
    // Both halves, because the parse alone proves only one direction: the
    // schema is a plain object, so Zod would strip an undeclared key and
    // succeed whether or not the payload had already lost it.
    expect(Object.keys(stripped as Record<string, unknown>)).not.toContain("userId");
    expect(mcpOutputSchema(identityResultSchema).safeParse({ result: stripped }).success).toBe(
      true,
    );
  });
});

/**
 * The closed list of output fields whose names do not give their meaning.
 *
 * Describing everything would fight the payload ceiling — one sentence on
 * `version` costs about 4,900 characters because it is emitted 43 times — and
 * most of the surface is `id`, `name`, `currency`, `date`, which need nothing.
 * These are the ones that mislead, and the rule is held per copy rather than by
 * a count, so a new result schema that spreads one of them undescribed fails
 * here rather than passing a total nobody remembers to raise.
 */
/**
 * `common.md` §A wire value and the word a person reads, closed for the one
 * field it recorded as open. whoami sends `plan: "plus"`, and nothing on the
 * agent surface said a person reads that as Premium, so an agent told a
 * Premium subscriber they were on Plus. Read off the published schema an
 * agent receives, not the module, because the description is what it reads.
 */
describe("whoami's plan", () => {
  it("publishes the closed set and the word a person reads for each", async () => {
    const whoami = (await publishedTools()).find((tool) => tool.name === "whoami")!;
    // The reply is `{result}` where `result` is the identity or the error
    // envelope, so the identity is the branch that has a `plan`.
    type Field = { anyOf?: unknown[]; description?: string };
    const schema = whoami.outputSchema as unknown as {
      properties: { result: { anyOf: { properties?: Record<string, Field> }[] } };
    };
    const result = schema.properties.result.anyOf.find((branch) => branch.properties?.plan)!;
    const plan = result.properties!.plan!;
    const values = JSON.stringify(plan);
    for (const wire of plans) {
      expect(values, `the schema names ${wire}`).toContain(`"${wire}"`);
      expect(plan.description, `and says ${wire} reads as ${PLAN_LABELS[wire]}`).toContain(
        `${wire} as ${PLAN_LABELS[wire]}`,
      );
    }
  });
});

/**
 * A write sent again is answered with what was stored the first time, for as
 * long as its key is kept, and an upgrade can come between the two. The reply is
 * then the older release's, and a field it never had is one the schema may not
 * require: the call would fail after the write it is reporting had gone in.
 *
 * Named here is what each keyed tool's reply has gained since 0.2.2. A field
 * added to one belongs on the list, and off the schema's `required`.
 */
describe("a write sent again after an upgrade", () => {
  const GAINED: Record<string, readonly string[]> = {
    create_transaction: ["destinationExternalId", "joinId"],
    update_transaction: ["destinationExternalId", "joinId"],
    set_transaction_deleted: ["destinationExternalId", "joinId"],
    create_staged_transaction: ["possibleTransfer", "suggestedCategory", "joinId"],
    update_staged_transaction: ["possibleTransfer", "suggestedCategory", "joinId"],
    set_preferences: ["suggestCategories"],
    stage_csv: ["skippedCount", "leftOut", "accounts"],
  };

  it("requires nothing of the reply that the release before did not send", async () => {
    const tools = await publishedTools();
    const required: string[] = [];
    const sent = new Set<string>();
    for (const tool of tools.filter(({ name }) => name in GAINED)) {
      walkSchema(tool.outputSchema, (node) => {
        for (const field of GAINED[tool.name]!) {
          if (field in ((node["properties"] as object | undefined) ?? {})) {
            sent.add(`${tool.name}.${field}`);
          }
          if ((node["required"] as string[] | undefined)?.includes(field)) {
            required.push(`${tool.name}.${field}`);
          }
        }
      });
    }
    // Every name still means something, so a renamed field cannot pass unseen.
    expect([...sent].sort()).toEqual(
      Object.entries(GAINED)
        .flatMap(([name, fields]) => fields.map((field) => `${name}.${field}`))
        .sort(),
    );
    expect(required, "may be missing from a reply stored before it existed").toEqual([]);
  });
});

describe("what an edit keeps of an entry when a field is left out", () => {
  const was = {
    type: "transfer",
    description: "was here",
    notes: "was here",
    externalId: "sending-1",
    destinationExternalId: "receiving-1",
    templateId: "11111111-1111-4111-8111-111111111111",
    tagIds: ["22222222-2222-4222-8222-222222222222"],
    links: ["https://example.com/receipt"],
    adjustment: true,
  };

  it.each(["update_transaction", "update_staged_transaction", "propose_transaction_update"])(
    "is named by %s, which says the rest is cleared",
    async (name) => {
      const kept = Object.entries({
        ...withWhatItKeeps(was, { type: "transfer" }),
        ...withWhatItKeeps({ ...was, type: "deposit" }, { type: "deposit" }),
      })
        .filter(([field, value]) => value !== undefined && field !== "type")
        .map(([field]) => field);
      expect(kept.sort()).toEqual(["adjustment", "destinationExternalId", "links", "tagIds"]);
      const tool = (await publishedTools()).find((one) => one.name === name)!;
      const whole: string[] = [];
      walkSchema(tool.inputSchema, ({ description }) => {
        if (
          typeof description === "string" &&
          /(leave|left) out (are|is) cleared/.test(description)
        ) {
          whole.push(description);
        }
      });
      expect(whole).toHaveLength(1);
      for (const field of kept) expect(whole[0]).toContain(field.replace("tagIds", "tags"));
    },
  );
});

describe("a record read in a list and by itself", () => {
  const LISTED_AS_A_SUMMARY = new Set(["get_learn_article", "get_proposal", "get_reconciliation"]);

  it("declares in the list every field it declares alone", async () => {
    const tools = await publishedTools();
    const declared = (name: string) => {
      const result = (
        tools.find((tool) => tool.name === name)?.outputSchema as
          | { properties: { result: { anyOf: Node[] } } }
          | undefined
      )?.properties.result.anyOf[0];
      const page = result?.properties?.["items"] ?? result;
      return Object.keys((page?.items ?? page)?.properties ?? {});
    };
    type Node = { properties?: Record<string, Node>; items?: Node };
    const missing: string[] = [];
    let pairs = 0;
    for (const { name } of tools) {
      if (!name.startsWith("get_") || LISTED_AS_A_SUMMARY.has(name)) continue;
      const plural = `list_${name.slice(4).replace(/y$/, "ie")}s`;
      const listed = declared(plural);
      if (listed.length === 0) continue;
      pairs += 1;
      for (const field of declared(name)) {
        if (!listed.includes(field)) missing.push(`${plural}.${field}`);
      }
    }
    expect(pairs).toBeGreaterThanOrEqual(6);
    expect(missing).toEqual([]);
  });
});

describe("output fields whose names mislead", () => {
  const MUST_DESCRIBE = [
    "version",
    "legs",
    "legCount",
    "deletedAt",
    "archivedAt",
    "effectiveRate",
    "templateId",
    "externalId",
    "status",
    "repeatsStagedRow",
    "duplicateOfId",
    "likelyDuplicateOfId",
    "chosen",
  ];

  /**
   * The copies that live in `src/shared/domain.ts` rather than in the output
   * schemas, named one by one with the reason.
   *
   * A template's and a recurrence's `legs` are the draft shape the browser
   * posts, and the three bulk results echo each row's new `version` from the
   * same file: one schema serving both surfaces, so describing it is a change
   * to what the browser sends as much as to what an agent reads. Listed as
   * exact tool-and-field pairs rather than by field name, so the rule still
   * holds every copy the output schemas own — and so a new tool spreading one
   * of these fails here by name rather than inheriting the exemption.
   */
  const SHARED_WITH_THE_BROWSER = new Set([
    "list_recurrences.legs",
    "get_recurrence.legs",
    "create_recurrence.legs",
    "update_recurrence.legs",
    "list_transaction_templates.legs",
    "get_transaction_template.legs",
    "create_transaction_template.legs",
    "update_transaction_template.legs",
    "bulk_edit_staged_transactions.version",
    "bulk_edit_transaction_templates.version",
    "bulk_delete_transaction_templates.version",
  ]);

  it("carry a description on every published copy", async () => {
    const tools = await publishedTools();
    const bare: string[] = [];
    for (const tool of tools) {
      walkSchema(tool.outputSchema, (node) => {
        const properties = node["properties"];
        if (!properties || typeof properties !== "object") return;
        for (const [name, property] of Object.entries(
          properties as Record<string, { description?: string }>,
        )) {
          const at = `${tool.name}.${name}`;
          if (
            MUST_DESCRIBE.includes(name) &&
            !property?.description &&
            !SHARED_WITH_THE_BROWSER.has(at)
          ) {
            bare.push(at);
          }
        }
      });
    }
    expect([...new Set(bare)]).toEqual([]);
  });
});

/**
 * The refusal an agent meets most, which is not this project's envelope at all.
 *
 * The SDK validates `inputSchema` before the handler runs, so a bad argument
 * never reaches `runTool` and comes back as a bare text block with no
 * `structuredContent`, no code and no details. A client written to read
 * `structuredContent` unconditionally breaks on its first typo, which is why
 * `docs/mcp.md` is held to naming it too.
 */
describe("an argument that fails a tool's schema", () => {
  it("is refused before the tool runs, outside the project envelope", async () => {
    const server = createMcpServer(
      { userId: "bad-argument", source: "mcp", clientId: "bad-argument" },
      new Set(["ledger:read"]),
    );
    const client = new Client({ name: "bad-argument", version: "1.0.0" });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    const result = await client.callTool({
      name: "get_transaction",
      arguments: { id: "not-a-uuid" },
    });
    await client.close();
    await server.close();

    expect(result.isError).toBe(true);
    expect(result.structuredContent).toBeUndefined();
    const text = JSON.stringify(result.content);
    expect(text).toContain("-32602");
    expect(text).toContain("Invalid UUID at id");
  });

  it("is written down in the guide an agent's operator reads", () => {
    expect(readFileSync("docs/mcp.md", "utf8")).toContain("-32602");
  });
});

/**
 * The closed list of codes, on the wire rather than only in TypeScript.
 *
 * A code exists so a caller can branch, and it cannot branch on a union it has
 * no way to read. Asserted per tool rather than once, because the envelope is
 * built per tool: a tool that ever published `code` as a bare string would give
 * an agent nothing to switch on, and it would do so silently.
 */
describe("the error member every tool publishes", () => {
  it("names the whole closed code list", async () => {
    const tools = await publishedTools();
    const missing: string[] = [];
    for (const tool of tools) {
      const variants = (
        tool.outputSchema as {
          properties?: { result?: { anyOf?: { properties?: { error?: unknown } }[] } };
        }
      ).properties?.result?.anyOf;
      const error = variants?.find((variant) => variant?.properties?.error);
      const code = (
        error as { properties?: { error?: { properties?: { code?: { enum?: string[] } } } } }
      )?.properties?.error?.properties?.code;
      if (!code?.enum || [...code.enum].sort().join() !== [...serviceErrorCodes].sort().join()) {
        missing.push(tool.name);
      }
    }
    expect(missing).toEqual([]);
  });
});
