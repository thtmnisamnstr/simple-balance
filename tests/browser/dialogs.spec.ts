import { expect, test, type Page } from "@playwright/test";
import { randomUUID } from "node:crypto";
import { todayIn } from "../../src/shared/recurrence-dates.js";

/**
 * Where the cursor is when a dialog opens, and what the page behind it does.
 *
 * A real browser decides both: `showModal()` picks what takes focus, and jsdom
 * has neither the method nor a layout to scroll.
 */

const person = {
  email: `dialogs-${Date.now()}@example.com`,
  password: "correct-horse-battery-staple-9",
  name: "Dialogs",
};
const today = todayIn(Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC");

let page: Page;
let accountId: string;

async function post(path: string, data: unknown) {
  const response = await page.request.post(path, {
    data,
    headers: { Origin: new URL(page.url()).origin },
  });
  expect(response.status(), await response.text()).toBeLessThan(300);
  return response.json();
}

test.beforeAll(async ({ browser }) => {
  page = await browser.newPage();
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
    openingBalance: "100.00",
    openingDate: today,
  });
  accountId = account.id;
  await post(`/api/v1/accounts/${accountId}/reconciliations`, {
    statementDate: today,
    statementBalance: "80.00",
  });
  const category = await post("/api/v1/categories", { name: "Groceries", kind: "expense" });
  await post("/api/v1/budget-plans", {
    categoryId: category.id,
    currency: "USD",
    amount: "200.00",
    periodUnit: "month",
    activeFrom: `${today.slice(0, 8)}01`,
  });
  // A second one, or there is nothing to move an amount to.
  const other = await post("/api/v1/categories", { name: "Dining out", kind: "expense" });
  await post("/api/v1/budget-plans", {
    categoryId: other.id,
    currency: "USD",
    amount: "80.00",
    periodUnit: "month",
    activeFrom: `${today.slice(0, 8)}01`,
  });
  await post("/api/v1/transactions", {
    idempotencyKey: randomUUID(),
    draft: {
      type: "withdrawal",
      date: today,
      payee: "Corner Shop",
      amount: "12.00",
      fromAccountId: account.id,
      categoryId: category.id,
      tagNames: ["Trip"],
    },
  });
});

test.afterAll(async () => page.close());

/** Every dialog that is a form, the press that opens it, and its first field. */
const FORMS: {
  what: string;
  at: string | (() => string);
  open: (on: Page) => Promise<void>;
  field: string;
}[] = [
  {
    what: "New account",
    at: "/accounts",
    open: (on) => on.getByRole("button", { name: "New account" }).click(),
    field: "Account name",
  },
  {
    what: "Edit account",
    at: "/accounts",
    open: async (on) => {
      await on.getByLabel("Actions for Checking").click();
      await on.getByRole("button", { name: "Edit" }).click();
    },
    field: "Account name",
  },
  {
    what: "Update balance",
    at: () => `/accounts/${accountId}`,
    open: (on) => on.getByRole("button", { name: "Update balance" }).click(),
    field: "Day",
  },
  {
    what: "Change statement",
    at: () => `/accounts/${accountId}/reconcile`,
    open: (on) => on.getByRole("button", { name: "Change statement" }).click(),
    field: "Statement date",
  },
  {
    what: "Add transaction",
    at: "/transactions",
    open: (on) => on.getByRole("button", { name: "Add transaction" }).click(),
    field: "Payee",
  },
  {
    what: "Edit transaction",
    at: "/transactions",
    open: (on) => on.getByRole("button", { name: "Edit Corner Shop" }).click(),
    field: "Payee",
  },
  {
    what: "Save this view",
    at: "/transactions",
    open: async (on) => {
      await on.getByLabel("Saved filters", { exact: true }).first().click();
      await on.getByRole("button", { name: "Save as a new filter" }).click();
    },
    field: "Name",
  },
  {
    what: "New template",
    at: "/templates",
    open: (on) => on.getByRole("button", { name: "New template" }).click(),
    field: "Template name",
  },
  {
    what: "New recurring transaction",
    at: "/recurrences",
    open: (on) => on.getByRole("button", { name: "New recurring transaction" }).first().click(),
    field: "Name",
  },
  {
    what: "Edit category",
    at: "/categories",
    open: (on) => on.getByRole("button", { name: /^Edit Groceries/ }).click(),
    field: "Name",
  },
  {
    what: "Rename a tag",
    at: "/tags",
    open: (on) => on.getByRole("button", { name: /^(Edit|Rename) Trip/ }).click(),
    field: "Name",
  },
  {
    what: "Edit budget",
    at: "/budgets",
    open: async (on) => {
      await on.getByRole("button", { name: /^Actions for Groceries, / }).click();
      await on.getByRole("button", { name: "Edit" }).click();
    },
    field: "Amount",
  },
  {
    what: "Budget one period",
    at: "/budgets",
    open: async (on) => {
      await on.getByRole("button", { name: /^Actions for Groceries in / }).click();
      await on.getByRole("button", { name: "Set amount" }).click();
    },
    field: "Amount",
  },
  {
    what: "Move an amount between budgets",
    at: "/budgets",
    open: async (on) => {
      await on.getByRole("button", { name: /^Actions for Groceries in / }).click();
      await on.getByRole("button", { name: "Move some to another budget" }).click();
    },
    // The side the row is not, because the row was pressed on.
    field: "Give it to",
  },
];

for (const { what, at, open, field } of FORMS) {
  test(`${what} opens with the cursor in ${field}`, async () => {
    await page.goto(typeof at === "string" ? at : at());
    await open(page);
    const dialog = page.getByRole("dialog");
    await expect(dialog).toBeVisible();
    const focused = await page.evaluate(() => {
      const on = document.activeElement as HTMLInputElement | null;
      return on?.labels?.[0]?.textContent ?? on?.getAttribute("aria-label") ?? on?.tagName ?? null;
    });
    expect(focused).toContain(field);
    await page.keyboard.press("Escape");
    await expect(dialog).toBeHidden();
  });
}

test("a dialog opens at its top, however far down the last one was left", async () => {
  await page.setViewportSize({ width: 900, height: 420 });
  await page.goto("/transactions");
  const card = page.locator("dialog[open] .modal-card");
  await page.getByRole("button", { name: "Edit Corner Shop" }).click();
  await card.evaluate((element) => element.scrollTo(0, element.scrollHeight));
  expect(await card.evaluate((element) => element.scrollTop)).toBeGreaterThan(50);
  await page.keyboard.press("Escape");
  await page.getByRole("button", { name: "Edit Corner Shop" }).click();
  expect(await card.evaluate((element) => element.scrollTop)).toBe(0);
  await page.keyboard.press("Escape");
});

test("the page behind a dialog or the open menu does not scroll", async () => {
  for (const [width, opener] of [
    [900, "Add transaction"],
    [390, "Open navigation"],
  ] as const) {
    await page.setViewportSize({ width, height: 420 });
    await page.goto("/transactions");
    await expect(page.getByText("Corner Shop").first()).toBeVisible();
    await page.mouse.move(width - 5, 200);
    await page.mouse.wheel(0, 40);
    await expect.poll(() => page.evaluate(() => scrollY)).toBeGreaterThan(0);
    // From the keyboard, so nothing scrolls the page to reach the button.
    await page
      .getByRole("button", { name: opener })
      .first()
      .evaluate((button) => button.focus({ preventScroll: true }));
    await page.keyboard.press("Enter");
    const before = await page.evaluate(() => scrollY);
    await page.mouse.wheel(0, 300);
    await page.waitForTimeout(200);
    expect(await page.evaluate(() => scrollY), opener).toBe(before);
    await page.keyboard.press("Escape");
    await page.mouse.wheel(0, 300);
    await expect.poll(() => page.evaluate(() => scrollY), opener).toBeGreaterThan(before);
  }
});

const gapsIn = (selector: string) =>
  page.locator(selector).evaluate((element) => {
    const boxes = [...element.children]
      .filter((child) => child.getClientRects().length > 0)
      .map((child) => child.getBoundingClientRect());
    return boxes.slice(1).map((box, at) => Math.round(box.top - boxes[at]!.bottom));
  });

test("a confirmation with nothing to warn of has no empty band in it", async () => {
  await page.setViewportSize({ width: 900, height: 700 });
  await page.goto("/transactions");
  await page.getByRole("button", { name: "Delete Corner Shop" }).click();
  await expect(page.getByRole("dialog", { name: "Delete this transaction?" })).toBeVisible();
  expect(await gapsIn("dialog[open] .modal-card")).toEqual([0]);
  await page.keyboard.press("Escape");
});

test("the lines of a form are one distance apart, the one about required fields too", async () => {
  await page.setViewportSize({ width: 900, height: 700 });
  await page.goto(`/accounts/${accountId}/reconcile`);
  await page.getByRole("button", { name: "Change statement" }).click();
  await expect(page.getByRole("dialog", { name: "Change statement" })).toBeVisible();
  const [first, ...rest] = await gapsIn("dialog[open] .form-grid");
  expect(first).toBe(16);
  expect(rest[0]).toBe(first);
  await page.keyboard.press("Escape");
});
