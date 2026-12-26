import type { Page } from "@playwright/test";
import { createHash, randomBytes, randomUUID } from "node:crypto";

export const REDIRECT = "http://127.0.0.1:7777/callback";
const EVERYTHING = "openid offline_access ledger:read ledger:stage ledger:write";

/**
 * An agent asking to be let in, over the routes one uses: `authorize` is where
 * it sends the person's browser, and `signIn` trades the code that comes back.
 *
 * Its requests go from here and not from the page, whose own carry the
 * person's cookie and would be answered as theirs.
 */
export async function askingAgent(origin: string, name: string) {
  const call = async (path: string, init: RequestInit) => {
    const response = await fetch(new URL(path, origin), init);
    return { status: response.status, body: await response.json() };
  };
  const registered = await call("/api/auth/mcp/register", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ client_name: name, redirect_uris: [REDIRECT] }),
  });
  const clientId = registered.body.client_id as string;
  const verifier = randomBytes(32).toString("base64url");
  const authorize = `/api/auth/mcp/authorize?${new URLSearchParams({
    client_id: clientId,
    redirect_uri: REDIRECT,
    response_type: "code",
    scope: EVERYTHING,
    state: "kept",
    code_challenge: createHash("sha256").update(verifier).digest("base64url"),
    code_challenge_method: "S256",
  })}`;
  const signIn = async (returnedTo: string) => {
    const { body } = await call("/api/auth/mcp/token", {
      method: "POST",
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code: new URL(returnedTo).searchParams.get("code")!,
        redirect_uri: REDIRECT,
        client_id: clientId,
        code_verifier: verifier,
      }),
    });
    const asAgent = (path: string, data?: unknown) =>
      call(path, {
        method: data ? "POST" : "GET",
        headers: {
          authorization: `Bearer ${body.access_token}`,
          "content-type": "application/json",
        },
        ...(data ? { body: JSON.stringify(data) } : {}),
      });
    return { scope: body.scope as string, asAgent };
  };
  return { clientId, authorize, signIn };
}

/**
 * One the signed-in person has let propose, with a row of its own waiting: what
 * an agent's page needs to have something on it. Returns the id its page is at.
 */
export async function connectedAgent(page: Page, draft: Record<string, unknown>) {
  const { origin } = new URL(page.url());
  const { clientId, authorize, signIn } = await askingAgent(origin, "Kitchen agent");
  const sent = await page.request.get(authorize, { maxRedirects: 0 });
  const screen = new URL(sent.headers().location!, origin);
  const answered = await page.request.post("/api/auth/oauth2/consent", {
    data: {
      accept: true,
      access: "ledger:stage",
      consent_code: screen.searchParams.get("consent_code"),
    },
    headers: { Origin: origin },
  });
  const { asAgent } = await signIn((await answered.json()).redirectURI);
  const { status } = await asAgent("/api/v1/staged-transactions", {
    draft,
    idempotencyKey: randomUUID(),
  });
  if (status !== 201) throw new Error(`the agent's row was answered with ${status}`);
  return clientId;
}
