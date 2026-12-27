import { expect, test, type Page } from "@playwright/test";
import { demoLedgerMove } from "../../scripts/demo-ledger/rebase.mjs";
import {
  addPeriods,
  changeMonthStart,
  type MonthStarts,
  type Period,
  periodAt,
  periodOf,
} from "../../src/shared/periods.js";
import { todayIn } from "../../src/shared/recurrence-dates.js";
import { layOutAt, sidewaysBy } from "./support/page-width.js";

/**
 * A month that starts on the day somebody is paid: read on every page that says
 * a month, and changed in Settings.
 *
 * The books are the demo ledger, brought in by a file whose owner has been paid
 * on the 25th since before its first entry, because a day chosen here counts
 * from the next month and there would be no finished month of their own to read.
 *
 * Nothing after the first page is loaded again. A page that goes on naming the
 * old month until somebody reloads it is the defect this is about, and a test
 * that reloads cannot see it.
 */
const today = todayIn(Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC");
const thisMonth = periodOf([], "month", today).key;
const since25: MonthStarts = [{ firstMonth: addPeriods("month", thisMonth, -36), day: 25 }];
const since15 = changeMonthStart(since25, 15, today);

const days = ({ start, end }: Pick<Period, "start" | "end">, year = true) => {
  const [from, to] = [start, end].map((day) => new Date(`${day}T00:00:00Z`)) as [Date, Date];
  return new Intl.DateTimeFormat("en-US", {
    month: "short",
    day: "numeric",
    timeZone: "UTC",
    ...(year ? { year: "numeric" } : {}),
  })
    .formatRange(from, to)
    .replace(/\s+/g, " ");
};
const monthOf = (starts: MonthStarts, by = 0) =>
  periodAt(starts, "month", addPeriods("month", periodOf(starts, "month", today).key, by));

/** March of the year the year page opens on, which no day makes cross into another. */
const marchOf = (starts: MonthStarts) =>
  days(
    periodAt(starts, "month", `${periodOf(starts, "year", today).key.slice(0, 4)}-03-01`),
    false,
  );

const person = {
  email: `month-start-${Date.now()}@example.com`,
  password: "correct-horse-battery-staple-9",
  name: "Month Start",
};

let page: Page;

test.describe.configure({ mode: "serial" });

test.beforeAll(async ({ browser }) => {
  test.setTimeout(120_000);
  page = await (await browser.newContext({ viewport: { width: 1280, height: 860 } })).newPage();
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
  const { ledgerFile, ...move } = demoLedgerMove({ today });
  const file = JSON.parse(ledgerFile) as { scope: { kinds: string[] }; preferences: unknown };
  file.scope.kinds.push("preferences");
  file.preferences = {
    timezone: Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC",
    defaultCurrency: "USD",
    theme: "light",
    monthStarts: since25,
  };
  const moved = await page.request.post("/api/v1/ledger-file:move", {
    data: { ...move, ledgerFile: JSON.stringify(file), preferences: "file" },
    headers: { Origin: new URL(page.url()).origin },
    timeout: 90_000,
  });
  expect(moved.status(), await moved.text()).toBeLessThan(300);
  await page.reload();
  // Gone if anything below loads the page again rather than moving inside it.
  await page.evaluate(() => Object.assign(window, { stillTheSamePage: true }));
});

test.afterAll(async () => {
  await page.context().close();
});

/** By the sidebar, which a phone keeps behind a button. */
async function visit(link: string) {
  const menu = page.getByRole("button", { name: "Open navigation" });
  if (await menu.isVisible()) await menu.click();
  await page
    .getByRole("navigation", { name: "Main navigation" })
    .getByRole("link", { name: link, exact: true })
    .click();
  await page.waitForLoadState("networkidle");
  expect(await page.evaluate(() => "stillTheSamePage" in window), "the page was loaded again").toBe(
    true,
  );
}
const budgetHeading = (starts: MonthStarts, by = 0) =>
  page.getByRole("heading", { level: 2, name: new RegExp(`^${days(monthOf(starts, by))}, USD`) });

test("every page says their months by the days they cover", async () => {
  const running = monthOf(since25);
  const before = monthOf(since25, -1);
  await visit("Overview");
  const range = page.getByRole("combobox", { name: "Date preset" });
  await expect(range.locator("option:checked")).toHaveText(
    `This month (${days({ start: running.start, end: today }, false)})`,
  );
  await expect(page.getByLabel("Start date")).toHaveValue(running.start);
  await range.selectOption("last-month");
  await expect(page.getByLabel("Start date")).toHaveValue(before.start);
  await expect(page.getByLabel("End date")).toHaveValue(before.end);

  // The range goes with them from page to page.
  await visit("Budgets");
  await expect(budgetHeading(since25, -1)).toBeVisible();
  await page.getByRole("combobox", { name: "Date preset" }).selectOption("this-month");
  await expect(budgetHeading(since25)).toBeVisible();
  await page.getByRole("link", { name: "Whole year" }).click();
  // One table for each currency.
  await expect(page.getByRole("columnheader", { name: marchOf(since25) }).first()).toBeVisible();
});

test("a new day says what it will do, and every page has it without a reload", async () => {
  await visit("Settings");
  const field = page.getByLabel("What day are you usually paid?");
  await expect(field).toHaveValue("25");
  await field.selectOption("15");
  const said = page.getByText(/^The month under way runs to/);
  const running = monthOf(since15);
  const on = (day: string) =>
    new Intl.DateTimeFormat("en-US", { dateStyle: "medium", timeZone: "UTC" }).format(
      new Date(`${day}T00:00:00Z`),
    );
  await expect(said).toContainText(`runs to ${on(running.end)}`);
  await expect(said).toContainText("every month starts on day 15");
  await expect(said).toContainText("Months already over stay as they are");
  // By the keyboard, as somebody who chose with it would go on.
  await field.press("Tab");
  await expect(page.getByRole("button", { name: "Save month start" })).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(page.getByText("Month start saved.")).toBeVisible();

  await visit("Budgets");
  await expect(budgetHeading(since15)).toBeVisible();
  // The month before it is over, and is the month it was.
  await page.getByRole("combobox", { name: "Date preset" }).selectOption("last-month");
  await expect(budgetHeading(since25, -1)).toBeVisible();
  await page.getByRole("combobox", { name: "Date preset" }).selectOption("this-month");
});

// Each in Verdana as well, the widest face a machine without Inter falls back
// to, and last, because the page it is put on is not loaded again.
for (const font of ["its own type", "Verdana"]) {
  test(`holds on a phone in ${font}, where a run of days is longer than a month's name`, async () => {
    if (font === "Verdana") {
      await page.addStyleTag({
        content: "*, *::before, *::after { font-family: Verdana, sans-serif !important; }",
      });
    }
    for (const width of [390, 320]) await holdsAt(width);
  });
}

async function holdsAt(width: number) {
  await layOutAt(page, width, 780);
  await visit("Overview");
  expect(await sidewaysBy(page), `Overview at ${width}`).toBeLessThanOrEqual(0);
  await visit("Budgets");
  await expect(budgetHeading(since15)).toBeVisible();
  expect(await sidewaysBy(page), `Budgets at ${width}`).toBeLessThanOrEqual(0);
  await page.getByRole("link", { name: "Set up from what you spent" }).first().click();
  await expect(page.getByText(/Each budget starts in the month of/)).toBeVisible();
  expect(await sidewaysBy(page), `setting up at ${width}`).toBeLessThanOrEqual(0);
  await visit("Budgets");
  await page.getByRole("link", { name: "Whole year" }).click();
  await page
    .getByRole("button", { name: /^Show months/ })
    .first()
    .click();
  await expect(page.getByText(marchOf(since15)).first()).toBeVisible();
  expect(await sidewaysBy(page), `the year at ${width}`).toBeLessThanOrEqual(0);
  await visit("Settings");
  await page.getByLabel("What day are you usually paid?").selectOption("31");
  await expect(page.getByText(/or the last day of a shorter month/)).toBeVisible();
  expect(await sidewaysBy(page), `Settings at ${width}`).toBeLessThanOrEqual(0);
}
