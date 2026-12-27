import { expect, test, type Locator, type Page } from "@playwright/test";
import { randomUUID } from "node:crypto";
import { todayIn } from "../../src/shared/recurrence-dates.js";
import { ofxFile } from "../support/statement-files.js";
import { layOutAt, sidewaysBy } from "./support/page-width.js";

/**
 * An account agreed with its bank's own file, from the keyboard and on a phone.
 *
 * What needs a browser is what stays on screen and where focus is. The
 * difference is only worth showing as each entry is ticked if it can be seen
 * from the entry being ticked, however far down the list that is; and every
 * step here either keeps focus on what was pressed or has to put it somewhere,
 * because the thing that was pressed is gone.
 */
const person = {
  email: `reconciliation-${Date.now()}@example.com`,
  password: "correct-horse-battery-staple-9",
  name: "Reconciliation",
};
const today = todayIn(Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC");
const back = (days: number) =>
  new Date(Date.parse(`${today}T00:00:00Z`) - days * 86_400_000).toISOString().slice(0, 10);
const statementDay = back(10);

let page: Page;
let checking: string;

async function post(path: string, data: unknown) {
  const response = await page.request.post(path, {
    data,
    headers: { Origin: new URL(page.url()).origin },
  });
  expect(response.status(), await response.text()).toBeLessThan(300);
  return response.json();
}

const spend = (payee: string, amount: string, date: string) =>
  post("/api/v1/transactions", {
    idempotencyKey: randomUUID(),
    draft: { type: "withdrawal", date, payee, amount, fromAccountId: checking },
  });

test.describe.configure({ mode: "serial" });

test.beforeAll(async ({ browser }) => {
  test.setTimeout(90_000);
  page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  await page.goto("/");
  const toggle = page.getByRole("button", { name: "Sign up" });
  const heading = page.getByRole("heading", { name: "Create your account" });
  await expect(heading.or(toggle)).toBeVisible();
  if (await toggle.isVisible()) await toggle.click();
  await page.getByLabel("Your name").fill(person.name);
  await page.getByLabel("Email address").fill(person.email);
  await page.getByLabel(/^Password/).fill(person.password);
  await page.getByLabel(/^Confirm password/).fill(person.password);
  await page.getByRole("button", { name: "Create account" }).click();
  await expect(page.getByRole("navigation", { name: "Main navigation" })).toBeVisible();
  const account = await post("/api/v1/accounts", {
    name: "Checking",
    type: "checking",
    currency: "USD",
    openingBalance: "1000.00",
    openingDate: back(60),
  });
  checking = account.id;
  // More than a window's worth, so the last of them is a long way down.
  for (let one = 1; one <= 30; one += 1) await spend(`Shop ${one}`, "10.00", back(50 - one));
  await spend("After the statement", "5.00", back(8));
  // The bank has two lines the books do not, and says what was there after them.
  await post("/api/v1/statement-file:stage", {
    file: ofxFile([
      {
        account: "111",
        lines: [
          { date: back(12), amount: "-20.00", id: "A-1", name: "Harbor Hardware" },
          { date: statementDay, amount: "-30.00", id: "A-2", name: "Corner Cafe" },
        ],
        balance: { amount: "655.00", date: statementDay },
      },
    ]),
    fileName: "march.ofx",
    idempotencyKey: randomUUID(),
    accountDecisions: [{ key: "111", action: "match", id: checking }],
  });
});

test.afterAll(async () => page.close());

const press = async (what: Locator, key = "Enter") => {
  await what.focus();
  await page.keyboard.press(key);
};
const said = (text: string | RegExp) => page.locator(".alert", { hasText: text });

test("starts from the balance the bank's file carried", async () => {
  await page.goto(`/accounts/${checking}`);
  await press(page.getByRole("link", { name: "Reconcile account" }));
  await expect(page.getByRole("heading", { name: "Reconcile Checking" })).toBeVisible();
  await expect(said("Your bank’s file says $655.00")).toContainText("(march.ofx)");
  await press(page.getByRole("button", { name: "Use this balance" }));
  await expect(page.getByLabel(/^Statement date/)).toHaveValue(statementDay);
  await press(page.getByRole("button", { name: "Start reconciliation" }));
  await expect(said("Reconciliation started.")).toBeFocused();
  // Nothing in the books came from the file, so nothing starts ticked: 1,000 to 655.
  await expect(page.getByText("$345.00 left to find")).toBeVisible();
  const missing = page.getByRole("region", { name: "In a file and not in your books" });
  await expect(missing).toContainText("2 rows are waiting for review.");
  await expect(missing).toContainText("Harbor Hardware");
});

test("keeps the difference on screen from the last entry down, and the cursor on its box", async () => {
  for (const [width, height] of [
    [1280, 700],
    [390, 740],
    [320, 640],
  ] as const) {
    await layOutAt(page, width, height);
    await page.goto(`/accounts/${checking}/reconcile`);
    const box = page.getByRole("checkbox", { name: /^After the statement/ });
    await expect(box).toBeVisible();
    await box.scrollIntoViewIfNeeded();
    const left = page.getByText(/left to find$/);
    await expect(left).toBeInViewport({ ratio: 1 });
    const before = await left.textContent();
    await press(box, "Space");
    await expect(box).toBeChecked();
    await expect(left).not.toHaveText(before!);
    await expect(box).toBeFocused();
    // Seen, and not under the bar that is stuck above it.
    const covered = await box.evaluate((input) => {
      const { x, y, width: wide, height: tall } = input.getBoundingClientRect();
      const top = document.elementFromPoint(x + wide / 2, y + tall / 2);
      return top !== input && !input.closest("td")!.contains(top);
    });
    expect(covered, `${width}px: the box is under something`).toBe(false);
    await page.keyboard.press("Space");
    await expect(left).toHaveText(before!);
    const over = await sidewaysBy(page);
    expect(over, `${width}px scrolls sideways by ${over}px`).toBeLessThanOrEqual(0);
  }
  await page.setViewportSize({ width: 1280, height: 800 });
});

test("finishes with what is left recorded, and says so where it was", async () => {
  await page.goto(`/accounts/${checking}/reconcile`);
  await press(page.getByRole("button", { name: "Tick everything up to this date" }));
  // Thirty at $10, and the two the bank has are still in the queue.
  await expect(said(/^Every entry up to .* is ticked\.$/)).toBeFocused();
  await expect(page.getByText("$45.00 left to find")).toBeVisible();
  await expect(page.getByRole("checkbox", { name: /^After the statement/ })).not.toBeChecked();
  const finish = page.getByRole("button", { name: "Finish reconciliation" });
  await press(finish);
  const dialog = page.getByRole("dialog", { name: "Finish with a balance adjustment" });
  await expect(dialog).toContainText("2 rows waiting in Staged");
  await page.keyboard.press("Escape");
  await expect(finish).toBeFocused();
  // The browser says a dialog closed a moment after it has, and a key pressed
  // inside that moment, which no hand is quick enough for, opens one it shuts.
  await page.waitForTimeout(250);
  await press(finish);
  await press(dialog.getByRole("button", { name: "Record adjustment" }));
  await expect(said("Checking is reconciled to $655.00")).toBeFocused();
  await expect(page.getByRole("heading", { name: /^Statement of/ })).toBeVisible();
});

test("says what an older entry does to it before it is deleted, and puts it right in one press", async () => {
  await page.goto("/transactions?preset=all-time");
  await press(page.getByRole("button", { name: /^Delete Shop 30/ }));
  const dialog = page.getByRole("dialog");
  await expect(dialog).toContainText("You reconciled Checking to $655.00");
  await expect(dialog).toContainText("$10.00");
  await press(dialog.getByRole("button", { name: /^Delete/ }));
  await expect(dialog).toBeHidden();

  await page.goto(`/accounts/${checking}`);
  await expect(page.getByText(/^Reconciled to/).first()).toBeVisible();
  const align = page.getByRole("button", { name: "Bring adjustment into line" });
  await expect(page.getByText("Shop 30").first()).toBeVisible();
  await press(align);
  await expect(align).toBeHidden();
  await expect(page.locator(".alert-success")).toBeFocused();
});

test("sets a balance in one step, on a phone", async () => {
  await layOutAt(page, 390, 740);
  await page.goto(`/accounts/${checking}`);
  await press(page.getByRole("button", { name: "Update balance" }).first());
  const dialog = page.getByRole("dialog");
  await dialog.getByLabel(/^Balance/).fill("700");
  await expect(dialog).toContainText("neither income nor spending");
  const over = await sidewaysBy(page);
  expect(over).toBeLessThanOrEqual(0);
  await press(dialog.getByRole("button", { name: "Update balance" }));
  await expect(dialog).toBeHidden();
  await expect(page.locator(".alert-success")).toBeFocused();
  const account = await (await page.request.get(`/api/v1/accounts/${checking}`)).json();
  expect(Number(account.balance)).toBe(700);
});
