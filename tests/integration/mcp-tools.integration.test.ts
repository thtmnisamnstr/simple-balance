import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { Client as PgClient } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { closeDb, getDb } from "../../src/server/db/client.js";
import { runMigrations } from "../../src/server/db/migrate.js";
import { user } from "../../src/server/db/schema.js";
import { LEARN_PACK } from "../../src/server/learn/pack.js";
import { createMcpServer } from "../../src/server/mcp.js";
import { createAccount } from "../../src/server/services/accounts.js";
import { createCategory } from "../../src/server/services/categories.js";

const connection = process.env.TEST_DATABASE_URL;
const dbName = `sb_mcp_live_${process.pid}`;
const actor = { userId: "mcp-live", source: "mcp" as const, clientId: "live" };
let admin: PgClient;
let client: Client;
let server: ReturnType<typeof createMcpServer>;
let accountId: string;
let categoryId: string;

/**
 * The schema tests prove a tool publishes a contract; this proves it honors it.
 *
 * Worth having as its own file because the two can disagree silently: a tool
 * whose result does not satisfy its declared output schema has that result
 * dropped rather than reported, and every agent calling it gets nothing back
 * with no error to explain why. That is how `set_preferences` shipped returning
 * a row without the `chosen` field the schema promised, and it is what this
 * caught.
 */
describe.skipIf(!connection)("every tool answers over a real connection", () => {
  beforeAll(async () => {
    admin = new PgClient({ connectionString: connection });
    await admin.connect();
    await admin.query(`create database "${dbName}"`);
    const url = new URL(connection!);
    url.pathname = `/${dbName}`;
    process.env.DATABASE_URL = url.toString();
    await runMigrations();
    await getDb()
      .insert(user)
      .values({ id: actor.userId, name: "Live", email: "live@example.com", emailVerified: true });
    accountId = (
      await createAccount(actor, {
        name: "Checking",
        type: "checking",
        currency: "USD",
        openingDate: "2026-01-01",
        openingBalance: "100",
      })
    ).id;
    categoryId = (await createCategory(actor, { name: "Groceries", kind: "expense" })).id;
    // The grant a client asking for what discovery publishes holds, the identity
    // scopes included: `whoami` names the person only where they were granted.
    server = createMcpServer(
      actor,
      new Set([
        "openid",
        "profile",
        "email",
        "offline_access",
        "ledger:read",
        "ledger:stage",
        "ledger:write",
      ]),
    );
    client = new Client({ name: "live", version: "1.0.0" });
    const [c, s] = InMemoryTransport.createLinkedPair();
    await server.connect(s);
    await client.connect(c);
  });
  afterAll(async () => {
    await client?.close();
    await server?.close();
    await closeDb();
    await admin.query(`drop database if exists "${dbName}"`);
    await admin.end();
  });

  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const out = await client.callTool({ name, arguments: args });
    const result = (out.structuredContent as { result: unknown })?.result;
    if (result && typeof result === "object" && "error" in result) {
      throw new Error(`${name}: ${JSON.stringify((result as { error: unknown }).error)}`);
    }
    return result;
  };

  /**
   * A result that fails its declared output schema is dropped by the SDK
   * without an error, so a tool nobody calls over a real connection is a tool
   * nobody knows works. This calls every read there is and checks the
   * structured result actually arrived, which is the only way that failure
   * shows up.
   *
   * The map is exhaustive by construction: a read tool missing from it fails
   * the test rather than being skipped, so adding one to mcp.ts means adding it
   * here too.
   */
  it("answers each of the reads added for parity with the browser", async () => {
    // No plan is sold here, so there is no choice to be open: false rather
    // than absent, which a closed schema on the agent's side would refuse.
    expect(await call("whoami")).toMatchObject({
      email: "live@example.com",
      clientId: "live",
      activeChoicePending: false,
    });
    expect(await call("get_preferences")).toMatchObject({ chosen: false, timezone: "UTC" });
    expect(await call("get_account", { id: accountId })).toMatchObject({ name: "Checking" });
    expect(await call("get_category", { id: categoryId })).toMatchObject({ name: "Groceries" });
    expect(await call("list_payee_suggestions", { search: "" })).toEqual([]);
    expect(await call("list_import_batches", {})).toMatchObject({ items: [] });
    expect(await call("summarize_own_data")).toMatchObject({ accounts: 1, categories: 1 });
    expect(
      await call("preview_csv", { csv: "date,payee,amount\n2026-01-01,Shop,5.00" }),
    ).toMatchObject({
      headers: ["date", "payee", "amount"],
      delimiter: ",",
      simpleBalanceExport: false,
      suggestedMapping: { date: "date", payee: "payee", amount: "amount" },
    });
  });

  /**
   * The declared output schema is what makes a split visible to an agent at
   * all: a result that does not satisfy it is dropped without a word, so the
   * legs have to be seen arriving rather than assumed.
   */
  it("creates a split, hands back its legs, and refuses to flatten one in bulk", async () => {
    const household = (await call("create_category", {
      name: "Household",
      kind: "expense",
      idempotencyKey: "split-category",
    })) as { id: string };

    const created = (await call("create_transaction", {
      draft: {
        type: "withdrawal",
        date: "2026-02-01",
        payee: "Costco",
        fromAccountId: accountId,
        amount: "40.00",
        legs: [
          { categoryId, amount: "25.00", note: "Food" },
          { categoryId: household.id, amount: "15.00" },
        ],
      },
      idempotencyKey: "split-create",
    })) as {
      id: string;
      version: number;
      categoryId: string | null;
      legs: { id: string; amount: string; category: { name: string } | null }[];
    };

    expect(created.categoryId).toBeNull();
    expect(created.legs).toHaveLength(2);
    expect(created.legs.map((leg) => leg.amount)).toEqual(["25", "15"]);
    expect(created.legs.map((leg) => leg.category?.name)).toEqual(["Groceries", "Household"]);
    expect(created.legs.every((leg) => typeof leg.id === "string")).toBe(true);

    const preview = (await call("preview_bulk_transaction_selection", {
      filter: {},
      excludedIds: [],
    })) as { count: number; splitCount: number };
    expect(preview.splitCount).toBe(1);

    await expect(
      call("bulk_edit_transactions", {
        selection: { mode: "ids", items: [{ id: created.id, expectedVersion: created.version }] },
        patch: { categoryId },
        idempotencyKey: "split-flatten",
        dryRun: true,
      }),
    ).rejects.toThrow(/cannot include split transactions/);

    // A leg relabeled by id, which the ledger records without writing a single
    // posting, and the reader sees the new label right away.
    const relabeled = (await call("update_transaction", {
      id: created.id,
      idempotencyKey: "split-relabel",
      input: {
        expectedVersion: created.version,
        draft: {
          type: "withdrawal",
          date: "2026-02-01",
          payee: "Costco",
          fromAccountId: accountId,
          amount: "40.00",
          legs: [
            { id: created.legs[0]!.id, categoryId: household.id, amount: "25.00" },
            { id: created.legs[1]!.id, categoryId, amount: "15.00" },
          ],
        },
      },
    })) as { legs: { category: { name: string } | null }[] };
    expect(relabeled.legs.map((leg) => leg.category?.name)).toEqual(["Household", "Groceries"]);
  });

  /**
   * A result failing its declared output schema is dropped without a word, so
   * every field the recurrence tools promise has to be seen arriving.
   */
  it("runs the whole recurrence lifecycle over the wire", async () => {
    const created = (await call("create_recurrence", {
      name: "Rent",
      shape: {
        type: "withdrawal",
        payee: "Landlord",
        fromAccountId: accountId,
        categoryId,
        amount: "1200.00",
      },
      schedule: {
        frequency: "monthly",
        anchorDate: "2030-01-31",
        monthPolicy: "last_day",
        weekendPolicy: "previous_business_day",
      },
      idempotencyKey: "recurrence-create-1",
    })) as { id: string; version: number; lastOccurrenceDate: string | null };
    expect(created.lastOccurrenceDate).toBeNull();

    const listed = (await call("list_recurrences")) as {
      today: string;
      items: { id: string; overdue: boolean; proposedCount: number }[];
    };
    expect(listed.today).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(listed.items).toHaveLength(1);
    expect(listed.items[0]).toMatchObject({ overdue: false, proposedCount: 0 });

    const fetched = (await call("get_recurrence", { id: created.id })) as {
      nextOccurrence: { occurrenceDate: string; postedDate: string | null };
    };
    expect(fetched.nextOccurrence.occurrenceDate).toBe("2030-01-31");
    // 2030-01-31 is a Thursday, so the policy leaves it alone.
    expect(fetched.nextOccurrence.postedDate).toBe("2030-01-31");

    // Changing only the frequency must not reset the weekend policy.
    const updated = (await call("update_recurrence", {
      id: created.id,
      idempotencyKey: "recurrence-update-1",
      input: {
        expectedVersion: created.version,
        schedule: { frequency: "yearly" },
      },
    })) as { weekendPolicy: string; frequency: string; version: number };
    expect(updated.frequency).toBe("yearly");
    expect(updated.weekendPolicy).toBe("previous_business_day");

    expect(
      await call("delete_recurrence", {
        id: created.id,
        expectedVersion: updated.version,
        idempotencyKey: "recurrence-delete-1",
      }),
    ).toMatchObject({ id: created.id });
    expect((await call("list_recurrences")) as { items: unknown[] }).toMatchObject({
      items: [],
    });
  });

  it("sets a preference and reads it back", async () => {
    expect(
      await call("set_preferences", { timezone: "Europe/Paris", idempotencyKey: "pref-key-1" }),
    ).toMatchObject({ timezone: "Europe/Paris", defaultCurrency: "USD" });
    expect(await call("get_preferences")).toMatchObject({ timezone: "Europe/Paris", chosen: true });
  });

  it("runs the whole template lifecycle", async () => {
    const created = (await call("create_transaction_template", {
      name: "Weekly shop",
      draft: { type: "withdrawal", payee: "Corner Shop", fromAccountId: accountId, categoryId },
      idempotencyKey: "tpl-key-1",
    })) as { id: string; version: number; draft: Record<string, unknown> };
    expect(created.draft).not.toHaveProperty("amount");

    expect(await call("list_transaction_templates")).toHaveLength(1);
    expect(await call("get_transaction_template", { id: created.id })).toMatchObject({
      name: "Weekly shop",
    });

    const updated = (await call("update_transaction_template", {
      id: created.id,
      input: { name: "Shop", expectedVersion: created.version },
      idempotencyKey: "tpl-key-2",
    })) as { version: number };
    expect(updated.version).toBe(2);

    expect(
      await call("delete_transaction_template", {
        id: created.id,
        expectedVersion: updated.version,
        idempotencyKey: "tpl-key-3",
      }),
    ).toEqual({ id: created.id, deleted: true });
    expect(await call("list_transaction_templates")).toHaveLength(0);
  });

  /**
   * The two descriptions that tell an agent how to use a template, followed
   * to the letter. Nothing in a tool used to say it: the browser copies the
   * draft into its form and saves with the template's id, and an agent that
   * did not know to set `draft.templateId` made entries the template could not
   * count. And the category a template names is matched or created when an
   * entry is made from it, not when the template is saved.
   */
  it("uses a template the way its description says", async () => {
    const before = ((await call("list_categories")) as { name: string }[]).length;
    const template = (await call("create_transaction_template", {
      name: "Snack run",
      draft: {
        type: "withdrawal",
        payee: "Corner Kiosk",
        fromAccountId: accountId,
        categoryName: "Snacks From A Template",
      },
      idempotencyKey: "tpl-use-1",
    })) as { id: string; version: number; draft: Record<string, unknown> };
    // Stored as typed, and nothing created yet.
    expect(template.draft).toMatchObject({ categoryName: "Snacks From A Template" });
    expect((await call("list_categories")) as unknown[]).toHaveLength(before);

    const { draft } = (await call("get_transaction_template", { id: template.id })) as {
      draft: Record<string, unknown>;
    };
    await call("create_transaction", {
      draft: { ...draft, date: "2026-03-03", amount: "4.50", templateId: template.id },
      idempotencyKey: "tpl-use-2",
    });

    const listed = (await call("list_transaction_templates")) as {
      id: string;
      transactionCount: number;
    }[];
    expect(listed.find((one) => one.id === template.id)?.transactionCount).toBe(1);
    expect(
      ((await call("list_categories")) as { name: string }[]).map((one) => one.name),
    ).toContain("Snacks From A Template");

    // Gone again, so the tests after this one meet the template list they
    // expect; the entry made from it stays, as `delete_transaction_template`
    // says.
    await call("delete_transaction_template", {
      id: template.id,
      expectedVersion: template.version,
      idempotencyKey: "tpl-use-3",
    });
  });

  /**
   * A group that holds a budget of its own, budgeted the way the two budget
   * descriptions now say it can be, and read back where `get_budget_report`
   * says it is: in the period's groups, beside the category rows.
   */
  it("budgets a category group and reports it beside the categories", async () => {
    const group = (await call("create_category_group", {
      name: "Fun money",
      policy: "standalone",
      idempotencyKey: "group-budget-1",
    })) as { id: string };
    await call("create_budget_plan", {
      groupId: group.id,
      currency: "USD",
      periodUnit: "month",
      amount: "120",
      activeFrom: "2026-03-01",
      idempotencyKey: "group-budget-2",
    });
    await call("set_budget_entry", {
      groupId: group.id,
      currency: "USD",
      periodUnit: "month",
      periodStart: "2026-04-01",
      amount: "200",
      idempotencyKey: "group-budget-3",
    });
    const report = (await call("get_budget_report", {
      start: "2026-03-01",
      end: "2026-04-30",
    })) as { periods: { periodStart: string; groups: { groupId: string; limit: string }[] }[] };
    const limits = report.periods.map(
      (period) => period.groups.find((one) => one.groupId === group.id)?.limit,
    );
    expect(limits).toEqual(["120", "200"]);
  });

  /**
   * Over the real transport rather than against the service, because a result
   * that fails its declared output schema is dropped without an error: the call
   * looks like it did nothing rather than like it broke.
   */
  it("changes and deletes many templates at once", async () => {
    const made = [];
    for (const name of ["Bulk one", "Bulk two"]) {
      made.push(
        (await call("create_transaction_template", {
          name,
          draft: {
            type: "withdrawal",
            payee: "Before",
            fromAccountId: accountId,
            categoryId,
            amount: "9.00",
          },
          idempotencyKey: `bulk-create-${name}`,
        })) as { id: string; version: number },
      );
    }

    const edited = (await call("bulk_edit_transaction_templates", {
      selection: { items: made.map((t) => ({ id: t.id, expectedVersion: t.version })) },
      patch: { payee: "After", amount: null },
      idempotencyKey: "bulk-edit-1",
    })) as { dryRun: boolean; changedCount: number; items: { id: string; version: number }[] };
    expect(edited).toMatchObject({ dryRun: false, changedCount: 2 });
    expect(edited.items).toHaveLength(2);

    const listed = (await call("list_transaction_templates")) as {
      id: string;
      version: number;
      draft: Record<string, unknown>;
    }[];
    for (const template of listed) {
      expect(template.draft.payee).toBe("After");
      expect(template.draft).not.toHaveProperty("amount");
    }

    const deleted = (await call("bulk_delete_transaction_templates", {
      selection: { items: listed.map((t) => ({ id: t.id, expectedVersion: t.version })) },
      idempotencyKey: "bulk-delete-1",
    })) as { changedCount: number };
    expect(deleted.changedCount).toBe(2);
    expect(await call("list_transaction_templates")).toHaveLength(0);
  });

  /**
   * The advice half of a version conflict, over the transport that reads it.
   *
   * The browser is told to reload; an agent has nothing to reload, so the MCP
   * transport renders `agentMessage` instead. The sentence and the field it
   * names have to arrive together — a refusal pointing at
   * `details.currentVersion` when the payload has no such key would be the same
   * defect one level down — so this asserts both in one call.
   */
  it("tells an agent to read the row again, and hands it the version to use", async () => {
    const out = await client.callTool({
      name: "update_account",
      arguments: {
        id: accountId,
        input: { name: "Renamed", expectedVersion: 999 },
        idempotencyKey: "stale-account-1",
      },
    });
    expect(out.isError).toBe(true);
    const error = (out.structuredContent as { result: { error: Record<string, unknown> } }).result
      .error;
    expect(error.code).toBe("STALE_VERSION");
    expect(error.message).toMatch(/Read it again/);
    expect(error.message).not.toMatch(/Reload/);
    const account = (await call("get_account", { id: accountId })) as { version: number };
    expect((error.details as { currentVersion: number }).currentVersion).toBe(account.version);
  });

  /**
   * The same split on a bulk call's not-found. The browser's "Reload the list"
   * is advice an agent cannot take, and "one or more" with no ids left it
   * listing everything to find the one that missed — out of up to ten
   * thousand. The id comes back in the details and the sentence names both the
   * field and the call that reads ids.
   */
  it("tells an agent which ids a mass edit missed, and where to find real ones", async () => {
    const ghost = "00000000-0000-4000-8000-00000000dead";
    const out = await client.callTool({
      name: "bulk_edit_transactions",
      arguments: {
        selection: { mode: "ids", items: [{ id: ghost, expectedVersion: 1 }] },
        patch: { notes: "x" },
        idempotencyKey: "ghost-bulk-edit",
      },
    });
    expect(out.isError).toBe(true);
    const error = (out.structuredContent as { result: { error: Record<string, unknown> } }).result
      .error;
    expect(error.code).toBe("NOT_FOUND");
    expect(error.message).toMatch(/details\.transactionIds/);
    expect(error.message).toMatch(/list_transactions/);
    expect(error.message).not.toMatch(/Reload/);
    expect(error.details).toEqual({ transactionIds: [ghost] });
  });

  // The one key a template refuses rather than drops, checked through the
  // transport an agent actually uses rather than against the schema directly.
  it("refuses a template carrying an import reference", async () => {
    const out = await client.callTool({
      name: "create_transaction_template",
      arguments: {
        name: "Bad externalId",
        draft: { type: "withdrawal", externalId: "bank-ref" },
        idempotencyKey: "bad-externalId",
      },
    });
    expect(out.isError).toBe(true);
  });
  /**
   * The sweep below calls each tool once, so `get_report` is only ever exercised
   * with whichever preset the args map names. A preset whose shape its declared
   * output schema refuses fails only when that preset is the one asked for.
   */
  it("answers every report over the wire, at every grouping", async () => {
    const reports = [
      "net-worth",
      "income-expense",
      "categories",
      "cash-flow",
      "balance-sheet",
      "trial-balance",
    ];
    const buckets = ["none", "week", "month", "quarter", "year"];

    for (const report of reports) {
      for (const bucket of buckets) {
        for (const includeArchived of [false, true]) {
          const result = (await call("get_report", {
            report,
            bucket,
            start: "2026-01-01",
            includeArchived,
          })) as {
            report: string;
            buckets: unknown[];
            currencies: { rows: { values: unknown[] }[]; totals: unknown[] }[];
          };
          expect(result.report, `${report}/${bucket}`).toBe(report);
          for (const currency of result.currencies) {
            expect(currency.totals.length, `${report}/${bucket}`).toBe(result.buckets.length);
            for (const row of currency.rows) {
              expect(row.values.length, `${report}/${bucket}`).toBe(result.buckets.length);
            }
          }
        }
      }
    }
  });

  it("returns a structured result from every read tool", async () => {
    // Its own fixtures, made through the tools, so the sweep does not depend on
    // which other test ran first.
    const transaction = (await call("create_transaction", {
      draft: {
        type: "withdrawal",
        date: "2026-02-02",
        payee: "Sweep",
        fromAccountId: accountId,
        amount: "5.00",
      },
      idempotencyKey: "sweep-transaction",
    })) as { id: string };
    const staged = (await call("create_staged_transaction", {
      draft: {
        type: "withdrawal",
        date: "2026-02-03",
        payee: "Sweep staged",
        fromAccountId: accountId,
        amount: "6.00",
      },
      idempotencyKey: "sweep-staged",
    })) as { id: string };
    const recurrence = (await call("create_recurrence", {
      name: "Sweep recurrence",
      shape: {
        type: "withdrawal",
        payee: "Sweep",
        fromAccountId: accountId,
        amount: "7.00",
      },
      schedule: { frequency: "monthly", anchorDate: "2030-02-04" },
      idempotencyKey: "sweep-recurrence",
    })) as { id: string };
    const template = (await call("create_transaction_template", {
      name: "Sweep template",
      draft: { type: "withdrawal", payee: "Sweep" },
      idempotencyKey: "sweep-template",
    })) as { id: string };
    const budget = (await call("create_budget_plan", {
      categoryId,
      amount: "200.00",
      currency: "USD",
      periodUnit: "month",
      activeFrom: "2026-01-01",
      idempotencyKey: "sweep-budget",
    })) as { id: string };

    const proposal = (await call("propose_bulk_delete", {
      selection: { mode: "ids", items: [{ id: transaction.id, expectedVersion: 1 }] },
      idempotencyKey: "sweep-proposal",
    })) as { id: string };

    const { id: savingsId } = (await call("create_account", {
      name: "Sweep savings",
      type: "savings",
      currency: "USD",
      openingDate: "2026-01-01",
      openingBalance: "0",
      idempotencyKey: "sweep-savings",
    })) as { id: string };
    const halves = [];
    for (const draft of [
      { type: "withdrawal", fromAccountId: accountId },
      { type: "deposit", toAccountId: savingsId },
    ]) {
      halves.push(
        (await call("create_staged_transaction", {
          draft: { ...draft, date: "2026-02-05", payee: "Sweep across", amount: "8.00" },
          idempotencyKey: `sweep-${draft.type}`,
        })) as { id: string; version: number },
      );
    }
    const join = (await call("join_transfer", {
      stagedId: halves[0]!.id,
      expectedVersion: halves[0]!.version,
      other: { kind: "staged", id: halves[1]!.id, expectedVersion: halves[1]!.version },
      idempotencyKey: "sweep-join",
    })) as { id: string };
    const reconciliation = (await call("start_reconciliation", {
      id: savingsId,
      statementDate: "2026-01-31",
      statementBalance: "0",
      idempotencyKey: "sweep-reconcile",
    })) as { id: string };

    const loan = (await call("create_account", {
      name: "Sweep loan",
      type: "loan",
      currency: "USD",
      openingDate: "2026-01-01",
      openingBalance: "-300000",
      interestRate: "6.5",
      loanPayment: "1896.20",
      idempotencyKey: "sweep-loan",
    })) as { id: string };

    // The preview reads a file, so it is handed the one the export just wrote.
    const exported = (await call("export_ledger_file", { kinds: ["accounts", "entries"] })) as {
      ledgerFile: string;
    };

    const { tools } = await client.listTools();
    const reads = tools.filter((tool) => tool.annotations?.readOnlyHint === true);
    expect(reads.length).toBeGreaterThan(25);

    const args: Record<string, Record<string, unknown>> = {
      get_account: { id: accountId },
      get_account_balances: { id: accountId },
      get_account_register: { id: accountId },
      get_report: { report: "net-worth" },
      get_report_entries: { report: "categories" },
      get_account_statement: { id: accountId },
      get_loan: { id: loan.id },
      list_reconciliations: { id: savingsId },
      get_reconciliation: { id: reconciliation.id },
      list_reconciliation_entries: { id: reconciliation.id },
      get_category: { id: categoryId },
      get_transaction: { id: transaction.id },
      get_staged_transaction: { id: staged.id },
      get_staged_duplicate: { id: staged.id },
      get_transfer_matches: { id: staged.id },
      get_transfer_join: { id: join.id },
      get_recurrence: { id: recurrence.id },
      get_transaction_template: { id: template.id },
      get_budget_plan: { id: budget.id },
      get_proposal: { id: proposal.id },
      preview_csv: { csv: "date,payee,amount\n2026-01-01,Shop,5.00" },
      preview_statement_file: { file: "!Type:Bank\nD03/14/2026\nT-5.00\nPShop\n^\n" },
      export_statement_file: { format: "qif" },
      preview_bulk_transaction_selection: { filter: { includeDeleted: false } },
      preview_bulk_staged_selection: { filter: {} },
      export_ledger_file: { kinds: ["accounts", "entries", "staged", "budgets", "recurrences"] },
      preview_ledger_file: { ledgerFile: exported.ledgerFile },
      // A guide the pack carries rather than a slug written here, so a guide
      // the site renames moves this with it instead of failing it.
      get_learn_article: { slug: LEARN_PACK.articles[0]!.slug },
    };

    const dropped: string[] = [];
    for (const tool of reads) {
      const out = await client.callTool({
        name: tool.name,
        arguments: args[tool.name] ?? {},
      });
      const result = (out.structuredContent as { result?: unknown } | undefined)?.result;
      if (result === undefined) {
        dropped.push(`${tool.name} returned no structured result`);
        continue;
      }
      if (result && typeof result === "object" && "error" in result) {
        dropped.push(`${tool.name}: ${JSON.stringify((result as { error: unknown }).error)}`);
      }
    }
    expect(dropped).toEqual([]);
  });

  /**
   * The one fact about a reminder an agent cannot work out from the ledger: can
   * anything be delivered at all. The browser has had it beside the checkbox
   * since the feature shipped; nothing on this surface carried it, so an agent
   * could set a reminder, be told it saved, and have nothing ever sent.
   */
  it("tells an agent whether a reminder can be delivered", async () => {
    const identity = await call("whoami");
    expect(identity).toMatchObject({ email: "live@example.com", clientId: "live" });
    // The owner id is the one constant every row on this surface carries, and
    // nothing may send it back, so it is published nowhere: schema and payload
    // both. Pinned here because this is the one place that sees a real reply.
    expect(identity).not.toHaveProperty("userId");
    expect(typeof (identity as { notificationsAvailable?: unknown }).notificationsAvailable).toBe(
      "boolean",
    );
  });

  /**
   * An agent's only way to change a reminder is to read one, edit a field and
   * send it back — it has no form to fill in. The object it reads carries three
   * fields the scheduler owns, and sending them back was refused as unrecognized
   * keys, so the natural edit failed and the workaround was to guess which
   * fields were safe to strip.
   */
  it("takes back the reminder it just handed out", async () => {
    const created = await call("create_transaction_template", {
      name: "Round trip",
      draft: { type: "withdrawal", payee: "Utility" },
      notification: {
        frequency: "monthly",
        interval: 1,
        anchorDate: "2026-09-01",
        time: "07:30",
      },
      idempotencyKey: "reminder-round-trip-create",
    });
    const template = created as {
      id: string;
      version: number;
      notification: Record<string, unknown>;
    };
    expect(template.notification).toMatchObject({ repeats: true });

    const saved = await call("update_transaction_template", {
      id: template.id,
      input: {
        // Its own output, with the one field a person would change.
        notification: { ...template.notification, time: "20:00" },
        expectedVersion: template.version,
      },
      idempotencyKey: "reminder-round-trip-update",
    });
    expect(saved).toMatchObject({
      notification: { time: "20:00", frequency: "monthly", repeats: true },
    });
  });
});
