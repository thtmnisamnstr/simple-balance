import { createHash } from "node:crypto";
import { Client as PgClient } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { closeDb, getDb, getPool } from "../../src/server/db/client.js";
import { runMigrations } from "../../src/server/db/migrate.js";
import { account, user } from "../../src/server/db/schema.js";

const connection = process.env.TEST_DATABASE_URL;
const integration = describe.skipIf(!connection);
const databaseName = `simple_balance_auth_${process.pid}_${Date.now()}`;
let adminClient: PgClient;
let app: (typeof import("../../src/server/api.js"))["default"];
let ownerEmail = "";
let ownerPassword = "";
let ownerCookie = "";
const originalEnvironment = {
  DATABASE_URL: process.env.DATABASE_URL,
  DATABASE_POOL_SIZE: process.env.DATABASE_POOL_SIZE,
  NODE_ENV: process.env.NODE_ENV,
  AUTH_MODE: process.env.AUTH_MODE,
  APP_BASE_URL: process.env.APP_BASE_URL,
  AUTH_SECRET: process.env.AUTH_SECRET,
  GOOGLE_CLIENT_ID: process.env.GOOGLE_CLIENT_ID,
  GOOGLE_CLIENT_SECRET: process.env.GOOGLE_CLIENT_SECRET,
  ALLOWED_EMAILS: process.env.ALLOWED_EMAILS,
  SETUP_TOKEN: process.env.SETUP_TOKEN,
  TRUST_PROXY: process.env.TRUST_PROXY,
};

// Sign-up and sign-in are rate limited per client address, a few attempts every
// ten seconds. This file makes more attempts than that, and would otherwise
// make them all from the one address a request with no socket falls back to.
// Each attempt therefore arrives from its own, the way separate people would.
let nextClient = 0;
const fromNewClient = () => `198.51.100.${(nextClient += 1) % 250}`;
const setupToken = "integration-owner-setup-token";

function cookieHeader(response: Response) {
  return response.headers
    .getSetCookie()
    .map((value) => value.split(";", 1)[0])
    .join("; ");
}

function authRequest(path: string, body?: unknown, cookie?: string) {
  return app.request(`http://localhost:3000${path}`, {
    method: body === undefined ? "GET" : "POST",
    headers: {
      origin: "http://localhost:3000",
      "x-forwarded-for": fromNewClient(),
      ...(body === undefined ? {} : { "content-type": "application/json" }),
      ...(cookie ? { cookie } : {}),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

function oauthClientRequest(
  path: string,
  body: string,
  contentType: "application/json" | "application/x-www-form-urlencoded",
) {
  return app.request(`http://localhost:3000${path}`, {
    method: "POST",
    headers: { "content-type": contentType },
    body,
  });
}

integration("embedded local authentication", () => {
  beforeAll(async () => {
    adminClient = new PgClient({ connectionString: connection });
    await adminClient.connect();
    await adminClient.query(`create database "${databaseName}"`);
    const databaseUrl = new URL(connection!);
    databaseUrl.pathname = `/${databaseName}`;
    process.env.DATABASE_URL = databaseUrl.toString();
    process.env.DATABASE_POOL_SIZE = "1";
    process.env.NODE_ENV = "production";
    process.env.AUTH_MODE = "local";
    process.env.APP_BASE_URL = "http://localhost:3000";
    process.env.AUTH_SECRET = "auth-integration-secret-at-least-32-characters";
    process.env.SETUP_TOKEN = setupToken;
    process.env.TRUST_PROXY = "true";
    delete process.env.GOOGLE_CLIENT_ID;
    delete process.env.GOOGLE_CLIENT_SECRET;
    delete process.env.ALLOWED_EMAILS;
    await runMigrations();
    ({ default: app } = await import("../../src/server/api.js"));
  });

  afterAll(async () => {
    await closeDb();
    await adminClient.query(`drop database if exists "${databaseName}"`);
    await adminClient.end();
    for (const [key, value] of Object.entries(originalEnvironment)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  it("advertises local setup without Google configuration", async () => {
    const response = await authRequest("/api/auth/methods");
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      mode: "local",
      localEnabled: true,
      googleEnabled: false,
      localRegistrationOpen: true,
      awaitingFirstAccount: true,
      setupTokenRequired: true,
      // Required implies offered: the form shows the field either way, and
      // this flag is what makes it optional on a list-mode claim.
      setupTokenOffered: true,
      passwordResetAvailable: false,
      emailVerificationRequired: false,
      // Not gated on local auth, unlike the two above, but false here for the
      // same reason: this deployment has no mail server.
      notificationsAvailable: false,
      minimumPasswordLength: 12,
      billingAvailable: false,
      adsAvailable: false,
    });
  });

  it("requires the production owner setup code", async () => {
    const response = await authRequest("/api/auth/sign-up/email", {
      name: "No Setup Code",
      email: "missing-token@example.com",
      password: "long-enough-password",
    });
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({ code: "INVALID_SETUP_TOKEN" });
    expect(await getDb().select().from(user)).toHaveLength(0);
  });

  it("keeps bootstrap open after an invalid password", async () => {
    const response = await authRequest("/api/auth/sign-up/email", {
      name: "Short Password",
      email: "short@example.com",
      password: "too-short",
      setupToken,
    });
    expect(response.status).toBeGreaterThanOrEqual(400);
    expect(await getDb().select().from(user)).toHaveLength(0);
    const methods = await authRequest("/api/auth/methods");
    expect(await methods.json()).toMatchObject({ localRegistrationOpen: true });
  });

  it("rolls back the user if credential creation fails", async () => {
    await getPool().query(`
      create function reject_test_auth_account() returns trigger
      language plpgsql as $$
      begin
        raise exception 'intentional credential failure';
      end;
      $$;
      create trigger reject_test_auth_account
      before insert on auth_account
      for each row execute function reject_test_auth_account();
    `);
    try {
      const response = await authRequest("/api/auth/sign-up/email", {
        name: "Rolled Back Owner",
        email: "rollback@example.com",
        password: "rollback-owner-password",
        setupToken,
      });
      expect(response.status).toBeGreaterThanOrEqual(400);
      expect(await getDb().select().from(user)).toHaveLength(0);
      const methods = await authRequest("/api/auth/methods");
      expect(await methods.json()).toMatchObject({ localRegistrationOpen: true });
    } finally {
      await getPool().query(`
        drop trigger if exists reject_test_auth_account on auth_account;
        drop function if exists reject_test_auth_account();
      `);
    }
  });

  it("serializes concurrent setup and creates exactly one hashed credential", async () => {
    const attempts = [
      {
        name: "First Owner",
        email: "first-owner@example.com",
        password: "first-owner-password",
        setupToken,
      },
      {
        name: "Second Owner",
        email: "second-owner@example.com",
        password: "second-owner-password",
        setupToken,
      },
    ];
    const responses = await Promise.all(
      attempts.map((attempt) => authRequest("/api/auth/sign-up/email", attempt)),
    );
    expect(responses.map((response) => response.status).sort()).toEqual([200, 409]);
    const winningIndex = responses.findIndex((response) => response.status === 200);
    ownerEmail = attempts[winningIndex].email;
    ownerPassword = attempts[winningIndex].password;
    ownerCookie = cookieHeader(responses[winningIndex]);
    expect(ownerCookie).toContain("better-auth.session_token=");

    const users = await getDb().select().from(user);
    const credentials = await getDb().select().from(account);
    expect(users).toHaveLength(1);
    expect(credentials).toHaveLength(1);
    expect(credentials[0]).toMatchObject({
      providerId: "credential",
      userId: users[0].id,
    });
    expect(credentials[0].password).not.toBe(ownerPassword);
    expect(credentials[0].password?.length).toBeGreaterThan(30);
  });

  // Found by the 0.2.0 sandbox smoke test: a signed-out visit logged a failed
  // request on every load, because "is anybody signed in?" was answered 401.
  // Asked with `optional=true` it is `200 null`, on that route alone, and a
  // client that never asks still gets the 401 it always read.
  it("answers the browser's signed-in question without a failure when asked to", async () => {
    expect((await authRequest("/api/v1/session")).status).toBe(401);
    const optional = await authRequest("/api/v1/session?optional=true");
    expect(optional.status).toBe(200);
    expect(await optional.json()).toBeNull();
    expect((await authRequest("/api/v1/accounts?optional=true")).status).toBe(401);
    const signedIn = await authRequest("/api/v1/session?optional=true", undefined, ownerCookie);
    expect(signedIn.status).toBe(200);
    expect(await signedIn.json()).toMatchObject({ user: { email: ownerEmail } });
  });

  // The cookie is HttpOnly, and Better Auth handed the same value back in JSON
  // to any script on the page. The smoke test read it out of both routes.
  it("hands no session token to page script from the session routes", async () => {
    for (const path of ["/api/auth/get-session", "/api/auth/list-sessions"]) {
      const response = await authRequest(path, undefined, ownerCookie);
      expect(response.status).toBe(200);
      const text = await response.text();
      expect(text, path).not.toMatch(/"token"/);
      expect(text.length, path).toBeGreaterThan(10);
    }
  });

  // An authorization link naming no client used to land on `/?error=…`, which
  // is the Overview with nothing on screen saying why.
  it("sends a failed flow to the page that explains it", async () => {
    const response = await authRequest("/api/auth/error?error=invalid_client");
    expect(response.status).toBe(302);
    expect(response.headers.get("location")).toBe("/auth-error?error=invalid_client");
  });

  // This deployment names nobody in ALLOWED_EMAILS, which is the single-user
  // configuration: one account exists, the setup code is spent, and the rule
  // admits no one else. A second person cannot get in even holding the code.
  it("uses the local session and admits nobody else while the rule is closed", async () => {
    const session = await authRequest("/api/v1/session", undefined, ownerCookie);
    expect(session.status).toBe(200);
    expect(await session.json()).toMatchObject({
      user: { email: ownerEmail },
      auth: {
        mode: "local",
        localPasswordConfigured: true,
        googleLinked: false,
      },
    });
    const methods = await authRequest("/api/auth/methods");
    expect(await methods.json()).toMatchObject({
      localRegistrationOpen: false,
      awaitingFirstAccount: false,
      setupTokenRequired: false,
    });
    const secondSignup = await authRequest("/api/auth/sign-up/email", {
      name: "Another Person",
      email: "another@example.com",
      password: "another-person-password",
      setupToken,
    });
    expect(secondSignup.status).toBe(403);
    // Both halves of the transitional envelope: the flat pair a 0.1.5 client
    // reads, and the nested `error` the browser's own reader looks inside.
    // Fourteen routes grew the pair and no test held it — a regression to
    // flat-only would pass every assertion that checks only the flat keys.
    expect(await secondSignup.json()).toMatchObject({
      code: "REGISTRATION_CLOSED",
      error: { code: "REGISTRATION_CLOSED" },
    });
    expect(await getDb().select().from(user)).toHaveLength(1);
  });

  it("refuses a malformed CSV stage request before it starts streaming", async () => {
    // A frames client still gets the status its request earned: once the first
    // frame goes out the status line is spent at 200, so a body that was never
    // a stage request has to be refused before that, as the commit route is.
    const response = await app.request("http://localhost:3000/api/v1/csv/stage", {
      method: "POST",
      headers: {
        cookie: ownerCookie,
        origin: "http://localhost:3000",
        "content-type": "application/json",
        accept: "text/event-stream",
      },
      body: JSON.stringify({ csv: "date,amount\n", fileName: "" }),
    });
    expect(response.status).toBe(422);
    expect(response.headers.get("content-type")).toMatch(/application\/json/);
    expect(await response.json()).toMatchObject({ error: { code: "VALIDATION_ERROR" } });
  });

  it("rejects cross-origin finance and session mutations", async () => {
    const financeMutation = await app.request("http://localhost:3000/api/v1/preferences", {
      method: "PUT",
      headers: {
        cookie: ownerCookie,
        origin: "https://attacker.example",
        "content-type": "application/json",
      },
      body: JSON.stringify({
        timezone: "UTC",
        defaultCurrency: "USD",
      }),
    });
    expect(financeMutation.status).toBe(403);
    expect(await financeMutation.json()).toMatchObject({
      error: { code: "CROSS_ORIGIN_REQUEST" },
    });

    const signOut = await app.request("http://localhost:3000/api/auth/sign-out", {
      method: "POST",
      headers: {
        cookie: ownerCookie,
        origin: "https://attacker.example",
        "content-type": "application/json",
      },
      body: "{}",
    });
    expect(signOut.status).toBe(403);

    const session = await authRequest("/api/v1/session", undefined, ownerCookie);
    expect(session.status).toBe(200);
  });

  it("rejects a wrong password and signs in with the configured password", async () => {
    const wrong = await authRequest("/api/auth/sign-in/email", {
      email: ownerEmail,
      password: "this-password-is-wrong",
    });
    expect(wrong.status).toBeGreaterThanOrEqual(400);

    const correct = await authRequest("/api/auth/sign-in/email", {
      email: ownerEmail,
      password: ownerPassword,
      rememberMe: true,
    });
    expect(correct.status).toBe(200);
    const cookie = cookieHeader(correct);
    expect(cookie).toContain("better-auth.session_token=");
    const session = await authRequest("/api/v1/session", undefined, cookie);
    expect(session.status).toBe(200);
  });

  /**
   * What the sign-in page does with an authorization it was handed: sign in,
   * then go back to the authorize address with the parameters it arrived with
   * (`src/client/App.tsx`). Google sign-in carries the same address as its
   * callback.
   */
  const signInAndContinue = async (authorize: Response) => {
    const signInPage = new URL(authorize.headers.get("location")!, "http://localhost:3000");
    expect(signInPage.pathname).toBe("/sign-in");
    const login = await authRequest("/api/auth/sign-in/email", {
      email: ownerEmail,
      password: ownerPassword,
    });
    expect(login.status).toBe(200);
    const session = cookieHeader(login);
    const continued = await authRequest(
      `/api/auth/mcp/authorize${signInPage.search}`,
      undefined,
      session,
    );
    expect(continued.status).toBe(302);
    const consentPage = new URL(continued.headers.get("location")!, "http://localhost:3000");
    return { consentPage, session };
  };

  it("completes local MCP authorization with a password and PKCE", async () => {
    const registration = await oauthClientRequest(
      "/api/auth/mcp/register",
      JSON.stringify({
        client_name: "Local authentication integration",
        redirect_uris: ["http://127.0.0.1:7777/callback"],
        token_endpoint_auth_method: "none",
        grant_types: ["authorization_code"],
        response_types: ["code"],
      }),
      "application/json",
    );
    expect([200, 201]).toContain(registration.status);
    const client = (await registration.json()) as { client_id: string };
    const verifier = "integration-local-auth-verifier-012345678901234567890123456789";
    const challenge = createHash("sha256").update(verifier).digest("base64url");
    const authorizeUrl = new URL("http://localhost:3000/api/auth/mcp/authorize");
    authorizeUrl.search = new URLSearchParams({
      client_id: client.client_id,
      redirect_uri: "http://127.0.0.1:7777/callback",
      response_type: "code",
      // Deliberately omit prompt=consent. The server must enforce consent even
      // for an untrusted dynamically registered client requesting write access.
      scope: "openid profile email ledger:write",
      state: "local-auth-integration",
      code_challenge: challenge,
      code_challenge_method: "S256",
    }).toString();
    const authorize = await app.request(authorizeUrl.toString());
    expect(authorize.status).toBe(302);
    expect(authorize.headers.get("location")).toContain("/sign-in?");

    const { consentPage, session } = await signInAndContinue(authorize);
    expect(consentPage.origin + consentPage.pathname).toBe("http://localhost:3000/oauth/consent");
    expect(consentPage.searchParams.get("scope")).toContain("ledger:write");
    const consentCode = consentPage.searchParams.get("consent_code");
    expect(consentCode).toBeTruthy();

    const consent = await authRequest(
      "/api/auth/oauth2/consent",
      { accept: true, consent_code: consentCode },
      session,
    );
    expect(consent.status).toBe(200);
    const consentPayload = (await consent.json()) as { redirectURI: string };
    const callback = new URL(consentPayload.redirectURI);
    expect(callback.origin + callback.pathname).toBe("http://127.0.0.1:7777/callback");
    expect(callback.searchParams.get("state")).toBe("local-auth-integration");
    const code = callback.searchParams.get("code");
    expect(code).toBeTruthy();

    const token = await oauthClientRequest(
      "/api/auth/mcp/token",
      new URLSearchParams({
        grant_type: "authorization_code",
        client_id: client.client_id,
        code: code!,
        redirect_uri: "http://127.0.0.1:7777/callback",
        code_verifier: verifier,
      }).toString(),
      "application/x-www-form-urlencoded",
    );
    expect(token.status).toBe(200);
    const tokenPayload = (await token.json()) as {
      access_token: string;
      token_type: string;
      scope: string;
    };
    expect(tokenPayload).toMatchObject({
      token_type: "Bearer",
      scope: "openid profile email ledger:write",
    });
    expect(tokenPayload.access_token.split(".")).toHaveLength(3);

    const mcp = await app.request("http://localhost:3000/mcp", {
      method: "POST",
      headers: {
        authorization: `Bearer ${tokenPayload.access_token}`,
        accept: "application/json, text/event-stream",
        "content-type": "application/json",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2025-11-25",
          capabilities: {},
          clientInfo: { name: "auth-integration", version: "1.0.0" },
        },
      }),
    });
    expect(mcp.status).toBe(200);
    expect(await mcp.json()).toMatchObject({
      jsonrpc: "2.0",
      id: 1,
      result: { serverInfo: { name: "simple-balance" } },
    });
  });

  /**
   * One client through its whole life: approved, refreshed, revoked, swept.
   *
   * Three promises meet here. The consent screen is told where the code goes
   * and whose ledger it grants, because the client's name is only its own
   * claim. A refresh retires the refresh token it was made with in the same
   * response that hands out the new one, so a leaked token stops working the
   * moment its owner uses theirs. And a client somebody once approved is never
   * swept as an abandoned registration, even after its consent and tokens are
   * revoked, because ChatGPT keeps one client per connection and reconnects
   * with it.
   */
  it("keeps an approved client through revocation, and rotates its refresh token", async () => {
    const redirect = "http://127.0.0.1:7788/callback";
    const registration = await oauthClientRequest(
      "/api/auth/mcp/register",
      JSON.stringify({
        client_name: "Lifecycle client",
        redirect_uris: [redirect],
        token_endpoint_auth_method: "none",
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
      }),
      "application/json",
    );
    const client = (await registration.json()) as { client_id: string };
    const verifier = "integration-lifecycle-verifier-01234567890123456789012345678901";
    const authorizeUrl = new URL("http://localhost:3000/api/auth/mcp/authorize");
    authorizeUrl.search = new URLSearchParams({
      client_id: client.client_id,
      redirect_uri: redirect,
      response_type: "code",
      scope: "openid profile email offline_access ledger:read",
      state: "lifecycle",
      code_challenge: createHash("sha256").update(verifier).digest("base64url"),
      code_challenge_method: "S256",
    }).toString();
    const authorize = await app.request(authorizeUrl.toString());
    const { consentPage, session } = await signInAndContinue(authorize);
    const consentCode = consentPage.searchParams.get("consent_code")!;

    const described = await authRequest(
      `/api/auth/oauth2/consent-request?consent_code=${encodeURIComponent(consentCode)}`,
      undefined,
      session,
    );
    expect(described.status).toBe(200);
    expect(await described.json()).toMatchObject({
      clientName: "Lifecycle client",
      redirectHost: "127.0.0.1",
      redirectIsLoopback: true,
      accountEmail: ownerEmail,
    });

    const { oauthAccessToken, oauthClient, oauthConsent, oauthRefreshToken } =
      await import("../../src/server/db/schema.js");
    const { and, eq, isNull } = await import("drizzle-orm");
    const clientRow = async () =>
      (
        await getDb().select().from(oauthClient).where(eq(oauthClient.clientId, client.client_id))
      )[0];
    expect((await clientRow())?.firstAuthorizedAt).toBeNull();

    const consent = await authRequest(
      "/api/auth/oauth2/consent",
      { accept: true, consent_code: consentCode },
      session,
    );
    expect(consent.status).toBe(200);
    expect((await clientRow())?.firstAuthorizedAt).toBeInstanceOf(Date);
    const code = new URL(
      ((await consent.json()) as { redirectURI: string }).redirectURI,
    ).searchParams.get("code")!;

    const tokenRequest = (fields: Record<string, string>) =>
      oauthClientRequest(
        "/api/auth/mcp/token",
        new URLSearchParams({ client_id: client.client_id, ...fields }).toString(),
        "application/x-www-form-urlencoded",
      );
    const first = (await (
      await tokenRequest({
        grant_type: "authorization_code",
        code,
        redirect_uri: redirect,
        code_verifier: verifier,
      })
    ).json()) as { access_token: string; refresh_token: string };
    expect(first.refresh_token).toBeTruthy();

    const refreshed = await tokenRequest({
      grant_type: "refresh_token",
      refresh_token: first.refresh_token,
    });
    expect(refreshed.status).toBe(200);
    const second = (await refreshed.json()) as { access_token: string; refresh_token: string };
    expect(second.refresh_token).not.toBe(first.refresh_token);

    const call = (accessToken: string) =>
      app.request("http://localhost:3000/mcp", {
        method: "POST",
        headers: {
          authorization: `Bearer ${accessToken}`,
          accept: "application/json, text/event-stream",
          "content-type": "application/json",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: {
            protocolVersion: "2025-11-25",
            capabilities: {},
            clientInfo: { name: "lifecycle", version: "1.0.0" },
          },
        }),
      });
    expect((await call(first.access_token)).status).toBe(401);
    expect((await call(second.access_token)).status).toBe(200);
    expect(
      await getDb()
        .select({ id: oauthAccessToken.id })
        .from(oauthAccessToken)
        .where(eq(oauthAccessToken.clientId, client.client_id)),
    ).toHaveLength(1);

    // A client whose reply was lost asks again with the token it still has, and
    // is given the reply it missed rather than a second set.
    const retried = await tokenRequest({
      grant_type: "refresh_token",
      refresh_token: first.refresh_token,
    });
    expect(retried.status).toBe(200);
    const repeated = (await retried.json()) as typeof second;
    expect(repeated.refresh_token).toBe(second.refresh_token);
    expect((await call(repeated.access_token)).status).toBe(200);

    // Several refreshes presenting one token at once. One rotates it, and the
    // rest are told the same or refused: never a second chain.
    const raced = await Promise.all(
      Array.from({ length: 6 }, () =>
        tokenRequest({ grant_type: "refresh_token", refresh_token: second.refresh_token }),
      ),
    );
    expect(raced.filter((each) => each.status !== 200 && each.status !== 400)).toEqual([]);
    const replies = (await Promise.all(
      raced.filter((each) => each.status === 200).map((each) => each.json()),
    )) as (typeof second)[];
    expect(new Set(replies.map((reply) => reply.refresh_token)).size).toBe(1);
    const third = replies[0]!;
    expect((await call(third.access_token)).status).toBe(200);
    const live = () =>
      getDb()
        .select({ id: oauthRefreshToken.id })
        .from(oauthRefreshToken)
        .where(
          and(eq(oauthRefreshToken.clientId, client.client_id), isNull(oauthRefreshToken.revoked)),
        );
    expect(await live()).toHaveLength(1);

    // A used token presented after that window is somebody else's copy, or this
    // client is not the only one holding it. Either way everything it led to
    // goes, the token in use included, and the agent has to be approved again.
    await getDb()
      .update(oauthRefreshToken)
      .set({ rotationReplayExpiresAt: new Date(Date.now() - 1_000) })
      .where(eq(oauthRefreshToken.clientId, client.client_id));
    const replayed = await tokenRequest({
      grant_type: "refresh_token",
      refresh_token: first.refresh_token,
    });
    expect(replayed.status).toBe(400);
    expect(await replayed.json()).toMatchObject({ error: "invalid_grant" });
    expect((await call(third.access_token)).status).toBe(401);
    expect(await live()).toHaveLength(0);

    // Revoked, and old enough to be swept: still kept, because it was used.
    await getDb().delete(oauthAccessToken).where(eq(oauthAccessToken.clientId, client.client_id));
    await getDb().delete(oauthConsent).where(eq(oauthConsent.clientId, client.client_id));
    const old = new Date(Date.now() - 48 * 60 * 60 * 1000);
    await getDb()
      .update(oauthClient)
      .set({ createdAt: old })
      .where(eq(oauthClient.clientId, client.client_id));
    const { pruneAbandonedClients } = await import("../../src/server/services/connected-apps.js");
    await pruneAbandonedClients();
    expect(await clientRow()).toBeDefined();
  });

  it.each([
    ["no body at all", undefined],
    ["a truncated object", "{"],
    ["something that is not JSON", "not json"],
  ])("answers 400 rather than 500 for %s", async (_label, raw) => {
    const response = await app.request("http://localhost:3000/api/v1/accounts", {
      method: "POST",
      headers: {
        origin: "http://localhost:3000",
        "x-forwarded-for": fromNewClient(),
        "content-type": "application/json",
        cookie: ownerCookie,
      },
      body: raw,
    });
    expect(response.status).toBe(400);
    // `MALFORMED_BODY` rather than `VALIDATION_ERROR`, which is the code a
    // service raises and which is 422. One code meaning both statuses put the
    // difference in the status and not in the code, which is backwards: 400
    // means the request was never a request, and 422 means it was a well-formed
    // one the ledger refused. A caller can retry neither and explain only the
    // second.
    expect(await response.json()).toMatchObject({
      error: { code: "MALFORMED_BODY" },
    });
  });

  it.each(["/api/v1/does-not-exist", "/api/v1/transactions/", "/api/v1/accounts/"])(
    "answers a JSON 404 for the unmatched path %s",
    async (path) => {
      const response = await authRequest(path, undefined, ownerCookie);
      expect(response.status).toBe(404);
      expect(response.headers.get("content-type")).toContain("application/json");
      expect(await response.json()).toMatchObject({ error: { code: "NOT_FOUND" } });
    },
  );

  it("tells caches not to keep a response carrying a session token", async () => {
    const sessions = await authRequest("/api/auth/list-sessions", undefined, ownerCookie);
    expect(sessions.status).toBe(200);
    expect(sessions.headers.get("cache-control")).toBe("no-store");
  });

  it("leaves the public signing keys cacheable", async () => {
    const jwks = await authRequest("/api/auth/mcp/jwks");
    expect(jwks.status).toBe(200);
    expect(jwks.headers.get("cache-control")).toBe("public, max-age=300");
  });

  it("answers a malformed consent cookie without a 500", async () => {
    const response = await app.request("http://localhost:3000/api/auth/oauth2/consent-request", {
      headers: {
        origin: "http://localhost:3000",
        "x-forwarded-for": fromNewClient(),
        cookie: `${ownerCookie}; oidc_consent_prompt=%zz`,
      },
    });
    expect(response.status).toBeLessThan(500);
  });
});
