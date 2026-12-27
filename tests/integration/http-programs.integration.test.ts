import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { ROUTE_SCOPES } from "../../src/server/http-scopes.js";
import { agentDeployment, BASE } from "./support/agent-sign-in.js";

const databaseUrl = process.env.TEST_DATABASE_URL;
const integration = databaseUrl ? describe : describe.skip;

/**
 * A program calling `/api/v1` with the token an agent gets, over the routes both
 * use. What each scope reaches is asked of every route there is, because the one
 * nobody thought of is the one that would be open.
 */
integration("a program calling the HTTP API with a token", () => {
  const server = agentDeployment("http_programs");
  const id = "00000000-0000-4000-8000-000000000000";
  let person: { cookie: string; userId: string };
  const tokens: Record<"read" | "stage" | "write", string> = { read: "", stage: "", write: "" };
  let staging = "";
  let accountId = "";

  const refusal = async (response: Response) =>
    ((await response.json()) as { error: { code: string; message: string; details?: unknown } })
      .error;
  const browser = (method: string, path: string, body?: unknown, headers = {}) =>
    server.request(path, {
      method,
      cookie: person.cookie,
      headers: { origin: BASE, "content-type": "application/json", ...headers },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });

  beforeAll(async () => {
    await server.start();
    person = await server.person("programs");
    for (const tier of ["read", "stage", "write"] as const) {
      const { clientId, tokens: issued } = await server.connect(
        person.cookie,
        `openid offline_access ledger:${tier}`,
      );
      tokens[tier] = issued.access_token;
      if (tier === "stage") staging = clientId;
    }
    const created = await server.program(tokens.write, "POST", "/api/v1/accounts", {
      name: "Checking",
      type: "checking",
      currency: "USD",
      openingBalance: "100.00",
      openingDate: "2026-01-01",
    });
    expect(created.status, await created.clone().text()).toBe(201);
    accountId = ((await created.json()) as { id: string }).id;
  }, 60_000);
  afterAll(() => server.stop());

  const tierOf = { read: 0, stage: 1, write: 2 } as const;
  const needed = { "ledger:read": 0, "ledger:stage": 1, "ledger:write": 2 } as const;

  it.each(["read", "stage", "write"] as const)(
    "lets a ledger:%s token reach the routes it covers and no other",
    async (tier) => {
      const wrong: string[] = [];
      for (const [route, scope] of ROUTE_SCOPES) {
        const [method, pattern] = route.split(" ") as [string, string];
        const path = pattern.replace(":report", "net-worth").replace(/:(?:id|clientId)\b/, id);
        const response = await server.program(tokens[tier], method, path);
        await response.clone().text();
        if (needed[scope] <= tierOf[tier]) {
          // Whatever the route makes of a request with nothing in it, it was let in.
          if ([401, 403].includes(response.status) || response.status >= 500) {
            wrong.push(`${route} answered ${response.status}`);
          }
          continue;
        }
        const { code, details } = await refusal(response);
        if (
          response.status !== 403 ||
          code !== "FORBIDDEN" ||
          (details as { requiredScope?: string })?.requiredScope !== scope ||
          !response.headers.get("www-authenticate")?.includes('error="insufficient_scope"')
        ) {
          wrong.push(`${route} answered ${response.status} ${code}`);
        }
      }
      expect(wrong).toEqual([]);
    },
    60_000,
  );

  it("keeps what is a person's own to do for a person", async () => {
    for (const [method, path] of [
      ["DELETE", "/api/v1/me"],
      ["POST", "/api/v1/auth/local-password"],
      ["GET", "/api/v1/session"],
    ] as const) {
      const response = await server.program(tokens.write, method, path);
      expect(response.status, path).toBe(403);
      expect((await refusal(response)).message).toContain("signed in to the browser");
      expect(response.headers.get("www-authenticate")).toBeNull();
    }
    expect((await browser("GET", "/api/v1/session")).status).toBe(200);
  });

  it("answers an old spelling on the scope of the new one", async () => {
    const path = "/api/v1/staged-transactions/delete";
    const refused = await server.program(tokens.read, "POST", path, { items: [] });
    expect((await refusal(refused)).details).toEqual({ requiredScope: "ledger:stage" });
    expect(refused.headers.get("deprecation")).not.toBeNull();
    expect((await server.program(tokens.stage, "POST", path, {})).status).toBe(422);
  });

  /**
   * The routes a `ledger:stage` token reaches that do more for one that may
   * write. Each is asked twice, so the refusal is about the scope and not about
   * a body that would have been refused from anybody.
   */
  describe("on a route that does more for a token that may write", () => {
    const names = async (path: string) =>
      JSON.stringify(await (await server.program(tokens.read, "GET", path)).json());

    it("opens no account and makes no category for one that may not", async () => {
      const file = (name: string, idempotencyKey: string) => ({
        csv: `date,payee,amount,category,account\n2026-03-01,Corner Shop,-4.00,${name} category,${name}\n`,
        fileName: "statement.csv",
        mapping: { date: "date", payee: "payee", amount: "amount", category: "category" },
        idempotencyKey,
      });
      const opening = (name: string, idempotencyKey: string) => ({
        ...file(name, idempotencyKey),
        accountColumn: "account",
        accountDecisions: [
          { key: name.toLowerCase(), action: "create", type: "checking", currency: "USD" },
        ],
      });
      const staged = await server.program(tokens.stage, "POST", "/api/v1/csv/stage", {
        ...file("First", "program-stage-csv"),
        defaultAccountId: accountId,
      });
      expect(staged.status, await staged.clone().text()).toBe(200);
      expect(await names("/api/v1/categories")).not.toContain("First category");

      const refused = await server.program(
        tokens.stage,
        "POST",
        "/api/v1/csv/stage",
        opening("Second", "program-open-refused"),
      );
      expect((await refusal(refused)).message).toContain("needs ledger:write");
      expect(await names("/api/v1/accounts")).not.toContain("Second");

      const opened = await server.program(
        tokens.write,
        "POST",
        "/api/v1/csv/stage",
        opening("Second", "program-open-allowed"),
      );
      expect(opened.status, await opened.clone().text()).toBe(200);
      expect(await names("/api/v1/accounts")).toContain("Second");
      expect(await names("/api/v1/categories")).toContain("Second category");
    });

    it.each([
      ["stage", true],
      ["write", false],
    ] as const)("removes a category it emptied: a ledger:%s token", async (tier, kept) => {
      const made = async (name: string) => {
        const response = await server.program(tokens.write, "POST", "/api/v1/categories", {
          name,
          kind: "expense",
        });
        return ((await response.json()) as { id: string }).id;
      };
      const stagedUnder = async (categoryId: string, key: string) => {
        const draft = {
          type: "withdrawal",
          date: "2026-03-02",
          payee: "Corner Shop",
          sourceAccountId: accountId,
          sourceAmount: "4.00",
          categoryId,
        };
        const response = await server.program(tokens.write, "POST", "/api/v1/staged-transactions", {
          draft,
          idempotencyKey: key,
        });
        expect(response.status, await response.clone().text()).toBe(201);
        const { id: stagedId, version } = (await response.json()) as {
          id: string;
          version: number;
        };
        return { stagedId, version, draft };
      };
      const target = await made(`Target ${tier}`);

      const one = await stagedUnder(await made(`Edited ${tier}`), `program-edited-${tier}`);
      const edited = await server.program(
        tokens[tier],
        "PUT",
        `/api/v1/staged-transactions/${one.stagedId}`,
        { draft: { ...one.draft, categoryId: target }, expectedVersion: one.version },
      );
      expect(edited.status, await edited.clone().text()).toBe(200);

      const many = await stagedUnder(await made(`Swept ${tier}`), `program-swept-${tier}`);
      const swept = await server.program(
        tokens[tier],
        "POST",
        "/api/v1/staged-transactions/bulk-edit",
        {
          selection: {
            mode: "ids",
            items: [{ id: many.stagedId, expectedVersion: many.version }],
          },
          patch: { categoryId: target },
          idempotencyKey: `program-sweep-${tier}`,
        },
      );
      expect(swept.status, await swept.clone().text()).toBe(200);

      const categories = await names("/api/v1/categories");
      expect(categories.includes(`Edited ${tier}`)).toBe(kept);
      expect(categories.includes(`Swept ${tier}`)).toBe(kept);
    });
  });

  it("is told apart from a browser and an agent in the history", async () => {
    await browser("POST", "/api/v1/categories", { name: "By hand", kind: "expense" });
    const made = await server.program(tokens.write, "POST", "/api/v1/categories", {
      name: "By program",
      kind: "expense",
    });
    expect(made.status).toBe(201);
    const response = await server.program(tokens.read, "GET", "/api/v1/audit-events?limit=100");
    const { items } = (await response.json()) as {
      items: { actorSource: string; clientId: string | null; after: { name?: string } | null }[];
    };
    const by = (name: string) => items.find((event) => event.after?.name === name);
    expect(by("By hand")).toMatchObject({ actorSource: "web", clientId: null });
    expect(by("By program")).toMatchObject({ actorSource: "http" });
    expect(by("By program")?.clientId).toBeTruthy();
  });

  /**
   * A dropped `dry_run` turns a rehearsal into a write, so a program is refused
   * over a field that is not there, on every route that reads a body.
   */
  it("is told about a field no route takes, where a browser's is passed over", async () => {
    const noBody = [
      "DELETE /api/v1/proposals/:id",
      "DELETE /api/v1/connected-apps/:clientId",
      "DELETE /api/v1/budget-moves/:id",
    ];
    const quiet: string[] = [];
    for (const route of ROUTE_SCOPES.keys()) {
      const [method, pattern] = route.split(" ") as [string, string];
      if (method === "GET" || noBody.includes(route)) continue;
      const path = pattern.replace(/:id\b/, id);
      const response = await server.program(tokens.write, method, path, {
        // What a proposal takes depends on its kind, so that one names one.
        ...(route === "POST /api/v1/proposals" ? { kind: "merge_payees" } : {}),
        dry_run: true,
      });
      if (response.status !== 422 || !(await response.text()).includes("dry_run")) {
        quiet.push(`${route} answered ${response.status}`);
      }
    }
    expect(quiet).toEqual([]);
    const passed = await browser("POST", "/api/v1/categories", {
      name: "From an older tab",
      kind: "expense",
      dry_run: true,
    });
    expect(passed.status).toBe(201);
  });

  it("is told about one inside what it sends, and an entry keeps its notes", async () => {
    const draft = {
      type: "deposit",
      date: "2026-03-02",
      toAccountId: accountId,
      amount: "12.00",
      payee: "Refund desk",
    };
    const send = (method: string, path: string, body: object) =>
      server.program(tokens.write, method, path, body);
    const made = await send("POST", "/api/v1/transactions", {
      draft: { ...draft, notes: "Ask about the second box" },
      idempotencyKey: "notes-kept",
    });
    expect(made.status, await made.clone().text()).toBe(201);
    const entry = (await made.json()) as { id: string; version: number };
    const misspelled = { ...draft, note: "They sent it" };

    for (const [method, path, body, field] of [
      [
        "PUT",
        `/api/v1/transactions/${entry.id}`,
        { draft: misspelled, expectedVersion: entry.version },
        "draft.note",
      ],
      [
        "POST",
        "/api/v1/transactions",
        { draft: misspelled, idempotencyKey: "misspelled" },
        "draft.note",
      ],
      [
        "POST",
        "/api/v1/proposals",
        {
          kind: "update_transaction",
          transactionId: entry.id,
          expectedVersion: entry.version,
          draft: misspelled,
          idempotencyKey: "misspelled-proposal",
        },
        "draft.note",
      ],
      [
        "POST",
        "/api/v1/csv/preview",
        { csv: "Date,Amount\n2026-03-02,1.00\n", mapping: { date: "Date", ammount: "Amount" } },
        "mapping.ammount",
      ],
    ] as const) {
      const answer = await send(method, path, body);
      expect([path, answer.status, await answer.json()]).toEqual([
        path,
        422,
        { error: expect.objectContaining({ details: [expect.objectContaining({ field })] }) },
      ]);
    }
    const kept = await server.program(tokens.read, "GET", `/api/v1/transactions/${entry.id}`);
    expect(await kept.json()).toMatchObject({ notes: "Ask about the second box" });

    const waiting = await send("POST", "/api/v1/staged-transactions", {
      draft: misspelled,
      idempotencyKey: "misspelled-waiting",
    });
    expect(waiting.status).toBe(201);
    const older = await browser("PUT", `/api/v1/transactions/${entry.id}`, {
      draft: { ...misspelled, notes: "Ask about the second box" },
      expectedVersion: entry.version,
    });
    expect(older.status).toBe(200);
  });

  it("starts an entry from a template by copying the draft, whatever side that holds", async () => {
    const made = await server.program(tokens.write, "POST", "/api/v1/transaction-templates", {
      name: "Refund, copied",
      draft: {
        type: "deposit",
        fromAccountId: accountId,
        toAccountId: accountId,
        amount: "4.00",
        payee: "Refund desk",
      },
    });
    expect(made.status, await made.clone().text()).toBe(201);
    const { id: templateId, draft } = (await made.json()) as { id: string; draft: object };
    expect(draft).toHaveProperty("fromAccountId");
    const entry = await server.program(tokens.write, "POST", "/api/v1/transactions", {
      draft: { ...draft, date: "2026-03-03", templateId },
      idempotencyKey: "from-a-template",
    });
    expect(entry.status, await entry.clone().text()).toBe(201);
  });

  it("is told about a query parameter no route takes, on a read and on a write", async () => {
    const quiet: string[] = [];
    for (const route of ROUTE_SCOPES.keys()) {
      const [method, pattern] = route.split(" ") as [string, string];
      const path = pattern.replace(":report", "net-worth").replace(/:(?:id|clientId)\b/, id);
      const response = await server.program(tokens.write, method, `${path}?dryRn=true`);
      if (response.status !== 422 || !(await response.text()).includes('"field":"dryRn"')) {
        quiet.push(`${route} answered ${response.status}`);
      }
    }
    expect(quiet).toEqual([]);
    // An old spelling is held to the new one's parameters, and an unknown path
    // is still not found.
    const renamed = await server.program(
      tokens.read,
      "GET",
      `/api/v1/staged/${id}/duplicate?dryRn=true`,
    );
    expect(renamed.status).toBe(422);
    expect((await server.program(tokens.read, "GET", "/api/v1/nowhere?a=1")).status).toBe(404);
    const listed = await server.program(
      tokens.read,
      "GET",
      `/api/v1/transactions?accountId=${accountId}&limit=5`,
    );
    expect(listed.status).toBe(200);
    expect((await browser("GET", "/api/v1/transactions?dryRn=true")).status).toBe(200);
  });

  it("is told about a parameter sent twice, where a browser is answered on the first", async () => {
    for (const twice of [
      `accountId=${accountId}&accountId=${id}`,
      `accountIds=${accountId}&accountIds=${id}`,
      "limit=5&limit=6",
    ]) {
      const path = `/api/v1/transactions?${twice}`;
      const response = await server.program(tokens.read, "GET", path);
      expect(response.status, path).toBe(422);
      expect((await refusal(response)).details).toEqual([
        expect.objectContaining({
          field: twice.split("=")[0],
          message: expect.stringContaining("more than once"),
        }),
      ]);
      expect((await browser("GET", path)).status, path).toBe(200);
    }
  });

  /**
   * Node gives out before PostgreSQL on some versions and after it on others,
   * and at a different depth in each thing that walks a draft. One depth was
   * tested once, on the version that never gives out there.
   */
  it("is told what is wrong with JSON nested too deeply, wherever that is found out", async () => {
    const nested = (depth: number) =>
      server.request("/api/v1/staged-transactions", {
        method: "POST",
        headers: { authorization: `Bearer ${tokens.stage}`, "content-type": "application/json" },
        body: `{"idempotencyKey":"nested-${depth}","draft":{"payee":"Deep","more":${'{"a":'.repeat(depth)}1${"}".repeat(depth)}}}`,
      });
    for (const depth of [1_000, 2_500, 3_500, 4_500, 6_000, 9_000, 30_000]) {
      const answer = await nested(depth);
      if (depth < 6_000 && answer.status === 201) continue;
      expect([depth, answer.status, (await refusal(answer)).message]).toEqual([
        depth,
        422,
        expect.stringContaining("nested too deeply"),
      ]);
    }
  });

  it("is told the same of an edit to a row that is waiting", async () => {
    const waiting = (await (
      await server.program(tokens.stage, "POST", "/api/v1/staged-transactions", {
        idempotencyKey: "nested-edit",
        draft: { payee: "Shallow" },
      })
    ).json()) as { id: string; version: number };
    for (const depth of [9_000, 30_000]) {
      const answer = await server.request(`/api/v1/staged-transactions/${waiting.id}`, {
        method: "PUT",
        headers: { authorization: `Bearer ${tokens.stage}`, "content-type": "application/json" },
        body: `{"expectedVersion":${waiting.version},"draft":{"more":${'{"a":'.repeat(depth)}1${"}".repeat(depth)}}}`,
      });
      expect([depth, answer.status, (await refusal(answer)).message]).toEqual([
        depth,
        422,
        expect.stringContaining("nested too deeply"),
      ]);
    }
  });

  it("is told a name cut short in the middle of an emoji is taken, as any other is", async () => {
    const cut = "Dinners \ud83c";
    const make = () =>
      server.program(tokens.write, "POST", "/api/v1/categories", { name: cut, kind: "expense" });
    expect((await make()).status).toBe(201);
    const again = await make();
    expect([again.status, (await refusal(again)).message]).toEqual([
      409,
      expect.stringContaining("already"),
    ]);
  });

  it("sends JSON like everybody else", async () => {
    const response = await server.request("/api/v1/categories", {
      method: "PUT",
      headers: { authorization: `Bearer ${tokens.write}` },
    });
    expect([404, 415]).toContain(response.status);
    const post = await server.request("/api/v1/categories", {
      method: "POST",
      headers: { authorization: `Bearer ${tokens.write}`, "content-type": "text/plain" },
      body: "{}",
    });
    expect(post.status).toBe(415);
  });

  it("is told where to sign in when it has no token, or one that is no good", async () => {
    const none = await server.request("/api/v1/accounts");
    expect(none.status).toBe(401);
    expect(none.headers.get("www-authenticate")).toMatch(/^Bearer resource_metadata="/);
    const bad = await server.program("not-a-token", "POST", "/api/v1/categories", {});
    expect(bad.status).toBe(401);
    expect(bad.headers.get("www-authenticate")).toContain('error="invalid_token"');
    // A load balancer's cookie does not make a program a browser, so it is still
    // told to sign in again rather than that it came from the wrong place.
    const sticky = await server.request("/api/v1/categories", {
      method: "POST",
      headers: {
        authorization: "Bearer not-a-token",
        cookie: "AWSALB=somewhere",
        origin: "",
        "content-type": "application/json",
      },
      body: "{}",
    });
    expect(sticky.status).toBe(401);
    expect(sticky.headers.get("www-authenticate")).toContain('error="invalid_token"');
    // The pages ask this on every signed-out visit, and it takes no token.
    const session = await server.request("/api/v1/session");
    expect(session.status).toBe(401);
    expect(session.headers.get("www-authenticate")).toBeNull();
  });

  /**
   * A proxy in front of a deployment may put a bearer of its own on every
   * request. A browser behind one keeps working, and keeps being a browser: the
   * header is not a way past the check on where a request came from.
   */
  it("leaves a browser alone when something else put a token on its request", async () => {
    const foreign = { authorization: "Bearer somebody.elses.token" };
    expect((await browser("GET", "/api/v1/accounts", undefined, foreign)).status).toBe(200);
    const signedOut = await server.request("/api/v1/session?optional=true", { headers: foreign });
    expect(signedOut.status).toBe(200);
    expect(await signedOut.json()).toBeNull();
    const made = await browser(
      "POST",
      "/api/v1/categories",
      { name: "Behind a proxy", kind: "expense" },
      foreign,
    );
    expect(made.status).toBe(201);
    const forged = await browser(
      "POST",
      "/api/v1/categories",
      { name: "Forged", kind: "expense" },
      { ...foreign, origin: "https://elsewhere.example" },
    );
    expect(forged.status).toBe(403);
    expect((await refusal(forged)).code).toBe("CROSS_ORIGIN_REQUEST");
  });

  /** An agent told its token is no good asks somebody to sign it in again. */
  it("is not told its token is no good when the database cannot be reached", async () => {
    const { getDb } = await import("../../src/server/db/client.js");
    const down = vi.spyOn(getDb(), "select").mockImplementation(() => {
      throw new Error("connection refused");
    });
    try {
      expect((await server.program(tokens.read, "GET", "/api/v1/accounts")).status).toBe(500);
      expect(await server.mcp(tokens.read)).toBe(500);
    } finally {
      down.mockRestore();
    }
    expect((await server.program(tokens.read, "GET", "/api/v1/accounts")).status).toBe(200);
  });

  it("stops everywhere at once when the person disconnects it", async () => {
    expect(await server.mcp(tokens.stage)).toBe(200);
    const revoked = await browser("DELETE", `/api/v1/connected-apps/${staging}`, {});
    expect(revoked.ok).toBe(true);
    expect(await server.mcp(tokens.stage)).toBe(401);
    expect((await server.program(tokens.stage, "GET", "/api/v1/accounts")).status).toBe(401);
  });
});
