import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { agentDeployment, BASE, cookiesOf, REDIRECT } from "./support/agent-sign-in.js";

/**
 * Consent is forced on for every client, so this screen is the only gate on an
 * agent reaching a ledger. The library checks that the request it is given is
 * one it signed and never whose it is; these hold the half that is ours.
 */
const integration = describe.skipIf(!process.env.TEST_DATABASE_URL);

integration("answering an authorization", () => {
  const deployment = agentDeployment("oauth_consent");
  let owner: { cookie: string; userId: string };
  let bystander: { cookie: string; userId: string };
  let clientId: string;

  const read = (code: string, cookie: string) =>
    deployment.request(
      `/api/auth/oauth2/consent-request?consent_code=${encodeURIComponent(code)}`,
      { cookie },
    );
  const codeOf = async (response: Response) =>
    ((await response.json()) as { error: { code: string } }).error.code;

  // On one connection, which is what an answer that reached for a second while
  // its transaction held the first would wait on for ever.
  beforeAll(async () => {
    await deployment.start({ DATABASE_POOL_SIZE: "1" });
    owner = await deployment.person("owner");
    bystander = await deployment.person("bystander");
    clientId = await deployment.register("Agent asking");
  }, 120_000);
  afterAll(async () => {
    await deployment.stop();
  });

  it("will not let one account read or answer what another started", async () => {
    const { consentCode } = await deployment.askConsent(clientId, owner.cookie, "ledger:write");
    for (const response of [
      await read(consentCode, bystander.cookie),
      await deployment.answer(consentCode, bystander.cookie),
    ]) {
      expect(response.status).toBe(403);
      expect(await codeOf(response)).toBe("CONSENT_NOT_YOURS");
    }
    expect((await deployment.answer(consentCode, "")).status).toBe(401);
    // And the attempt cost its owner nothing.
    expect((await deployment.answer(consentCode, owner.cookie)).status).toBe(200);
  });

  it("shows what will be granted rather than what the link says", async () => {
    const { consentCode, page } = await deployment.askConsent(
      clientId,
      owner.cookie,
      "openid ledger:write",
    );
    page.searchParams.set("scope", "ledger:read");
    const shown = (await (await read(consentCode, owner.cookie)).json()) as Record<string, unknown>;
    expect(shown).toMatchObject({
      clientId,
      clientName: "Agent asking",
      scopes: ["openid", "ledger:write"],
      accountEmail: "owner@agents.test",
    });
    expect(JSON.stringify(shown)).not.toContain("sig=");
  });

  it("is answered once, however many times it is sent", async () => {
    const { consentCode } = await deployment.askConsent(clientId, owner.cookie, "ledger:read");
    const answers = await Promise.all(
      Array.from({ length: 5 }, () => deployment.answer(consentCode, owner.cookie)),
    );
    expect(answers.map((each) => each.status).sort()).toEqual([200, 404, 404, 404, 404]);
    expect(await codeOf(await read(consentCode, owner.cookie))).toBe("CONSENT_NOT_PENDING");
  });

  it("sends a refusal back to the agent, and connects nothing", async () => {
    const refused = await deployment.register("Turned away");
    const { consentCode } = await deployment.askConsent(refused, owner.cookie, "ledger:read");
    const response = await deployment.answer(consentCode, owner.cookie, false);
    expect(response.status).toBe(200);
    const { redirectURI } = (await response.json()) as { redirectURI: string };
    expect(redirectURI.startsWith(REDIRECT)).toBe(true);
    const returned = new URL(redirectURI).searchParams;
    expect(returned.get("error")).toBe("access_denied");
    expect(returned.get("state")).toBe("kept");
    expect(returned.get("code")).toBeNull();
    const apps = (await (
      await deployment.request("/api/v1/connected-apps", { cookie: owner.cookie })
    ).json()) as { clientId: string }[];
    expect(apps.map((app) => app.clientId)).not.toContain(refused);
  });

  // The table holds password resets and the library's own codes beside these.
  it("answers nothing for a code that names some other record", async () => {
    const { getDb } = await import("../../src/server/db/client.js");
    await getDb().execute(sql`insert into auth_verification (id, identifier, value, expires_at)
      values ('reset', 'reset-password:abc', ${owner.userId}, now() + interval '1 hour'),
        ('from-0.2.2', 'pending-on-0.2.2',
          ${JSON.stringify({ clientId, userId: owner.userId, requireConsent: true, scope: ["ledger:read"] })},
          now() + interval '10 minutes')`);
    for (const code of ["reset-password:abc", "pending-on-0.2.2", "", "nothing"]) {
      expect((await read(code, owner.cookie)).status, code).toBe(404);
      expect((await deployment.answer(code, owner.cookie)).status, code).toBe(404);
    }
    const kept = await getDb().execute(
      sql`select 1 from auth_verification where id in ('reset', 'from-0.2.2')`,
    );
    expect(kept.rows).toHaveLength(2);
  });

  // PostgreSQL's text has no such character. It failed there, which paged
  // whoever runs the server, for anybody who cared to type one.
  it("refuses a NUL as something wrong with the request", async () => {
    const page = await deployment.request("/api/auth/mcp/authorize?client_id=%00&scope=openid");
    expect(page.status).toBe(422);
    const token = await deployment.form("/api/auth/mcp/token", {
      grant_type: "refresh_token",
      client_id: "a\0b",
      refresh_token: "x",
    });
    expect(token.status).toBe(400);
    const { cookie } = await deployment.person("nul");
    for (const [method, path] of [
      ["GET", "/api/auth/oauth2/consent-request?consent_code=%00"],
      ["DELETE", "/api/v1/connected-apps/%00"],
    ] as const) {
      const response = await deployment.request(path, {
        method,
        cookie,
        headers: { origin: BASE, "content-type": "application/json" },
      });
      expect([path, response.status]).toEqual([path, 422]);
    }
    expect(await deployment.register("Nul\0agent")).toMatch(/^[A-Za-z]{32}$/);
    // Half of an emoji is not refused, here or anywhere: a text column writes
    // U+FFFD for one, and a waiting row's JSON is given the same.
    const half = await deployment.request("/api/v1/staged-transactions", {
      method: "POST",
      cookie,
      headers: { origin: BASE, "content-type": "application/json" },
      body: JSON.stringify({
        draft: { type: "withdrawal", payee: "a\ud83d" },
        idempotencyKey: "half-of-an-emoji",
      }),
    });
    expect([half.status, await half.json()]).toEqual([
      201,
      expect.objectContaining({ draft: expect.objectContaining({ payee: "a\ufffd" }) }),
    ]);
  });

  // What a browser makes of each is a script, whatever it looks like here.
  it.each(["javascript:x", "java\tscript:x", "\u0001javascript:x", "javascript\t:x", " data:x"])(
    "registers nobody to be sent to %j",
    async (redirect) => {
      const response = await deployment.json("/api/auth/mcp/register", {
        client_name: "Disguised",
        redirect_uris: [redirect],
      });
      expect(response.status).toBe(400);
    },
  );

  // Each written by somebody else: the library, a guard ahead of it, a limit.
  it("turns an agent away in words its client can read", async () => {
    const refusalOf = async (response: Response) => {
      const said = (await response.json()) as Record<string, unknown>;
      return [response.status, said.error, typeof said.error_description];
    };
    const post = (endpoint: string, type: string, body: string) =>
      deployment.request(`/api/auth/mcp/${endpoint}`, {
        method: "POST",
        headers: { "content-type": type, "x-forwarded-for": "203.0.113.60" },
        body,
      });
    const form = "application/x-www-form-urlencoded";
    const { getDb } = await import("../../src/server/db/client.js");
    expect(await refusalOf(await post("register", "application/json", "{}"))).toEqual([
      400,
      "invalid_redirect_uri",
      "string",
    ]);
    for (const endpoint of ["token", "register"]) {
      expect(await refusalOf(await post(endpoint, "text/plain", "a"))).toEqual([
        415,
        "invalid_request",
        "string",
      ]);
      expect(await refusalOf(await post(endpoint, form, `a=${"x".repeat(70_000)}`))).toEqual([
        413,
        "invalid_request",
        "string",
      ]);
    }
    await getDb().execute(sql`insert into auth_rate_limit (id, key, count, last_request)
      values ('registered', '203.0.113.60|/mcp/register', 100, ${Date.now()})
      on conflict (key) do update set count = 100, last_request = excluded.last_request`);
    expect(await refusalOf(await post("register", "application/json", "{}"))).toEqual([
      429,
      "too_many_requests",
      "string",
    ]);
  });

  it("asks again for a client this person has already approved", async () => {
    await deployment.connect(owner.cookie, "openid ledger:read", clientId);
    const { page } = await deployment.askConsent(clientId, owner.cookie, "openid ledger:read");
    expect(page.pathname).toBe("/oauth/consent");
  });
});

/**
 * Sign-in attempts sent all at once, against the count kept in the database.
 *
 * 1.6 read the count and then wrote it, so a burst was let through on whatever
 * they all read; 1.7 moves it in one statement. Three in ten seconds is the
 * library's own rule for signing in.
 */
integration("a burst of sign-in attempts from one address", () => {
  const deployment = agentDeployment("sign_in_burst");

  beforeAll(async () => {
    await deployment.start();
    await deployment.person("guessed");
  }, 120_000);
  afterAll(async () => {
    await deployment.stop();
  });

  it("is stopped at the limit rather than a little past it", async () => {
    const attempt = () =>
      deployment.request("/api/auth/sign-in/email", {
        method: "POST",
        headers: { "content-type": "application/json", "x-forwarded-for": "203.0.113.9" },
        body: JSON.stringify({ email: "guessed@agents.test", password: "a wrong password" }),
      });
    const statuses = (await Promise.all(Array.from({ length: 25 }, attempt))).map(
      (each) => each.status,
    );
    expect(statuses.filter((status) => status === 401)).toHaveLength(3);
    expect(statuses.filter((status) => status === 429)).toHaveLength(22);
  });

  it("is stopped at the same limit where a session asks about its own password", async () => {
    const { cookie } = await deployment.person("borrowed");
    const guess = () =>
      deployment.request("/api/auth/verify-password", {
        method: "POST",
        cookie,
        headers: { "content-type": "application/json", "x-forwarded-for": "203.0.113.10" },
        body: JSON.stringify({ password: "a wrong password" }),
      });
    const statuses = [];
    for (let attempt = 0; attempt < 5; attempt += 1) statuses.push((await guess()).status);
    expect(statuses).toEqual([400, 400, 400, 429, 429]);
  });
});

/**
 * Signing in partway through an authorization. The sign-in page carries the
 * agent's request on, as the address it goes to next or as the one it asks
 * Google to come back to, and either has to end at the consent screen.
 */
integration("signing in to answer an agent", () => {
  const deployment = agentDeployment("sign_in_to_answer");

  beforeAll(async () => {
    await deployment.start({
      AUTH_MODE: "both",
      GOOGLE_CLIENT_ID: "agent-sign-in-client-id",
      GOOGLE_CLIENT_SECRET: "agent-sign-in-client-secret",
    });
  }, 120_000);
  afterAll(async () => {
    vi.restoreAllMocks();
    await deployment.stop();
  });

  const asked = async () => {
    const clientId = await deployment.register();
    const parameters = deployment.authorization(clientId, "v".repeat(43), "openid ledger:read");
    const response = await deployment.request(`/api/auth/mcp/authorize?${parameters}`);
    expect(response.status).toBe(302);
    const page = new URL(response.headers.get("location")!, BASE);
    expect(page.pathname).toBe("/sign-in");
    return page.search;
  };
  const consentPage = async (path: string, cookie: string) => {
    const response = await deployment.request(path, { cookie });
    expect(response.status).toBe(302);
    return new URL(response.headers.get("location")!, BASE).pathname;
  };

  it("goes on to consent with a password", async () => {
    const search = await asked();
    const { cookie } = await deployment.person("by-password");
    expect(await consentPage(`/api/auth/mcp/authorize${search}`, cookie)).toBe("/oauth/consent");
  });

  it("goes on to consent with Google", async () => {
    const { getAuth } = await import("../../src/server/auth.js");
    const google = (await getAuth().$context).socialProviders.find(({ id }) => id === "google")!;
    vi.spyOn(google, "validateAuthorizationCode").mockResolvedValue({ accessToken: "google" });
    vi.spyOn(google, "getUserInfo").mockResolvedValue({
      user: { name: "By Google", email: "by-google@agents.test", emailVerified: true },
      data: { sub: "google-1" },
    } as never);

    const search = await asked();
    const started = await deployment.json("/api/auth/sign-in/social", {
      provider: "google",
      callbackURL: `/api/auth/mcp/authorize${search}`,
      errorCallbackURL: `/sign-in${search}&auth_error=google`,
    });
    expect(started.status).toBe(200);
    const { url } = (await started.json()) as { url: string };
    const back = await deployment.request(
      `/api/auth/callback/google?code=x&state=${new URL(url).searchParams.get("state")}`,
      { cookie: cookiesOf(started) },
    );
    expect(back.status).toBe(302);
    const next = back.headers.get("location")!;
    expect(next).toBe(`/api/auth/mcp/authorize${search}`);
    expect(await consentPage(next, cookiesOf(back))).toBe("/oauth/consent");
  });
});
