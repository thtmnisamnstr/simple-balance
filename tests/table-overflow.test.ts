import { readdir, readFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";
import { ruleFor } from "./support/css.js";

/**
 * Every wide table sits in something that scrolls.
 *
 * `.data-table` carries a 760px `min-width` above 1050px, and below it a report
 * or a budget is still as wide as its columns, so on a narrow panel it is wider
 * than the space it has. Wrapped in a container that scrolls, the far columns
 * stay reachable; wrapped in one that does not, they spill past the panel's
 * edge and cannot be reached at all. That is what `.table-wrap` was for on the
 * templates and recurrences pages, where the class was used but never written,
 * so both had silently overflowed since they shipped.
 *
 * Checked by reading the source, because jsdom computes no layout and would
 * report the overflowing version and the fixed one identically.
 */
const CLIENT = new URL("../src/client/", import.meta.url);

async function tsxFiles(directory: URL): Promise<URL[]> {
  const entries = await readdir(directory, { withFileTypes: true });
  const found: URL[] = [];
  for (const entry of entries) {
    if (entry.isDirectory()) {
      found.push(...(await tsxFiles(new URL(`${entry.name}/`, directory))));
    } else if (entry.name.endsWith(".tsx")) {
      found.push(new URL(entry.name, directory));
    }
  }
  return found;
}

describe("wide tables", () => {
  it("are wrapped in a container that scrolls", async () => {
    const styles = await readFile(new URL("../src/client/styles.css", import.meta.url), "utf8");
    const scrolls = new Set(
      [...styles.matchAll(/^\.([\w-]+)\s*\{[^}]*overflow-x:\s*auto/gms)].map((match) => match[1]!),
    );
    expect(scrolls.size).toBeGreaterThan(0);

    const unwrapped: string[] = [];
    for (const file of await tsxFiles(CLIENT)) {
      const source = await readFile(file, "utf8");
      const lines = source.split("\n");
      lines.forEach((line, index) => {
        if (!/className="data-table\b/.test(line)) return;
        // Eight lines, not three. The window is a proximity heuristic — "the
        // wrapper is right there" — and a wrapper now carries four attributes
        // rather than one: `tabIndex`, `role` and `aria-label` joined
        // `className` when §9.6's keyboard rule landed, and the formatter puts
        // each on its own line. Eight still means right there; the failure this
        // guards against is a table with no wrapper at all.
        const above = lines.slice(Math.max(0, index - 8), index).join("\n");
        const wrapper = [...above.matchAll(/className="([\w- ]+)"/g)]
          .flatMap((match) => match[1]!.split(/\s+/))
          .some((name) => scrolls.has(name));
        if (!wrapper) {
          unwrapped.push(
            `${file.pathname.split("/client/")[1]}:${index + 1} — no scrolling wrapper`,
          );
        }
      });
    }
    expect(unwrapped).toEqual([]);
  });

  /**
   * `.table-card` brings a card's own border, background and shadow. Inside a
   * panel, which carries the same three, it draws a second card around the
   * first, so the two classes are not interchangeable.
   */
  it("keep the panel wrapper free of a second card's chrome", async () => {
    const styles = await readFile(new URL("../src/client/styles.css", import.meta.url), "utf8");
    // Asked for by selector. Finding the group by the exact line text
    // `.table-card,` made this fail if anybody reordered or resplit the selector
    // list, which is not what the test is about.
    expect(
      ruleFor(styles, ".table-card").length,
      ".table-card carries the card chrome",
    ).toBeGreaterThan(0);

    const wrapRule = ruleFor(styles, ".table-wrap")
      .map((rule) => rule.body)
      .join("\n");
    expect(wrapRule).toContain("overflow-x: auto");
    expect(wrapRule).not.toContain("border");
    expect(wrapRule).not.toContain("background");
    expect(wrapRule).not.toContain("box-shadow");
  });

  /**
   * `web.md` 7.2: a list's table is one shape on every list. The card frames
   * the table and the pager, and only the `.table-wrap` inside it scrolls — the
   * register and the staged queue scrolled the card, so their pager scrolled
   * sideways with the columns, and Templates and Recurring put their only
   * table in a `.panel` instead.
   */
  it("frames a list's table and pager in one card, with only the table scrolling", async () => {
    const styles = await readFile(new URL("../src/client/styles.css", import.meta.url), "utf8");
    const card = ruleFor(styles, ".table-card")
      .map((rule) => rule.body)
      .join("\n");
    expect(card, ".table-card clips rather than scrolls").not.toMatch(/overflow-x:\s*auto/);

    const misshapen: string[] = [];
    let cards = 0;
    for (const file of await tsxFiles(CLIENT)) {
      const source = await readFile(file, "utf8");
      // Closed at its own indentation, so the scroller's `</div>` inside it is
      // not mistaken for the card's.
      for (const match of source.matchAll(
        /^( *)<div className="table-card">([\s\S]*?)\n\1<\/div>$/gm,
      )) {
        cards += 1;
        const at = `${file.pathname.split("/client/")[1]}:${source.slice(0, match.index).split("\n").length}`;
        const body = match[2]!;
        // The first element inside is the scroller, and the pager comes after
        // the scroller closes rather than inside it.
        if (!/^\s*(?:\{\/\*[\s\S]*?\*\/\}\s*)?<div\s+className="table-wrap"/.test(body))
          misshapen.push(`${at} does not open on a .table-wrap`);
        const table = body.lastIndexOf("</table>");
        const closes = body.indexOf("</div>", table);
        const pager = body.indexOf("<Pagination", table);
        if (pager < 0) misshapen.push(`${at} has no pager under its table`);
        else if (pager < closes) misshapen.push(`${at} pages inside the scroller`);
      }
    }
    expect(cards).toBe(4);
    expect(misshapen).toEqual([]);
  });
});

/**
 * Every table says what it is, and every header cell says which way it heads.
 *
 * A `<caption>` is how a table announces itself to somebody moving between
 * tables with a screen reader; without one the announcement is "table, nine
 * columns" and nothing about what is in it. `scope` is how a header cell says
 * whether it heads a column or a row, which is what lets each data cell be read
 * back with the heading it belongs to.
 *
 * Four of the tables people live in had neither — the register, the review
 * queue, templates and recurrences — while the reports and budget tables did.
 * Read from the source for the same reason as the check above: jsdom would
 * report the version with a caption and the version without identically,
 * because neither has a layout and both parse.
 */
describe("table semantics", () => {
  it("gives every data table a caption", async () => {
    const missing: string[] = [];
    for (const file of await tsxFiles(CLIENT)) {
      const source = await readFile(file, "utf8");
      const tables = source.split(/<table\b/).slice(1);
      for (const [index, table] of tables.entries()) {
        // The caption must be the table's first child per the HTML spec, so
        // looking at the opening of the element is the whole check.
        if (!table.slice(0, 400).includes("<caption")) {
          missing.push(`${file.pathname.split("/").at(-1)} table ${index + 1}`);
        }
      }
    }
    expect(missing).toEqual([]);
  });

  it("gives every header cell a scope", async () => {
    const bare: string[] = [];
    for (const file of await tsxFiles(CLIENT)) {
      const source = await readFile(file, "utf8");
      // Offsets come from the whole source rather than from a line lookup: two
      // header cells indented the same way are the same string, so finding one
      // by its text measures whichever came first.
      for (const match of source.matchAll(/<th(?![a-z])/g)) {
        const element = source.slice(match.index, match.index + 400);
        if (!element.slice(0, element.indexOf(">") + 1).includes("scope=")) {
          bare.push(`${file.pathname.split("/").at(-1)} at ${match.index}`);
        }
      }
    }
    expect(bare).toEqual([]);
  });
});

/**
 * And the last row's rule is dropped from every cell in it, not only from `td`.
 *
 * A row's first cell is a `th[scope="row"]` (`web.md` 9.2), which carries the
 * same bottom border its `td` siblings do. The rule that clears the border on
 * the last row named `td` alone, so every table whose rows are headed by a `th`
 * — eight of them — ended in a stub of a rule under its first column and
 * nothing under the rest. Invisible in jsdom, and obvious in a screenshot.
 */
describe("the last row of a table", () => {
  it("drops its border from the header cell as well as the data cells", async () => {
    const css = await readFile(new URL("styles.css", CLIENT), "utf8");
    const selector = /\.data-table tbody tr:last-child ([^{]+)\{[^}]*border-bottom:\s*0/;
    const found = selector.exec(css);
    expect(found, "the last-row border rule is still there").not.toBeNull();
    // Both cell types, however the selector spells it.
    expect(found![1]).toMatch(/\bth\b/);
    expect(found![1]).toMatch(/\btd\b/);
  });
});
