import { describe, expect, it } from "vitest";
import { sourceFiles } from "./support/source.js";

/**
 * A control drawn as a picture says what it is to whoever hovers over it.
 *
 * Every one of them had an accessible name, so a screen reader was told and
 * nobody else was: a pencil, a bin and a curled arrow with nothing to say which
 * of them brings a transaction back. `iconName` gives both from one string, and
 * this is what stops the next icon having half of it.
 */
type Control = { at: string; props: string; children: string };

/** Every element that can be pressed, with its attributes and its children. */
const controls: Control[] = sourceFiles("src/client")
  .filter(({ path }) => path.endsWith(".tsx"))
  .flatMap(({ path, code }) =>
    [...code.matchAll(/<(button|Button|a|Link|summary)\b/g)].flatMap((hit) => {
      let index = hit.index + hit[0].length;
      let depth = 0;
      for (; index < code.length; index += 1) {
        const character = code[index]!;
        if (character === '"' && depth === 0) index = code.indexOf('"', index + 1);
        else if (character === "{") depth += 1;
        else if (character === "}") depth -= 1;
        else if (character === ">" && depth === 0) break;
      }
      const props = code.slice(hit.index + hit[0].length, index);
      if (props.trimEnd().endsWith("/")) return [];
      const end = code.indexOf(`</${hit[1]}>`, index);
      return [
        {
          at: `${path}:${code.slice(0, hit.index).split("\n").length}`,
          props,
          children: code.slice(index + 1, end).trim(),
        },
      ];
    }),
  );

/** One icon, or a choice of two, and no word beside it. */
const ICON = String.raw`<[A-Z]\w*\s[^<>]*\/>`;
const iconOnly = controls.filter(({ children }) =>
  new RegExp(String.raw`^(?:${ICON}|\{[^<>]*\?\s*${ICON}\s*:\s*${ICON}\s*\})$`).test(children),
);

describe("a control with nothing but an icon in it", () => {
  it("has a title as well as an accessible name", () => {
    const untitled = iconOnly.filter(
      ({ props }) => !/\biconName\(|\btitle=|\browAction\(/.test(props),
    );
    expect(
      untitled.map(({ at }) => at),
      'spread `iconName("…")` on it in place of `aria-label`',
    ).toEqual([]);
  });

  it("is looking at the icons there are", () => {
    // The guard: a reader that found none would pass the check above.
    expect(iconOnly.length).toBeGreaterThan(15);
    const files = new Set(iconOnly.map(({ at }) => at.split(":")[0]));
    for (const file of ["App", "TransactionBrowser", "pages/StagingPage", "pages/TagsPage"]) {
      expect(files).toContain(`src/client/${file}.tsx`);
    }
  });
});
