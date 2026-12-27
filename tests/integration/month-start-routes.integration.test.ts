import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { addPeriods, CALENDAR_MONTHS, periodAt } from "../../src/shared/periods.js";
import { todayIn } from "../../src/shared/recurrence-dates.js";
import { agentDeployment, BASE } from "./support/agent-sign-in.js";

/**
 * The day a month starts on, over the wire a browser, a program and an agent
 * each use: chosen in one, and read by the others the same day.
 *
 * On the real clock, because the deployment is the real one. So each date is
 * worked out from today, and none is written down.
 */
const integration = describe.skipIf(!process.env.TEST_DATABASE_URL);

integration("the day a month starts on, over the wire", () => {
  const deployment = agentDeployment("month_start_routes");
  let person: { cookie: string; userId: string };
  let token: string;
  let sent = 0;
  const key = () => `month-start-wire-${(sent += 1)}`;

  const browser = async (method: string, path: string, body?: unknown) => {
    const response = await deployment.request(path, {
      method,
      cookie: person.cookie,
      headers: { origin: BASE, "content-type": "application/json", "idempotency-key": key() },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    return { status: response.status, body: (await response.json()) as never };
  };
  /** One tool over the transport an agent uses, with what it declares checked on the way out. */
  const tool = async (name: string, args: Record<string, unknown> = {}) => {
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
        params: { name, arguments: args },
      }),
    });
    const text = await response.text();
    const said = text.startsWith("{") ? text : text.split("data: ")[1]!;
    const { result } = JSON.parse(said) as {
      result: { isError?: boolean; structuredContent?: { result: never }; content: unknown };
    };
    return { failed: result.isError ?? false, result: result.structuredContent?.result, said };
  };

  beforeAll(async () => {
    await deployment.start();
    person = await deployment.person("owner");
    token = (
      await deployment.connect(
        person.cookie,
        "openid offline_access ledger:read ledger:stage ledger:write",
        undefined,
        "ledger:write",
      )
    ).tokens.access_token;
  }, 120_000);
  afterAll(async () => {
    await deployment.stop();
  });

  // A calendar month that has not begun, so that no day of it is behind anybody.
  const later = addPeriods("month", `${todayIn("UTC").slice(0, 7)}-01`, 3);

  it("is chosen in the browser and read by the session, a program and an agent", async () => {
    const chosen = await browser("PUT", "/api/v1/preferences", {
      timezone: "UTC",
      defaultCurrency: "USD",
      monthStartDay: 25,
    });
    expect(chosen).toMatchObject({ status: 200, body: { monthStartDay: 25 } });
    const { monthStarts } = chosen.body as { monthStarts: object[] };
    expect(monthStarts).toHaveLength(1);
    const session = await browser("GET", "/api/v1/session");
    expect(session.body).toMatchObject({ preferences: { monthStartDay: 25, monthStarts } });
    // A program has no session to read, and is answered with the same record.
    const program = await deployment.program(token, "PUT", "/api/v1/preferences", {
      monthStartDay: 25,
    });
    expect(await program.json()).toMatchObject({ monthStartDay: 25, monthStarts });
    const agent = await tool("get_preferences");
    expect(agent).toMatchObject({ failed: false, result: { monthStartDay: 25, monthStarts } });
  });

  it("gives an agent the days of every period beside the date it is kept under", async () => {
    const category = await tool("create_category", {
      name: "Food",
      kind: "expense",
      idempotencyKey: key(),
    });
    const { id: categoryId } = category.result as unknown as { id: string };
    const calendar = periodAt(CALENDAR_MONTHS, "month", later);
    const theirs = periodAt([{ firstMonth: "2000-01-01", day: 25 }], "month", later);
    expect(theirs.start).not.toBe(calendar.start);
    const named = { periodStart: later, start: theirs.start, end: theirs.end };
    const target = { categoryId, currency: "USD", periodUnit: "month" };
    const plan = await tool("create_budget_plan", {
      ...target,
      // The day they are paid, which is a day of the month called the next one.
      activeFrom: theirs.start,
      amount: "100.00",
      idempotencyKey: key(),
    });
    expect(plan.result, plan.said).toMatchObject({
      activeFrom: later,
      start: theirs.start,
      end: null,
      targetPeriod: null,
    });
    const entry = await tool("set_budget_entry", {
      ...target,
      periodStart: theirs.end,
      amount: "70.00",
      idempotencyKey: key(),
    });
    expect(entry.result, entry.said).toMatchObject(named);
    // Every read that names a period, each held by the SDK to what it declares.
    for (const [name, args] of [
      ["list_budget_plans", {}],
      ["list_budget_entries", {}],
      ["get_budget_report", {}],
      ["get_budget_year", {}],
      ["suggest_budgets", {}],
      ["list_budget_moves", {}],
      ["get_scheduled_spending", {}],
      ["get_forecast", {}],
      ["get_report", { report: "categories", bucket: "month" }],
    ] as const) {
      const read = await tool(name, args);
      expect(read.failed, `${name}: ${read.said}`).toBe(false);
      expect(read.result, name).toBeDefined();
    }
  });

  it("is set by an agent, and refused in words where it is no day of a month", async () => {
    const set = await tool("set_preferences", { monthStartDay: 10, idempotencyKey: key() });
    expect(set.result, set.said).toMatchObject({ monthStartDay: 10, timezone: "UTC" });
    const refused = await tool("set_preferences", { monthStartDay: 40, idempotencyKey: key() });
    expect(refused.said).toContain("Choose a day from 1 to 31");
    const inBrowser = await browser("PUT", "/api/v1/preferences", { monthStartDay: 0 });
    expect(inBrowser.status).toBe(422);
    expect(JSON.stringify(inBrowser.body)).toContain("Choose a day from 1 to 31");
    expect((await browser("GET", "/api/v1/session")).body).toMatchObject({
      preferences: { monthStartDay: 10 },
    });
  });
});
