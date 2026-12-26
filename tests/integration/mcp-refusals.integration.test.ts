import { createHash, randomBytes } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { requestBodyLimit } from "../../src/server/http-security.js";
import { agentDeployment, BASE } from "./support/agent-sign-in.js";

/**
 * What an agent is told when it is turned away, over the routes an agent uses.
 *
 * Asked of a running deployment with a token it really issued, because every
 * one of these is decided between the OAuth library, the transport and this
 * product's own handlers, and none of the three can be read for the answer.
 */
const integration = describe.skipIf(!process.env.TEST_DATABASE_URL);

integration("an agent that is turned away", () => {
  const deployment = agentDeployment("mcp_refusals");
  let person: { cookie: string; userId: string };
  let token: string;

  const call = (authorization: string | null, headers: Record<string, string> = {}) =>
    deployment.request("/mcp", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        ...(authorization === null ? {} : { authorization }),
        ...headers,
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });

  beforeAll(async () => {
    await deployment.start();
    person = await deployment.person("owner");
    token = (await deployment.connect(person.cookie)).tokens.access_token;
  }, 120_000);
  afterAll(async () => {
    await deployment.stop();
  });

  /**
   * RFC 6750 §3.1. Without the word a client whose token ran out cannot tell
   * that apart from never having signed in, and starts a whole new approval
   * where its refresh token would have done.
   */
  it("is told its token is no good, and only when it sent one", async () => {
    expect((await call(`Bearer ${token}`)).status).toBe(200);
    for (const sent of ["Bearer garbage", `Bearer ${token.slice(0, -4)}AAAA`]) {
      const refused = await call(sent);
      expect(refused.status, sent).toBe(401);
      const challenge = refused.headers.get("www-authenticate") ?? "";
      expect(challenge, sent).toMatch(/^Bearer error="invalid_token", resource_metadata="/);
      const body = (await refused.json()) as { error: Record<string, unknown> };
      expect(body.error["www-authenticate"], sent).toBe(challenge);
    }
    // Nothing was sent that could have been a token, and the RFC says to give
    // no reason then.
    for (const none of [null, "", "Basic b3duZXI6cGFzc3dvcmQ="]) {
      const refused = await call(none);
      expect(refused.status, String(none)).toBe(401);
      expect(refused.headers.get("www-authenticate"), String(none)).not.toContain("error=");
    }
  });

  /**
   * The body limit is shared with the REST routes and answers in their
   * envelope, which an MCP client reads as a reply that is not JSON-RPC at all.
   */
  it("reads a request that is too large as JSON-RPC, with the limit in it", async () => {
    const limit = requestBodyLimit("/mcp");
    const refused = await call(`Bearer ${token}`, { "content-length": String(limit + 1) });
    expect(refused.status).toBe(413);
    expect(await refused.json()).toEqual({
      jsonrpc: "2.0",
      id: null,
      error: {
        code: -32_000,
        message: `Request body exceeds the ${limit}-byte limit`,
        data: { code: "PAYLOAD_TOO_LARGE", details: { limit } },
      },
    });
    const unreadable = await call(`Bearer ${token}`, { "content-length": "twelve" });
    expect(unreadable.status).toBe(400);
    expect(await unreadable.json()).toMatchObject({
      jsonrpc: "2.0",
      error: { code: -32_000, data: { code: "INVALID_CONTENT_LENGTH" } },
    });
  });

  /**
   * A redirect address may carry a query of its own, and a second `?` made the
   * whole of what came back one value of the first parameter: no error the
   * client could see, and no state to match to the sign-in it was waiting on.
   */
  it("is sent back with the reason and its state, beside a query of its own", async () => {
    const address = "http://127.0.0.1:7777/callback?client=par";
    const registered = await deployment.json("/api/auth/mcp/register", {
      client_name: "Keeps a query",
      redirect_uris: [address],
    });
    const { client_id: clientId } = (await registered.json()) as { client_id: string };
    const authorize = async (scope: string) => {
      const response = await deployment.request(
        `/api/auth/mcp/authorize?${new URLSearchParams({
          client_id: clientId,
          redirect_uri: address,
          response_type: "code",
          scope,
          state: "kept",
          code_challenge: createHash("sha256").update(randomBytes(32)).digest("base64url"),
          code_challenge_method: "S256",
        })}`,
        { cookie: person.cookie },
      );
      return new URL(response.headers.get("location")!, BASE);
    };
    const consent = await authorize("ledger:read");
    const denied = await deployment.answer(
      consent.searchParams.get("consent_code")!,
      person.cookie,
      false,
    );
    const { redirectURI } = (await denied.json()) as { redirectURI: string };
    for (const [returned, error] of [
      [new URL(redirectURI), "access_denied"],
      [await authorize("ledger:everything"), "invalid_scope"],
    ] as const) {
      expect(returned.origin + returned.pathname, error).toBe("http://127.0.0.1:7777/callback");
      expect(returned.searchParams.get("client"), error).toBe("par");
      expect(returned.searchParams.get("error"), error).toBe(error);
      expect(returned.searchParams.get("state"), error).toBe("kept");
    }
  });

  /**
   * The code in the consent page's address names a question nobody has
   * answered yet. Better Auth 1.6 kept the request under the same code it
   * would later trade, so whoever could read that address had the tokens.
   */
  it("cannot trade the code in the consent page's address for a token", async () => {
    const clientId = await deployment.register("In a hurry");
    const { consentCode, verifier } = await deployment.askConsent(
      clientId,
      person.cookie,
      "ledger:write",
    );
    const traded = await deployment.form("/api/auth/mcp/token", {
      grant_type: "authorization_code",
      client_id: clientId,
      code: consentCode,
      redirect_uri: "http://127.0.0.1:7777/callback",
      code_verifier: verifier,
    });
    expect(traded.status).toBe(400);
    expect(await traded.json()).toMatchObject({ error: "invalid_grant" });
    // Trying cost the person nothing: the question is still theirs to answer.
    expect((await deployment.answer(consentCode, person.cookie)).status).toBe(200);
  });

  /** The consent screen draws this name inside a sentence of its own. */
  it("has a name the consent screen can draw, however it was sent", async () => {
    for (const [sent, shown] of [
      // The two hundredth unit is the first half of the emoji.
      [`${"a".repeat(199)}\u{1F600}`, "a".repeat(199)],
      ["\u2069\u202Eevil", "evil"],
      ["\u202E", "Unnamed MCP client"],
    ] as const) {
      const { consentCode } = await deployment.askConsent(
        await deployment.register(sent),
        person.cookie,
        "ledger:read",
      );
      const asked = await deployment.request(
        `/api/auth/oauth2/consent-request?consent_code=${consentCode}`,
        { cookie: person.cookie },
      );
      expect(await asked.json()).toMatchObject({ clientName: shown });
    }
  });

  /**
   * Registration is open to anybody, so a character PostgreSQL will not store
   * was a 500 and an error in the log for whoever cared to send one.
   */
  it("can register whatever control characters its details hold", async () => {
    const nul = "\u0000";
    for (const details of [
      { client_name: `a${nul}b` },
      { redirect_uris: [`http://127.0.0.1:7777/call${nul}back`] },
      { logo_uri: `http://127.0.0.1/${nul}` },
      { contacts: [nul], software_id: nul, metadata: { [nul]: nul } },
    ]) {
      const response = await deployment.json("/api/auth/mcp/register", {
        client_name: "Holds a NUL",
        redirect_uris: ["http://127.0.0.1:7777/callback"],
        ...details,
      });
      expect(response.status, JSON.stringify(details)).toBeLessThan(500);
    }
  });
});
