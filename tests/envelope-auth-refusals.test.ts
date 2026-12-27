import { Hono } from "hono";
import { describe, expect, it } from "vitest";
import { envelopeAuthRefusals } from "../src/server/http-security.js";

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
    const limited = await answering(
      () => Response.json({ message: "Too many requests." }, { status: 429 }),
      "/api/auth/mcp/token",
    );
    expect(await limited.json()).toEqual({ message: "Too many requests." });
  });
});
