import { expect, type Locator, test, type Page } from "@playwright/test";
import { todayIn } from "../../src/shared/recurrence-dates.js";
import { sidewaysBy } from "./support/page-width.js";

/**
 * The budgets page, in a browser, through the real API.
 *
 * Two of this story's defects were invisible to every other tier. The
 * archived-spending checkbox changed nothing in either position, because the
 * query-string helper drops a falsy value and unchecked fell through to a
 * server default; jsdom rendered the box correctly and never asked what the
 * server received. And the transaction form offered a split combining an income
 * leg with an expense leg, which the server refuses with a 422, because the rule
 * was enforced on one side only. Both are the same shape of bug: the markup is
 * right and the wire is wrong.
 *
 * So these specs assert what the screen says after a round trip, and in two
 * places what actually went over the wire.
 */

/**
 * Anything read against the DEFAULT this-month range derives its dates from
 * today. A spend hard-coded to August fell out of that range the day the
 * clock crossed into September: the suite was green for a month and then red
 * with no diff. Spending happens today; the standing budget starts mid-way
 * through LAST month, so it covers this month and still exercises the
 * snapping rule the second test is about. Tests that set an explicit range
 * keep fixed dates on purpose — a wholly past range is stable however far
 * the clock moves.
 */
const timezone = Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
const today = todayIn(timezone);
const monthNameOf = (isoDate: string) =>
  new Intl.DateTimeFormat("en-US", {
    month: "long",
    year: "numeric",
    timeZone: "UTC",
  }).format(new Date(`${isoDate.slice(0, 7)}-01T00:00:00Z`));
const currentMonthName = monthNameOf(today);
const lastMonthStart = (() => {
  const [year, month] = today.split("-").map(Number) as [number, number];
  const index = year * 12 + (month - 1) - 1;
  return `${String(Math.floor(index / 12)).padStart(4, "0")}-${String((index % 12) + 1).padStart(2, "0")}-01`;
})();
const lastMonthMid = `${lastMonthStart.slice(0, 8)}14`;
const lastMonthName = monthNameOf(lastMonthStart);
/**
 * Whether today's month is still running. The report marks a period "So far"
 * only while its end is ahead of today, so on the last day of a month the
 * badge is legitimately absent — an assertion that always expected it failed
 * one day in every month.
 */
const monthStillRunning = (() => {
  const [year, month, day] = today.split("-").map(Number) as [number, number, number];
  return day < new Date(Date.UTC(year, month, 0)).getUTCDate();
})();

const account = `Checking ${Date.now()}`;
const groceries = `Groceries ${Date.now()}`;
const salary = `Salary ${Date.now()}`;
const card = `Old card ${Date.now()}`;

/**
 * A fresh account per run, because these specs write real rows through the real
 * API and a shared identity would make one run's leftovers another run's
 * mystery.
 */
const person = {
  email: `browser-${Date.now()}@example.com`,
  password: "correct-horse-battery-staple-9",
  name: "Browser Tier",
};

/**
 * Submit an open dialog and wait for it to close.
 *
 * Every one of these forms closes from its mutation's `onSuccess`, after each
 * query it invalidates has settled, so a dialog that has gone is proof the
 * entry reached the ledger and that the next page will not be reading the
 * cache from before it. Clicking and navigating straight on is what this
 * replaces: `page.goto` abandons the request the click has just fired, and the
 * run then asserts against a ledger the entry never reached. It failed once in
 * sixteen CI runs and never locally, which is the rate that costs the most to
 * find — the screen said the spending was unchanged, which is exactly what a
 * real defect in refunds would have said too.
 */
async function submitDialog(dialog: Locator, name: RegExp | string) {
  await dialog.getByRole("button", { name }).click();
  await expect(dialog).toBeHidden();
}

async function signUp(page: Page) {
  await page.goto("/");
  // The first account on an empty deployment lands on the sign-up form already:
  // the toggle only exists once somebody can sign in instead. Which of the two
  // this run gets depends on whether the database already holds an account, so
  // both are waited for and whichever arrives decides.
  //
  // Asking the toggle whether it is visible without waiting is what this used
  // to do, and it passed on an empty database and failed on every run after:
  // the sign-in form renders before the options query answers, so the question
  // was asked while neither the toggle nor the heading existed, answered no,
  // and left the run waiting for a heading nothing was going to show.
  const toggle = page.getByRole("button", { name: "Sign up" });
  const heading = page.getByRole("heading", { name: "Create your account" });
  await expect(heading.or(toggle)).toBeVisible();
  if (await toggle.isVisible()) await toggle.click();
  await expect(heading).toBeVisible();
  await page.getByLabel("Your name").fill(person.name);
  await page.getByLabel("Email address").fill(person.email);
  // Not an exact match: `Field` wraps its control in a label that includes
  // the hint, so the accessible name is "Password At least 12 characters".
  await page.getByLabel(/^Password/).fill(person.password);
  await page.getByLabel(/^Confirm password/).fill(person.password);
  await page.getByRole("button", { name: "Create account" }).click();
  await expect(page.getByRole("navigation", { name: "Main navigation" })).toBeVisible();
}

/**
 * Through the pages rather than through the API, because the point of this tier
 * is that the forms work.
 */
async function seedLedger(page: Page) {
  await page.goto("/accounts");
  // The header's, which is first: on an empty ledger the empty state offers
  // a second "New account", and a strict match fails once the list has loaded.
  await page.getByRole("button", { name: "New account" }).first().click();
  await page.getByLabel(/^Account name/).fill(account);
  await page.getByLabel(/^Account type/).selectOption("checking");
  await page.getByLabel(/^Currency or crypto asset/).selectOption("USD");
  await page.getByLabel(/^Opening date/).fill("2026-01-01");
  await page.getByLabel(/^Opening balance/).fill("4000.00");
  // The same accessible name as the sign-up button, on a different page. Worth
  // noting rather than working around: `web.md` says an action names what it
  // acts on, and two "Create account" buttons in one product is the reason.
  await page.getByRole("button", { name: "Create account" }).click();
  await expect(page.getByText(account, { exact: false }).first()).toBeVisible();

  await page.goto("/categories");
  for (const [name, kind] of [
    [groceries, "expense"],
    [salary, "income"],
  ] as const) {
    await addCategoryForm(page).getByLabel("Category name").fill(name);
    await addCategoryForm(page).getByLabel("Applies to").selectOption(kind);
    await addCategoryForm(page).getByRole("button", { name: "Add category" }).click();
    await expect(page.getByText(name, { exact: false }).first()).toBeVisible();
  }
}

/**
 * The add form on Categories, found by its button. The Edit category dialog
 * asks "Applies to" too, and a closed `<dialog>` is still in the document, so
 * a page-wide label lookup finds two.
 */
const addCategoryForm = (on: Page) =>
  on.locator("form").filter({ has: on.getByRole("button", { name: "Add category" }) });

/**
 * One page for the whole journey. Playwright gives each test a fresh context, so
 * a signed-in session does not survive into the next test, and these specs are
 * deliberately one story told in order: arrive with nothing, budget, spend,
 * refund, override, put it back.
 */
let page: Page;

test.describe.configure({ mode: "serial" });

test.describe("the budgets page in a browser", () => {
  test.beforeAll(async ({ browser }) => {
    page = await browser.newPage();
    await signUp(page);
    await seedLedger(page);
  });

  test.afterAll(async () => {
    await page.close();
  });
  test("reaches Budgets from the sidebar", async () => {
    await page.getByRole("link", { name: /^Budgets$/ }).click();
    await expect(page).toHaveURL(/\/budgets/);
    await expect(page.getByRole("heading", { name: /^budgets$/i })).toBeVisible();
    // Nothing budgeted yet, and the page says so rather than showing an empty table.
    await expect(page.getByText(/nothing budgeted in this range/i)).toBeVisible();
  });

  /**
   * The snapping rule, seen from the screen: a date inside a month names the
   * month, and the row says the month rather than the raw stored date. Printing
   * the stored date read a whole period short, and read a one-month budget as a
   * single day.
   */
  test("sets a budget from a mid-month date and names the period it covers", async () => {
    await page.goto("/budgets");
    await page.getByLabel(/^Category/).selectOption({ label: groceries });
    await page
      .getByLabel(/^Amount/)
      .first()
      .fill("200.00");
    await page.getByLabel(/^Currency/).selectOption("USD");
    await page.getByLabel(/^Starting/).fill(lastMonthMid);
    await page.getByRole("button", { name: /^set budget$/i }).click();

    await expect(page.getByText(/budgeting \$200\.00/i)).toBeVisible();
    // The standing budgets table names the month, not the raw stored date.
    const standing = page.getByRole("table", { name: /standing budgets/i });
    await expect(standing.getByText(new RegExp(`${lastMonthName} onward`))).toBeVisible();
    await expect(standing.getByText(lastMonthStart)).toHaveCount(0);
  });

  test("shows the budget against real spending, and marks the month unfinished", async () => {
    await page.goto("/transactions");
    // Two buttons share this name on the page, which `web.md` calls out: an
    // action should name what it acts on. `.first()` here rather than a
    // workaround pretending the ambiguity is not there.
    await page.getByRole("button", { name: "Add transaction" }).first().click();
    const form = page.getByRole("dialog");
    await form.getByRole("radio", { name: /withdrawal/i }).check();
    await form
      .getByRole("combobox", { name: "Account", exact: true })
      .selectOption({ label: `${account} · USD` });
    await form
      .getByRole("textbox", { name: /^Amount/ })
      .first()
      .fill("45.00");
    await form.getByRole("textbox", { name: /^Date/ }).fill(today);
    await form.getByRole("combobox", { name: "Payee" }).fill("Corner shop");
    await form.getByPlaceholder(/type to search or add/i).fill(groceries);
    await submitDialog(form, /^Commit transaction$/);

    await page.goto("/budgets");
    // Scoped to the report: the category also appears in the standing budgets
    // table and in the single-periods panel.
    const row = page
      .getByRole("table", { name: /Budget against spending/ })
      .getByRole("row", { name: new RegExp(groceries) });
    await expect(row).toContainText("$200.00");
    await expect(row).toContainText("$45.00");
    // A month that has not finished is not a month somebody stayed within —
    // and on its last day it counts as finished, so the badge is rightly gone.
    if (monthStillRunning) {
      await expect(row.getByText("So far")).toBeVisible();
    } else {
      await expect(row.getByText("So far")).toHaveCount(0);
    }
  });

  /**
   * The criterion that failed acceptance. A refund names a spending category on
   * a deposit, and the budget must go down rather than income going up.
   */
  test("a refund lowers the category it came back to", async () => {
    await page.goto("/transactions");
    // Two buttons share this name on the page, which `web.md` calls out: an
    // action should name what it acts on. `.first()` here rather than a
    // workaround pretending the ambiguity is not there.
    await page.getByRole("button", { name: "Add transaction" }).first().click();
    const form = page.getByRole("dialog");
    await form.getByRole("radio", { name: /deposit/i }).check();
    await form
      .getByRole("combobox", { name: "Account", exact: true })
      .selectOption({ label: `${account} · USD` });
    await form
      .getByRole("textbox", { name: /^Amount/ })
      .first()
      .fill("12.00");
    await form.getByRole("textbox", { name: /^Date/ }).fill(today);
    await form.getByRole("combobox", { name: "Payee" }).fill("Corner shop refund");
    // The picker must offer a spending category on a deposit at all. It used to
    // hide it, which is how a refund was impossible to enter.
    await form.getByPlaceholder(/type to search or add/i).fill(groceries);
    await submitDialog(form, /^Commit transaction$/);

    await page.goto("/budgets");
    // Scoped to the report: the category also appears in the standing budgets
    // table and in the single-periods panel.
    const row = page
      .getByRole("table", { name: /Budget against spending/ })
      .getByRole("row", { name: new RegExp(groceries) });
    await expect(row).toContainText("$33.00");

    // And the category is not corrupted, so a second refund works too. This is
    // the half that used to fail silently: widening the category to cover both
    // directions made every later refund credit income instead.
    await page.goto("/transactions");
    await page.getByRole("button", { name: "Add transaction" }).first().click();
    const second = page.getByRole("dialog");
    await second.getByRole("radio", { name: /deposit/i }).check();
    await second
      .getByRole("combobox", { name: "Account", exact: true })
      .selectOption({ label: `${account} · USD` });
    await second
      .getByRole("textbox", { name: /^Amount/ })
      .first()
      .fill("3.00");
    await second.getByRole("textbox", { name: /^Date/ }).fill(today);
    await second.getByRole("combobox", { name: "Payee" }).fill("Second refund");
    await second.getByPlaceholder(/type to search or add/i).fill(groceries);
    await submitDialog(second, /^Commit transaction$/);

    await page.goto("/budgets");
    await expect(
      page
        .getByRole("table", { name: /Budget against spending/ })
        .getByRole("row", { name: new RegExp(groceries) }),
    ).toContainText("$30.00");
  });

  /**
   * The defect no other tier could see. The box sends its state both ways now;
   * before, unchecked sent nothing and the server default answered instead, so
   * the box changed nothing in either position. Asserted on the figure rather
   * than on the request, because the figure is what somebody reads and because
   * the two answers differ by every penny spent through a closed account.
   */
  test("the closed-accounts checkbox changes the figure", async () => {
    // A card, spending on it, and then close the card.
    await page.goto("/accounts");
    await page.getByRole("button", { name: "New account" }).click();
    await page.getByLabel(/^Account name/).fill(card);
    await page.getByLabel(/^Account type/).selectOption("credit_card");
    await page.getByLabel(/^Currency or crypto asset/).selectOption("USD");
    await page.getByLabel(/^Opening date/).fill("2026-01-01");
    await page.getByLabel(/^Starting amount|^Opening balance/).fill("0");
    await page.getByRole("button", { name: "Create account" }).click();
    await expect(page.getByText(card, { exact: false }).first()).toBeVisible();

    await page.goto("/transactions");
    await page.getByRole("button", { name: "Add transaction" }).first().click();
    const form = page.getByRole("dialog");
    await form.getByRole("radio", { name: /withdrawal/i }).check();
    await form
      .getByRole("combobox", { name: "Account", exact: true })
      .selectOption({ label: `${card} · USD` });
    await form
      .getByRole("textbox", { name: /^Amount/ })
      .first()
      .fill("80.00");
    await form.getByRole("textbox", { name: /^Date/ }).fill(today);
    await form.getByRole("combobox", { name: "Payee" }).fill("Card shop");
    await form.getByPlaceholder(/type to search or add/i).fill(groceries);
    await submitDialog(form, /^Commit transaction$/);

    // Archived through the API rather than the page: this test is about the
    // checkbox, and the archive control has its own coverage. `page.request`
    // carries the same session cookies the browser holds.
    const accounts = await page.request.get("/api/v1/accounts").then((response) => response.json());
    const closing = accounts.find(
      (entry: { name: string; id: string; version: number }) => entry.name === card,
    );
    const archived = await page.request.post(`/api/v1/accounts/${closing.id}/archived`, {
      data: { archived: true, expectedVersion: closing.version },
      // Every state-changing request must be same-origin and declare JSON.
      // Playwright's request context sends no Origin of its own, and the
      // guard is right to refuse one that does not.
      headers: { Origin: "http://localhost:5173" },
    });
    expect(archived.ok(), await archived.text()).toBe(true);

    await page.goto("/budgets");
    const row = page
      .getByRole("table", { name: /Budget against spending/ })
      .getByRole("row", { name: new RegExp(groceries) });
    const box = page.getByLabel(/count spending through archived accounts/i);

    // Counted by default: the card's 80 is money the budget covered.
    await expect(box).toBeChecked();
    await expect(row).toContainText("$110.00");

    await box.uncheck();
    await expect(row).toContainText("$30.00");

    await box.check();
    await expect(row).toContainText("$110.00");
  });

  /**
   * The other one jsdom missed: the form must refuse a split that names an
   * income category and an expense category, because the server does, and a
   * 422 arriving after submit is a refusal nobody could have predicted.
   */
  test("the form refuses a split that is income and a refund at once", async () => {
    await page.goto("/transactions");
    // Two buttons share this name on the page, which `web.md` calls out: an
    // action should name what it acts on. `.first()` here rather than a
    // workaround pretending the ambiguity is not there.
    await page.getByRole("button", { name: "Add transaction" }).first().click();
    const form = page.getByRole("dialog");
    await form.getByRole("radio", { name: /withdrawal/i }).check();
    await form
      .getByRole("combobox", { name: "Account", exact: true })
      .selectOption({ label: `${account} · USD` });
    await form
      .getByRole("textbox", { name: /^Amount/ })
      .first()
      .fill("50.00");
    await form.getByRole("textbox", { name: /^Date/ }).fill(today);
    await form.getByRole("combobox", { name: "Payee" }).fill("Mixed split");
    await form.getByRole("button", { name: /split/i }).click();

    const legs = form.getByPlaceholder(/type to search or add/i);
    await legs.nth(0).fill(groceries);
    await form.getByLabel("Amount for category 1").fill("30.00");
    await legs.nth(1).fill(salary);
    await form.getByLabel("Amount for category 2").fill("20.00");

    await expect(page.getByText(/either spending or income coming back/i)).toBeVisible();
    await expect(page.getByRole("button", { name: /^Commit transaction$/ })).toBeDisabled();
  });

  test("overrides one month and puts it back", async () => {
    await page.goto("/budgets");
    // Scoped to the report: the category also appears in the standing budgets
    // table and in the single-periods panel.
    const row = page
      .getByRole("table", { name: /Budget against spending/ })
      .getByRole("row", { name: new RegExp(groceries) });
    const menu = row.getByRole("button", {
      name: `Actions for ${groceries} in ${currentMonthName}, USD`,
    });
    await menu.click();
    await row.getByRole("button", { name: "Set amount" }).click();

    const dialog = page.getByRole("dialog", {
      name: new RegExp(`${groceries}, ${currentMonthName}`),
    });
    await dialog.getByLabel(/^Amount/).fill("300.00");
    await dialog.getByRole("button", { name: /^save override$/i }).click();

    await expect(row).toContainText("$300.00");
    await expect(row.getByText(/this month only/i)).toBeVisible();
    // Listed where it can be found again, rather than only on the month it changed.
    await expect(page.getByRole("table", { name: /amounts set for one period/i })).toContainText(
      currentMonthName,
    );

    await menu.click();
    await row.getByRole("button", { name: "Change amount" }).click();
    await page
      .getByRole("dialog", { name: new RegExp(`${groceries}, ${currentMonthName}`) })
      .getByRole("button", { name: /use standing budget/i })
      .click();
    await expect(row).toContainText("$200.00");
  });

  test("keyboard reaches the whole page", async () => {
    await page.goto("/budgets");
    // Wait for the form to be there before tabbing into it. `goto` resolves on
    // load, and the controls this walks are rendered after the queries answer —
    // so on a slow runner the walk started against a shorter tab order and
    // never reached the submit. It failed exactly once, on the release
    // workflow, ten minutes after passing on the pull request with the same
    // application code, which is what a race looks like from outside.
    await expect(page.getByRole("button", { name: "Set budget" })).toBeVisible();
    const reached: string[] = [];
    // Sixty, not forty: Chromium gives a date input a stop per segment, and the
    // form's end date added four more, which put the submit at stop forty-one.
    for (let step = 0; step < 60; step += 1) {
      await page.keyboard.press("Tab");
      const label = await page.evaluate(() => {
        const el = document.activeElement;
        if (!el || el === document.body) return null;
        return `${el.tagName.toLowerCase()}:${
          el.getAttribute("aria-label") ?? el.textContent?.trim().slice(0, 24) ?? ""
        }`;
      });
      if (label) reached.push(label);
    }
    // The period control, the create form and a row action are all reachable
    // without a mouse, which AGENTS.md's definition of done requires somebody
    // to have verified.
    expect(
      reached.some((r) => /budgeting by/i.test(r)),
      reached.join(" | "),
    ).toBe(true);
    expect(
      reached.some((r) => /set budget/i.test(r)),
      reached.join(" | "),
    ).toBe(true);
    expect(reached.filter((r) => r.startsWith("select")).length).toBeGreaterThan(1);
  });

  /**
   * The skip link, in the one tier that can see whether it works.
   *
   * jsdom has no layout and no fragment navigation, so it can say the link
   * exists and points at `#main` and nothing about whether pressing it moves
   * focus. That half is what makes a skip link real: `<main>` is not focusable
   * on its own, so without `tabIndex={-1}` the browser scrolls and leaves focus
   * on the link — which looks like it worked and did not.
   */
  test("the skip link is the first stop and lands in the main region", async () => {
    await page.goto("/budgets");
    // Every other test here follows `goto` with a locator action, which waits
    // for the element by itself. A key press waits for nothing, so this one has
    // to name what it is waiting for: while the session query is still in
    // flight the app renders a loading screen holding no focusable thing at
    // all, and the first Tab then lands nowhere, leaving `activeElement` as
    // `<body>` — whose text is the loading screen's. That read the assertion as
    // "Opening your ledger…" on a busy machine and as the skip link on an idle
    // one, which is the shape of a test that passes wherever it was written.
    await page.locator("main#main").waitFor();
    await page.keyboard.press("Tab");
    const first = await page.evaluate(() => document.activeElement?.textContent?.trim());
    expect(first).toBe("Skip to main content");
    // Visible once focused. It is off-screen by transform until then, so a
    // sighted keyboard user can see where they are.
    const box = await page.locator(".skip-link").boundingBox();
    expect(box).not.toBeNull();
    expect(box!.y).toBeGreaterThanOrEqual(0);
    await page.keyboard.press("Enter");
    const landed = await page.evaluate(() => document.activeElement?.id);
    expect(landed).toBe("main");
    // And the next Tab is inside the page rather than back at the navigation.
    await page.keyboard.press("Tab");
    const after = await page.evaluate(() =>
      document.activeElement?.closest("main") ? "inside main" : "outside",
    );
    expect(after).toBe("inside main");
  });

  /**
   * The dash channel, in the one tier that can resolve it.
   *
   * jsdom computes no styles for an SVG `<path>` and no gradients at all, so it
   * can say the rules exist and nothing about whether the browser applies them.
   * That is the half that matters: a `stroke-dasharray` on the wrong selector,
   * or a gradient the engine cannot parse, leaves a reader with color alone —
   * which looks fine to whoever wrote it.
   */
  test("a chart line and its legend swatch carry the same second channel", async () => {
    await page.goto("/reports");
    const line = page.locator(".chart-line.chart-series-1").first();
    if ((await line.count()) === 0) return;
    const dash = await line.evaluate((el) => getComputedStyle(el).strokeDasharray);
    expect(dash).not.toBe("none");
    expect(dash).not.toBe("");
    // Series 0 is solid, which is what makes the rest a distinction.
    const solid = page.locator(".chart-line.chart-series-0").first();
    if ((await solid.count()) > 0) {
      expect(await solid.evaluate((el) => getComputedStyle(el).strokeDasharray)).toBe("none");
    }
    // And the swatch beside it is patterned rather than a solid block.
    const swatch = page.locator(".chart-swatch.chart-series-1").first();
    if ((await swatch.count()) > 0) {
      const paint = await swatch.evaluate((el) => getComputedStyle(el).backgroundImage);
      expect(paint).toContain("repeating-linear-gradient");
    }
  });

  test("following a link moves focus to the page it opened", async () => {
    // `pushState` moves neither focus nor scroll, so this used to leave focus
    // on an anchor the next page had unmounted.
    await page.goto("/budgets");
    await page.getByRole("link", { name: "Accounts", exact: true }).click();
    await page.waitForURL(/\/accounts/);
    const landed = await page.evaluate(() => document.activeElement?.id);
    expect(landed).toBe("main");
  });

  test("no console error and no failed request on the page", async () => {
    const problems: string[] = [];
    page.on("console", (message) => {
      if (message.type() === "error") problems.push(`console: ${message.text()}`);
    });
    page.on("requestfailed", (request) => problems.push(`failed: ${request.url()}`));
    page.on("response", (response) => {
      if (response.status() >= 500) problems.push(`${response.status()}: ${response.url()}`);
    });
    await page.goto("/budgets");
    await expect(page.getByRole("heading", { name: /^budgets$/i })).toBeVisible();
    await page.getByRole("combobox", { name: "Budgeting by" }).selectOption("quarter");
    await expect(page.getByRole("heading", { name: /^budgets$/i })).toBeVisible();
    expect(problems).toEqual([]);
  });

  /**
   * The four paths 0.1.6 renamed still answer under their old spelling.
   *
   * `/api/v1` was cookie-only and same-origin then, so the argument for renaming
   * rather than deprecating was that the only client which could be calling the
   * old ones shipped in the same image. That held for that image and not for the
   * one already running: a browser tab left open across the upgrade is serving the
   * previous build, and would meet a 404 on the first archive somebody
   * attempted, with nothing to tell it apart from a bug.
   *
   * Proved here rather than in a unit test because the session gate answers
   * `401` for every `/api/v1` path before routing happens, registered or not,
   * so without a real session there is nothing to tell the two apart.
   */
  test("archives an account through the path the previous release used", async () => {
    const name = `Renamed ${Date.now()}`;
    const created = await page.request.post("/api/v1/accounts", {
      data: {
        name,
        type: "checking",
        currency: "USD",
        openingDate: "2026-01-01",
        openingBalance: "0",
      },
      headers: { Origin: "http://localhost:5173" },
    });
    expect(created.ok(), await created.text()).toBe(true);
    const account = (await created.json()) as { id: string; version: number };

    const archived = await page.request.post(`/api/v1/accounts/${account.id}/archive`, {
      data: { archived: true, expectedVersion: account.version },
      headers: { Origin: "http://localhost:5173" },
    });

    expect(archived.status(), await archived.text()).toBe(200);
    // It works, and it says it is going away, and when. `Deprecation` carries a
    // date rather than `true`: RFC 9745 supersedes the draft that spelled it as
    // a boolean, and this test pinned the draft's spelling while the sunset it
    // never read was a date already in the past.
    expect(archived.headers()["deprecation"]).toMatch(/^@\d+$/);
    expect(new Date(archived.headers()["sunset"]!).getTime()).toBeGreaterThan(Date.now());
    expect(archived.headers()["link"]).toContain("successor-version");
    expect(archived.headers()["link"]).toContain('rel="deprecation"');
  });

  test("reads a staged duplicate through the path the previous release used", async () => {
    // No staged row is needed. A refusal carrying `NOT_FOUND` came from the
    // handler, which means the route reached it; a path the router no longer
    // serves would answer from the catch-all instead.
    const response = await page.request.get(
      "/api/v1/staged/00000000-0000-4000-8000-000000000000/duplicate",
    );
    const body = await response.text();
    expect(body, body).toContain("NOT_FOUND");
    expect(response.headers()["deprecation"]).toMatch(/^@\d+$/);
  });

  /**
   * Rollover through the form and back off the screen.
   *
   * The fold is tested exhaustively against the service in
   * `tests/integration/budgets.integration.test.ts`. What only a browser can
   * show is that the checkbox reaches the server at all — the same shape of
   * defect as the archived-spending box, which rendered correctly and sent
   * nothing — and that the two columns appear when, and only when, something
   * carries.
   */
  test("carries what a period did not spend into the next one", async () => {
    const carried = `Carried ${Date.now()}`;
    await page.goto("/categories");
    await addCategoryForm(page).getByLabel("Category name").fill(carried);
    await addCategoryForm(page).getByLabel("Applies to").selectOption("expense");
    await page.getByRole("button", { name: "Add category" }).click();
    await expect(page.getByText(carried, { exact: false }).first()).toBeVisible();

    await page.goto("/budgets");
    // Before anything carries, the columns are not there at all. The header
    // that is always there is asserted first, so this is the table having said
    // its answer rather than the table not being on screen yet — an absence on
    // its own passes against a page that has not finished loading.
    const report = page.getByRole("table", { name: /Budget against spending/ }).first();
    await expect(report.getByRole("columnheader", { name: "Spent" })).toBeVisible();
    await expect(report.getByRole("columnheader", { name: "Carried in" })).toHaveCount(0);

    // Scoped to the form that sets a budget: the edit dialog carries the same
    //field and a closed `<dialog>` is still in the document.
    const setBudget = page.locator("form.budget-form");
    await setBudget.getByLabel(/^Category/).selectOption({ label: carried });
    await setBudget.getByLabel(/^Amount( \(|$)/).fill("100.00");
    await setBudget.getByLabel(/^Currency/).selectOption("USD");
    await setBudget.getByLabel(/^Starting/).fill("2026-07-01");
    await setBudget.getByLabel(/^Carry what is left over/).check();
    await page.getByRole("button", { name: /^set budget$/i }).click();
    await expect(page.getByText(/budgeting \$100\.00/i)).toBeVisible();

    const standing = page.getByRole("table", { name: /standing budgets/i });
    await expect(standing.getByRole("row", { name: new RegExp(carried) })).toContainText(
      "Carries over",
    );

    // July was budgeted and untouched, so August starts with a hundred more
    // than it budgeted — and the page says where the figure was worked out from.
    await page.getByLabel("Start date").fill("2026-08-01");
    await page.getByLabel("End date").fill("2026-08-31");
    const august = page
      .getByRole("table", { name: /Budget against spending/ })
      .getByRole("row", { name: new RegExp(carried) });
    await expect(august).toContainText("$100.00");
    await expect(page.getByText(/Carried-in figures were worked out from/i)).toBeVisible();
  });

  test("a sinking fund asks for no amount and says what it is saving for", async () => {
    const fund = `Fund ${Date.now()}`;
    await page.goto("/categories");
    await addCategoryForm(page).getByLabel("Category name").fill(fund);
    await addCategoryForm(page).getByLabel("Applies to").selectOption("expense");
    await page.getByRole("button", { name: "Add category" }).click();
    await expect(page.getByText(fund, { exact: false }).first()).toBeVisible();

    await page.goto("/budgets");
    const setBudget = page.locator("form.budget-form");
    await setBudget.getByLabel(/^Category/).selectOption({ label: fund });
    await setBudget.getByLabel(/^Saving up for/).fill("600.00");
    // Typing a target hides the amount box, because a fund works out its own
    // figure, and turns the carry on, because a fund that does not keep what it
    // saved saves nothing.
    await expect(setBudget.getByLabel(/^Amount( \(|$)/)).toHaveCount(0);
    await expect(setBudget.getByLabel(/^Carry what is left over/)).toBeChecked();
    await setBudget.getByLabel(/^Needed by/).fill("2026-12-20");
    await setBudget.getByLabel(/^Currency/).selectOption("USD");
    await setBudget.getByLabel(/^Starting/).fill("2026-07-01");
    await page.getByRole("button", { name: /^set budget$/i }).click();

    const standing = page.getByRole("table", { name: /standing budgets/i });
    const row = standing.getByRole("row", { name: new RegExp(fund) });
    await expect(row).toContainText("Saving $600.00 by December 2026");
    // The amount column says what it is rather than showing a zero somebody
    // would read as "budget nothing".
    await expect(row).toContainText("Calculated");
    await expect(page.getByText(`Saving $600.00 for ${fund} by December 2026`)).toBeVisible();

    // Retuned where it stands. Only this tier shows the server taking the pair
    // the form sends.
    await row.getByRole("button", { name: `Actions for ${fund}` }).click();
    await page.getByRole("button", { name: "Edit", exact: true }).click();
    const dialog = page.getByRole("dialog", { name: `Budget for ${fund}` });
    await expect(dialog.getByLabel(/^Amount/)).toHaveCount(0);
    await dialog
      .getByLabel(/^Change it from/)
      .selectOption({ label: "Every month it covers, finished ones too" });
    await dialog.getByLabel(/^Saving up for/).fill("900.00");
    await dialog.getByLabel(/^Needed by/).fill("2026-05-20");
    await dialog.getByRole("button", { name: "Save budget" }).click();
    // Refused where it was typed, in periods, with everything still in it.
    await expect(dialog.getByRole("alert")).toContainText(
      "This one starts in July 2026 and is needed by May 2026.",
    );
    await expect(dialog.getByLabel(/^Saving up for/)).toHaveValue("900.00");
    await dialog.getByLabel(/^Needed by/).fill("2027-03-20");
    await submitDialog(dialog, "Save budget");
    await expect(row).toContainText("Saving $900.00 by March 2027");
  });

  /**
   * A worked-out amount through the form, which is the only tier that can show
   * the select reaching the server. The arithmetic itself is held against the
   * service in the integration suite.
   */
  test("budgets a share of the income before it, without asking for an amount", async () => {
    const share = `Share ${Date.now()}`;
    await page.goto("/categories");
    await addCategoryForm(page).getByLabel("Category name").fill(share);
    await addCategoryForm(page).getByLabel("Applies to").selectOption("expense");
    await page.getByRole("button", { name: "Add category" }).click();
    await expect(page.getByText(share, { exact: false }).first()).toBeVisible();

    await page.goto("/budgets");
    const setBudget = page.locator("form.budget-form");
    await setBudget.getByLabel(/^Category/).selectOption({ label: share });
    await setBudget.getByLabel("Amount decided by").selectOption("income");
    // The amount box goes away, because the amount is not somebody's to type.
    await expect(setBudget.getByLabel(/^Amount( \(|$)/)).toHaveCount(0);
    await setBudget.getByLabel(/Share of income/).fill("15");
    await setBudget.getByLabel(/^Currency/).selectOption("USD");
    await setBudget.getByLabel(/^Starting/).fill("2026-07-01");
    await setBudget.getByRole("button", { name: /^set budget$/i }).click();

    const standing = page.getByRole("table", { name: /standing budgets/i });
    const row = standing.getByRole("row", { name: new RegExp(share) });
    await expect(row).toContainText("15% of income");
    await expect(row).toContainText("Calculated");

    await row.getByRole("button", { name: `Actions for ${share}` }).click();
    await page.getByRole("button", { name: "Edit", exact: true }).click();
    const dialog = page.getByRole("dialog", { name: `Budget for ${share}` });
    await expect(dialog.getByLabel(/^Share of income/)).toBeFocused();
    await dialog.getByLabel(/^Share of income/).fill("12.5");
    await dialog
      .getByLabel(/^Change it from/)
      .selectOption({ label: "Every month it covers, finished ones too" });
    await submitDialog(dialog, "Save budget");
    await expect(row).toContainText("12.5% of income");
  });

  /**
   * A group through both pages, which is the only tier that sees them meet.
   *
   * The group is made on Categories, a category is filed under it there, and
   * the budget page reads it back — three requests through two pages, and the
   * kind of seam where a field reaches one and not the other.
   */
  test("groups categories and budgets the group", async () => {
    const groupName = `Fixed ${Date.now()}`;
    const rent = `Rent ${Date.now()}`;
    await page.goto("/categories");
    await page.getByLabel("Group name").fill(groupName);
    await page.getByLabel("Group budget").selectOption("standalone");
    await page.getByRole("button", { name: "Add group" }).click();
    await expect(
      page.getByRole("table", { name: /category groups/i }).getByRole("rowheader", {
        name: groupName,
      }),
    ).toBeVisible();

    await addCategoryForm(page).getByLabel("Category name").fill(rent);
    await addCategoryForm(page).getByLabel("Applies to").selectOption("expense");
    await page.getByRole("button", { name: "Add category" }).click();
    await page.getByRole("button", { name: `Edit ${rent}` }).click();
    const dialog = page.getByRole("dialog");
    await dialog.getByLabel("Group").selectOption({ label: groupName });
    await submitDialog(dialog, "Save category");

    await page.goto("/budgets");
    const setBudget = page.locator("form.budget-form");
    await setBudget
      .getByLabel(/^Category or group/)
      .selectOption({ label: `${groupName} (group)` });
    await setBudget.getByLabel(/^Amount( \(|$)/).fill("1200.00");
    await setBudget.getByLabel(/^Currency/).selectOption("USD");
    await setBudget.getByLabel(/^Starting/).fill("2026-08-01");
    await setBudget.getByRole("button", { name: /^set budget$/i }).click();

    await expect(
      page.getByRole("table", { name: /standing budgets/i }).getByRole("rowheader", {
        name: new RegExp(groupName),
      }),
    ).toBeVisible();
    // And the group has a line of its own in the report, marked as holding its
    // own budget rather than adding up its categories.
    const groupRow = page
      .getByRole("table", { name: /^Groups for/ })
      .getByRole("row", { name: new RegExp(groupName) });
    await expect(groupRow).toContainText("Own budget");
    await expect(groupRow.getByRole("link", { name: rent })).toBeVisible();
    await expect(groupRow).toContainText("$1,200.00");
  });

  /**
   * The envelope figure through the browser, including the perimeter switch.
   *
   * The arithmetic is held against the service; what only this tier can show is
   * that the checkbox on the account form reaches the server and changes the
   * figure on a different page.
   */
  test("says what is left to assign, and leaves an account out when told to", async () => {
    const envelope = `Envelope ${Date.now()}`;
    const pension = `Pension ${Date.now()}`;
    await page.goto("/categories");
    await addCategoryForm(page).getByLabel("Category name").fill(envelope);
    await addCategoryForm(page).getByLabel("Applies to").selectOption("expense");
    await page.getByRole("button", { name: "Add category" }).click();
    await expect(page.getByText(envelope, { exact: false }).first()).toBeVisible();

    await page.goto("/budgets");
    const setBudget = page.locator("form.budget-form");
    await setBudget.getByLabel(/^Category or group/).selectOption({ label: envelope });
    await setBudget.getByLabel(/^Amount( \(|$)/).fill("100.00");
    await setBudget.getByLabel(/^Currency/).selectOption("USD");
    await setBudget.getByLabel(/^Starting/).fill("2026-08-01");
    await setBudget.getByLabel(/^Carry what is left over/).check();
    await setBudget.getByRole("button", { name: /^set budget$/i }).click();
    await expect(page.getByText(/left to assign/i)).toBeVisible();

    // A second account, outside the perimeter. What it holds must not appear in
    // the figure, which is the whole reason the switch exists.
    await page.goto("/accounts");
    await page.getByRole("button", { name: "New account" }).click();
    await page.getByLabel(/^Account name/).fill(pension);
    await page.getByLabel(/^Account type/).selectOption("investment");
    await page.getByLabel(/^Currency or crypto asset/).selectOption("USD");
    await page.getByLabel(/^Opening date/).fill("2026-01-01");
    await page.getByLabel(/^Opening balance/).fill("50000.00");
    await page.getByLabel(/budget is about the money/i).uncheck();
    await page.getByRole("button", { name: "Create account" }).click();
    await expect(page.getByText(pension, { exact: false }).first()).toBeVisible();

    await page.goto("/budgets");
    // Fifty thousand more in the ledger and not a penny of it assignable. The
    // positive first, per testing.md 2.5 — and it is the positive that can
    // fail under the defect: the page renders the perimeter only as a sum, so
    // "$50,000 appears nowhere" was true whichever way the checkbox worked.
    await expect(page.getByText(/left to assign/i)).toBeVisible();
    await expect(page.getByText(/out of \$\d/).first()).toBeVisible();
    await expect(page.getByText(/out of \$5[01],\d{3}/)).toHaveCount(0);
    // By name, because nothing else on the page says which account it was.
    await expect(page.getByText(`because ${pension} is not in the budget`)).toBeVisible();
  });

  /**
   * The forecast panel, which is the one place this product talks about money
   * that has not moved.
   *
   * The arithmetic is held against the service. What this checks is that the
   * panel says what it is: a projection, in its own words, and never a balance.
   */
  /**
   * The page runs present before future.
   *
   * The order was once "set a budget, the standing budgets that result, what
   * happens next, then the period that is running", on the argument that the
   * period tables are the longest and belong last. Reading it that way puts a
   * projection of next month above the month somebody is actually in, so the
   * first figures on the page are the ones that have not happened. The running
   * period comes first now and the projection follows it.
   *
   * Asserted on DOM order rather than on coordinates: the panels are a single
   * column at every breakpoint, so source order is the reading order, and a
   * bounding-box comparison would only re-measure the stylesheet.
   */
  test("puts the running period above the projection", async () => {
    await page.goto("/budgets");
    await expect(page.getByRole("heading", { name: "What happens next" })).toBeVisible();
    // And wait for the report itself, not only for the panel below it. The two
    // are separate queries: the forecast can answer first, leaving the report's
    // slot showing a skeleton with no heading in it, and reading the headings
    // then finds no report and fails on timing rather than on order.
    await expect(
      page.getByRole("heading", {
        name: /, [A-Z]{3}( \(so far\))?$|^Nothing budgeted in this range$/,
      }),
    ).toBeVisible();
    // Both levels, because what is under test is the order the panels sit in
    // and not the level they are written at: a panel title is an `<h2>` and an
    // `EmptyState` inside a panel is an `<h3>`, and the report's slot is
    // matched by either its period panels or its empty state. Reading `h3`
    // alone found the forecast's empty state and nothing else, and reported a
    // page with five panels as having no "Set a budget" heading. A comma
    // selector resolves in document order, so the indices still mean "lower".
    const headings = await page.locator("main h2, main h3").allTextContents();
    const at = (match: RegExp) => headings.findIndex((text) => match.test(text));
    const setBudget = at(/^Set a budget$/);
    const standing = at(/^Standing budgets$/);
    // Either the period panels, which name their own month — "September 2026,
    // USD (so far)" — or the report's own empty state when nothing is budgeted
    // in the range. Both are the report, and what is under test is where the
    // report sits, so matching either is the point rather than a weakening:
    // alone this test meets the empty state, in file order it meets the panels.
    const period = at(/, [A-Z]{3}( \(so far\))?$|^Nothing budgeted in this range$/);
    const next = at(/^What happens next$/);
    expect(
      setBudget,
      `no "Set a budget" heading in ${headings.join(" | ")}`,
    ).toBeGreaterThanOrEqual(0);
    expect(period, `no budget report in ${headings.join(" | ")}`).toBeGreaterThanOrEqual(0);
    // This ledger has budgets, so the month under way is first and the form for
    // another one is after it. Before the first budget it is the other way
    // round (`budget-changes.spec.ts`).
    expect(setBudget).toBeGreaterThan(period);
    expect(standing).toBeGreaterThan(setBudget);
    expect(next).toBeGreaterThan(standing);
  });

  /**
   * SC 1.4.10 Reflow, measured rather than asserted.
   *
   * `web.md` 15 makes 320px Binding and `html`/`body` carried `min-width: 320px`,
   * which is where the belief that it held came from — a minimum width is not a
   * promise that the content inside fits. Two things were over it at once and
   * neither is visible at any width a person develops at: the budget period
   * bar's checkboxes are 325px of `white-space: nowrap` text, and the date
   * range's two inputs were pinned at 135px each inside a group that could not
   * shrink.
   *
   * Document width against the width it was laid out in, because that is what
   * "scrolls sideways" means. A table that scrolls inside its own container is fine and
   * does not move either number — which is why this can be one assertion rather
   * than a list of exceptions.
   */
  test("does not scroll sideways at 320px", async () => {
    await page.setViewportSize({ width: 320, height: 800 });
    try {
      for (const path of ["/", "/transactions", "/budgets", "/reports", "/staged"]) {
        await page.goto(path);
        await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
        expect(await sidewaysBy(page), `${path} scrolls sideways`).toBe(0);
      }
    } finally {
      // The rest of the file is a serial story at the default size.
      await page.setViewportSize({ width: 1280, height: 900 });
    }
  });

  test("projects what happens next, in its own words", async () => {
    await page.goto("/budgets");
    const panel = page.getByRole("heading", { name: "What happens next" });
    await expect(panel).toBeVisible();
    await expect(
      page.getByText(/Nothing here has happened yet, and none of it is a balance/i),
    ).toBeVisible();

    // This ledger has no recurrences and its only spending is in the month that
    // is still running, so there is no finished period to average and nothing
    // to project. The panel says so rather than drawing a table of zeroes —
    // which is what it used to do, because the old empty state tested whether
    // the server returned a currency and everybody with an account has one.
    await expect(page.getByText(/Nothing to project yet/i)).toBeVisible();
    await expect(page.getByRole("columnheader", { name: "Projected balance" })).toHaveCount(0);

    // The horizon is the person's to choose, and changing it re-reads.
    await page.getByLabel(/Months ahead/).selectOption("12");
    // Budgets, which this ledger does have, put something in the columns.
    await page.getByLabel("Counting").selectOption({ label: "Recurring and budgets" });
    await expect(page.getByRole("columnheader", { name: "Projected balance" })).toBeVisible();
    await expect(page.getByRole("columnheader", { name: "Budgets intend" })).toBeVisible();
  });

  /**
   * Two controls the API had and the page did not.
   *
   * Both were found by an audit rather than by anybody using the page, which is
   * the shape of a parity gap: the agent surface could do it from the first
   * day, and the guide even said the browser could.
   */
  test("hides unbudgeted categories when asked, and renames a group", async () => {
    // A category with spending and no budget, which is the only kind of row the
    // box is about: a category with neither is in nobody's report to begin
    // with, so a run without one checks the box against nothing.
    const unnamed = `Unbudgeted ${Date.now()}`;
    await page.goto("/categories");
    await addCategoryForm(page).getByLabel("Category name").fill(unnamed);
    await addCategoryForm(page).getByLabel("Applies to").selectOption("expense");
    await page.getByRole("button", { name: "Add category" }).click();
    await expect(page.getByText(unnamed, { exact: false }).first()).toBeVisible();

    await page.goto("/transactions");
    await page.getByRole("button", { name: "Add transaction" }).first().click();
    const spend = page.getByRole("dialog");
    await spend.getByRole("radio", { name: /withdrawal/i }).check();
    await spend
      .getByRole("combobox", { name: "Account", exact: true })
      .selectOption({ label: `${account} · USD` });
    await spend
      .getByRole("textbox", { name: /^Amount/ })
      .first()
      .fill("7.00");
    await spend.getByRole("textbox", { name: /^Date/ }).fill(today);
    await spend.getByRole("combobox", { name: "Payee" }).fill("Nowhere in particular");
    await spend.getByPlaceholder(/type to search or add/i).fill(unnamed);
    await submitDialog(spend, /^Commit transaction$/);

    await page.goto("/budgets");
    const report = page.getByRole("table", { name: /Budget against spending/ }).first();
    await expect(report).toBeVisible();
    const withoutBudget = report.getByRole("row", { name: new RegExp(unnamed) });
    const withBudget = report.getByRole("row", { name: new RegExp(groceries) });
    await expect(withoutBudget).toHaveCount(1);
    const unbudgeted = page.getByLabel(/Show categories with no budget/);
    await expect(unbudgeted).toBeChecked();
    await unbudgeted.uncheck();
    // The budgeted row first, and then the unbudgeted one gone. Asserting only
    // the absence would pass against the table mid-re-read, when every row is
    // absent — which is how the em-dash assertion this replaces came to pass on
    // one machine and fail on a slower one. The two together can only hold of a
    // table that has the new answer in it.
    await expect(withBudget).toHaveCount(1);
    await expect(withoutBudget).toHaveCount(0);
    await unbudgeted.check();
    await expect(withoutBudget).toHaveCount(1);

    const renamed = `Renamed ${Date.now()}`;
    await page.goto("/categories");
    const groupTable = page.getByRole("table", { name: /category groups/i });
    const nameField = groupTable.getByRole("textbox").first();
    await nameField.fill(renamed);
    await nameField.blur();
    await expect(groupTable.getByRole("textbox", { name: new RegExp(renamed) })).toBeVisible();
  });
});
