import { randomUUID } from "node:crypto";
import { Client } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { agentDeployment, cookiesOf } from "./support/agent-sign-in.js";

const integration = describe.skipIf(!process.env.TEST_DATABASE_URL);

/**
 * One person's work, however large, is not something anybody else waits for.
 *
 * Each of these stops one person's request part-way, on a row of theirs that a
 * connection outside the application is holding, and then asks for something as
 * somebody else. Stopped rather than made large, so what is asserted is who
 * waits for whom and never how fast this machine is.
 */
integration("one person's work and everybody else", { timeout: 30_000 }, () => {
  const deployment = agentDeployment("nobody_waits");
  const TOKEN = "/api/auth/mcp/token";
  const PASSWORD = "a-long-enough-password";
  type Person = { cookie: string; userId: string; name: string };
  let bystander: Person;
  let agent: { clientId: string; refresh: string };
  let outside: Client;

  const person = async (name: string): Promise<Person> => ({
    ...(await deployment.person(name)),
    name,
  });
  const created = async (path: string, body: unknown, cookie: string) => {
    const response = await deployment.json(path, body, cookie);
    expect(response.status, await response.clone().text()).toBe(201);
    return (await response.json()) as { id: string };
  };
  const account = (cookie: string) =>
    created(
      "/api/v1/accounts",
      {
        name: `Checking ${randomUUID()}`,
        type: "checking",
        currency: "USD",
        openingDate: "2026-01-01",
        openingBalance: "10",
      },
      cookie,
    );
  const draft = (fromAccountId: string) => ({
    type: "withdrawal",
    date: "2026-02-01",
    payee: "Corner Shop",
    amount: "3.00",
    fromAccountId,
    // Split, because only a split has legs.
    legs: [
      { amount: "1.00", categoryName: "Groceries" },
      { amount: "2.00", categoryName: "Household" },
    ],
  });
  const spend = (cookie: string, fromAccountId: string) =>
    deployment.json(
      "/api/v1/transactions",
      { idempotencyKey: randomUUID(), allowDuplicate: true, draft: draft(fromAccountId) },
      cookie,
    );
  const removal = ({ cookie, name }: Person) =>
    deployment.request("/api/v1/me", {
      method: "DELETE",
      cookie,
      headers: { "content-type": "application/json", origin: "http://localhost:3000" },
      body: JSON.stringify({ confirmEmail: `${name}@agents.test` }),
    });

  const reconciling = async (cookie: string, accountId: string) =>
    (
      await created(
        `/api/v1/accounts/${accountId}/reconciliations`,
        { statementDate: "2026-02-28", statementBalance: "7" },
        cookie,
      )
    ).id;
  const tickEverything = async (cookie: string, id: string) =>
    deployment.request(`/api/v1/reconciliations/${id}/entries`, {
      method: "PUT",
      cookie,
      headers: { "content-type": "application/json", origin: "http://localhost:3000" },
      body: JSON.stringify({ ticked: true, all: true }),
    });

  /** Everything somebody else does while a request of another person's is stuck. */
  const everybodyElseIsAnswered = async () => {
    const refreshed = await deployment.form(TOKEN, {
      grant_type: "refresh_token",
      client_id: agent.clientId,
      refresh_token: agent.refresh,
    });
    expect(refreshed.status).toBe(200);
    agent.refresh = ((await refreshed.json()) as { refresh_token: string }).refresh_token;
    const signedIn = await deployment.json("/api/auth/sign-in/email", {
      email: `${bystander.name}@agents.test`,
      password: PASSWORD,
    });
    expect(signedIn.status).toBe(200);
    const cookie = cookiesOf(signedIn);
    expect((await deployment.request("/api/v1/transactions", { cookie })).status).toBe(200);
    expect((await spend(cookie, (await account(cookie)).id)).status).toBe(201);
  };

  /** Waits until this many of the application's statements wait on a lock. */
  const stuck = (count: number) =>
    expect
      .poll(
        async () => {
          const { rows } = await outside.query(
            `select count(*)::int as n from pg_stat_activity
             where datname = current_database() and wait_event_type = 'Lock'`,
          );
          return (rows[0] as { n: number }).n;
        },
        { timeout: 10_000 },
      )
      .toBe(count);

  beforeAll(async () => {
    // The smallest pool on which one person can be kept to less than all of it.
    await deployment.start({ DATABASE_POOL_SIZE: "3" });
    bystander = await person("bystander");
    const { clientId, tokens } = await deployment.connect(bystander.cookie);
    agent = { clientId, refresh: tokens.refresh_token! };
    outside = new Client({ connectionString: process.env.DATABASE_URL });
    await outside.connect();
  }, 120_000);
  afterAll(async () => {
    await outside.end();
    await deployment.stop();
  });

  // The tables that hold more the longer somebody stays, which is what makes
  // deleting them slow. Held in turn, so one that went back to being removed
  // under the lock everybody's agents share would fail here by name.
  it.each([
    "staged_transaction",
    "ledger_transaction",
    "transaction_leg",
    "posting",
    "audit_event",
    "idempotency_record",
  ])("is not kept waiting by an account being deleted (%s)", async (table) => {
    const leaver = await person(`leaver-${table.replaceAll("_", "-")}`);
    const { id } = await account(leaver.cookie);
    expect((await spend(leaver.cookie, id)).status).toBe(201);
    await created(
      "/api/v1/staged-transactions",
      { idempotencyKey: randomUUID(), draft: draft(id) },
      leaver.cookie,
    );
    await outside.query("begin");
    // The opening pair hangs off the account rather than an entry, and is two
    // rows whoever it belongs to.
    const entries = table === "posting" ? "and transaction_id is not null" : "";
    const held = await outside.query(
      `select 1 from ${table} where user_id = $1 ${entries} for update`,
      [leaver.userId],
    );
    expect(held.rowCount).toBeGreaterThan(0);
    const removed = removal(leaver);
    try {
      await stuck(1);
      await everybodyElseIsAnswered();
    } finally {
      await outside.query("rollback");
    }
    expect((await removed).status).toBe(200);
    const left = await outside.query("select 1 from auth_user where id = $1", [leaver.userId]);
    expect(left.rowCount).toBe(0);
  });

  it("is not kept waiting by somebody asking for more than there are connections", async () => {
    const busy = await person("busy");
    const { id } = await account(busy.cookie);
    await outside.query("begin");
    await outside.query("select 1 from ledger_account where id = $1 for update", [id]);
    const asked = Array.from({ length: 8 }, () => spend(busy.cookie, id));
    try {
      await stuck(1);
      await everybodyElseIsAnswered();
    } finally {
      await outside.query("rollback");
    }
    // Made to wait for each other, and none of them refused.
    for (const answered of await Promise.all(asked)) expect(answered.status).toBe(201);
  });

  it("is not kept waiting by as many people importing as there are connections", async () => {
    const importers = await Promise.all(["one", "two", "three"].map((name) => person(name)));
    const rows = Array.from({ length: 501 }, (_, row) => `2026-02-01,Shop ${row},-1.00`);
    const bodies = await Promise.all(
      importers.map(async ({ cookie }) => ({
        csv: ["Date,Payee,Amount", ...rows].join("\n"),
        fileName: "statement.csv",
        idempotencyKey: randomUUID(),
        defaultAccountId: (await account(cookie)).id,
        mapping: { date: "Date", payee: "Payee", amount: "Amount" },
      })),
    );
    await outside.query("begin");
    await outside.query("lock table import_batch in exclusive mode");
    const imports = importers.map(({ cookie }, each) =>
      deployment.json("/api/v1/csv/stage", bodies[each], cookie),
    );
    try {
      await stuck(1);
      await everybodyElseIsAnswered();
    } finally {
      await outside.query("rollback");
    }
    for (const imported of await Promise.all(imports)) expect(imported.status).toBe(200);
  });

  it("is not kept waiting by as many people ticking a long statement", async () => {
    const people = await Promise.all(
      ["ticking-one", "ticking-two", "ticking-three"].map((name) => person(name)),
    );
    const open = await Promise.all(
      people.map(async ({ cookie, userId }) => {
        const { id } = await account(cookie);
        // One more than a batch, and only this account's half of each, because
        // what is asked is who waits.
        await outside.query(
          `with entry as (
             insert into ledger_transaction
               (user_id, type, date, payee, source_account_id, source_amount, source_currency)
             select $1, 'withdrawal', '2026-02-01', 'Shop ' || n, $2, 1, 'USD'
             from generate_series(1, 501) n
             returning id
           )
           insert into posting (user_id, transaction_id, account_id, date, amount, currency)
           select $1, id, $2, '2026-02-01', -1, 'USD' from entry`,
          [userId, id],
        );
        return { cookie, id: await reconciling(cookie, id) };
      }),
    );
    await outside.query("begin");
    await outside.query("lock table reconciliation_entry in exclusive mode");
    const ticked = open.map(({ cookie, id }) => tickEverything(cookie, id));
    try {
      await stuck(1);
      await everybodyElseIsAnswered();
    } finally {
      await outside.query("rollback");
    }
    for (const answered of await Promise.all(ticked)) {
      expect(answered.status).toBe(200);
      expect(await answered.json()).toMatchObject({ difference: "498" });
    }
  });

  it("does not lose a deletion to an entry being written at the same moment", async () => {
    const leaver = await person("leaver-writing");
    const { id } = await account(leaver.cookie);
    expect((await spend(leaver.cookie, id)).status).toBe(201);
    // An edit half-way: it has written a row that names the person, and wants
    // the entry the deletion has already taken.
    await outside.query("begin");
    await outside.query("select 1 from auth_user where id = $1 for key share", [leaver.userId]);
    const removed = removal(leaver);
    await stuck(1);
    const wanted = outside
      .query("select 1 from ledger_transaction where user_id = $1 for update", [leaver.userId])
      .then(
        () => "went ahead",
        (error: { code?: string }) => error.code,
      );
    // PostgreSQL ends whichever it finds first; either way the account goes.
    expect(["went ahead", "40P01"]).toContain(await wanted);
    await outside.query("rollback");
    expect((await removed).status).toBe(200);
  });
});
