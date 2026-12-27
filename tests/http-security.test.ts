import { Hono } from "hono";
import { afterEach, describe, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import {
  API_REQUEST_BODY_LIMIT_BYTES,
  AUTH_REQUEST_BODY_LIMIT_BYTES,
  BULK_REQUEST_BODY_LIMIT_BYTES,
  LEDGER_FILE_REQUEST_BODY_LIMIT_BYTES,
  apiRequestBodyLimit,
  boundRequestBody,
  countableClientAddress,
  createAttemptLimiter,
  protectAuthMutation,
  protectBrowserMutation,
  requestBodyLimit,
  securityHeaderOptions,
  withCountableClientAddress,
} from "../src/server/http-security.js";
import { secureHeaders } from "hono/secure-headers";
import {
  MAX_BULK_SELECTION_ENTRIES,
  bulkStageEditSchema,
  bulkTransactionEditSchema,
  commitStageSchema,
} from "../src/shared/domain.js";
import { LEDGER_FILE_PART_MAX_BYTES } from "../src/shared/ledger-file.js";
import {
  MAX_LEDGER_FILE_ARRIVE_ARCHIVED,
  MAX_LEDGER_FILE_DECISIONS,
  ledgerFileAddInputSchema,
} from "../src/shared/ledger-file-import.js";
import { ledgerFileMoveInputSchema } from "../src/shared/ledger-file-move.js";

const applicationOrigin = "https://balance.example.com";
const originalCsvMaxBytes = process.env.CSV_MAX_BYTES;

afterEach(() => {
  if (originalCsvMaxBytes === undefined) delete process.env.CSV_MAX_BYTES;
  else process.env.CSV_MAX_BYTES = originalCsvMaxBytes;
});

function browserMutationApp() {
  const app = new Hono();
  app.use(
    "*",
    protectBrowserMutation({
      allowedOrigin: applicationOrigin,
      allowedContentTypes: new Set(["application/json"]),
      requireContentType: true,
    }),
  );
  app.get("/", (context) => context.json({ ok: true }));
  app.post("/", (context) => context.json({ ok: true }));
  return app;
}

/** The headers one surface's middleware really sends, rather than the options that build it. */
async function headersFor(context: Parameters<typeof securityHeaderOptions>[1]) {
  const app = new Hono();
  app.use("*", secureHeaders(securityHeaderOptions(true, context)));
  app.get("/", (c) => c.text("ok"));
  return (await app.request("/")).headers;
}

/**
 * The headers besides the content policy that differ by page, and the hosts
 * the plan tab's policy owes to Link.
 *
 * `tests/security-header-parity.test.ts` holds nginx to the same answers; these
 * say what the answers are, so a change made to both transports at once still
 * has to get past a sentence about why.
 */
describe("what each surface sends besides its content policy", () => {
  /**
   * Google's consent message does not serve under a referrer policy that keeps
   * the referrer off cross-origin requests, and `same-origin` is one of those.
   * The ads pages send the browser's own default instead, which tells another
   * origin this site's address and never the path. Nothing else widens.
   */
  it("sends the referrer another origin can see only where ads need it", async () => {
    expect((await headersFor({ surface: "app" })).get("referrer-policy")).toBe("same-origin");
    expect((await headersFor({ surface: "app", ads: true })).get("referrer-policy")).toBe(
      "strict-origin-when-cross-origin",
    );
    // The plan tab carries no ads and takes a card, so it keeps the narrow one
    // even on a deployment that serves them.
    expect((await headersFor({ surface: "stripe", ads: true })).get("referrer-policy")).toBe(
      "same-origin",
    );
  });

  /**
   * `same-origin` severs a popup from its opener, and Google Pay completes in a
   * popup where there is no native sheet. The plan tab alone relaxes it.
   */
  it("lets a payment popup report back to the plan tab and nowhere else", async () => {
    expect((await headersFor({ surface: "stripe" })).get("cross-origin-opener-policy")).toBe(
      "same-origin-allow-popups",
    );
    expect((await headersFor({ surface: "app" })).get("cross-origin-opener-policy")).toBe(
      "same-origin",
    );
    expect(
      (await headersFor({ surface: "app", ads: true })).get("cross-origin-opener-policy"),
    ).toBe("same-origin");
  });

  /**
   * The Payment Element offers Link by default, and Stripe publishes its hosts
   * as a set of their own beside Stripe.js's. Missing, a payer whose email has a
   * Link account watches the sign-in step fail inside the payment form.
   */
  it("lets the payment form reach Link's frames and API", async () => {
    const policy = (await headersFor({ surface: "stripe" })).get("content-security-policy") ?? "";
    const directive = (name: string) =>
      policy
        .split(";")
        .map((part) => part.trim())
        .find((part) => part.startsWith(`${name} `)) ?? "";
    for (const name of ["frame-src", "connect-src"]) {
      expect(directive(name), name).toContain(" https://link.com");
      expect(directive(name), name).toContain(" https://*.link.com");
    }
    // `*.link.com` on img-src too, which the `https:` already there covers.
    expect(directive("img-src")).toContain(" https:");
    // And nowhere but the plan tab, which is the only page with a payment form.
    const ordinary = (await headersFor({ surface: "app" })).get("content-security-policy");
    expect(ordinary).not.toContain("link.com");
  });
});

describe("browser mutation protection", () => {
  it("rejects a cross-origin cookie-authenticated JSON mutation", async () => {
    const response = await browserMutationApp().request(`${applicationOrigin}/`, {
      method: "POST",
      headers: {
        cookie: "better-auth.session_token=session",
        origin: "https://attacker.example",
        "content-type": "application/json",
      },
      body: "{}",
    });

    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({
      error: { code: "CROSS_ORIGIN_REQUEST" },
    });
  });

  it("rejects missing origins and non-JSON finance mutations", async () => {
    const missingOrigin = await browserMutationApp().request(`${applicationOrigin}/`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
    });
    expect(missingOrigin.status).toBe(403);

    const simpleRequest = await browserMutationApp().request(`${applicationOrigin}/`, {
      method: "POST",
      headers: {
        origin: applicationOrigin,
        "content-type": "text/plain",
      },
      body: "{}",
    });
    expect(simpleRequest.status).toBe(415);
    expect(await simpleRequest.json()).toMatchObject({
      error: { code: "UNSUPPORTED_MEDIA_TYPE" },
    });
  });

  it("allows same-origin JSON mutations and safe reads", async () => {
    const mutation = await browserMutationApp().request(`${applicationOrigin}/`, {
      method: "POST",
      headers: {
        origin: applicationOrigin,
        "content-type": "application/json; charset=utf-8",
      },
      body: "{}",
    });
    expect(mutation.status).toBe(200);

    const read = await browserMutationApp().request(`${applicationOrigin}/`);
    expect(read.status).toBe(200);
  });
});

describe("auth mutation protection", () => {
  function authApp() {
    const app = new Hono();
    app.use("*", protectAuthMutation(applicationOrigin));
    app.post("*", (context) => context.json({ ok: true }));
    return app;
  }

  it("keeps non-browser MCP OAuth requests usable", async () => {
    const registration = await authApp().request(`${applicationOrigin}/api/auth/mcp/register`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
    });
    expect(registration.status).toBe(200);

    const token = await authApp().request(`${applicationOrigin}/api/auth/mcp/token`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: "grant_type=authorization_code",
    });
    expect(token.status).toBe(200);
  });

  it("rejects cross-origin cookies even on externally callable MCP routes", async () => {
    const response = await authApp().request(`${applicationOrigin}/api/auth/mcp/token`, {
      method: "POST",
      headers: {
        cookie: "better-auth.session_token=session",
        origin: "https://attacker.example",
        "content-type": "application/x-www-form-urlencoded",
      },
      body: "grant_type=authorization_code",
    });
    expect(response.status).toBe(403);
  });

  it("protects browser auth mutations while allowing the provider callback", async () => {
    const signOut = await authApp().request(`${applicationOrigin}/api/auth/sign-out`, {
      method: "POST",
      headers: {
        cookie: "better-auth.session_token=session",
        origin: "https://attacker.example",
        "content-type": "application/json",
      },
      body: "{}",
    });
    expect(signOut.status).toBe(403);

    const callback = await authApp().request(`${applicationOrigin}/api/auth/callback/google`, {
      method: "POST",
      headers: {
        cookie: "better-auth.oauth_state=state",
        origin: "https://accounts.google.com",
        "content-type": "application/x-www-form-urlencoded",
      },
      body: "code=provider-code&state=state",
    });
    expect(callback.status).toBe(200);
  });
});

describe("bounded request bodies", () => {
  function limitedApp(maxBytes: number) {
    const app = new Hono();
    app.use("*", boundRequestBody({ maxBytes }));
    app.post("/", async (context) => context.json({ body: await context.req.text() }));
    return app;
  }

  it("rejects an oversized declared body before parsing", async () => {
    const response = await limitedApp(8).request(`${applicationOrigin}/`, {
      method: "POST",
      headers: {
        "content-length": "9",
        "content-type": "text/plain",
      },
      body: "123456789",
    });
    expect(response.status).toBe(413);
    // The limit as a field as well as in the sentence: `http.md` §Errors, so a
    // client learns the number without parsing English for it.
    expect(await response.json()).toMatchObject({
      error: { code: "PAYLOAD_TOO_LARGE", details: { limit: 8 } },
    });
  });

  it("cancels a streaming body as soon as it exceeds the limit", async () => {
    let canceled = false;
    let chunk = 0;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        chunk += 1;
        controller.enqueue(new TextEncoder().encode(chunk === 1 ? "123456" : "789"));
      },
      cancel() {
        canceled = true;
      },
    });
    const request = new Request(`${applicationOrigin}/`, {
      method: "POST",
      headers: { "content-type": "text/plain" },
      body: stream,
      duplex: "half",
    } as RequestInit & { duplex: "half" });

    const response = await limitedApp(8).fetch(request);
    expect(response.status).toBe(413);
    expect(canceled).toBe(true);
  });

  it("does not trust Content-Length instead of measuring a streaming body", async () => {
    let canceled = false;
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode("123456"));
        controller.enqueue(new TextEncoder().encode("789"));
      },
      cancel() {
        canceled = true;
      },
    });
    const request = new Request(`${applicationOrigin}/`, {
      method: "POST",
      headers: {
        "content-length": "1",
        "content-type": "text/plain",
      },
      body: stream,
      duplex: "half",
    } as RequestInit & { duplex: "half" });

    const response = await limitedApp(8).fetch(request);
    expect(response.status).toBe(413);
    expect(canceled).toBe(true);
  });

  it("replays an in-limit streaming body for the route handler", async () => {
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode("1234"));
        controller.enqueue(new TextEncoder().encode("5678"));
        controller.close();
      },
    });
    const request = new Request(`${applicationOrigin}/`, {
      method: "POST",
      headers: { "content-type": "text/plain" },
      body: stream,
      duplex: "half",
    } as RequestInit & { duplex: "half" });

    const response = await limitedApp(8).fetch(request);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ body: "12345678" });
  });

  it("uses a bounded but larger JSON envelope for CSV routes", () => {
    process.env.CSV_MAX_BYTES = "1024";
    expect(apiRequestBodyLimit("/api/v1/accounts")).toBe(API_REQUEST_BODY_LIMIT_BYTES);
    expect(apiRequestBodyLimit("/api/v1/csv/preview")).toBe(71_680);
    expect(apiRequestBodyLimit("/api/v1/csv/stage")).toBe(71_680);
    // The MCP endpoint carries the Simple Balance file's add as well, so a
    // deployment lowering CSV_MAX_BYTES lowers the CSV routes and leaves an
    // agent one whole part of a file.
    expect(apiRequestBodyLimit("/mcp")).toBe(LEDGER_FILE_REQUEST_BODY_LIMIT_BYTES);
    // `/mcp/` is routed to the same endpoint, so it has to be sized the same.
    // It was not, which left a client configured with the trailing slash - the
    // configuration that spelling exists to support - refused a CSV upload the
    // other spelling was allowed.
    expect(apiRequestBodyLimit("/mcp/")).toBe(LEDGER_FILE_REQUEST_BODY_LIMIT_BYTES);
    expect(requestBodyLimit("/mcp/")).toBe(LEDGER_FILE_REQUEST_BODY_LIMIT_BYTES);
  });

  it("sizes the MCP endpoint for the larger of a CSV and a Simple Balance file part", () => {
    delete process.env.CSV_MAX_BYTES;
    const csv = apiRequestBodyLimit("/api/v1/csv/stage");
    expect(apiRequestBodyLimit("/mcp")).toBe(Math.max(csv, LEDGER_FILE_REQUEST_BODY_LIMIT_BYTES));
    for (const path of [
      "/api/v1/ledger-file:preview",
      "/api/v1/ledger-file:add",
      "/api/v1/ledger-file:move",
    ]) {
      expect(apiRequestBodyLimit(path), path).toBe(LEDGER_FILE_REQUEST_BODY_LIMIT_BYTES);
    }
    // Nothing else with that prefix: the export is a GET with no body.
    expect(apiRequestBodyLimit("/api/v1/ledger-file")).toBe(API_REQUEST_BODY_LIMIT_BYTES);
  });

  /**
   * The largest add the schema accepts, built rather than estimated: a part
   * of the most escaping JSON text there is, every decision and every account
   * to arrive archived at its longest, written in the character
   * `JSON.stringify` spends the most bytes on. The transport must never turn it
   * away before the schema has had its say.
   */
  it("carries the largest Simple Balance file add its schema accepts", () => {
    const worst = "\ud800";
    const key = worst.repeat(400);
    const body = {
      ledgerFile: '"'.repeat(LEDGER_FILE_PART_MAX_BYTES),
      fileName: worst.repeat(240),
      idempotencyKey: worst.repeat(200),
      part: { index: 1000, count: 1000 },
      decisions: Array.from({ length: MAX_LEDGER_FILE_DECISIONS }, () => ({
        kind: "budget_entry",
        key,
        action: "rename",
        name: worst.repeat(160),
      })),
      arriveArchived: Array.from({ length: MAX_LEDGER_FILE_ARRIVE_ARCHIVED }, () => key),
      preferences: "file",
    };
    expect(ledgerFileAddInputSchema.safeParse(body).success).toBe(true);
    expect(Buffer.byteLength(JSON.stringify(body))).toBeLessThanOrEqual(
      apiRequestBodyLimit("/api/v1/ledger-file:add"),
    );
    // A move takes the add's request field for field, so the same body.
    expect(ledgerFileMoveInputSchema.safeParse(body).success).toBe(true);
    expect(Buffer.byteLength(JSON.stringify(body))).toBeLessThanOrEqual(
      apiRequestBodyLimit("/api/v1/ledger-file:move"),
    );
  });

  it("lets bulk routes carry an entry for every selectable row", () => {
    process.env.CSV_MAX_BYTES = "1024";
    for (const path of [
      "/api/v1/transactions/bulk-edit",
      "/api/v1/transactions/bulk-delete",
      "/api/v1/transactions/bulk-selection",
      "/api/v1/staged-transactions/commit",
      "/api/v1/staged-transactions/bulk-delete",
      "/api/v1/staged-transactions/bulk-edit",
      "/api/v1/staged-transactions/bulk-selection",
    ]) {
      expect(apiRequestBodyLimit(path)).toBe(BULK_REQUEST_BODY_LIMIT_BYTES);
    }
    expect(BULK_REQUEST_BODY_LIMIT_BYTES).toBeGreaterThan(API_REQUEST_BODY_LIMIT_BYTES);
  });

  // The schema cap is the real limit. These build the largest payload each
  // endpoint accepts and prove the transport never rejects it first, so raising
  // MAX_BULK_SELECTION_ENTRIES cannot silently reintroduce the 413.
  it("accepts a maximum staged commit without hitting the body limit", () => {
    const ids = Array.from({ length: MAX_BULK_SELECTION_ENTRIES }, () => randomUUID());
    const body = {
      stagedIds: ids,
      expectedVersions: Object.fromEntries(ids.map((id) => [id, Number.MAX_SAFE_INTEGER])),
      idempotencyKey: "k".repeat(200),
      allowDuplicates: true,
      dryRun: false,
    };
    expect(commitStageSchema.safeParse(body).success).toBe(true);
    expect(Buffer.byteLength(JSON.stringify(body))).toBeLessThanOrEqual(
      apiRequestBodyLimit("/api/v1/staged-transactions/commit"),
    );
  });

  it("accepts a maximum transaction bulk edit without hitting the body limit", () => {
    const body = {
      selection: {
        mode: "ids" as const,
        items: Array.from({ length: MAX_BULK_SELECTION_ENTRIES }, () => ({
          id: randomUUID(),
          expectedVersion: Number.MAX_SAFE_INTEGER,
        })),
      },
      patch: {
        date: "2026-01-01",
        payee: "p".repeat(160),
        description: "d".repeat(240),
        notes: "n".repeat(4_000),
      },
      idempotencyKey: "k".repeat(200),
      allowDuplicates: true,
      dryRun: false,
    };
    expect(bulkTransactionEditSchema.safeParse(body).success).toBe(true);
    expect(Buffer.byteLength(JSON.stringify(body))).toBeLessThanOrEqual(
      apiRequestBodyLimit("/api/v1/transactions/bulk-edit"),
    );
  });

  it("accepts a maximum staged bulk edit without hitting the body limit", () => {
    const body = {
      selection: {
        mode: "ids" as const,
        items: Array.from({ length: MAX_BULK_SELECTION_ENTRIES }, () => ({
          id: randomUUID(),
          expectedVersion: Number.MAX_SAFE_INTEGER,
        })),
      },
      patch: {
        date: "2026-01-01",
        payee: "p".repeat(160),
        description: "d".repeat(240),
        notes: "n".repeat(4_000),
      },
      idempotencyKey: "k".repeat(200),
      dryRun: false,
    };
    expect(bulkStageEditSchema.safeParse(body).success).toBe(true);
    expect(Buffer.byteLength(JSON.stringify(body))).toBeLessThanOrEqual(
      apiRequestBodyLimit("/api/v1/staged-transactions/bulk-edit"),
    );
  });

  it("selects the strict auth limit from the global path-aware policy", () => {
    process.env.CSV_MAX_BYTES = "1024";
    expect(requestBodyLimit("/api/auth/sign-in/email")).toBe(AUTH_REQUEST_BODY_LIMIT_BYTES);
    expect(requestBodyLimit("/mcp")).toBe(LEDGER_FILE_REQUEST_BODY_LIMIT_BYTES);
    expect(requestBodyLimit("/api/v1/accounts")).toBe(API_REQUEST_BODY_LIMIT_BYTES);
  });
});

/**
 * The rate limiter counts sign-up and sign-in attempts per client address, and
 * it learns that address from x-forwarded-for. These cover the two ways that
 * goes wrong when nothing rewrites the header: a caller who supplies one to buy
 * extra attempts, and a caller who supplies none so that everybody shares a
 * bucket.
 */
describe("the address a rate limit is counted against", () => {
  const withPeer = (peer?: string) =>
    ({ env: { incoming: { socket: { remoteAddress: peer } } } }) as never;

  it("replaces a caller's own x-forwarded-for with the connection's address", async () => {
    const request = new Request("https://balance.example.com/api/auth/sign-up/email", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-forwarded-for": "198.51.100.7",
      },
      body: JSON.stringify({ email: "someone@example.com" }),
    });

    const counted = withCountableClientAddress(request, withPeer("203.0.113.4"), false);
    expect(counted.headers.get("x-forwarded-for")).toBe("203.0.113.4");
    // The request still has to be usable afterwards.
    expect(await counted.json()).toEqual({ email: "someone@example.com" });
  });

  it("adds the connection's address when the caller sent none", () => {
    const request = new Request("https://balance.example.com/api/auth/sign-in/email", {
      method: "POST",
      body: "{}",
    });
    const counted = withCountableClientAddress(request, withPeer("203.0.113.9"), false);
    expect(counted.headers.get("x-forwarded-for")).toBe("203.0.113.9");
  });

  it("drops a claimed address when the connection has none to offer", () => {
    const request = new Request("https://balance.example.com/api/auth/sign-in/email", {
      method: "POST",
      headers: { "x-forwarded-for": "198.51.100.7" },
      body: "{}",
    });
    const counted = withCountableClientAddress(request, withPeer(undefined), false);
    expect(counted.headers.get("x-forwarded-for")).toBeNull();
  });

  // With a proxy in front, the header is the proxy's statement rather than the
  // caller's, and the connection address is only ever the proxy itself.
  it("leaves the header alone when a proxy is trusted", () => {
    const request = new Request("https://balance.example.com/api/auth/sign-in/email", {
      method: "POST",
      headers: { "x-forwarded-for": "198.51.100.7" },
      body: "{}",
    });
    const counted = withCountableClientAddress(request, withPeer("10.0.0.1"), true);
    expect(counted.headers.get("x-forwarded-for")).toBe("198.51.100.7");
    expect(counted).toBe(request);
  });
});

describe("counting attempts against a caller", () => {
  const withPeer = (peer: string | undefined) =>
    ({ env: { incoming: { socket: { remoteAddress: peer } } } }) as never;
  const request = (forwarded?: string) =>
    new Request("https://balance.example.com/api/auth/sign-up/email", {
      method: "POST",
      headers: forwarded ? { "x-forwarded-for": forwarded } : {},
      body: "{}",
    });

  it("reads the address the same way withCountableClientAddress does", () => {
    expect(countableClientAddress(request("198.51.100.7"), withPeer("203.0.113.4"), false)).toBe(
      "203.0.113.4",
    );
    expect(
      countableClientAddress(request("198.51.100.7, 10.0.0.1"), withPeer("10.0.0.1"), true),
    ).toBe("198.51.100.7");
    expect(countableClientAddress(request(), withPeer(undefined), false)).toBe("unknown");
  });

  it("counts an IPv6 caller by its network, and an IPv4 one however it is written", () => {
    const counted = (peer: string) => countableClientAddress(request(), withPeer(peer), false);
    expect(counted("2001:db8:1:2:aaaa::1")).toBe(counted("2001:DB8:1:2::ffff"));
    expect(counted("2001:db8:1:2::1")).not.toBe(counted("2001:db8:1:3::1"));
    expect(counted("::ffff:203.0.113.4")).toBe("203.0.113.4");
  });

  /**
   * A store standing in for the table, so these stay unit tests. It counts the
   * way the upsert does: one window per key, restarted once it has run out.
   */
  function fakeStore() {
    const rows = new Map<string, { count: number; lastRequest: number }>();
    return {
      rows,
      reached: 0,
      async take(key: string, max: number, windowMs: number, now: number) {
        this.reached += 1;
        const row = rows.get(key);
        if (!row || row.lastRequest <= now - windowMs) {
          rows.set(key, { count: 1, lastRequest: now });
          return 1 <= max;
        }
        row.count += 1;
        return row.count <= max;
      },
      async clear(key: string) {
        rows.delete(key);
      },
    };
  }

  const at = (times: number[]) => {
    let index = 0;
    return () => times[Math.min(index++, times.length - 1)]!;
  };

  /**
   * A refusal a client can obey.
   *
   * RFC 9110 section 10.2.3 is the only header a client is going to look for on
   * a 429, and neither of this process's two 429 paths sent it: the setup
   * limiter sent none at all, and Better Auth's sends its own `X-Retry-After`,
   * which a client that reads the standard cannot see. A refusal with no
   * interval on it is a refusal that asks the caller to guess, and a guessing
   * caller retries into the same wall.
   *
   * The limiter derives the number from the window it counts by, so the header
   * and the bound cannot come to disagree — which is the whole failure mode of
   * a hand-written number written beside a configured one.
   */
  it("offers the window as an interval a refusal can name", () => {
    expect(createAttemptLimiter({ max: 5, windowMs: 15 * 60 * 1000 }).retryAfterSeconds).toBe(900);
    // Whole seconds, rounded up: `Retry-After` takes an integer, and rounding
    // down would name a moment the allowance has not yet reached.
    expect(createAttemptLimiter({ max: 1, windowMs: 1_500 }).retryAfterSeconds).toBe(2);
  });

  /**
   * And every place that answers 429 says it.
   *
   * Two paths reach a 429 in this process — this product's setup limiter, and
   * Better Auth's own, whose response comes back through the `/api/auth/*`
   * middleware. Neither is reachable from a unit test without a database and a
   * configured auth stack, so this reads the source: a `429` with no
   * `Retry-After` within sight of it is the defect, and a third one added later
   * is caught the same way.
   */
  it("names an interval wherever it answers 429", async () => {
    const missing: string[] = [];
    for (const relative of ["src/server/api.ts", "src/server/http-security.ts"]) {
      const lines = (await readFile(new URL(`../${relative}`, import.meta.url), "utf8")).split(
        "\n",
      );
      lines.forEach((line, index) => {
        // A comment mentioning the number is not a route answering with it, and
        // neither is a comparison: the auth metrics read a status somebody else
        // already answered with, and answer with nothing themselves.
        if (/^\s*(\/\/|\/?\*)/.test(line)) return;
        if (!/(?:^|[^\d])429(?:[^\d]|$)/.test(line)) return;
        if (/[!=]==\s*429\b/.test(line)) return;
        // Either side, because the header can be set before or after the line
        // that names the status.
        const near = lines.slice(Math.max(0, index - 12), index + 12).join("\n");
        if (!near.includes("Retry-After")) missing.push(`${relative}:${index + 1}`);
      });
    }
    expect(missing).toEqual([]);
  });

  it("allows the allowance and then refuses", async () => {
    const store = fakeStore();
    const limiter = createAttemptLimiter({
      max: 3,
      windowMs: 60_000,
      now: () => 1_000,
      store,
    });
    expect([await limiter.take("a"), await limiter.take("a"), await limiter.take("a")]).toEqual([
      true,
      true,
      true,
    ]);
    expect(await limiter.take("a")).toBe(false);
  });

  it("counts each caller on its own", async () => {
    const store = fakeStore();
    const limiter = createAttemptLimiter({
      max: 1,
      windowMs: 60_000,
      now: () => 1_000,
      store,
    });
    expect(await limiter.take("a")).toBe(true);
    expect(await limiter.take("b")).toBe(true);
    expect(await limiter.take("a")).toBe(false);
  });

  it("starts over once the window has passed", async () => {
    const store = fakeStore();
    const limiter = createAttemptLimiter({
      max: 1,
      windowMs: 60_000,
      now: at([1_000, 30_000, 61_001]),
      store,
    });
    expect(await limiter.take("a")).toBe(true);
    expect(await limiter.take("a")).toBe(false);
    expect(await limiter.take("a")).toBe(true);
  });

  it("forgets a caller that succeeded", async () => {
    const store = fakeStore();
    const limiter = createAttemptLimiter({
      max: 1,
      windowMs: 60_000,
      now: () => 1_000,
      store,
    });
    expect(await limiter.take("a")).toBe(true);
    await limiter.clear("a");
    expect(await limiter.take("a")).toBe(true);
    expect(store.rows.has("a")).toBe(true);
  });

  /**
   * The whole reason the count moved out of the process: two replicas each
   * holding their own tally hand a guesser twice the allowance.
   */
  it("counts one allowance across separate replicas", async () => {
    const store = fakeStore();
    const replica = () =>
      createAttemptLimiter({ max: 2, windowMs: 60_000, now: () => 1_000, store });
    const first = replica();
    const second = replica();
    expect(await first.take("a")).toBe(true);
    expect(await second.take("a")).toBe(true);
    expect(await second.take("a")).toBe(false);
    expect(await first.take("a")).toBe(false);
  });

  /**
   * A flood is refused by the tally in this process, so the table it would
   * otherwise be hammering is never reached for it.
   */
  it("stops asking the database once a caller is over the allowance", async () => {
    const store = fakeStore();
    const limiter = createAttemptLimiter({
      max: 2,
      windowMs: 60_000,
      now: () => 1_000,
      store,
    });
    for (let attempt = 0; attempt < 50; attempt += 1) await limiter.take("a");
    expect(store.reached).toBe(2);
  });

  /**
   * A database having a bad minute must not refuse every sign-in on the
   * deployment. The local tally is what is left, and it is still a bound.
   */
  it("falls back to the local tally when the store cannot be reached", async () => {
    const broken = {
      take: async () => {
        throw new Error("no connection");
      },
      clear: async () => {},
    };
    const limiter = createAttemptLimiter({
      max: 2,
      windowMs: 60_000,
      now: () => 1_000,
      store: broken,
    });
    vi.spyOn(console, "error").mockImplementation(() => {});
    expect(await limiter.take("a")).toBe(true);
    expect(await limiter.take("a")).toBe(true);
    expect(await limiter.take("a")).toBe(false);
  });
});

/**
 * The list this replaced had drifted: the template mass edit and mass delete
 * accept a full bulk selection and were sized as ordinary requests.
 */
describe("which routes are sized for a bulk selection", () => {
  it.each([
    "/api/v1/transactions/bulk-edit",
    "/api/v1/transactions/bulk-delete",
    "/api/v1/transactions/bulk-selection",
    "/api/v1/staged-transactions/commit",
    "/api/v1/staged-transactions/bulk-delete",
    "/api/v1/staged-transactions/bulk-edit",
    "/api/v1/staged-transactions/bulk-selection",
    "/api/v1/transaction-templates/bulk-edit",
    "/api/v1/transaction-templates/bulk-delete",
  ])("gives %s the bulk allowance", (path) => {
    expect(apiRequestBodyLimit(path)).toBe(BULK_REQUEST_BODY_LIMIT_BYTES);
  });

  it.each([
    "/api/v1/transactions",
    `/api/v1/transactions/${randomUUID()}`,
    `/api/v1/transaction-templates/${randomUUID()}`,
    "/api/v1/preferences",
    "/api/v1/me",
  ])("leaves %s on the ordinary allowance", (path) => {
    expect(apiRequestBodyLimit(path)).toBe(API_REQUEST_BODY_LIMIT_BYTES);
  });

  it("covers every bulk-shaped route the API actually registers", async () => {
    const source = await readFile(new URL("../src/server/api.ts", import.meta.url), "utf8");
    const routes = [...source.matchAll(/app\.(?:post|put|delete)\("(\/api\/v1\/[^"]+)"/g)].map(
      (match) => match[1]!,
    );
    const bulkShaped = routes.filter((path) =>
      /\/(bulk-edit|bulk-delete|bulk-selection|commit|delete)$/.test(path),
    );
    expect(bulkShaped.length).toBeGreaterThanOrEqual(9);
    for (const path of bulkShaped) {
      expect(apiRequestBodyLimit(path), path).toBe(BULK_REQUEST_BODY_LIMIT_BYTES);
    }
  });
});
