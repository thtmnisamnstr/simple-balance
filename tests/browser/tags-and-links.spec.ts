import { randomUUID } from "node:crypto";
import { expect, test, type Page } from "@playwright/test";

/**
 * Tags and links on an entry, through the real API.
 *
 * The page tests hold what the fields send against answers of their own. What
 * only a browser has is here: a key that finishes a tag without submitting the
 * form it is in, a menu that fits the screen, and what a page opened from a
 * link is told about where it was opened from.
 */

const person = {
  email: `tags-${Date.now()}@example.com`,
  password: "correct-horse-battery-staple-9",
  name: "Tags",
};

/** The same sign-up the other browser specs do, and for the reason they give. */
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

/** A write through the real API, as the signed-in page, with the Origin the guard checks. */
async function post(page: Page, path: string, data: unknown) {
  const response = await page.request.post(path, {
    data,
    headers: { Origin: new URL(page.url()).origin },
  });
  expect(response.status(), await response.text()).toBeLessThan(300);
  return (await response.json()) as { id: string };
}

/** Never looked up: every request to it is answered below, and counted. */
const RECEIPT = "https://receipts.example/2026/dinner?table=4";

test.describe.configure({ mode: "serial" });

test.describe("tags and links", () => {
  let page: Page;
  let checking: string;
  const opened: Record<string, string>[] = [];

  test.beforeAll(async ({ browser }) => {
    page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
    await page.context().route("https://receipts.example/**", async (route) => {
      opened.push(await route.request().allHeaders());
      await route.fulfill({ contentType: "text/html", body: "<title>Dinner</title>A receipt" });
    });
    await signUp(page);
    checking = (
      await post(page, "/api/v1/accounts", {
        name: "Everyday checking",
        type: "checking",
        currency: "USD",
        openingDate: "2024-01-01",
        openingBalance: "1000.00",
      })
    ).id;
    const food = (await post(page, "/api/v1/categories", { name: "Eating out", kind: "expense" }))
      .id;
    const fares = (await post(page, "/api/v1/categories", { name: "Fares", kind: "expense" })).id;
    for (const [date, payee, amount, categoryId] of [
      ["2026-05-02", "Night train", "80.00", fares],
      ["2026-05-03", "Harbor cafe", "12.50", food],
      ["2026-06-20", "Corner cafe", "7.00", food],
    ] as const) {
      await post(page, "/api/v1/transactions", {
        idempotencyKey: randomUUID(),
        draft: { type: "withdrawal", date, payee, amount, fromAccountId: checking, categoryId },
      });
    }
  });

  test.afterAll(async () => {
    await page.close();
  });

  const row = (payee: string) => page.getByRole("row").filter({ hasText: payee });
  const marks = (payee: string) =>
    page.getByRole("list", { name: `Tags and links on ${payee}` }).getByRole("listitem");

  test("an entry is tagged and linked from the keyboard, and Enter saves nothing early", async () => {
    await page.goto("/transactions?preset=all-time");
    await page.getByRole("button", { name: "Add transaction" }).first().click();
    const form = page.getByRole("dialog");
    await form.getByRole("radio", { name: /withdrawal/i }).check();
    await form
      .getByRole("combobox", { name: "Account", exact: true })
      .selectOption({ label: "Everyday checking · USD" });
    await form
      .getByRole("textbox", { name: /^Amount/ })
      .first()
      .fill("45.00");
    await form.getByRole("textbox", { name: /^Date/ }).fill("2026-05-04");
    await form.getByRole("combobox", { name: "Payee" }).fill("Trattoria");

    const tag = form.getByRole("combobox", { name: "Add a tag" });
    await tag.focus();
    await page.keyboard.type("Rome");
    await page.keyboard.press("Enter");
    await expect(form.getByRole("button", { name: "Remove tag Rome" })).toBeVisible();
    await expect(tag).toHaveValue("");
    await expect(form, "Enter finished a tag and not the form").toBeVisible();
    await page.keyboard.type("Owed to me, with Sam,");
    await expect(form.getByRole("button", { name: /^Remove tag/ })).toHaveCount(3);
    await form.getByRole("button", { name: "Remove tag with Sam" }).press("Enter");
    await expect(tag).toBeFocused();
    await expect(form.getByText("Saving will add “Rome”, “Owed to me” as new tags.")).toBeVisible();

    await form.getByRole("button", { name: "Add link" }).press("Enter");
    await expect(form.getByRole("textbox", { name: "Link 1" })).toBeFocused();
    await page.keyboard.type(RECEIPT);
    await form.getByRole("button", { name: "Commit transaction" }).click();
    await expect(form).toBeHidden();

    await expect(marks("Trattoria")).toHaveText(["Rome", "Owed to me", "receipts.example"]);
    expect(opened, "nothing fetches a link before somebody opens it").toEqual([]);
  });

  test("a link opens in a tab of its own that is told nothing", async () => {
    const opening = page.waitForEvent("popup");
    await marks("Trattoria").getByRole("link", { name: "receipts.example" }).click();
    const tab = await opening;
    await expect(tab).toHaveURL(RECEIPT);
    expect(
      await tab.evaluate(() => ({ opener: window.opener as unknown, from: document.referrer })),
    ).toEqual({ opener: null, from: "" });
    expect(opened.length).toBeGreaterThan(0);
    expect(opened.map((headers) => headers["referer"])).toEqual(opened.map(() => undefined));
    await tab.close();
  });

  test("a mass edit tags the rows chosen and leaves the tags they had", async () => {
    await row("Night train").getByRole("checkbox").check();
    await row("Trattoria").getByRole("checkbox").check();
    await page.getByRole("button", { name: "Edit selected" }).click();
    const dialog = page.getByRole("dialog", { name: "Edit selected transactions" });
    await dialog.getByRole("checkbox", { name: "Add tags" }).check();
    await dialog.getByRole("combobox", { name: "Tag to add" }).fill("Italy 2026");
    await dialog.getByRole("button", { name: "Apply changes" }).click();
    await expect(dialog).toBeHidden();
    await expect(marks("Night train")).toHaveText(["Italy 2026"]);
    await expect(marks("Trattoria")).toHaveText([
      "Rome",
      "Owed to me",
      "Italy 2026",
      "receipts.example",
    ]);
  });

  test("the list and the report agree about a tag, and the report gives no total", async () => {
    await page.goto("/reports/tags?preset=all-time&bucket=none");
    const cell = (tag: string) => row(tag).getByRole("cell").first();
    await expect(cell("Italy 2026")).toHaveText("$125.00");
    await expect(cell("Rome")).toHaveText("$45.00");
    await expect(page.getByText("An entry with two tags is counted under both")).toBeVisible();
    await expect(page.getByRole("rowheader", { name: /^Total/ })).toHaveCount(0);

    await page.getByRole("link", { name: "Italy 2026" }).click();
    await expect(page.getByRole("heading", { level: 1, name: "Italy 2026" })).toBeVisible();
    await expect(row("Night train")).toBeVisible();
    await expect(row("Trattoria")).toBeVisible();
    await expect(row("Harbor cafe")).toHaveCount(0);

    // The same two, found from the list by somebody choosing the tag there.
    await page.goto("/transactions?preset=all-time");
    const menu = page.getByRole("button", { name: /^Filter by tag/ });
    await menu.focus();
    await page.keyboard.press("Enter");
    await page.keyboard.press("Tab");
    await expect(page.getByRole("checkbox", { name: "Italy 2026" })).toBeFocused();
    await page.keyboard.press("Space");
    await page.keyboard.press("Escape");
    await expect(menu).toBeFocused();
    await expect(menu).toHaveText("Italy 2026");
    await expect(row("Harbor cafe")).toHaveCount(0);
    await expect(row("Night train")).toBeVisible();
    await expect(row("Trattoria")).toBeVisible();
  });

  test("the tag menu fits a phone wherever it is offered", async () => {
    // Made by an entry that names it, which is the only way one ever is.
    await post(page, "/api/v1/transactions", {
      idempotencyKey: randomUUID(),
      draft: {
        type: "withdrawal",
        date: "2026-07-01",
        payee: "Plumber",
        amount: "90.00",
        fromAccountId: checking,
        tagNames: ["Everything the insurer asked for after the leak in the upstairs bathroom"],
      },
    });
    for (const width of [320, 390, 781]) {
      await page.setViewportSize({ width, height: 700 });
      for (const path of ["/transactions", "/staged", "/reports/categories"]) {
        const at = `${path} at ${width}px`;
        await page.goto(`${path}?preset=all-time`);
        await page.getByRole("button", { name: /^Filter by tag/ }).click();
        const popover = page.locator(".filter-menu-popover");
        await expect(popover.locator("li")).toHaveCount(4);
        const box = (await popover.boundingBox())!;
        expect(box.x, `${at} starts on the screen`).toBeGreaterThanOrEqual(0);
        expect(box.x + box.width, `${at} ends on the screen`).toBeLessThanOrEqual(width);
        expect(
          await page.evaluate(
            () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
          ),
          `${at} scrolls the page`,
        ).toBe(0);
        await page.keyboard.press("Escape");
      }
    }
    await page.setViewportSize({ width: 1280, height: 900 });
  });

  test("a tag is renamed, merged and deleted, and the entries stay", async () => {
    await page.goto("/tags");
    const said = page.locator(".alert");
    await page.getByRole("button", { name: "Rename Rome" }).click();
    const renaming = page.getByRole("dialog", { name: "Rename tag" });
    await renaming.getByLabel("Name").fill("Rome in spring");
    await renaming.getByLabel("Name").press("Enter");
    await expect(said).toHaveText("“Rome” is now called “Rome in spring”.");
    await expect(said).toBeFocused();

    await page.getByRole("checkbox", { name: "Select Rome in spring for merging" }).check();
    await page.getByRole("checkbox", { name: "Select Italy 2026 for merging" }).check();
    await page.getByRole("combobox", { name: "Tag to keep" }).selectOption("Italy 2026");
    await page.getByRole("button", { name: "Merge", exact: true }).click();
    await page.getByRole("button", { name: "Merge tags" }).click();
    await expect(said).toContainText("1 tag merged into “Italy 2026”.");

    await page.getByRole("button", { name: "Delete Owed to me" }).click();
    await page.getByRole("button", { name: "Delete tag" }).click();
    await expect(said).toHaveText("“Owed to me” deleted, and taken off 1 entry and 0 staged rows.");

    await page.goto("/transactions?preset=all-time");
    await expect(marks("Trattoria")).toHaveText(["Italy 2026", "receipts.example"]);
    await expect(row("Trattoria")).toContainText("$45.00");
  });
});
