import { readdirSync, readFileSync } from "node:fs";
import { readFile, readdir } from "node:fs/promises";
import path from "node:path";
import { describe, expect, it } from "vitest";

const migrationDirectory = path.resolve(import.meta.dirname, "../drizzle");
const metadataDirectory = path.join(migrationDirectory, "meta");

describe("migration baseline", () => {
  // The 0.1.0 baseline has shipped, so it is frozen. A change here would mean a
  // database that already ran it now disagrees with its own recorded history.
  // New schema work adds a migration beside it rather than editing it.
  it("keeps the released baseline exactly as it shipped", async () => {
    const migrationFiles = (await readdir(migrationDirectory))
      .filter((name) => name.endsWith(".sql"))
      .sort();
    const snapshotFiles = (await readdir(metadataDirectory))
      .filter((name) => name.endsWith("_snapshot.json"))
      .sort();
    const journal = JSON.parse(
      await readFile(path.join(metadataDirectory, "_journal.json"), "utf8"),
    ) as {
      version: string;
      dialect: string;
      entries: Array<{
        idx: number;
        version: string;
        tag: string;
        breakpoints: boolean;
      }>;
    };

    // Frozen means unchanged and still first, not alone. Later work is expected
    // to sit beside it; what must never happen is the baseline itself moving.
    //
    // 0001 through 0004 shipped in released versions and are frozen for the
    // same reason: a database that has already recorded running them cannot be
    // told they say something else now.
    expect(journal.entries.slice(0, 5).map((entry) => entry.tag)).toEqual([
      "0000_initial",
      "0001_verify_existing_accounts",
      "0002_account_closing_postings",
      "0003_transaction_templates",
      "0004_template_provenance",
    ]);
    // AGENTS.md carries this same list in prose, and a list of what may never
    // change is worth nothing if it can fall behind what is on disk. It did:
    // the prose stopped at 0012 while drizzle/ held 0013, and nothing in the
    // suite read AGENTS.md at all.
    const agents = await readFile(path.join(import.meta.dirname, "..", "AGENTS.md"), "utf8");
    const unlisted = migrationFiles.filter((file) => !agents.includes(file));
    expect(unlisted).toEqual([]);

    expect(migrationFiles[0]).toBe("0000_initial.sql");
    expect(snapshotFiles[0]).toBe("0000_snapshot.json");
    expect(journal).toMatchObject({ version: "7", dialect: "postgresql" });
    expect(journal.entries[0]).toMatchObject({
      idx: 0,
      version: "7",
      tag: "0000_initial",
      breakpoints: true,
    });

    // Every migration is numbered in order, appears once, and carries the
    // snapshot drizzle-kit needs to work out the next one.
    expect(journal.entries.map((entry) => entry.idx)).toEqual(
      journal.entries.map((_, index) => index),
    );
    expect(migrationFiles).toHaveLength(journal.entries.length);
    expect(snapshotFiles).toHaveLength(journal.entries.length);
    journal.entries.forEach((entry, index) => {
      expect(migrationFiles[index]).toBe(`${entry.tag}.sql`);
      expect(snapshotFiles[index]).toBe(`${String(index).padStart(4, "0")}_snapshot.json`);
    });
  });

  it("models the current schema directly", async () => {
    const sql = await readFile(path.join(migrationDirectory, "0000_initial.sql"), "utf8");
    const baselineSnapshot = JSON.parse(
      await readFile(path.join(metadataDirectory, "0000_snapshot.json"), "utf8"),
    ) as {
      prevId: string;
      tables: Record<
        string,
        {
          columns: Record<string, { notNull: boolean; type: string }>;
          indexes: Record<string, unknown>;
        }
      >;
    };

    expect(sql).toContain('CREATE TABLE "idempotency_record"');
    expect(sql).toContain('"request_hash" text NOT NULL');
    expect(sql).toContain('CREATE TABLE "auth_mcp_signing_key"');
    expect(sql).toContain(
      'CONSTRAINT "auth_account_provider_account_unique" UNIQUE("provider_id","account_id")',
    );
    expect(sql).toContain(
      'CREATE INDEX "transaction_external_id_idx" ON "ledger_transaction" USING btree ("user_id","external_id")',
    );
    expect(sql).toContain('CONSTRAINT "ledger_transaction_shape_check" CHECK');
    // Postings are append-only, so one account can carry several generations
    // for the same transaction and a conversion touches the exchange account in
    // two currencies. A uniqueness rule there would block both.
    expect(sql).not.toContain('CREATE UNIQUE INDEX "posting_transaction_account_unique"');
    expect(sql).toContain('CREATE INDEX "posting_transaction_idx"');
    expect(sql).toContain('CREATE TYPE "public"."system_account_kind"');
    expect(sql).toContain('"system_kind" "system_account_kind"');
    expect(sql).toContain('CONSTRAINT "idempotency_record_request_hash_check" CHECK');
    expect(sql).toContain(
      'CONSTRAINT "ledger_transaction_destination_account_owner_fk" FOREIGN KEY ("user_id","destination_account_id")',
    );
    expect(sql).toContain(
      'CONSTRAINT "posting_transaction_owner_fk" FOREIGN KEY ("user_id","transaction_id")',
    );
    expect(sql).toContain(
      'CONSTRAINT "staged_transaction_import_batch_owner_fk" FOREIGN KEY ("user_id","import_batch_id")',
    );
    expect(sql).toContain("'crypto_wallet'");
    expect(sql).not.toContain("'debit_card'");
    expect(sql).toContain('"payee" text NOT NULL');
    expect(sql).toContain('"description" text');
    expect(sql).toContain("numeric(44, 18)");
    expect(sql).not.toMatch(/\bALTER TABLE\b[\s\S]*?\bADD COLUMN\b/i);
    expect(sql).not.toMatch(/^UPDATE\s/imu);
    expect(baselineSnapshot.prevId).toBe("00000000-0000-0000-0000-000000000000");
    expect(Object.keys(baselineSnapshot.tables)).toHaveLength(17);
    expect(
      baselineSnapshot.tables["public.idempotency_record"]?.columns.request_hash,
    ).toMatchObject({ notNull: true, type: "text" });
    expect(
      baselineSnapshot.tables["public.ledger_transaction"]?.indexes.transaction_external_id_idx,
    ).toBeDefined();
  });

  /**
   * Splits are added by giving the counter-account side more rows, never by
   * rewriting the rows already there. That is what makes upgrading a ledger
   * that has years of entries in it a schema change and not a data migration,
   * so it is asserted rather than described: every existing posting keeps a
   * null leg, every existing transaction keeps a zero leg count, and every
   * report reads the same numbers the moment the upgrade finishes.
   */
  it("adds split legs without touching a single existing row", async () => {
    const sql = await readFile(
      path.join(migrationDirectory, "0005_split_transaction_legs.sql"),
      "utf8",
    );

    expect(sql).toContain('CREATE TABLE "transaction_leg"');
    expect(sql).toContain('ALTER TABLE "posting" ADD COLUMN "leg_id" uuid;');
    expect(sql).toContain(
      'ALTER TABLE "ledger_transaction" ADD COLUMN "leg_count" smallint DEFAULT 0 NOT NULL;',
    );
    expect(sql).toContain(
      'ADD CONSTRAINT "posting_leg_owner_fk" FOREIGN KEY ("user_id","transaction_id","leg_id")',
    );

    // No backfill, no rewrite, nothing removed. A DROP or a DML statement here
    // would mean the upgrade changes what a ledger says about the past.
    for (const forbidden of [/\bDROP\b/i, /^\s*UPDATE\s/im, /^\s*DELETE\s/im, /^\s*INSERT\s/im]) {
      expect(sql, forbidden.source).not.toMatch(forbidden);
    }
    // A NOT NULL column with no default would rewrite the whole table.
    expect(sql).not.toMatch(/ADD COLUMN(?!.*DEFAULT).*NOT NULL/i);
  });

  /**
   * 0022 is the same shape as 0007 and 0008 — five tables the rest of the
   * product does not read yet — which is precisely when a migration slips
   * through unasserted. It is also one of the four on disk that have not
   * shipped, 0022 to 0025, so its assertions are among the few here that can
   * still change what a migration says rather than merely describe it.
   */
  it("adds the billing tables as pure additions, and cascades all but one", async () => {
    const sql = await readFile(path.join(migrationDirectory, "0022_plans_and_billing.sql"), "utf8");
    for (const forbidden of [
      /\bDROP\b/i,
      /^\s*UPDATE\s/im,
      /^\s*DELETE\s/im,
      /^\s*INSERT\s/im,
      /\bALTER COLUMN\b/i,
    ]) {
      expect(sql, forbidden.source).not.toMatch(forbidden);
    }
    // No column is added to a table that already exists, so nothing this
    // migration does can rewrite a row of somebody's ledger.
    expect(sql).not.toMatch(/ADD COLUMN/i);

    for (const table of [
      "billing_customer",
      "billing_subscription",
      "billing_override",
      "billing_operation",
      "billing_webhook_event",
    ]) {
      expect(sql, table).toContain(`CREATE TABLE "${table}"`);
    }

    // Four of the five carry somebody's data and cascade from auth_user, which
    // is what makes deleting an account one delete of one row.
    const cascades = [
      ...sql.matchAll(/ALTER TABLE "(billing_\w+)" ADD CONSTRAINT[^;]*ON DELETE cascade/g),
    ]
      .map((match) => match[1])
      .sort();
    expect(cascades).toEqual([
      "billing_customer",
      "billing_operation",
      "billing_override",
      "billing_subscription",
    ]);
    // The fifth deliberately does not: it records which Stripe deliveries have
    // been answered, which is the deployment's fact rather than any person's,
    // and cascading it would let a retry be handled twice after an account goes.
    expect(sql).not.toMatch(/ALTER TABLE "billing_webhook_event" ADD CONSTRAINT/);
    // One index, and it is the one the reconciliation sweep reads by: staleness,
    // ordered by staleness, fifty at a time. Without it that query scans the
    // whole table and sorts it every tick, whether or not anything is due.
    expect(sql).toContain(
      'CREATE INDEX "billing_subscription_synced_at_idx" ON "billing_subscription"',
    );
    // And none on the delivery log, which is read by primary key alone. An
    // earlier draft indexed its `created_at` for a retention sweep that was
    // never written, so the index had no reader and cost a write on the webhook
    // hot path for nothing.
    expect(sql).not.toContain('ON "billing_webhook_event"');
  });

  /**
   * 0007 and 0008 add tables nothing else reads yet, which is exactly when a
   * migration slips through unasserted. Both are pure additions; neither may
   * grow a backfill later.
   */
  it("adds the shared rate limit and the setup token as pure additions", async () => {
    for (const name of ["0007_shared_rate_limit", "0008_owner_setup_token"]) {
      const sql = await readFile(path.join(migrationDirectory, `${name}.sql`), "utf8");
      for (const forbidden of [
        /\bDROP\b/i,
        /^\s*UPDATE\s/im,
        /^\s*DELETE\s/im,
        /^\s*INSERT\s/im,
        /\bALTER COLUMN\b/i,
      ]) {
        expect(sql, `${name}: ${forbidden.source}`).not.toMatch(forbidden);
      }
    }

    const rateLimit = await readFile(
      path.join(migrationDirectory, "0007_shared_rate_limit.sql"),
      "utf8",
    );
    // The whole point of the table: one row per key across every replica, so
    // the counter is shared rather than per-process.
    expect(rateLimit).toContain('CREATE TABLE "auth_rate_limit"');
    expect(rateLimit).toContain(
      'CREATE UNIQUE INDEX "auth_rate_limit_key_unique" ON "auth_rate_limit" USING btree ("key")',
    );
    // Sweeping expired counters needs the timestamp indexed, or the sweep is a
    // full scan on the one table every request writes to.
    expect(rateLimit).toContain(
      'CREATE INDEX "auth_rate_limit_last_request_idx" ON "auth_rate_limit" USING btree ("last_request")',
    );

    const setupToken = await readFile(
      path.join(migrationDirectory, "0008_owner_setup_token.sql"),
      "utf8",
    );
    expect(setupToken).toContain('CREATE TABLE "auth_owner_setup_token"');
    expect(setupToken).toContain('"token" text NOT NULL');
  });

  /**
   * Reminders arrive as a new table plus one column on recurrences. The column
   * is the part that can go wrong: a NOT NULL added to a table with rows in it
   * needs a default, and every existing recurrence has to keep meaning "do not
   * email me" rather than suddenly opting in.
   */
  it("adds notifications without opting an existing recurrence in", async () => {
    const sql = await readFile(
      path.join(migrationDirectory, "0009_scheduled_notifications.sql"),
      "utf8",
    );

    expect(sql).toContain('CREATE TABLE "template_notification"');
    expect(sql).toContain(
      'ALTER TABLE "recurrence" ADD COLUMN "notify_on_create" boolean DEFAULT false NOT NULL;',
    );
    // A default of true would start emailing about every rule already in the
    // ledger the moment the upgrade finished.
    expect(sql).not.toMatch(/notify_on_create.*DEFAULT true/i);
    // At most one reminder per template, enforced by the database rather than
    // by the code that writes it.
    expect(sql).toContain(
      'CONSTRAINT "template_notification_template_id_unique" UNIQUE("template_id")',
    );
    // The scheduler's due query leads with the date, because it has to find
    // work across every ledger before it can know whose it is.
    expect(sql).toContain(
      'CREATE INDEX "template_notification_due_idx" ON "template_notification" USING btree ("next_notification_date","user_id","id")',
    );
    // A reminder goes when its template goes; an orphan would be a mail about
    // a template that no longer exists.
    expect(sql).toMatch(
      /template_notification_template_id_transaction_template_id_fk[\s\S]*?ON DELETE cascade/,
    );
    // The time of day is a wall clock, so it is checked as one.
    expect(sql).toContain(
      `CHECK ("template_notification"."notify_at" ~ '^([01][0-9]|2[0-3]):[0-5][0-9]$')`,
    );

    for (const forbidden of [/\bDROP\b/i, /^\s*UPDATE\s/im, /^\s*DELETE\s/im, /^\s*INSERT\s/im]) {
      expect(sql, forbidden.source).not.toMatch(forbidden);
    }
    // Every added column carries a default, so no existing row is rewritten.
    expect(sql).not.toMatch(/ADD COLUMN(?!.*DEFAULT).*NOT NULL/i);
  });

  /**
   * 0024 has not shipped, so it can still be regenerated, and a regeneration is
   * where this goes wrong without anybody meaning it to. `DEFAULT false` would
   * make every account on every existing ledger inactive, and on the first
   * downgrade after the upgrade the ordering would have nothing to stand in
   * for; a backfill `UPDATE` would rewrite every account row on the way in.
   * The column's whole safety on an existing ledger is that it arrives true
   * and costs no rewrite, so that is asserted rather than described.
   */
  it("adds the active flag without rewriting a row", async () => {
    const sql = await readFile(path.join(migrationDirectory, "0024_active_accounts.sql"), "utf8");
    // The statements, not the prose above them: the header comment names
    // ADD COLUMN itself, and a check that counted it would be counting words.
    const statements = sql
      .split("\n")
      .filter((line) => !line.trimStart().startsWith("--"))
      .join("\n");

    expect(statements).toMatch(
      /ALTER TABLE "ledger_account" ADD COLUMN "active" boolean DEFAULT true NOT NULL/,
    );
    expect(statements.match(/ADD COLUMN/gi)).toHaveLength(1);
    // A constant default, so the add is metadata-only. A volatile one would
    // rewrite the table.
    expect(statements).not.toMatch(/DEFAULT\s+[a-z_]+\s*\(/i);
    for (const forbidden of [
      /^\s*UPDATE\s/im,
      /^\s*DELETE\s/im,
      /^\s*INSERT\s/im,
      /\bDROP\b/i,
      /\bALTER COLUMN\b/i,
    ]) {
      expect(statements, forbidden.source).not.toMatch(forbidden);
    }
  });

  /**
   * `cancel_at` is its own migration and not a column folded into the
   * unreleased 0022, which is where it started.
   *
   * Drizzle's migrator runs a file only where the recorded timestamp is older
   * than the folder's — `pg-core/dialect.js` — and never looks at the hash. So
   * a database that has already run 0022 records a regenerated one as done,
   * migrates clean, and then fails at the first billing read with `column
   * "cancel_at" does not exist`, with nothing said at startup. That is not
   * hypothetical: it happened to this branch's browser tier, which had all of
   * 0000 to 0024 recorded and `billing_subscription` without the column.
   *
   * Both halves are asserted, because either one alone passes while the trap is
   * back: the column is here, and it is not there.
   */
  it("adds cancel_at as its own migration, not a fold into 0022", async () => {
    const folded = await readFile(
      path.join(migrationDirectory, "0022_plans_and_billing.sql"),
      "utf8",
    );
    expect(folded).toContain('"cancel_at_period_end" boolean');
    expect(folded).not.toMatch(/"cancel_at"\s/);

    const sql = await readFile(
      path.join(migrationDirectory, "0025_subscription_cancel_at.sql"),
      "utf8",
    );
    const statements = sql
      .split("\n")
      .filter((line) => !line.trimStart().startsWith("--"))
      .join("\n");

    expect(statements).toMatch(
      /ALTER TABLE "billing_subscription" ADD COLUMN "cancel_at" timestamp with time zone;/,
    );
    expect(statements.match(/ADD COLUMN/gi)).toHaveLength(1);
    // Nullable and undefaulted, so PostgreSQL fills no row and Citus has a
    // reference table to propagate rather than a rewrite to coordinate.
    expect(statements).not.toMatch(/cancel_at.*(NOT NULL|DEFAULT)/i);
    for (const forbidden of [
      /^\s*UPDATE\s/im,
      /^\s*DELETE\s/im,
      /^\s*INSERT\s/im,
      /\bDROP\b/i,
      /\bALTER COLUMN\b/i,
    ]) {
      expect(statements, forbidden.source).not.toMatch(forbidden);
    }
  });

  /**
   * A 0.2.2 replica goes on reading and writing the old three OAuth tables
   * while a rollout moves, so 0028 may add to them and take nothing away: no
   * column, no row, no rename. And a table it creates has to be handed to Citus
   * by it, because 0023 will never run again.
   */
  it("adds the new OAuth tables beside the ones the last release reads", async () => {
    const sql = await readFile(
      path.join(migrationDirectory, "0028_oauth_provider_tables.sql"),
      "utf8",
    );
    const statements = sql
      .split("\n")
      .filter((line) => !line.trimStart().startsWith("--"))
      .join("\n");
    const created = [...statements.matchAll(/CREATE TABLE "([a-z_]+)"/g)].map((match) => match[1]);

    expect(created.sort()).toEqual([
      "auth_agent_access",
      "auth_agent_client",
      "auth_agent_consent",
      "auth_agent_refresh",
    ]);
    expect(statements).not.toMatch(/\bDROP\b|\bRENAME\b|\bDELETE FROM\b|\bTRUNCATE\b/i);
    expect(statements.match(/ADD COLUMN[^;]*/gi)).toEqual([
      `ADD COLUMN "adopted_at" timestamp with time zone`,
      `ADD COLUMN "adopted_at" timestamp with time zone`,
    ]);
    const replicated = [...statements.matchAll(/create_reference_table\('([a-z_]+)'/g)];
    expect(replicated.map((match) => match[1]).sort()).toEqual(created);
  });

  /**
   * PostgreSQL refuses to use an enum's new value in the transaction that adds
   * it, and every pending file runs in one. So a statement here, or in a later
   * file, that writes the value would stop an upgrade that starts below it. The
   * values another enum is created with are not that one's.
   */
  it.each([
    ["statement", "0029_statement_import_kind.sql", "import_batch_kind"],
    ["http", "0031_http_actor_source.sql", "actor_source"],
  ])("adds the value %s and writes nothing with it", async (value, file, type) => {
    const files = (await readdir(migrationDirectory)).filter((name) => name.endsWith(".sql"));
    const using = [];
    for (const name of files) {
      const statements = (await readFile(path.join(migrationDirectory, name), "utf8"))
        .split("\n")
        .filter((line) => !/^\s*(--|CREATE TYPE )/.test(line))
        .join("\n");
      if (statements.includes(`'${value}'`)) using.push([name, statements.trim()]);
    }
    expect(using).toEqual([[file, `ALTER TYPE "public"."${type}" ADD VALUE '${value}';`]]);
  });

  /**
   * A 0.2.2 replica runs beside this while a rollout moves, so 0030 may only
   * add. It has to distribute its own table, for 0028's reason, and before the
   * foreign key: a plain table holding one cannot be distributed at all.
   */
  it("adds proposed changes as one new table, and distributes it itself", async () => {
    const sql = await readFile(path.join(migrationDirectory, "0030_change_proposals.sql"), "utf8");
    const statements = sql
      .split("\n")
      .filter((line) => !line.trimStart().startsWith("--"))
      .join("\n");

    expect([...statements.matchAll(/CREATE TABLE "([a-z_]+)"/g)].map((match) => match[1])).toEqual([
      "change_proposal",
    ]);
    const altered = [...statements.matchAll(/ALTER TABLE "?([a-z_]+)"?/gi)].map(
      (match) => match[1],
    );
    expect(new Set(altered)).toEqual(new Set(["change_proposal"]));
    expect(statements).not.toMatch(/\bDROP (?!constraint change_proposal_pkey)\b/i);
    expect(statements).not.toMatch(/\bRENAME\b|\bDELETE FROM\b|\bTRUNCATE\b|\bUPDATE "/i);
    expect(
      statements.indexOf("create_distributed_table('change_proposal', 'user_id'"),
    ).toBeLessThan(statements.indexOf(`ADD CONSTRAINT "change_proposal_user_id_auth_user_id_fk"`));
    expect(statements).toContain("ON DELETE cascade");
  });

  /**
   * Links, tags, saved filters and reconciliations only add: columns with no
   * default or a constant one, which rewrite no row and which a 0.2.2 replica
   * writes entries without, and new tables, each distributed in its own file as
   * `0030`'s is.
   */
  it.each([
    ["0036_entry_links.sql", [], [`"ledger_transaction" ADD COLUMN "links" text[]`]],
    [
      "0037_tags.sql",
      ["tag"],
      [
        `"transaction_leg" ADD COLUMN "tag_ids" uuid[]`,
        `"ledger_transaction" ADD COLUMN "tag_ids" uuid[]`,
      ],
    ],
    ["0038_saved_filters.sql", ["saved_filter"], []],
    [
      "0039_reconciliation.sql",
      ["reconciliation_entry", "reconciliation", "statement_balance"],
      [`"ledger_transaction" ADD COLUMN "adjustment" boolean DEFAULT false NOT NULL`],
    ],
    ["0040_repeating_funds.sql", [], [`"budget_plan" ADD COLUMN "target_repeat_months" smallint`]],
    ["0042_month_start.sql", ["month_start"], []],
  ])("adds what %s adds and rewrites nothing", async (file, tables, columns) => {
    const statements = (await readFile(path.join(migrationDirectory, file), "utf8"))
      .split("\n")
      .filter((line) => !line.trimStart().startsWith("--"))
      .join("\n");

    expect([...statements.matchAll(/CREATE TABLE "([a-z_]+)"/g)].map((match) => match[1])).toEqual(
      tables,
    );
    expect(
      [...statements.matchAll(/ALTER TABLE ("[a-z_]+" ADD COLUMN [^;]*);/g)].map(
        (match) => match[1],
      ),
    ).toEqual(columns);
    expect(statements).not.toMatch(/\bDROP\b(?! constraint (tag|saved_filter)_pkey)/i);
    expect(statements).not.toMatch(/\bRENAME\b|\bDELETE FROM\b|\bTRUNCATE\b|\bUPDATE "/i);
    for (const table of tables) {
      expect(statements).toContain(
        `create_distributed_table('${table}', 'user_id', colocate_with => 'user_preferences')`,
      );
      expect(statements.indexOf(`create_distributed_table('${table}'`)).toBeLessThan(
        statements.indexOf(`ADD CONSTRAINT "${table}_user_id_auth_user_id_fk"`),
      );
      expect(statements).toContain("ON DELETE cascade");
    }
    // On a table that has rows already, only one that is partial on a column
    // empty when it runs, or building it would read the ledger.
    for (const [index, table] of statements.matchAll(
      /CREATE (?:UNIQUE )?INDEX "\w+" ON "(\w+)"[^;]*/g,
    )) {
      if (!tables.includes(table!)) expect(index).toMatch(/WHERE "\w+"\."tag_ids" is not null$/);
    }
  });

  /**
   * A 0.2.2 replica deletes an account, or a person, without having heard of the
   * three tables `0039` adds, so a key of theirs that does not cascade would
   * refuse it. And nothing in the file may name the enum value it adds:
   * PostgreSQL will not use one in the transaction that added it.
   */
  it("lets a server that has not heard of reconciliations delete what they name", async () => {
    const statements = (
      await readFile(path.join(migrationDirectory, "0039_reconciliation.sql"), "utf8")
    )
      .split("\n")
      .filter((line) => !line.trimStart().startsWith("--"));

    const keys = statements.filter((line) => line.includes("FOREIGN KEY"));
    expect(keys).toHaveLength(8);
    for (const key of keys) expect(key).toContain("ON DELETE cascade");
    expect(statements.filter((line) => line.includes("'adjustment'"))).toEqual([
      expect.stringContaining(`ALTER TYPE "public"."system_account_kind" ADD VALUE 'adjustment';`),
    ]);
  });

  /**
   * `0041` replaces a check on the legs and adds two, over every split anybody
   * has. Added whole they would read all of them with reads and writes held back,
   * so they are not. And each names its columns bare, because Citus adds a check
   * to every shard, where no table has this one's name.
   */
  it("lets a part of a split name an account without reading the parts there are", async () => {
    const statements = (
      await readFile(path.join(migrationDirectory, "0041_split_parts_in_accounts.sql"), "utf8")
    )
      .split("\n")
      .filter((line) => !line.trimStart().startsWith("--"))
      .join("\n");

    const added = [...statements.matchAll(/ALTER TABLE "(\w+)" ADD COLUMN ("\w+" [^;]*);/g)];
    expect(added.map(([, table, column]) => [table, column])).toEqual([
      ["ledger_account", `"interest_rate" numeric(9, 6)`],
      ["ledger_account", `"loan_payment" numeric(44, 18)`],
      ["ledger_account", `"loan_payment_extras" numeric(44, 18)`],
      ["ledger_account", `"interest_compounding" text DEFAULT 'monthly' NOT NULL`],
      ["transaction_leg", `"account_id" uuid`],
      ["transaction_leg", `"external_id" text`],
    ]);
    const checks = [
      ...statements.matchAll(/ALTER TABLE "(\w+)" ADD CONSTRAINT "\w+" CHECK ([^;]*);/g),
    ];
    expect(checks.map(([, table]) => table).sort()).toEqual([
      "ledger_account",
      "transaction_leg",
      "transaction_leg",
      "transaction_leg",
    ]);
    for (const [, table, check] of checks) {
      expect(check).not.toMatch(/"(ledger_account|transaction_leg)"\./);
      if (table === "transaction_leg") expect(check).toMatch(/ NOT VALID$/);
    }
    expect(statements.match(/\bDROP\b[^;]*/gi)).toEqual([
      `DROP CONSTRAINT "transaction_leg_amount_check"`,
    ]);
    // Every index is over rows that cannot be there yet: columns this adds, and
    // a marker `0039` added in the same upgrade.
    for (const [index] of statements.matchAll(/CREATE (?:UNIQUE )?INDEX[^;]*/g)) {
      expect(index).toMatch(
        /WHERE "\w+"\.("(account_id|external_id)" is not null$|"adjustment" and )/,
      );
    }
    expect(statements).not.toMatch(/\bRENAME\b|\bDELETE FROM\b|\bTRUNCATE\b|\bUPDATE "/i);
  });

  /**
   * 0026 is written and unreleased, so it can still be regenerated, and a
   * regeneration is where its two promises break without anybody meaning
   * them to. The columns are metadata-only: two nullable origins and a kind
   * whose default is a constant, so a ledger with years of entries is not
   * rewritten on the way in. And the indexes are what an import's skip rests
   * on: unique, so two parts or two tabs naming one origin cannot both write
   * it; partial, so the entries typed by hand are not in them; and led by the
   * owner, without which Citus refuses a unique index on a distributed table
   * outright — on the one profile CI cannot run.
   */
  it("adds the import origins without rewriting a row", async () => {
    const sql = await readFile(
      path.join(migrationDirectory, "0026_ledger_file_origins.sql"),
      "utf8",
    );
    const statements = sql
      .split("\n")
      .filter((line) => !line.trimStart().startsWith("--"))
      .join("\n");

    expect(statements).toContain(
      `CREATE TYPE "public"."import_batch_kind" AS ENUM('csv', 'ledger_file');`,
    );
    expect(statements).toMatch(
      /ALTER TABLE "import_batch" ADD COLUMN "kind" "import_batch_kind" DEFAULT 'csv' NOT NULL;/,
    );
    expect(statements).toMatch(/ALTER TABLE "ledger_transaction" ADD COLUMN "import_origin" uuid;/);
    expect(statements).toMatch(/ALTER TABLE "staged_transaction" ADD COLUMN "import_origin" uuid;/);
    expect(statements.match(/ADD COLUMN/gi)).toHaveLength(3);
    // Nullable and undefaulted: every entry that exists keeps meaning "written
    // here", which is what a null origin says.
    expect(statements).not.toMatch(/import_origin" uuid[^;]*(NOT NULL|DEFAULT)/i);
    // A constant default, so the add is metadata-only. A volatile one would
    // rewrite the table.
    expect(statements).not.toMatch(/DEFAULT\s+[a-z_]+\s*\(/i);

    const indexes = [...statements.matchAll(/CREATE UNIQUE INDEX "(\w+)" ON "(\w+)"[^;]*;/g)];
    expect(indexes.map((match) => [match[1], match[2]])).toEqual([
      ["staged_user_import_origin_unique", "staged_transaction"],
      ["transaction_user_import_origin_unique", "ledger_transaction"],
    ]);
    for (const [definition] of indexes) {
      expect(definition, "led by the distribution column").toMatch(
        /USING btree \("user_id","import_origin"\)/,
      );
      expect(definition, "partial on the origin").toMatch(
        /WHERE "\w+"\."import_origin" is not null/,
      );
    }
    // Only while the row waits: a discarded row is no decision about the
    // entry, and a committed one has handed its origin to the entry's index.
    expect(indexes[0]![0]).toMatch(/and "staged_transaction"\."status" = 'staged';$/);
    expect(indexes[1]![0]).not.toMatch(/status/);

    // A table here would land on a cluster's coordinator as a local table,
    // which `0023` would never distribute (database.md 1.6), and nothing here
    // may reach for Citus itself: that is `0023`'s alone, behind its gate.
    expect(statements).not.toMatch(/CREATE TABLE/i);
    expect(statements).not.toMatch(/citus|pg_dist|create_distributed_table/i);
    // The migrator runs every pending file in one transaction, which
    // `CONCURRENTLY` refuses to run inside.
    expect(statements).not.toMatch(/CONCURRENTLY/i);
    for (const forbidden of [
      /^\s*UPDATE\s/im,
      /^\s*DELETE\s/im,
      /^\s*INSERT\s/im,
      /\bDROP\b/i,
      /\bALTER COLUMN\b/i,
    ]) {
      expect(statements, forbidden.source).not.toMatch(forbidden);
    }
  });

  /**
   * The theme column, and the promise the upgrade notes make about it to
   * operators: that it is metadata-only, so no table is rewritten and nobody
   * waits. That holds only while the default is a constant and the column is
   * added rather than backfilled — a NOT NULL add with a constant default is
   * filled by PostgreSQL without touching a row, and an UPDATE afterward would
   * quietly take that away on a large table.
   */
  it("adds the theme without rewriting a row", async () => {
    const sql = await readFile(path.join(migrationDirectory, "0011_user_theme.sql"), "utf8");

    expect(sql).toMatch(/CREATE TYPE "public"\."user_theme" AS ENUM\('system', 'light', 'dark'\)/);
    // `system` first is not cosmetic: it is the default, and it means "follow
    // the machine", which is the only honest thing to fill an existing row with.
    expect(sql).toMatch(/ADD COLUMN "theme" "user_theme" DEFAULT 'system' NOT NULL/);
    // A constant default, so the add is metadata-only. A volatile one would
    // rewrite the table.
    expect(sql).not.toMatch(/DEFAULT\s+[a-z_]+\s*\(/i);
    for (const forbidden of [/^\s*UPDATE\s/im, /^\s*DELETE\s/im, /\bDROP\b/i]) {
      expect(sql, forbidden.source).not.toMatch(forbidden);
    }
  });

  /**
   * The one migration here that removes something. It drops four indexes whose
   * leading column is already the leading column of a unique constraint on the
   * same table, so nothing loses a plan. Dropping anything else — a column, a
   * constraint, a table — would be data or a rule going away.
   */
  it("drops only indexes another index already covers", async () => {
    const sql = await readFile(
      path.join(migrationDirectory, "0010_drop_covered_user_indexes.sql"),
      "utf8",
    );

    const dropped = [...sql.matchAll(/DROP INDEX IF EXISTS "([^"]+)"/g)].map((match) => match[1]);
    expect(dropped).toEqual([
      "category_user_idx",
      "ledger_account_user_idx",
      "recurrence_user_idx",
      "transaction_template_user_idx",
    ]);
    // IF EXISTS, so a database restored from a dump that never had them still
    // runs the migration rather than stopping the upgrade.
    expect([...sql.matchAll(/DROP INDEX/g)]).toHaveLength(dropped.length);
    for (const forbidden of [
      /DROP\s+(TABLE|COLUMN|CONSTRAINT|TYPE|VIEW)/i,
      /^\s*UPDATE\s/im,
      /^\s*DELETE\s/im,
      /\bALTER COLUMN\b/i,
    ]) {
      expect(sql, forbidden.source).not.toMatch(forbidden);
    }
  });

  /**
   * The same promise for recurrences, and one more besides. Adding a value to
   * an existing enum is the only statement in either migration that touches a
   * type the running application already reads, and PostgreSQL will not let it
   * share a transaction with anything that then uses the new value. Nothing
   * here does, but nothing declared that either, so it is asserted.
   */
  it("adds recurrences without touching a single existing row", async () => {
    const sql = await readFile(
      path.join(migrationDirectory, "0006_recurring_transactions.sql"),
      "utf8",
    );

    expect(sql).toContain('CREATE TABLE "recurrence"');
    expect(sql).toContain(`ALTER TYPE "public"."actor_source" ADD VALUE 'schedule';`);
    expect(sql).toContain('ALTER TABLE "staged_transaction" ADD COLUMN "recurrence_id" uuid;');
    expect(sql).toContain('ALTER TABLE "staged_transaction" ADD COLUMN "occurrence_date" date;');

    // The index that makes proposing an occurrence twice impossible. Partial on
    // recurrence_id and deliberately NOT qualified by status, so a row somebody
    // discarded still holds its place.
    expect(sql).toContain(
      'CREATE UNIQUE INDEX "staged_recurrence_occurrence_unique" ON "staged_transaction" USING btree ("user_id","recurrence_id","occurrence_date") WHERE "staged_transaction"."recurrence_id" is not null',
    );
    expect(sql).not.toMatch(/staged_recurrence_occurrence_unique[\s\S]*?WHERE[^;]*status/i);

    for (const forbidden of [/\bDROP\b/i, /^\s*UPDATE\s/im, /^\s*DELETE\s/im, /^\s*INSERT\s/im]) {
      expect(sql, forbidden.source).not.toMatch(forbidden);
    }
    // Both new columns are nullable, so every staged row that already exists
    // keeps meaning what it meant.
    expect(sql).not.toMatch(/ADD COLUMN(?!.*DEFAULT).*NOT NULL/i);
    // The new enum value must not be used in the same migration that adds it.
    const afterEnum = sql.slice(sql.indexOf("ADD VALUE 'schedule'"));
    expect(afterEnum).not.toMatch(/'schedule'::/);
  });
});

/**
 * `0023` is the one migration that decides for itself whether to do anything.
 *
 * Its two gates are load-bearing in different directions. The first keeps it
 * harmless on the `single` and `vps` profiles, which have no Citus and for which
 * every statement in the file is meaningless or destructive. The second keeps it
 * harmless on a second run — `docs/citus-runbook.md` tells an operator to feed
 * this file to psql by hand, which is the supported way to move an existing
 * database onto a cluster, and without that gate a second run fails on the first
 * statement whose work is already done.
 *
 * Neither can be exercised here: CI has no Citus. So this holds the structure
 * rather than the behavior, which is worth saying out loud — a gate deleted
 * from the file is caught, a gate that stops working is not.
 */
describe("the Citus migration decides whether to run", () => {
  const sql = readFileSync(
    new URL("../drizzle/0023_citus_distribution.sql", import.meta.url),
    "utf8",
  );

  it("does nothing without the extension", () => {
    expect(sql).toMatch(
      /IF NOT EXISTS \(SELECT 1 FROM pg_extension WHERE extname = 'citus'\) THEN\s+RETURN;/,
    );
  });

  it("does nothing on a ledger that is already distributed", () => {
    expect(sql).toMatch(/IF EXISTS \(SELECT 1 FROM pg_dist_partition\) THEN/);
    // And says so, rather than returning in silence: an operator who ran it by
    // hand needs to know the difference between "done already" and "did nothing
    // because the gate above stopped it".
    expect(sql).toContain("RAISE NOTICE");
  });

  it("runs both gates before any statement that changes anything", () => {
    const firstChange = sql.search(/^\s*execute '/m);
    expect(firstChange).toBeGreaterThan(-1);
    expect(sql.indexOf("pg_extension")).toBeLessThan(firstChange);
    expect(sql.indexOf("pg_dist_partition")).toBeLessThan(firstChange);
  });
});

/**
 * The runbook's way onto a cluster feeds `0023` to a database that has every
 * migration since. `0023` drops keys that later foreign keys lean on, and stops
 * at the first one something still does, so the page has to take each of those
 * off first and put it back last. CI has no cluster to try it on.
 */
describe("moving an existing database onto a cluster", () => {
  const drizzle = new URL("../drizzle/", import.meta.url);
  const distribution = readFileSync(new URL("0023_citus_distribution.sql", drizzle), "utf8");
  const replaced = new Set(
    [...distribution.matchAll(/alter table (\w+) drop constraint \w+_(?:pkey|unique)'/g)].map(
      (match) => match[1]!,
    ),
  );
  const leaning = readdirSync(drizzle)
    .filter((file) => /^\d{4}_.*\.sql$/.test(file) && file > "0024")
    .flatMap((file) =>
      [
        ...readFileSync(new URL(file, drizzle), "utf8").matchAll(
          /ALTER TABLE "(\w+)" ADD CONSTRAINT "(\w+)" FOREIGN KEY .*?REFERENCES "public"\."(\w+)"/g,
        ),
      ].map((match) => ({ file, table: match[1]!, key: match[2]!, onto: match[3]! })),
    )
    .filter(({ onto }) => replaced.has(onto));
  const page = readFileSync(new URL("../docs/citus-runbook.md", import.meta.url), "utf8");
  const byHand = page.slice(page.indexOf("## Moving an existing database onto a cluster"));
  const [before, after] = [
    byHand.slice(0, byHand.indexOf("-f drizzle/0023_citus_distribution.sql")),
    byHand.slice(byHand.indexOf("-f drizzle/0023_citus_distribution.sql")),
  ];

  it("takes off every key a later migration leaned on one of its tables with", () => {
    expect(leaning.length).toBeGreaterThan(4);
    const left = leaning.filter(
      ({ table, key }) => !before.includes(`'${table}'::regclass`) && !before.includes(`'${key}'`),
    );
    expect(left).toEqual([]);
  });

  it("and puts each back from the migration that wrote it", () => {
    const restored = after.slice(after.indexOf("grep -h 'FOREIGN KEY'")).split("|")[0]!;
    expect(leaning.filter(({ file }) => !restored.includes(`drizzle/${file}`))).toEqual([]);
  });
});
