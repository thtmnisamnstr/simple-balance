import { describe, expect, it } from "vitest";
import app from "../src/server/api.js";
import { getAuth } from "../src/server/auth.js";
import { getConfig } from "../src/server/config.js";

/**
 * What the OAuth library publishes against what this deployment does.
 *
 * It registers some thirty routes of its own, a second registration endpoint
 * and a token for any signed-in session among them. The library is asked for
 * the list rather than the list being kept here, so a version that adds one
 * fails this only if `api.ts` lets it through.
 */
const origin = new URL(getConfig().baseUrl).origin;

/** The library paths something of ours answers, and what that is. */
const OURS = new Map([
  [
    "POST /mcp/register",
    "Dynamic registration, which is a plugin of ours and published on purpose",
  ],
  [
    "GET /.well-known/oauth-authorization-server",
    "Our own document at the same address, naming only the endpoints below",
  ],
  ["POST /oauth2/consent", "Our own route at the same address, which checks whose request it is"],
]);

type Endpoint = { path?: string; options?: { method?: string | string[] } };
const published = getAuth()
  .options.plugins.flatMap(
    (plugin) => Object.values((plugin as { endpoints?: object }).endpoints ?? {}) as Endpoint[],
  )
  .flatMap(({ path, options }) =>
    path ? [options?.method ?? "GET"].flat().map((method) => ({ method, path })) : [],
  );

const ask = (method: string, path: string) =>
  app.request(`${origin}/api/auth${path.replace(/:\w+/g, "x")}`, {
    method,
    headers: { origin, "content-type": "application/json" },
    ...(method === "GET" ? {} : { body: "{}" }),
  });

describe("the OAuth library's own routes", () => {
  it("are found, or nothing below means anything", () => {
    expect(published.length).toBeGreaterThan(20);
    const paths = published.map((each) => each.path);
    for (const path of ["/oauth2/token", "/oauth2/register", "/oauth2/introspect", "/token"]) {
      expect(paths).toContain(path);
    }
    for (const route of OURS.keys()) {
      expect(published.map(({ method, path }) => `${method} ${path}`)).toContain(route);
    }
  });

  it("are not there from outside, however the path is spelled", async () => {
    const reachable: string[] = [];
    for (const { method, path } of published) {
      if (OURS.has(`${method} ${path}`)) continue;
      for (const spelling of [path, `${path}/`, `/${path}`, path.replaceAll("o", "%6F")]) {
        const { status } = await ask(method, spelling);
        if (status !== 404) reachable.push(`${method} ${spelling} answered ${status}`);
      }
    }
    expect(reachable).toEqual([]);
  });

  it("leaves the ones agents use where they were", async () => {
    const document = (await (
      await app.request(`${origin}/.well-known/oauth-authorization-server`)
    ).json()) as Record<string, string>;
    for (const [name, path] of [
      ["authorization_endpoint", "/api/auth/mcp/authorize"],
      ["token_endpoint", "/api/auth/mcp/token"],
      ["registration_endpoint", "/api/auth/mcp/register"],
      ["jwks_uri", "/api/auth/mcp/jwks"],
    ]) {
      expect(document[name!]).toBe(`${getConfig().baseUrl}${path}`);
    }
  });
});
