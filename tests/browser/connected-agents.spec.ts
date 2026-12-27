import { expect, test, type Page } from "@playwright/test";
import { randomUUID } from "node:crypto";
import { todayIn } from "../../src/shared/recurrence-dates.js";
import { askingAgent, REDIRECT } from "./support/agent.js";

/**
 * An agent signs in, is given less than it asked for, proposes something and
 * has its access ended, all from the keyboard.
 *
 * The whole of it over the routes an agent uses, because the screen and the
 * token are two halves of one answer: a choice the page drew and the server did
 * not keep would pass a test of either.
 */
const person = {
  email: `connected-agents-${Date.now()}@example.com`,
  password: "correct-horse-battery-staple-9",
  name: "Connected Agents",
};
const today = todayIn(Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC");

async function signUp(page: Page, email = person.email) {
  await page.goto("/");
  const toggle = page.getByRole("button", { name: "Sign up" });
  const heading = page.getByRole("heading", { name: "Create your account" });
  await expect(heading.or(toggle)).toBeVisible();
  if (await toggle.isVisible()) await toggle.click();
  await expect(heading).toBeVisible();
  await page.getByLabel("Your name").fill(person.name);
  await page.getByLabel("Email address").fill(email);
  await page.getByLabel(/^Password/).fill(person.password);
  await page.getByLabel(/^Confirm password/).fill(person.password);
  await page.getByRole("button", { name: "Create account" }).click();
  await expect(page.getByRole("navigation", { name: "Main navigation" })).toBeVisible();
}

test("an agent is given less than it asked for, and is shown out", async ({ page, context }) => {
  test.setTimeout(90_000);
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  await signUp(page);
  const { origin } = new URL(page.url());
  const opened = await page.request.post("/api/v1/accounts", {
    data: {
      name: "Checking",
      type: "checking",
      currency: "USD",
      openingDate: today,
      openingBalance: "900.00",
    },
    headers: { Origin: origin },
  });
  const checking = await opened.json();

  // What somebody setting an agent up reads and takes away.
  await page.goto("/settings");
  await page.getByRole("button", { name: "Copy address" }).press("Enter");
  await expect(page.getByText("Copied.")).toBeVisible();
  const address = await page.evaluate(() => navigator.clipboard.readText());
  expect(address).toMatch(/\/mcp$/);

  const { authorize, signIn } = await askingAgent(origin, "Kitchen agent");
  await page.route(`${REDIRECT}**`, (route) => route.fulfill({ body: "Back at the agent" }));

  await page.goto(authorize);
  const propose = page.getByRole("radio", { name: /^Read and propose/ });
  await expect(propose).toBeChecked();
  await expect(page.getByText(/90 days without being used/)).toBeVisible();
  // The arrows move between the levels, as they do in any group of radios.
  await propose.press("ArrowDown");
  await expect(page.getByRole("radio", { name: /^Read, propose and write/ })).toBeChecked();
  await page.keyboard.press("ArrowUp");
  await expect(propose).toBeChecked();
  await page.getByRole("button", { name: "Allow access" }).press("Enter");
  await page.waitForURL(`${REDIRECT}**`);

  const { scope, asAgent } = await signIn(page.url());
  expect(scope).toBe("openid offline_access ledger:read ledger:stage");
  expect((await asAgent("/api/v1/categories", { name: "Snacks", kind: "expense" })).status).toBe(
    403,
  );
  const draft = {
    type: "withdrawal",
    date: today,
    payee: "Corner shop",
    amount: "12.50",
    fromAccountId: checking.id,
  };
  expect(
    (await asAgent("/api/v1/staged-transactions", { draft, idempotencyKey: randomUUID() })).status,
  ).toBe(201);

  // Everything about it is on one page, reached from Settings.
  await page.goto("/settings");
  await page.getByRole("link", { name: "Kitchen agent" }).press("Enter");
  await expect(page.getByRole("heading", { name: "Kitchen agent", level: 1 })).toBeVisible();
  await expect(page.getByText(/“Corner shop” created/)).toBeVisible();
  await page.getByRole("link", { name: "Review 1 in Staged" }).press("Enter");
  await expect(page.getByRole("checkbox", { name: "Select Corner shop" })).toBeVisible();
  await page.goBack();

  await page.getByRole("button", { name: "Revoke access" }).press("Enter");
  await page.getByRole("dialog").getByRole("button", { name: "Revoke access" }).press("Enter");
  const done = page.getByRole("status").filter({ hasText: "can no longer reach this ledger" });
  await expect(done).toBeFocused();
  expect((await asAgent("/api/v1/accounts")).status).toBe(401);
  // What it did outlives its access.
  await expect(page.getByText(/“Corner shop” created/)).toBeVisible();
});

/**
 * A link in the mail opens a tab of its own, and somebody signs in there. The
 * agent's tab reads who is signed in when it is looked at again, as it does
 * here on being loaded again, and it went to the Overview: the request was gone
 * with its address, and the agent waited for an answer nobody could give.
 */
test("an agent's request is still there after signing in from another tab", async ({
  page,
  context,
}) => {
  const email = `other-tab-${Date.now()}@example.com`;
  await signUp(page, email);
  const { origin } = new URL(page.url());
  await context.clearCookies();

  const { authorize } = await askingAgent(origin, "Waiting agent");
  await page.goto(authorize);
  await expect(page.getByRole("heading", { name: "Sign in with your email" })).toBeVisible();
  const elsewhere = await context.request.post("/api/auth/sign-in/email", {
    data: { email, password: person.password },
    headers: { Origin: origin },
  });
  expect(elsewhere.status()).toBe(200);

  await page.reload();
  await expect(page.getByRole("heading", { name: "Allow access to your ledger?" })).toBeVisible();
  await expect(page.getByText("Waiting agent")).toBeVisible();
  await expect(page.getByText(email)).toBeVisible();
});
