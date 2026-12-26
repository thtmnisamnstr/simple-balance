import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

/**
 * What the single container answers around its routes: an address nothing owns,
 * a file asked for a second time, and which policy a page is served under.
 *
 * The static handlers exist only in production and only over a built client, so
 * a bundle is made here in a scratch directory and made the working directory
 * while this file runs, the way `tests/api-security.test.ts` makes one.
 * Advertising is configured because one of the three turns on it.
 */
const environment = { ...process.env };
const startedIn = process.cwd();
const origin = "https://books.example";
const session = { cookie: "__Secure-better-auth.session_token=anything" };
let bundle = "";
let server: { request: (input: string, init?: RequestInit) => Promise<Response> };

const ask = (target: string, init?: RequestInit) => server.request(`${origin}${target}`, init);

beforeAll(async () => {
  bundle = mkdtempSync(path.join(tmpdir(), "simple-balance-edge-"));
  const client = path.join(bundle, "dist", "client");
  mkdirSync(path.join(client, "assets"), { recursive: true });
  writeFileSync(path.join(client, "index.html"), "<!doctype html><title>shell</title>");
  writeFileSync(path.join(client, "favicon.svg"), "<svg></svg>");
  writeFileSync(path.join(client, "assets", "index-0000beef.js"), "export {};");
  process.chdir(bundle);
  Object.assign(process.env, {
    NODE_ENV: "production",
    DATABASE_URL: "postgresql://nobody:nothing@127.0.0.1:1/none",
    APP_BASE_URL: origin,
    AUTH_SECRET: "http-edge-secret-that-is-at-least-32-characters",
    ADSENSE_CLIENT_ID: "ca-pub-1234567890123456",
    ADSENSE_BANNER_SLOT_ID: "9876543210",
    PRIVACY_POLICY_URL: "https://books.example/privacy",
  });
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "info").mockImplementation(() => {});
  vi.resetModules();
  server = ((await import("../src/server/api.js")) as { default: typeof server }).default;
});

afterAll(() => {
  process.chdir(startedIn);
  rmSync(bundle, { recursive: true, force: true });
  process.env = { ...environment };
  vi.restoreAllMocks();
  vi.resetModules();
});

describe("an address nothing owns", () => {
  it.each([
    ["GET", "//api/v1/accounts"],
    ["POST", "//api/v1/accounts"],
    ["GET", "/api//v1/accounts"],
    ["GET", "//mcp"],
    ["POST", "/nowhere"],
    ["GET", "/assets/index-0000dead.js"],
    ["OPTIONS", "/"],
    ["OPTIONS", "/assets/index-0000beef.js"],
  ])("answers %s %s with a refusal a program can read", async (method, target) => {
    const response = await ask(target, { method });
    expect(response.status).toBe(404);
    expect(response.headers.get("content-type")).toContain("application/json");
    expect(await response.json()).toEqual({
      error: { code: "NOT_FOUND", message: "No such endpoint" },
    });
  });

  // One at the end is how a person types an address, a slash inside a query is
  // not in the path at all, and the browser's router reads past a doubled one.
  it.each(["/accounts/", "/accounts?next=//elsewhere", "//accounts", "/health/"])(
    "goes on answering %s",
    async (target) => {
      expect((await ask(target)).status).toBe(200);
    },
  );
});

describe("a file asked for again", () => {
  it.each(["/", "/accounts", "/favicon.svg"])("sends %s once", async (target) => {
    const first = await ask(target);
    expect(first.status).toBe(200);
    expect(first.headers.get("cache-control")).toBe("no-cache");
    const tag = first.headers.get("etag")!;
    expect(tag).toMatch(/^W\/"/);

    const again = await ask(target, { headers: { "if-none-match": tag } });
    expect(again.status).toBe(304);
    expect(await again.text()).toBe("");
    expect(again.headers.get("cache-control")).toBe("no-cache");
    expect(again.headers.get("content-security-policy")).toBe(
      first.headers.get("content-security-policy"),
    );
  });

  it("sends the new one when the file has changed", async () => {
    const tag = (await ask("/favicon.svg")).headers.get("etag")!;
    const file = path.join(bundle, "dist", "client", "favicon.svg");
    writeFileSync(file, "<svg><path/></svg>");
    const after = await ask("/favicon.svg", { headers: { "if-none-match": tag } });
    expect(after.status).toBe(200);
    expect(await after.text()).toContain("<path/>");
  });

  it("puts no tag on part of a file, which would not be the file's", async () => {
    const part = await ask("/favicon.svg", { headers: { range: "bytes=0-3" } });
    expect(part.status).toBe(206);
    expect(part.headers.get("etag")).toBeNull();
  });
});

describe("the page a password is typed into", () => {
  it.each(["/", "/sign-in", "/oauth/consent"])(
    "serves %s under the strict policy to a browser with no session",
    async (target) => {
      const response = await ask(target);
      const policy = response.headers.get("content-security-policy")!;
      expect(policy).toContain("script-src 'self';");
      expect(policy).not.toContain("'unsafe-eval'");
      expect(response.headers.get("referrer-policy")).toBe("same-origin");
    },
  );

  /**
   * And the browser that stored the signed-out page gets the ads policy with the
   * answer that says the page has not changed, which is the load right after
   * signing in.
   */
  it("serves the ads policy with a session cookie, on a 304 as well", async () => {
    const tag = (await ask("/")).headers.get("etag")!;
    for (const headers of [session, { ...session, "if-none-match": tag }]) {
      const response = await ask("/", { headers });
      expect(response.status).toBe("if-none-match" in headers ? 304 : 200);
      expect(response.headers.get("content-security-policy")).toContain(
        "script-src 'self' https: 'unsafe-eval'",
      );
      expect(response.headers.get("referrer-policy")).toBe("strict-origin-when-cross-origin");
      expect(response.headers.get("vary")).toContain("Cookie");
    }
  });
});
