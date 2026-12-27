import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { normalizeHumanName } from "../src/shared/names.js";

/**
 * One rule for comparing payee names, spelled in SQL in three places: the
 * function every query calls, and the two indexes built on it.
 *
 * It is the same rule every time — NFKC, trim, collapse whitespace, lower — and
 * a spelling that differs does not raise: it silently fails to match. It was in
 * five places, and one had dropped the NFKC and read "Match the same way payees
 * are compared elsewhere" directly above, so filtering the queue by a payee
 * holding a ligature returned nothing at all. Three of the five are `isPayee`
 * now, and a query that spells its own is what this looks for.
 *
 * The other two are index expressions. Those have to match exactly or the
 * planner will not use the index for the query it was created for — it is not
 * wrong, just quietly useless.
 */
const SPELLED_IN = [
  "src/server/db/schema.ts",
  "src/server/db/schema.ts",
  "src/server/services/payee-sql.ts",
];

const server = path.join(import.meta.dirname, "..", "src/server");
const FILES = readdirSync(server, { recursive: true, encoding: "utf8" })
  .filter((file) => file.endsWith(".ts"))
  .map((file) => `src/server/${file}`)
  .sort();

const read = (file: string) => readFileSync(path.join(import.meta.dirname, "..", file), "utf8");

/**
 * Each SQL normalization, with the column it reads replaced by a placeholder so
 * expressions over different columns compare as equal.
 */
function spellings(source: string) {
  const found: string[] = [];
  // Bounded to one line. Allowing newlines let a lazy match run past the end of
  // one expression and take the tail of the next, so a wrong spelling was
  // reported with the right shape — the extractor agreeing with itself rather
  // than with the file.
  for (const match of source.matchAll(
    /lower\(regexp_replace\((?:trim|btrim)\(([^\n]*?)\),\s*'[^']*',\s*' ',\s*'g'\)\)/g,
  )) {
    const inner = match[1]!;
    const shape = match[0]!
      // The column, whatever it is.
      .replace(inner, inner.includes("NFKC") ? "COLUMN, NFKC" : "COLUMN")
      .replace(/\s+/g, " ");
    found.push(shape);
  }
  return found;
}

describe("comparing payee names", () => {
  const all = FILES.flatMap((file) => spellings(read(file)).map((shape) => ({ file, shape })));

  it("is spelled the same way everywhere it is spelled in SQL", () => {
    expect(all.map((one) => one.file)).toEqual(SPELLED_IN);
    const distinct = [...new Set(all.map((one) => one.shape))];
    expect(
      distinct,
      `spelled ${distinct.length} different ways:\n` +
        all.map((one) => `  ${one.file}: ${one.shape}`).join("\n"),
    ).toHaveLength(1);
  });

  it("normalizes the way the value it compares against is normalized", () => {
    // Both halves have to fold NFKC or a folded parameter never meets an
    // unfolded column.
    expect(all[0]!.shape).toContain("NFKC");
    expect(normalizeHumanName("Café ﬁne")).toBe("café fine");
  });
});
