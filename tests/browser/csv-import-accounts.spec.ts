import { expect, test, type Page } from "@playwright/test";
import { chooseByKeyboard } from "./support/ledger-file-import.js";

/**
 * A CSV holding two accounts, imported from the keyboard into a ledger that has
 * none, through the real API.
 *
 * jsdom holds the questions and the request they become. What it cannot hold is
 * a real file chosen from the keyboard, a native select answered by typing, and
 * Tab going from each answer to the next, into the fields it opened.
 */

const person = {
  email: `csv-accounts-${Date.now()}@example.com`,
  password: "correct-horse-battery-staple-9",
  name: "CSV Accounts",
};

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

const file = [
  "Date,Payee,Amount,Account",
  "2026-01-02,Corner Market,-12.50,Everyday",
  "2026-01-03,Payroll,900.00,Everyday",
  "2026-01-04,Book Shop,-20.00,Visa",
].join("\n");

test("a file naming two accounts is imported from the keyboard", async ({ page }) => {
  await signUp(page);
  await page.goto("/import");
  await chooseByKeyboard(page, page.locator(".import-steps"), file, "bank.csv");
  await expect(page.getByLabel("Account column")).toHaveValue("Account");

  const everyday = page.getByLabel('"Everyday" goes to');
  await everyday.focus();
  await page.keyboard.type("Create");
  await expect(everyday).toHaveValue("create");
  const opening = page.getByRole("group", { name: 'New account for "Everyday"' });
  await page.keyboard.press("Tab");
  await expect(opening.getByLabel("Account name")).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(opening.getByLabel("Account type")).toBeFocused();
  await page.keyboard.type("Checking");
  await page.keyboard.press("Tab");
  await expect(opening.getByLabel("Currency")).toBeFocused();
  await page.keyboard.press("Tab");

  const visa = page.getByLabel('"Visa" goes to');
  await expect(visa).toBeFocused();
  await page.keyboard.type("Decide");
  await expect(visa).toHaveValue("leave_staged");

  const stage = page.getByRole("button", { name: "Stage all rows" });
  await stage.focus();
  await page.keyboard.press("Enter");
  await expect(
    page.getByText("Accounts: 0 matched, 1 new, and 1 to choose in Staged."),
  ).toBeVisible();
  const review = page.getByRole("link", { name: "Review these 3 rows" });
  await review.focus();
  await page.keyboard.press("Enter");
  await expect(page.getByText("Corner Market").first()).toBeVisible();
  await expect(page.getByText("Book Shop").first()).toBeVisible();

  await page.goto("/accounts");
  await expect(page.getByRole("link", { name: "Everyday" }).first()).toBeVisible();
  await expect(page.getByText("Visa")).toHaveCount(0);
});
