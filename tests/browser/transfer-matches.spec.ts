import { expect, test, type Page } from "@playwright/test";
import { randomUUID } from "node:crypto";
import { todayIn } from "../../src/shared/recurrence-dates.js";

/**
 * Two waiting rows made one transfer, and taken apart again, from the keyboard.
 *
 * What needs a browser is where focus is: each step takes away the row or the
 * dialog it was pressed in. And the queue's heading holds three buttons once a
 * duplicate and a transfer are both waiting, which no other seed gives it.
 */
const person = {
  email: `transfer-matches-${Date.now()}@example.com`,
  password: "correct-horse-battery-staple-9",
  name: "Transfer Matches",
};
const today = todayIn(Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC");

async function signUp(page: Page) {
  await page.goto("/");
  const toggle = page.getByRole("button", { name: "Sign up" });
  const heading = page.getByRole("heading", { name: "Create your account" });
  await expect(heading.or(toggle)).toBeVisible();
  if (await toggle.isVisible()) await toggle.click();
  await expect(heading).toBeVisible();
  await page.getByLabel("Your name").fill(person.name);
  await page.getByLabel("Email address").fill(person.email);
  await page.getByLabel(/^Password/).fill(person.password);
  await page.getByLabel(/^Confirm password/).fill(person.password);
  await page.getByRole("button", { name: "Create account" }).click();
  await expect(page.getByRole("navigation", { name: "Main navigation" })).toBeVisible();
}

test("two halves are joined, committed and taken apart from the keyboard", async ({ page }) => {
  test.setTimeout(90_000);
  await signUp(page);
  const post = async (path: string, data: unknown) => {
    const response = await page.request.post(path, {
      data,
      headers: { Origin: new URL(page.url()).origin },
    });
    expect(response.status(), await response.text()).toBeLessThan(300);
    return response.json();
  };
  const account = (name: string, type: string) =>
    post("/api/v1/accounts", {
      name,
      type,
      currency: "USD",
      openingDate: today,
      openingBalance: "900.00",
    });
  const checking = await account("Checking", "checking");
  const card = await account("Card", "credit_card");
  const stage = (draft: Record<string, unknown>) =>
    post("/api/v1/staged-transactions", {
      idempotencyKey: randomUUID(),
      draft: { date: today, ...draft },
    });
  await stage({
    type: "withdrawal",
    payee: "Card Autopay",
    amount: "250.00",
    fromAccountId: checking.id,
  });
  await stage({ type: "deposit", payee: "Thank you", amount: "250.00", toAccountId: card.id });
  for (const amount of ["12.00", "12.00"]) {
    await stage({ type: "withdrawal", payee: "Corner Cafe", amount, fromAccountId: checking.id });
  }

  for (const width of [1440, 1050, 900, 820, 390]) {
    await page.setViewportSize({ width, height: 860 });
    await page.goto("/staged");
    await expect(page.getByRole("link", { name: "Review 2 possible transfers" })).toBeVisible();
    await expect(page.getByRole("link", { name: /possible duplicate/ })).toBeVisible();
    const overflow = await page.evaluate(
      () => document.scrollingElement!.scrollWidth - window.innerWidth,
    );
    expect(overflow, `${width}px scrolls sideways by ${overflow}px`).toBeLessThanOrEqual(0);
  }
  await page.setViewportSize({ width: 1280, height: 860 });

  await page.getByRole("link", { name: "Review 2 possible transfers" }).focus();
  await page.keyboard.press("Enter");
  const join = page.getByRole("button", { name: "Join as one transfer" });
  await expect(join).toBeVisible();
  await join.focus();
  await page.keyboard.press("Enter");
  await expect(
    page.locator(".alert", { hasText: "are one transfer now. Nothing else in the queue" }),
  ).toBeFocused();

  await page.goto("/staged");
  await page.getByRole("button", { name: /Commit Card Autopay/ }).click();
  await expect(page.locator(".alert", { hasText: "Card Autopay committed." })).toBeFocused();
  await page.goto("/transactions");
  const row = page.getByRole("row", { name: /Card Autopay/ });
  await expect(row).toContainText("Checking → Card");

  const menu = page.getByRole("button", { name: /Actions for Card Autopay/ });
  await menu.focus();
  await page.keyboard.press("Enter");
  await page.getByRole("button", { name: "Take this transfer apart" }).focus();
  await page.keyboard.press("Enter");
  const dialog = page.getByRole("dialog", { name: "Take this transfer apart?" });
  await expect(dialog).toContainText("Money in · +$250.00");
  await dialog.getByRole("button", { name: "Take it apart" }).focus();
  await page.keyboard.press("Enter");
  await expect(
    page.locator(".alert", { hasText: "One half is waiting in Staged again." }),
  ).toBeFocused();
  await expect(row).not.toContainText("→");
  await page.goto("/staged");
  await expect(page.getByRole("row", { name: /Thank you/ })).toContainText("Possible transfer");
});
