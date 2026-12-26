import { createHash, randomBytes } from "node:crypto";
import { vi } from "vitest";
import { scratchDatabase } from "./scratch-database.js";

/**
 * A deployment as it runs in production, and an agent signing in to it over
 * the routes an agent uses, for the tests about that flow.
 */
export const BASE = "http://localhost:3000";
export const REDIRECT = "http://127.0.0.1:7777/callback";
const ENVIRONMENT = {
  APP_BASE_URL: BASE,
  AUTH_SECRET: "agent-sign-in-secret-at-least-32-characters",
  AUTH_MODE: "local",
  ALLOWED_EMAILS: "agents.test",
  NODE_ENV: "production",
  TRUST_PROXY: "true",
};

type App = (typeof import("../../../src/server/api.js"))["default"];
type Tokens = { access_token: string; refresh_token?: string; scope: string; id_token?: string };

/** The cookies a response sets, as the browser would send them back. */
export const cookiesOf = (response: Response) =>
  response.headers
    .getSetCookie()
    .map((value) => value.split(";", 1)[0])
    .join("; ");

export function agentDeployment(label: string) {
  const database = scratchDatabase(label);
  const before = { ...process.env };
  let app: App;
  let clients = 0;
  let set: Record<string, string> = {};

  /**
   * From an address of its own each time, because sign-in is limited per
   * address and the person at the other end of each of these is a different one.
   */
  const request = (path: string, init: RequestInit & { cookie?: string } = {}) => {
    const headers = new Headers(init.headers);
    if (init.cookie) headers.set("cookie", init.cookie);
    if (init.method === "POST" && !headers.has("origin")) headers.set("origin", BASE);
    if (!headers.has("x-forwarded-for")) {
      clients = (clients % 250) + 1;
      headers.set("x-forwarded-for", `198.51.100.${clients}`);
    }
    return app.request(new URL(path, BASE).toString(), { ...init, headers });
  };
  const json = (path: string, body: unknown, cookie?: string) =>
    request(path, {
      method: "POST",
      cookie,
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
  const form = (path: string, fields: Record<string, string>) =>
    request(path, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams(fields).toString(),
    });

  const register = async (name = "Rollout agent") => {
    const response = await json("/api/auth/mcp/register", {
      client_name: name,
      redirect_uris: [REDIRECT],
    });
    return ((await response.json()) as { client_id: string }).client_id;
  };

  const authorization = (clientId: string, verifier: string, scope: string) =>
    new URLSearchParams({
      client_id: clientId,
      redirect_uri: REDIRECT,
      response_type: "code",
      scope,
      state: "kept",
      code_challenge: createHash("sha256").update(verifier).digest("base64url"),
      code_challenge_method: "S256",
    });

  /** Asks for access as far as the consent screen, and returns the code it was given. */
  const askConsent = async (clientId: string, cookie: string, scope: string) => {
    const verifier = randomBytes(32).toString("base64url");
    const parameters = authorization(clientId, verifier, scope);
    const response = await request(`/api/auth/mcp/authorize?${parameters}`, { cookie });
    const page = new URL(response.headers.get("location")!, BASE);
    return { consentCode: page.searchParams.get("consent_code")!, verifier, page };
  };

  const answer = (consentCode: string, cookie: string, accept = true, access?: string) =>
    json("/api/auth/oauth2/consent", { accept, access, consent_code: consentCode }, cookie);

  return {
    request,
    json,
    form,
    register,
    authorization,
    askConsent,
    answer,

    async start(environment: Record<string, string> = {}) {
      set = { ...ENVIRONMENT, ...environment };
      Object.assign(process.env, set);
      await database.create();
      vi.resetModules();
      ({ default: app } = await import("../../../src/server/api.js"));
    },
    async stop() {
      const { closeDb } = await import("../../../src/server/db/client.js");
      await closeDb();
      await database.drop();
      for (const name of Object.keys(set)) {
        if (before[name] === undefined) delete process.env[name];
        else process.env[name] = before[name];
      }
      vi.resetModules();
    },

    /** Creates an account and returns its session cookie and id. */
    async person(name: string) {
      const response = await json("/api/auth/sign-up/email", {
        name,
        email: `${name}@agents.test`,
        password: "a-long-enough-password",
      });
      const cookie = cookiesOf(response);
      const { user } = (await response.json()) as { user: { id: string } };
      return { cookie, userId: user.id };
    },

    /** Approves an agent as this person, and returns the code it would trade. */
    async approve(cookie: string, scope: string, clientId: string, access?: string) {
      const { consentCode, verifier } = await askConsent(clientId, cookie, scope);
      const approved = await answer(consentCode, cookie, true, access);
      const { redirectURI } = (await approved.json()) as { redirectURI: string };
      return {
        grant_type: "authorization_code",
        client_id: clientId,
        code: new URL(redirectURI).searchParams.get("code")!,
        redirect_uri: REDIRECT,
        code_verifier: verifier,
      };
    },

    /** `access` is the level they chose on the screen, where they chose one. */
    async connect(
      cookie: string,
      scope = "openid offline_access ledger:read",
      clientId?: string,
      access?: string,
    ) {
      const client = clientId ?? (await register());
      const response = await form(
        "/api/auth/mcp/token",
        await this.approve(cookie, scope, client, access),
      );
      return { clientId: client, tokens: (await response.json()) as Tokens };
    },

    async refresh(clientId: string, refreshToken: string, more: Record<string, string> = {}) {
      const response = await form("/api/auth/mcp/token", {
        grant_type: "refresh_token",
        client_id: clientId,
        refresh_token: refreshToken,
        ...more,
      });
      const body = (await response.json()) as Tokens & { error?: string };
      return { status: response.status, ...body };
    },

    /** A request as a program makes one: a token, and neither a cookie nor an Origin. */
    program(accessToken: string, method: string, path: string, body?: unknown) {
      return app.request(new URL(path, BASE).toString(), {
        method,
        headers: {
          authorization: `Bearer ${accessToken}`,
          ...(method === "GET" ? {} : { "content-type": "application/json" }),
        },
        ...(method === "GET" ? {} : { body: JSON.stringify(body ?? {}) }),
      });
    },

    /** The status `/mcp` answers this token with: 200 for a grant that stands. */
    async mcp(accessToken: string) {
      const response = await request("/mcp", {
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
            clientInfo: { name: "agent-sign-in", version: "1.0.0" },
          },
        }),
      });
      await response.text();
      return response.status;
    },
  };
}
