import { existsSync, readFileSync } from "node:fs";
import { globSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { stylesheet } from "./support/css.js";
import { blankComments, repoRoot } from "./support/source.js";

/**
 * How far apart two sections of a page sit, and who decides.
 *
 * It used to be whichever block happened to be there. `.page-header` carried
 * 26px, the three bars carried 20, an account type section 28, a toolbar 20 and
 * 12, the report tabs 16, the settings grid 14 — and `.panel`, `.table-card`,
 * `.alert`, `.empty-state` and `.category-page-list` carried none at all. So
 * four stacked panels on the budgets page touched, the categories page ran on
 * four different gaps in one screen, and the transactions buttons were dragged
 * into the header band by `margin-top: -48px`, a number that was only ever
 * right for one particular header.
 *
 * One container now supplies the rhythm and no page-level block carries a
 * vertical margin of its own. This holds that: it is a rule about who is
 * allowed to decide, which is the only kind of spacing rule a stylesheet can
 * actually keep.
 */

const css = stylesheet();

/** Every `selector { body }` in the sheet, comments stripped. */
function rules(text: string) {
  const clean = text.replaceAll(/\/\*[\s\S]*?\*\//g, "");
  return [...clean.matchAll(/([^{}]+)\{([^{}]*)\}/g)].map((match) => ({
    selector: match[1]!.trim(),
    body: match[2]!,
  }));
}

const parsed = rules(css);
const selectorsOf = (selector: string) => selector.split(",").map((one) => one.trim());

/** A module's lines, comments blanked, so a tag in a comment is not read as one. */
const moduleLines = (() => {
  const read = new Map<string, string[]>();
  return (file: string) => {
    if (!read.has(file)) read.set(file, blankComments(readFileSync(file, "utf8")).split("\n"));
    return read.get(file)!;
  };
})();

const indentOf = (line: string) => line.length - line.trimStart().length;
/** A line that opens an element, or ends a multi-line opening tag and so starts its children. */
const holdsChildren = (line: string) => /^\s*<[A-Za-z]/.test(line) || line.trim() === ">";
/** A function body opened on this line: a `.map` callback, a hook's, a nested helper's. */
const opensCallback = (line: string) =>
  /=>\s*[({]\s*$/.test(line) || (indentOf(line) > 0 && /\bfunction\b.*\{\s*$/.test(line));

/** Every line enclosing line `at`, nearest first, stopping above `floor`. */
function enclosing(lines: readonly string[], at: number, floor: number): number[] {
  const found: number[] = [];
  let level = indentOf(lines[at]!);
  for (let index = at - 1; index > floor && level > 0; index--) {
    if (lines[index]!.trim() === "") continue;
    if (indentOf(lines[index]!) < level) {
      found.push(index);
      level = indentOf(lines[index]!);
    }
  }
  return found;
}

/** Where component `name` is declared: in `file`, or in the relative module `file` imports it from. */
function declarationOf(file: string, name: string): { file: string; start: number } | null {
  const lines = moduleLines(file);
  const own = new RegExp(
    `^(?:export\\s+)?(?:default\\s+)?function\\s+${name}\\b|^(?:export\\s+)?const\\s+${name}\\s*=`,
  );
  const start = lines.findIndex((line) => own.test(line));
  if (start !== -1) return { file, start };
  const imports = lines.join("\n").matchAll(/import\s+(?:(\w+)|\{([^}]*)\})\s+from\s+"(\.[^"]+)"/g);
  for (const [, defaultName, named, from] of imports) {
    const names = (named ?? "").split(",").map((one) =>
      one
        .trim()
        .split(/\s+as\s+/)
        .at(-1),
    );
    if (defaultName !== name && !names.includes(name)) continue;
    const base = path.resolve(path.dirname(file), from!.replace(/\.js$/, ""));
    const target = [`${base}.tsx`, `${base}.ts`].find((candidate) => existsSync(candidate));
    if (!target) return null;
    if (defaultName !== name) return declarationOf(target, name);
    const found = moduleLines(target).findIndex((line) =>
      /^export\s+default\s+function/.test(line),
    );
    return found === -1 ? null : { file: target, start: found };
  }
  return null;
}

/** The words of an element's `className`, from the string literals on its own line or attribute line. */
function classesOf(lines: readonly string[], at: number, column: number): string[] {
  const own = indentOf(lines[at]!);
  const first = lines[at]!.slice(column + 1);
  // Up to a nested tag only: `<EmptyState action={<Link className="button">}>`
  // names a button, and the button is not at the top.
  const nested = first.search(/<[A-Za-z]/);
  const attributes = [nested === -1 ? first : first.slice(0, nested)];
  for (let index = at + 1; index < lines.length && indentOf(lines[index]!) > own; index++) {
    if (indentOf(lines[index]!) !== own + 2 || !lines[index]!.trim().startsWith("className=")) {
      continue;
    }
    attributes.push(lines[index]!);
    for (let next = index + 1; indentOf(lines[next]!) > own + 2; next++)
      attributes.push(lines[next]!);
  }
  const text = attributes.join("\n");
  const attribute = text.indexOf("className=");
  if (attribute === -1) return [];
  let value = text.slice(attribute + "className=".length);
  if (value.startsWith("{")) {
    let depth = 0;
    let end = 0;
    for (; end < value.length; end++) {
      if (value[end] === "{") depth++;
      if (value[end] === "}" && --depth === 0) break;
    }
    value = value.slice(0, end + 1);
  } else {
    value = value.slice(0, value.indexOf('"', 1) + 1);
  }
  return [
    ...[...value.matchAll(/"([^"]*)"/g)].map(([, words]) => words!),
    ...[...value.matchAll(/`([^`]*)`/g)].map(([, words]) => words!.replaceAll(/\$\{[^}]*\}/g, " ")),
  ]
    .flatMap((words) => words.split(/\s+/))
    .filter((word) => /^[a-z][a-z0-9-]*[a-z0-9]$/.test(word));
}

/**
 * The classes a component puts at the top of whatever renders it, and those of
 * every component it puts there in turn.
 *
 * An element is at the top when nothing between it and the component's
 * `return` is another element. A fragment, a conditional and a `.map` all
 * leave their contents where they are, which is how `.alert` and
 * `.account-type-section` get into the column; a function body opened above
 * the `return` means the `return` is somebody else's.
 */
function topClasses(file: string, start: number, seen: Set<string>): string[] {
  const key = `${file}:${start}`;
  if (seen.has(key)) return [];
  seen.add(key);
  const lines = moduleLines(file);
  let end = start + 1;
  while (end < lines.length && !/^(?:\}|\);|\};)\s*$/.test(lines[end]!)) end++;
  const body = lines.slice(start, end).map((line) => line.trim());
  /** A `const` holding JSX, which is at the top only where `{name}` is a child of the return. */
  const jsxConst = (line: string) => /^\s*const (\w+) = .*\($/.exec(line)?.[1];
  const isRoot = (line: string) =>
    /^\s*return\b/.test(line) || body.includes(`{${jsxConst(line) ?? "\u0000"}}`);
  const isDetour = (line: string) =>
    opensCallback(line) || (jsxConst(line) !== undefined && !isRoot(line));

  const found: string[] = [];
  for (let at = start + 1; at < end; at++) {
    const line = lines[at]!;
    // A tag that starts the line, ends a one-line `return`, or is the branch
    // of a one-line conditional: `{error ? <Alert>…</Alert> : null}`. That
    // last reaches nothing the others do not today, and is kept because a
    // block written that way would otherwise be missed without a sound.
    const opened = /^\s*(?:\{.*?[?&:(]\s*|return\s+)?(<([A-Za-z][\w.]*))/.exec(line);
    if (!opened || (!/^\s*</.test(line) && !/^\s*(?:\{|return\b)/.test(line))) continue;
    const chain = enclosing(lines, at, start);
    if (chain.some((index) => holdsChildren(lines[index]!))) continue;
    const roots = chain.filter((index) => isRoot(lines[index]!));
    const detours = chain.filter((index) => isDetour(lines[index]!));
    // Line numbers, so the outermost is the smallest. A detour above it means
    // the `return` found belongs to a callback, not to the component.
    const outermostRoot = roots.length > 0 ? Math.min(...roots) : isRoot(line) ? at : null;
    if (outermostRoot === null || detours.some((index) => index < outermostRoot)) continue;
    const column = opened.index + opened[0].length - opened[1]!.length;
    found.push(...classesOf(lines, at, column));
    const tag = opened[2]!;
    if (/^[A-Z]/.test(tag)) {
      const declared = declarationOf(file, tag);
      if (declared) found.push(...topClasses(declared.file, declared.start, seen));
    }
  }
  return found;
}

/**
 * Every class some page puts at the top level of `.content`, from the pages
 * the router renders down.
 */
const pageTop = (() => {
  const app = path.join(repoRoot, "src/client/App.tsx");
  const pages = [
    ...moduleLines(app)
      .join("\n")
      .matchAll(/<Route\s+path="[^"]+"\s+element=\{\s*<(\w+)/g),
  ];
  const classes = new Set<string>();
  for (const [, page] of pages) {
    const declared = declarationOf(app, page!);
    if (!declared) throw new Error(`${page} is routed and its declaration was not found`);
    for (const name of topClasses(declared.file, declared.start, new Set()))
      classes.add(`.${name}`);
  }
  return [...classes].sort();
})();

/**
 * The classes a page component puts at the top level of `.content`, less any
 * the stylesheet takes out of the column's flow.
 *
 * This was a hand-kept list of eighteen, and its docblock named the limit: a
 * page that invents a new kind of section is not caught until somebody adds
 * it. By the time it was replaced five had arrived unadded — `.note`,
 * `.account-transactions`, `.account-register`, `.duplicate-review` and
 * `.settings-tabs`, each measured as a direct child of `.content` by opening
 * every route in a browser — so a margin on any of them would have passed
 * every assertion below. None carried one, which made it a near miss rather
 * than a defect.
 *
 * Now read out of the components themselves, `App.tsx`'s `<Route>` table
 * down, by indentation: `oxfmt` puts a JSX child two spaces under its parent,
 * which is the same bet `topLevelDeclarations` in `tests/support/source.ts`
 * makes, and the repository has no parser to make a better one. It counts a
 * branch a page never takes, such as the `.section-title` `TransactionBrowser`
 * draws when it is part of a detail page, and that overcount is the safe
 * direction: a class only sometimes at the top should carry no margin either.
 *
 * A box positioned `absolute` or `fixed` is not a flex item, so the column's
 * gap never reaches it and a margin on it decides nothing about the stack.
 * `.sr-only`'s `margin: -1px` is half of the clip trick and `.modal`'s
 * `margin: auto` centers a dialog in the top layer; both are read off the
 * stylesheet here rather than excused by name.
 */
const outOfFlow = (name: string) =>
  parsed.some(
    (rule) =>
      selectorsOf(rule.selector).includes(name) && /position:\s*(?:absolute|fixed)/.test(rule.body),
  );
const PAGE_LEVEL = pageTop.filter((name) => !outOfFlow(name));

describe("the page stack", () => {
  /**
   * Found what it was meant to find, because an empty population passes every
   * claim made over it. Each name is reached by one path through the reader
   * and no other, checked by switching each path off in turn: `.page-header`
   * by following a component into its declaration, `.back-link` by a
   * `className` written where a component is used, `.note` by a one-line
   * `return`, and `.account-type-section` by a `.map` inside the `return`. A
   * path that stops matching takes its name out of the list and fails here.
   */
  it("finds the blocks a page puts in the column", () => {
    expect(PAGE_LEVEL.length).toBeGreaterThan(20);
    for (const name of [".page-header", ".back-link", ".note", ".account-type-section"]) {
      expect(PAGE_LEVEL, name).toContain(name);
    }
    expect(pageTop.filter(outOfFlow), "the stylesheet still takes these out of the flow").toEqual([
      ".modal",
      ".sr-only",
    ]);
  });

  it("takes its rhythm from one container", () => {
    const content = parsed.find((rule) => selectorsOf(rule.selector).includes(".content"));
    expect(content, ".content has no rule").toBeDefined();
    expect(content!.body).toMatch(/display:\s*flex/);
    expect(content!.body).toMatch(/flex-direction:\s*column/);
    expect(content!.body).toMatch(/gap:\s*24px/);
  });

  /**
   * Flex rather than grid, and it is load-bearing rather than a preference.
   *
   * `.merge-panel` is `position: sticky` and sits at page level on Categories
   * and Payees. A sticky grid item is bounded by its own grid area, which in a
   * single-column grid is its own height, so it would stop following the list
   * with nothing on screen to say why.
   */
  it("does not make the page a grid, because a sticky child sits in it", () => {
    const content = parsed.find((rule) => selectorsOf(rule.selector).includes(".content"));
    expect(content!.body).not.toMatch(/display:\s*grid/);
    const sticky = parsed.filter((rule) => /position:\s*sticky/.test(rule.body));
    expect(sticky.flatMap((rule) => selectorsOf(rule.selector))).toContain(".merge-panel");
  });

  it("lets no page-level block carry a vertical margin of its own", () => {
    const offenders: string[] = [];
    for (const rule of parsed) {
      const names = selectorsOf(rule.selector);
      // Only the bare class. A rule scoped inside something else — `.panel
      // .foo`, `.account-transactions > .section-title` — is about that
      // container's own layout and is none of this rule's business.
      if (!names.some((name) => PAGE_LEVEL.includes(name))) continue;
      const margins = [
        ...rule.body.matchAll(/(?:^|[;\s])(margin(?:-top|-bottom)?)\s*:\s*([^;]+)/g),
      ];
      for (const [, property, value] of margins) {
        // `margin: 0 auto` centers a page and sets no vertical distance;
        // `margin-bottom: 0` is a reset, not a decision.
        const parts = value!.trim().split(/\s+/);
        const vertical = property === "margin" ? [parts[0], parts[2] ?? parts[0]] : [parts[0]];
        if (vertical.every((one) => one === "0" || one === "0px")) continue;
        offenders.push(`${rule.selector} { ${property}: ${value!.trim()} }`);
      }
    }
    expect(offenders, "the page's gap decides this, not the block").toEqual([]);
  });

  /**
   * The two constants that used to hoist the transactions buttons into the
   * header band, and the reason a rule about them is worth keeping: they were
   * hand-tuned to one header height each and neither said so.
   */
  it("hoists nothing into the header with a negative margin", () => {
    // Scoped to blocks that sit on a page. `.sr-only` uses `margin: -1px` as
    // half of the clip trick and `.inline-edit` pulls a cell's editor back over
    // its own padding; neither is positioning one section against another.
    const positioning = new Set([...PAGE_LEVEL, ".page-actions", ".page-heading"]);
    const negative = parsed
      .filter((rule) => selectorsOf(rule.selector).some((name) => positioning.has(name)))
      .filter((rule) => /margin[^:]*:\s*[^;]*-\d/.test(rule.body))
      .map((rule) => rule.selector);
    expect(negative).toEqual([]);
  });
});

describe("a scrolling table", () => {
  /**
   * SC 2.1.1, and it had never been true: every `.data-table` carries a
   * `min-width` and sits in a container that scrolls, and not one of those
   * containers was a tab stop. A region that scrolls and cannot be reached is
   * content a keyboard user cannot get to.
   *
   * The name travels with the tabindex because a focusable region without one
   * is announced as "region" and nothing else.
   */
  it("is reachable from the keyboard, and named", () => {
    const offenders: string[] = [];
    let checked = 0;
    for (const path of globSync("src/client/**/*.tsx")) {
      const source = readFileSync(path, "utf8");
      // `[\s\S]*?` and no anchor on `className`: the formatter breaks a tag with
      // four attributes across five lines, and a pattern that wanted them on one
      // saw half the wrappers and reported the other half as passing.
      // `preview-table-wrap` is in the alternation because it was not, and
      // that was the whole defect: the import preview scrolls harder than any
      // other table here — six columns of arbitrary CSV headers in a 300px
      // aside — and was the one scrolling container in the client a keyboard
      // could not reach, because the pattern only knew two class names.
      // `.table-card` left the alternation when it stopped scrolling: it is
      // the frame around a list's table and pager now, and the `.table-wrap`
      // inside it is the scroller that takes the tab stop. A class after the
      // scroller's own is let through — `stacked-rows` is one — because it is
      // the same scroller and a pattern closed on the quote stopped seeing it.
      for (const match of source.matchAll(
        /<div\s[^>]*?className="(?:table-wrap|preview-table-wrap)(?: [\w -]+)?"[^>]*>/g,
      )) {
        checked += 1;
        const tag = match[0];
        if (!tag.includes("tabIndex={0}")) offenders.push(`${path} (no tabIndex)`);
        else if (!tag.includes('role="region"')) offenders.push(`${path} (no role)`);
        else if (!tag.includes("aria-label")) offenders.push(`${path} (no name)`);
      }
    }
    expect(offenders).toEqual([]);
    // The count, because a pattern that matched nothing would pass the line
    // above and say nothing — which is exactly what the first version did.
    // Twelve became fourteen when the two import-preview wrappers joined the
    // alternation, which is the other thing a pinned count buys: widening the
    // pattern has to be a decision rather than something that slips in.
    // Sixteen with the Simple Balance file's preview, which draws two tables:
    // what happens to each kind of record, and every record on request.
    // Seventeen with the example ledger's one table, drawn twice. Twenty with
    // the year summary, a statement's entries, and the entries behind a figure.
    // Twenty-two with an account's reconciliations and the entries of one.
    // Twenty-five with a year of budgets, what each category has cost, and what
    // was moved between budgets.
    expect(checked).toBe(25);
  });
});

/**
 * Two rules that are one subject: a thing you can reach with the keyboard has
 * to show that you have, and a thing that scrolls has to leave room for what
 * sticks over it.
 */
describe("focus and the sticky layers", () => {
  it("shows a focus indicator where the picker's own input cannot", () => {
    const focusRules = parsed.filter((rule) => /:focus(-visible|-within)?\b/.test(rule.selector));
    const covered = focusRules.map((rule) => rule.selector).join(" ");
    // The file picker's own input is visually hidden, so the wrapper takes it.
    // Which focusable kinds the shared ring names is "the shared focus ring"
    // below, read as entries: this used to check them here as substrings, and
    // `"a"` and `"input"` appear in nearly any selector, so removing either from
    // the ring stayed green.
    expect(covered).toContain(".file-drop:focus-within");
  });

  it("leaves room under whatever sticks over a scroller", () => {
    const sticky = parsed.filter((rule) => /position:\s*(sticky|fixed)/.test(rule.body));
    expect(sticky.length).toBeGreaterThan(0);
    // Two scrollers hold all of them: the document, and the modal's own card.
    // SC 2.4.11 — without this a row scrolled to by keyboard lands underneath
    // the bar that is stuck over it, which is the case `.merge-panel` is.
    const padded = parsed
      .filter((rule) => /scroll-padding/.test(rule.body))
      .flatMap((rule) => selectorsOf(rule.selector));
    expect(padded).toContain("html");
    expect(padded).toContain(".modal-card");
  });

  /**
   * Each region that sticks or is fixed, paired with what keeps a focused
   * control out from under it. web.md 9.7 said the check above did this, and
   * it did not: it asks that two scrollers carry padding, so the skip link was
   * never in 9.7's table and the house ad's bar arrived as a tenth region with
   * nothing failing. A register is the pairing, so the next region has to say
   * which scroller clears it, or why nothing has to.
   */
  const CLEARED_BY: Record<
    string,
    { by: "html" | ".modal-card" | "ads.tsx" | "components.tsx" | "nothing"; why: string }
  > = {
    ".sidebar": {
      by: "nothing",
      why: "Beside the content above 780px, and below it a drawer that makes the page inert while it is open.",
    },
    ".row-menu-popover": {
      by: "nothing",
      why: "Open only while somebody is using it, and closed by any scroll, so nothing is scrolled into view under it.",
    },
    ".modal": { by: "nothing", why: "In the top layer, with the page behind it inert." },
    ".modal-header": { by: ".modal-card", why: "Sticks to the top of the modal's own scroller." },
    ".import-preview": { by: "html", why: "Sticks 20px from the top of the document." },
    ".merge-panel": {
      by: "components.tsx",
      why: "Sticks to the top of the document, under the mobile header where there is one, at a height that changes with width, with the reason under Merge and with text spacing, so the top padding is measured rather than written.",
    },
    ".selection-bar": {
      by: "components.tsx",
      why: "Sticks where the merge panel does, over the rows it acts on, and is as many lines as its buttons need, so it is measured the same way.",
    },
    ":where(.table-wrap:not(.stacked-rows)) .data-table :where(tr > th:first-child:not(.checkbox-cell))":
      {
        by: "nothing",
        why: "The name of a row, at the left of a table that scrolls sideways. What passes under it is figures, and none of them takes focus.",
      },
    ":where(.table-wrap:not(.stacked-rows)) .data-table :where(tr > .row-actions:last-child)": {
      by: "nothing",
      why: "The buttons at a row's end, held at the right of the same table over the same figures.",
    },
    ":where(.table-wrap:not(.stacked-rows)) .data-table :where(tr > th:last-child:has(> .sr-only))":
      {
        by: "nothing",
        why: "The heading over those buttons, which holds nothing but its hidden name.",
      },
    ".row-words p": {
      by: "nothing",
      why: "What a budget says in words, on a line of its own and held at the left of the same kind of table. Nothing in it takes focus, and nothing passes under it.",
    },
    ".budget-year-section span": {
      by: "nothing",
      why: "Which budgets the rows under it are, held at the left of a table that scrolls sideways. It is words in a row of its own, with no figure and no control in it.",
    },
    ".skip-link": { by: "nothing", why: "Shown only while it is the focused control itself." },
    ".nav-scrim": { by: "nothing", why: "Over the page only while the drawer makes it inert." },
    ".mobile-header": { by: "html", why: "Sticks to the top of the document below 780px." },
    ".ad-slot:has(> .house-ad)": {
      by: "ads.tsx",
      why: "Sticks to the foot, at a height that changes with width and text spacing, so the bottom padding is measured rather than written.",
    },
  };

  it("names what keeps focus clear of every region that sticks or is fixed", () => {
    const regions = [
      ...new Set(
        parsed
          .filter((rule) => /position:\s*(sticky|fixed)/.test(rule.body))
          .flatMap((rule) => selectorsOf(rule.selector)),
      ),
    ];
    expect(
      regions.filter((region) => !(region in CLEARED_BY)),
      "a sticky or fixed region with nothing named to keep focus clear of it",
    ).toEqual([]);
    expect(
      Object.keys(CLEARED_BY).filter((region) => !regions.includes(region)),
      "a register entry for a region the stylesheet no longer has",
    ).toEqual([]);

    const padded = parsed
      .filter((rule) => /scroll-padding/.test(rule.body))
      .flatMap((rule) => selectorsOf(rule.selector));
    const ads = readFileSync(path.join(repoRoot, "src/client/ads.tsx"), "utf8");
    const components = readFileSync(path.join(repoRoot, "src/client/components.tsx"), "utf8");
    for (const [region, { by }] of Object.entries(CLEARED_BY)) {
      if (by === "html" || by === ".modal-card") {
        expect(padded, `${region} is cleared by ${by}'s scroll-padding`).toContain(by);
      }
      if (by === "ads.tsx") {
        expect(ads, `${region} is cleared by the padding ads.tsx measures`).toMatch(
          /scrollPaddingBottom\s*=/,
        );
      }
      if (by === "components.tsx") {
        expect(components, `${region} is cleared by the padding components.tsx measures`).toMatch(
          /scrollPaddingTop\s*=/,
        );
      }
    }
  });
});

/**
 * Every `<PageHeader … />` in a file, as source text.
 *
 * Scanned rather than parsed, and the brace count is what makes that safe: an
 * attribute's arrow function, a template literal and a nested element all sit
 * inside `{…}`, so the element's own closing `>` is the only one at depth zero.
 * Double-quoted attributes are stepped over whole, because a `>` inside one is
 * text rather than markup.
 *
 * Block comments come out first. A JSX comment is a block comment wrapped in
 * braces, so the depth count survives it — but its prose quotes are paired with
 * nothing, and one of them would otherwise swallow the rest of the element.
 */
function pageHeaders(source: string) {
  const text = source.replaceAll(/\/\*[\s\S]*?\*\//g, "");
  const elements: string[] = [];
  for (const opening of text.matchAll(/<PageHeader\b/g)) {
    let depth = 0;
    let index = opening.index;
    while (index < text.length) {
      const char = text[index];
      if (char === '"') index = text.indexOf('"', index + 1);
      else if (char === "{") depth += 1;
      else if (char === "}") depth -= 1;
      else if (char === ">" && depth === 0) {
        elements.push(text.slice(opening.index, index + 1));
        break;
      }
      if (index < 0) break;
      index += 1;
    }
  }
  return elements;
}

/** What one attribute of that element was given: its string, or its `{…}`. */
function attribute(element: string, name: string) {
  const at = element.indexOf(`${name}=`);
  if (at < 0) return undefined;
  const value = element.slice(at + name.length + 1);
  if (value.startsWith('"')) return value.slice(1, value.indexOf('"', 1));
  let depth = 0;
  for (let index = 0; index < value.length; index += 1) {
    if (value[index] === "{") depth += 1;
    else if (value[index] === "}" && (depth -= 1) === 0) return value.slice(1, index);
  }
  return undefined;
}

/**
 * What goes in a page header's two open slots, which 7.5 left to whoever was
 * writing the page.
 *
 * Three pages drifted, one into each silence. Duplicate review wrapped its
 * three controls in a `<div>`, which is invisible until a phone: the rule that
 * makes header buttons full width is
 * `.page-heading > .page-actions .button { flex: 1 }` and a wrapper takes the
 * full width for itself, so that one page's controls huddled at the left while
 * Staged's and Templates' stretched. Payee detail put a 36px green tile in the
 * slot, which at the same width is a small green square alone on a row. And
 * account detail put `account.data.institution` in the description, so the page
 * read "Chase" where its three siblings read a sentence.
 */
describe("a page header's slots", () => {
  const headers = globSync("src/client/**/*.tsx").flatMap((path) =>
    pageHeaders(readFileSync(path, "utf8")).map((element) => ({ path, element })),
  );

  it("takes controls and status in actions, never a container element", () => {
    const offenders: string[] = [];
    let examined = 0;
    for (const { path, element } of headers) {
      const actions = attribute(element, "actions");
      if (actions === undefined) continue;
      examined += 1;
      // Every HTML tag but `<a>`, which is how a link that looks like a button
      // is written — the CSV export, and the queue navigation on Duplicate
      // review. A capitalised tag is a component and is left alone, which is
      // the hole `web.md` 7.5 records: decoration arriving as `<Avatar />`
      // rather than as a `<span>` walks past this.
      const container = actions.match(/<(?!a[\s/>])[a-z][\w-]*/);
      if (container) offenders.push(`${path}: ${container[0]}`);
    }
    expect(offenders, "the slot takes buttons and badges as direct children").toEqual([]);
    expect(examined, "no actions slot found, so this examined nothing").toBeGreaterThan(6);
  });

  it("takes authored copy in description, never a value from the server", () => {
    const offenders: string[] = [];
    let examined = 0;
    for (const { path, element } of headers) {
      const description = attribute(element, "description");
      if (description === undefined) continue;
      examined += 1;
      // `.data` is the proxy, and it is the right one here: every page in this
      // app reads its server state off a TanStack Query handle, so a
      // description that touches one is a description built from a fetched
      // value. A fact that varies belongs in a `Badge` in `actions`.
      if (/\.data\b/.test(description)) offenders.push(`${path}: ${description.trim()}`);
    }
    expect(offenders, "a varying fact is a Badge in actions, not the description").toEqual([]);
    expect(examined, "no description slot found, so this examined nothing").toBeGreaterThan(6);
  });
});

describe("a filter bar", () => {
  /**
   * Templates wrapped its Type filter in a `Field`, which stacks a visible
   * label above the control and made it twenty pixels taller than the search
   * box beside it — which `align-items: center` then rendered as two boxes at
   * two heights. Every other filter in the app was already a bare control with
   * an `aria-label`.
   *
   * A filter is not a form field: it takes effect on change, has no error
   * state, no required state, no submit, and never appears in an error summary.
   */
  it("wraps no control in a Field", () => {
    const offenders: string[] = [];
    for (const path of globSync("src/client/**/*.tsx")) {
      const source = readFileSync(path, "utf8");
      // One class, because there is one now: `.toolbar` and
      // `.category-toolbar` were the same bar under two more names, at a
      // second gap and with no wrap, and both are deleted.
      for (const match of source.matchAll(/className="filter-bar"([\s\S]*?)\n {6}<\/div>/g)) {
        if (match[1]!.includes("<Field")) offenders.push(path);
      }
    }
    expect(offenders, "a filter takes a bare control and an aria-label").toEqual([]);
    // And the bar is on the pages it should be on, so a rename cannot leave
    // this reading nothing.
    const bars = globSync("src/client/**/*.tsx").filter((path) =>
      readFileSync(path, "utf8").includes('className="filter-bar"'),
    );
    expect(bars.length, "no filter bars found, so this examined nothing").toBeGreaterThan(6);
  });

  /** `web.md` 7.6. Staged had a checkbox put between two of its selects. */
  it("puts its selects before its checkboxes", () => {
    const offenders: string[] = [];
    let withBoth = 0;
    for (const path of globSync("src/client/**/*.tsx")) {
      const source = readFileSync(path, "utf8");
      for (const match of source.matchAll(/className="filter-bar"([\s\S]*?)\n {6}<\/div>/g)) {
        const box = match[1]!.search(/type="checkbox"|<UncategorizedOnly/);
        const select = Math.max(
          ...["<Select", "<AccountFilter", "<TagFilter", "<SavedFilters"].map((control) =>
            match[1]!.lastIndexOf(control),
          ),
        );
        if (box < 0 || select < 0) continue;
        withBoth += 1;
        if (box < select) offenders.push(path);
      }
    }
    expect(offenders).toEqual([]);
    expect(withBoth, "no bar has both, so this examined nothing").toBeGreaterThan(1);
  });
});

/**
 * A page-prefixed class is used on that page and nowhere else.
 *
 * `web.md` 6.3 asks for a class named for its component rather than for a page,
 * and `.settings-note` was the counter-example: named after the page it was born
 * on and then used 26 times across eight files, none of them Settings. It is a
 * `Note` component now, and this is what would have said so — the drift is
 * invisible from any one file, because every use of it looks local.
 *
 * The prefix comes from the page's own filename, so a new page is covered the
 * day it is added rather than the day somebody remembers.
 */
describe("a page-scoped class", () => {
  /**
   * Utilities, which are legitimately used everywhere, and the four are the
   * four `web.md` 6.3 names. A fifth has to come here and argue.
   */
  const UTILITIES = new Set(["align-right", "nowrap", "subtle", "sr-only"]);

  /**
   * Names that read like a page's and belong to a component, one line each.
   *
   * This is a register rather than a rule, because the distinction the rule
   * draws — is this class named for a *page* or for a *component that happens
   * to share the page's word* — is a judgement no pattern makes. `.settings-note`
   * was named for a page and used on eight files; `.transaction-cell` is named
   * for the register and appears wherever the register does. Nothing structural
   * tells them apart: `.settings-note` was used on its own page too.
   *
   * And a reason here has to be true. Two were not: `.account-icon` was "an
   * account's colored glyph, wherever an account is listed" and drew the
   * category and payee glyphs too, and `.transaction-payee` was "the same
   * register" and wrapped an account, a category, a next date and a reminder.
   * Both were renamed for what they do — `.record-icon` and `.cell-with-badge`
   * — which is the answer to a false reason, and neither is a page's word, so
   * neither needs a line here.
   *
   * The value is that a *new* off-page use has to be classified here, which is
   * the reading `.settings-note` never got in 26 uses across four releases.
   */
  const COMPONENTS = new Map([
    ["budget-display", "The budget section the dashboard and the budgets page share"],
    ["budget-report", "Same section, same reason"],
    ["budget-progress", "The bar inside it"],
    ["budget-bar", "The bar inside it"],
    ["budget-period-group", "One period's categories, grouped under the period's own line"],
    ["budget-category-row", "A budgeted group or category, inside a period's group"],
    ["import-batches", "The import-batch list, read by the staged queue as well"],
    ["template-blank", "A template's unfilled field, shown wherever one is applied"],
    ["account-mini-list", "The dashboard's compact account list"],
    [
      "dashboard-detail-grid",
      "The two panels under one currency's figures, in the part the Overview and the example share",
    ],
    ["account-mini-group", "One type's accounts inside it"],
    ["account-mini-heading", "Same list"],
    ["account-mini-row", "Same list"],
    [
      "activity-list",
      "The history of a ledger, an agent or one transaction, which three places draw through `ActivityList`",
    ],
    ["activity-row", "One entry of it"],
    ["activity-icon", "Who made that entry, drawn"],
    ["account-register", "The register of one account's entries, on its detail page"],
    ["account-transactions", "Same register, and the category detail page shows one too"],
    ["recurrence-preview", "A schedule's next few dates, previewed in the form as well"],
    ["recurrence-preview-label", "Same preview"],
    ["report-tabs", "The way between the reports, on all three pages that draw one"],
    ["report-tab", "One of them"],
    ["report-row-link", "A link inside a report's row name, on each page with such a row"],
    ["transaction-cell", "A cell in the transaction register, wherever the register appears"],
    ["transaction-icon", "Same register"],
    [
      "category-picker",
      "The half-typed-category control, in every form that files an entry (6.1 lists it)",
    ],
    ["tags-input", "The box a tag is typed in, in every form and mass edit that takes one"],
    ["category-legs", "A split entry's legs, in the transaction and template forms"],
    ["category-leg", "One of those legs"],
    ["category-leg-tags", "The tags on one leg, under it in the same form"],
    ["category-legs-footer", "The legs' total line"],
    ["category-legs-remainder", "What is left to allocate across them"],
    ["transaction-type", "The deposit/withdrawal/transfer choice, in every form that asks"],
    ["transaction-type-grid", "Same choice"],
    [
      "settings-grid",
      "Settings' two-column card layout, which the plan tab is a second page of rather than a different shape",
    ],
    ["settings-column", "One of those two columns"],
    [
      "settings-tabs",
      "The strip across the Settings section, in components.tsx because Settings and the plan tab are two pages of it",
    ],
    ["settings-tab", "One tab in that strip"],
  ]);

  it("is used on the page it is named for and nowhere else", () => {
    const pages = globSync("src/client/pages/*.tsx");
    // Both spellings, because pages disagree about which they use.
    // `AccountsPage.tsx` names its classes `.account-card`, singular, and
    // `SettingsPage.tsx` names its `.settings-section`, plural. Deriving only
    // the singular is why a `.settings-` class dropped on the dashboard went
    // unnoticed by the first version of this check.
    //
    // And the singular has to be the English one. Stripping a trailing `s`
    // turns `categories` into `categorie`, which matches nothing — so no
    // `.category-` class was ever examined and the whole family walked past
    // this check unclassified onto four pages. A check that derives its own
    // population silently examines none when the derivation is wrong, which
    // is the shape 17 is about.
    const singular = (word: string) =>
      word.endsWith("ies") ? `${word.slice(0, -3)}y` : word.replace(/s$/, "");
    const prefixesOf = (path: string) => {
      const stem = path
        .slice(path.lastIndexOf("/") + 1)
        .replace(/Page\.tsx$/, "")
        .replace(/([a-z])([A-Z])/g, "$1-$2")
        .toLowerCase();
      return [...new Set([stem, singular(stem)])].filter((one) => one.length >= 4);
    };
    const strays: string[] = [];
    let checked = 0;
    for (const page of pages) {
      const prefixes = prefixesOf(page);
      if (prefixes.length === 0) continue;
      checked += 1;
      // Not inside a longer name: `budget-category-row` is a `budget-` class
      // and matching `category-row` within it reports the dashboard for a
      // class it does not use.
      const used = new RegExp(`(?<![\\w-])(?:${prefixes.join("|")})-[a-z-]+`, "g");
      for (const other of globSync("src/client/**/*.tsx")) {
        if (other === page) continue;
        const source = readFileSync(other, "utf8");
        // A class name inside a comment is a comment about it. Every docstring
        // here that explains a rename names the class it replaced, which is
        // the reason to keep the comment rather than a reason to fail.
        const code = source.replaceAll(/\/\*[\s\S]*?\*\/|\/\/[^\n]*/g, "");
        for (const match of code.matchAll(used)) {
          const name = match[0];
          if (UTILITIES.has(name) || COMPONENTS.has(name)) continue;
          // The longer name is the page it is for: `budget-year-cell` belongs to
          // the year of budgets, and only starts like one of Budgets' own.
          if (
            prefixesOf(other).some(
              (own) =>
                (name === own || name.startsWith(`${own}-`)) &&
                prefixes.every((prefix) => own.length > prefix.length),
            )
          ) {
            continue;
          }
          // A real class rather than a word that happens to start the same way.
          // Keyed on the stylesheet and not on "does its own page use it too":
          // that guard let the worse case through, a `.settings-` class used on
          // the dashboard and *not* on Settings at all.
          if (!css.includes(`.${name}`)) continue;
          strays.push(`${other} uses ${name}, which belongs to ${page}`);
        }
      }
    }
    expect(checked).toBeGreaterThan(8);
    expect(
      [...new Set(strays)],
      "name it for its component, not for a page — or say which it is in COMPONENTS",
    ).toEqual([]);
    // Every register entry still earns its place. One left behind after the
    // class it excused was renamed is the register drifting the way the class
    // did.
    const everything = globSync("src/client/**/*.tsx")
      .map((path) => readFileSync(path, "utf8"))
      .join("\n");
    const stale = [...COMPONENTS.keys()].filter((name) => !everything.includes(name));
    expect(stale, "these are excused and unused").toEqual([]);
    // And 6.3 states its size, which said twenty-one through ten additions.
    const WORDS: Record<number, string> = {
      30: "thirty",
      33: "thirty-three",
      34: "thirty-four",
    };
    const guide = readFileSync("docs/standards/web.md", "utf8").replaceAll(/\s+/g, " ");
    expect(guide).toContain(
      `register of the ${WORDS[COMPONENTS.size] ?? COMPONENTS.size} that are components`,
    );
  });
});

/**
 * Full height means the viewport somebody actually has.
 *
 * `100vh` is the *largest* viewport height, so on a mobile browser with a
 * retracting toolbar it is taller than what is on screen and the bottom of the
 * page cannot be reached until the toolbar hides itself. The modal was where it
 * mattered: `max-height: calc(100vh - 28px)` put a tall form's last field and
 * its submit button below the fold.
 *
 * `vw` is deliberately not in scope. Nothing retracts horizontally, so the two
 * `100vw` in the modal's width arithmetic are correct as they are.
 */
describe("a full-height rule", () => {
  it("measures the dynamic viewport", () => {
    const offenders = css
      .split("\n")
      .map((line, index) => ({ line, at: index + 1 }))
      .filter(({ line }) => /\b\d+vh\b/.test(line) && !/^\s*(?:\/\*|\*)/.test(line))
      .map(({ line, at }) => `styles.css:${at} ${line.trim()}`);
    expect(offenders, "use dvh, which is the viewport as it is now").toEqual([]);
    // And there are heights to have got wrong: an empty result here would mean
    // the stylesheet stopped setting one rather than that it sets them well.
    expect([...css.matchAll(/\b\d+dvh\b/g)].length).toBeGreaterThan(4);
  });
});

/**
 * Tabular figures are a property of a table cell, not of one class on it.
 *
 * `web.md` 9.3 says header alignment, cell alignment and tabular figures
 * travel together, and the selector said otherwise twice over. It was
 * `.data-table td.align-right` first, so a `<th className="align-right">` got
 * the alignment and not the figures. Keyed on `.align-right` it still missed
 * three things: 10.4 wants them on dates and no date column had them, a money
 * table that is not a `.data-table` — the CSV preview — got none at all, and a
 * cell holding a button was switching the feature on for no digits.
 *
 * `font-variant-numeric` touches digits alone, so naming every cell costs a
 * column of words nothing and takes the decision off the call site.
 */
describe("a table cell", () => {
  it("gets tabular figures whether or not it is right-aligned", () => {
    for (const selector of [".data-table :is(th, td)", ".preview-table :is(th, td)"]) {
      expect(css, `${selector} should carry the figures`).toContain(selector);
    }
    const rule = css.slice(css.indexOf(".data-table :is(th, td),"));
    expect(rule.slice(0, rule.indexOf("}"))).toContain("font-variant-numeric: tabular-nums");
    // And the alignment utility means alignment alone, so a cell holding a row
    // of buttons is not a numeric column as far as a grep is concerned.
    const align = css.slice(css.indexOf("\n.align-right {"));
    expect(align.slice(0, align.indexOf("}"))).not.toContain("font-variant-numeric");
  });
});

/**
 * `web.md` 13.2, SC 2.4.7, read as tokens rather than as a substring.
 *
 * The check above joins every focus selector into one string and asks whether
 * each kind appears in it, and `"a"` and `"input"` appear in nearly anything —
 * so deleting `a`, `input` or `summary` from the shared rule stayed green. This
 * reads the `:is(…)` list of the rule that draws the ring and requires each
 * kind as a whole entry, and the rule to draw something.
 */
describe("the shared focus ring", () => {
  it("names every focusable kind as an entry of its own, and draws an outline", () => {
    const ring = parsed.find((rule) => /^:is\([^)]*\):focus-visible\b/.test(rule.selector.trim()));
    expect(ring, "the shared :is(…):focus-visible rule").toBeDefined();
    const kinds = /^:is\(([^)]*)\)/
      .exec(ring!.selector.trim())![1]!
      .split(",")
      .map((entry) => entry.trim());
    for (const kind of ["button", "a", "summary", "input", "select", "textarea", "[tabindex]"]) {
      expect(kinds, `${kind} can take focus and shows nothing`).toContain(kind);
    }
    expect(ring!.body).toMatch(/outline:\s*\d+px solid/);
  });
});
