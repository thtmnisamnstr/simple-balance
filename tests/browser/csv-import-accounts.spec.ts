import { writeFile } from "node:fs/promises";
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

/**
 * The words say to drop a file in, and one dropped opened in the tab instead: the
 * input that takes it was one pixel wide. A drag sent through the browser rather
 * than an event made in the page, because what is being asked is which element a
 * real drop lands on.
 */
test("a file is taken wherever it is dropped, and shows how it will be read", async ({
  page,
}, testInfo) => {
  await signUp(page, `csv-drop-${Date.now()}@example.com`);
  await page.goto("/import");
  const path = testInfo.outputPath("dropped.csv");
  await writeFile(path, file);
  const devtools = await page.context().newCDPSession(page);
  const zones = page.locator(".file-drop");
  await expect(zones).toHaveCount(2);
  for (const index of [1, 0]) {
    const zone = zones.nth(index);
    await zone.scrollIntoViewIfNeeded();
    const box = (await zone.boundingBox())!;
    for (const type of ["dragEnter", "dragOver", "drop"] as const) {
      await devtools.send("Input.dispatchDragEvent", {
        type,
        x: box.x + 12,
        y: box.y + box.height - 12,
        data: { items: [], files: [path], dragOperationsMask: 1 },
      });
    }
    // The second zone takes Simple Balance files and says this is not one, which
    // is an answer from the same place.
    await expect(
      index === 0 ? page.getByLabel("Account column") : page.getByRole("alert").first(),
    ).toBeVisible();
  }
  await expect(page.getByLabel("Account column")).toHaveValue("Account");
  await expect(page).toHaveURL(/\/import$/);

  // And what is checked before staging is on screen beside it: the amount and
  // the verdict were past the edge of a card a third of the page wide.
  for (const name of ["Everyday", "Visa"]) {
    await page.getByLabel(`"${name}" goes to`).selectOption("leave_staged");
  }
  await page.getByRole("button", { name: "Dry run" }).click();
  await expect(page.getByRole("heading", { name: "As it will be read" })).toBeVisible();
  const cutOff = await page.locator(".import-preview .preview-table-wrap").evaluate((frame) => {
    const edge = frame.getBoundingClientRect().right;
    return ["Date", "Payee", "Amount", "Status"].filter((name) => {
      const heading = [...frame.querySelectorAll("thead th")].find(
        (cell) => cell.textContent === name,
      );
      return !heading || heading.getBoundingClientRect().right > edge;
    });
  });
  expect(cutOff).toEqual([]);
});

const wallet = (day: string) =>
  [
    "Wallet statement",
    "Account Activity,,,,,",
    "Date,Who,How much,Charged,State,Remark",
    `0${day}/04/2026,Corner Market,$12.50,0.00,Completed,Milk`,
    `0${day}/05/2026,Book Shop,$20.00,0.45,Completed,Atlas`,
    `0${day}/06/2026,Hotel,$90.00,0.00,Pending,Deposit`,
  ].join("\n");

const sideways = (page: Page) =>
  page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);

/**
 * What a file leaves open, answered at a phone's width without a pointer, and
 * the same answers standing there for the next one.
 */
test("a payment app's file is answered for once, from the keyboard", async ({ page }) => {
  await signUp(page, `csv-columns-${Date.now()}@example.com`);
  await page.evaluate(async () => {
    const opened = await fetch("/api/v1/accounts", {
      method: "POST",
      headers: { "Content-Type": "application/json", "Idempotency-Key": crypto.randomUUID() },
      body: JSON.stringify({
        name: "Wallet",
        type: "checking",
        currency: "USD",
        openingDate: "2026-01-01",
        openingBalance: "0",
      }),
    });
    if (!opened.ok) throw new Error(await opened.text());
  });
  await page.setViewportSize({ width: 320, height: 720 });
  await page.goto("/import");
  await chooseByKeyboard(page, page.locator(".import-steps"), wallet("1"), "wallet.csv");
  await expect(page.getByText("The headings are on line 3.")).toBeVisible();
  const answer = async (label: string, typed: string, value: string) => {
    const control = page.getByLabel(label, { exact: true });
    await control.focus();
    await page.keyboard.type(typed);
    await expect(control).toHaveValue(value);
  };
  await answer("Payee", "Who", "Who");
  await answer("Signed amount", "How", "How much");
  await answer("Date format", "DD", "DMY");
  await answer("An amount without a minus is", "Money o", "out");
  await answer("Fee", "Cha", "Charged");
  await page.getByLabel("Category for the fees").focus();
  await page.keyboard.type("Bank fees");
  await expect(page.getByRole("checkbox", { name: "Completed (2 rows)" })).toBeChecked();
  await expect(page.getByRole("checkbox", { name: "Pending (1 row)" })).not.toBeChecked();
  expect(await sideways(page)).toBeLessThanOrEqual(0);

  const stage = page.getByRole("button", { name: "Stage all rows" });
  await expect(stage).not.toHaveAttribute("aria-disabled", "true");
  await stage.focus();
  await page.keyboard.press("Enter");
  await expect(page.getByText("1 row was left out by its status.")).toBeVisible();
  await expect(page.getByRole("link", { name: "Review these 3 rows" })).toBeVisible();
  expect(await sideways(page)).toBeLessThanOrEqual(0);

  await page.goto("/import");
  await chooseByKeyboard(page, page.locator(".import-steps"), wallet("2"), "wallet.csv");
  await expect(page.getByText(/columns you used for the last Wallet file/)).toBeVisible();
  await expect(page.getByLabel("Payee", { exact: true })).toHaveValue("Who");
  await expect(page.getByLabel("An amount without a minus is")).toHaveValue("out");
  await expect(page.getByLabel("Category for the fees")).toHaveValue("Bank fees");
  await expect(stage).not.toHaveAttribute("aria-disabled", "true");

  await page.getByRole("button", { name: "Guess them again" }).focus();
  await page.keyboard.press("Enter");
  await expect(page.locator(":focus")).toContainText("guessed from the headings again");
  await expect(page.getByLabel("Payee", { exact: true })).toHaveValue("");
});
