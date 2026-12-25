import { expect, test, type Page } from "@playwright/test";
import { chooseByKeyboard } from "./support/ledger-file-import.js";

/**
 * The first day, from signing up to a balance on the Overview, with no pointer.
 *
 * jsdom holds each of these screens on its own. What it cannot hold is that one
 * leads to the next: a real file, opened from the first screen into a ledger
 * with no account in it, committed, and read back as a total.
 */

const password = "correct-horse-battery-staple-9";

async function signUp(page: Page, name: string) {
  await page.goto("/");
  const toggle = page.getByRole("button", { name: "Sign up" });
  const heading = page.getByRole("heading", { name: "Create your account" });
  await expect(heading.or(toggle)).toBeVisible();
  await expect(page.getByText("No bank login, ever.")).toBeVisible();
  if (await toggle.isVisible()) await toggle.click();
  await expect(heading).toBeVisible();
  await page.getByLabel("Your name").fill("First Steps");
  await page.getByLabel("Email address").fill(`${name}-${Date.now()}@example.com`);
  await page.getByLabel(/^Password/).fill(password);
  await page.getByLabel(/^Confirm password/).fill(password);
  await page.getByRole("button", { name: "Create account" }).click();
  await expect(page.getByRole("heading", { name: "Three ways to start" })).toBeVisible();
}

const press = async (page: Page, role: "button" | "link", name: string) => {
  await page.getByRole(role, { name }).focus();
  await page.keyboard.press("Enter");
};

test("a bank file goes in on the first day, and opens its account", async ({ page }) => {
  await signUp(page, "first-file");
  await press(page, "link", "Go to Import/Export");
  await expect(page.getByRole("heading", { name: "Import and export" })).toBeVisible();
  const file = [
    "Date,Description,Amount",
    "2026-01-02,Corner Market,-12.50",
    "2026-01-03,Payroll,900.00",
  ].join("\n");
  await chooseByKeyboard(page, page.locator(".import-steps"), file, "bank.csv");

  const account = page.getByRole("group", { name: "New account for this file" });
  await account.getByLabel("Account name").focus();
  await page.keyboard.type("Everyday");
  await page.keyboard.press("Tab");
  await expect(account.getByLabel("Account type")).toBeFocused();
  await page.keyboard.type("Checking");
  await press(page, "button", "Stage all rows");
  await press(page, "link", "Review these 2 rows");

  await page.getByRole("checkbox", { name: "Select all staged transactions on this page" }).focus();
  await page.keyboard.press("Space");
  await press(page, "button", "Commit selected");
  await expect(page.getByText("Corner Market")).toHaveCount(0);

  await page.goto("/?preset=all-time");
  await expect(page.getByRole("heading", { name: "$887.50 total" })).toBeVisible();
  await expect(page.getByRole("link", { name: /Everyday/ })).toBeVisible();
  await expect(page.getByText(/budget/i).filter({ hasNotText: /^Budgets$/ })).toHaveCount(0);

  await page.getByRole("checkbox", { name: "Groceries" }).focus();
  await page.keyboard.press("Space");
  await press(page, "button", "Add chosen categories");
  await expect(page.locator(":focus")).toContainText("1 category added.");
  await page.reload();
  await expect(page.getByRole("heading", { name: "$887.50 total" })).toBeVisible();
  await expect(page.getByText("Start with a few categories?")).toHaveCount(0);
});

test("the example is looked at and left with nothing brought along", async ({ page }) => {
  await signUp(page, "first-example");
  const asked: string[] = [];
  page.on("request", (request) => {
    const { pathname } = new URL(request.url());
    if (pathname.startsWith("/api/")) asked.push(`${request.method()} ${pathname}`);
  });
  await press(page, "link", "See example");
  await expect(page.getByRole("heading", { name: "Example ledger" })).toBeVisible();
  expect(asked).toEqual([]);
  await page.getByRole("main").getByRole("link", { name: "Overview" }).focus();
  await page.keyboard.press("Enter");
  await expect(page.getByRole("heading", { name: "Three ways to start" })).toBeVisible();
});
