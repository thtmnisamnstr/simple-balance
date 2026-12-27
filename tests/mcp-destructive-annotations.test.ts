import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { beforeAll, describe, expect, it } from "vitest";
import { createMcpServer } from "../src/server/mcp.js";

type Tool = {
  name: string;
  description?: string;
  inputSchema?: unknown;
  annotations?: Record<string, unknown>;
};

/** Whether a published input schema asks for an expected version anywhere. */
function asksForAVersion(node: unknown): boolean {
  if (!node || typeof node !== "object") return false;
  const record = node as Record<string, unknown>;
  const properties = record["properties"] as Record<string, unknown> | undefined;
  if (properties && Object.hasOwn(properties, "expectedVersion")) return true;
  // Anywhere, not at the top: a bulk edit carries one per row, inside an array
  // inside the arm of an `anyOf`, and a check that only read the top level
  // would pass every one of them without looking.
  return Object.values(record).some((value) =>
    Array.isArray(value) ? value.some(asksForAVersion) : asksForAVersion(value),
  );
}

/**
 * A tool that asks for an expected version is a tool that overwrites.
 *
 * `docs/standards/mcp.md` §Annotations makes `destructiveHint` a claim rather
 * than a label: it says "the call can destroy or overwrite what is already in
 * the ledger, as opposed to only adding to it", and a false claim is a defect
 * because a client reads it to decide what may run without a prompt.
 *
 * `expectedVersion` is the mechanical tell, and it is why this is a rule and
 * not a roster: a version is asked for only where there is already a row whose
 * replacement somebody could lose a race over. `set_budget_entry` was the one
 * tool on the surface that asked for one and called itself additive — it
 * overwrites the amount, writes `budgetEntry.update`, and leaves the previous
 * figure nowhere but the audit log, so the prompt it skipped was the only
 * chance to keep that figure. Its own description said so two lines above the
 * annotation that denied it.
 *
 * Over a real connection rather than against the registration source, because
 * what matters is what an agent is told in `tools/list`.
 */
describe("tools that overwrite say so", () => {
  let tools: Tool[];

  beforeAll(async () => {
    const server = createMcpServer(
      { userId: "annotations", source: "mcp", clientId: "annotations" },
      new Set(["ledger:read", "ledger:stage", "ledger:write"]),
    );
    const client = new Client({ name: "annotations", version: "1.0.0" });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    tools = (await client.listTools()).tools as Tool[];
    await client.close();
    await server.close();
  });

  const versioned = () => tools.filter((tool) => asksForAVersion(tool.inputSchema));

  /**
   * First, that the finder finds. A walk that quietly stopped matching would
   * report every tool compliant, which is the shape this whole check fails in:
   * the named four cover a flat schema, a schema built by `.extend`, and a
   * discriminated union with the version inside an array in one arm.
   */
  it("finds the schemas that ask for a version", () => {
    const names = versioned().map((tool) => tool.name);
    expect(names).toContain("update_transaction");
    expect(names).toContain("archive_account");
    expect(names).toContain("set_budget_entry");
    expect(names).toContain("bulk_edit_transactions");
    expect(names.length).toBeGreaterThan(20);
  });

  it("annotates every one of them destructive", () => {
    for (const tool of versioned().filter(({ name }) => !name.startsWith("propose_"))) {
      expect(
        tool.annotations?.["readOnlyHint"],
        `${tool.name} asks for an expectedVersion, so it writes`,
      ).toBe(false);
      expect(
        tool.annotations?.["destructiveHint"],
        `${tool.name} asks for an expectedVersion, so it can overwrite a row that is already there`,
      ).toBe(true);
    }
  });

  /**
   * A proposal asks for a version and overwrites nothing. The version is what
   * the change was worked out from, kept so that committing it is refused once
   * the record has moved on; `commit_proposal` is the call that overwrites.
   */
  it("annotates every proposal additive, and committing or dropping one destructive", () => {
    const hint = (name: string) =>
      tools.find((tool) => tool.name === name)?.annotations?.["destructiveHint"];
    const proposing = tools.filter((tool) => tool.name.startsWith("propose_"));
    expect(proposing.map((tool) => tool.name).sort()).toEqual([
      "propose_bulk_delete",
      "propose_bulk_edit",
      "propose_category_merge",
      "propose_payee_merge",
      "propose_transaction_update",
      "propose_transfer_join",
    ]);
    expect(proposing.filter((tool) => hint(tool.name) !== false)).toEqual([]);
    expect([hint("commit_proposal"), hint("discard_proposal")]).toEqual([true, true]);
  });

  it("annotates taking ticks off a statement destructive, and says what is lost", () => {
    const tool = tools.find((entry) => entry.name === "tick_reconciliation_entries");
    expect(tool?.annotations?.["destructiveHint"]).toBe(true);
    expect(tool?.description).toMatch(/taking them all off/i);
    expect(tool?.description).toMatch(/confirm/i);
  });

  /**
   * And the one that was wrong carries the wording its class owes, since a
   * client that auto-approved it yesterday will prompt for it today and the
   * person being asked needs to know what is at stake.
   */
  it("tells an agent what replacing a budget entry costs", () => {
    const tool = tools.find((entry) => entry.name === "set_budget_entry");
    expect(tool, "set_budget_entry is registered").toBeDefined();
    expect(tool!.description).toMatch(/confirm/i);
    expect(tool!.description).toMatch(/audit log/i);
    expect(tool!.description).toContain("delete_budget_entry");
  });

  /**
   * The other tell is no version at all: a write that replaces the settings
   * somebody chose. `add_ledger_file` does exactly what `set_preferences` does
   * when told `preferences: "file"`, and was annotated additive while the tool
   * making the same write was destructive, so a client approving additive
   * calls on its own let an agent move somebody's "today" without a prompt.
   */
  it("annotates every tool that can replace chosen settings destructive, and says so", () => {
    for (const name of ["set_preferences", "add_ledger_file"]) {
      const tool = tools.find((entry) => entry.name === name);
      expect(tool, `${name} is registered`).toBeDefined();
      expect(tool!.annotations?.["destructiveHint"], `${name} can replace chosen settings`).toBe(
        true,
      );
      expect(tool!.description).toMatch(/confirm/i);
    }
    expect(tools.find((entry) => entry.name === "add_ledger_file")!.description).toContain(
      "set_preferences",
    );
  });

  /**
   * A move writes straight into the books, with no queue between the file and
   * the balances, and what it writes comes out only one transaction and one
   * record at a time. It replaces chosen settings too, as an add does.
   */
  it("annotates moving a Simple Balance file destructive, and says to confirm", () => {
    const tool = tools.find((entry) => entry.name === "move_ledger_file");
    expect(tool, "move_ledger_file is registered").toBeDefined();
    expect(tool!.annotations?.["destructiveHint"]).toBe(true);
    expect(tool!.description).toMatch(/confirm with the person first/i);
    expect(tool!.description).toContain("set_preferences");
  });

  it("says what deleting a tag, or moving a ledger by dates, leaves behind", () => {
    const says = (name: string) => tools.find((entry) => entry.name === name)!.description;
    expect(says("delete_tag")).toContain(
      "A saved filter with no other tag keeps it, or it would show everything, and lists it in `missing`.",
    );
    expect(says("export_ledger_file")).toContain(
      "A file with dates leaves out what its accounts were reconciled to, so say so",
    );
  });
});

/**
 * Every tool's title, in both places a client may read it.
 *
 * `Tool.title` is the specification's field and `annotations.title` the older
 * one, and Claude's directory portal flags a tool without a title or
 * annotations. The registration wrapper copies one into the other on a fresh
 * object, because the presets are shared: written onto a preset, every tool on
 * it would carry the last title registered, which the distinct-titles check
 * here would catch. And copying must leave the four hints exactly as the
 * preset set them.
 */
describe("every tool's title", () => {
  let tools: (Tool & { title?: string })[];

  beforeAll(async () => {
    const server = createMcpServer(
      { userId: "titles", source: "mcp", clientId: "titles" },
      new Set(["ledger:read", "ledger:stage", "ledger:write"]),
    );
    const client = new Client({ name: "titles", version: "1.0.0" });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    tools = (await client.listTools()).tools as (Tool & { title?: string })[];
    await client.close();
    await server.close();
  });

  it("is in the annotations as well as on the tool, and is the tool's own", () => {
    expect(tools.length).toBeGreaterThan(80);
    for (const tool of tools) {
      expect(tool.title, tool.name).toBeTruthy();
      expect(tool.annotations?.title, tool.name).toBe(tool.title);
    }
    expect(new Set(tools.map((tool) => tool.annotations?.title)).size).toBe(tools.length);
  });

  it("leaves every hint as the preset set it", () => {
    for (const tool of tools) {
      expect(Object.keys(tool.annotations ?? {}).sort(), tool.name).toEqual([
        "destructiveHint",
        "idempotentHint",
        "openWorldHint",
        "readOnlyHint",
        "title",
      ]);
    }
  });
});
