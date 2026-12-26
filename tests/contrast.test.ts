import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { blocks, stylesheet, tokensIn, type Block } from "./support/css.js";

/**
 * Contrast, computed from the token values rather than quoted from a table.
 *
 * `web.md` sections 2.1, 2.2 and 11.1 publish twenty ratios, and every one of
 * them was worked out by hand and typed in. Two things follow. A pair somebody
 * adds is not in the table, so nothing looks at it. And a token whose value
 * moves silently invalidates every row that mentions it — the table records
 * what the palette was on the day somebody measured it.
 *
 * So this derives the pairs instead of listing them: every rule that sets both
 * a color and a background gets checked, in both themes. That is the version
 * worth having. The guide proposed an enumerated list of sanctioned pairs, and
 * all twenty of those reproduce exactly — an enumerated check would have caught
 * nothing, and the one real failure it found (`::selection` at 2.59:1 in dark)
 * was a pair nobody had thought to enumerate.
 *
 * WCAG 2.2 SC 1.4.3 for text, SC 1.4.11 for the rest, and the 2.x ratio rather
 * than APCA — section 2 of the guide says why.
 */

const css = stylesheet();

/** The relative luminance of an `#rrggbb`, per WCAG 2.x. */
function luminance(hex: string) {
  const channel = (pair: string) => {
    const value = Number.parseInt(pair, 16) / 255;
    return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
  };
  const body = hex.replace("#", "");
  return (
    0.2126 * channel(body.slice(0, 2)) +
    0.7152 * channel(body.slice(2, 4)) +
    0.0722 * channel(body.slice(4, 6))
  );
}

const ratio = (left: string, right: string) => {
  const [high, low] = [luminance(left), luminance(right)].sort((a, b) => b - a) as [number, number];
  return (high + 0.05) / (low + 0.05);
};

/**
 * The two palettes, read from the blocks that declare them.
 *
 * The light one is bare `:root`; the dark one is `:root` under the
 * `prefers-color-scheme` media query. The attribute block says the same thing
 * as the media block — `tests/theme-tokens.test.ts` holds that — so checking
 * one of the two is checking both.
 */
const light = tokensIn(css, (block) => block.context.length === 0 && block.selector === ":root");
const dark = tokensIn(css, (block) =>
  block.context.some((at) => at.includes("prefers-color-scheme: dark")),
);

/** A `var(--name)` reference resolved in one palette, or null for anything else. */
function resolve(value: string, palette: Record<string, string>): string | null {
  const reference = /^var\(\s*(--[a-z0-9-]+)\s*\)$/i.exec(value.trim());
  if (!reference) return /^#[0-9a-f]{6}$/i.test(value.trim()) ? value.trim() : null;
  const resolved = palette[reference[1]!];
  return resolved && /^#[0-9a-f]{6}$/i.test(resolved) ? resolved : null;
}

const declaration = (block: Block, property: RegExp) => {
  const found = [...block.body.matchAll(/(?:^|[;{])\s*([a-z-]+)\s*:\s*([^;]+)/g)].filter((one) =>
    property.test(one[1]!),
  );
  return found.at(-1)?.[2]?.trim() ?? null;
};

/**
 * Text is 4.5:1; everything else is 3:1.
 *
 * A rule painting an icon or a bar is not text even when it sets `color`, so
 * the threshold follows the font size where the rule declares one, and
 * otherwise assumes text — the stricter of the two, which is the right default
 * for a check that is deciding on incomplete information.
 */
const LARGE_TEXT_PX = 24;

/**
 * Pairs that are correct and that a two-color reading cannot see.
 *
 * Named individually with the reason, because a blanket skip is how a check
 * like this stops meaning anything.
 */
const COMPOSITED = new Set([
  // `--art-veil` is a translucent wash over `.auth-art`'s gradient, not over
  // `--ground`. Reading it against the token underneath computes 1.00:1 and
  // says nothing about what a person sees.
  ".auth-ledger-card",
]);

describe("contrast, from the tokens", () => {
  it("reads both palettes", () => {
    // If either map came back empty every assertion below would pass by
    // examining nothing, which is the failure mode this whole file is about.
    expect(Object.keys(light).length).toBeGreaterThan(50);
    expect(Object.keys(dark).length).toBeGreaterThan(50);
  });

  it("gives every rule that paints text on a fill enough contrast, in both themes", () => {
    const failures: string[] = [];
    for (const [name, palette] of [
      ["light", light],
      ["dark", dark],
    ] as const) {
      for (const block of blocks(css)) {
        if (block.selector.startsWith("@") || block.selector.startsWith(":root")) continue;
        if (COMPOSITED.has(block.selector.trim())) continue;
        const color = declaration(block, /^color$/);
        const fill = declaration(block, /^background(-color)?$/);
        if (!color || !fill) continue;
        const foreground = resolve(color, palette);
        // A gradient, a keyword or a color-mix resolves to nothing, and a pair
        // this cannot read is a pair it must not judge.
        const background = resolve(fill, palette);
        if (!foreground || !background) continue;
        const size = declaration(block, /^font-size$/);
        const pixels = size ? Number.parseFloat(size) : 13;
        const weight = Number.parseInt(declaration(block, /^font-weight$/) ?? "400", 10);
        const large = pixels >= LARGE_TEXT_PX || (pixels >= 18.66 && weight >= 700);
        const required = large ? 3 : 4.5;
        const measured = ratio(foreground, background);
        if (measured + 0.005 < required) {
          failures.push(
            `${name}: ${block.selector} is ${measured.toFixed(2)}:1, needs ${required}:1`,
          );
        }
      }
    }
    expect(failures).toEqual([]);
  });

  /**
   * The pairs the guide publishes, checked against the palette rather than
   * against the last person to recompute them.
   *
   * Every one of these appears in a table in `web.md`. If a token moves, this
   * says so and names the row to update.
   */
  it("keeps the published non-text pairs above 3:1", () => {
    const pairs: [string, string][] = [
      ["--line-strong", "--surface"],
      ["--line-strong", "--ground"],
      ["--focus-ring", "--surface"],
      ["--focus-ring", "--ground"],
      ["--green-line-strong", "--surface-soft"],
      ["--green-fill", "--track"],
    ];
    const failures: string[] = [];
    for (const [name, palette] of [
      ["light", light],
      ["dark", dark],
    ] as const) {
      for (const [front, back] of pairs) {
        const measured = ratio(palette[front]!, palette[back]!);
        if (measured < 3) failures.push(`${name}: ${front} on ${back} is ${measured.toFixed(2)}:1`);
      }
    }
    expect(failures).toEqual([]);
  });

  /**
   * The focus ring's two figures, which `web.md` 13.1 prints as facts.
   *
   * 13.1 is Binding on SC 1.4.11 and says of itself "*Not checked
   * mechanically.* The two ratios above are hand-computed, and the contrast
   * test in 17.2 item 1 is what would hold them." Both halves of that were
   * already stale: this file exists and has been deriving
   * `ratio(--focus-ring, --surface)` in both themes in the check above since it
   * was written, and 17.2 item 1 is the spacing and radius scales rather than
   * contrast, so the pointer went to the wrong item.
   *
   * What was genuinely unheld is the precision. The check above asks only that
   * the pair clears 3:1, and at 5.08 and 9.70 a token could move a long way —
   * light could fall to 3.01 — while that stayed green and 13.1 went on
   * printing numbers nobody had recomputed. The obligation is met either way;
   * it is the published sentence that could drift, and a guide whose figures
   * are wrong is the thing this repository has been bitten by repeatedly.
   *
   * So the figures are read out of the sentence that claims them rather than
   * copied here. A token that moves fails this and names the row to update, and
   * so does an edit to the sentence that the palette does not support — which
   * is the direction a second copy in a test file could never catch.
   */
  it("measures the focus ring at the two ratios 13.1 publishes", () => {
    // Whitespace collapsed first: the sentence is wrapped across two lines in
    // the guide, and a pattern that assumed single spaces would report the
    // ratios missing rather than wrong — a check that fails for the wrong
    // reason teaches the next reader to loosen it.
    const guide = readFileSync("docs/standards/web.md", "utf8").replaceAll(/\s+/g, " ");
    const claim =
      /`--focus-ring` measures ([\d.]+):1 light and ([\d.]+):1 dark against `--surface`/.exec(
        guide,
      );
    expect(claim, "web.md 13.1 no longer states the two focus-ring ratios").not.toBeNull();

    expect(ratio(light["--focus-ring"]!, light["--surface"]!).toFixed(2)).toBe(claim![1]);
    expect(ratio(dark["--focus-ring"]!, dark["--surface"]!).toFixed(2)).toBe(claim![2]);
  });

  /**
   * The one ring drawn in another color, held to the reason 13.1 gives for it.
   *
   * The house ad's button sits on the bar's green, where the light theme's
   * ring falls under 3:1, so the bar draws it in `--art-bar` instead. Both
   * figures are read out of 13.1's sentence, and the ordinary ring is held to
   * failing there: an exception whose reason has gone is one somebody should
   * delete, and nothing else would say so.
   */
  it("measures the house ad's ring at the figures 13.1 gives for the exception", () => {
    const guide = readFileSync("docs/standards/web.md", "utf8").replaceAll(/\s+/g, " ");
    const claim =
      /`--art-bar` measures ([\d.]+):1 against `--art-base`, where the light `--focus-ring` measures ([\d.]+):1/.exec(
        guide,
      );
    expect(claim, "web.md 13.1 no longer states the exception's two ratios").not.toBeNull();
    for (const palette of [light, dark]) {
      expect(ratio(palette["--art-bar"]!, palette["--art-base"]!).toFixed(2)).toBe(claim![1]);
    }
    expect(ratio(light["--focus-ring"]!, light["--art-base"]!).toFixed(2)).toBe(claim![2]);
    expect(Number(claim![2]), "the ordinary ring fails on the bar").toBeLessThan(3);
    const ring = blocks(css).find(
      (block) => block.selector === ".house-ad .button-primary.house-ad-cta:focus-visible",
    );
    expect(ring?.body, "the bar's button draws its ring in --art-bar").toMatch(
      /outline-color:\s*var\(--art-bar\)/,
    );
  });

  /**
   * A fade is a contrast change nothing above can see.
   *
   * The checks above measure a rule that names both a color and a fill, and
   * opacity names neither: `.row-deleted { opacity: 0.5 }` took every piece of
   * text in a voided row under 4.5:1 — the amounts to about 2.3, its own
   * "Deleted" badge to 1.91 — and an archived account card at 0.65 took its
   * labels to 2.63, all while this file passed. A voided entry is content
   * somebody reads, not a disabled control, so SC 1.4.3's exemption does not
   * reach it, and `web.md` 2.3 listed the fade as one of its cues.
   *
   * So a fade is allowed where the exemption is: on a control that is
   * disabled, which every `:disabled` selector is. Anything else is named
   * below with what it fades and why that holds no text a person must read.
   */
  const FADES_NO_TEXT: Record<string, string> = {
    '.button[aria-disabled="true"]':
      "A button that is working: disabled in all but focus (13.3), so the exemption a disabled control has is the one it needs.",
    '.row-actions button[aria-disabled="true"], .icon-button[aria-disabled="true"]':
      "The same in a row and on a dialog's Close, held while a save runs.",
    '.table-wrap[aria-busy="true"], .metric-grid[aria-busy="true"], .register-body[aria-busy="true"]':
      "Figures and rows still here from the last answer while the next one is read, which is text about to be replaced: for the length of one read, at a fade that leaves an amount in `--ink` at 6:1.",
    "@keyframes updating-appear from":
      "Where “Updating…” starts, so that an answer that comes at once never shows it.",
    "@keyframes busy-pulse 50%":
      "A step of the `busy-pulse` keyframes, which only `.animate-spin` uses: the spinner glyph inside a busy button, under reduced motion.",
    "@keyframes house-ad-drop from":
      "Where an account card in the house ad's drawing starts as it drops in. The drawing is `aria-hidden` and has no text in it; the ad's words beside it never fade.",
    "@keyframes house-ad-fade from":
      "Where the dimmer over the struck-out ad in that drawing starts: a shape fading in over a shape, with no text under either.",
    "@keyframes house-ad-pop from":
      "Where the logo badge in that drawing starts as it pops in. A glyph on a tile, and no text.",
    ":where(.table-wrap:not(.stacked-rows)) .data-table :where(tr > .row-actions:last-child)::before":
      "The shadow a row's pinned actions cast on the figure under them, gone when nothing is under them. A gradient, and no text.",
    ".sort-header svg":
      "The sort arrow beside a column heading: a glyph, whose words are the heading itself and are not faded.",
    ".sort-header:hover svg, .sort-header:focus-visible svg": "The same arrow, while pointed at.",
    ".file-drop input":
      "The native file input, hidden at zero under the drop zone that labels it and takes its clicks.",
  };

  it("fades only a disabled control, or something named that holds no text", () => {
    const fading = blocks(css).filter((block) => {
      const opacity = /(?:^|[;\s])opacity\s*:\s*([\d.]+)/.exec(block.body);
      return opacity !== null && Number(opacity[1]) < 1;
    });
    // A parser that stopped reading would pass on nothing; the disabled
    // families alone are five.
    expect(fading.length).toBeGreaterThan(8);
    // A keyframe step is named with its keyframes, because `from` and `50%`
    // alone name a step of every animation in the file: a register entry for
    // one would excuse the next fade written in any of them.
    const selector = (block: Block) =>
      [...block.context.filter((at) => at.startsWith("@keyframes")), block.selector]
        .join(" ")
        .replaceAll(/\s+/g, " ");
    const unexplained = fading
      .filter((block) => !block.selector.split(",").every((part) => part.includes(":disabled")))
      .filter((block) => !(selector(block) in FADES_NO_TEXT))
      .map(selector);
    expect(unexplained).toEqual([]);
    const fadingSelectors = new Set(fading.map(selector));
    expect(Object.keys(FADES_NO_TEXT).filter((entry) => !fadingSelectors.has(entry))).toEqual([]);
  });

  /**
   * `web.md` 2.3, Binding on SC 1.4.1: a chosen or current thing is told apart
   * by more than its hue.
   *
   * Two were not. The sidebar's current page changed only its text and fill
   * color, 1.01:1 and 1.13:1 in lightness from its neighbours, and the chosen
   * transaction type only its border, text and fill color, on the control every
   * entry form opens with. A rule that marks a state — a class or attribute that
   * says active, selected, sorted, current, checked or pressed — has to set at
   * least one property that is not a color — itself, or in a rule on
   * something inside the same state: a sorted column heading's cue is its
   * arrow coming to full strength, which is a rule on the arrow.
   */
  const NOT_A_STATE = new Set([".active-account-choices"]);
  const BEYOND_HUE =
    /(?:^|[;\s])(box-shadow|font-weight|border-width|border-style|outline|text-decoration|opacity|content)\s*:/;

  it("marks a chosen or current thing by more than its hue", () => {
    const STATE =
      /^.*?(\.(active|selected|sorted|current)\b|\[aria-(current|checked|pressed|selected)[^\]]*\]|:checked)/;
    const states = blocks(css)
      .filter((block) => STATE.test(block.selector) && !NOT_A_STATE.has(block.selector.trim()))
      .map((block) => ({ block, state: STATE.exec(block.selector)![0].replaceAll(/\s+/g, " ") }));
    expect(states.length).toBeGreaterThanOrEqual(4);
    const beyond = new Set(
      states.filter(({ block }) => BEYOND_HUE.test(block.body)).map(({ state }) => state),
    );
    const hueOnly = states
      .filter(({ block }) => /(?:^|[;\s])(color|background|border-color)\s*:/.test(block.body))
      .filter(({ state }) => !beyond.has(state))
      .map(({ state }) => state);
    expect(hueOnly).toEqual([]);
  });
});

/**
 * `web.md` 11.1, SC 1.4.11: a series is a graphical object a reader has to
 * tell apart from the plot it sits on, so every series token reaches 3:1
 * against the surface a chart is drawn on, in both themes.
 *
 * This file's docstring claimed it and the non-text pairs above held no series
 * token at all, so a palette change could have taken a line below the floor
 * with every test green. Read from the palettes rather than listed, so an
 * eleventh series is measured the day it is added.
 */
describe("a chart's series", () => {
  it("stands 3:1 off the surface it is drawn on, in both themes", () => {
    const failures: string[] = [];
    let measured = 0;
    for (const [name, palette] of [
      ["light", light],
      ["dark", dark],
    ] as const) {
      const series = Object.keys(palette).filter((token) => /^--series-\d+$/.test(token));
      expect(series.length, `${name} has its series`).toBeGreaterThanOrEqual(10);
      // And the gray everything past the tenth is added up in.
      for (const token of [...series, "--line-strong"]) {
        measured += 1;
        const value = ratio(palette[token]!, palette["--surface"]!);
        if (value < 3) failures.push(`${name} ${token} ${value.toFixed(2)}:1`);
      }
    }
    expect(measured).toBeGreaterThanOrEqual(22);
    expect(failures).toEqual([]);
  });
});

/**
 * `web.md` 2.3, SC 1.4.1 again, for a link rather than a state. Links carry no
 * underline by default and take the house green, so inside an error alert a
 * link was green on red — 1.07:1 in lightness — and an error summary's link
 * lines were the plain lines beside them for anybody who cannot tell the hues
 * apart.
 */
describe("a link inside an alert", () => {
  it("is underlined and takes the alert's own color", () => {
    const rule = blocks(css).find((block) => block.selector.trim() === ".alert a");
    expect(rule, ".alert a").toBeDefined();
    expect(rule!.body).toMatch(/text-decoration:\s*underline/);
    expect(rule!.body).toMatch(/color:\s*inherit/);
  });
});

describe("a link in a sentence", () => {
  // Green on the ink around it is 2.50:1 in light and 1.77:1 in dark, and a
  // sentence is where nothing else says which words are the link.
  it("is underlined", () => {
    const rule = blocks(css).find((block) => block.selector.trim() === ":is(p, small) a");
    expect(rule, ":is(p, small) a").toBeDefined();
    expect(rule!.body).toMatch(/text-decoration:\s*underline/);
  });
});

describe("a link in the import's Still to decide box", () => {
  // The same mix of link lines and plain lines as an error summary, in a box
  // that is not an alert, so `.alert a` never reached it and green on --ink
  // was the only cue: 2.50:1 in light, 1.77:1 in dark.
  it("is underlined", () => {
    const rule = blocks(css).find((block) => block.selector.trim() === ".ledger-import-todo a");
    expect(rule, ".ledger-import-todo a").toBeDefined();
    expect(rule!.body).toMatch(/text-decoration:\s*underline/);
  });
});
