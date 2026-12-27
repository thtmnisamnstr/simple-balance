import { expect, test, type Page } from "@playwright/test";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { addDays, todayIn } from "../../src/shared/recurrence-dates.js";
import { sidewaysBy } from "./support/page-width.js";

/**
 * A year of living with budgets, in a browser: a first set of them from what was
 * spent, an amount moved between two, one changed from a month on, a bill that
 * comes back, what is still to come, and the year they add up to.
 *
 * The books are built here and not taken from the demo ledger, because every
 * figure below is read back off the screen: twelve finished months of 400.00 on
 * groceries, 90.00 on eating out, and one insurance bill of 600.00 every six.
 */
const today = todayIn(Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC");
const thisMonth = `${today.slice(0, 7)}-01`;
/** The first of the month so many before this one, or after it. */
const monthAway = (by: number) => {
  const [year, month] = thisMonth.split("-").map(Number) as [number, number];
  return new Date(Date.UTC(year, month - 1 + by, 1)).toISOString().slice(0, 10);
};
const named = (month: string) =>
  new Intl.DateTimeFormat("en-US", { month: "long", year: "numeric", timeZone: "UTC" }).format(
    new Date(`${month}T00:00:00Z`),
  );
const now = named(thisMonth);
/** Whether any of the month is still ahead of today, which its last day has none of. */
const tomorrow = addDays(today, 1);
const stillRunning = tomorrow.startsWith(today.slice(0, 7));

const person = {
  email: `budget-changes-${Date.now()}@example.com`,
  password: "correct-horse-battery-staple-9",
  name: "Budget Changes",
};

let page: Page;
const id = { checking: "", groceries: "", dining: "", insurance: "" };

async function post(path: string, data: unknown) {
  const response = await page.request.post(`/api/v1/${path}`, {
    data,
    headers: { Origin: new URL(page.url()).origin },
  });
  expect(response.status(), await response.text()).toBeLessThan(300);
  return response.json();
}

const spend = (categoryId: string, date: string, amount: string) =>
  post("transactions", {
    idempotencyKey: randomUUID(),
    draft: {
      type: "withdrawal",
      date,
      payee: "Somewhere",
      amount,
      fromAccountId: id.checking,
      categoryId,
    },
  });

test.describe.configure({ mode: "serial" });

test.beforeAll(async ({ browser }) => {
  test.setTimeout(120_000);
  page = await (
    await browser.newContext({ viewport: { width: 1280, height: 860 }, acceptDownloads: true })
  ).newPage();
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
  id.checking = (
    await post("accounts", {
      name: "Checking",
      type: "checking",
      currency: "USD",
      openingBalance: "20000.00",
      openingDate: monthAway(-12),
    })
  ).id;
  for (const [key, name] of [
    ["groceries", "Groceries"],
    ["dining", "Dining out"],
    ["insurance", "Insurance"],
  ] as const) {
    id[key] = (await post("categories", { name, kind: "expense" })).id;
  }
  for (let back = 12; back >= 1; back -= 1) {
    const month = monthAway(-back).slice(0, 8);
    // On the first, so that the month the ledger starts in is a whole one.
    await spend(id.groceries, `${month}01`, "400.00");
    await spend(id.dining, `${month}12`, "90.00");
    if (back === 9 || back === 3) await spend(id.insurance, `${month}15`, "600.00");
  }
  await spend(id.groceries, thisMonth, "150.00");
});

test.afterAll(async () => page.close());

/** The panel for one month's figures, and the row for one category of it. */
const reportRow = (category: string) =>
  page
    .getByRole("table", { name: /^Budget against spending/ })
    .getByRole("row", { name: new RegExp(`^${category}`) })
    .first();
const cellsOf = async (category: string) =>
  (await reportRow(category).getByRole("cell").allTextContents()).map((cell) => cell.trim());
/** Which of the form and the month under way is first, once the page has drawn the two of them. */
const comesFirst = async () => {
  const month = page.getByRole("heading", { level: 2, name: new RegExp(`^${now}, USD`) });
  const form = page.getByRole("heading", { level: 2, name: "Set a budget", exact: true });
  await expect(month).toBeVisible();
  await expect(form).toBeVisible();
  const headings = await page.locator("main h2").allTextContents();
  const [monthAt, formAt] = [
    headings.findIndex((heading) => heading.startsWith(`${now}, USD`)),
    headings.indexOf("Set a budget"),
  ];
  expect(monthAt).toBeGreaterThanOrEqual(0);
  expect(formAt).toBeGreaterThanOrEqual(0);
  return monthAt < formAt ? "month" : "form";
};

test("a first set of budgets comes from what was spent, all of it in one press", async () => {
  await page.goto("/budgets");
  // Nothing is budgeted, so what comes first is how to begin.
  expect(await comesFirst()).toBe("form");

  await page.getByRole("link", { name: "Set up from what you spent" }).first().click();
  const table = page.getByRole("table", { name: /What each category cost in USD/ });
  await expect(table.getByRole("row", { name: /^Set a budget for Groceries/ })).toContainText(
    "$400.00",
  );
  const insurance = table.getByRole("row", { name: /Insurance/ });
  await expect(insurance).toContainText("$100.00");
  await expect(insurance).toContainText("2 of 12");
  await expect(insurance.getByRole("textbox", { name: /^Save up for Insurance/ })).toHaveValue(
    "600.00",
  );
  await expect(page.getByRole("button", { name: "Save budgets" })).toBeDisabled();

  // By the keyboard: the box is checked with Space, and Enter in an amount saves.
  await table.getByRole("checkbox", { name: "Set a budget for Insurance, USD" }).press("Space");
  await table.getByRole("checkbox", { name: "Set a budget for Dining out, USD" }).press("Space");
  const amount = table.getByRole("textbox", { name: "Every month for Groceries (USD)" });
  await amount.fill("450");
  await amount.press("Enter");
  await expect(page.getByText(`3 budgets set, from ${now}.`)).toBeVisible();
  await expect(table.getByRole("row", { name: /^Groceries/ })).toContainText("Has a budget");

  await page.getByRole("link", { name: "See them on Budgets" }).click();
  expect(await comesFirst()).toBe("month");
  // The page comes back with the figures it had, and reads the new ones.
  await expect
    .poll(async () => (await cellsOf("Groceries")).slice(0, 3))
    .toEqual(["$450.00", "—", "$450.00"]);
});

test("a bill that comes back says how far it has got, under its row at every width", async () => {
  const words = page.getByText(/^Insurance: \$\d+\.\d\d of \$600\.00\. \d+ months? to go\./);
  for (const width of [1280, 320]) {
    await page.setViewportSize({ width, height: 860 });
    await expect(words).toBeVisible();
    const { left, right } = await words.evaluate((line) => {
      const box = line.getBoundingClientRect();
      const frame = line.closest(".table-wrap")!.getBoundingClientRect();
      return { left: box.left - frame.left, right: frame.right - box.right };
    });
    expect(left, `${width}px`).toBeGreaterThanOrEqual(0);
    expect(right, `${width}px`).toBeGreaterThanOrEqual(0);
  }
  await page.setViewportSize({ width: 1280, height: 860 });
  await expect(page.getByRole("table", { name: /standing budgets/i })).toContainText(
    /Saving \$600\.00 every 6 months, first by \w+ 15, \d{4}/,
  );
});

test("an amount moves from one budget to another, and back", async () => {
  await page.goto("/budgets");
  await reportRow("Groceries")
    .getByRole("button", { name: `Actions for Groceries in ${now}, USD` })
    .press("Enter");
  await page.getByRole("button", { name: "Move some to another budget" }).press("Enter");
  const dialog = page.getByRole("dialog", { name: `Move an amount in ${now}` });
  await expect(dialog.getByLabel(/^Take it from/)).toHaveValue(`category:${id.groceries}`);
  await dialog.getByLabel(/^Give it to/).selectOption({ label: "Dining out" });
  await dialog.getByLabel(/^Amount/).fill("310");
  // More than is left may move, and is said before it does.
  await expect(dialog.getByText(/^Groceries has \$300\.00 left, so this leaves it/)).toHaveText(
    "Groceries has $300.00 left, so this leaves it $10.00 over.",
  );
  await dialog.getByLabel(/^Amount/).fill("50");
  await expect(
    dialog.getByText(
      `Groceries goes from $450.00 to $400.00, and Dining out from $90.00 to $140.00. The two still add up to the same amount for ${now}.`,
    ),
  ).toBeVisible();
  await dialog.getByLabel(/^Amount/).press("Enter");
  await expect(dialog).toBeHidden();
  await expect(reportRow("Groceries")).toContainText("$400.00");
  await expect(reportRow("Dining out")).toContainText("$140.00");
  // The button that opened the dialog is on a row that was drawn again.
  await expect(page.locator(":focus")).toContainText("$50.00 moved from Groceries to Dining out");

  // It outlasts the visit it was made on.
  await page.reload();
  const moves = page.getByRole("table", { name: "Amounts moved from one budget to another" });
  await expect(moves.getByRole("row", { name: /Groceries/ })).toContainText("$50.00");
  await moves.getByRole("button", { name: /^Move it back: \$50\.00/ }).click();
  await expect(moves.getByText("Moved back")).toBeVisible();
  await expect(moves.getByRole("button")).toHaveCount(0);
  await expect(reportRow("Groceries")).toContainText("$450.00");
  await expect(reportRow("Dining out")).toContainText("$90.00");

  await page.goto("/activity");
  for (const sentence of [
    `$50.00 moved from the “Groceries” budget to the “Dining out” budget for ${now}`,
    `$50.00 moved back from the “Dining out” budget to the “Groceries” budget for ${now}`,
  ]) {
    await expect(page.getByText(sentence, { exact: false })).toBeVisible();
  }
});

test("a new amount from this month on leaves the months before it as they were", async () => {
  const gym = await post("categories", { name: "Gym", kind: "expense" });
  await post("budget-plans", {
    categoryId: gym.id,
    currency: "USD",
    amount: "40.00",
    periodUnit: "month",
    activeFrom: monthAway(-3),
  });
  // Held back until the menu is open, as a slow connection holds it: it arrives
  // above the row and scrolls the page under a button that does not move.
  let answer = () => {};
  const opened = new Promise<void>((resolve) => (answer = resolve));
  await page.route("**/api/v1/budget-report?**", async (route) => {
    await opened;
    await route.continue();
  });
  await page.goto("/budgets");
  await page.getByRole("button", { name: /^Actions for Gym, USD every month/ }).click();
  answer();
  await expect(reportRow("Gym")).toBeVisible();
  await page.unroute("**/api/v1/budget-report?**");
  await page.getByRole("button", { name: "Edit", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Budget for Gym" });
  await expect(dialog.getByLabel(/^Change it from/)).toHaveValue(thisMonth);
  await dialog.getByLabel(/^Amount/).fill("55");
  await dialog.getByRole("button", { name: "Save budget" }).click();
  await expect(dialog).toBeHidden();
  await expect(reportRow("Gym")).toContainText("$55.00");

  const standing = page.getByRole("table", { name: /standing budgets/i });
  await expect(standing.getByRole("row", { name: /^Gym/ })).toHaveCount(2);
  await expect(
    standing.getByRole("row", { name: new RegExp(`^Gym.*to ${named(monthAway(-1))}`) }),
  ).toContainText("$40.00");

  await page.goto(`/budgets?preset=custom&start=${monthAway(-1)}&end=${addDays(thisMonth, -1)}`);
  await expect(page.getByRole("heading", { name: `${named(monthAway(-1))}, USD` })).toBeVisible();
  await expect.poll(async () => (await cellsOf("Gym"))[0]).toBe("$40.00");
});

test("what is still to come is beside what is left, and in neither figure", async () => {
  test.skip(!stillRunning, "nothing is still to come on the last day of a month");
  await page.goto("/budgets");
  await expect(reportRow("Groceries")).toBeVisible();
  const before = await cellsOf("Groceries");
  await post("recurrences", {
    name: "Farm box",
    shape: {
      type: "withdrawal",
      payee: "Farm",
      amount: "35.00",
      fromAccountId: id.checking,
      categoryId: id.groceries,
    },
    schedule: { frequency: "monthly", interval: 1, anchorDate: tomorrow },
  });
  await page.goto("/budgets");
  await expect(
    page.getByText("$300.00 left, $35.00 still to come, $265.00 after that."),
  ).toBeVisible();
  expect(await cellsOf("Groceries")).toEqual(before);
  await expect(page.getByText(/None of it has happened, so it is in no figure here/)).toBeVisible();
});

test("the year is every month at once, and a file of it", async () => {
  // Last year's months are finished in any month this runs in.
  const last = Number(today.slice(0, 4)) - 1;
  await page.goto("/budgets");
  await page.getByRole("link", { name: "Whole year" }).click();
  await expect(page.getByRole("heading", { level: 1 })).toHaveText(
    `Budgets for ${today.slice(0, 4)}`,
  );
  const table = page.getByRole("table", { name: /in USD$/ });
  await expect(table.getByRole("columnheader")).toHaveCount(16);
  const running = Number(today.slice(5, 7));
  const month = await table
    .getByRole("columnheader")
    .nth(3 + running)
    .textContent();
  if (stillRunning) expect(month).toContain("so far");
  const groceries = table.getByRole("row", { name: /^Groceries/ });
  await expect(groceries.getByRole("cell").nth(2 + running)).toHaveText("$150.00 of $450.00");
  if (running < 12) {
    await expect(groceries.getByRole("cell").nth(3 + running)).toHaveText("$450.00");
  }

  const saving = page.waitForEvent("download");
  await page.getByRole("button", { name: "Download CSV" }).click();
  const file = await saving;
  expect(file.suggestedFilename()).toBe(`budgets-${today.slice(0, 4)}.csv`);
  const saved = test.info().outputPath("year.csv");
  await file.saveAs(saved);
  expect(await readFile(saved, "utf8")).toContain("Groceries");

  await page.getByRole("combobox", { name: "Year" }).selectOption(String(last));
  await expect(page).toHaveURL(new RegExp(`year=${last}`));
  await expect(page.getByRole("heading", { level: 1 })).toHaveText(`Budgets for ${last}`);
});

test("a yearly budget's figure is in sight before the year is scrolled", async () => {
  // One cell as wide as twelve months, whose right-hand end is off the screen.
  const club = await post("categories", { name: "Club", kind: "expense" });
  await post("budget-plans", {
    categoryId: club.id,
    currency: "USD",
    periodUnit: "year",
    amount: "120.00",
    activeFrom: `${today.slice(0, 4)}-01-01`,
  });
  await page.goto("/budgets/year");
  const scrolled = page.getByRole("region", { name: /in USD$/ });
  const cell = scrolled.getByRole("row", { name: /^Club/ }).last().locator(".budget-year-cell");
  await expect(cell).toHaveText("$0.00 of $120.00");
  const figure = cell.getByText("$0.00", { exact: true });
  const [wrap, box] = await Promise.all([scrolled.boundingBox(), figure.boundingBox()]);
  expect(box!.x + box!.width).toBeLessThanOrEqual(wrap!.x + wrap!.width);
});

test("on a phone a year is three sums a budget, and its months when they are asked for", async () => {
  await page.setViewportSize({ width: 320, height: 760 });
  await page.goto("/budgets/year");
  const row = page.getByRole("table", { name: /in USD$/ }).getByRole("row", { name: /^Groceries/ });
  await expect(row).toBeVisible();
  const months = row.locator(".budget-year-cell");
  await expect(months.first()).toBeHidden();
  await row.getByRole("button", { name: "Show months of Groceries" }).press("Enter");
  await expect(months.first()).toBeVisible();
  await expect(months).toHaveCount(12);
  expect(await sidewaysBy(page)).toBe(0);
  // Said beside each one, since a phone has no column headings over them.
  const running = months.nth(Number(today.slice(5, 7)) - 1);
  await expect(running).toHaveAttribute("data-figure", new RegExp(`^${now.split(" ")[0]}`));
  expect(await running.evaluate((cell) => getComputedStyle(cell, "::before").content)).not.toBe(
    "none",
  );
  await page.setViewportSize({ width: 1280, height: 860 });
});
