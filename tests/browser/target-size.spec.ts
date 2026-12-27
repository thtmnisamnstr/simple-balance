import { expect, test, type Page } from "@playwright/test";
import { randomUUID } from "node:crypto";
import { PLAN_LABELS, savedReportViews } from "../../src/shared/domain.js";
import { todayIn } from "../../src/shared/recurrence-dates.js";
import { visitImportStates } from "./support/ledger-file-import.js";
import { connectedAgent } from "./support/agent.js";
import { answerHouseAd, answerPlanStatus, pagesToVisit, type Fill } from "./support/routes.js";

/**
 * SC 2.5.8 Target Size (Minimum), level AA, measured by a layout engine.
 *
 * `web.md` 13.4 is Binding, is met today by design — `.icon-button` is 31 by 31
 * with a 45px hit area — and carries "*Not checked mechanically*" with no
 * qualification. That was right while jsdom was the only tier. It is not right
 * now: a source read gets as far as `width: 15px` in the stylesheet and can
 * reason about row padding, and then stops, because whether two 24px circles
 * intersect on a row that has wrapped is a question only a browser can answer.
 * §17.2 item 7 already made this correction for the progress bar. Filing a rule
 * as review means the one tier built to catch it never gets asked.
 *
 * The success criterion has two branches and this measures both:
 *
 * 1. **Size.** 24 by 24 CSS pixels passes outright, and nothing else is asked.
 * 2. **Spacing**, for anything smaller: a 24px-diameter circle centered on the
 *    target must not intersect the circle of any other target — centers 24 CSS
 *    pixels apart or more.
 *
 * The second branch is why this cannot be a source read. The checkbox a row
 * carries is 15 by 15 by the stylesheet's own rule, so the whole question is
 * where the browser puts the next one, which depends on row height, padding,
 * the width of the column beside it and whether the row wrapped — none of which
 * jsdom computes.
 *
 * Both widths, because a phone is where rows wrap and where spacing fails.
 *
 * With the house ad on every page but the plan tab, because it is in the shell
 * under every page and its button is a target like any other. The tier has no
 * Stripe and would never be shown it, so the session is told to show it.
 */

const person = {
  email: `target-size-${Date.now()}@example.com`,
  password: "correct-horse-battery-staple-9",
  name: "Target Size",
};

const account = `Checking ${Date.now()}`;
const payee = "Corner Shop";
const TAG = "Sicily trip";

/**
 * Dated today, for the reason `budgets.spec.ts` gives about its spend: the
 * register opens on a default range around now, and a row hard-coded to a past
 * month is filed correctly and then simply not on the screen being measured.
 */
const today = todayIn(Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC");

/** The same sign-up the other two specs do, and for the reason they give. */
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

/**
 * One account and one entry, because an empty list has no rows and the rule is
 * about what a dense row does to the controls in it.
 */
async function seedOneRow(page: Page) {
  await page.goto("/accounts");
  // The header's, which is first: on an empty ledger the empty state offers
  // a second "New account", and a strict match fails once the list has loaded.
  await page.getByRole("button", { name: "New account" }).first().click();
  await page.getByLabel(/^Account name/).fill(account);
  await page.getByLabel(/^Account type/).selectOption("checking");
  await page.getByLabel(/^Currency or crypto asset/).selectOption("USD");
  await page.getByLabel(/^Opening date/).fill(today);
  await page.getByLabel(/^Opening balance/).fill("400.00");
  await page.getByRole("button", { name: "Create account" }).click();
  await expect(page.getByText(account, { exact: false }).first()).toBeVisible();

  await page.goto("/transactions");
  const dialog = page.getByRole("dialog");
  await page.getByRole("button", { name: "Add transaction" }).first().click();
  await expect(dialog).toBeVisible();
  await dialog.getByLabel(/^Date/).fill(today);
  await dialog.getByLabel(/^Payee/).fill(payee);
  await dialog
    .getByLabel(/^Amount/)
    .first()
    .fill("12.34");
  await dialog.getByRole("button", { name: "Commit transaction" }).click();
  await expect(dialog).toBeHidden();
  await expect(page.getByText(payee).first()).toBeVisible();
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

/**
 * Something for every detail page to show, and the ids that reach them.
 *
 * Through the API, because the forms are not what this measures: a category,
 * a template, an entry with tags and a link, and one with a staged copy, which
 * puts a pair in the duplicate review: only the entry is filed, so the copy is
 * offered its category. The pair has a payee of its own so the register check
 * below still counts the controls of the row `seedOneRow` made. Every report
 * kind comes from `savedReportViews`, the list the report tabs are drawn from.
 */
async function seedDetails(page: Page): Promise<Fill> {
  const accounts = (await (await page.request.get("/api/v1/accounts")).json()) as {
    id: string;
    name: string;
  }[];
  const accountId = accounts.find((one) => one.name === account)!.id;
  const category = await post(page, "/api/v1/categories", {
    name: `Groceries ${Date.now()}`,
    kind: "expense",
  });
  const template = await post(page, "/api/v1/transaction-templates", {
    name: `Weekly shop ${Date.now()}`,
    draft: { type: "withdrawal", payee, fromAccountId: accountId },
  });
  const pair = { type: "withdrawal", date: today, payee: "Corner Bakery", amount: "6.50" };
  await post(page, "/api/v1/transactions", {
    idempotencyKey: randomUUID(),
    draft: { ...pair, fromAccountId: accountId, categoryId: category.id },
  });
  const staged = await post(page, "/api/v1/staged-transactions", {
    idempotencyKey: randomUUID(),
    draft: { ...pair, fromAccountId: accountId },
  });
  await post(page, "/api/v1/transactions", {
    idempotencyKey: randomUUID(),
    draft: {
      ...pair,
      payee: "Trattoria Mondello",
      amount: "31.00",
      fromAccountId: accountId,
      tagNames: [TAG, "Work"],
      links: ["https://example.com/receipts/trattoria"],
    },
  });
  const tags = (await (await page.request.get("/api/v1/tags")).json()) as {
    items: { id: string; name: string }[];
  };
  const clientId = await connectedAgent(page, {
    ...pair,
    payee: "Agent’s Bakery",
    fromAccountId: accountId,
  });
  // One balance that was set, which leaves an adjusting entry behind it, and one
  // statement still being ticked.
  const agreed = await post(page, `/api/v1/accounts/${accountId}/stated-balances`, {
    date: today,
    balance: "250.00",
    idempotencyKey: randomUUID(),
  });
  const reconciling = await post(page, `/api/v1/accounts/${accountId}/reconciliations`, {
    statementDate: today,
    statementBalance: "240.00",
  });
  return {
    params: {
      accountId: [accountId],
      reconciliationId: [reconciling.id, agreed.id],
      categoryId: [category.id],
      clientId: [clientId],
      templateId: [template.id],
      id: [staged.id],
      tagId: [tags.items.find((tag) => tag.name === TAG)!.id],
      report: savedReportViews,
    },
    // The payee page reads its subject from the query, and without one it is
    // a register filtered to a payee called nothing. A statement is of one
    // account and asks for it until the address names one, and a report is at
    // its widest beside the year before.
    search: {
      "/payees/transactions": `?name=${encodeURIComponent(payee)}`,
      "/reports/:report": `?accounts=${accountId}&compare=1`,
    },
  };
}

/** A measured target: where the browser put it, and how to name it in a failure. */
type Target = {
  label: string;
  x: number;
  y: number;
  width: number;
  height: number;
  /** In a bar pinned to the window, which the page scrolls beneath. */
  pinned: boolean;
};

/**
 * Every target SC 2.5.8 is about, as the browser laid it out.
 *
 * The exclusions are the criterion's own, not convenience:
 *
 * - **Inline.** A target in a sentence or a block of text is excluded outright,
 *   because its size is the line's. Detected as a link whose parent is running
 *   text rather than a list item, a cell or a row of actions.
 * - **Not rendered.** Zero area, `display: none`, `visibility: hidden`. There is
 *   nothing to hit and nothing to measure.
 * - **An `<option>`.** The list a `<select>` opens is drawn by the browser, is
 *   not in the page's layout at all, and is the criterion's user-agent-control
 *   exception by definition.
 * - **A region that scrolls.** It takes focus so the arrow keys can move it, and
 *   nothing happens where it is pressed, so it is no target. Counted as one, a
 *   table one row tall was crowding whatever its own middle happened to be near.
 *
 * Nothing is excluded for being small, which is the whole point.
 */
async function targets(page: Page): Promise<Target[]> {
  return page.evaluate(() => {
    const interactive =
      'button, a[href], input:not([type="hidden"]), select, textarea, summary, [role="button"], [role="link"], [role="tab"], [role="switch"], [tabindex]:not([tabindex="-1"])';
    const out: Target[] = [];
    for (const element of Array.from(document.querySelectorAll(interactive))) {
      if (element.tagName === "OPTION" || element.getAttribute("role") === "region") continue;
      const style = getComputedStyle(element);
      if (style.display === "none" || style.visibility === "hidden") continue;
      const box = element.getBoundingClientRect();
      if (box.width === 0 || box.height === 0) continue;
      if (element.tagName === "A") {
        const parent = element.parentElement;
        const inRunningText =
          parent !== null && ["P", "SPAN", "SMALL", "LI", "LABEL"].includes(parent.tagName);
        // A link inside a sentence takes the sentence's line height whatever is
        // done to it, which is why the criterion exempts it. A link that is on
        // its own in a cell or a nav is not inline and is measured.
        if (inRunningText && parent.textContent !== element.textContent) continue;
      }
      const name =
        element.getAttribute("aria-label") ||
        (element.textContent || "").trim().slice(0, 40) ||
        element.getAttribute("name") ||
        element.getAttribute("type") ||
        "";
      out.push({
        label: `${element.tagName.toLowerCase()}${element.className ? `.${String(element.className).split(" ")[0]}` : ""}${name ? ` "${name}"` : ""}`,
        x: box.x + box.width / 2,
        y: box.y + box.height / 2,
        width: box.width,
        height: box.height,
        pinned: element.closest(".house-ad") !== null,
      });
    }
    return out;
  });
}

/**
 * The criterion applied: pass on size, else pass on spacing, else report.
 *
 * Rounded to a tenth of a pixel before comparing, because a browser lays out in
 * fractions and 23.999 is not a defect anybody can see or anybody authored.
 */
/**
 * The house ad's one target, found by its words, and held to the size branch
 * outright: it is a call to action on its own in a panel, with nothing near it
 * to be spaced from, so a pass on spacing would only mean it had shrunk.
 */
function houseAdCta(found: readonly Target[], where: string) {
  const cta = found.filter((target) => target.label.endsWith(`"Upgrade to ${PLAN_LABELS.plus}"`));
  expect(cta, `${where} carries the house ad's button`).toHaveLength(1);
  expect(cta[0]!.width, `${where}: the house ad's button is wide enough`).toBeGreaterThanOrEqual(
    24,
  );
  expect(cta[0]!.height, `${where}: the house ad's button is tall enough`).toBeGreaterThanOrEqual(
    24,
  );
}

/**
 * A row under the pinned ad is not beside its button: it is covered by it, and a
 * turn of the wheel uncovers it. Which row that is at the top of a page is an
 * accident of how tall the rows above it are, so the two are never measured
 * against each other. Everything else on the page still is.
 */
function failures(found: readonly Target[]): string[] {
  const small = found.filter((target) => target.width < 23.9 || target.height < 23.9);
  const reported: string[] = [];
  for (const target of small) {
    const crowded = found.find((other) => {
      if (other === target || other.pinned !== target.pinned) return false;
      const distance = Math.hypot(other.x - target.x, other.y - target.y);
      return distance < 23.9;
    });
    if (crowded) {
      reported.push(
        `${target.label} is ${target.width.toFixed(1)}x${target.height.toFixed(1)} and its 24px circle meets ${crowded.label}`,
      );
    }
  }
  return reported;
}

test.describe("every target in a browser", () => {
  /**
   * On every page the router serves, which this did not use to mean.
   *
   * The pages were `/transactions`, `/accounts` and `/settings`, by hand, so
   * the rule `web.md` 13.4 makes about every target was measured on three of
   * twenty-six pages and a crowded row anywhere else — a report's options, a
   * detail page's header, the duplicate review's two forms — was never asked
   * about. The population now comes from the route table, each parameter
   * filled by `seedDetails`, and a route nobody can fill fails `pagesToVisit`
   * rather than being skipped.
   */
  test("is 24 by 24, or spaced so its 24px circle meets no other", async ({ page }) => {
    test.setTimeout(300_000);
    await answerPlanStatus(page);
    await answerHouseAd(page);
    await signUp(page);
    await seedOneRow(page);
    const pages = pagesToVisit(await seedDetails(page));
    // Found what it was meant to find, because an unreadable route table is
    // an empty population and passes every claim made over it.
    expect(pages.length, "the route table was read").toBeGreaterThan(20);
    expect(pages.map((visit) => visit.pattern)).toContain("/settings/plan");

    for (const { pattern, url } of pages) {
      await page.goto(url);
      // The nav is the last thing to render on a cold route, and measuring
      // before it arrives measures a page that is still laying itself out.
      await expect(page.getByRole("navigation", { name: "Main navigation" })).toBeVisible();
      // And a detail page's body arrives after its own request, so a page
      // measured before that is its skeleton.
      await page.waitForLoadState("networkidle");

      const wide = await targets(page);
      // A selector that matched nothing would report every page perfectly
      // accessible. Each of these screens carries a nav, a heading row and at
      // least one form control.
      expect(wide.length, `${url} has targets to measure`).toBeGreaterThan(8);
      // And reached past the navigation into the page itself. A count alone is
      // satisfied by the sidebar, which every screen has and which is not what
      // this is about: the dense row is. The seeded entry is the one thing this
      // spec put on the screen, so its own controls are what proves the
      // selector got that far — three of them, the row checkbox, the payee link
      // and the row's action menu.
      if (pattern === "/transactions") {
        expect(
          wide.filter((target) => target.label.includes(payee)).length,
          "the seeded row's own controls were measured",
        ).toBeGreaterThan(2);
      }
      expect(failures(wide), `${url} at desktop width`).toEqual([]);
      const advertised = pattern !== "/settings/plan";
      if (advertised) houseAdCta(wide, `${url} at desktop width`);

      await page.setViewportSize({ width: 390, height: 844 });
      // Retried, because a resize is not laid out when `setViewportSize`
      // returns and the first read would measure the width that has gone.
      await expect(async () => {
        const narrow = await targets(page);
        expect(narrow.length, `${url} has targets to measure at 390px`).toBeGreaterThan(8);
        expect(failures(narrow), `${url} at 390px`).toEqual([]);
        if (advertised) houseAdCta(narrow, `${url} at 390px`);
      }).toPass();
      await page.setViewportSize({ width: 1280, height: 800 });

      if (pattern === "/import") await measureExportStates(page);
    }
    await measureImportStates(page);
  });

  /**
   * Size is not enough where targets touch. A row's icon buttons answer a press
   * 7px past their edge, and a menu opened from the row took that on: its items
   * were 31px tall and passed above, and the foot of each one pressed the next,
   * which under "Edit" is "Delete". Asked of the page at each pixel, because no
   * box says what is drawn over it.
   */
  test("in a menu answers for the whole of itself", async ({ page }) => {
    test.setTimeout(120_000);
    await signUp(page, `menus-${Date.now()}@example.com`);
    await seedOneRow(page);
    await seedDetails(page);

    for (const width of [1280, 390]) {
      await page.setViewportSize({ width, height: 844 });
      for (const url of ["/transactions", "/staged", "/templates", "/categories", "/accounts"]) {
        await page.goto(url);
        await page.waitForLoadState("networkidle");
        await page.locator("main .menu > summary").first().click();
        await expect(page.locator(".menu[open] .menu-popover")).toBeVisible();
        // Retried, because the menu is placed beside its row a frame after it
        // opens, and the first read can be of where it was before that.
        await expect(async () => {
          const items = await page.evaluate(() =>
            [...document.querySelectorAll(".menu[open] .menu-popover :is(button, a)")].map(
              (item) => {
                const box = item.getBoundingClientRect();
                const elsewhere: string[] = [];
                for (let y = Math.ceil(box.top); y < Math.floor(box.bottom); y += 1) {
                  const at = document
                    .elementFromPoint(box.left + box.width / 2, y)
                    ?.closest("button, a");
                  if (at !== item) {
                    elsewhere.push(
                      `${Math.round(box.bottom - y)}px up: ${at?.textContent ?? "nothing"}`,
                    );
                  }
                }
                return { name: item.textContent, height: box.height, elsewhere };
              },
            ),
          );
          expect(items.length, `${url} at ${width}px has a menu`).toBeGreaterThan(0);
          for (const { name, height, elsewhere } of items) {
            expect(elsewhere, `${url} at ${width}px: presses on "${name}" taken`).toEqual([]);
            expect(height, `${url} at ${width}px: "${name}"`).toBeGreaterThanOrEqual(24);
          }
        }).toPass({ timeout: 5000 });
      }
    }

    await page.goto("/templates");
    await page.locator("main .menu > summary").first().click();
    const edit = (await page
      .locator(".menu[open]")
      .getByRole("button", { name: /^Edit/ })
      .boundingBox())!;
    await page.mouse.click(edit.x + edit.width / 2, edit.y + edit.height - 1);
    await expect(page.getByRole("dialog", { name: /^Edit/ })).toBeVisible();
  });
});

/**
 * The export form's other half, which the page does not open on.
 *
 * `/import` loads on Everything, so the visit above measured the kinds
 * checklist and nothing else. Some accounts brings a checklist of accounts in
 * columns, a three-way radio row, a box under it and two date fields — the
 * densest arrangement of 15px controls on the page, which is where the spacing
 * branch is decided.
 */
async function measureExportStates(page: Page) {
  const form = page.getByRole("region", { name: "Export a Simple Balance file" });
  await form.getByRole("radio", { name: /Some accounts/ }).check();
  await form.getByRole("radio", { name: "In a date range" }).check();
  await expect(form.getByRole("checkbox", { name: new RegExp(account) })).toBeVisible();
  await expect(form.getByRole("checkbox", { name: "Include deleted transactions" })).toBeVisible();
  await expect(form.getByLabel("End date")).toBeVisible();
  for (const width of [1280, 390]) {
    await page.setViewportSize({ width, height: 844 });
    await expect(async () => {
      expect(failures(await targets(page)), `/import, Some accounts, at ${width}px`).toEqual([]);
    }).toPass();
  }
  await page.setViewportSize({ width: 1280, height: 800 });
}

/**
 * The Simple Balance file's import, in the states only a chosen file brings.
 *
 * The densest arrangements of small controls on the page are here: rows of
 * radios under each question, the checklist of accounts to arrive archived,
 * the links under "Still to decide", and the field a copy's name goes in —
 * and a row of radios is exactly what wraps at a phone's width. At the five
 * widths the reflow check uses, because the radios rewrap at each of them.
 */
async function measureImportStates(page: Page) {
  await visitImportStates(page, async (state) => {
    for (const width of [320, 390, 781, 1050, 1440]) {
      await page.setViewportSize({ width, height: 844 });
      // From the top, as every page in the walk above is measured. Choosing a
      // radio scrolls it into view, and below 780px that put a checkbox under
      // the sticky mobile header, whose button it then "met" — two targets a
      // person never sees in one place, since one is drawn over the other.
      await page.evaluate(() => window.scrollTo(0, 0));
      await expect(async () => {
        expect(failures(await targets(page)), `/import, ${state}, at ${width}px`).toEqual([]);
      }).toPass();
    }
    await page.setViewportSize({ width: 1280, height: 800 });
  });
}
