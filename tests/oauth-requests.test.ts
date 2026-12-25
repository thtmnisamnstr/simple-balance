import { describe, expect, it } from "vitest";
import {
  authorizeParameters,
  authorizeRequest,
  consentRequest,
  pagePath,
  tokenFields,
  tokenRequest,
} from "../src/server/oauth-requests.js";

/**
 * The requests agents send, turned into the ones Better Auth 1.7 takes.
 *
 * Every case here is something 0.2.2 accepted and 1.7 on its own refuses or
 * reads differently, so each is an agent that would have stopped working.
 */
const BASE = "http://localhost:3000";
const authorize = (query: string) => {
  const url = new URL(`${BASE}/api/auth/mcp/authorize?${query}`);
  return authorizeParameters(url);
};
const token = (body: string, headers: Record<string, string> = {}) =>
  new Request(`${BASE}/api/auth/mcp/token`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded", ...headers },
    body,
  });

describe("an authorization request", () => {
  it("asks for reading when the agent names no scope", () => {
    // The library reads silence as every scope there is, writing included.
    for (const query of ["client_id=a", "client_id=a&scope=", "client_id=a&scope=%20"]) {
      expect(authorize(query).get("scope")).toBe("openid profile email ledger:read");
    }
    expect(authorize("scope=ledger%3Awrite").get("scope")).toBe("ledger:write");
  });

  it("drops what this server does not act on", () => {
    const kept = authorize(
      "client_id=a&redirect_uri=b&response_type=code&state=s&code_challenge=c" +
        "&code_challenge_method=S256&nonce=n&scope=openid&resource=https%3A%2F%2Fx%2Fmcp" +
        "&prompt=none&max_age=0&request_uri=urn%3Ax&anything=else",
    );
    expect([...kept.keys()].sort()).toEqual([
      "client_id",
      "code_challenge",
      "code_challenge_method",
      "nonce",
      "redirect_uri",
      "response_type",
      "scope",
      "state",
    ]);
  });

  it("always asks for consent, and always as a browser", () => {
    const incoming = new Request(`${BASE}/api/auth/mcp/authorize?client_id=a&prompt=none`, {
      headers: { accept: "application/json", "sec-fetch-mode": "cors", cookie: "session=1" },
    });
    const request = authorizeRequest(incoming, authorize("client_id=a&prompt=none"));
    const url = new URL(request.url);
    expect(url.pathname).toBe("/api/auth/oauth2/authorize");
    expect(url.searchParams.getAll("prompt")).toEqual(["consent"]);
    expect(request.headers.get("accept")).toBe("text/html");
    expect(request.headers.has("sec-fetch-mode")).toBe(false);
    expect(request.headers.get("cookie")).toBe("session=1");
  });
});

describe("a token request", () => {
  it("is read the same from a form, a JSON body and a Basic header", async () => {
    const expected = { grant_type: "refresh_token", client_id: "a", refresh_token: "r" };
    expect(
      await tokenFields(token("grant_type=refresh_token&client_id=a&refresh_token=r")),
    ).toEqual(expected);
    expect(
      await tokenFields(token(JSON.stringify(expected), { "content-type": "application/json" })),
    ).toEqual(expected);
    const basic = Buffer.from("a:s%3Aecret").toString("base64");
    expect(
      await tokenFields(
        token("grant_type=refresh_token&refresh_token=r", { authorization: `Basic ${basic}` }),
      ),
    ).toEqual({ ...expected, client_secret: "s:ecret" });
  });

  it("reads as empty rather than failing on a body that is not one", async () => {
    for (const [body, type] of [
      ["{", "application/json"],
      ["null", "application/json"],
      ["[1]", "application/json"],
      ['{"code":{"a":1},"client_id":7}', "application/json"],
      ["", "application/x-www-form-urlencoded"],
    ] as const) {
      expect(await tokenFields(token(body, { "content-type": type })), body).toEqual({});
    }
    expect(await tokenFields(token("", { authorization: "Basic %%%" }))).toEqual({});
    const badEscape = Buffer.from("a%zz:b").toString("base64");
    expect(await tokenFields(token("", { authorization: `Basic ${badEscape}` }))).toEqual({});
  });

  it("goes on as a form without the headers the library refuses", async () => {
    const incoming = token("ignored=1", {
      authorization: "Bearer stray",
      dpop: "x",
      cookie: "s=1",
    });
    const request = tokenRequest(
      incoming,
      { grant_type: "authorization_code", code: "c", client_id: "a" },
      false,
    );
    expect(new URL(request.url).pathname).toBe("/api/auth/oauth2/token");
    for (const header of ["authorization", "dpop", "cookie"]) {
      expect(request.headers.has(header), header).toBe(false);
    }
    expect(await request.text()).toBe("grant_type=authorization_code&code=c&client_id=a");
  });

  it("keeps a secret only for a client that was given one", async () => {
    const fields = { grant_type: "refresh_token", client_id: "a", client_secret: "s" };
    expect(await tokenRequest(token(""), fields, true).text()).toContain("client_secret=s");
    expect(await tokenRequest(token(""), fields, false).text()).not.toContain("client_secret");
  });
});

describe("an answer to the consent screen", () => {
  it("gives the library the request it signed, whole, and names what is granted", async () => {
    const incoming = new Request(`${BASE}/api/auth/oauth2/consent`, {
      method: "POST",
      headers: { "content-type": "application/json", cookie: "session=1" },
      body: JSON.stringify({ accept: true, consent_code: "abc" }),
    });
    const request = consentRequest(incoming, true, {
      signedQuery: "client_id=a&exp=1&sig=x%3D",
      scopes: ["openid", "ledger:read"],
    });
    expect(await request.json()).toEqual({
      accept: true,
      scope: "openid ledger:read",
      oauth_query: "client_id=a&exp=1&sig=x%3D",
    });
    expect(request.headers.get("cookie")).toBe("session=1");
  });
});

describe("where a redirect leads", () => {
  it("names a page of ours, and nothing for a client's address", () => {
    expect(pagePath("/sign-in?a=1", BASE)).toBe("/sign-in");
    expect(pagePath(`${BASE}/oauth/consent?x=1`, BASE)).toBe("/oauth/consent");
    expect(pagePath("http://127.0.0.1:7777/oauth/consent", BASE)).toBeNull();
    expect(pagePath("my-app:/sign-in", BASE)).toBeNull();
    expect(pagePath(null, BASE)).toBeNull();
  });
});
