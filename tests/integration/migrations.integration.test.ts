import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { Client as PgClient } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { closeDb } from "../../src/server/db/client.js";
import { runMigrations } from "../../src/server/db/migrate.js";

const connection = process.env.TEST_DATABASE_URL;
const integration = describe.skipIf(!connection);
const databaseName = `simple_balance_migrations_${process.pid}_${Date.now()}`;
const originalDatabaseUrl = process.env.DATABASE_URL;
// Read rather than written down, so adding a migration does not mean editing a
// number here to match.
const expectedMigrations = String(
  (
    JSON.parse(
      readFileSync(path.resolve(import.meta.dirname, "../../drizzle/meta/_journal.json"), "utf8"),
    ) as { entries: unknown[] }
  ).entries.length,
);
let adminClient: PgClient;
let databaseClient: PgClient;

integration("PostgreSQL migrations", () => {
  beforeAll(async () => {
    adminClient = new PgClient({ connectionString: connection });
    await adminClient.connect();
    await adminClient.query(`create database "${databaseName}"`);

    const databaseUrl = new URL(connection!);
    databaseUrl.pathname = `/${databaseName}`;
    process.env.DATABASE_URL = databaseUrl.toString();
    await runMigrations();

    databaseClient = new PgClient({ connectionString: databaseUrl.toString() });
    await databaseClient.connect();
  });

  afterAll(async () => {
    await databaseClient?.end();
    await closeDb();
    await adminClient?.query(`drop database if exists "${databaseName}"`);
    await adminClient?.end();
    if (originalDatabaseUrl === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = originalDatabaseUrl;
  });

  it("creates the complete current schema from an empty database", async () => {
    const tables = await databaseClient.query<{ tablename: string }>(
      `select tablename
         from pg_tables
        where schemaname = 'public'
        order by tablename`,
    );

    expect(tables.rows.map(({ tablename }) => tablename)).toEqual([
      "audit_event",
      "auth_account",
      "auth_agent_access",
      "auth_agent_client",
      "auth_agent_consent",
      "auth_agent_refresh",
      "auth_mcp_signing_key",
      "auth_oauth_access_token",
      "auth_oauth_application",
      "auth_oauth_consent",
      "auth_owner_setup_token",
      "auth_rate_limit",
      "auth_session",
      "auth_user",
      "auth_verification",
      "billing_customer",
      "billing_operation",
      "billing_override",
      "billing_subscription",
      "billing_webhook_event",
      "budget_entry",
      "budget_plan",
      "category",
      "category_group",
      "change_proposal",
      "declined_transfer",
      "idempotency_record",
      "import_batch",
      "ledger_account",
      "ledger_transaction",
      "month_start",
      "posting",
      "reconciliation",
      "reconciliation_entry",
      "recurrence",
      "saved_filter",
      "staged_transaction",
      "statement_balance",
      "tag",
      "template_notification",
      "transaction_leg",
      "transaction_template",
      "user_preferences",
    ]);

    const columns = await databaseClient.query<{
      table_name: string;
      column_name: string;
      data_type: string;
      is_nullable: "YES" | "NO";
      numeric_precision: number | null;
      numeric_scale: number | null;
    }>(
      `select table_name,
              column_name,
              data_type,
              is_nullable,
              numeric_precision,
              numeric_scale
         from information_schema.columns
        where table_schema = 'public'
          and (
            (table_name = 'idempotency_record' and column_name = 'request_hash')
            or
            (table_name = 'posting' and column_name = 'amount')
          )
        order by table_name, column_name`,
    );

    expect(columns.rows).toEqual([
      {
        table_name: "idempotency_record",
        column_name: "request_hash",
        data_type: "text",
        is_nullable: "NO",
        numeric_precision: null,
        numeric_scale: null,
      },
      {
        table_name: "posting",
        column_name: "amount",
        data_type: "numeric",
        is_nullable: "NO",
        numeric_precision: 44,
        numeric_scale: 18,
      },
    ]);

    const migrationRows = await databaseClient.query<{ count: string }>(
      `select count(*)::text as count from drizzle.__drizzle_migrations`,
    );
    expect(migrationRows.rows[0]?.count).toBe(expectedMigrations);

    const constraints = await databaseClient.query<{ conname: string }>(
      `select conname
         from pg_constraint
        where conname in (
          'category_version_check',
          'idempotency_record_request_hash_check',
          'import_batch_row_count_check',
          'ledger_account_currency_check',
          'ledger_account_version_check',
          'ledger_transaction_shape_check',
          'ledger_transaction_payee_check',
          'ledger_transaction_description_check',
          'ledger_transaction_version_check',
          'posting_amount_check',
          'posting_currency_check',
          'staged_transaction_status_check',
          'staged_transaction_version_check',
          'user_preferences_default_currency_check'
        )
        order by conname`,
    );
    expect(constraints.rows.map(({ conname }) => conname)).toEqual([
      "category_version_check",
      "idempotency_record_request_hash_check",
      "import_batch_row_count_check",
      "ledger_account_currency_check",
      "ledger_account_version_check",
      "ledger_transaction_description_check",
      "ledger_transaction_payee_check",
      "ledger_transaction_shape_check",
      "ledger_transaction_version_check",
      "posting_amount_check",
      "posting_currency_check",
      "staged_transaction_status_check",
      "staged_transaction_version_check",
      "user_preferences_default_currency_check",
    ]);
  });

  /**
   * A database left by an earlier release takes this one's migrations.
   *
   * Every other case here starts from empty, which is the one shape no real
   * deployment has. `AGENTS.md` says a release upgrades cleanly from the one
   * before it, and the schema half of that promise is this: what a previous
   * release already applied is left alone, and only what is new runs.
   *
   * Built faithfully rather than by deleting a journal row: the tables that
   * migration created would still be there, which is a torn upgrade rather than
   * a previous release, and re-running the migration against its own objects
   * fails on `CREATE TYPE`. So this applies a prefix of the migrations by
   * hand, into a database of its own, recording each one the way the migrator
   * would — the file's SHA-256, which is what it compares against.
   */
  async function upgradesFrom(
    prefix: number,
    scratchLabel: string,
    /**
     * Rows the previous release left behind, written before the upgrade runs,
     * and what must be true of them after it. An empty database proves the
     * migrations apply; it cannot prove they leave somebody's data alone.
     */
    data?: {
      seed: (previous: PgClient) => Promise<void>;
      check: (upgraded: PgClient) => Promise<void>;
    },
  ) {
    const scratch = `${databaseName}_${scratchLabel}`;
    await adminClient.query(`create database "${scratch}"`);
    const previousRelease = new PgClient({
      connectionString: new URL(`/${scratch}`, connection!).toString(),
    });
    await previousRelease.connect();

    try {
      const folder = new URL("../../drizzle/", import.meta.url);
      const journal = JSON.parse(readFileSync(new URL("meta/_journal.json", folder), "utf8")) as {
        entries: { tag: string; when: number }[];
      };
      const upToPrevious = journal.entries.slice(0, prefix);
      expect(upToPrevious.length).toBeGreaterThan(0);
      expect(upToPrevious.length).toBeLessThan(journal.entries.length);

      await previousRelease.query(`create schema if not exists drizzle`);
      await previousRelease.query(
        `create table if not exists drizzle.__drizzle_migrations (
           id serial primary key,
           hash text not null,
           created_at bigint
         )`,
      );
      for (const entry of upToPrevious) {
        const sql = readFileSync(new URL(`${entry.tag}.sql`, folder), "utf8");
        for (const statement of sql.split("--> statement-breakpoint")) {
          if (statement.trim()) await previousRelease.query(statement);
        }
        await previousRelease.query(
          `insert into drizzle.__drizzle_migrations (hash, created_at) values ($1, $2)`,
          [createHash("sha256").update(sql).digest("hex"), entry.when],
        );
      }

      const before = await previousRelease.query<{ count: string }>(
        `select count(*)::text as count from drizzle.__drizzle_migrations`,
      );
      expect(Number(before.rows[0]?.count)).toBe(prefix);
      await data?.seed(previousRelease);

      const restore = process.env.DATABASE_URL;
      process.env.DATABASE_URL = new URL(`/${scratch}`, connection!).toString();
      try {
        await expect(runMigrations()).resolves.not.toThrow();
      } finally {
        process.env.DATABASE_URL = restore;
        await closeDb();
      }

      const after = await previousRelease.query<{ count: string }>(
        `select count(*)::text as count from drizzle.__drizzle_migrations`,
      );
      expect(Number(after.rows[0]?.count)).toBe(journal.entries.length);
      await data?.check(previousRelease);
    } finally {
      await previousRelease.end();
      await adminClient.query(`drop database if exists "${scratch}"`);
    }
  }

  // What a 0.1.6 database actually looks like: 0000 through 0021, the frozen
  // list in AGENTS.md, and nothing after. This is the upgrade a real
  // deployment performs, so it is the one that runs every unreleased
  // migration in one startup. The number moves when a release ships and
  // freezes more of the directory; the guard above fails rather than testing
  // nothing if it is ever left equal to the whole journal.
  //
  // With an account in it, because 0024 is the unreleased migration that
  // touches a table somebody's ledger already fills. It has to arrive active
  // on every existing account — the ordering rule stands in for a choice
  // nobody has made yet only if nobody starts out unchosen.
  it("applies every unreleased migration to a database left by 0.1.6", async () => {
    const owner = "migration-upgrade-owner";
    const accountId = "50000000-0000-4000-8000-000000000001";
    await upgradesFrom(22, "upgrade_shipped", {
      seed: async (previous) => {
        await previous.query(
          `insert into auth_user (id, name, email) values ($1, 'Upgrading', 'upgrading@example.com')`,
          [owner],
        );
        await previous.query(
          `insert into ledger_account (id, user_id, name, type, currency, opening_date)
           values ($1, $2, 'Checking from 0.1.6', 'checking', 'USD', '2026-01-01')`,
          [accountId, owner],
        );
      },
      check: async (upgraded) => {
        const account = await upgraded.query<{ active: boolean; version: number }>(
          `select active, version from ledger_account where id = $1`,
          [accountId],
        );
        expect(account.rows).toEqual([{ active: true, version: 1 }]);
      },
    });
  });

  // What 0.2.0 and 0.2.1 left: 0000 through 0025. 0026 is the migration that
  // touches the two largest tables somebody's ledger fills, so the upgrade is
  // run over an entry, a staged row and the batch it came from, and what has
  // to be true afterward is that none of them changed meaning: an entry and a
  // row written here have no origin, and every batch before the ledger-file
  // import was a CSV.
  it("adds the import origins to a database left by 0.2, leaving every row as it was", async () => {
    const owner = "origin-upgrade-owner";
    const accountId = "50000000-0000-4000-8000-000000000026";
    const entryId = "50000000-0000-4000-8000-000000000126";
    const batchId = "50000000-0000-4000-8000-000000000226";
    const stagedId = "50000000-0000-4000-8000-000000000326";
    await upgradesFrom(26, "upgrade_origins", {
      seed: async (previous) => {
        await previous.query(
          `insert into auth_user (id, name, email) values ($1, 'Upgrading', 'origins@example.com')`,
          [owner],
        );
        await previous.query(
          `insert into ledger_account (id, user_id, name, type, currency, opening_date)
           values ($1, $2, 'Checking from 0.2', 'checking', 'USD', '2026-01-01')`,
          [accountId, owner],
        );
        await previous.query(
          `insert into ledger_transaction
             (id, user_id, type, date, payee, destination_account_id, destination_amount, destination_currency)
           values ($1, $2, 'deposit', '2026-02-01', 'Employer', $3, 10, 'USD')`,
          [entryId, owner, accountId],
        );
        await previous.query(
          `insert into import_batch (id, user_id, file_name, file_hash, delimiter, mapping, row_count)
           values ($1, $2, 'statement.csv', 'hash', ',', '{}', 1)`,
          [batchId, owner],
        );
        await previous.query(
          `insert into staged_transaction (id, user_id, draft, import_batch_id)
           values ($1, $2, '{"payee":"Shop"}', $3)`,
          [stagedId, owner, batchId],
        );
      },
      check: async (upgraded) => {
        const rows = await upgraded.query<{ origin: string | null; kind: string; version: number }>(
          `select (select import_origin from ledger_transaction where id = $1) as origin,
                  (select kind::text from import_batch where id = $2) as kind,
                  (select version from ledger_transaction where id = $1) as version
           union all
           select import_origin, status::text, version from staged_transaction where id = $3`,
          [entryId, batchId, stagedId],
        );
        expect(rows.rows).toEqual([
          { origin: null, kind: "csv", version: 1 },
          { origin: null, kind: "staged", version: 1 },
        ]);
        // The two indexes an import's skip rests on, and what keeps them from
        // costing the entries typed here anything.
        const indexes = await upgraded.query<{ indexname: string; indexdef: string }>(
          `select indexname, indexdef from pg_indexes
            where indexname in ('transaction_user_import_origin_unique', 'staged_user_import_origin_unique')
            order by indexname`,
        );
        expect(indexes.rows.map((row) => row.indexname)).toEqual([
          "staged_user_import_origin_unique",
          "transaction_user_import_origin_unique",
        ]);
        for (const row of indexes.rows) {
          expect(row.indexdef).toMatch(/^CREATE UNIQUE INDEX .* \(user_id, import_origin\) WHERE /);
        }
        // Unique per ledger: the second entry with one origin is refused by
        // the database, whatever the code above it did.
        const origin = "60000000-0000-4000-8000-000000000026";
        const write = (id: string) =>
          upgraded.query(
            `insert into ledger_transaction
               (id, user_id, type, date, payee, destination_account_id, destination_amount, destination_currency, import_origin)
             values ($1, $2, 'deposit', '2026-02-02', 'Moved', $3, 1, 'USD', $4)`,
            [id, owner, accountId, origin],
          );
        await write("50000000-0000-4000-8000-000000000426");
        await expect(write("50000000-0000-4000-8000-000000000526")).rejects.toMatchObject({
          code: "23505",
        });
      },
    });
  });

  /**
   * 0028 copies every agent's grant into the tables Better Auth 1.7 reads, on
   * a database 0.2.2 wrote. An agent holds a JWT naming a row by id and a
   * refresh token, so each has to be found again: the id unchanged, and the
   * token under the hash the server will look it up by.
   */
  it("carries every agent's access over from 0.2.2", async () => {
    const owner = "migration-agents-owner";
    const { hashOauthToken } = await import("../../src/server/oauth-token-hash.js");
    await upgradesFrom(28, "upgrade_agents", {
      seed: async (previous) => {
        await previous.query(
          `insert into auth_user (id, name, email) values ($1, 'Upgrading', 'agents@example.com')`,
          [owner],
        );
        await previous.query(
          `insert into auth_oauth_application
             (id, name, client_id, client_secret, redirect_urls, type, first_authorized_at)
           values
             ('app-1', 'Public', 'public-agent', '', 'http://127.0.0.1:1/cb,my-app:/cb', 'public', '2026-01-02'),
             ('app-2', 'From 0.1.2', 'secret-agent', 'plain-secret', 'https://a.example/cb', 'web', null)`,
        );
        // Live, past its hour but refreshable, never refreshable, and finished.
        await previous.query(
          `insert into auth_oauth_access_token
             (id, access_token, refresh_token, access_token_expires_at, refresh_token_expires_at,
              client_id, user_id, scopes)
           values
             ('live', 'a+/1', 'r-live', now() + interval '1 hour', now() + interval '7 days',
              'public-agent', $1, 'openid offline_access ledger:read'),
             ('hour-old', 'a-2', 'r-hour-old', now() - interval '1 hour', now() + interval '6 days',
              'secret-agent', $1, 'offline_access ledger:write'),
             ('online', 'a-3', 'r-online', now() + interval '1 hour', now() + interval '7 days',
              'public-agent', $1, 'ledger:read'),
             ('finished', 'a-4', 'r-finished', now() - interval '8 days', now() - interval '1 day',
              'public-agent', $1, 'offline_access ledger:read')`,
          [owner],
        );
        await previous.query(
          `insert into auth_oauth_consent
             (id, client_id, user_id, scopes, consent_given, created_at, updated_at)
           values
             ('first', 'public-agent', $1, 'ledger:read', true, '2026-01-02', '2026-01-02'),
             ('second', 'public-agent', $1, 'ledger:read ledger:write', true, '2026-02-02', '2026-02-02'),
             ('refused', 'secret-agent', $1, 'ledger:write', false, '2026-02-02', '2026-02-02')`,
          [owner],
        );
      },
      check: async (upgraded) => {
        const clients = await upgraded.query(
          `select client_id, client_secret, token_endpoint_auth_method as method, redirect_uris,
                  first_authorized_at is not null as authorized
             from auth_agent_client order by id`,
        );
        expect(clients.rows).toEqual([
          {
            client_id: "public-agent",
            client_secret: null,
            method: "none",
            redirect_uris: ["http://127.0.0.1:1/cb", "my-app:/cb"],
            authorized: true,
          },
          {
            client_id: "secret-agent",
            client_secret: hashOauthToken("plain-secret"),
            method: "client_secret_post",
            redirect_uris: ["https://a.example/cb"],
            authorized: false,
          },
        ]);
        const refresh = await upgraded.query(
          `select id, token, legacy_id, scopes from auth_agent_refresh order by id`,
        );
        expect(refresh.rows).toEqual([
          {
            id: "hour-old",
            token: hashOauthToken("r-hour-old"),
            legacy_id: "hour-old",
            scopes: ["offline_access", "ledger:write"],
          },
          {
            id: "live",
            token: hashOauthToken("r-live"),
            legacy_id: "live",
            scopes: ["openid", "offline_access", "ledger:read"],
          },
        ]);
        const access = await upgraded.query(
          `select id, token, refresh_id, user_id from auth_agent_access order by id`,
        );
        expect(access.rows).toEqual([
          { id: "live", token: hashOauthToken("a+/1"), refresh_id: "live", user_id: owner },
          { id: "online", token: hashOauthToken("a-3"), refresh_id: null, user_id: owner },
        ]);
        const consents = await upgraded.query(
          `select id, client_id, scopes, legacy_id from auth_agent_consent`,
        );
        expect(consents.rows).toEqual([
          {
            id: "second",
            client_id: "public-agent",
            scopes: ["ledger:read", "ledger:write"],
            legacy_id: "second",
          },
        ]);
        const waiting = await upgraded.query(
          `select id from auth_oauth_access_token where adopted_at is null
           union all select id from auth_oauth_consent where adopted_at is null`,
        );
        expect(waiting.rows).toEqual([]);
        // The old row is still what a 0.2.2 replica deletes to revoke.
        await upgraded.query(`delete from auth_oauth_access_token where id = 'live'`);
        const gone = await upgraded.query(
          `select id from auth_agent_access where id = 'live'
           union all select id from auth_agent_refresh where id = 'live'`,
        );
        expect(gone.rows).toEqual([]);
      },
    });
  });

  it("runs again where a replica of the release before it locked the tables the other way", async () => {
    const old = new PgClient({
      connectionString: new URL(`/${databaseName}_upgrade_deadlock`, connection!).toString(),
    });
    let request = Promise.resolve();
    await upgradesFrom(28, "upgrade_deadlock", {
      seed: async (previous) => {
        // PostgreSQL ends whichever of the two looks first, so the migration
        // does, and late enough that the request is waiting by then.
        await previous.query(
          `alter database "${databaseName}_upgrade_deadlock" set deadlock_timeout = '3s'`,
        );
        await old.connect();
        await old.query("set deadlock_timeout = '60s'");
        await old.query("begin; lock table ledger_transaction in row exclusive mode");
        request = (async () => {
          // Until the migration has the queue and is waiting for the entries.
          for (let waiting = 0; !waiting;) {
            const locks = await previous.query<{ waiting: number }>(
              `select count(*)::int as waiting from pg_locks
               where not granted and relation = 'ledger_transaction'::regclass`,
            );
            waiting = locks.rows[0]!.waiting;
          }
          await old.query("select count(*) from staged_transaction; commit");
        })();
      },
      check: async () => {
        await expect(request).resolves.toBeUndefined();
        await old.end();
      },
    });
  });

  // The narrower case, kept because it stays honest whatever ships next: a
  // database missing only the newest migration gets exactly that one.
  it("applies only the newest migration to a database missing just it", async () => {
    const journal = JSON.parse(
      readFileSync(new URL("../../drizzle/meta/_journal.json", import.meta.url), "utf8"),
    ) as { entries: unknown[] };
    await upgradesFrom(journal.entries.length - 1, "upgrade_newest");
  });

  it("can rerun startup migrations without changing the schema history", async () => {
    await runMigrations();
    const migrationRows = await databaseClient.query<{ count: string }>(
      `select count(*)::text as count from drizzle.__drizzle_migrations`,
    );
    expect(migrationRows.rows[0]?.count).toBe(expectedMigrations);
  });

  it("enforces ledger shapes, append-only postings, and tenant-owned references", async () => {
    const firstUserId = "migration-constraints-first";
    const secondUserId = "migration-constraints-second";
    const firstAccountId = "10000000-0000-4000-8000-000000000001";
    const secondAccountId = "10000000-0000-4000-8000-000000000002";
    const secondTransactionId = "20000000-0000-4000-8000-000000000001";
    const secondCategoryId = "30000000-0000-4000-8000-000000000001";
    const secondImportBatchId = "40000000-0000-4000-8000-000000000001";

    await databaseClient.query(
      `insert into auth_user (id, name, email)
       values
         ($1, 'First owner', 'migration-constraints-first@example.com'),
         ($2, 'Second owner', 'migration-constraints-second@example.com')`,
      [firstUserId, secondUserId],
    );
    await databaseClient.query(
      `insert into ledger_account
         (id, user_id, name, type, currency, opening_date)
       values
         ($1, $3, 'First checking', 'checking', 'USD', '2026-01-01'),
         ($2, $4, 'Crypto wallet', 'crypto_wallet', 'USDT', '2026-01-01')`,
      [firstAccountId, secondAccountId, firstUserId, secondUserId],
    );
    await databaseClient.query(
      `insert into category (id, user_id, name, kind)
       values ($1, $2, 'Second income', 'income')`,
      [secondCategoryId, secondUserId],
    );
    await databaseClient.query(
      `insert into import_batch
         (id, user_id, file_name, file_hash, delimiter, mapping, row_count)
       values ($1, $2, 'second.csv', 'second-hash', ',', '{}'::jsonb, 1)`,
      [secondImportBatchId, secondUserId],
    );
    await databaseClient.query(
      `insert into ledger_transaction
         (id, user_id, type, date, payee, description, destination_account_id,
          destination_amount, destination_currency)
       values ($1, $2, 'deposit', '2026-01-02', 'Valid payee', 'Valid deposit', $3, 10, 'USDT')`,
      [secondTransactionId, secondUserId, secondAccountId],
    );

    await expect(
      databaseClient.query(
        `insert into ledger_transaction
           (user_id, type, date, payee, description, destination_account_id,
            destination_currency)
         values ($1, 'deposit', '2026-01-03', 'Test payee', 'Missing amount', $2, 'USD')`,
        [firstUserId, firstAccountId],
      ),
    ).rejects.toMatchObject({ constraint: "ledger_transaction_shape_check" });

    await expect(
      databaseClient.query(
        `insert into ledger_transaction
           (user_id, type, date, payee, description, destination_account_id,
            destination_amount, destination_currency)
         values ($1, 'deposit', '2026-01-03', 'Test payee', 'Other owner account', $2, 10, 'USD')`,
        [firstUserId, secondAccountId],
      ),
    ).rejects.toMatchObject({
      constraint: "ledger_transaction_destination_account_owner_fk",
    });

    await expect(
      databaseClient.query(
        `insert into ledger_transaction
           (user_id, type, date, payee, description, category_id, destination_account_id,
            destination_amount, destination_currency)
         values ($1, 'deposit', '2026-01-03', 'Test payee', 'Other owner category', $2, $3, 10, 'USD')`,
        [firstUserId, secondCategoryId, firstAccountId],
      ),
    ).rejects.toMatchObject({
      constraint: "ledger_transaction_category_owner_fk",
    });

    await expect(
      databaseClient.query(
        `insert into posting
           (user_id, transaction_id, account_id, date, amount, currency)
         values ($1, $2, $3, '2027-01-01', 10, 'USD')`,
        [firstUserId, secondTransactionId, firstAccountId],
      ),
    ).rejects.toMatchObject({ constraint: "posting_transaction_owner_fk" });

    await expect(
      databaseClient.query(
        `insert into staged_transaction (user_id, draft, import_batch_id)
         values ($1, '{}'::jsonb, $2)`,
        [firstUserId, secondImportBatchId],
      ),
    ).rejects.toMatchObject({
      constraint: "staged_transaction_import_batch_owner_fk",
    });

    // A posting cannot name an amount in a currency its account does not hold,
    // so a balance can sum without grouping by currency.
    await expect(
      databaseClient.query(
        `insert into posting
           (user_id, transaction_id, account_id, date, amount, currency)
         values ($1, $2, $3, '2027-01-01', 10, 'EUR')`,
        [secondUserId, secondTransactionId, secondAccountId],
      ),
    ).rejects.toMatchObject({ constraint: "posting_account_currency_fk" });

    // Postings are append-only. One account legitimately carries several
    // generations for a transaction once a correction adjusts it, so the schema
    // must allow the repeat rather than reject it.
    await databaseClient.query(
      `insert into posting
         (user_id, transaction_id, account_id, date, amount, currency)
       values ($1, $2, $3, '2027-01-01', 10, 'USDT')`,
      [secondUserId, secondTransactionId, secondAccountId],
    );
    await databaseClient.query(
      `insert into posting
         (user_id, transaction_id, account_id, date, amount, currency)
       values ($1, $2, $3, '2027-01-01', -10, 'USDT')`,
      [secondUserId, secondTransactionId, secondAccountId],
    );
    const generations = await databaseClient.query<{ total: string }>(
      `select sum(amount)::text as total
         from posting
        where transaction_id = $1 and account_id = $2`,
      [secondTransactionId, secondAccountId],
    );
    expect(generations.rows[0]?.total).toBe("0.000000000000000000");

    // A posting records a transaction or an opening balance, never both and
    // never neither.
    await expect(
      databaseClient.query(
        `insert into posting
           (user_id, transaction_id, opening_account_id, account_id, date, amount, currency)
         values ($1, $2, $3, $4, '2027-01-01', 10, 'USDT')`,
        [secondUserId, secondTransactionId, secondAccountId, secondAccountId],
      ),
    ).rejects.toMatchObject({ constraint: "posting_origin_check" });
    await expect(
      databaseClient.query(
        `insert into posting
           (user_id, account_id, date, amount, currency)
         values ($1, $2, '2027-01-01', 10, 'USDT')`,
        [secondUserId, secondAccountId],
      ),
    ).rejects.toMatchObject({ constraint: "posting_origin_check" });

    // A zero posting is still meaningless and stays rejected.
    await expect(
      databaseClient.query(
        `insert into posting
           (user_id, transaction_id, account_id, date, amount, currency)
         values ($1, $2, $3, '2027-01-01', 0, 'USDT')`,
        [secondUserId, secondTransactionId, secondAccountId],
      ),
    ).rejects.toMatchObject({ constraint: "posting_amount_check" });
  });
});
