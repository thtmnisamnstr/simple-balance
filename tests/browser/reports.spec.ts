import { readFile } from "node:fs/promises";
import { expect, test, type Page } from "@playwright/test";
import { randomUUID } from "node:crypto";
import Papa from "papaparse";

/**
 * Reports on some of the accounts, the two pages that print, and filters saved
 * by name, through the real API.
 *
 * The page tests hold what each of these sends and draws against answers of
 * their own. What they cannot hold is the half this tier is for: that the
 * figure a report shows is the sum of the entries its row opens, that a menu
 * drawn over the page can be used from a keyboard and stays on the screen, and
 * that what comes out of the printer has the figures on it.
 */

const person = {
  email: `reports-${Date.now()}@example.com`,
  password: "correct-horse-battery-staple-9",
  name: "Reports",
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

/** What a bank can send for a payee: 140 characters with nowhere to break a line. */
const REFERENCE = "NL91ABNA0417164300".repeat(8).slice(0, 140);
const SENTENCE =
  "Three weeks of deliveries at the old address and one more at the new one, billed late, with the deposit on the crates still to come back";

/**
 * How far text stands off white paper, for each thing with text of its own.
 * A browser prints no background, so white is what it is read against.
 */
const faintOnPaper = (page: Page) =>
  page.locator(".print-alone :is(h2, th, td, dt, dd)").evaluateAll((all) =>
    all.flatMap((one) => {
      const [r, g, b] = getComputedStyle(one)
        .color.match(/[\d.]+/g)!
        .map((part) => Number(part) / 255)
        .map((part) => (part <= 0.04045 ? part / 12.92 : ((part + 0.055) / 1.055) ** 2.4));
      const contrast = 1.05 / (0.2126 * r! + 0.7152 * g! + 0.0722 * b! + 0.05);
      return one.textContent && contrast < 4.5 ? [`${contrast.toFixed(2)} ${one.textContent}`] : [];
    }),
  );

/** Two tax years apart, and each on a day a calendar year would file elsewhere. */
const TAX_YEAR = "preset=custom&start=2025-04-06&end=2026-04-05";

test.describe.configure({ mode: "serial" });

test.describe("reports and saved filters", () => {
  let page: Page;
  let checking: string;
  let card: string;
  let savings: string;

  test.beforeAll(async ({ browser }) => {
    page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
    await signUp(page);
    const account = async (name: string, openingBalance: string) =>
      (
        await post(page, "/api/v1/accounts", {
          name,
          type: "checking",
          currency: "USD",
          openingDate: "2024-01-01",
          openingBalance,
        })
      ).id;
    checking = await account("Everyday checking", "1000.00");
    card = await account("Travel card", "0");
    savings = await account("Rainy-day savings", "50.00");
    const food = (await post(page, "/api/v1/categories", { name: "Groceries", kind: "expense" }))
      .id;
    const pay = (await post(page, "/api/v1/categories", { name: "Salary", kind: "income" })).id;
    const entry = (draft: Record<string, unknown>) =>
      post(page, "/api/v1/transactions", { idempotencyKey: randomUUID(), draft });
    const spent = (date: string, payee: string, amount: string, fromAccountId: string) =>
      entry({ type: "withdrawal", date, payee, amount, fromAccountId, categoryId: food });
    await spent("2025-04-05", "The day before", "3.00", checking);
    await spent("2025-04-06", "Corner Market", "20.25", checking);
    await spent("2026-04-05", "Corner Market", "9.75", card);
    await spent("2024-06-01", "Last year’s shop", "40.00", checking);
    await entry({
      type: "deposit",
      date: "2025-05-01",
      payee: "Acme Payroll",
      amount: "500.00",
      toAccountId: checking,
      categoryId: pay,
    });
    await entry({
      type: "transfer",
      date: "2025-06-01",
      payee: "Card payment",
      sourceAmount: "9.75",
      destinationAmount: "9.75",
      fromAccountId: checking,
      toAccountId: card,
    });
  });

  test.afterAll(async () => {
    await page.close();
  });

  const groceries = () => page.getByRole("row").filter({ hasText: "Groceries" });
  const sidewaysBy = () =>
    page.evaluate(
      () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
    );

  test("the accounts chosen from a keyboard are what the figures count", async () => {
    await page.goto(`/reports/categories?${TAX_YEAR}&bucket=none`);
    await expect(groceries().getByRole("cell").first()).toHaveText("$30.00");

    const menu = page.getByRole("button", { name: /^Filter by account/ });
    await menu.focus();
    await page.keyboard.press("Enter");
    await page.keyboard.press("Tab");
    await expect(page.getByRole("checkbox", { name: "Everyday checking" })).toBeFocused();
    await page.keyboard.press("Space");
    await expect(groceries().getByRole("cell").first()).toHaveText("$20.25");
    await page.keyboard.press("Space");
    // Checking, savings, then the card: the order the accounts are listed in.
    await page.keyboard.press("Tab");
    await page.keyboard.press("Tab");
    await expect(page.getByRole("checkbox", { name: "Travel card" })).toBeFocused();
    await page.keyboard.press("Space");
    await expect(groceries().getByRole("cell").first()).toHaveText("$9.75");
    await page.keyboard.press("Escape");
    await expect(menu).toBeFocused();
    await expect(page.getByRole("checkbox", { name: "Travel card" })).toBeHidden();
    expect(new URL(page.url()).searchParams.get("accounts")).toBe(card);

    // And from the row to its entries, still on the one account.
    await page.getByRole("link", { name: "Groceries" }).click();
    await expect(page.getByRole("button", { name: /^Filter by account/ })).toHaveText(
      "Travel card",
    );
    await expect(page.getByRole("row").filter({ hasText: "Corner Market" })).toHaveCount(1);
  });

  test("a figure opens the entries it is made of, and the file holds the page", async () => {
    await page.goto(`/reports/categories?${TAX_YEAR}&bucket=none&compare=1`);
    await expect(groceries().getByRole("cell").nth(0)).toHaveText("$30.00");
    // The year before ends the day before: 3.00 on its last day and 40.00.
    await expect(groceries().getByRole("cell").nth(1)).toHaveText("$43.00");

    await groceries().locator("summary").click();
    await groceries().getByRole("button", { name: "Show entries" }).click();
    const dialog = page.getByRole("dialog", { name: "Entries behind Groceries" });
    await expect(dialog.getByRole("row").filter({ hasText: "Corner Market" })).toHaveCount(2);
    await expect(dialog).toContainText("They add up to $30.00");
    await page.keyboard.press("Escape");
    await expect(dialog).toBeHidden();

    const saving = page.waitForEvent("download");
    await page.getByRole("button", { name: "Download CSV" }).click();
    const file = await saving;
    expect(file.suggestedFilename()).toBe("categories-2026-04-05.csv");
    const text = await readFile(await file.path(), "utf8");
    const { data } = Papa.parse<Record<string, string>>(text.replace(/^\ufeff/, ""), {
      header: true,
    });
    expect(data.find((line) => line["Category"] === "Groceries (expense)")).toEqual({
      Currency: "USD",
      Category: "Groceries (expense)",
      "Apr 6, 2025 – Apr 5, 2026": "30",
      "Apr 6, 2024 – Apr 5, 2025 (year before)": "43",
      Total: "30",
      "Total (year before)": "43",
    });
  });

  test("a year summary from 6 April to 5 April prints with its entries", async () => {
    await page.goto(`/reports/year-summary?${TAX_YEAR}`);
    await page.getByRole("checkbox", { name: "List the entries behind each figure" }).check();
    await expect(page.getByRole("rowheader", { name: "Corner Market" })).toHaveCount(2);
    await expect(page.getByRole("rowheader", { name: "The day before" })).toHaveCount(0);
    await expect(
      page.getByRole("row").filter({ hasText: "Income less spending" }).getByRole("cell"),
    ).toHaveText("$470.00");

    // US Letter upright, less a centimeter at each edge.
    await page.setViewportSize({ width: 740, height: 980 });
    await page.emulateMedia({ media: "print" });
    await expect(page.getByText("This isn’t tax advice.", { exact: false })).toBeVisible();
    await expect(page.getByText(/^Apr 6, 2025 – Apr 5, 2026\. This isn’t/)).toBeVisible();
    await expect(page.getByRole("navigation", { name: "Reports" })).toBeHidden();
    await expect(page.getByRole("button", { name: "Print" })).toBeHidden();
    const past = () =>
      page
        .locator(".summary-table :is(td, th)")
        .evaluateAll((cells) =>
          cells
            .filter(
              (cell) => cell.getBoundingClientRect().right > document.documentElement.clientWidth,
            )
            .map((cell) => cell.textContent),
        );
    expect(await past(), "cells past the edge of the sheet").toEqual([]);

    await page.emulateMedia({ media: null });
    await post(page, "/api/v1/transactions", {
      idempotencyKey: randomUUID(),
      draft: {
        type: "withdrawal",
        date: "2024-02-01",
        payee: REFERENCE,
        amount: "12.00",
        fromAccountId: savings,
      },
    });
    await page.goto(
      "/reports/year-summary?preset=custom&start=2023-04-06&end=2024-04-05&compare=1",
    );
    await page.getByRole("checkbox", { name: "List the entries behind each figure" }).check();
    await expect(page.getByRole("rowheader", { name: REFERENCE })).toBeVisible();
    // A4 with no margins, just past the width at which a table's first column
    // is held to a share of the screen.
    await page.setViewportSize({ width: 794, height: 1123 });
    await page.emulateMedia({ media: "print", colorScheme: "dark" });
    expect(await past(), "cells a long reference pushed off the sheet").toEqual([]);
    expect(await faintOnPaper(page)).toEqual([]);
    await page.emulateMedia({ media: null, colorScheme: null });
    await page.setViewportSize({ width: 1280, height: 900 });
  });

  test("a statement prints from its opening balance to its closing one", async () => {
    await page.goto(`/reports/account-statement?${TAX_YEAR}`);
    await page.getByLabel("Account on the statement").selectOption({ label: "Everyday checking" });
    await expect(page.getByRole("heading", { name: "Everyday checking" })).toBeVisible();
    const sums = async () =>
      Object.fromEntries(
        await page
          .locator(".statement-sums > div")
          .evaluateAll((lines) =>
            lines.map((line) => [
              line.querySelector("dt")!.textContent,
              line.querySelector("dd")!.textContent,
            ]),
          ),
      );
    // 1000 - 40 - 3 the day before; then 500 in, and 20.25 and 9.75 out.
    expect(await sums()).toEqual({
      "Opening balance": "$957.00",
      "Money in": "$500.00",
      "Money out": "$30.00",
      "Closing balance": "$1,427.00",
    });
    const rows = page.locator(".statement-table tbody tr");
    await expect(rows).toHaveCount(3);
    await expect(rows.last().getByRole("cell").last()).toHaveText("$1,427.00");
    await expect(rows.last()).toContainText("To Travel card");

    // As narrow as a sheet, where the same list on a screen is stacked.
    await page.setViewportSize({ width: 740, height: 980 });
    await page.emulateMedia({ media: "print" });
    await expect(page.locator(".statement-table")).toHaveCSS("display", "table");
    await expect(page.locator(".statement-table thead")).toHaveCSS("display", "table-header-group");
    await expect(page.getByLabel("Account on the statement")).toBeHidden();
    await expect(page.getByText("Apr 6, 2025 to Apr 5, 2026, in USD")).toBeVisible();

    await page.emulateMedia({ media: null });
    await post(page, "/api/v1/transactions", {
      idempotencyKey: randomUUID(),
      draft: {
        type: "withdrawal",
        date: "2024-07-01",
        payee: "Dairy round",
        description: SENTENCE,
        amount: "4.00",
        fromAccountId: card,
        categoryName: "Subscriptions",
      },
    });
    await page.goto(
      `/reports/account-statement?preset=custom&start=2024-04-06&end=2025-04-05&accounts=${card}`,
    );
    await expect(page.getByRole("cell", { name: "Subscriptions" })).toBeVisible();
    // Dark by the person's own choice, where the other page was by the machine's.
    await page.evaluate(() => (document.documentElement.dataset.theme = "dark"));
    await page.emulateMedia({ media: "print" });
    const lines = await page.getByRole("cell", { name: "Subscriptions" }).evaluate((cell) => {
      const text = document.createRange();
      text.selectNodeContents(cell);
      return new Set([...text.getClientRects()].map((box) => box.top)).size;
    });
    expect(lines, "lines the one word is on").toBe(1);
    expect(await faintOnPaper(page)).toEqual([]);
    await page.emulateMedia({ media: null });
    await page.setViewportSize({ width: 1280, height: 900 });
  });

  test("a filter is saved, opened from its address, changed and deleted", async () => {
    await page.goto("/transactions?preset=all-time");
    await page.getByPlaceholder(/^Search payee/).fill("Corner Market");
    await page.getByRole("button", { name: /^Filter by account/ }).click();
    await page.getByRole("checkbox", { name: "Travel card", exact: true }).check();
    await page.keyboard.press("Escape");
    await expect(page.getByRole("row").filter({ hasText: "Corner Market" })).toHaveCount(1);

    const saved = page.getByRole("button", { name: /^Saved filters/ });
    await saved.click();
    await page.getByRole("button", { name: "Save as a new filter" }).click();
    const naming = page.getByRole("dialog", { name: "Save as a new filter" });
    await naming.getByLabel("Name").fill("Market on the card");
    await naming.getByLabel("Name").press("Enter");
    const said = page.getByText("Saved as “Market on the card”.");
    await expect(said).toBeVisible();
    const address = new URL(page.url());
    expect([...address.searchParams.keys()], "the address says which filter and no more").toEqual([
      "view",
    ]);

    // From nothing, as a bookmark is.
    await page.goto("/budgets");
    await page.goto(`${address.pathname}${address.search}`);
    await expect(page.getByPlaceholder(/^Search payee/)).toHaveValue("Corner Market");
    await expect(page.getByRole("button", { name: /^Filter by account/ })).toHaveText(
      "Travel card",
    );
    await expect(page.getByRole("row").filter({ hasText: "Corner Market" })).toHaveCount(1);

    await page.getByRole("button", { name: /^Filter by account/ }).click();
    await page.getByRole("button", { name: "Show all accounts" }).click();
    await expect(page.getByRole("row").filter({ hasText: "Corner Market" })).toHaveCount(2);
    await expect(saved).toHaveText("Market on the card (changed)");
    await saved.click();
    await page.getByRole("button", { name: "Save changes" }).click();
    await expect(saved).toHaveText("Market on the card");
    await page.reload();
    await expect(page.getByRole("row").filter({ hasText: "Corner Market" })).toHaveCount(2);

    await saved.click();
    await page.getByRole("button", { name: "Delete “Market on the card”" }).click();
    const settled = page.waitForResponse((response) => {
      const { pathname, searchParams } = new URL(response.url());
      return pathname === "/api/v1/transactions" && !searchParams.has("search");
    });
    await page.getByRole("button", { name: "Delete filter" }).click();
    const deleted = page.locator(".alert").filter({ hasText: "“Market on the card” deleted." });
    await expect(deleted).toBeFocused();
    await settled;
    await expect(page.getByPlaceholder(/^Search payee/)).toHaveValue("");
    await expect(deleted, "and is still there once the list has settled").toBeFocused();
    expect(new URL(page.url()).search).toBe("");
  });

  test("the menus fit a phone, and every item in one can be hit", async () => {
    await post(page, "/api/v1/saved-filters", {
      page: "transactions",
      name: "A filter with a name long enough to need a second line on a phone",
      filters: { preset: "this-month", accountIds: [checking] },
    });
    for (const width of [320, 390, 781]) {
      await page.setViewportSize({ width, height: 700 });
      await page.goto("/transactions?preset=all-time");
      for (const name of [/^Filter by account/, /^Saved filters/]) {
        const at = `${name.source} at ${width}px`;
        const button = page.getByRole("button", { name });
        await button.click();
        const popover = page.locator(".filter-menu-popover");
        await expect(popover.locator("li").first()).toBeVisible();
        expect(await sidewaysBy(), `${at} scrolls the page`).toBe(0);
        const box = (await popover.boundingBox())!;
        expect(box.x, `${at} starts on the screen`).toBeGreaterThanOrEqual(0);
        expect(box.x + box.width, `${at} ends on the screen`).toBeLessThanOrEqual(width);
        const short = await popover.locator("li, button").evaluateAll((items) =>
          items
            .map((item) => ({
              height: item.getBoundingClientRect().height,
              is: item.textContent,
            }))
            .filter((item) => item.height < 24),
        );
        expect(short, `${at}: items under 24px`).toEqual([]);
        await page.keyboard.press("Escape");
      }
    }
    await page.setViewportSize({ width: 1280, height: 900 });
  });

  test("what nobody has filed is opened from its figure, filed together, and gone", async () => {
    const days = "preset=custom&start=2024-09-01&end=2024-09-30";
    const food = (await (await page.request.get("/api/v1/categories")).json()) as {
      id: string;
      name: string;
    }[];
    const groceriesId = food.find(({ name }) => name === "Groceries")!.id;
    const unfiled = (payee: string, amount: string, extra: Record<string, unknown> = {}) =>
      post(page, "/api/v1/transactions", {
        idempotencyKey: randomUUID(),
        draft: {
          type: "withdrawal",
          date: "2024-09-10",
          payee,
          amount,
          fromAccountId: checking,
          ...extra,
        },
      });
    await unfiled("Ferry ticket", "12.00");
    await unfiled("Market stall", "8.00");
    await unfiled("Warehouse run", "30.00", {
      legs: [{ amount: "25.00", categoryId: groceriesId }, { amount: "5.00" }],
    });
    await unfiled("Filed already", "4.00", { categoryId: groceriesId });

    await page.goto(`/?${days}`);
    const figure = page.locator(".spending-row").filter({ hasText: "Uncategorized" });
    await expect(figure).toContainText("$25.00");
    await figure.getByRole("link", { name: "Uncategorized" }).click();
    const only = page.getByRole("checkbox", { name: "Uncategorized only" });
    await expect(only).toBeChecked();
    await expect(page.getByLabel("Filter by type")).toHaveValue("withdrawal");
    const row = (payee: string) => page.getByRole("row").filter({ hasText: payee });
    for (const payee of ["Ferry ticket", "Market stall", "Warehouse run"]) {
      await expect(row(payee)).toContainText("Uncategorized");
    }
    await expect(row("Filed already")).toHaveCount(0);

    await row("Ferry ticket").getByRole("checkbox").check();
    await row("Market stall").getByRole("checkbox").check();
    await page.getByRole("button", { name: "Edit selected" }).click();
    const dialog = page.getByRole("dialog", { name: "Edit selected transactions" });
    await dialog.getByRole("checkbox", { name: "Change category" }).check();
    await dialog.getByRole("combobox", { name: /category/i }).selectOption({ label: "Groceries" });
    await dialog.getByRole("button", { name: "Apply changes" }).click();
    await expect(dialog).toBeHidden();
    await expect(row("Ferry ticket")).toHaveCount(0);
    await expect(row("Warehouse run")).toHaveCount(1);

    // The bar holds one more control now, on the narrowest phone as well.
    await page.setViewportSize({ width: 320, height: 640 });
    expect(await sidewaysBy()).toBe(0);
    await only.focus();
    await page.keyboard.press("Space");
    await expect(row("Filed already")).toHaveCount(1);
    expect(new URL(page.url()).searchParams.has("uncategorized")).toBe(false);
    await page.setViewportSize({ width: 1280, height: 900 });
  });

  test("a date typed a key at a time is the date that is used", async () => {
    const march = "preset=custom&start=2026-03-01&end=2026-03-31";
    const range = () => {
      const { searchParams } = new URL(page.url());
      return [searchParams.get("start"), searchParams.get("end")];
    };
    for (const [typed, end] of [
      ["01152027", "2027-01-15"],
      ["05012026", "2026-05-01"],
      ["10022026", "2026-10-02"],
    ] as const) {
      await page.goto(`/reports/net-worth?${march}`);
      const field = page.getByLabel("End date");
      await field.focus();
      await page.keyboard.type(typed, { delay: 40 });
      await expect(field).toHaveValue(end);
      await expect.poll(range).toEqual(["2026-03-01", end]);
    }

    await page.goto(`/reports/net-worth?${march}`);
    const field = page.getByLabel("End date");
    await field.focus();
    await page.keyboard.press("Backspace");
    await expect(field).toHaveValue("");
    expect(range()).toEqual(["2026-03-01", "2026-03-31"]);
    await field.blur();
    await expect(field).toHaveValue("2026-03-31");
    expect(range()).toEqual(["2026-03-01", "2026-03-31"]);
  });
});
