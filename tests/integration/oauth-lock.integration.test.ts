import { sql } from "drizzle-orm";
import { Client } from "pg";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { OAUTH_GRANT_LOCK } from "../../src/server/db/advisory-locks.js";
import { agentDeployment, REDIRECT } from "./support/agent-sign-in.js";

const integration = describe.skipIf(!process.env.TEST_DATABASE_URL);

/**
 * One lock stands in front of every write to an agent's sign-in, so what may
 * take it, and for how long, decides whether one caller can stop all the rest.
 */
integration("the lock agents' sign-ins share", () => {
  const deployment = agentDeployment("oauth_lock");
  const TOKEN = "/api/auth/mcp/token";
  let owner: { cookie: string; userId: string };

  const from = (address: string, fields: Record<string, string>) =>
    deployment.request(TOKEN, {
      method: "POST",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        "x-forwarded-for": address,
      },
      body: new URLSearchParams(fields).toString(),
    });

  beforeAll(async () => {
    await deployment.start();
    owner = await deployment.person("locked");
  }, 120_000);
  afterAll(async () => {
    await deployment.stop();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  /** Runs with the lock held elsewhere, where anything that wants it would wait. */
  const whileHeld = async (run: () => Promise<void>) => {
    const holder = new Client({ connectionString: process.env.DATABASE_URL });
    await holder.connect();
    try {
      await holder.query("select pg_advisory_lock($1)", [OAUTH_GRANT_LOCK]);
      await run();
    } finally {
      await holder.end();
    }
  };

  it("is not taken for a request that holds nothing", async () => {
    const clientId = await deployment.register();
    const code = { grant_type: "authorization_code", redirect_uri: REDIRECT, code_verifier: "v" };
    await whileHeld(async () => {
      for (const [fields, error] of [
        [{ grant_type: "refresh_token", client_id: "nobody", refresh_token: "x" }, /client/],
        [{ grant_type: "refresh_token", client_id: clientId, refresh_token: "x" }, /grant/],
        [{ ...code, client_id: "nobody", code: "x" }, /client/],
        [{ ...code, client_id: clientId, code: "x" }, /grant/],
        [{ ...code, client_id: clientId }, /request/],
        [{}, /./],
      ] as const) {
        const response = await deployment.form(TOKEN, fields as Record<string, string>);
        expect(response.status, JSON.stringify(fields)).toBe(400);
        expect(((await response.json()) as { error: string }).error).toMatch(error);
      }
      const unknown = deployment.authorization("nobody", "v", "ledger:read");
      const authorize = await deployment.request(`/api/auth/mcp/authorize?${unknown}`);
      expect(authorize.status).toBe(302);
    });
  });

  // Neither has a row under the code itself by then, so these are found by the
  // tokens it led to: a refresh token where there is one, or the access token.
  it.each(["openid offline_access ledger:read", "openid ledger:read"])(
    "is taken for a code used twice, which costs what it led to (%s)",
    async (scope) => {
      const clientId = await deployment.register();
      const exchange = await deployment.approve(owner.cookie, scope, clientId);
      const first = await deployment.form(TOKEN, exchange);
      const { access_token: access } = (await first.json()) as { access_token: string };
      expect(await deployment.mcp(access)).toBe(200);
      expect((await deployment.form(TOKEN, exchange)).status).toBe(400);
      expect(await deployment.mcp(access)).toBe(401);
    },
  );

  it("is not waited for by a request that is over the limit", async () => {
    const { clientId, tokens } = await deployment.connect(owner.cookie);
    const junk = { grant_type: "refresh_token", client_id: clientId, refresh_token: "junk" };
    const first = await Promise.all(Array.from({ length: 100 }, () => from("203.0.113.40", junk)));
    expect(first.every(({ status }) => status === 400)).toBe(true);
    const held = { ...junk, refresh_token: tokens.refresh_token! };
    await whileHeld(async () => {
      const refused = await from("203.0.113.40", held);
      expect(refused.status).toBe(429);
      expect(refused.headers.get("retry-after")).toBe("10");
      expect(refused.headers.get("x-retry-after")).toBe("10");
    });
    // Turned away before it was read, so the token is as good as it was.
    expect((await from("203.0.113.41", held)).status).toBe(200);
  });

  // Counted by network, as Better Auth counts everything else it answers: one
  // household has more addresses than any limit has room for.
  it("is not come at again from every address one network has", async () => {
    const junk = { grant_type: "refresh_token", client_id: "nobody", refresh_token: "junk" };
    const answers = await Promise.all(
      Array.from({ length: 101 }, (_, host) => from(`2001:db8:4:4::${host.toString(16)}`, junk)),
    );
    expect(answers.filter(({ status }) => status === 429)).toHaveLength(1);
    expect((await from("2001:db8:4:5::1", junk)).status).toBe(400);
  });

  it("goes to somebody else next, however many times one person has asked", async () => {
    const { oauthTransaction } = await import("../../src/server/db/oauth-transaction.js");
    const went: string[] = [];
    const turn = (person: string | null, as = person ?? "nobody's") =>
      oauthTransaction(person, async () => {
        went.push(as);
      });
    await Promise.all([
      ...Array.from({ length: 20 }, () => turn("one")),
      turn("other"),
      turn(null),
      turn("other", "other again"),
    ]);
    expect(went.slice(0, 3).sort()).toEqual(["nobody's", "one", "other"]);
    expect(went.indexOf("other again")).toBeLessThan(5);
    expect(went).toHaveLength(23);
  });

  it("is let go by a holder that has gone quiet, and only borrowed from the pool", async () => {
    const { getDb } = await import("../../src/server/db/client.js");
    const { oauthTransaction } = await import("../../src/server/db/oauth-transaction.js");
    const settings = sql`select current_setting('idle_in_transaction_session_timeout') as quiet,
      current_setting('lock_timeout') as wait`;
    const inside = await oauthTransaction(null, async (tx) => (await tx.execute(settings)).rows[0]);
    expect(inside).toEqual({ quiet: "15s", wait: "30s" });
    const pooled = await Promise.all(Array.from({ length: 10 }, () => getDb().execute(settings)));
    for (const { rows } of pooled) expect(rows[0]).toEqual({ quiet: "0", wait: "0" });
  });

  /**
   * An error nobody listens for on a connection a transaction has out would end
   * the process, and vitest fails the run over one.
   */
  it("outlives a connection the server ends under it", async () => {
    const { getDb } = await import("../../src/server/db/client.js");
    const { oauthTransaction } = await import("../../src/server/db/oauth-transaction.js");
    const ended = oauthTransaction(null, async (tx) => {
      const { rows } = await tx.execute<{ pid: number }>(sql`select pg_backend_pid() as pid`);
      await getDb().execute(sql`select pg_terminate_backend(${rows[0]!.pid}::int)`);
      await new Promise((resolve) => setTimeout(resolve, 200));
      await tx.execute(sql`select 1`);
    });
    await expect(ended).rejects.toThrow();
    expect(await oauthTransaction(null, async () => "next")).toBe("next");
  });

  it("is reached by the next in line when the one in front never ends", async () => {
    const { getDb } = await import("../../src/server/db/client.js");
    const { oauthTransaction } = await import("../../src/server/db/oauth-transaction.js");
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    let pid = 0;
    let resume = () => {};
    const hung = oauthTransaction(null, async (tx) => {
      const { rows } = await tx.execute<{ pid: number }>(sql`select pg_backend_pid() as pid`);
      pid = rows[0]!.pid;
      await new Promise<void>((resolve) => {
        resume = resolve;
      });
      await tx.execute(sql`select 1`);
    });
    const over = expect(hung).rejects.toThrow();
    let ran = false;
    const next = oauthTransaction(null, async () => {
      ran = true;
    });
    await vi.waitUntil(() => pid > 0);
    // As the server does to a transaction that has said nothing for too long.
    await getDb().execute(sql`select pg_terminate_backend(${pid}::int)`);
    expect(ran).toBe(false);
    await vi.advanceTimersByTimeAsync(16_000);
    await next;
    expect(ran).toBe(true);
    resume();
    await over;
  });

  it("keeps a long line off the pool, however long it has stood", async () => {
    const { getPool } = await import("../../src/server/db/client.js");
    const { oauthTransaction } = await import("../../src/server/db/oauth-transaction.js");
    const inUse = () => getPool().totalCount - getPool().idleCount;
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    let started = 0;
    const line = Array.from({ length: 5 }, () =>
      oauthTransaction(null, async () => {
        started += 1;
        await new Promise((resolve) => setTimeout(resolve, 10_000));
      }),
    );
    // Forty seconds, and nobody's turn is longer than ten.
    for (let turn = 1; turn <= 5; turn += 1) {
      await vi.waitUntil(() => started === turn);
      await vi.advanceTimersByTimeAsync(9_000);
      expect(inUse()).toBe(1);
      await vi.advanceTimersByTimeAsync(1_000);
    }
    await Promise.all(line);
  });

  it("keeps a request to answer when the answer was refused for coming too fast", async () => {
    const { getDb } = await import("../../src/server/db/client.js");
    const clientId = await deployment.register();
    const { consentCode } = await deployment.askConsent(clientId, owner.cookie, "ledger:read");
    const answer = (address: string) =>
      deployment.request("/api/auth/oauth2/consent", {
        method: "POST",
        cookie: owner.cookie,
        headers: { "content-type": "application/json", "x-forwarded-for": address },
        body: JSON.stringify({ accept: true, consent_code: consentCode }),
      });
    await getDb().execute(sql`insert into auth_rate_limit (id, key, count, last_request)
      values ('spent', '203.0.113.50|/oauth2/consent', 100, ${Date.now()})`);
    expect((await answer("203.0.113.50")).status).toBe(429);
    expect((await answer("203.0.113.51")).status).toBe(200);
    expect((await answer("203.0.113.52")).status).toBe(404);
  });

  it("takes the challenge method in the case 0.2.2 also took", async () => {
    const clientId = await deployment.register();
    const parameters = deployment.authorization(clientId, "v".repeat(43), "ledger:read");
    parameters.set("code_challenge_method", "s256");
    const response = await deployment.request(`/api/auth/mcp/authorize?${parameters}`, {
      cookie: owner.cookie,
    });
    const page = new URL(response.headers.get("location")!, "http://localhost:3000");
    expect(page.pathname).toBe("/oauth/consent");
    const approved = await deployment.answer(page.searchParams.get("consent_code")!, owner.cookie);
    const { redirectURI } = (await approved.json()) as { redirectURI: string };
    const traded = await deployment.form(TOKEN, {
      grant_type: "authorization_code",
      client_id: clientId,
      code: new URL(redirectURI).searchParams.get("code")!,
      redirect_uri: REDIRECT,
      code_verifier: "v".repeat(43),
    });
    expect(traded.status).toBe(200);
  });
});
