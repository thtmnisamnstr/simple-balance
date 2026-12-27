import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { repoRoot } from "./support/source.js";

/**
 * The file counts in `docs/standards/code/testing.md`, held against the files.
 *
 * That page opens with two tables of numbers, and they went stale within one
 * release of being written: the tier table said 48 node files when there were
 * 68, and the run table said the default gate covers 812 tests when it covers
 * 1,025. Nobody noticed, because a number in prose is checked by whoever
 * happens to recount it, which is nobody.
 *
 * So the counts that can be recovered from the filesystem are recovered here
 * and compared with what the page claims. The test counts beside them cannot
 * be: `it.each` and a `describe` in a loop each produce a number only a run
 * knows. What is held instead is that the three of them agree with each other
 * and with the sentence that quotes the total, which catches one figure edited
 * on its own and catches nothing at all when somebody edits all three. The page
 * says so about itself where it says what is not checked here.
 */
const GUIDE = path.join(repoRoot, "docs/standards/code/testing.md");

/** Every test file under a repository-relative directory, non-recursive. */
const filesIn = (relative: string): string[] =>
  readdirSync(path.join(repoRoot, relative))
    .filter((name) => /\.(test|spec)\.tsx?$/.test(name))
    .sort();

/**
 * jsdom is chosen per file, so it has to be read out of the file.
 *
 * `vitest.config.ts` sets no global environment, and a `.test.ts` opts in with
 * the `@vitest-environment jsdom` pragma on its first lines. Two do. Counting
 * by extension alone would file both under node and leave the jsdom row two
 * short, which is exactly the kind of near-miss that makes a documented number
 * worse than none.
 */
const isJsdom = (relative: string, name: string): boolean => {
  if (name.endsWith(".tsx")) return true;
  const source = readFileSync(path.join(repoRoot, relative, name), "utf8");
  // The pragma only does anything on a line that opens a comment, which is also
  // what tells it apart from a file that merely mentions it. This one does, two
  // paragraphs up, and reading that as an opt-in filed this test under jsdom and
  // made the node row look one short.
  return /^\s*(?:\/\/|\/\*)[^\n]*@vitest-environment\s+jsdom/m.test(source);
};

/** Every number in one cell of a row whose first cell is `label`. */
const cellNumbers = (guide: string, label: string, column: number): number[] => {
  const row = guide.split("\n").find((line) => line.startsWith(`| ${label} |`));
  if (row === undefined) throw new Error(`testing.md has no row for ${label}`);
  const cells = row.split("|").map((cell) => cell.trim());
  // Cell 2 is `Files` in both tables; the tier table's own `Files` cell is a
  // bare count and the run table's is `105 pass, 51 skip`, so both arrive as a
  // list of the numbers in the cell and the caller says how many it expects.
  // A number, not a run of digits and commas: `106 pass, 51 skip` separates its
  // two numbers with a comma, and a pattern that let one start with a comma read
  // that separator as a third number worth nothing.
  return [...(cells[column] ?? "").matchAll(/\d[\d,]*/g)].map((match) =>
    Number(match[0].replaceAll(",", "")),
  );
};

/** The `Files` column, which is cell 2 in both tables. */
const rowNumbers = (guide: string, label: string): number[] => cellNumbers(guide, label, 2);

/**
 * And the `Tests` column of the run table, which nothing checked.
 *
 * It drifted silently through this workstream: the file counts failed loudly
 * when a test file was added, the test counts beside them stayed wrong until
 * somebody read them. A measured number with no mechanism is a number that
 * decays, and this guide says so about other people's numbers.
 */
const testNumbers = (guide: string, label: string): number[] => cellNumbers(guide, label, 3);

describe("testing.md file counts", () => {
  const guide = readFileSync(GUIDE, "utf8");
  const top = filesIn("tests");
  const jsdom = top.filter((name) => isJsdom("tests", name));
  const node = top.filter((name) => !isJsdom("tests", name));
  const integration = filesIn("tests/integration");
  const browser = filesIn("tests/browser");

  it("names the tiers by the files each one holds", () => {
    expect(rowNumbers(guide, "Unit (node)")).toEqual([node.length]);
    expect(rowNumbers(guide, "Unit (jsdom)")).toEqual([jsdom.length]);
    expect(rowNumbers(guide, "Integration")).toEqual([integration.length]);
    expect(rowNumbers(guide, "Browser")).toEqual([browser.length]);
  });

  it("adds the collected tiers up to what a run reports", () => {
    // `vitest.config.ts` excludes `tests/browser` and nothing else, so a run
    // collects everything above it. Both run-table rows are therefore the same
    // total seen twice: with a database every file passes, and without one the
    // integration files that skip themselves move into the second number.
    const collected = node.length + jsdom.length + integration.length;
    const [withoutDatabase, skipped] = rowNumbers(guide, "`npm test`, no database");
    expect(withoutDatabase! + skipped!).toBe(collected);
    expect(rowNumbers(guide, "`npm test`, database set")).toEqual([collected]);
    expect(rowNumbers(guide, "`npm run test:integration`")).toEqual([integration.length]);

    // And the same arithmetic on the Tests column, which nothing checked until
    // it drifted. The guide's own sentence is the assertion: a database-less
    // run's passes and skips add up to a run with one, and the sentence under
    // the table names that total. Quoting the number here instead would put a
    // third copy of it in the tree, which is the drift this file exists to end.
    const [passWithout, skipWithout] = testNumbers(guide, "`npm test`, no database");
    const [passWith] = testNumbers(guide, "`npm test`, database set");
    expect(passWithout! + skipWithout!, "the Tests column has to add up").toBe(passWith);
    // The integration tier run alone is larger than the skip count by the cases
    // in it that need no database and run either way: every `it` inside a
    // top-level `describe(` rather than inside the file's database guard.
    // Counted from the files rather than written here, because it was written
    // here as one and went stale the day a second file put two of its own
    // outside the guard. The guide explains the difference in prose directly
    // below the table, so the number and the explanation cannot come apart.
    const databaseFree = integration
      .map((name) => readFileSync(path.join(repoRoot, "tests/integration", name), "utf8"))
      .flatMap((text) => [...text.matchAll(/^describe\([\s\S]*?^\}\);$/gm)])
      .reduce((total, [block]) => total + (block.match(/^\s+it\(/gm)?.length ?? 0), 0);
    expect(databaseFree, "found the database-free cases at all").toBeGreaterThan(0);
    const [integrationTests] = testNumbers(guide, "`npm run test:integration`");
    expect(integrationTests, "the integration tier against its own skip count").toBe(
      skipWithout! + databaseFree,
    );
    // Whitespace-collapsed, because the sentence is hard-wrapped and the number
    // sits at the end of a line as often as not.
    expect(guide.replaceAll(/\s+/g, " "), "the total the prose quotes").toContain(
      `add up to ${passWith!.toLocaleString("en-US")} both times`,
    );
    // The skipping files are integration files, so there cannot be more of them
    // than there are integration files. This is the only claim in the run table
    // the filesystem can check about *which* files skip, and it is worth making
    // because the failure it catches — a unit test quietly skipping itself for
    // want of a database it should not need — reads as a healthy green run.
    expect(skipped!).toBeLessThanOrEqual(integration.length);
  });

  it("counts the browser tier the way 1.2 says it is sized", () => {
    // The prose said eleven while the file held eighteen, and nothing noticed:
    // this section's whole argument is "small on purpose", so the number in it
    // is a claim about restraint and has to be the real one.
    const spec = readFileSync(path.join(repoRoot, "tests/browser/budgets.spec.ts"), "utf8");
    const tests = [...spec.matchAll(/^\s*test\("/gm)].length;
    const words: Record<number, string> = {
      11: "Eleven",
      18: "Eighteen",
      19: "Nineteen",
      20: "Twenty",
      21: "Twenty-one",
      22: "Twenty-two",
      23: "Twenty-three",
    };
    // Read with its line breaks folded, since a phrase can wrap anywhere.
    expect(guide.replace(/\s+/g, " "), `the browser tier holds ${tests} tests`).toContain(
      `${(words[tests] ?? String(tests)).toLowerCase()} tests of a person getting through the budgets page`,
    );
  });

  /**
   * The prose said "one file" and "the two specs" for three releases after the
   * tier held five, because the check above counts one file and the table
   * check counts files without reading the sentences about them. So the
   * section names each spec and says what it measures, and this holds the list
   * to the directory: a spec that lands without a sentence fails here.
   */
  it("names every browser spec in 1.2", () => {
    const section = guide.slice(
      guide.indexOf("### 1.2 The browser tier is small on purpose"),
      guide.indexOf("### 1.3"),
    );
    const specs = readdirSync(path.join(repoRoot, "tests/browser")).filter((file) =>
      file.endsWith(".spec.ts"),
    );
    expect(specs.length).toBeGreaterThan(0);
    expect(specs.filter((file) => !section.includes(`\`${file}\``))).toEqual([]);
    // And the sentence that opens it, which said fifteen while there were
    // eighteen, each of them named.
    const flat = section.replaceAll(/\s+/g, " ").toLowerCase();
    expect(flat).toContain(`${spelled(specs.length)} files, one worker`);
    expect(flat).toContain(`the other ${spelled(specs.length - 1)} are each here`);
  });

  /**
   * 5.2's three groups of integration files, by which teardown helper each
   * takes. The page says counting them is the point of writing them down, and
   * nothing counted them: the Simple Balance file's eleven integration files
   * left the prose at sixty of ninety-one while the tree held ninety-six.
   */
  it("splits the integration files by the helper each takes, as 5.2 says", () => {
    const flat = guide.replaceAll(/\s+/g, " ");
    const sources = filesIn("tests/integration").map((name) =>
      readFileSync(path.join(repoRoot, "tests/integration", name), "utf8"),
    );
    const scratch = sources.filter((code) => /\bscratchDatabase\(/.test(code)).length;
    const dropOnly = sources.filter(
      (code) => !/\bscratchDatabase\(/.test(code) && /\bdropScratchDatabase\b/.test(code),
    ).length;
    const neither = sources.length - scratch - dropOnly;
    expect(scratch).toBeGreaterThan(20);
    expect(flat).toContain(`${scratch} of the ${sources.length} files use it`);
    expect(flat).toContain(`covers the ${dropOnly} hand-rolled files`);
    expect(flat).toContain(`The last ${spelled(neither)} take neither helper`);
  });
});

/** A count as 5.2 writes it in a sentence. */
function spelled(count: number): string {
  const words = [
    "zero",
    "one",
    "two",
    "three",
    "four",
    "five",
    "six",
    "seven",
    "eight",
    "nine",
    "ten",
    "eleven",
    "twelve",
    "thirteen",
    "fourteen",
    "fifteen",
    "sixteen",
    "seventeen",
    "eighteen",
    "nineteen",
    "twenty",
    "twenty-one",
    "twenty-two",
    "twenty-three",
    "twenty-four",
    "twenty-five",
    "twenty-six",
    "twenty-seven",
  ];
  return words[count] ?? String(count);
}
