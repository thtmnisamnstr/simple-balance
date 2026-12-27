import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { agentDeployment } from "./support/agent-sign-in.js";

/**
 * What an agent was let do, who can say so, and what it did with it, over the
 * routes a browser and an agent use.
 */
const integration = describe.skipIf(!process.env.TEST_DATABASE_URL);
const EVERYTHING = "openid profile email offline_access ledger:read ledger:stage ledger:write";
const DAY = 24 * 60 * 60 * 1_000;

type Page<Item> = { items: Item[]; nextCursor: string | null };
type Entry = {
  entityType: string;
  entityId: string;
  operation: string;
  clientId: string | null;
  clientName: string | null;
};

integration("letting an agent in less far than it asked", () => {
  const deployment = agentDeployment("agent_access");
  let owner: { cookie: string; userId: string };
  let other: { cookie: string; userId: string };
  let account: string;

  /** One tool call, as an agent makes it. */
  const call = async (token: string, name: string, input: Record<string, unknown> = {}) => {
    const response = await deployment.request("/mcp", {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        accept: "application/json, text/event-stream",
        "content-type": "application/json",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name, arguments: input },
      }),
    });
    const text = await response.text();
    if (!response.ok) return { status: response.status, result: undefined };
    const data = text.startsWith("{") ? text : text.slice(text.indexOf("data: ") + 6);
    const { result } = JSON.parse(data) as { result: { structuredContent?: { result: unknown } } };
    return { status: 200, result: result.structuredContent?.result as Record<string, unknown> };
  };
  const read = async <Body>(path: string, cookie = owner.cookie) =>
    (await (await deployment.request(path, { cookie })).json()) as Body;
  const query = async <Row>(statement: ReturnType<typeof sql>) => {
    const { getDb } = await import("../../src/server/db/client.js");
    return (await getDb().execute(statement)).rows as Row[];
  };
  const draft = (payee: string) => ({
    type: "withdrawal",
    date: "2026-03-04",
    payee,
    fromAccountId: account,
    amount: "12.50",
  });

  beforeAll(async () => {
    await deployment.start({ DATABASE_POOL_SIZE: "1" });
    owner = await deployment.person("owner");
    other = await deployment.person("other");
    const opened = await deployment.json(
      "/api/v1/accounts",
      {
        name: "Checking",
        type: "checking",
        currency: "USD",
        openingDate: "2026-01-01",
        openingBalance: "100.00",
      },
      owner.cookie,
    );
    expect(opened.status).toBe(201);
    ({ id: account } = (await opened.json()) as { id: string });
  }, 120_000);
  afterAll(async () => {
    await deployment.stop();
  });

  it("grants what was chosen, and tells the agent what was held back", async () => {
    const { tokens } = await deployment.connect(
      owner.cookie,
      EVERYTHING,
      undefined,
      "ledger:stage",
    );
    expect(tokens.scope.split(" ").sort()).toEqual([
      "email",
      "ledger:read",
      "ledger:stage",
      "offline_access",
      "openid",
      "profile",
    ]);
    expect(tokens.refresh_token).toBeTruthy();
    expect((await call(tokens.access_token, "whoami")).result).toMatchObject({
      withheldScopes: ["ledger:write"],
      email: "owner@agents.test",
    });
    // The write itself, and not only the word for it.
    expect(
      (await call(tokens.access_token, "create_transaction", { idempotencyKey: "x".repeat(8) }))
        .status,
    ).toBe(403);
  });

  // What a client asks for when a call needed more: that one scope, which
  // includes the two under it without naming them.
  it("can give a client that asked only to write leave to read", async () => {
    const { tokens } = await deployment.connect(
      owner.cookie,
      "openid ledger:write",
      undefined,
      "ledger:read",
    );
    expect(tokens.scope).toBe("openid ledger:read");
    expect((await call(tokens.access_token, "whoami")).result).toMatchObject({
      scopes: ["ledger:read", "openid"],
      withheldScopes: ["ledger:stage", "ledger:write"],
    });
  });

  // A client that is refused a call asks again for the one level that call
  // needed, so what it was told no about before is not in what it asks now.
  it("still says what was held back before, to an agent that comes back for less", async () => {
    const { clientId } = await deployment.connect(
      owner.cookie,
      EVERYTHING,
      undefined,
      "ledger:read",
    );
    const { tokens } = await deployment.connect(
      owner.cookie,
      "openid ledger:stage",
      clientId,
      "ledger:read",
    );
    expect((await call(tokens.access_token, "whoami")).result).toMatchObject({
      withheldScopes: ["ledger:stage", "ledger:write"],
    });
    const { tokens: more } = await deployment.connect(
      owner.cookie,
      EVERYTHING,
      clientId,
      "ledger:write",
    );
    expect((await call(more.access_token, "whoami")).result).toMatchObject({ withheldScopes: [] });
  });

  // It is about to be replaced, and until then nobody has refused it anything.
  it("says nothing was held back to a token from before the agent was given more", async () => {
    const { clientId, tokens } = await deployment.connect(
      owner.cookie,
      "openid ledger:read",
      undefined,
      "ledger:read",
    );
    await deployment.connect(owner.cookie, EVERYTHING, clientId, "ledger:write");
    expect((await call(tokens.access_token, "whoami")).result).toMatchObject({
      scopes: ["ledger:read", "openid"],
      withheldScopes: [],
    });
  });

  // The page from before there was a choice sends none, and showed all of it.
  it("grants the request as it was made where nothing was chosen", async () => {
    const { tokens } = await deployment.connect(owner.cookie, "openid ledger:write");
    expect(tokens.scope).toBe("openid ledger:write");
    expect((await call(tokens.access_token, "whoami")).result).toMatchObject({
      withheldScopes: [],
    });
  });

  it("refuses a level it does not know, and leaves the question open", async () => {
    const clientId = await deployment.register();
    const { consentCode } = await deployment.askConsent(clientId, owner.cookie, EVERYTHING);
    for (const access of ["everything", "", "openid"]) {
      expect((await deployment.answer(consentCode, owner.cookie, true, access)).status).toBe(400);
    }
    expect((await deployment.answer(consentCode, owner.cookie, true, "ledger:read")).status).toBe(
      200,
    );
  });

  it("starts from what this very client was given before", async () => {
    const asked = async (clientId: string) => {
      const { consentCode } = await deployment.askConsent(clientId, owner.cookie, EVERYTHING);
      const shown = await read<{ grantedScopes: string[] | null }>(
        `/api/auth/oauth2/consent-request?consent_code=${consentCode}`,
      );
      return shown.grantedScopes;
    };
    const { clientId } = await deployment.connect(
      owner.cookie,
      EVERYTHING,
      await deployment.register("Same name"),
      "ledger:read",
    );
    expect(await asked(clientId)).toContain("ledger:read");
    expect(await asked(clientId)).not.toContain("ledger:stage");
    // Another that calls itself the same is a stranger.
    expect(await asked(await deployment.register("Same name"))).toBeNull();
  });

  it("takes back what the agent held beyond the choice, everywhere", async () => {
    const { clientId, tokens: wide } = await deployment.connect(owner.cookie, EVERYTHING);
    const { tokens: theirs } = await deployment.connect(other.cookie, EVERYTHING, clientId);
    const { tokens: elsewhere } = await deployment.connect(owner.cookie, EVERYTHING);

    const { tokens: narrow } = await deployment.connect(
      owner.cookie,
      EVERYTHING,
      clientId,
      "ledger:read",
    );
    expect(await deployment.mcp(wide.access_token)).toBe(401);
    expect((await deployment.refresh(clientId, wide.refresh_token!)).error).toBe("invalid_grant");
    for (const token of [narrow, theirs, elsewhere]) {
      expect(await deployment.mcp(token.access_token)).toBe(200);
    }
    const [app] = (
      await read<{ clientId: string; scopes: string[] }[]>("/api/v1/connected-apps")
    ).filter((each) => each.clientId === clientId);
    expect(app!.scopes).not.toContain("ledger:write");
    // Nor would a replica of the release before still honor it.
    const old = await query<{ scopes: string }>(sql`select scopes from auth_oauth_access_token
      where client_id = ${clientId} and user_id = ${owner.userId}`);
    expect(old.map((row) => row.scopes).join(" ")).not.toContain("ledger:write");
  });

  it("leaves a grant no wider than the choice alone", async () => {
    const { clientId, tokens: first } = await deployment.connect(
      owner.cookie,
      EVERYTHING,
      undefined,
      "ledger:read",
    );
    await deployment.connect(owner.cookie, EVERYTHING, clientId, "ledger:read");
    expect(await deployment.mcp(first.access_token)).toBe(200);
  });

  it("does not let an agent keep a level by not mentioning it", async () => {
    const { clientId, tokens: wide } = await deployment.connect(owner.cookie, EVERYTHING);
    await deployment.connect(
      owner.cookie,
      "openid ledger:read ledger:stage",
      clientId,
      "ledger:stage",
    );
    expect(await deployment.mcp(wide.access_token)).toBe(401);
    expect((await deployment.refresh(clientId, wide.refresh_token!)).error).toBe("invalid_grant");
  });

  // The page from before says nothing about taking anything back.
  it("leaves what an agent held alone where the page offered no choice", async () => {
    const { clientId, tokens: wide } = await deployment.connect(owner.cookie, EVERYTHING);
    await deployment.connect(owner.cookie, "openid ledger:read", clientId);
    expect(await deployment.mcp(wide.access_token)).toBe(200);
  });

  describe("a code nobody has traded yet", () => {
    const trade = async (fields: Record<string, string>) => {
      const response = await deployment.form("/api/auth/mcp/token", fields);
      return { status: response.status, body: (await response.json()) as Record<string, unknown> };
    };

    it("buys no more than a later answer allows", async () => {
      const clientId = await deployment.register();
      const wide = await deployment.approve(owner.cookie, EVERYTHING, clientId, "ledger:write");
      const narrow = await deployment.approve(owner.cookie, EVERYTHING, clientId, "ledger:read");
      expect(await trade(wide)).toMatchObject({ status: 400, body: { error: "invalid_grant" } });
      expect(await trade(narrow)).toMatchObject({ status: 200 });
    });

    it("buys nothing once the agent is revoked", async () => {
      const clientId = await deployment.register();
      const code = await deployment.approve(owner.cookie, EVERYTHING, clientId, "ledger:write");
      const revoked = await deployment.request(`/api/v1/connected-apps/${clientId}`, {
        method: "DELETE",
        cookie: owner.cookie,
        headers: { "content-type": "application/json", origin: "http://localhost:3000" },
        body: "{}",
      });
      expect(revoked.status).toBe(200);
      expect(await trade(code)).toMatchObject({ status: 400, body: { error: "invalid_grant" } });
    });
  });

  // A replica of the release before issued it and nothing here has read it yet.
  it("takes back a wider grant only the old tables know of", async () => {
    const clientId = await deployment.register();
    await query(sql`insert into auth_oauth_access_token
        (id, access_token, refresh_token, access_token_expires_at, refresh_token_expires_at,
         client_id, user_id, scopes)
      values ('old-wide', 'old-wide-access', 'old-wide-refresh', now() + interval '1 hour',
        now() + interval '7 days', ${clientId}, ${owner.userId}, ${EVERYTHING})`);
    await query(sql`insert into auth_oauth_consent
        (id, client_id, user_id, scopes, consent_given, created_at, updated_at)
      values ('old-consent', ${clientId}, ${owner.userId}, ${EVERYTHING}, true, now(), now())`);
    await deployment.connect(owner.cookie, EVERYTHING, clientId, "ledger:read");
    expect((await deployment.refresh(clientId, "old-wide-refresh")).error).toBe("invalid_grant");
  });

  it("stays signed in for ninety days from the last time it was used", async () => {
    const { clientId, tokens } = await deployment.connect(owner.cookie);
    const left = async () => {
      const [row] = await query<{
        expires_at: string;
      }>(sql`select expires_at from auth_agent_refresh
        where client_id = ${clientId} and revoked is null`);
      return (new Date(row!.expires_at).getTime() - Date.now()) / DAY;
    };
    expect(await left()).toBeCloseTo(90, 1);
    // As one a week from its end would be, which is all the release before gave.
    await query(sql`update auth_agent_refresh set expires_at = now() + interval '7 days'
      where client_id = ${clientId}`);
    const renewed = await deployment.refresh(clientId, tokens.refresh_token!);
    expect(renewed.status).toBe(200);
    expect(await left()).toBeCloseTo(90, 1);
  });

  it("remembers a used refresh token for a week and not for ninety days", async () => {
    const { clientId, tokens } = await deployment.connect(owner.cookie);
    const used = () =>
      query(sql`select 1 from auth_agent_refresh
        where client_id = ${clientId} and revoked is not null`);
    const second = await deployment.refresh(clientId, tokens.refresh_token!);
    const third = await deployment.refresh(clientId, second.refresh_token!);
    expect(await used()).toHaveLength(2);
    await query(sql`update auth_agent_refresh set revoked = now() - interval '8 days'
      where client_id = ${clientId} and revoked is not null`);
    const fourth = await deployment.refresh(clientId, third.refresh_token!);
    expect(fourth.status).toBe(200);
    expect(await used()).toHaveLength(1);
    expect(await deployment.mcp(fourth.access_token)).toBe(200);
  });

  it("names the agent that acted, and finds what it did and what it is waiting on", async () => {
    const clientId = await deployment.register("Kitchen agent");
    const { tokens } = await deployment.connect(owner.cookie, EVERYTHING, clientId, "ledger:write");
    const { result: staged } = await call(tokens.access_token, "create_staged_transaction", {
      draft: draft("Grocer"),
      idempotencyKey: "stage-by-agent",
    });
    const mine = await deployment.json(
      "/api/v1/staged-transactions",
      { draft: { ...draft("Typed by hand"), amount: "8.00" }, idempotencyKey: "stage-by-hand" },
      owner.cookie,
    );
    expect(mine.status).toBeLessThan(300);

    const waiting = () =>
      read<Page<{ id: string }>>(`/api/v1/staged-transactions?clientId=${clientId}`);
    expect((await waiting()).items.map((row) => row.id)).toEqual([staged!.id]);
    // It corrects the row typed by hand, which does not make that one its own.
    const byHand = (await mine.json()) as { id: string; version: number };
    const { result: corrected } = await call(tokens.access_token, "update_staged_transaction", {
      id: byHand.id,
      input: {
        draft: { ...draft("Corrected"), amount: "8.00" },
        expectedVersion: byHand.version,
      },
      idempotencyKey: "corrected-by-agent",
    });
    expect(corrected).toMatchObject({ id: byHand.id });
    expect((await waiting()).items.map((row) => row.id)).toEqual([staged!.id]);
    // Somebody else asking about the same agent is told about their own ledger.
    expect(
      (await read<Page<unknown>>(`/api/v1/staged-transactions?clientId=${clientId}`, other.cookie))
        .items,
    ).toEqual([]);

    // Committed by the person, from what the agent proposed.
    const committed = await deployment.json(
      "/api/v1/staged-transactions/commit",
      {
        stagedIds: [staged!.id],
        expectedVersions: { [staged!.id as string]: staged!.version },
        idempotencyKey: "commit-by-hand",
      },
      owner.cookie,
    );
    expect(committed.status).toBe(200);
    expect((await waiting()).items).toEqual([]);

    const [entry] = await query<{ id: string }>(sql`select id from ledger_transaction
      where user_id = ${owner.userId} and payee = 'Grocer'`);
    const history = await read<Page<Entry>>(`/api/v1/audit-events?transactionId=${entry!.id}`);
    expect(
      history.items.map(({ entityType, operation, clientName }) => [
        entityType,
        operation,
        clientName,
      ]),
    ).toEqual(
      expect.arrayContaining([
        ["staged_transaction", "create", "Kitchen agent"],
        ["staged_transaction", "commit", null],
        ["transaction", "create_from_stage", null],
      ]),
    );

    const did = await read<Page<Entry>>(`/api/v1/audit-events?clientId=${clientId}`);
    expect(did.items.length).toBeGreaterThan(0);
    expect(new Set(did.items.map((each) => each.clientName))).toEqual(new Set(["Kitchen agent"]));
    expect(new Set(did.items.map((each) => each.clientId))).toEqual(new Set([clientId]));

    const { result: proposed } = await call(tokens.access_token, "propose_bulk_delete", {
      selection: { mode: "ids", items: [{ id: entry!.id, expectedVersion: 1 }] },
      idempotencyKey: "propose-by-agent",
    });
    expect(proposed).toMatchObject({ clientId, clientName: "Kitchen agent" });
    expect((await read<Page<unknown>>("/api/v1/proposals")).items).toMatchObject([
      { id: proposed!.id, clientName: "Kitchen agent" },
    ]);

    // Disconnected, and its history still says who it was.
    await deployment.request(`/api/v1/connected-apps/${clientId}`, {
      method: "DELETE",
      cookie: owner.cookie,
      headers: { "content-type": "application/json", origin: "http://localhost:3000" },
      body: "{}",
    });
    expect(
      (await read<Page<Entry>>(`/api/v1/audit-events?clientId=${clientId}&limit=1`)).items[0],
    ).toMatchObject({ clientName: "Kitchen agent" });
  });

  it("refuses a page marker carried to another agent's history", async () => {
    const { clientId, tokens } = await deployment.connect(owner.cookie, EVERYTHING);
    for (const payee of ["One", "Two"]) {
      await call(tokens.access_token, "create_staged_transaction", {
        draft: draft(payee),
        idempotencyKey: `history-${payee}`,
      });
    }
    const first = await read<Page<unknown>>(`/api/v1/audit-events?clientId=${clientId}&limit=1`);
    expect(first.nextCursor).toBeTruthy();
    const next = `cursor=${encodeURIComponent(first.nextCursor!)}&limit=1`;
    const same = await deployment.request(`/api/v1/audit-events?clientId=${clientId}&${next}`, {
      cookie: owner.cookie,
    });
    expect(same.status).toBe(200);
    const moved = await deployment.request(`/api/v1/audit-events?${next}`, {
      cookie: owner.cookie,
    });
    expect(moved.status).toBe(422);
  });
});
