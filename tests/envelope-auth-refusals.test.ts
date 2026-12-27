import { refreshAuthorization } from "@modelcontextprotocol/sdk/client/auth.js";
import { TooManyRequestsError } from "@modelcontextprotocol/sdk/server/auth/errors.js";
import { Hono } from "hono";
import { describe, expect, it } from "vitest";
import { envelopeAuthRefusals, oauthRefusals } from "../src/server/http-security.js";

/**
 * Better Auth's refusals in this product's envelope, whatever shape each came
 * in: with a code, with words and no code, or with no body at all.
 */
const answering = (response: () => Response, path = "/api/auth/anything") => {
  const app = new Hono();
  app.use("/api/auth/*", envelopeAuthRefusals());
  app.all(path, response);
  return app.request(`http://books.example${path}`);
};

describe("a refusal the auth library wrote", () => {
  it("keeps the library's code and words, and adds the envelope around them", async () => {
    const response = await answering(() =>
      Response.json(
        { code: "INVALID_EMAIL_OR_PASSWORD", message: "Invalid email or password" },
        {
          status: 401,
          headers: [
            ["set-cookie", "a=1"],
            ["set-cookie", "b=2"],
          ],
        },
      ),
    );
    expect(response.status).toBe(401);
    expect(response.headers.getSetCookie()).toEqual(["a=1", "b=2"]);
    const refusal = { code: "INVALID_EMAIL_OR_PASSWORD", message: "Invalid email or password" };
    expect(await response.json()).toEqual({ ...refusal, error: refusal });
  });

  it("names a refusal the library left without a code", async () => {
    const response = await answering(
      () =>
        new Response(JSON.stringify({ message: "Too many requests. Please try again later." }), {
          status: 429,
          headers: { "content-type": "text/plain", "X-Retry-After": "7" },
        }),
    );
    expect(response.headers.get("content-type")).toBe("application/json");
    expect(response.headers.get("X-Retry-After")).toBe("7");
    expect(await response.json()).toMatchObject({
      error: { code: "TOO_MANY_REQUESTS", message: "Too many requests. Please try again later." },
    });
  });

  it("says something where the library said nothing", async () => {
    const empty = await answering(() => new Response(null, { status: 401 }));
    expect(await empty.json()).toMatchObject({
      error: { code: "UNAUTHORIZED", message: "Sign in is required" },
    });
    const failed = await answering(() => new Response(null, { status: 500 }));
    expect(await failed.json()).toMatchObject({ error: { code: "INTERNAL_ERROR" } });
  });

  it("leaves an envelope, an OAuth refusal and an answer as they are", async () => {
    const enveloped = { error: { code: "NOT_FOUND", message: "No such endpoint" } };
    const oauth = { error: "invalid_grant", error_description: "Sign in again." };
    for (const [body, status] of [
      [enveloped, 404],
      [oauth, 400],
      [{ url: "/" }, 200],
    ] as const) {
      const response = await answering(() => Response.json(body, { status }));
      expect(await response.json()).toEqual(body);
    }
  });
});

describe("a refusal of an endpoint an agent signs in through", () => {
  const asking = (response: () => Response, endpoint = "token") => {
    const app = new Hono();
    app.onError(() =>
      Response.json({ error: { code: "INTERNAL_ERROR", message: "It failed." } }, { status: 500 }),
    );
    app.use("/api/auth/mcp/*", oauthRefusals());
    app.use("/api/auth/*", envelopeAuthRefusals());
    app.all("/api/auth/mcp/*", response);
    return app.request(`http://books.example/api/auth/mcp/${endpoint}`);
  };

  it("tells a client that came too fast to wait, and not to sign in again", async () => {
    const refreshing = refreshAuthorization("http://books.example", {
      clientInformation: { client_id: "agent" },
      refreshToken: "still-good",
      fetchFn: async () =>
        asking(() =>
          Response.json(
            { message: "Too many requests." },
            { status: 429, headers: { "X-Retry-After": "7" } },
          ),
        ),
    });
    await expect(refreshing).rejects.toBeInstanceOf(TooManyRequestsError);
    await expect(refreshing).rejects.toThrow("Too many requests.");
  });

  it.each([
    [
      "a guard's",
      () =>
        Response.json(
          { error: { code: "PAYLOAD_TOO_LARGE", message: "Too big.", details: { limit: 5 } } },
          { status: 413 },
        ),
      "token",
      {
        code: "PAYLOAD_TOO_LARGE",
        message: "Too big.",
        details: { limit: 5 },
        error: "invalid_request",
        error_description: "Too big.",
      },
    ],
    [
      "a failure's",
      () => {
        throw new Error("no database");
      },
      "token",
      {
        code: "INTERNAL_ERROR",
        message: "It failed.",
        error: "server_error",
        error_description: "It failed.",
      },
    ],
    [
      "a registration's, over where it is sent back to",
      () => Response.json({ message: "[body.redirect_uris] Required" }, { status: 400 }),
      "register",
      {
        message: "[body.redirect_uris] Required",
        error: "invalid_redirect_uri",
        error_description: "[body.redirect_uris] Required",
      },
    ],
    [
      "a registration's, over anything else",
      () => Response.json({ code: "BAD_REQUEST", message: "Not JSON" }, { status: 400 }),
      "register",
      {
        code: "BAD_REQUEST",
        message: "Not JSON",
        error: "invalid_client_metadata",
        error_description: "Not JSON",
      },
    ],
    [
      "one that is in that shape already",
      () => Response.json({ error: "invalid_grant", error_description: "Gone." }, { status: 400 }),
      "token",
      { error: "invalid_grant", error_description: "Gone." },
    ],
  ])("says %s as OAuth does", async (_whose, response, endpoint, body) => {
    expect(await (await asking(response, endpoint)).json()).toEqual(body);
  });
});
