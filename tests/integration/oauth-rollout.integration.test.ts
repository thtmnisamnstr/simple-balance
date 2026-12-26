import { decodeJwt, importJWK, SignJWT, type JWK } from "jose";
import { sql, type SQL } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { agentDeployment, BASE } from "./support/agent-sign-in.js";

/**
 * One release where a replica of the last one answers beside this one.
 *
 * The other replica is played here by its own statements against the tables it
 * knows: it finds a grant by the raw refresh token, rotates by writing a new
 * row and deleting the old, revokes by deleting, and honors a JWT while the row
 * it names is there. The two were also run side by side, from the published
 * 0.2.2 image, when this was written; this is what holds it afterwards.
 */
const integration = describe.skipIf(!process.env.TEST_DATABASE_URL);

integration("an agent between this release and a 0.2.2 replica", () => {
  const deployment = agentDeployment("oauth_rollout");
  let owner: { cookie: string; userId: string };

  const run = async (query: SQL) => {
    const { getDb } = await import("../../src/server/db/client.js");
    return (await getDb().execute(query)).rows as Record<string, unknown>[];
  };

  /** What 0.2.2 does with a token request, and with the JWT it hands out. */
  const old = {
    issued: 0,
    async issue(clientId: string, userId: string, scopes = "openid offline_access ledger:read") {
      const tag = `old-${(this.issued += 1)}`;
      await run(sql`insert into auth_oauth_access_token
          (id, access_token, refresh_token, access_token_expires_at, refresh_token_expires_at,
           client_id, user_id, scopes)
        values (${`${tag}-id`}, ${`${tag}-access`}, ${`${tag}-refresh`}, now() + interval '1 hour',
           now() + interval '7 days', ${clientId}, ${userId}, ${scopes})`);
      const { getJwtPluginKeys } = await import("../../src/server/mcp-token.js");
      const [key] = await getJwtPluginKeys();
      const accessToken = await new SignJWT({
        scope: scopes,
        client_id: clientId,
        grant_id: `${tag}-id`,
      })
        .setProtectedHeader({ alg: "RS256", kid: key!.id, typ: "JWT" })
        .setIssuer(BASE)
        .setAudience(`${BASE}/mcp`)
        .setSubject(userId)
        .setIssuedAt()
        .setExpirationTime("1h")
        .sign(await importJWK(JSON.parse(key!.privateKey) as JWK, "RS256"));
      return { accessToken, refreshToken: `${tag}-refresh` };
    },
    find: (refreshToken: string) =>
      run(sql`select id, client_id, user_id, scopes from auth_oauth_access_token
        where refresh_token = ${refreshToken} and refresh_token_expires_at > now()`),
    async rotate(refreshToken: string) {
      const [row] = await this.find(refreshToken);
      if (!row) return null;
      const next = await this.issue(
        row.client_id as string,
        row.user_id as string,
        row.scopes as string,
      );
      await run(sql`delete from auth_oauth_access_token where refresh_token = ${refreshToken}`);
      return next;
    },
    honors: async (accessToken: string) =>
      (
        await run(sql`select 1 from auth_oauth_access_token
          where id = ${decodeJwt(accessToken).grant_id as string}`)
      ).length === 1,
    async revoke(clientId: string, userId: string) {
      await run(sql`delete from auth_oauth_access_token
        where client_id = ${clientId} and user_id = ${userId}`);
      await run(sql`delete from auth_oauth_consent
        where client_id = ${clientId} and user_id = ${userId}`);
    },
  };

  const left = async (clientId: string) => {
    const [row] = await run(sql`select
      (select count(*)::int from auth_oauth_access_token where client_id = ${clientId}) as old,
      (select count(*)::int from auth_agent_refresh
        where client_id = ${clientId} and revoked is null) as refresh,
      (select count(*)::int from auth_agent_access where client_id = ${clientId}) as access`);
    return row;
  };
  const apps = async () =>
    (await (
      await deployment.request("/api/v1/connected-apps", { cookie: owner.cookie })
    ).json()) as { clientId: string; name: string; activeTokenCount: number; scopes: string[] }[];

  beforeAll(async () => {
    await deployment.start();
    owner = await deployment.person("owner");
  }, 120_000);
  afterAll(async () => {
    await deployment.stop();
  });

  it("writes what it issues where the other release looks for it", async () => {
    const { clientId, tokens } = await deployment.connect(owner.cookie);
    expect(await deployment.mcp(tokens.access_token)).toBe(200);
    expect(await old.honors(tokens.access_token)).toBe(true);
    const [found] = await old.find(tokens.refresh_token!);
    expect(found).toMatchObject({
      client_id: clientId,
      scopes: "openid offline_access ledger:read",
    });
    const [registered] = await run(sql`select type, name, first_authorized_at
      from auth_oauth_application where client_id = ${clientId}`);
    expect(registered).toMatchObject({ type: "public", name: "Rollout agent" });
    expect(registered!.first_authorized_at).not.toBeNull();
    const consents = await run(sql`select consent_given, scopes from auth_oauth_consent
      where client_id = ${clientId}`);
    expect(consents).toEqual([
      { consent_given: true, scopes: "openid offline_access ledger:read" },
    ]);
  });

  it("takes in a grant the other release made, and moves both on when it refreshes", async () => {
    const clientId = await deployment.register();
    const grant = await old.issue(clientId, owner.userId);
    expect(await deployment.mcp(grant.accessToken)).toBe(200);

    const next = await deployment.refresh(clientId, grant.refreshToken);
    expect(next.status).toBe(200);
    expect(next.scope).toBe("openid offline_access ledger:read");
    expect(await old.find(grant.refreshToken)).toEqual([]);
    expect(await old.honors(grant.accessToken)).toBe(false);
    expect(await deployment.mcp(grant.accessToken)).toBe(401);
    expect(await old.find(next.refresh_token!)).toHaveLength(1);
    expect(await old.honors(next.access_token)).toBe(true);
    expect(await left(clientId)).toEqual({ old: 1, refresh: 1, access: 1 });
  });

  it("lets go of a grant the other release has moved on", async () => {
    const { clientId, tokens } = await deployment.connect(owner.cookie);
    const next = (await old.rotate(tokens.refresh_token!))!;
    expect(await deployment.mcp(tokens.access_token)).toBe(401);
    expect(await deployment.refresh(clientId, tokens.refresh_token!)).toMatchObject({
      status: 400,
      error: "invalid_grant",
    });
    // The refusal is for the used token and costs the live one nothing.
    expect(await deployment.mcp(next.accessToken)).toBe(200);
    expect((await deployment.refresh(clientId, next.refreshToken)).status).toBe(200);
    expect(await left(clientId)).toEqual({ old: 1, refresh: 1, access: 1 });
  });

  /**
   * Both releases rotating one token in the same moment, which is settled by
   * who takes the old row first. The other replica's half is opened by hand so
   * the overlap is certain: it holds the row while this one is asked.
   */
  it("waits for the other release to finish with a token, and then refuses it", async () => {
    const { clientId, tokens } = await deployment.connect(owner.cookie);
    const { getDb } = await import("../../src/server/db/client.js");
    let ours: Promise<{ status: number }>;
    await getDb().transaction(async (tx) => {
      await tx.execute(sql`delete from auth_oauth_access_token
        where refresh_token = ${tokens.refresh_token!}`);
      ours = deployment.refresh(clientId, tokens.refresh_token!);
      await expect
        .poll(
          async () =>
            (
              await run(sql`select 1 from pg_stat_activity
                where datname = current_database() and wait_event_type = 'Lock'`)
            ).length,
        )
        .toBe(1);
    });
    expect((await ours!).status).toBe(400);
    expect(await left(clientId)).toEqual({ old: 0, refresh: 0, access: 0 });
  });

  it("revokes in both, from either", async () => {
    const here = await deployment.connect(owner.cookie);
    const revoked = await deployment.request(`/api/v1/connected-apps/${here.clientId}`, {
      method: "DELETE",
      cookie: owner.cookie,
      headers: { origin: BASE, "content-type": "application/json" },
    });
    expect(revoked.status).toBe(200);
    expect(await revoked.json()).toMatchObject({ revokedTokenCount: 1 });
    expect(await old.honors(here.tokens.access_token)).toBe(false);
    expect(await left(here.clientId)).toEqual({ old: 0, refresh: 0, access: 0 });

    const there = await deployment.connect(owner.cookie);
    await old.revoke(there.clientId, owner.userId);
    expect(await deployment.mcp(there.tokens.access_token)).toBe(401);
    expect((await apps()).map((app) => app.clientId)).not.toContain(there.clientId);
    // The registration outlives it, because the agent reconnects as itself.
    expect(
      (await deployment.connect(owner.cookie, undefined, there.clientId)).tokens,
    ).toHaveProperty("access_token");
  });

  it("takes back in both what a late second use of a refresh token costs", async () => {
    const { clientId, tokens } = await deployment.connect(owner.cookie);
    const next = await deployment.refresh(clientId, tokens.refresh_token!);
    await run(sql`update auth_agent_refresh set rotation_replay_expires_at = now() - interval '1 minute'
      where client_id = ${clientId} and revoked is not null`);
    expect((await deployment.refresh(clientId, tokens.refresh_token!)).status).toBe(400);
    expect(await deployment.mcp(next.access_token)).toBe(401);
    expect(await old.honors(next.access_token)).toBe(false);
    expect(await old.find(next.refresh_token!)).toEqual([]);
  });

  // A code names the client it was given to, and somebody replaying a stolen one
  // may well name another.
  it("takes back in both what a code used twice costs, whoever sends it again", async () => {
    const clientId = await deployment.register();
    const exchange = await deployment.approve(owner.cookie, "openid ledger:write", clientId);
    const first = await deployment.form("/api/auth/mcp/token", exchange);
    const { access_token: access } = (await first.json()) as { access_token: string };
    expect(await old.honors(access)).toBe(true);
    const again = { ...exchange, client_id: await deployment.register() };
    expect((await deployment.form("/api/auth/mcp/token", again)).status).toBe(400);
    expect(await deployment.mcp(access)).toBe(401);
    expect(await old.honors(access)).toBe(false);
  });

  it("lists a grant the other release made without writing anything", async () => {
    const clientId = await deployment.register("Listed where it lies");
    await old.issue(clientId, owner.userId);
    await run(sql`insert into auth_oauth_consent (id, client_id, user_id, scopes, consent_given)
      values ('unread', ${clientId}, ${owner.userId}, 'openid ledger:read', true)`);
    const listed = (await apps()).find((app) => app.clientId === clientId);
    expect(listed).toMatchObject({ name: "Listed where it lies", activeTokenCount: 1 });
    expect(listed!.scopes).toContain("offline_access");
    const waiting = await run(sql`select 1 from auth_oauth_access_token
      where client_id = ${clientId} and adopted_at is null`);
    expect(waiting).toHaveLength(1);
    expect(await left(clientId)).toEqual({ old: 1, refresh: 0, access: 0 });
  });

  /**
   * Registered before 0.1.4, when a client could still be given a secret. It
   * goes on authenticating with it, and a public client that sends one nobody
   * gave it goes on being let off, as 0.2.2 did for both.
   */
  it("authenticates a client that was given a secret by it", async () => {
    await run(sql`insert into auth_oauth_application
        (id, name, client_id, client_secret, redirect_urls, type)
      values ('confidential', 'From 0.1.2', 'confidential-client', 'its-secret',
        'http://127.0.0.1:7777/callback', 'web')`);
    const grant = await old.issue("confidential-client", owner.userId);
    for (const secret of [{}, { client_secret: "a guess" }] as Record<string, string>[]) {
      expect(
        await deployment.refresh("confidential-client", grant.refreshToken, secret),
      ).toMatchObject({ status: 400, error: "invalid_client" });
    }
    const right = await deployment.refresh("confidential-client", grant.refreshToken, {
      client_secret: "its-secret",
    });
    expect(right.status).toBe(200);

    const { clientId, tokens } = await deployment.connect(owner.cookie);
    const stray = await deployment.refresh(clientId, tokens.refresh_token!, {
      client_secret: "nobody gave it this",
    });
    expect(stray.status).toBe(200);
  });

  it("deletes both sets with the person", async () => {
    const leaver = await deployment.person("leaver");
    const { clientId } = await deployment.connect(leaver.cookie);
    await old.issue(clientId, leaver.userId);
    const { deleteOwnAccount } = await import("../../src/server/services/account-deletion.js");
    await deleteOwnAccount(
      { userId: leaver.userId, source: "web" },
      { confirmEmail: "leaver@agents.test" },
    );
    expect(await left(clientId)).toEqual({ old: 0, refresh: 0, access: 0 });
  });
});

/**
 * The library trades a code or a refresh token in several statements, and each
 * used to stand on its own. On a Citus cluster two agents refreshing together
 * are enough to have one canceled between them, which left it with a spent
 * token and no other.
 */
integration("an exchange that is interrupted", () => {
  const deployment = agentDeployment("oauth_interrupted");
  let owner: { cookie: string; userId: string };
  const run = async (query: SQL) => {
    const { getDb } = await import("../../src/server/db/client.js");
    return (await getDb().execute(query)).rows;
  };

  /** Fails the last write of an exchange, so many times and then never again. */
  const failing = async (times: number, code: string) => {
    await run(sql`drop sequence if exists interruptions`);
    await run(sql`create sequence interruptions`);
    // A sequence is not rolled back with the transaction it counted.
    await run(
      sql.raw(`create or replace function interrupt() returns trigger language plpgsql as $$ begin
        if nextval('interruptions') <= ${times} then
          raise exception 'interrupted' using errcode = '${code}';
        end if;
        return new;
      end $$`),
    );
    await run(sql`create or replace trigger interrupt before insert on auth_oauth_access_token
      for each row execute function interrupt()`);
  };

  beforeAll(async () => {
    await deployment.start({ DATABASE_POOL_SIZE: "1" });
    owner = await deployment.person("owner");
  }, 120_000);
  afterAll(async () => {
    vi.restoreAllMocks();
    await deployment.stop();
  });

  it("leaves the code and the refresh token good for another try", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const clientId = await deployment.register();
    const code = await deployment.approve(owner.cookie, "offline_access ledger:read", clientId);
    await failing(1, "23514");
    expect((await deployment.form("/api/auth/mcp/token", code)).status).toBe(500);
    const traded = await deployment.form("/api/auth/mcp/token", code);
    expect(traded.status).toBe(200);
    const tokens = (await traded.json()) as { access_token: string; refresh_token: string };

    await failing(1, "23514");
    expect((await deployment.refresh(clientId, tokens.refresh_token)).status).toBe(500);
    // The token it was trying to replace still works, the access one included.
    expect(await deployment.mcp(tokens.access_token)).toBe(200);
    const spent = await run(sql`select 1 from auth_agent_refresh
      where client_id = ${clientId} and revoked is not null`);
    expect(spent).toEqual([]);
    expect((await deployment.refresh(clientId, tokens.refresh_token)).status).toBe(200);
  });

  it("tries again by itself when the database broke a deadlock with it", async () => {
    const { clientId, tokens } = await deployment.connect(owner.cookie);
    await failing(2, "40P01");
    const next = await deployment.refresh(clientId, tokens.refresh_token!);
    expect(next.status).toBe(200);
    expect(await deployment.mcp(next.access_token)).toBe(200);
  });

  it("gives every copy of one refresh the same answer", async () => {
    const { clientId, tokens } = await deployment.connect(owner.cookie);
    const answers = await Promise.all(
      Array.from({ length: 12 }, () => deployment.refresh(clientId, tokens.refresh_token!)),
    );
    expect(new Set(answers.map((each) => each.status))).toEqual(new Set([200]));
    expect(new Set(answers.map((each) => each.refresh_token)).size).toBe(1);
  });
});
