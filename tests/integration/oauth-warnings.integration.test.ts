import { randomBytes } from "node:crypto";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { agentDeployment, BASE, REDIRECT } from "./support/agent-sign-in.js";

/**
 * What an agent may still say when it signs in and a later release will refuse.
 *
 * 0.2.2 took all of it, so each of these is taken, and the server's log says
 * who has to change before it is not. A host is said once in a process, so each
 * test names one of its own.
 */
const connection = process.env.TEST_DATABASE_URL;
const integration = describe.skipIf(!connection);

integration("an agent whose sign-in will be refused later", () => {
  const deployment = agentDeployment("oauth_warnings");
  const written = vi.spyOn(console, "warn").mockImplementation(() => {});
  const warnings = () =>
    written.mock.calls.map(([line]) => String(line)).filter((line) => line.startsWith("An agent"));
  let cookie: string;

  beforeAll(async () => {
    await deployment.start();
    ({ cookie } = await deployment.person("warned"));
  });
  afterEach(() => written.mockClear());
  afterAll(async () => {
    written.mockRestore();
    await deployment.stop();
  });

  const register = async (...redirects: string[]) => {
    const response = await deployment.json("/api/auth/mcp/register", {
      client_name: "Workflows",
      redirect_uris: redirects,
    });
    return {
      status: response.status,
      clientId: ((await response.json()) as { client_id: string }).client_id,
    };
  };
  const authorize = (clientId: string, over: Record<string, string>, signedIn = cookie) => {
    const parameters = deployment.authorization(
      clientId,
      randomBytes(32).toString("base64url"),
      "openid ledger:read",
    );
    for (const [name, value] of Object.entries(over)) parameters.set(name, value);
    return deployment.request(`/api/auth/mcp/authorize?${parameters}`, { cookie: signedIn });
  };

  it("registers over plain http, and the log names the host and nothing else of it", async () => {
    const address = "http://n8n.example:5678/callback?key=secret";
    expect(await register(address, address)).toMatchObject({ status: 201 });
    expect(warnings()).toEqual([
      "An agent comes back to n8n.example:5678 over plain http, which anybody on the way can read. A later release will refuse it. Give the agent an https address.",
    ]);
    expect(await register("nope")).toMatchObject({ status: 201 });
    expect(warnings().at(-1)).toMatch(/not a URL.*Update the agent/);
  });

  it("says it of an agent registered before, which will not register again, and once", async () => {
    const address = "http://192.168.1.20:5678/callback";
    const { registerOauthClient } = await import("../../src/server/services/connected-apps.js");
    // As 0.2.2 left it: a row, and nothing said.
    const { clientId } = await registerOauthClient({ name: "Old", redirectUris: [address] });
    expect((await authorize(clientId, { redirect_uri: address })).status).toBe(302);
    expect((await authorize(clientId, { redirect_uri: address })).status).toBe(302);
    expect(warnings()).toEqual([expect.stringContaining("192.168.1.20:5678")]);
  });

  it("says nothing of an address on the agent's own machine, over https, or in an app", async () => {
    await register(
      REDIRECT,
      "http://localhost:9999/cb",
      "http://[::1]:9999/cb",
      "https://claude.ai/api/mcp/auth_callback",
      "cursor://anysphere.cursor-mcp/oauth/callback",
    );
    expect(warnings()).toEqual([]);
  });

  it("lets in an agent that names another server, to this one, and says so", async () => {
    const { clientId } = await register(REDIRECT);
    const page = await authorize(clientId, { resource: "https://elsewhere.example/mcp" });
    expect(page.headers.get("location")).toContain("/oauth/consent?");
    expect(warnings()).toEqual([
      "An agent asked for access to elsewhere.example and was given it to localhost:3000, which is this server. A later release will refuse it. Check the address the agent has, and APP_BASE_URL.",
    ]);
    // Somebody who has to sign in first is sent on without it, so it is read now.
    const signIn = await authorize(clientId, { resource: "https://signed-out.example" }, "");
    expect(signIn.headers.get("location")).toContain("/sign-in?");
    expect(warnings().at(-1)).toContain("signed-out.example");
  });

  it("says so of one that only ever refreshes", async () => {
    const { clientId, tokens } = await deployment.connect(cookie);
    expect(warnings()).toEqual([]);
    const refreshed = await deployment.form("/api/auth/mcp/token", {
      grant_type: "refresh_token",
      client_id: clientId,
      refresh_token: tokens.refresh_token!,
      resource: "https://refreshing.example/mcp",
    });
    expect(refreshed.status).toBe(200);
    expect(warnings()).toHaveLength(1);
    expect(warnings()[0]).toContain("refreshing.example");
  });

  it("says nothing of one that names this server, however it writes the path", async () => {
    const { clientId } = await register(REDIRECT);
    for (const resource of [`${BASE}/mcp`, `${BASE}/mcp/`, BASE, `${BASE}/`]) {
      await authorize(clientId, { resource });
    }
    expect(warnings()).toEqual([]);
  });

  it("says nothing of a registration or a refresh that was refused", async () => {
    expect(await register("http://refused.example/cb", "javascript:alert(1)")).toMatchObject({
      status: 400,
    });
    const refused = await deployment.form("/api/auth/mcp/token", {
      grant_type: "refresh_token",
      client_id: "nobody",
      refresh_token: "nothing",
      resource: "https://refused.example/mcp",
    });
    expect(refused.status).toBe(400);
    expect(warnings()).toEqual([]);
  });
});
