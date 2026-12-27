import { randomUUID } from "node:crypto";
import { expect, test, type Locator, type Page } from "@playwright/test";
import { layOutAt, sidewaysBy } from "./support/page-width.js";

/**
 * A mortgage payment from the form to the loan's own page, through the real API.
 *
 * The figures are the $300,000 loan the guide uses: 6.5% and $1,896.20 a month,
 * so the first month's interest is $1,625.00 and the principal $271.20. What
 * only a browser has is here: a part added and filled in from the keyboard, and
 * a form and two lists that hold on a phone.
 */

const person = {
  email: `loan-payments-${Date.now()}@example.com`,
  password: "correct-horse-battery-staple-9",
  name: "Loan Payments",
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

async function post(page: Page, path: string, data: unknown) {
  const response = await page.request.post(path, {
    data,
    headers: { Origin: new URL(page.url()).origin },
  });
  expect(response.status(), await response.text()).toBeLessThan(300);
  return (await response.json()) as { id: string };
}

const inVerdana = (page: Page) =>
  page.addStyleTag({
    content: "*, *::before, *::after { font-family: Verdana, sans-serif !important; }",
  });

/** Every control and line in the split sits inside the dialog, at any width. */
const insideOf = (form: Locator) =>
  form.evaluate((dialog) => {
    const box = dialog.getBoundingClientRect();
    return [...dialog.querySelectorAll(".category-legs *")]
      .filter((one) => one.getClientRects().length > 0)
      .filter((one) => {
        const { left, right } = one.getBoundingClientRect();
        return left < box.left - 0.5 || right > box.right + 0.5;
      })
      .map((one) => one.outerHTML.slice(0, 90));
  });

test.describe.configure({ mode: "serial" });

test.describe("a loan payment", () => {
  let page: Page;
  let mortgage: string;

  test.beforeAll(async ({ browser }) => {
    page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
    await signUp(page);
    await post(page, "/api/v1/accounts", {
      name: "Everyday checking",
      type: "checking",
      currency: "USD",
      openingDate: "2026-01-01",
      openingBalance: "9000.00",
    });
    await post(page, "/api/v1/accounts", {
      name: "Girokonto",
      type: "checking",
      currency: "EUR",
      openingDate: "2026-01-01",
      openingBalance: "100.00",
    });
  });

  test.afterAll(async () => {
    await page.close();
  });

  const add = async (date = "2026-02-01") => {
    await page.goto("/transactions?preset=all-time");
    await page.getByRole("button", { name: "Add transaction" }).first().click();
    const form = page.getByRole("dialog");
    await form
      .getByRole("combobox", { name: "Account", exact: true })
      .selectOption({ label: "Everyday checking · USD" });
    await form.getByRole("textbox", { name: /^Date/ }).fill(date);
    await form.getByRole("combobox", { name: "Payee" }).fill("Harbor Bank");
    await form.getByRole("textbox", { name: "Amount (USD)" }).fill("1896.20");
    return form;
  };

  test("a loan keeps its rate and its payment, and its page says when it ends", async () => {
    await page.goto("/accounts");
    await page.getByRole("button", { name: "New account" }).first().click();
    const form = page.getByRole("dialog");
    await form.getByLabel("Account name").fill("Mortgage");
    await expect(form.getByLabel(/Yearly interest rate/)).toHaveCount(0);
    await form.getByLabel("Account type").selectOption({ label: "Loan" });
    await form.getByLabel("Opening date").fill("2026-01-01");
    await form.getByLabel("Starting amount (USD)").fill("300000");
    await form.getByLabel(/Yearly interest rate/).fill("6.5");
    await form.getByLabel(/^Principal and interest/).fill("1896.20");
    await form.getByLabel(/^Taxes, insurance and fees/).fill("450");
    await expect(form).toContainText("$2,346.20 a month in all");
    await form.getByRole("button", { name: "Create account" }).click();
    await expect(form).toHaveCount(0);

    await page.locator("a.account-card-link", { hasText: "Mortgage" }).click();
    const section = page.locator(".loan-outlook");
    await expect(section).toContainText(
      /Paid off about \w+ \d{4}, if you keep paying \$1,896\.20 a month and the rate stays 6\.5%\./,
    );
    await expect(section).toContainText("$300,000.00 owed on");
    await expect(section).toContainText("With $100.00 more a month, paid off about");
    await expect(section).toContainText("No payment on this loan is recorded here yet.");
    mortgage = new URL(page.url()).pathname.split("/").at(-1)!;
  });

  test("the principal is put in the loan and its interest filled in from the keyboard", async () => {
    const form = await add();
    await form.getByRole("button", { name: "Put part in another account" }).focus();
    await page.keyboard.press("Enter");
    const account = form.getByRole("combobox", { name: "Account for part 2" });
    // The other currency's account cannot take a part, and the entry's own cannot either.
    await expect(account.locator("option")).toHaveText([
      "Choose an account",
      "To Mortgage",
      "From Mortgage",
    ]);
    await account.selectOption({ label: "To Mortgage" });
    await expect(form).toContainText(
      "Interest about $1,625.00, from 6.5% on $300,000.00. Your statement has the exact figure.",
    );
    await form.getByRole("button", { name: "Fill in interest" }).focus();
    await page.keyboard.press("Enter");
    const interest = form.getByRole("textbox", { name: "Amount for category 1 (USD)" });
    const principal = form.getByRole("textbox", { name: "Amount for part 2 (USD)" });
    await expect(interest).toHaveValue("1625.00");
    await expect(principal).toHaveValue("271.2");

    // The statement's own figure is a few cents out, and the principal follows it.
    await interest.fill("1624.87");
    await expect(principal).toHaveValue("271.33");
    await expect(form).toContainText("The split adds up.");
    await interest.fill("1625.00");
    await form.getByRole("combobox", { name: "Category 1" }).fill("Mortgage interest");
    await form.getByRole("button", { name: "Commit transaction" }).click();
    await expect(form).toHaveCount(0);

    const row = page.getByRole("row").filter({ hasText: "Harbor Bank" });
    await expect(row).toContainText("$1,625.00 Mortgage interest, $271.20 to Mortgage");
    await expect(row).toContainText("−$1,896.20");
  });

  test("the loan's page shows its own part as money that arrived", async () => {
    await page.goto(`/accounts/${mortgage}?preset=all-time`);
    const row = page.getByRole("row").filter({ hasText: "Harbor Bank" });
    await expect(row).toContainText("+$271.20");
    await expect(row).not.toContainText("−$1,896.20");
    await expect(page.locator(".loan-outlook")).toContainText("$299,728.80 owed on");
  });

  test("the last category cannot go and leave a transfer that says it is a split", async () => {
    const form = await add();
    await form.getByRole("button", { name: "Put part in another account" }).click();
    await expect(form.getByRole("button", { name: "Remove category 1" })).toBeDisabled();
    await expect(form).toContainText(
      "If all of it moved to another account, choose Transfer above.",
    );
    // Added beside it, a third part lets the first one go.
    await form.getByRole("button", { name: "Add category" }).click();
    await expect(form.getByRole("button", { name: "Remove category 1" })).toBeEnabled();
    await form.getByRole("button", { name: "Remove part 2" }).click();
    await form.getByRole("button", { name: "Remove category 2" }).click();
    await expect(form.getByRole("button", { name: "Split across categories" })).toBeVisible();
  });

  for (const width of [320, 390]) {
    test(`the form and the lists hold at ${width}px, in a wide font too`, async () => {
      await layOutAt(page, width, 844);
      for (const font of ["its own", "Verdana"]) {
        const form = await add("2026-03-01");
        if (font === "Verdana") await inVerdana(page);
        await form.getByRole("button", { name: "Put part in another account" }).click();
        await form
          .getByRole("combobox", { name: "Account for part 2" })
          .selectOption({ label: "To Mortgage" });
        await expect(form.getByRole("button", { name: "Fill in interest" })).toBeVisible();
        expect(await insideOf(form), `${width}px in ${font}`).toEqual([]);
        await form.getByRole("textbox", { name: /^Date/ }).fill("2026-02-20");
        await expect(form).toContainText(
          "No interest is offered here, because a payment on Feb 1, 2026 already lowered this loan in the same month.",
        );
        await expect(form.getByRole("button", { name: "Fill in interest" })).toHaveCount(0);
        expect(await insideOf(form), `the reason at ${width}px in ${font}`).toEqual([]);
        for (const path of [
          "/transactions?preset=all-time",
          `/accounts/${mortgage}?preset=all-time`,
        ]) {
          await page.goto(path);
          await expect(
            page.getByRole("row").filter({ hasText: "Harbor Bank" }).first(),
          ).toBeVisible();
          if (font === "Verdana") await inVerdana(page);
          expect(await sidewaysBy(page), `${path} at ${width}px in ${font}`).toBeLessThanOrEqual(0);
        }
      }
      await page.setViewportSize({ width: 1280, height: 900 });
    });
  }

  test("the loan's own statement line is found to be the part that is here", async () => {
    await post(page, "/api/v1/staged-transactions", {
      idempotencyKey: randomUUID(),
      draft: {
        type: "deposit",
        date: "2026-02-02",
        payee: "PAYMENT RECEIVED",
        amount: "271.20",
        toAccountId: mortgage,
        externalId: "LN-0201",
      },
    });
    await page.goto("/staged/transfers");
    await expect(page.getByText("One part of $1,896.20")).toBeVisible();
    await page.getByRole("button", { name: "Join to this part" }).click();
    // Asked nothing more: what it looks like is the part it is being joined to.
    await expect(page.locator(".alert", { hasText: "are joined now." })).toBeFocused();
    await page.goto(`/accounts/${mortgage}?preset=all-time`);
    await expect(page.locator(".loan-outlook")).toContainText("$299,728.80 owed on");
  });
});
