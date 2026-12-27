import { expect, test, type Page } from "@playwright/test";
import { demoLedgerMove } from "../../scripts/demo-ledger/rebase.mjs";
import type { Session } from "../../src/client/api.js";
import { MAX_FREE_ACCOUNTS } from "../../src/shared/domain.js";
import { todayIn } from "../../src/shared/recurrence-dates.js";
import { layOutAt } from "./support/page-width.js";

/**
 * What a small window can show, and what paper can.
 *
 * `reflow.spec.ts` asks that no page scrolls sideways, and every page passed it
 * while a phone's register showed payees with no amounts: a table scrolling in
 * its own box is the criterion's exception, so the figure somebody opened the
 * page for could be two swipes from the name it belongs to and nothing failed.
 * The same went for a menu taller than the window, a panel stuck over the rows
 * it is about, and a report printed as far as the window happened to be wide.
 * All of them are layout, which jsdom does not have.
 *
 * The books are the demo ledger, because an empty table and a table of one row
 * are the easy case: names of real lengths, five-figure sums, twelve periods
 * and a budget with every column are what overflow.
 */
const person = {
  email: `narrow-${Date.now()}@example.com`,
  password: "correct-horse-battery-staple-9",
  name: "Narrow Screens",
};

const today = todayIn(Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC");
const yearOfMonths = `preset=custom&start=${Number(today.slice(0, 4)) - 1}-01-01&end=${Number(today.slice(0, 4)) - 1}-12-31&bucket=month`;

let page: Page;
let checking: string;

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
  const moved = await page.request.post("/api/v1/ledger-file:move", {
    data: demoLedgerMove({ today }),
    headers: { Origin: new URL(page.url()).origin },
    timeout: 90_000,
  });
  expect(moved.status(), await moved.text()).toBeLessThan(300);
  const accounts = (await (await page.request.get("/api/v1/accounts")).json()) as {
    id: string;
    name: string;
  }[];
  checking = accounts.find((account) => account.name === "Everyday Checking")!.id;
});

test.afterAll(async () => {
  await page.context().close();
});

/** Opens a page at a size, and waits until what it shows is what it will show. */
async function open(url: string, width: number, height = 812) {
  await page.setViewportSize({ width, height });
  await page.goto(url);
  await page.waitForLoadState("networkidle");
  if (url.startsWith("/accounts/")) {
    await page.getByRole("button", { name: "Show register" }).click();
    await expect(page.getByRole("region", { name: "Register" })).toBeVisible();
  }
}

/**
 * Every page with a table on it, and how many tables each is known to have, so
 * a page that failed to load cannot pass by having none.
 */
const TABLES: readonly { url: () => string; atLeast: number }[] = [
  { url: () => "/transactions", atLeast: 1 },
  { url: () => "/staged?preset=all-time", atLeast: 1 },
  { url: () => "/templates", atLeast: 1 },
  { url: () => "/recurrences", atLeast: 1 },
  { url: () => "/categories", atLeast: 1 },
  { url: () => "/budgets", atLeast: 6 },
  { url: () => "/budgets/year", atLeast: 2 },
  { url: () => "/budgets/set-up", atLeast: 2 },
  { url: () => `/accounts/${checking}`, atLeast: 2 },
  { url: () => `/reports/net-worth?${yearOfMonths}`, atLeast: 2 },
  { url: () => `/reports/categories?${yearOfMonths}`, atLeast: 2 },
  { url: () => "/reports/trial-balance", atLeast: 1 },
];

/**
 * For each table: what cannot be seen beside the name of its row.
 *
 * As the page opens, with nothing swiped: the name, the first figure, and what
 * can be done to the row. Then every other figure, scrolled to by the least
 * that shows it, with the name still there. A cell under a pinned one is inside
 * the scroller and unreadable, so what counts is the room between the pinned
 * cells, and a pinned name so wide that no figure fits beside it fails this as
 * surely as one that scrolls away.
 */
async function hiddenFromTheirNames() {
  return page.evaluate(() => {
    const found: string[] = [];
    let tables = 0;
    const text = (node: Element) => node.textContent!.trim().replaceAll(/\s+/g, " ").slice(0, 40);
    /** Where a cell's own words are, rather than the padding around them. */
    const words = (node: Element) => {
      const range = document.createRange();
      range.selectNodeContents(node);
      return range.getBoundingClientRect();
    };
    const sameLine = (one: DOMRect, other: DOMRect) =>
      one.top < other.bottom && one.bottom > other.top;

    for (const wrap of document.querySelectorAll<HTMLElement>(".table-wrap")) {
      const rows = [...wrap.querySelectorAll("tbody tr")];
      if (rows.length === 0) continue;
      tables += 1;
      const box = wrap.getBoundingClientRect();
      const missing: string[] = [];
      for (const row of rows) {
        // A heading over some rows, or the line of words under one, which says
        // whose it is and holds no figure of its own.
        const label = row.querySelector('th[scope="row"]');
        if (!label) continue;
        const actions = row.querySelector(".row-actions");
        const buttons = actions?.childElementCount ? actions : null;
        const figures = [
          ...row.querySelectorAll(
            ".money, .row-amount, .report-table .align-right, .budget-year .align-right",
          ),
          // A year's months are put away on a phone until they are asked for.
        ].filter((figure) => figure.getClientRects().length > 0);
        /** What is between the scroller's edge, or the cell pinned at it, and the other one. */
        const room = (figure: Element) => {
          const at = words(figure);
          const start = label.getBoundingClientRect();
          const end = buttons?.getBoundingClientRect();
          return {
            at,
            from: sameLine(at, start) ? Math.max(box.left, start.right) : box.left,
            to: end && sameLine(at, end) ? Math.min(box.right, end.left) : box.right,
          };
        };
        const inside = (node: Element) => {
          const at = node.getBoundingClientRect();
          return at.left >= box.left - 1 && at.right <= box.right + 1;
        };
        const seen = (figure: Element) => {
          const { at, from, to } = room(figure);
          return at.left >= from - 1 && at.right <= to + 1;
        };

        wrap.scrollLeft = 0;
        if (!inside(label)) missing.push(`${text(label)} is off screen`);
        if (buttons && !inside(buttons)) missing.push(`${text(label)}: its actions are off screen`);
        if (figures[0] && !seen(figures[0])) {
          missing.push(`${text(label)}: ${text(figures[0])} takes a swipe`);
        }
        for (const figure of figures.slice(1)) {
          const { at, to } = room(figure);
          if (at.right > to) wrap.scrollLeft += Math.ceil(at.right - to);
          if (!inside(label) || !seen(figure)) {
            missing.push(`${text(label)}: ${text(figure)} is never beside it`);
          }
        }
      }
      wrap.scrollLeft = 0;
      if (missing.length > 0) {
        found.push(
          `${wrap.getAttribute("aria-label")}: ${missing.length}, the first “${missing[0]}”`,
        );
      }
    }
    return { found, tables };
  });
}

for (const width of [320, 375, 390, 640, 820]) {
  test(`at ${width}px every row's name, amount and actions are on screen together`, async () => {
    test.setTimeout(90_000);
    const hidden: string[] = [];
    for (const { url, atLeast } of TABLES) {
      await open(url(), width);
      if (width === 320) await layOutAt(page, width, 812);
      const { found, tables } = await hiddenFromTheirNames();
      expect(tables, `${url()} has its tables`).toBeGreaterThanOrEqual(atLeast);
      hidden.push(...found.map((one) => `${url()} — ${one}`));
    }
    expect(hidden).toEqual([]);
  });
}

/**
 * The cell keeps a figure on one line, and the question an amount can raise ran
 * on that line too: the column took the width of the sentence and its answers,
 * and every other row's amount went under the pinned buttons. At a desktop's
 * width, where the list is still columns.
 */
test("a question under an amount in the queue leaves every other amount on screen", async () => {
  await open("/staged?preset=all-time", 1280);
  await page
    .getByRole("button", { name: /edit the amount of/ })
    .first()
    .click();
  await page.keyboard.press("ControlOrMeta+a");
  await page.keyboard.type("1,234");
  await page.keyboard.press("Enter");
  await expect(page.getByRole("button", { name: "Use 1234.00" })).toBeVisible();
  const { found, tables } = await hiddenFromTheirNames();
  expect(tables).toBeGreaterThanOrEqual(1);
  expect(found).toEqual([]);
  await page.keyboard.press("Escape");
});

/**
 * What can be done to a row is held at the right over the figures beside it, and
 * "$300.00" cut clean at its edge read as "$30". Where nothing is under it there
 * is nothing to mark.
 */
test("the pinned actions cast an edge over a figure they cut, and only then", async () => {
  for (const [width, covers] of [
    [1024, true],
    [1440, false],
  ] as const) {
    await open("/budgets", width);
    const dollars = page
      .locator(".panel", { has: page.getByRole("heading", { level: 2, name: /, USD/ }) })
      .first();
    const table = dollars.locator(".table-wrap", { hasText: "Remaining" }).last();
    const edge = () =>
      table.evaluate((frame) => ({
        hidden: frame.scrollWidth - frame.clientWidth - frame.scrollLeft > 1,
        shadow: getComputedStyle(frame.querySelector("tbody .row-actions")!, "::before").opacity,
      }));
    expect(await edge()).toEqual({ hidden: covers, shadow: covers ? "1" : "0" });
    await table.evaluate((frame) => frame.scrollTo({ left: frame.scrollWidth }));
    await expect.poll(edge).toEqual({ hidden: false, shadow: "0" });
  }
});

/**
 * The list is laid out with flex over the table's own markup, and a browser is
 * free to stop calling it a table when `display` says it is not one: every
 * engine has, at some point. So this asks the browser's accessibility tree
 * rather than the markup.
 */
/** Wider than the application's own font by about a sixth, as CI's is. */
const inVerdana = () =>
  page.addStyleTag({
    content: "*, *::before, *::after { font-family: Verdana, sans-serif !important; }",
  });

test("a chart's dates and amounts stand apart at every phone width", async () => {
  for (const report of ["net-worth", "income-expense"]) {
    for (const font of ["its own", "Verdana"]) {
      await open(`/reports/${report}?${yearOfMonths}`, 320);
      if (font === "Verdana") await inVerdana();
      for (let width = 320; width <= 480; width += 10) {
        await page.setViewportSize({ width, height: 812 });
        await expect
          .poll(
            () =>
              page.evaluate(() => {
                const words = (node: Element) => {
                  const range = document.createRange();
                  range.selectNodeContents(node);
                  return range.getBoundingClientRect();
                };
                const touching = (selector: string, from: "left" | "top", to: "right" | "bottom") =>
                  [...document.querySelectorAll(selector)].flatMap((axis) => {
                    const labels = [...axis.querySelectorAll("span:not(.chart-axis-sizer)")].sort(
                      (one, other) => words(one)[from] - words(other)[from],
                    );
                    return labels
                      .slice(1)
                      .filter((label, at) => words(label)[from] < words(labels[at]!)[to] + 1)
                      .map((label) => label.textContent);
                  });
                return [
                  ...touching(".chart-axis-x", "left", "right"),
                  ...touching(".chart-axis-y", "top", "bottom"),
                ];
              }),
            { message: `${report} at ${width}px in ${font} font`, timeout: 2_000 },
          )
          .toEqual([]);
      }
    }
  }
});

test("an import's columns keep to themselves, and each row says whether it is ready", async () => {
  test.setTimeout(60_000);
  const csv = [
    "Date,Description,Amount,Category",
    "2026-01-10,Corner Market and Household Supplies,-10.25,Groceries",
    "not-a-date,Broken row,4.00,Groceries",
  ].join("\n");
  for (const width of [1051, 1100, 1280, 1440]) {
    await open("/import", width, 900);
    await page
      .locator('input[type="file"]')
      .first()
      .setInputFiles({ name: "bank.csv", mimeType: "text/csv", buffer: Buffer.from(csv) });
    const account = page.getByRole("combobox", { name: "Account", exact: true });
    await account.selectOption(checking);
    await page.getByRole("button", { name: /Dry run/ }).click();
    await expect(page.getByText("Needs attention", { exact: true })).toBeVisible();
    await inVerdana();
    const seen = await page.locator(".preview-table-wrap").evaluate((wrap) => {
      const pickers = [...document.querySelectorAll<HTMLSelectElement>("main select")].map(
        (select) => ({
          name: select.labels?.[0]?.textContent,
          box: select.getBoundingClientRect(),
        }),
      );
      const status = [...wrap.querySelectorAll("thead th")].find(
        (heading) => heading.textContent === "Status",
      )!;
      return {
        over: pickers.flatMap((one) =>
          pickers
            .filter(
              ({ box }) =>
                Math.abs(box.top - one.box.top) < 4 &&
                box.left > one.box.left &&
                box.left < one.box.right - 1,
            )
            .map((other) => `${one.name} is over ${other.name}`),
        ),
        statusPast: status.getBoundingClientRect().right - wrap.getBoundingClientRect().right,
      };
    });
    expect(seen.over, `at ${width}px`).toEqual([]);
    expect(seen.statusPast, `the status is past the edge at ${width}px`).toBeLessThanOrEqual(1);
  }
});

/** The sides of the words in each of these, rather than of the boxes around them. */
const sidesOf = (selectors: readonly string[]) =>
  page.evaluate(
    (each) =>
      each.map((selector) => {
        const range = document.createRange();
        range.selectNodeContents(document.querySelector(selector)!);
        const { left, right } = range.getBoundingClientRect();
        return { left: Math.round(left), right: Math.round(right) };
      }),
    selectors,
  );

test("a stacked row starts under its headings, and its cells have no columns' padding", async () => {
  await open("/transactions", 390);
  const row = ".table-card tbody tr";
  const [heading, date, account] = await sidesOf([
    ".table-card th:nth-child(2) .sort-header",
    `${row} > td:nth-child(2)`,
    `${row} > td:nth-child(4)`,
  ]);
  expect([date!.left, account!.left]).toEqual([heading!.left, heading!.left]);
  const padded = await page
    .locator(`${row}:first-child > :is(td, th):not(.checkbox-cell, .row-actions)`)
    .evaluateAll((cells) => cells.map((cell) => getComputedStyle(cell).paddingInline));
  expect([...new Set(padded)]).toEqual(["0px"]);
});

test("a table with no boxes and no buttons ends where the line under it does", async () => {
  const { items } = (await (
    await page.request.get(`/api/v1/accounts/${checking}/reconciliations?page=1&limit=10`)
  ).json()) as { items: { id: string; kind: string }[] };
  const statement = items.find(({ kind }) => kind === "statement")!;
  await page.setViewportSize({ width: 1280, height: 812 });
  await page.goto(`/accounts/${checking}/reconcile/${statement.id}`);
  await expect(page.locator(".table-card .pagination-summary")).toBeVisible();
  const [first, summary] = await sidesOf([
    ".table-card tbody tr > :first-child",
    ".table-card .pagination-summary",
  ]);
  expect(first!.left).toBe(summary!.left);
  const { right, padding } = await page.locator(".table-card .pagination").evaluate((line) => ({
    right: Math.round(line.getBoundingClientRect().right),
    padding: Number.parseFloat(getComputedStyle(line).paddingRight),
  }));
  const [amount] = await sidesOf([".table-card tbody tr > :last-child"]);
  expect(amount!.right).toBe(right - padding);
});

test("a stacked list is still a table to a screen reader", async () => {
  await open("/transactions", 375);
  const session = await page.context().newCDPSession(page);
  const { nodes } = (await session.send("Accessibility.getFullAXTree")) as {
    nodes: { role?: { value: string }; ignored: boolean; name?: { value: string } }[];
  };
  const count = (role: string) =>
    nodes.filter((node) => !node.ignored && node.role?.value === role).length;
  const rows = await page.locator(".data-table tbody tr").count();
  expect(count("table")).toBe(1);
  expect(count("row")).toBe(rows + 1);
  expect(count("columnheader")).toBe(7);
  expect(count("rowheader")).toBe(rows);
  expect(count("cell") + count("gridcell")).toBe(rows * 6);
});

test("the menu scrolls to its last link where it is taller than the window", async () => {
  for (const { width, height, drawer } of [
    { width: 667, height: 375, drawer: true },
    { width: 1280, height: 560, drawer: false },
  ]) {
    await open("/", width, height);
    if (drawer) await page.getByRole("button", { name: "Open navigation" }).click();
    const menu = page.locator("#app-navigation");
    const signOut = menu.getByRole("button", { name: "Sign out" });
    await expect(signOut, "the menu is taller than this window").not.toBeInViewport();
    await menu.hover({ position: { x: 40, y: 40 } });
    await page.mouse.wheel(0, 2000);
    await expect(signOut).toBeInViewport({ ratio: 1 });
    await expect(menu.getByRole("link", { name: "Settings" })).toBeInViewport({ ratio: 1 });
    // The page behind stays where it was.
    expect(await page.evaluate(() => window.scrollY)).toBe(0);
  }
});

/** The signed-in session, as a deployment that sells plans answers a free account. */
async function answerFreePlan() {
  await page.route(
    (url) => url.pathname === "/api/v1/session",
    async (route) => {
      const response = await route.fetch();
      const body = (await response.json()) as Session;
      const entitlement = {
        billing: true,
        plan: "free",
        accountLimit: MAX_FREE_ACCOUNTS,
        source: "free",
      };
      await route.fulfill({
        response,
        json: { ...body, plan: { ...body.plan, entitlement, accountsUsed: MAX_FREE_ACCOUNTS } },
      });
    },
  );
}

/**
 * The sentence under a disabled button set the button's width, and on a phone
 * the height of the button beside it. Compared with the same button enabled, so
 * no width is written down here.
 */
test("a button that says why it is disabled keeps its size, and so does the one beside it", async () => {
  const size = async (name: string) => {
    const button = page.getByRole("button", { name, exact: true }).first();
    await expect(button).toBeVisible();
    return (await button.boundingBox())!;
  };
  await page.setViewportSize({ width: 1280, height: 860 });
  await page.goto("/accounts");
  const newAccount = await size("New account");
  await page.goto("/transactions");
  const add = await size("Add transaction");
  await answerFreePlan();
  await page.goto("/accounts");
  await expect(page.getByRole("button", { name: "New account" }).first()).toBeDisabled();
  const reason = page.locator(".page-heading .button-reason");
  await expect(reason).toContainText("places on the free plan are in use");
  expect((await size("New account")).width).toBeCloseTo(newAccount.width, 0);

  // Every account frozen, which is what disables Add transaction.
  await page.route(
    (url) => url.pathname === "/api/v1/accounts",
    async (route) => {
      const response = await route.fetch();
      const accounts = (await response.json()) as object[];
      await route.fulfill({
        response,
        json: accounts.map((account) => ({ ...account, frozen: true })),
      });
    },
  );
  await page.goto("/transactions");
  await expect(page.getByRole("button", { name: "Add transaction" })).toBeDisabled();
  await expect(page.locator(".page-heading .button-reason")).toBeVisible();
  const frozen = await size("Add transaction");
  expect(frozen.width).toBeCloseTo(add.width, 0);
  // On the edge the enabled one is on, not in from it by half its sentence.
  expect(frozen.x).toBeCloseTo(add.x, 0);
  for (const width of [1280, 375]) {
    await page.setViewportSize({ width, height: 860 });
    const [beside, disabled] = [await size("Export CSV"), await size("Add transaction")];
    expect(beside.y, `at ${width}px the two are on one line`).toBeCloseTo(disabled.y, 0);
    expect(beside.height, `at ${width}px they are one height`).toBeCloseTo(disabled.height, 0);
  }
  await page.unrouteAll({ behavior: "wait" });
});

test("closing a dialog a row's menu opened puts focus back on that row's menu", async () => {
  for (const { url, item } of [
    { url: "/templates", item: "Edit" },
    { url: "/recurrences", item: "Edit" },
    { url: "/accounts", item: "Edit" },
    { url: "/transactions", item: "Save as template" },
  ]) {
    await open(url, 1280, 860);
    const trigger = page.locator("#main .menu > summary").first();
    await trigger.focus();
    await page.keyboard.press("Enter");
    await page.locator("details[open]").getByRole("button", { name: item }).focus();
    await page.keyboard.press("Enter");
    await expect(page.locator("dialog[open]")).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(page.locator("dialog[open]")).toHaveCount(0);
    await expect(trigger, `${url}: focus is on the menu that opened the dialog`).toBeFocused();
  }
});

test("a row's menu opens inside a phone's window", async () => {
  for (const width of [320, 375, 414]) {
    for (const url of ["/categories", "/accounts", "/transactions"]) {
      await open(url, width);
      const trigger = page.locator("#main .menu > summary").first();
      await trigger.click();
      // Expanded is what the menu says once it has been given its place.
      await expect(trigger).toHaveAttribute("aria-expanded", "true");
      const popover = page.locator("details[open] .menu-popover");
      const box = (await popover.boundingBox())!;
      expect(box.x, `${url} at ${width}px starts on screen`).toBeGreaterThanOrEqual(0);
      expect(box.x + box.width, `${url} at ${width}px ends on screen`).toBeLessThanOrEqual(width);
      await page.keyboard.press("Escape");
    }
  }
});

test("a row's menu ends where its button does, whatever a scrollbar takes", async () => {
  for (const url of ["/categories", "/accounts", "/transactions"]) {
    await open(url, 1280, 860);
    const trigger = page.locator("#main .menu > summary").first();
    await trigger.click();
    await expect(trigger).toHaveAttribute("aria-expanded", "true");
    const button = (await trigger.boundingBox())!;
    const box = (await page.locator("details[open] .menu-popover").boundingBox())!;
    expect(box.x + box.width, url).toBeCloseTo(button.x + button.width, 0);
    await page.keyboard.press("Escape");
  }
});

/**
 * The cell a menu opens from is pinned on a table that scrolls, and a pinned
 * cell is a layer: the ones in the rows below came later and painted over the
 * menu. Asked by hit-testing, which answers what is on top.
 */
test("a menu opened from a pinned cell is over the rows below it", async () => {
  await open(`/reports/categories?${yearOfMonths}`, 375);
  const trigger = page.locator(".report-table .menu > summary").first();
  await trigger.click();
  const item = page.locator("details[open] .menu-popover button").last();
  await expect(item).toBeVisible();
  const onTop = await item.evaluate((button) => {
    const box = button.getBoundingClientRect();
    return [0.1, 0.5, 0.9].map((part) =>
      button.contains(
        document.elementFromPoint(box.left + box.width * part, box.top + box.height / 2),
      ),
    );
  });
  expect(onTop).toEqual([true, true, true]);
  await page.keyboard.press("Escape");
});

test("the merge panel clears the phone's header and never hides what has focus", async () => {
  test.setTimeout(60_000);
  for (const url of ["/categories", "/payees"]) {
    for (const { width, height } of [
      { width: 375, height: 667 },
      { width: 667, height: 375 },
      { width: 1280, height: 700 },
    ]) {
      await open(url, width, height);
      const boxes = page.locator(".record-list-card input[type=checkbox]");
      await boxes.nth(0).check();
      await boxes.nth(1).check();
      const panel = page.locator(".merge-panel");
      await expect(panel).toBeVisible();
      await boxes.nth(14).focus();
      const at = `${url} at ${width}x${height}`;
      const layout = await page.evaluate(() => {
        const box = document.querySelector(".merge-panel")!.getBoundingClientRect();
        const header = document.querySelector(".mobile-header")!;
        const shown = getComputedStyle(header).display !== "none";
        return {
          top: box.top,
          bottom: box.bottom,
          height: box.height,
          header: shown ? header.getBoundingClientRect().bottom : 0,
        };
      });
      if (layout.bottom > layout.header) {
        expect(layout.top, `${at}: the panel is below the header`).toBeGreaterThanOrEqual(
          layout.header,
        );
        expect(layout.height, `${at}: most of the window is still the list`).toBeLessThan(
          height * 0.3,
        );
      }
      const covered: string[] = [];
      for (let step = 0; step < 24; step += 1) {
        await page.keyboard.press("Shift+Tab");
        const under = await page.evaluate(() => {
          const active = document.activeElement!;
          const box = active.getBoundingClientRect();
          return [".merge-panel", ".mobile-header"].filter((selector) => {
            const over = document.querySelector(selector);
            if (!over || over.contains(active)) return false;
            const cover = over.getBoundingClientRect();
            return cover.height > 0 && box.top < cover.bottom && box.bottom > cover.top;
          });
        });
        covered.push(
          ...under.map((selector) => `${at}: focus ${step + 1} back is under ${selector}`),
        );
      }
      expect(covered).toEqual([]);
    }
  }
  // And the padding goes with the panel.
  await page.getByRole("button", { name: "Clear selection" }).click();
  expect(await page.evaluate(() => document.documentElement.style.scrollPaddingTop)).toBe("");
});

test("a report prints whole, on its side, without the navigation", async () => {
  await open(`/reports/categories?${yearOfMonths}`, 1280, 860);
  const pdf = await page.pdf({ preferCSSPageSize: true });
  const [, wide, tall] = /\/MediaBox\s*\[\s*0\s+0\s+([\d.]+)\s+([\d.]+)/.exec(
    pdf.toString("latin1"),
  )!;
  expect(Number(wide), "a sheet on its side").toBeGreaterThan(Number(tall));

  // A US Letter sheet on its side less a centimeter at each edge, the narrower
  // of the two common papers: 11in x 96 - 2 x 38px.
  await page.setViewportSize({ width: 980, height: 740 });
  await page.emulateMedia({ media: "print" });
  const paper = await page.evaluate(() => {
    const edge = document.documentElement.clientWidth;
    const shown = (selector: string) =>
      [...document.querySelectorAll(selector)].some((node) => node.getClientRects().length > 0);
    return {
      cut: [...document.querySelectorAll<HTMLElement>(".table-wrap")]
        .filter((wrap) => getComputedStyle(wrap).overflowX !== "visible")
        .map((wrap) => wrap.getAttribute("aria-label")),
      past: [...document.querySelectorAll(".report-table td, .report-table th")]
        .filter((cell) => cell.getBoundingClientRect().right > edge)
        .map((cell) => cell.textContent),
      columns: document.querySelectorAll(".report-table thead tr:first-child th").length,
      navigation: shown(".sidebar"),
      buttons: shown(".row-actions"),
      totals: getComputedStyle(document.querySelector(".report-table tfoot")!).display,
    };
  });
  await page.emulateMedia({ media: null });
  expect(paper.columns, "twelve months were asked for").toBeGreaterThan(12);
  expect(paper.cut, "scrollers that would cut a table off").toEqual([]);
  expect(paper.past, "cells past the edge of the sheet").toEqual([]);
  expect(paper.navigation).toBe(false);
  expect(paper.buttons).toBe(false);
  // Not `table-footer-group`, which prints the grand total under every page.
  expect(paper.totals).toBe("table-row-group");
});

/**
 * A browser repeats a table's headings at the top of each sheet and leaves out
 * a button that was in one, so the second sheet began with an empty band.
 */
test("a sorted table's headings are words on paper and not buttons", async () => {
  await open("/budgets", 980, 740);
  await page.emulateMedia({ media: "print" });
  const headings = await page
    .locator(".data-table .sort-header")
    .evaluateAll((all) => all.map((one) => getComputedStyle(one).display));
  await page.emulateMedia({ media: null });
  expect(headings.length).toBeGreaterThan(6);
  expect(new Set(headings)).toEqual(new Set(["contents"]));
});
