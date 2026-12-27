import {
  expect,
  test,
  type Browser,
  type BrowserContextOptions,
  type Page,
} from "@playwright/test";
import { randomUUID } from "node:crypto";
import { demoLedgerMove } from "../../scripts/demo-ledger/rebase.mjs";
import { todayIn } from "../../src/shared/recurrence-dates.js";
import { sidewaysBy } from "./support/page-width.js";

/**
 * What the stylesheet does with the values people have and the ways they look
 * at them: a name with nowhere to break, a balance of twenty-six digits, a
 * finger, a sheet of paper, a system that replaces every color, and a browser
 * whose dates run right to left.
 *
 * All of it is layout or paint, which jsdom has neither of, and none of it
 * shows in the ledger most tests make, whose names are short and whose locale
 * is English.
 */
const person = {
  email: `stylesheet-${Date.now()}@example.com`,
  password: "correct-horse-battery-staple-9",
  name: "Style Sheet",
};

const today = todayIn(Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC");
const UNBROKEN = "Unbroken".repeat(20);

let page: Page;
let state: BrowserContextOptions["storageState"];

async function post(path: string, data: unknown) {
  const response = await page.request.post(path, {
    data,
    headers: { Origin: new URL(page.url()).origin },
    timeout: 90_000,
  });
  expect(response.status(), await response.text()).toBeLessThan(300);
  return (await response.json()) as { id: string; version: number };
}

test.beforeAll(async ({ browser }) => {
  test.setTimeout(150_000);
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
  await post("/api/v1/ledger-file:move", demoLedgerMove({ today }));

  const accounts = (await (await page.request.get("/api/v1/accounts")).json()) as {
    id: string;
    name: string;
  }[];
  const fromAccountId = accounts.find((account) => account.name === "Everyday Checking")!.id;
  const draft = { type: "withdrawal", date: today, amount: "1234.50", fromAccountId };
  await post("/api/v1/transactions", {
    idempotencyKey: randomUUID(),
    draft: { ...draft, payee: UNBROKEN, description: UNBROKEN },
  });
  await post("/api/v1/staged-transactions", {
    idempotencyKey: randomUUID(),
    draft: { ...draft, payee: `${UNBROKEN.slice(0, -1)}!`, description: UNBROKEN },
  });
  const gone = await post("/api/v1/transactions", {
    idempotencyKey: randomUUID(),
    draft: { ...draft, payee: "Struck Out", amount: "7.77" },
  });
  await post(`/api/v1/transactions/${gone.id}/deleted`, {
    deleted: true,
    expectedVersion: gone.version,
  });
  state = await page.context().storageState();
});

test.afterAll(async () => {
  await page.context().close();
});

/** Opens a page at a size, once what it reads has arrived. */
async function open(on: Page, url: string, width: number, height = 844) {
  await on.setViewportSize({ width, height });
  await on.goto(url);
  await on.waitForLoadState("networkidle");
  await expect(on.locator(".skeleton")).toHaveCount(0);
}

/** The same person in a browser of another kind. */
async function another(browser: Browser, options: BrowserContextOptions) {
  return (await browser.newContext({ storageState: state, ...options })).newPage();
}

/** How many lines each match's text is on. */
const linesOf = (on: Page, selector: string) =>
  on.locator(selector).evaluateAll((all) =>
    all
      .filter((element) => element.getClientRects().length > 0)
      .map((element) => {
        const range = document.createRange();
        range.selectNodeContents(element);
        const tops = [...range.getClientRects()]
          .filter((box) => box.width > 0)
          .map((box) => Math.round(box.top));
        // Two sizes of text on one line have two tops, so a line is a step down
        // of more than half of one.
        const lines = [...new Set(tops)]
          .sort((a, b) => a - b)
          .filter((top, at, sorted) => at === 0 || top - sorted[at - 1]! > 7);
        return { text: element.textContent!.trim(), lines: lines.length };
      }),
  );

test("a name with nowhere to break moves nothing off the page", async () => {
  for (const url of ["/transactions", "/staged", "/payees", "/activity"]) {
    for (const width of [390, 1440]) {
      await open(page, url, width);
      await expect(page.getByText(UNBROKEN.slice(0, 60)).first()).toBeVisible();
      // A register scrolls in its own box, so a page that fits says nothing
      // about the amounts: these are the figures past that box's edge.
      const amounts = await page.evaluate(
        () =>
          [...document.querySelectorAll("tbody td.money, tbody td .money")].filter(
            (cell) =>
              cell.getClientRects().length > 0 &&
              cell.getBoundingClientRect().right >
                cell.closest(".table-wrap")!.getBoundingClientRect().right + 1,
          ).length,
      );
      const over = { page: await sidewaysBy(page), amounts };
      expect(over, `${url} at ${width}px`).toEqual({ page: 0, amounts: 0 });
    }
  }
});

test("the queue's payees keep a readable width, and each value a finger's", async () => {
  // Between these two the table is a table and has the sidebar beside it.
  for (const width of [1051, 1180]) {
    await open(page, "/staged?preset=all-time", width);
    // Without the long name this ledger was given, which holds the column open
    // for every other one in it.
    await page
      .locator("tbody tr", { hasText: UNBROKEN.slice(0, 60) })
      .evaluateAll((rows) => rows.forEach((row) => row.remove()));
    const { names, small } = await page.evaluate(() => ({
      names: [...document.querySelectorAll('tbody th[scope="row"]')].map(
        (cell) => cell.getBoundingClientRect().width,
      ),
      small: [...document.querySelectorAll("tbody .inline-edit")]
        .map((button) => ({ text: button.textContent, box: button.getBoundingClientRect() }))
        .filter(({ box }) => box.width < 24 || box.height < 24)
        .map(({ text, box }) => `${text} ${box.width}x${box.height}`),
    }));
    expect(names.length).toBeGreaterThan(5);
    expect(Math.min(...names), `payees at ${width}px`).toBeGreaterThanOrEqual(150);
    expect(small, `values too small to press at ${width}px`).toEqual([]);
  }
});

test("a balance breaks between its groups of digits and nowhere else", async () => {
  const account = await post("/api/v1/accounts", {
    name: "Enormous",
    type: "other_asset",
    currency: "USD",
    openingDate: today,
    openingBalance: "10987654321098765432109876.54",
  });
  for (const [url, width] of [
    ["/", 768],
    ["/accounts", 768],
    ["/accounts", 390],
  ] as const) {
    await open(page, url, width);
    const breaks = await page.evaluate(() => {
      const found: string[] = [];
      const walk = document.createTreeWalker(document.querySelector("main")!, NodeFilter.SHOW_TEXT);
      const characters: { value: string; top: number; block: Element }[] = [];
      while (walk.nextNode()) {
        const node = walk.currentNode as Text;
        const block = node.parentElement!.closest("strong, h2, p, div, span")!;
        for (let at = 0; at < node.data.length; at += 1) {
          const range = document.createRange();
          range.setStart(node, at);
          range.setEnd(node, at + 1);
          const box = range.getClientRects()[0];
          if (box) characters.push({ value: node.data[at]!, top: Math.round(box.top), block });
        }
      }
      for (let at = 1; at < characters.length; at += 1) {
        const [before, after] = [characters[at - 1]!, characters[at]!];
        if (before.block !== after.block || after.top - before.top < 8) continue;
        // The decimal point too: cents on a line of their own are a second number.
        if (/[\d.]/.test(after.value)) found.push(`${before.value}|${after.value}`);
      }
      return found;
    });
    // Broken somewhere, or there was no long figure to break.
    expect(breaks.length, `${url} at ${width}px holds a figure on two lines`).toBeGreaterThan(0);
    expect(
      breaks.filter((pair) => !/^[, ]/.test(pair)),
      `${url} at ${width}px`,
    ).toEqual([]);
  }
  const removed = await page.request.delete(`/api/v1/accounts/${account.id}`, {
    data: { expectedVersion: account.version },
    headers: { Origin: new URL(page.url()).origin },
  });
  expect(removed.status(), await removed.text()).toBeLessThan(300);
});

test("a period's name is not squeezed by the sentence beside it", async () => {
  for (const width of [640, 900, 1280, 1440]) {
    await open(page, "/budgets", width);
    const headings = (await linesOf(page, ".panel-header :is(h2, h3)")).filter(({ text }) =>
      /, (?:USD|EUR)/.test(text),
    );
    expect(headings.length, `${width}px has its periods`).toBeGreaterThan(1);
    expect(
      headings.filter(({ lines }) => lines > 1),
      `${width}px`,
    ).toEqual([]);
  }
});

test("a page's buttons end at its edge beside a menu, and share a phone's width", async () => {
  await open(page, "/budgets", 820);
  const actions = page.locator(".page-heading > .page-actions");
  const ends = await actions.evaluate((element) => {
    const lines = new Map<number, number>();
    for (const button of element.querySelectorAll(".button")) {
      const box = button.getBoundingClientRect();
      lines.set(box.top, Math.max(lines.get(box.top) ?? 0, Math.round(box.right)));
    }
    return { lines: [...lines.values()], edge: Math.round(element.getBoundingClientRect().right) };
  });
  expect(ends.lines).toEqual([ends.edge, ends.edge]);

  await open(page, "/accounts", 390);
  await page.getByRole("link", { name: /Everyday Checking/ }).click();
  await expect(actions.getByRole("link", { name: "Reconcile account" })).toBeVisible();
  const widths = await actions
    .locator(".button")
    .evaluateAll((all) => all.map((button) => Math.round(button.getBoundingClientRect().width)));
  expect(widths).toHaveLength(2);
  expect(widths[0]).toBe(widths[1]);
});

test("a stacked list draws no rule for a column it has not pinned", async () => {
  await open(page, "/recurrences", 820);
  await expect(page.getByRole("columnheader", { name: "Name" })).toHaveCSS("box-shadow", "none");
});

test("the first account's heading stands clear of the line over it", async () => {
  await open(page, "/", 1280);
  const gap = await page
    .locator(".account-mini-heading")
    .first()
    .evaluate(
      (heading) =>
        heading.getBoundingClientRect().top -
        heading.closest(".panel")!.querySelector(".panel-header")!.getBoundingClientRect().bottom,
    );
  expect(gap).toBeGreaterThanOrEqual(10);
});

test("a sentence held in a budget table starts with the names and ends in the frame", async () => {
  for (const [url, held] of [
    ["/budgets", ".row-words p"],
    ["/budgets/year", ".budget-year-section span"],
  ] as const) {
    for (const width of [790, 820, 1040, 1280]) {
      await open(page, url, width);
      const astray = await page.locator(`.table-wrap ${held}`).evaluateAll((all) => {
        const around = (element: Element) => {
          const range = document.createRange();
          range.selectNodeContents(element);
          return range.getBoundingClientRect();
        };
        return all.flatMap((element) => {
          const frame = element.closest(".table-wrap")!;
          const words = around(element);
          const name = around(frame.querySelector('tbody th[scope="row"]')!);
          return words.right > frame.getBoundingClientRect().right ||
            Math.abs(words.left - name.left) > 1
            ? [element.textContent]
            : [];
        });
      });
      expect(astray, `${url} at ${width}px`).toEqual([]);
    }
  }
});

test("a category is set in under its group beside a menu as it is on a wide screen", async () => {
  await open(page, "/budgets/year", 820);
  const [group, under] = await page
    .locator(".budget-year tbody:has(.budget-year-under)")
    .first()
    .evaluate((body) =>
      ["tr:has(+ .budget-year-under)", ".budget-year-under"].map((row) => {
        const range = document.createRange();
        range.selectNodeContents(body.querySelector(`${row} > th`)!);
        return range.getBoundingClientRect().left;
      }),
    );
  expect(under! - group!).toBeGreaterThanOrEqual(12);
});

test("a cell given a line of its own is not held to a column's width", async () => {
  for (const width of [390, 820]) {
    await open(page, "/categories", width);
    const cut = await page
      .getByRole("combobox", { name: /^How .+ is budgeted$/ })
      .evaluateAll((selects) =>
        (selects as HTMLSelectElement[]).flatMap((select) => {
          const style = getComputedStyle(select);
          const pen = document.createElement("canvas").getContext("2d")!;
          pen.font = `${style.fontWeight} ${style.fontSize} ${style.fontFamily}`;
          const words = select.selectedOptions[0]!.textContent;
          const room =
            select.clientWidth -
            Number.parseFloat(style.paddingLeft) -
            Number.parseFloat(style.paddingRight);
          // `clientWidth` is a whole number of pixels and the words are not.
          return pen.measureText(words).width > room + 1 ? [words] : [];
        }),
      );
    expect(cut, `${width}px`).toEqual([]);
  }
});

test("a row's buttons and its menu stand on one line", async () => {
  for (const url of ["/transactions", "/staged"]) {
    for (const width of [390, 1280]) {
      await open(page, url, width);
      const middles = await page
        .locator("tbody .row-actions:has(summary):has(> button)")
        .first()
        .locator("xpath=.//button[not(ancestor::details)] | .//summary")
        .evaluateAll((all) =>
          all.map((one) => {
            const { top, height } = one.getBoundingClientRect();
            return top + height / 2;
          }),
        );
      expect(middles.length).toBeGreaterThan(1);
      expect(Math.max(...middles) - Math.min(...middles), `${url} at ${width}px`).toBeLessThan(1);
    }
  }
});

test("a printed year's badges are no larger than the names they are beside", async () => {
  await open(page, "/budgets/year", 1280);
  await page.emulateMedia({ media: "print" });
  const sizes = await page
    .locator('.budget-year th[scope="row"]:has(.badge)')
    .first()
    .evaluate((name) =>
      [name, name.querySelector(".badge")!].map((one) =>
        Number.parseFloat(getComputedStyle(one).fontSize),
      ),
    );
  await page.emulateMedia({ media: null });
  expect(sizes[1]!).toBeLessThanOrEqual(sizes[0]!);
});

test("setting budgets shows the amount without a swipe wherever the rows are a table", async () => {
  for (const width of [1060, 1100, 1180]) {
    await open(page, "/budgets/set-up", width);
    const frames = page.locator(".table-wrap:has(.budget-set-up-table)");
    await expect(frames.first().getByRole("textbox").first()).toBeVisible();
    expect(
      await frames.evaluateAll((all) => all.map((each) => each.scrollWidth - each.clientWidth)),
      `${width}px`,
    ).toEqual([0, 0]);
  }
});

test("the two words of a badge in a row's name stay on one line beside a menu", async () => {
  for (const width of [820, 1100]) {
    await open(page, "/budgets", width);
    const badges = await linesOf(page, 'th[scope="row"] .badge');
    const short = badges.filter(({ text }) => /^(?:Adds up|Own budget|Funded \d)$/.test(text));
    expect(short.length, `${width}px`).toBeGreaterThan(2);
    expect(
      short.filter(({ lines }) => lines > 1),
      `${width}px`,
    ).toEqual([]);
  }
});

test("a note in a panel of tables stands clear of what is above and below it", async () => {
  // Money out of the budget, which is said in a note over the tables.
  const accounts = (await (await page.request.get("/api/v1/accounts")).json()) as {
    id: string;
    name: string;
  }[];
  const [from, to] = ["Everyday Checking", "Car Loan"].map(
    (name) => accounts.find((account) => account.name === name)!.id,
  );
  await post("/api/v1/transactions", {
    idempotencyKey: randomUUID(),
    draft: {
      type: "transfer",
      date: today,
      payee: "Lender",
      sourceAmount: "10",
      destinationAmount: "10",
      fromAccountId: from,
      toAccountId: to,
    },
  });
  await open(page, "/budgets", 1280);
  const note = page.locator(".panel > .note", { hasText: "not in the budget" }).first();
  await expect(note).toBeVisible();
  const [above, below] = await note.evaluate((element) => {
    const box = element.getBoundingClientRect();
    return [
      box.top - element.previousElementSibling!.getBoundingClientRect().bottom,
      element.nextElementSibling!.getBoundingClientRect().top - box.bottom,
    ].map(Math.round);
  });
  expect(above).toBeGreaterThanOrEqual(10);
  expect(below).toBeGreaterThanOrEqual(10);
});

test("a report keeps a figure and its sign together, and a heading's date whole", async () => {
  const year = Number(today.slice(0, 4)) - 1;
  await open(
    page,
    `/reports/income-expense?preset=custom&start=${year}-01-01&end=${year}-12-31&bucket=month`,
    1280,
  );
  const cells = await linesOf(page, ".report-table td:not(.row-actions)");
  expect(cells.length).toBeGreaterThan(50);
  expect(cells.filter(({ lines }) => lines > 1)).toEqual([]);
  // Found in the text rather than by the span that keeps one whole, so that a
  // heading without the span is a heading with a date on two lines.
  const dates = await page.locator(".report-table thead th").evaluateAll((all) =>
    all.flatMap((heading) => {
      const walk = document.createTreeWalker(heading, NodeFilter.SHOW_TEXT);
      const found: { date: string; lines: number }[] = [];
      while (walk.nextNode()) {
        const node = walk.currentNode as Text;
        for (const match of node.data.matchAll(/[A-Z][a-z]{2} \d{1,2}, \d{4}/g)) {
          const range = document.createRange();
          range.setStart(node, match.index);
          range.setEnd(node, match.index + match[0].length);
          const tops = [...range.getClientRects()].map((box) => Math.round(box.top));
          found.push({ date: match[0], lines: new Set(tops).size });
        }
      }
      return found;
    }),
  );
  expect(dates.length, "the headings with a date in them").toBeGreaterThan(11);
  expect(dates.filter(({ lines }) => lines > 1)).toEqual([]);
});

test("a control on a phone shows the whole of what it is set to", async () => {
  for (const url of [
    "/reports/categories",
    "/reports/cash-flow",
    "/budgets",
    "/budgets/year",
    "/budgets/set-up",
    "/settings",
  ]) {
    await open(page, url, 375, 812);
    const cut = await page.evaluate(() => {
      const pen = document.createElement("canvas").getContext("2d")!;
      return [...document.querySelectorAll("main select")]
        .filter((select) => select.getClientRects().length > 0)
        .map((select) => {
          const style = getComputedStyle(select);
          pen.font = `${style.fontWeight} ${style.fontSize} ${style.fontFamily}`;
          const text = (select as HTMLSelectElement).selectedOptions[0]?.text ?? "";
          const room =
            select.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight);
          return { text, over: Math.round(pen.measureText(text).width - room) };
        })
        .filter(({ over }) => over > 1);
    });
    expect(cut, url).toEqual([]);
  }
  // The forecast's name was its table's caption, so it was as wide as the table
  // and scrolled away with it.
  await open(page, "/budgets", 375, 812);
  const heading = (await page
    .getByText(/^Projected balances in USD, starting from/)
    .boundingBox())!;
  expect(heading.x).toBeGreaterThanOrEqual(0);
  expect(heading.x + heading.width).toBeLessThanOrEqual(375);

  await open(page, "/transactions", 768, 1024);
  await page.getByRole("button", { name: "Add transaction" }).first().click();
  const cards = await page
    .locator("dialog[open] .transaction-type small")
    .evaluateAll((all) =>
      all.filter((line) => line.scrollWidth > line.clientWidth).map((line) => line.textContent),
    );
  expect(cards, "a type described in half a sentence").toEqual([]);
});

test("a split's links are the size of its fields, on their line", async () => {
  await open(page, "/transactions", 1280);
  await page.getByRole("button", { name: "Add transaction" }).first().click();
  await page.getByRole("button", { name: /^Split across/ }).click();
  const leg = page.locator("dialog[open] .category-leg").first();
  const [link, field] = await Promise.all(
    [leg.locator(".link-button").first(), leg.locator(".input").first()].map((one) =>
      one.evaluate((element) => {
        const box = element.getBoundingClientRect();
        return { size: getComputedStyle(element).fontSize, middle: box.top + box.height / 2 };
      }),
    ),
  );
  expect(link!.size).toBe(field!.size);
  expect(Math.abs(link!.middle - field!.middle)).toBeLessThan(2);
});

test("a deleted entry is struck through and the badge saying so is not", async () => {
  await open(page, "/transactions", 1280);
  await page.getByLabel("Show deleted").check();
  const row = page.locator("tr.row-deleted", { hasText: "Struck Out" });
  await expect(row).toBeVisible();
  const struck = await row.evaluate((element) => {
    // A line drawn by an ancestor crosses everything in it that is laid out in
    // its text, whatever the thing itself says.
    const crossed = (one: Element | null): boolean =>
      one !== null &&
      one !== element.parentElement &&
      (getComputedStyle(one).textDecorationLine === "line-through" || crossed(one.parentElement));
    const named = [...element.querySelectorAll("*")].find(
      (one) => one.children.length === 0 && one.textContent === "Struck Out",
    )!;
    return { badge: crossed(element.querySelector(".badge")), payee: crossed(named) };
  });
  expect(struck).toEqual({ badge: false, payee: true });
});

test("the bar over a selection is on screen with the row that was ticked", async () => {
  for (const [url, width, height] of [
    ["/transactions?preset=last-90", 390, 844],
    ["/staged?preset=all-time", 390, 844],
    ["/transactions?preset=last-90", 1440, 900],
  ] as const) {
    await open(page, url, width, height);
    const box = page.locator("tbody input[type=checkbox]").nth(12);
    await box.scrollIntoViewIfNeeded();
    await box.check();
    const bar = page.locator(".selection-bar");
    await expect(async () => {
      const at = (await bar.boundingBox())!;
      expect(at.y, `${url} at ${width}px`).toBeGreaterThanOrEqual(0);
      expect(at.y + at.height).toBeLessThan(height / 2);
      // Below the phone's own header rather than behind it.
      const covered = await bar.evaluate((element) => {
        const { left, top, width: across } = element.getBoundingClientRect();
        return !element.contains(document.elementFromPoint(left + across / 2, top + 4));
      });
      expect(covered, `${url} at ${width}px is under something`).toBe(false);
    }).toPass({ timeout: 5000 });
  }
});

test("a refused merge is a line of its own under the merge panel", async () => {
  const merging = await another(page.context().browser()!, {});
  await merging.route("**/api/v1/payees/merge", (route) =>
    route.fulfill({
      status: 409,
      json: {
        error: {
          code: "ACCOUNT_FROZEN",
          message:
            "Everyday Checking is frozen on this plan, so nothing on it can change. Choose it as one of your active accounts, or pick a payee that is not used there.",
        },
      },
    }),
  );
  await open(merging, "/payees", 1440);
  const boxes = merging.locator(".record-row input[type=checkbox]");
  await boxes.nth(0).check();
  await boxes.nth(1).check();
  const panel = merging.locator(".merge-panel");
  await panel.locator("select").selectOption({ index: 1 });
  const title = panel.getByText("Merge 2 selected payees");
  const before = (await title.boundingBox())!;
  await panel.getByRole("button", { name: /^Merge/ }).click();
  await merging
    .locator("dialog[open]")
    .getByRole("button", { name: /^Merge/ })
    .click();
  const alert = panel.getByRole("alert");
  await expect(alert).toBeVisible();
  const [after, said, controls] = await Promise.all([
    title.boundingBox(),
    alert.boundingBox(),
    panel.locator("select").boundingBox(),
  ]);
  expect(after!.height, "the title is on as many lines as it was").toBe(before.height);
  expect(said!.y).toBeGreaterThanOrEqual(controls!.y + controls!.height);
  await merging.context().close();
});

test("an advertisement arriving moves nothing already on the page", async ({ browser }) => {
  for (const width of [1440, 1024, 390]) {
    const visit = await another(browser, {
      viewport: { width, height: width === 390 ? 844 : 800 },
    });
    await visit.route(
      (url) => url.pathname === "/api/v1/session",
      async (route) => {
        const response = await route.fetch();
        const ads = { clientId: "ca-pub-1", bannerSlotId: "1", consentManaged: false };
        await route.fulfill({
          response,
          json: { ...(await response.json()), ads, houseAd: false },
        });
      },
    );
    // What AdSense does to the slot, and nothing else of it.
    await visit.route(/googlesyndication/, (route) =>
      route.fulfill({
        contentType: "text/javascript",
        body: "setTimeout(()=>document.querySelectorAll('ins.adsbygoogle').forEach((e)=>{e.style.height='280px'}),50)",
      }),
    );
    // The page's own answers last, so the slot is there over a skeleton.
    await visit.route(
      (url) => url.pathname.startsWith("/api/v1/") && url.pathname !== "/api/v1/session",
      async (route) => {
        await new Promise((resolve) => setTimeout(resolve, 500));
        await route.continue().catch(() => {});
      },
    );
    await visit.addInitScript(() => {
      const shifts: number[] = [];
      Object.assign(window, { shifts });
      new PerformanceObserver((list) => {
        for (const entry of list.getEntries()) {
          shifts.push((entry as unknown as { value: number }).value);
        }
      }).observe({ type: "layout-shift", buffered: true });
    });
    await visit.goto("/payees");
    await expect(visit.locator(".record-row").first()).toBeVisible();
    await expect(visit.locator("ins.adsbygoogle")).toBeAttached();
    await visit.waitForTimeout(500);
    const moved = await visit.evaluate(() =>
      (window as unknown as { shifts: number[] }).shifts.reduce((sum, value) => sum + value, 0),
    );
    expect(moved, `${width}px`).toBeLessThan(0.05);
    await visit.context().close();
  }
});

test("a field a finger types in is large enough that a phone does not zoom", async ({
  browser,
}) => {
  for (const width of [390, 820]) {
    const phone = await another(browser, { hasTouch: true, isMobile: true });
    for (const url of ["/transactions", "/settings", "/budgets"]) {
      await open(phone, url, width);
      if (url === "/transactions") {
        await phone.getByRole("button", { name: "Add transaction" }).first().click();
        await expect(phone.locator("dialog[open]")).toBeVisible();
      }
      const fields = await phone
        .locator("input:not([type=checkbox], [type=radio], [type=file]), select, textarea")
        .evaluateAll((all) =>
          all
            .filter((field) => field.getClientRects().length > 0)
            .map((field) => ({
              name: field.getAttribute("aria-label") ?? field.closest("label")?.textContent,
              size: parseFloat(getComputedStyle(field).fontSize),
            })),
        );
      expect(fields.length, `${url} has fields`).toBeGreaterThan(1);
      expect(
        fields.filter(({ size }) => size < 16),
        `${url} at ${width}px`,
      ).toEqual([]);
    }
    await phone.context().close();
  }
  // And with a mouse at the same width they stay the size of the text around them.
  await open(page, "/transactions", 390);
  expect(
    await page
      .getByRole("searchbox")
      .first()
      .evaluate((field) => getComputedStyle(field).fontSize),
  ).toBe("13px");
});

test("forced colors still show what is chosen, how full a budget is, and which line is which", async ({
  browser,
}) => {
  const forced = await another(browser, {});
  await forced.emulateMedia({ forcedColors: "active" });
  // As it looks: nothing painted is the white behind it. The current page was
  // white and the others were clear, two values and one picture.
  const fill = (selector: string) =>
    forced
      .locator(selector)
      .first()
      .evaluate((element) => {
        const { backgroundColor } = getComputedStyle(element);
        return backgroundColor.endsWith(", 0)") ? "rgb(255, 255, 255)" : backgroundColor;
      });

  await open(forced, "/reports/cash-flow?preset=year-to-date", 1280);
  expect(await fill(".sidebar nav a.active"), "the page").not.toBe(
    await fill(".sidebar nav a:not(.active)"),
  );
  expect(await fill(".report-tab.is-current"), "the report").not.toBe(
    await fill(".report-tab:not(.is-current)"),
  );
  await open(forced, "/reports/net-worth?preset=year-to-date", 1280);
  const swatches = await forced.locator(".chart-swatch").evaluateAll((all) =>
    all.map((swatch) => {
      const { backgroundColor, backgroundImage } = getComputedStyle(swatch);
      return `${backgroundColor} ${backgroundImage}`;
    }),
  );
  expect(swatches.length).toBeGreaterThan(3);
  expect(new Set(swatches.slice(0, 4)).size, "a legend's squares").toBe(4);

  await open(forced, "/budgets", 1280);
  expect(await fill(".budget-bar > span"), "how full a budget is").not.toBe(
    await fill(".budget-bar"),
  );

  await open(forced, "/transactions", 1280);
  await forced.getByRole("button", { name: "Add transaction" }).first().click();
  expect(await fill(".transaction-type.selected"), "the kind of transaction").not.toBe(
    await fill(".transaction-type:not(.selected)"),
  );
  await forced.context().close();
});

test("paper has the ledger on it, what it was narrowed to, and nothing to press", async ({
  browser,
}) => {
  const paper = await another(browser, { colorScheme: "dark" });
  const accounts = (await (await paper.request.get("/api/v1/accounts")).json()) as {
    id: string;
    name: string;
  }[];
  const checking = accounts.find((account) => account.name === "Everyday Checking")!.id;
  for (const url of [
    "/",
    "/accounts",
    `/transactions?accounts=${checking}`,
    "/staged?preset=all-time",
    "/categories",
    "/payees",
    "/budgets",
    "/budgets/year",
    "/budgets/set-up",
    "/recurrences",
    "/templates",
    "/activity",
    "/import",
    "/reports/net-worth",
  ]) {
    await open(paper, url, 980, 740);
    await paper.emulateMedia({ media: "print" });
    const printed = await paper.evaluate(() => {
      const shown = (selector: string) =>
        [...document.querySelectorAll(`main ${selector}`)]
          .filter((element) => element.getClientRects().length > 0)
          .map((element) => `${element.tagName}.${element.className} ${element.textContent}`);
      return {
        pressed: [
          ".button",
          ".icon-button",
          ".menu",
          ".row-actions",
          ".pagination-pages",
          ".report-tabs",
          "form",
          "input[type=checkbox]:not(.option-bar *)",
        ].flatMap(shown),
        shadows: [...document.querySelectorAll("main *")].filter(
          (element) => getComputedStyle(element).boxShadow !== "none",
        ).length,
      };
    });
    expect(printed, url).toEqual({ pressed: [], shadows: 0 });
    if (url.startsWith("/transactions")) {
      const bar = paper.locator(".filter-bar");
      await expect(bar.getByText("Everyday Checking")).toBeVisible();
      await expect(bar.getByText("All tags")).toBeHidden();
      await expect(bar.getByRole("searchbox")).toBeHidden();
    }
    if (url === "/budgets") {
      const bar = paper.locator(".budget-bar > span").first();
      expect(await bar.evaluate((one) => getComputedStyle(one).printColorAdjust)).toBe("exact");
    }
    await paper.emulateMedia({ media: null });
  }

  // Two years of months, which "All time" comes to soon enough. A US Letter
  // sheet on its side less a centimeter at each edge is 980px wide. A browser
  // shrinks a sheet to hold what is a little too wide for it, so what is held
  // here is that there is only a little left to shrink.
  const first = Number(today.slice(0, 4)) - 2;
  await open(
    paper,
    `/reports/net-worth?preset=custom&start=${first}-01-01&end=${first + 1}-12-31&bucket=month`,
    980,
    740,
  );
  await paper.emulateMedia({ media: "print" });
  const tables = await paper.locator(".report-table").evaluateAll((all) =>
    all.map((table) => ({
      columns: table.querySelectorAll("thead tr:first-child th").length,
      right: table.getBoundingClientRect().right,
    })),
  );
  expect(Math.max(...tables.map(({ columns }) => columns))).toBeGreaterThan(24);
  expect(Math.max(...tables.map(({ right }) => right))).toBeLessThan(980 * 1.15);
  await paper.context().close();
});

test("a date and a figure that run right to left read in their own order", async ({ browser }) => {
  // Where each piece of a value landed, left to right, as it is drawn.
  const drawn = (on: Page, selector: string, pieces: readonly RegExp[]) =>
    on
      .locator(selector)
      .first()
      .evaluate(
        (element, sources) =>
          sources
            .map((source) => {
              const walk = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
              while (walk.nextNode()) {
                const node = walk.currentNode as Text;
                const match = new RegExp(source, "u").exec(node.data);
                if (!match) continue;
                const range = document.createRange();
                range.setStart(node, match.index);
                range.setEnd(node, match.index + match[0].length);
                return { source, x: range.getBoundingClientRect().x };
              }
              return { source, x: Number.NaN };
            })
            .sort((a, b) => a.x - b.x)
            .map(({ source }) => source),
        pieces.map((piece) => piece.source),
      );

  const hebrew = await another(browser, { locale: "he-IL" });
  await open(hebrew, "/transactions", 1280);
  // All three, because the year was left of the month before too: it was the day
  // that came out on the wrong side of both.
  const [year, month, day] = [/\d{4}/, /[א-ת]{2,}/, /(?<!\d)\d{1,2}(?!\d)/];
  expect(await drawn(hebrew, "tbody td.nowrap", [day, month, year]), "read from the right").toEqual(
    [year.source, month.source, day.source],
  );
  await hebrew.context().close();

  // The register's minus and the summary's are on one side of the figure.
  const arabic = await another(browser, { locale: "ar-EG" });
  const digits = /\p{Nd}+/u;
  await open(arabic, "/transactions", 1280);
  const listed = await drawn(arabic, "tbody .money.withdrawal", [/−/, digits]);
  await open(arabic, "/", 1280);
  const owed = await drawn(arabic, "main .money-negative", [/-/, digits]);
  expect(listed.indexOf("−")).toBe(owed.indexOf("-"));
  await arabic.context().close();
});

/**
 * Last in the file, because the two records it makes are in every list after.
 * A legend, a panel's heading and a sentence in one are each a flex row, whose
 * items hold their longest word whatever the page says of breaking it.
 */
test("nor does an account's or a category's, in a heading, a legend or a sentence", async () => {
  const name = UNBROKEN.slice(0, 80);
  const account = await post("/api/v1/accounts", {
    name,
    type: "savings",
    currency: "USD",
    openingDate: today,
    openingBalance: "50",
    inBudget: false,
  });
  const category = await post("/api/v1/categories", { name, kind: "expense" });
  await post("/api/v1/transactions", {
    idempotencyKey: randomUUID(),
    draft: {
      type: "withdrawal",
      date: today,
      payee: "Corner Market",
      amount: "9000",
      fromAccountId: account.id,
      categoryId: category.id,
    },
  });
  for (const [url, where] of [
    ["/budgets", ".panel-header > span"],
    ["/reports/categories?preset=last-90&bucket=month", ".chart-legend li"],
    [`/reports/account-statement?accounts=${account.id}`, ".panel-header h2"],
  ] as const) {
    await open(page, url, 390);
    await expect(page.locator(where).filter({ hasText: name }).first()).toBeVisible();
    expect(await sidewaysBy(page), url).toBe(0);
  }
});
