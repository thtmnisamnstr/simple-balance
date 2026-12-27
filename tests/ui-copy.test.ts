import { globSync, readFileSync } from "node:fs";
import { sourceFiles, type SourceFile } from "./support/source.js";
import { describe, expect, it } from "vitest";

/**
 * The words the product says, against the rules `web.md` §16 states about them.
 *
 * Two halves of that section are a grep and the guide said so for a release
 * without anybody writing one. The half that is not a grep — whether a message
 * names the *right* next action — is review and stays review.
 *
 * Scoped to string literals, which is where a sentence a person reads comes
 * from. A comment or an identifier saying "invalid" is not copy, and a check
 * that could not tell them apart would be answered by renaming things rather
 * than by fixing them.
 *
 * `src/server` is in scope too, and it should be: `common.md` settles the voice
 * for both surfaces, and a service's refusal is rendered on a screen. Six
 * shipped there — a cursor that "is invalid", staged rows that "must be valid",
 * a setup code the sign-up screen called invalid to somebody who had just copied
 * it out of a log.
 */
const SOURCES = [
  ...globSync("src/client/**/*.{ts,tsx}"),
  ...globSync("src/shared/**/*.ts"),
  ...globSync("src/server/**/*.ts"),
];

/**
 * Every piece of text on a line that is not a comment: a double-quoted
 * literal, the fixed parts of a template literal, and JSX text between a `>`
 * and a `<`.
 *
 * Double quotes alone was the first version, and it could not see
 * `` `Forbidden: ${name} needs ${required}` `` — a template literal an agent is
 * handed on every scope refusal — or a sentence written straight into JSX.
 */
function literals(source: string) {
  const found: { text: string; line: number }[] = [];
  // A block comment's lines go blank rather than away, so a line number still
  // points at its line. A JSX comment runs over lines that start with no `*`.
  const code = source.replaceAll(/\/\*[\s\S]*?\*\//g, (comment) =>
    comment.replaceAll(/[^\n]/g, " "),
  );
  code.split("\n").forEach((line, index) => {
    if (/^\s*(?:\/\/|\*|\/\*)/.test(line)) return;
    for (const match of line.matchAll(/"([^"\\]{2,})"/g)) {
      found.push({ text: match[1]!, line: index + 1 });
    }
    for (const match of line.matchAll(/`([^`]{2,})`/g)) {
      const fixed = match[1]!.replaceAll(/\$\{[^}]*\}/g, " ").trim();
      if (fixed.length >= 2) found.push({ text: fixed, line: index + 1 });
    }
    for (const match of line.matchAll(/>([^<>{}=;()]*[A-Za-z][^<>{}=;()]*)</g)) {
      const text = match[1]!.trim();
      if (text.includes(" ")) found.push({ text, line: index + 1 });
    }
  });
  return found;
}

/**
 * Words banned outright, and why each one is.
 *
 * From GOV.UK by way of `common.md`. "Valid" and "invalid" are the two that
 * ship: they describe the rule rather than the input, so a person is told their
 * value failed a check they cannot see instead of what to type. The CSV
 * importer said "Amount has invalid decimal or thousands separators" on the
 * preview screen, which is a sentence about a parser.
 *
 * "Simply", "just" and "seamlessly" are `common.md`'s three: words that say a
 * thing is easy instead of saying what it does. "Just now" is a time, not one
 * of them. One shipped as a confirmation telling somebody that deleting a
 * budget meant the page "simply stops comparing against it", on a line this
 * scan cannot read — a sentence that wraps inside JSX — so the list catches
 * the next one written on one line and review catches the rest.
 */
const BANNED =
  /\b(please|sorry|valid|invalid|oops|forbidden|illegal|you forgot|unexpected|an error occurred|simply|just(?! now)|seamlessly)\b/i;

/**
 * Machine words that are spelled like banned ones, named individually.
 *
 * Every one is a wire value or a code, never a sentence, and a blanket skip for
 * "anything short" or "anything upper case" is how a check like this stops
 * meaning anything.
 */
const NOT_COPY = new Set([
  // Three states a staged row can be in, on the wire and in a `<option value>`.
  // The option's own label is "Needs attention", which is the copy.
  "valid",
  "invalid",
  "duplicate",
  // A published `ApiErrorCode`, and a scope-refusal code. Frozen contract.
  "FORBIDDEN",
  "insufficient_scope",
  // A deliberately unusable bearer value, proving an audience-bound JWT is
  // refused. Nobody reads it.
  "invalid-audience-bound-jwt",
]);

/**
 * Two `new Error(...)` messages that are not copy and cannot become copy.
 *
 * Both say the database returned something impossible, both are thrown rather
 * than raised as an `AppError`, and the transport renders any of those as "An
 * unexpected error occurred". Nobody outside a log ever sees the words, so
 * rewriting them would be rewriting a note to whoever is reading the stack.
 */
const FOR_THE_LOG = /new Error\(|\blog\.(?:failure|warn|info|error|debug)\(/;

describe("what the product says", () => {
  it("uses none of the banned words in a sentence a person reads", () => {
    const banned: string[] = [];
    for (const path of SOURCES) {
      for (const { text, line } of literals(readFileSync(path, "utf8"))) {
        if (NOT_COPY.has(text)) continue;
        if (!BANNED.test(text)) continue;
        if (FOR_THE_LOG.test(readFileSync(path, "utf8").split("\n")[line - 1] ?? "")) continue;
        // A className or a route is not copy, and both are string literals.
        if (/^[a-z0-9-]+(\s+[a-z0-9-]+)*$/.test(text) && !text.includes(" ")) continue;
        banned.push(`${path}:${line} "${text.slice(0, 60)}"`);
      }
    }
    expect(banned, "say what to type, not that the value failed a check").toEqual([]);
  });

  /**
   * A button leads with a verb, and four bare verbs are allowed.
   *
   * `Save` is named in the guide as specifically not one of them and shipped
   * twice — a bare `Save` in a dialog with three things in it does not say which
   * one it is about. Literal children only, and the docblock says so: a computed
   * label needs rendering to read, and this is a source scan.
   */
  it("labels every button with a verb phrase or one of the four bare actions", () => {
    const BARE = new Set(["Done", "Close", "Cancel", "OK"]);
    const wrong: string[] = [];
    let checked = 0;
    for (const path of globSync("src/client/**/*.tsx")) {
      const source = readFileSync(path, "utf8");
      // `<Button …>` through to its closing tag, with only text between: a
      // child that is an expression or an element is a computed label.
      // Brace pairs stepped over whole: `[^>]*` stopped at the `>` of an
      // arrow-function `onClick` and never reached the label of any button
      // written with one.
      for (const match of source.matchAll(
        /<Button\b(?:[^>{}]|\{[^{}]*\})*>([^<>{}]+)<\/Button>/g,
      )) {
        const label = match[1]!.replaceAll(/\s+/g, " ").trim();
        if (label === "") continue;
        checked += 1;
        if (BARE.has(label)) continue;
        // A verb phrase is two words or more, the first a verb. Checking that
        // the first word is a verb needs a dictionary; checking that there is
        // an object after it is the half that catches the real failure, which
        // is a bare verb saying nothing about what it acts on.
        if (/^[A-Z][a-z]+ \S/.test(label)) continue;
        wrong.push(`${path}: "${label}"`);
      }
    }
    // Thirty-nine of 101 `<Button>` uses have a literal child; the
    // rest compute their label from state and need rendering to read. That is
    // the scope, and it is the scope because the failure this catches — a bare
    // verb — is one somebody types as a literal.
    expect(checked).toBeGreaterThan(35);
    expect(wrong, "a bare verb is only Done, Close, Cancel or OK").toEqual([]);
  });

  /**
   * `web.md` 16: a button's words drop their articles — "Add menu item", not
   * "Add a menu item".
   *
   * The check above reads only a `<Button>` whose child is nothing but text, so
   * it never saw a label beside an icon, a label chosen by a ternary, a plain
   * `<button>`, a link drawn as a button or a `confirmLabel`, and fifteen of
   * those carried an article — "Add a category" among them, which is the
   * guide's own counterexample nearly word for word. This reads all five: the
   * text between the tags with the icons taken out, and every string literal
   * an expression there chooses between. A label put together from a value is
   * read up to its first placeholder, and past that it is review.
   */
  it("drops the articles from every button's words", () => {
    const ARTICLE = /\b(?:the|a|an)\b/i;
    const withArticle: string[] = [];
    let read = 0;
    for (const path of globSync("src/client/**/*.tsx")) {
      const source = readFileSync(path, "utf8");
      const at = (index: number) => `${path}:${source.slice(0, index).split("\n").length}`;
      const labels: [string, string][] = [];
      for (const match of source.matchAll(
        /<(Button|button|Link|a)\b((?:[^>{}]|\{(?:[^{}]|\{[^{}]*\})*\})*)>([\s\S]*?)<\/\1>/g,
      )) {
        const [, tag, props, children] = match;
        // A link is a button only when it is drawn as one.
        if ((tag === "Link" || tag === "a") && !/className="button\b/.test(props!)) continue;
        const words = children!
          .replace(/\{\/\*[\s\S]*?\*\/\}/g, " ")
          .replace(/^\s*\/\/.*$/gm, " ")
          .replace(/<[A-Z]\w*\b(?:[^>{}]|\{[^{}]*\})*\/>/g, " ");
        const texts = [
          ...words
            .replace(/\{(?:[^{}]|\{[^{}]*\})*\}/g, " ")
            .replace(/<[^>]*>/g, " ")
            .split(/\s{2,}|\n/),
          ...[...words.matchAll(/"([^"\n]+)"/g)].map((quoted) => quoted[1]!),
          ...[...words.matchAll(/`([^`$\n]+)/g)].map((quoted) => quoted[1]!),
        ];
        for (const text of texts) labels.push([at(match.index), text]);
      }
      for (const match of source.matchAll(/confirmLabel=(?:"([^"]+)"|\{([^}]*)\})/g)) {
        if (match[1]) labels.push([at(match.index), match[1]]);
        else
          for (const quoted of match[2]!.matchAll(/"([^"\n]+)"/g))
            labels.push([at(match.index), quoted[1]!]);
      }
      for (const [where, raw] of labels) {
        const text = raw.replace(/\s+/g, " ").trim();
        if (!/[A-Za-z]/.test(text)) continue;
        read += 1;
        if (ARTICLE.test(text)) withArticle.push(`${where} "${text}"`);
      }
    }
    // Two hundred labels today; a matcher that broke reads far fewer.
    expect(read).toBeGreaterThan(150);
    expect(withArticle, "drop the article: Add category, not Add a category").toEqual([]);
  });

  /**
   * `web.md` 6.1: Cancel is a ghost button wherever it is, so the action beside
   * it is the one that stands out. The two bulk-edit dialogs drew theirs as
   * secondary — an outlined button of the same weight as the action — while
   * every other dialog in the product drew it ghost.
   */
  it("draws every Cancel the same way", () => {
    const drawn: string[] = [];
    let cancels = 0;
    for (const file of sourceFiles("src/client")) {
      // A prop in braces may hold the `>` of an arrow function, so a brace pair
      // is stepped over whole rather than read up to its first `>`.
      for (const match of file.code.matchAll(
        /<Button\b((?:[^>{}]|\{[^{}]*\})*)>\s*Cancel\s*<\/Button>/g,
      )) {
        cancels += 1;
        if (!/variant="ghost"/.test(match[1]!))
          drawn.push(`${file.path}:${file.code.slice(0, match.index).split("\n").length}`);
      }
    }
    expect(cancels).toBeGreaterThanOrEqual(9);
    expect(drawn, "Cancel is ghost").toEqual([]);
  });

  /**
   * A confirmation's button names what it acts on, and its color says which
   * way the action goes.
   *
   * The check above reads `<Button>` children and never saw a `confirmLabel`,
   * so `ConfirmDialog`'s default of "Delete" went to nine dialogs and a bare
   * "Archive", "Restore", "Merge", "Revoke" and "Commit" went to six more —
   * against `common.md`'s own worked example, "Delete budget". And the color
   * was decided by default rather than by the action: red on "Restore" and on
   * "Commit", which put something in place and destroy nothing.
   *
   * The verb decides the color, so every verb is in one list or the other, and
   * a dialog with a verb in neither fails until somebody says which it is.
   */
  it("names the object of every confirmation, in red only when something goes", () => {
    const TAKES_AWAY = new Set(["Delete", "Archive", "Merge", "Revoke", "Freeze", "Discard"]);
    const PUTS_IN_PLACE = new Set(["Restore", "Commit", "Switch", "Keep", "Bring", "Record"]);
    const wrong: string[] = [];
    let dialogs = 0;
    for (const file of sourceFiles("src/client")) {
      for (const match of file.code.matchAll(/<ConfirmDialog\b([\s\S]*?)\/>/g)) {
        dialogs += 1;
        const at = `${file.path}:${file.code.slice(0, match.index).split("\n").length}`;
        const label = /confirmLabel="([^"]+)"/.exec(match[1]!)?.[1];
        if (!label) {
          wrong.push(`${at} has no literal confirmLabel`);
          continue;
        }
        const [verb] = label.split(" ");
        if (!/^[A-Z][a-z]+ \S/.test(label)) wrong.push(`${at} "${label}" names no object`);
        const primary = /confirmVariant="primary"/.test(match[1]!);
        if (TAKES_AWAY.has(verb!) && primary) wrong.push(`${at} "${label}" takes away, in primary`);
        else if (PUTS_IN_PLACE.has(verb!) && !primary)
          wrong.push(`${at} "${label}" puts in place, in red`);
        else if (!TAKES_AWAY.has(verb!) && !PUTS_IN_PLACE.has(verb!))
          wrong.push(`${at} "${label}": say which way ${verb} goes`);
      }
    }
    expect(dialogs).toBeGreaterThan(15);
    expect(wrong).toEqual([]);
  });

  /**
   * `web.md` 9.8: the name a screen reader needs is in the `aria-label`, and it
   * carries the row.
   *
   * The register said "Edit", "Delete" and "Restore" and the staged queue
   * "Commit staged transaction", once per row, so a screen reader's list of
   * buttons was fifty identical entries — while Categories and Budgets beside
   * them said "Edit Groceries". A name that carries the row is computed, so a
   * literal one inside a row's actions is the defect.
   */
  it("names every row action for its row", () => {
    const literal: string[] = [];
    let cells = 0;
    for (const file of sourceFiles("src/client")) {
      const lines = file.code.split("\n");
      lines.forEach((line, index) => {
        const open = /^(\s*)<(td|div) className="row-actions">/.exec(line);
        if (!open) return;
        cells += 1;
        const close = lines.findIndex(
          (later, at) => at > index && later.startsWith(`${open[1]}</${open[2]}>`),
        );
        lines.slice(index, close).forEach((inside, offset) => {
          if (/\b(?:aria-label|label)="[^"]*"/.test(inside))
            literal.push(`${file.path}:${index + offset + 1} ${inside.trim()}`);
        });
      });
    }
    expect(cells).toBeGreaterThanOrEqual(9);
    expect(literal, "an action in a row says which row").toEqual([]);
  });

  /**
   * One word per concept, in the three bars that act on a selection.
   *
   * The transactions bar said "Mass edit" where the templates and staged bars
   * said "Edit selected", and the templates bar said "Clear" where the other two
   * said "Clear selection" — three spellings for two operations, on three
   * screens a person moves between.
   */
  it("spells a bulk action the same way on every screen", () => {
    const SANCTIONED = ["Edit selected", "Delete selected", "Clear selection", "Commit selected"];
    // A row menu's own Delete is a single-row action and is correctly `Delete`;
    // what is refused is a *bulk* action spelled a fifth way, so the window is
    // the bar rather than the file.
    const DRIFTED = /(Mass edit)|<Button[^>]*>\s*(?:<[^>]+>\s*)?(Clear|Apply|Delete)\s*<\/Button>/;
    const bars: string[] = [];
    for (const path of [
      "src/client/TransactionBrowser.tsx",
      "src/client/pages/TemplatesPage.tsx",
      "src/client/pages/StagingPage.tsx",
    ]) {
      const lines = readFileSync(path, "utf8").split("\n");
      const at = lines.findIndex((line) => line.includes("Delete selected"));
      expect(at, `${path} has no bulk action bar`).toBeGreaterThan(-1);
      const bar = lines.slice(Math.max(0, at - 40), at + 40).join("\n");
      const found = SANCTIONED.filter((one) => bar.includes(one));
      expect(found.length, `${path}'s bar names one action`).toBeGreaterThan(1);
      const drift = DRIFTED.exec(bar);
      if (drift) bars.push(`${path}: ${drift[0].replaceAll(/\s+/g, " ")}`);
    }
    expect(bars, "the four sanctioned strings, and no fifth spelling").toEqual([]);
  });

  /**
   * `web.md` 8.3: a form's refusal comes first, before the fields it is about.
   * The three bulk edits are one control on three screens, and the register's
   * put its refusal under a column of fields at the bottom of a dialog that
   * scrolls, where the other two put theirs at the top.
   */
  it("puts a bulk edit's refusal above its fields", () => {
    const below: string[] = [];
    let forms = 0;
    for (const file of sourceFiles("src/client")) {
      for (const form of file.code.matchAll(/className="bulk-edit-form"[\s\S]*?<\/form>/g)) {
        forms += 1;
        const refusal = form[0].search(/\{\w+\.error \?/);
        const fields = form[0].indexOf('className="bulk-edit-fields"');
        if (refusal < 0 || fields < 0 || refusal > fields)
          below.push(`${file.path}:${file.code.slice(0, form.index).split("\n").length}`);
      }
    }
    expect(forms).toBe(3);
    expect(below, "the refusal goes above the fields").toEqual([]);
  });

  /**
   * An eyebrow names a section and never repeats the title.
   *
   * Two pages had `eyebrow="Accounts" title="Accounts"`, which is a line of
   * uppercase text above a heading saying the same word — decoration that reads
   * as structure, and a second thing for a screen reader to announce.
   *
   * The first version matched `eyebrow="…"` with `title="…"` on the very next
   * line, so it read twelve of the twenty-one headers. It could not see an
   * eyebrow written as an expression, one written after its title, a title
   * looked up from a table, or the detail pages whose eyebrow waits for the
   * record to load — and those are exactly the headers where the two props are
   * decided apart, which is how a repeat gets written without anybody seeing
   * both words at once. So this walks every `<PageHeader>`, and every heading a
   * page hands one down through, reads each prop into the ways it can come out,
   * and compares every eyebrow with every title that can be on screen beside it.
   */
  it("never repeats a page title in its own eyebrow", () => {
    const headings = pageHeadings();
    const elements = headings.filter((heading) => heading.from === "element");
    const read = headings.filter((heading) => heading.unread === null);
    // Discovery first, so a matcher that stopped matching cannot pass as a
    // clean sweep: every element, and the forwarded heading the register below
    // says is read in its element's place.
    expect(elements.length).toBeGreaterThanOrEqual(21);
    expect(read.filter((heading) => heading.from === "element").length).toBeGreaterThanOrEqual(20);
    expect(
      read.some(
        (heading) =>
          heading.from === "object" &&
          heading.where.startsWith("src/client/pages/TransactionsPage"),
      ),
      "the transactions page's forwarded heading",
    ).toBe(true);
    // A title is required, so one that came back missing is a walk that lost
    // its place in the element rather than a page without one.
    expect(
      headings.filter((heading) => heading.title === null).map((heading) => heading.where),
    ).toEqual([]);
    // Both directions at once: nothing unread outside the register, and no
    // register entry left behind by a header that has since become readable.
    expect(
      headings
        .filter((heading) => heading.unread !== null)
        .map((heading) => heading.where.split(":")[0])
        .sort(),
    ).toEqual(UNREAD_HEADINGS.map((entry) => entry.file).sort());

    const repeats: string[] = [];
    let pairs = 0;
    for (const heading of read) {
      for (const eyebrow of heading.eyebrow ?? []) {
        for (const title of heading.title ?? []) {
          if (eyebrow.outcome.kind !== "copy" || title.outcome.kind !== "copy") continue;
          if (exclusive(eyebrow.guards, title.guards)) continue;
          pairs += 1;
          // Contained, not only equal: "Import" above "Import a CSV" is the same
          // word said twice, a line apart, and equality let it through.
          if (saysAgain(eyebrow.outcome.parts, title.outcome.parts))
            repeats.push(
              `${heading.where}: "${spelled(eyebrow.outcome.parts)}" over "${spelled(title.outcome.parts)}"`,
            );
        }
      }
    }
    expect(pairs).toBeGreaterThanOrEqual(20);
    expect(repeats).toEqual([]);
  });
});

/**
 * Page headers this cannot read, by file, each with the reason.
 *
 * Only a prop with no copy in it at all counts as unread. A prop with a literal
 * anywhere is read, and its other half is a record's own name — the account
 * detail page's title is the account's name once it loads — which is something
 * a person typed rather than something the product says, so there is no rule
 * here for it to break.
 */
const UNREAD_HEADINGS: { file: string; why: string }[] = [
  {
    file: "src/client/TransactionBrowser.tsx",
    why: 'it renders whatever `heading` its page hands it, and each `kind: "page"` heading is read at that page instead',
  },
  {
    file: "src/client/pages/ReportsPage.tsx",
    why: "the title is the report's own name, from the table its tabs are drawn from, and none of them is Reports",
  },
];

/**
 * One way a prop can come out: words the product wrote, with a gap wherever a
 * template interpolates; nothing at all; or a value only known at runtime.
 */
type Outcome =
  | { kind: "copy"; parts: (string | null)[] }
  | { kind: "none" }
  | { kind: "runtime"; expression: string };
/** The condition an outcome sits behind: `subject` truthy, or not. */
type Guard = { subject: string; holds: boolean };
type Branch = { outcome: Outcome; guards: Guard[] };

type Heading = {
  /** `file:line`. */
  where: string;
  /** A `<PageHeader>` element, or a `heading={{ kind: "page" }}` passed down to one. */
  from: "element" | "object";
  eyebrow: Branch[] | null;
  title: Branch[] | null;
  /** Why the heading could not be read, or null when it was. */
  unread: string | null;
};

/**
 * Every page heading in the client, read.
 *
 * Two sources, because there are two ways to give `PageHeader` its words. Most
 * pages write the element; the transactions list hands an object to
 * `TransactionBrowser`, which writes the element with `heading.eyebrow` and
 * `heading.title` and so has no words of its own to check.
 */
function pageHeadings(): Heading[] {
  const found: Heading[] = [];
  for (const file of sourceFiles("src/client")) {
    const lineOf = (index: number) => file.code.slice(0, index).split("\n").length;
    for (const match of file.code.matchAll(/<PageHeader(?=[\s/>])/g)) {
      const end = topLevel(file.code, match.index + 1, (index) => file.code[index] === ">");
      if (end === -1) continue;
      const { props, spread } = propsOf(file.code.slice(match.index, end + 1));
      found.push(heading(file, `${file.path}:${lineOf(match.index)}`, "element", props, spread));
    }
    for (const match of file.code.matchAll(/\bheading=\{\{/g)) {
      const open = match.index + match[0].length - 1;
      const props = entriesOf(file.code.slice(open + 1, closing(file.code, open)));
      if (props.get("kind") !== '"page"') continue;
      found.push(heading(file, `${file.path}:${lineOf(match.index)}`, "object", props, false));
    }
  }
  return found;
}

function heading(
  file: SourceFile,
  where: string,
  from: Heading["from"],
  props: Map<string, string>,
  spread: boolean,
): Heading {
  const read = (name: string) => {
    const given = props.get(name);
    return given === undefined ? null : outcomes(given, file, []);
  };
  const eyebrow = read("eyebrow");
  const title = read("title");
  const opaque = (branches: Branch[] | null) =>
    branches !== null && branches.every((branch) => branch.outcome.kind === "runtime");
  // A spread could carry either prop, and a forwarded value carries nothing
  // this file can see: both are the honest "cannot read", which the register
  // has to name.
  const unread = spread
    ? "its props are spread"
    : opaque(eyebrow) || opaque(title)
      ? `eyebrow ${props.get("eyebrow") ?? "absent"}, title ${props.get("title") ?? "absent"}`
      : null;
  return { where, from, eyebrow, title, unread };
}

/**
 * The ways one prop's expression can come out, each with the conditions it
 * sits behind.
 *
 * A ternary and `??` / `||` are what the client writes, and a lookup in a table
 * of strings — `TITLES[report]` — is read through to the table, so every title
 * the reports page can show is compared with its eyebrow. Anything else is a
 * runtime value. The conditions are kept because the detail pages depend on
 * them: their eyebrow is `account.data ? "Account" : undefined` and their title
 * is `account.data?.name ?? "Account"`, so the one word is in both props and is
 * never on screen twice, and a check that forgot the conditions would call
 * that a repeat.
 */
function outcomes(source: string, file: SourceFile, guards: Guard[]): Branch[] {
  const text = unwrapped(source.trim());
  const isTernary = (index: number) =>
    text[index] === "?" &&
    text[index + 1] !== "?" &&
    text[index + 1] !== "." &&
    text[index - 1] !== "?";
  const question = topLevel(text, 0, isTernary);
  if (question !== -1) {
    let nested = 0;
    const colon = topLevel(text, question + 1, (index) => {
      if (isTernary(index)) nested += 1;
      else if (text[index] === ":") {
        if (nested === 0) return true;
        nested -= 1;
      }
      return false;
    });
    const subject = squashed(text.slice(0, question));
    return [
      ...outcomes(text.slice(question + 1, colon), file, [...guards, { subject, holds: true }]),
      ...outcomes(text.slice(colon + 1), file, [...guards, { subject, holds: false }]),
    ];
  }
  const either = topLevel(text, 0, (index) => /^(\?\?|\|\|)/.test(text.slice(index, index + 2)));
  if (either !== -1) {
    const subject = squashed(text.slice(0, either));
    return [
      ...outcomes(text.slice(0, either), file, [...guards, { subject, holds: true }]),
      ...outcomes(text.slice(either + 2), file, [...guards, { subject, holds: false }]),
    ];
  }
  if ((text.startsWith('"') || text.startsWith("'")) && pastQuote(text, 0) === text.length)
    return text.length > 2
      ? [{ outcome: { kind: "copy", parts: [text.slice(1, -1)] }, guards }]
      : [{ outcome: { kind: "none" }, guards }];
  if (text.startsWith("`") && pastTemplate(text, 0) === text.length)
    return [{ outcome: { kind: "copy", parts: templateParts(text) }, guards }];
  if (text === "undefined" || text === "null") return [{ outcome: { kind: "none" }, guards }];
  const lookup = /^([A-Za-z_$][\w$]*)\[[^\]]+\]$/.exec(text);
  // Found by its own `const`, type annotation and all; `topLevelDeclarations`
  // does not see `const TITLES: Record<ReportName, string> = {`.
  const table = lookup
    ? new RegExp(String.raw`^(?:export\s+)?const\s+${lookup[1]}\b[^=\n]*=\s*\{`, "m").exec(
        file.code,
      )
    : null;
  if (table) {
    const open = table.index + table[0].length - 1;
    const values = [...entriesOf(file.code.slice(open + 1, closing(file.code, open))).values()];
    const read = values.flatMap((value) => outcomes(value, file, guards));
    if (read.length && read.every((branch) => branch.outcome.kind === "copy")) return read;
  }
  return [{ outcome: { kind: "runtime", expression: text }, guards }];
}

/**
 * Whether two sets of conditions cannot hold at once: the same subject asked
 * both ways. An optional chain off a subject is taken as the same subject —
 * `account.data?.name` is absent exactly when `account.data` is — because the
 * name it reads is a required field, which is the type's business to hold and
 * not this check's.
 */
function exclusive(left: Guard[], right: Guard[]) {
  const same = (one: string, other: string) =>
    one === other || one.startsWith(`${other}?.`) || other.startsWith(`${one}?.`);
  return left.some((one) =>
    right.some((other) => one.holds !== other.holds && same(one.subject, other.subject)),
  );
}

/**
 * The rule itself, over words with gaps in them. The eyebrow is a whole word or
 * run of words inside the title, ignoring case; a gap in the eyebrow matches
 * any words, and a gap in the title matches nothing, since what fills it is not
 * known here.
 */
function saysAgain(eyebrow: (string | null)[], title: (string | null)[]) {
  const pattern = eyebrow
    .map((part) => (part === null ? ".+?" : part.replaceAll(/[.*+?^${}()|[\]\\]/g, "\\$&")))
    .join("");
  const words = title.map((part) => part ?? "\u0000").join("");
  return new RegExp(`(?<![\\p{L}\\p{N}])${pattern}(?![\\p{L}\\p{N}])`, "iu").test(words);
}

const spelled = (parts: (string | null)[]) => parts.map((part) => part ?? "${…}").join("");
const squashed = (text: string) => text.replaceAll(/\s+/g, "");

/** An expression with the parentheses that wrap the whole of it taken off. */
function unwrapped(text: string): string {
  let inner = text;
  while (inner.startsWith("(") && closing(inner, 0) === inner.length - 1)
    inner = inner.slice(1, -1).trim();
  return inner;
}

/** A template literal's fixed text, with null wherever a `${…}` sits. */
function templateParts(text: string): (string | null)[] {
  const parts: (string | null)[] = [];
  let chunk = "";
  for (let index = 1; index < text.length - 1; index += 1) {
    if (text[index] === "\\") {
      index += 1;
      chunk += text[index] ?? "";
    } else if (text[index] === "$" && text[index + 1] === "{") {
      parts.push(chunk, null);
      chunk = "";
      const close = closing(text, index + 1);
      if (close === -1) break;
      index = close;
    } else {
      chunk += text[index];
    }
  }
  parts.push(chunk);
  return parts.filter((part) => part !== "");
}

/**
 * An element's props by name: the expression inside each `{…}`, or the quoted
 * string with its quotes kept, so `outcomes` reads both spellings the same way.
 * A `{...spread}` cannot be read and is reported rather than skipped.
 */
function propsOf(element: string) {
  const props = new Map<string, string>();
  let spread = false;
  let index = /^<[\w.]+/.exec(element)?.[0].length ?? element.length;
  while (index < element.length) {
    const character = element[index]!;
    if (/\s/.test(character)) {
      index += 1;
      continue;
    }
    if (character === "{") {
      spread = true;
      const close = closing(element, index);
      if (close === -1) break;
      index = close + 1;
      continue;
    }
    const name = /^[\w-]+/.exec(element.slice(index))?.[0];
    if (!name) break;
    index += name.length;
    if (element[index] !== "=") {
      props.set(name, "true");
      continue;
    }
    index += 1;
    const end = element[index] === "{" ? closing(element, index) + 1 : pastQuote(element, index);
    if (end <= index) break;
    const value = element.slice(index, end);
    props.set(name, value.startsWith("{") ? value.slice(1, -1).trim() : value);
    index = end;
  }
  return { props, spread };
}

/** An object literal's entries by key, from the text between its braces. */
function entriesOf(body: string) {
  const entries = new Map<string, string>();
  let start = 0;
  while (start < body.length) {
    const comma = topLevel(body, start, (index) => body[index] === ",");
    const end = comma === -1 ? body.length : comma;
    const entry = body.slice(start, end);
    const colon = topLevel(entry, 0, (index) => entry[index] === ":");
    if (colon !== -1) entries.set(entry.slice(0, colon).trim(), entry.slice(colon + 1).trim());
    start = end + 1;
  }
  return entries;
}

/**
 * The first index from `from` that `stop` accepts while outside every bracket,
 * string and template literal, or -1.
 *
 * Brace depth is the whole reason this exists: a header's `actions` holds
 * arrow functions and whole elements, and its `eyebrow` can hold a template
 * whose `${…}` has its own parentheses, so neither the first `>` nor the first
 * `}` after a prop is the one that ends it. `stop` sees a closing bracket
 * before it is counted, which is how `closing` finds the one it wants.
 */
function topLevel(text: string, from: number, stop: (index: number) => boolean): number {
  let depth = 0;
  let index = from;
  while (index < text.length) {
    const character = text[index]!;
    if (character === '"' || character === "'") {
      index = pastQuote(text, index);
      continue;
    }
    if (character === "`") {
      index = pastTemplate(text, index);
      continue;
    }
    if (depth === 0 && stop(index)) return index;
    if ("([{".includes(character)) depth += 1;
    else if (")]}".includes(character)) depth -= 1;
    index += 1;
  }
  return -1;
}

/** The bracket that closes the one at `open`, or -1. */
const closing = (text: string, open: number) =>
  topLevel(text, open + 1, (index) => ")]}".includes(text[index]!));

/** Just past the quoted string that opens at `start`; a line ends one left open. */
function pastQuote(text: string, start: number): number {
  for (let index = start + 1; index < text.length; index += 1) {
    if (text[index] === "\\") index += 1;
    else if (text[index] === text[start]) return index + 1;
    else if (text[index] === "\n") return index;
  }
  return text.length;
}

/** Just past the template literal that opens at `start`, `${…}` and all. */
function pastTemplate(text: string, start: number): number {
  for (let index = start + 1; index < text.length; index += 1) {
    if (text[index] === "\\") index += 1;
    else if (text[index] === "`") return index + 1;
    else if (text[index] === "$" && text[index + 1] === "{") {
      const close = closing(text, index + 1);
      if (close === -1) return text.length;
      index = close;
    }
  }
  return text.length;
}

/**
 * The two shapes of "there is nothing here", which had come apart.
 *
 * §6.2 records both. A blank cell is an em dash *as a fallback* — `x ? x : "—"`
 * — and one of the seventeen wrote it as literal cell text instead, so a staged
 * row on the transactions list read as having no category while the review
 * queue showed the one it had. And `Uncategorized` was `.subtle` on one page and
 * bare on another, which is one word for one state rendered two ways on two
 * screens a person moves between.
 */
/**
 * The text between a `>` and a `<` on one line: what JSX renders as words.
 *
 * `literals` cannot see any of it, and the defect this was written for was
 * exactly there — `<span className="row-note"> (closed)</span>` is a sentence a
 * reader sees and not a string literal anywhere. Mutation-proving the first
 * version of this check is what found that: putting the defect back left it
 * green.
 *
 * Deliberately per line and deliberately crude. A fragment carrying an
 * expression (`{entry.label}`) comes back as the surrounding words with a gap,
 * which is enough for a word check and nothing like enough for a parser. What
 * it must not do is match attribute values, so a `>` inside a tag is not a
 * boundary: a line is only considered once its last `<` is behind its last `>`.
 */
function jsxText(source: string) {
  const found: { text: string; line: number }[] = [];
  source.split("\n").forEach((line, index) => {
    if (/^\s*(?:\/\/|\*|\/\*)/.test(line)) return;
    for (const match of line.matchAll(/>([^<>{}"]{2,})</g)) {
      const text = match[1]!.trim();
      if (text) found.push({ text, line: index + 1 });
    }
  });
  return found;
}

/**
 * Legitimate uses of "close", named one at a time.
 *
 * Every one is either a control that dismisses something or the accounting
 * sense of a balance a window closes on, and neither is what `web.md` 7.6 is
 * about. A blanket skip for "anything short" or "anything containing balance"
 * is how a check like this stops meaning anything, so each is here by its
 * exact text.
 */
const CLOSE_IS_NOT_ARCHIVED = new Set([
  // Dismissal: a className, two labels on the navigation drawer's button, and
  // the shared modal's own.
  "mobile-close",
  "Close navigation",
  "Close",
  // The accounting sense. A register and a balance report both state the
  // figure a window closes on, which is a different word from an account
  // having been put away.
  "Closing balance",
  "Closing",
  // Wire values, never sentences: a register posting's origin, and the band a
  // budget's fill lands in.
  "closing",
  "close",
]);

/**
 * The frozen sense, which is a live account refusing writes rather than an
 * archived one.
 *
 * `common.md`'s table draws exactly this distinction — Frozen is "a live
 * account a plan's limit leaves closed to every change to what it holds",
 * against Archived — so
 * "closed to" is the one phrasing that may carry the word next to the word
 * "account".
 */
const CLOSED_TO = /\bclosed to\b/i;

/** A form saying what closing it does, about whatever it was editing. */
const CLOSE_THIS_FORM = /\bor close this to (?:keep the change|leave it)\.$/;

describe("the word for an account that has been put away", () => {
  /**
   * `web.md` 7.6: **`archived`, never `closed`**, for `ledger_account.archived_at`.
   *
   * The rule's own argument names the page that was breaking it: somebody who
   * archives an account on Accounts and then asks Reports whether it is counted
   * is looking for the word they just used, and Reports said "(closed)" on every
   * archived row, "the ones you have closed" in its empty state and "before they
   * closed" in the note above the table. A shared schema description said
   * "an account you have since closed" to the browser and to every agent at once.
   *
   * 7.6 filed this as one of four grep-shaped rules with no grep. This is the
   * grep. It is narrow on purpose: the word is fine as a control and fine as the
   * accounting sense, so the register above names those rather than the pattern
   * trying to tell senses apart.
   */
  it("is archived, in every sentence a person or an agent reads", () => {
    const offenders: string[] = [];
    for (const path of SOURCES) {
      if (path.startsWith("src/server/")) continue;
      const source = readFileSync(path, "utf8");
      const candidates = [...literals(source), ...jsxText(source)];
      for (const { text, line } of candidates) {
        if (!/\bclos(e|ed|es|ing)\b/i.test(text)) continue;
        if (CLOSE_IS_NOT_ARCHIVED.has(text.trim())) continue;
        if (CLOSED_TO.test(text) || CLOSE_THIS_FORM.test(text.trim())) continue;
        offenders.push(`${path}:${line} "${text.trim().slice(0, 70)}"`);
      }
    }
    expect(offenders, "an account that has been put away is archived, never closed").toEqual([]);
  });

  it("has something to check, so a broken pattern cannot pass as a clean sweep", () => {
    // The register itself is the population: if these stop being found, the
    // literal walk above has broken rather than the product having improved.
    const found = SOURCES.filter((path) => !path.startsWith("src/server/")).flatMap((path) =>
      literals(readFileSync(path, "utf8"))
        .map(({ text }) => text)
        .filter((text) => CLOSE_IS_NOT_ARCHIVED.has(text)),
    );
    expect(new Set(found).size, "the register names uses that no longer exist").toBeGreaterThan(4);
  });
});

/**
 * `web.md` 16, one word per concept, for the two things a person is sent
 * somewhere by: a page, and the action that brings an archived record back.
 *
 * The error boundary — the one screen meant for recovery — said "Go to the
 * dashboard" for a page the sidebar and its own header call Overview, and
 * the MCP guide told an agent's operator to "unarchive" an account first, a
 * button that exists nowhere: the product, its tool titles and the refusal an
 * agent actually meets all say Restore. Each was a name a person could not
 * find by looking for it.
 *
 * So a link or button that sends somebody to a page names it by its sidebar
 * label, read out of `App.tsx`'s `nav` rather than listed here, and "unarchive"
 * is a wire value — an audit operation, a result field — and never a word in a
 * sentence, here or in the three guides written for people.
 */
describe("a page or an action named in the product's own words", () => {
  const app = readFileSync("src/client/App.tsx", "utf8");
  const navigation = app.slice(
    app.indexOf("const nav = ["),
    app.indexOf("];", app.indexOf("const nav = [")),
  );
  const pages = new Set([...navigation.matchAll(/label:\s*"([^"]+)"/g)].map((match) => match[1]!));

  it("reads the sidebar it compares against", () => {
    expect(pages.size, "the sidebar's labels are being read").toBeGreaterThan(10);
    expect(pages).toContain("Overview");
  });

  it("sends somebody to a page by the name the sidebar gives it", () => {
    const misnamed: string[] = [];
    let sends = 0;
    for (const file of sourceFiles("src/client")) {
      // Across lines: a label sits on its own line between the tag and its
      // close far more often than beside them. An interpolated destination
      // stops at its brace and is a name only known at runtime.
      for (const match of file.code.matchAll(/>\s*(?:Go to|Open)\s+([^<>{}]+?)\s*</g)) {
        sends += 1;
        const destination = match[1]!.replaceAll(/\s+/g, " ");
        if (!pages.has(destination)) {
          const line = file.code.slice(0, match.index).split("\n").length;
          misnamed.push(`${file.path}:${line} "${destination}"`);
        }
      }
    }
    expect(sends, "no link sends anybody anywhere, so this examined nothing").toBeGreaterThan(1);
    expect(misnamed, "name the page as the sidebar does").toEqual([]);
  });

  it("brings an archived record back with Restore, and never unarchives it", () => {
    const unarchive = /\bun-?archiv/i;
    const said: string[] = [];
    for (const path of SOURCES) {
      const source = readFileSync(path, "utf8");
      for (const { text, line } of [...literals(source), ...jsxText(source)]) {
        // A lone identifier is the wire value — the audit operation an archive
        // undone is recorded under, or the import result's field — not a word.
        if (!unarchive.test(text) || /^\w+$/.test(text.trim())) continue;
        said.push(`${path}:${line} "${text.trim().slice(0, 70)}"`);
      }
    }
    for (const path of ["docs/guide.md", "docs/how-to.md", "docs/mcp.md"]) {
      readFileSync(path, "utf8")
        .replaceAll(/```[\s\S]*?```/g, (block) => block.replaceAll(/[^\n]/g, " "))
        .split("\n")
        .forEach((line, index) => {
          if (unarchive.test(line.replaceAll(/`[^`]*`/g, ""))) said.push(`${path}:${index + 1}`);
        });
    }
    expect(said, "the product's word is Restore").toEqual([]);
  });
});

/**
 * `web.md` 11.8: the archived flag defines the view, so it lives in the
 * address, and it is one key wherever a page has the box.
 *
 * Accounts and Categories kept theirs in component state until a link needed
 * one: the Simple Balance file's result said "Restore it from Accounts" and
 * its link landed on a list hiding that account, with nothing a link could
 * carry to say otherwise. Written over every box rather than over those two,
 * the check found the budget page's as well. The population is every checkbox
 * whose `checked` is bound to a value named for archived records, so a sixth
 * page's box is inside it by what it binds; each such value has to be read
 * from `params.get("archived")` in the same file.
 */
describe("a box that shows or hides archived records", () => {
  const boxes = sourceFiles("src/client").flatMap((file) =>
    [...file.code.matchAll(/\bchecked=\{(\w*[Aa]rchived\w*)\}/g)].map((match) => ({
      where: `${file.path}:${file.code.slice(0, match.index).split("\n").length}`,
      fromTheAddress: new RegExp(`const ${match[1]!}\\s*=\\s*params\\.get\\("archived"\\)`).test(
        file.code,
      ),
    })),
  );

  it("is found on every page that has one", () => {
    expect(
      boxes.length,
      "a pattern that found nothing would pass by looking at nothing",
    ).toBeGreaterThanOrEqual(5);
  });

  it("reads its value from the address, under the one key", () => {
    expect(
      boxes.filter((box) => !box.fromTheAddress).map((box) => box.where),
      'read it from `params.get("archived")` and write it back with `setParams`',
    ).toEqual([]);
  });
});

describe("a cell with nothing in it", () => {
  it("writes the dash as a fallback and never as cell text", () => {
    const literal: string[] = [];
    for (const path of globSync("src/client/**/*.tsx")) {
      readFileSync(path, "utf8")
        .split("\n")
        .forEach((line, index) => {
          // `<td>—</td>` with nothing else on the line. A dash inside a
          // conditional is the fallback this rule is asking for.
          if (/<td[^>]*>\s*—\s*<\/td>/.test(line)) literal.push(`${path}:${index + 1}`);
        });
    }
    expect(literal, "a dash is what a missing value renders as, not what a cell says").toEqual([]);
  });

  /**
   * The other way to get a blank cell wrong: falling back to nothing at all.
   * The ledger file's "Every record" table wrote `{record.message ?? ""}` under
   * Why, so most rows had a silent empty cell beside sixteen tables that draw
   * the dash — one state rendered two ways (`web.md` 6.2). Read across the
   * client's table cells, so the next table cannot start a third way.
   */
  it("falls back to the dash and never to an empty string", () => {
    const blank: string[] = [];
    let cells = 0;
    for (const file of sourceFiles("src/client")) {
      for (const match of file.code.matchAll(/<td\b[^>]*>\s*\{([^{}]*)\}\s*<\/td>/g)) {
        cells += 1;
        if (/(?:\?\?|\|\|)\s*(?:""|''|``)\s*\)?\s*$/.test(match[1]!)) {
          blank.push(`${file.path}:${file.code.slice(0, match.index).split("\n").length}`);
        }
      }
    }
    expect(cells, "no single-expression cells found, so this examined nothing").toBeGreaterThan(20);
    expect(blank, "a missing value is drawn as the dash, not left blank").toEqual([]);
  });

  it("styles the uncategorized word the same way wherever it stands as text", () => {
    const bare: string[] = [];
    let styled = 0;
    for (const path of globSync("src/client/**/*.tsx")) {
      const source = readFileSync(path, "utf8");
      for (const match of source.matchAll(/<span([^>]*)>\s*Uncategorized\s*<\/span>/g)) {
        if (match[1]!.includes('className="subtle"')) styled += 1;
        else bare.push(`${path}: <span${match[1]}>`);
      }
    }
    // The two remaining sites are an inline-edit button's own label and its
    // `aria-label`, where the word takes the button's color by design and is
    // not a span at all. Only text standing on its own is in scope.
    expect(styled).toBeGreaterThan(2);
    expect(bare, "one state, one rendering").toEqual([]);
  });
});

/**
 * The worked sentences, held to the product rather than to a wish.
 *
 * `common.md` publishes a table of "worked sentences, so the voice is not
 * reinvented per site", and six of its thirteen rows named messages that were
 * nowhere in `src`. A table of sentences nobody says is worse than no table: it
 * reads as a reference, so the next person writes a fourteenth message rather
 * than reusing one of the thirteen, and the voice drifts under a document that
 * exists to stop it drifting.
 *
 * So the table now quotes the strings that ship, and this holds it there.
 */
describe("the worked sentences", () => {
  it("are the sentences the product actually says", () => {
    const guide = readFileSync("docs/standards/common.md", "utf8");
    const table = guide.slice(guide.indexOf("| Situation | Message |"));
    const rows = [...table.matchAll(/^\| ([^|]+?) \| ([^|]+?) \|$/gm)]
      .map((match) => [match[1]!.trim(), match[2]!.trim()] as const)
      .filter(([situation]) => situation !== "---");
    // A table that stopped parsing would pass by examining nothing.
    expect(rows.length).toBeGreaterThan(8);
    const source = SOURCES.map((path) => readFileSync(path, "utf8")).join("\n");
    const missing = rows
      .filter(([, message]) => !source.includes(message))
      .map(([situation, message]) => `${situation}: "${message}"`);
    expect(missing, "quote what ships, or ship what is quoted").toEqual([]);
  });
});

/**
 * A list with nothing in it says which kind of nothing.
 *
 * `web.md` 12.1: every list has four states and they are four different
 * screens — loading, empty because nothing exists yet, empty because nothing
 * matches the filter, and error. "No transactions yet" and "No transactions
 * match this view" are different sentences with different next actions, and
 * collapsing them is the most common way a list lies to somebody: the
 * transactions list told a person with an empty ledger to adjust a date range,
 * and the staged queue told somebody who had just imported four hundred rows
 * that nothing was staged.
 *
 * Read from the source, because each of these lists needs a router, a query
 * client and a session to render, and what is under test is that the two
 * screens exist rather than which words they use. The words are held where the
 * list is rendered — `tests/account-register-ui.test.tsx` does it for the
 * register, which is the same rule on a third list.
 */
describe("a filtered list with nothing in it", () => {
  /**
   * Every page that renders an empty state, and the ones where one message is
   * right listed with the argument.
   *
   * **This was a list of four and it missed two real defects.** It named
   * TransactionBrowser, Staging, Templates and Recurring — the four that were
   * already correct — so Payees told a mistyped search to go and commit a
   * transaction, and Accounts told somebody with every account archived that
   * they had none. A check that enumerates the compliant cases is not a check;
   * it is a record of what somebody had already looked at.
   *
   * The comment that stood here argued that deriving "is this list filtered"
   * would guess wrong, and it was right: `query` matches the `useQuery` import,
   * `search` matches the `location.search` every link carries, `filter` matches
   * `Array.filter`, and `search:` matches an object key. Four attempts, four
   * false positives, three of them pages with no controls at all.
   *
   * So the question is asked of every page and the exceptions are named — the
   * shape `NOT_A_FIELD` and `NOT_A_TOOL` already use here. An entry is a claim
   * that the list cannot be filtered into emptiness, and somebody has to
   * defend it.
   */
  const ONE_SITUATION: Record<string, string> = {
    // A log. Nothing on the page narrows it, so empty means empty.
    "src/client/pages/ActivityPage.tsx#No activity yet": "nothing on the page narrows the log",
    "src/client/pages/AccountStatementPage.tsx#Choose an account":
      "nothing has been asked for until an account is chosen",
    // The queue is the whole population: a reviewed pair leaves it.
    "src/client/pages/DuplicateReviewPage.tsx#No duplicates left to review":
      "no control narrows the queue",
    // The same queue, of the rows that may be half of a transfer.
    "src/client/pages/TransferMatchesPage.tsx#No transfers left to review":
      "no control narrows the queue",
    // One row's matches. The one control on them widens the search, and the
    // body says which search found nothing.
    "src/client/pages/TransferMatchesPage.tsx#No other half to offer":
      "the body names which search it was, and the control only widens it",
    // One pair, not a list: it empties when the last spelling is kept or
    // dropped, which is a change to the set rather than a view of it.
    "src/client/pages/DuplicateReviewPage.tsx#Nothing repeats this anymore":
      "the pair under review is not a list",
    // The Overview's archived box narrows the totals and the account list and
    // the spending beside them, which ask; the budget panel keeps the budgets
    // page's own default, which counts archived spending, so the box cannot be
    // why it is empty.
    "src/client/pages/DashboardPage.tsx#No monthly budget in this range":
      "the only narrowing is the shared date range",
    // One currency's spending, handed to whichever page draws it. The box that
    // narrows it is the page's, and so is the sentence naming it.
    "src/client/CurrencyOverview.tsx#No spending in this range":
      "the page that owns the box says it is a way out, through `noSpendingWays`",
    // A register for one account over the date range every view carries. 12.1
    // excludes that range deliberately: counting it would report every empty
    // account as a filtered one. The screens are told apart by the opening
    // balance and by whether a range is set at all — the balance alone called
    // an archived account, closed to zero, one where nothing had ever posted.
    "src/client/pages/AccountDetailPage.tsx#Nothing posted to this account in this range":
      "the only narrowing is the shared date range",
    // Every plan this ledger holds. The bar above narrows the report below it,
    // not this table.
    "src/client/pages/BudgetsPage.tsx#No standing budgets yet": "no control narrows the plan list",
    // The two checkboxes beside the period select both ship checked and both
    // only ever ADD rows — archived spending, and categories with no budget —
    // and `includeUnbudgeted` filters a period's rows rather than the periods.
    // So neither can be why the range holds no period, and the message names
    // the one thing that can.
    "src/client/pages/BudgetsPage.tsx#Nothing budgeted in this range":
      "the only narrowing is the shared date range",
    // What each category cost in the finished months, on a page with no control
    // that narrows them.
    "src/client/pages/BudgetSetUpPage.tsx#No spending is filed under a category":
      "nothing on the page narrows the months it goes by",
    "src/client/pages/BudgetSetUpPage.tsx#No month has finished yet":
      "nothing on the page narrows the months it goes by",
    // The one list whose "nothing matches" answer differs per control value
    // rather than being one sentence: it reads the basis select and says what
    // that basis counts and why there is none of it.
    "src/client/pages/BudgetsPage.tsx#Nothing to project yet":
      "the body already names the control, per basis",
    // The groups table, which is its own list beside the categories one. The
    // search box and the archived toggle narrow the categories; nothing on the
    // page narrows groups.
    "src/client/pages/CategoriesPage.tsx#No groups yet": "no control narrows the group list",
    // Three preconditions rather than a list: no account, every account
    // frozen, and no file chosen yet. None of the three can be reached by
    // narrowing anything, because there is nothing to narrow until a file is.
    "src/client/pages/ImportPage.tsx#Every account is frozen": "a precondition, not a list",
    "src/client/pages/ImportPage.tsx#No file yet": "a precondition, not a list",
    "src/client/pages/ImportPage.tsx#No rows in this file":
      "the file is empty, and nothing hides it",
    // The agents a person has approved. Nothing on the page narrows that set:
    // revoking removes one, which is a change to the set rather than a view
    // of it.
    "src/client/ConnectedAgents.tsx#Nothing is connected": "no control narrows the agent list",
    // One agent's history and what it is waiting on. The page is about that
    // agent, and nothing on it narrows either list.
    "src/client/pages/AgentPage.tsx#Nothing yet": "no control narrows one agent's history",
    "src/client/pages/AgentPage.tsx#Nothing is waiting": "no control narrows what is waiting",
  };

  /** Everything between a call's parentheses, counted rather than sliced. */
  const callArguments = (source: string, open: string) => {
    const start = source.indexOf(open);
    if (start < 0) return "";
    let depth = 0;
    for (let at = start + open.length - 1; at < source.length; at++) {
      if (source[at] === "(") depth += 1;
      else if (source[at] === ")") {
        depth -= 1;
        if (depth === 0) return source.slice(start + open.length, at);
      }
    }
    return "";
  };

  const withEmptyState = sourceFiles("src/client").filter(
    (file) => file.path.endsWith(".tsx") && file.code.includes("<EmptyState"),
  );

  /**
   * One self-closing JSX element, from its `<` to the `/>` that closes it.
   *
   * Counted rather than sliced to the next `/>`, for the reason a sweep over
   * this file met twice: a prop holding an element or a path ends the slice at
   * its own slash, and the rest of the element is then read as though it were
   * not there. So a `/` closes this one only outside every brace and string.
   */
  const jsxElement = (code: string, from: number) => {
    let depth = 0;
    let index = from;
    while (index < code.length) {
      const character = code[index]!;
      if (character === "{") depth += 1;
      else if (character === "}") depth -= 1;
      else if (character === '"' || character === "'" || character === "`") {
        const quote = character;
        index += 1;
        while (index < code.length && code[index] !== quote) {
          if (code[index] === "\\") index += 1;
          index += 1;
        }
      } else if (character === "/" && code[index + 1] === ">" && depth === 0) {
        return code.slice(from, index + 2);
      }
      index += 1;
    }
    return code.slice(from);
  };

  /**
   * The words on the empty screen, which is what names it in the register.
   *
   * The longest string literal in the `title` prop, because a title is often a
   * conditional of two and the expression deciding between them carries
   * literals of its own — the account register's reads `compareMoney(opening,
   * "0")`, and taking the first literal would have keyed that list as `#0`.
   * Keyed by what it says rather than by a line, so moving a list inside its
   * page changes nothing and rewording its headline is a decision somebody
   * sees.
   */
  const titleOf = (element: string) => {
    const at = element.indexOf("title=");
    if (at < 0) return "";
    const start = at + "title=".length;
    if (element[start] === '"') return element.slice(start + 1, element.indexOf('"', start + 1));
    if (element[start] !== "{") return "";
    let depth = 0;
    let index = start;
    while (index < element.length) {
      if (element[index] === "{") depth += 1;
      else if (element[index] === "}" && (depth -= 1) === 0) break;
      index += 1;
    }
    let longest = "";
    for (const literal of element.slice(start + 1, index).matchAll(/"([^"]*)"/g)) {
      if (literal[1]!.length > longest.length) longest = literal[1]!;
    }
    return longest;
  };

  /**
   * Every empty screen in the product, one entry per LIST rather than one per
   * file — which is the whole of what this check was missing.
   *
   * The test that stood here passed a file on `file.code.includes(
   * "emptyScreen(")`, so one list asking the question excused every other list
   * in the same file. `CategoriesPage` renders two: the categories, which ask,
   * and the groups beside them, which do not. `BudgetsPage` renders three and
   * was excused by one line of register. That is the same shape as the defect
   * the register's own entry describes — an opt-out that costs nothing is taken
   * by accident — one level up from the case it already fixed.
   *
   * A list asks the question by using what `emptyScreen` handed back: the names
   * bound off it are read per file, and the element has to mention one. A page
   * that calls it for its other list no longer covers this one.
   */
  const emptyStates = withEmptyState.flatMap((file) => {
    const bound = [...file.code.matchAll(/const\s*\{([^}]*)\}\s*=\s*emptyScreen\(/g)]
      .flatMap((match) => match[1]!.split(",").map((name) => name.trim()))
      .filter(Boolean);
    return [...file.code.matchAll(/<EmptyState\b/g)].map((hit) => {
      const element = jsxElement(file.code, hit.index);
      return {
        key: `${file.path}#${titleOf(element)}`,
        asks: bound.some((name) => new RegExp(`\\b${name}\\b`).test(element)),
        compact: /\bcompact\b/.test(element),
        guide: /\bguide=/.test(element),
      };
    });
  });

  it("is asked of every page that renders one", () => {
    // An empty population passes every claim made over it.
    expect(withEmptyState.length).toBeGreaterThanOrEqual(10);
    expect(withEmptyState.map((file) => file.path)).toContain("src/client/pages/PayeesPage.tsx");
    // And of every list on those pages, which is more lists than pages. A
    // reader that stopped finding elements would report one per file and pass.
    expect(emptyStates.length).toBeGreaterThan(withEmptyState.length);
    expect(emptyStates.filter((state) => state.key.endsWith("#"))).toEqual([]);
  });

  /**
   * Every list asks the same function, or says in one sentence why it has no
   * question to ask.
   *
   * The question is whether the list decides its screen through `emptyScreen`,
   * which is the one place `src/client/list-filters.ts` keeps the rule. A list
   * that renders an empty state and asks nothing is either a defect or an entry
   * above with an argument.
   */
  it("distinguishes nothing-yet from nothing-matching", () => {
    const collapsed = emptyStates
      .filter((state) => !state.asks && !(state.key in ONE_SITUATION))
      .map((state) => state.key);
    expect(collapsed, "ask `emptyScreen`, or name the list above with why not").toEqual([]);
    // An exemption list as long as the population would pass by examining
    // nothing.
    expect(emptyStates.length - Object.keys(ONE_SITUATION).length).toBeGreaterThan(6);
  });

  it("excuses nothing that no longer renders an empty state", () => {
    // A register outlives the code it excuses unless something says so.
    const keys = new Set(emptyStates.map((state) => state.key));
    expect(Object.keys(ONE_SITUATION).filter((key) => !keys.has(key))).toEqual([]);
    // And nothing that has since started asking, which would leave an argument
    // standing for a list that no longer needs one.
    const asking = new Set(emptyStates.filter((state) => state.asks).map((state) => state.key));
    expect(Object.keys(ONE_SITUATION).filter((key) => asking.has(key))).toEqual([]);
  });

  /**
   * The money guides, which an agent could read and nothing told a person about.
   *
   * A page with nothing on it yet is where somebody is wondering what it is
   * for. Named here are the empty screens that are not that: work that has run
   * out, a step of a form, and an archive that holds everything.
   */
  it("links a guide from every page that has nothing on it yet", () => {
    const NO_GUIDE = new Set([
      "src/client/pages/DashboardPage.tsx#No accounts in this view",
      "src/client/pages/DuplicateReviewPage.tsx#No duplicates left to review",
      "src/client/pages/DuplicateReviewPage.tsx#Nothing repeats this anymore",
      "src/client/pages/TransferMatchesPage.tsx#No transfers left to review",
      "src/client/pages/TransferMatchesPage.tsx#No other half to offer",
      "src/client/pages/ImportPage.tsx#Every account is frozen",
      "src/client/pages/ImportPage.tsx#No file yet",
      "src/client/pages/ImportPage.tsx#No rows in this file",
      "src/client/pages/AccountStatementPage.tsx#Choose an account",
      "src/client/pages/TagsPage.tsx#No tags match",
    ]);
    const whole = emptyStates.filter((state) => !state.compact);
    expect(whole.length).toBeGreaterThan(NO_GUIDE.size);
    expect(
      new Set(whole.filter((state) => !state.guide).map((state) => state.key)),
      "say which guide is about this page, or name it above",
    ).toEqual(NO_GUIDE);
  });

  it("decides it from the filters the reader can reach, and not from the row count", () => {
    // Three things may never appear inside an `emptyScreen` call, and each was
    // a shipped defect. The row count is zero either way, so a check on it
    // cannot tell the two screens apart. The date range is carried by every
    // view, so counting it would report an empty ledger as a filtered one. And
    // a `fixed*` prop is the page's own subject — the register passed four of
    // them, which is why a category created a minute ago was told to clear
    // filters that are not on the screen.
    // What this cannot see, said here rather than left for somebody to assume
    // otherwise: it reads the call's own text, so a page that puts its subject
    // behind a named constant passes. The shape it does catch is the one that
    // shipped — four props spelled `fixed*` listed beside the search box.
    const asking = withEmptyState.filter((file) => file.code.includes("emptyScreen("));
    expect(asking.length, "nothing asks, so this examined nothing").toBeGreaterThan(6);
    const wrong: string[] = [];
    for (const file of asking) {
      const args = callArguments(file.code, "emptyScreen(");
      expect(args, `${file.path}: unbalanced emptyScreen call`).not.toBe("");
      if (/\.length/.test(args)) wrong.push(`${file.path}: a row count`);
      if (/\bstart\b|\bend\b/.test(args)) wrong.push(`${file.path}: the date range`);
      if (/fixed[A-Z]/.test(args)) wrong.push(`${file.path}: the page's own subject`);
    }
    expect(wrong).toEqual([]);
  });
});

/**
 * The fourth state, which is not a banner above the other three.
 *
 * `web.md` 12.1 asks for four screens — loading, nothing yet, nothing matching,
 * and error — and six lists were showing three of them plus a stripe. React
 * Query's `isPending` is `status === "pending"`, so an errored query is not
 * pending: it fell straight past the loading branch into the empty state, and
 * the page said "No transactions yet" over the top of an alert explaining that
 * it could not tell. Telling somebody their ledger is empty when the truth is
 * that the request failed is the most consequential way a list can lie.
 *
 * Read from the source, because the shape is structural: a list slot that can
 * render an `EmptyState` has to consult the query's `error` somewhere in the
 * same expression. jsdom would need every one of these pages mounted with a
 * failing fetch to see the same thing.
 */
describe("a list whose query failed", () => {
  /**
   * Every list that renders an `EmptyState`, checked at the slot rather than
   * in the file.
   *
   * The first version of this grepped the whole source for the query's `error`,
   * which every one of these pages mentions anyway in the alert above the list
   * — so it passed on all nine and would have passed on all six defects. The
   * guard has to be in the expression that decides the slot, so the window is
   * the text immediately before the `EmptyState` it governs.
   */
  const WINDOW = 700;
  const GUARD = /\b[A-Za-z]*[Ee]rror\b[^;]{0,40}\?/;

  /**
   * Two that the window cannot read, named with what makes each exempt.
   *
   * The register is by the empty state's own title, which is stable, rather
   * than by a line number that drifts with every edit above it.
   */
  const EXEMPT = new Map([
    [
      "Nothing posted to this account yet",
      // Guarded at the head of the same chain rather than beside the slot:
      // `AccountDetailPage.tsx` is `register.error && … ? <ReadFailures> : …`, and the
      // register's table sits ninety lines below it inside that same ternary.
      /register\.error &&/,
    ],
    [
      "No spending in this range",
      // No query behind it. It draws one currency of an answer it is handed,
      // so there is an answer; the page that asked guards the asking.
      /currency: Summary\["currencies"\]\[number\];/,
    ],
    [
      "No other half to offer",
      // Guarded at the head of the same chain, a card and a list above it.
      /matches\.error \? null :/,
    ],
    // Drawn by a component of their own, behind the failure in the page that
    // asked and holding the answer it is handed.
    [
      "No spending is filed under a category",
      /query\.error \|\| !data \? null : rows\.length === 0 \? \(\s*<NothingToOffer/,
    ],
    [
      "No month has finished yet",
      /query\.error \|\| !data \? null : rows\.length === 0 \? \(\s*<NothingToOffer/,
    ],
    // Handed to the list that asks, which is the one place either is drawn: the
    // test below holds it to drawing one only behind its own failure.
    ["No activity yet", /<ActivityList\s+empty=\{/],
    ["Nothing yet", /<ActivityList\s+clientId=\{clientId\}\s+empty=\{/],
    [
      "No file yet",
      // No query behind it. This is the CSV preview before a file is chosen —
      // local state, not a request that can fail, so there is no error for it
      // to be behind.
      /const \[csv, setCsv\]|setCsv\(/,
    ],
    // It says what to do first, and nothing about what is in the ledger.
    ["Choose an account", /\{!accountId \? \(\s*<EmptyState/],
    // The same preview, of a file that was read and had none.
    ["No rows in this file", /const fileRows:/],
  ]);

  /**
   * `DuplicateReviewPage` is the one that cannot be read this way: its empty
   * state is a `caughtUp` constant defined far above, and the guard sits at the
   * two use sites. Named, and its shape asserted directly.
   */
  const AT_THE_USE_SITE = "src/client/pages/DuplicateReviewPage.tsx";

  it("shows the failure instead of claiming there is nothing", () => {
    const unguarded: string[] = [];
    let checked = 0;
    for (const path of globSync("src/client/**/*.tsx")) {
      if (path === AT_THE_USE_SITE) continue;
      const source = readFileSync(path, "utf8");
      for (const match of source.matchAll(/<EmptyState/g)) {
        const before = source.slice(Math.max(0, match.index - WINDOW), match.index);
        const after = source.slice(match.index, match.index + WINDOW);
        checked += 1;
        const exemption = [...EXEMPT].find(([title]) => after.includes(`"${title}"`));
        if (exemption) {
          // The exemption is only good while the reason for it still holds.
          expect(source, `${path} no longer matches its exemption`).toMatch(exemption[1]);
          continue;
        }
        if (!GUARD.test(before)) {
          unguarded.push(`${path}:${source.slice(0, match.index).split("\n").length}`);
        }
      }
    }
    expect(unguarded, "the empty state has to be behind the error, not beside it").toEqual([]);
    expect(checked, "no empty states found, so this examined nothing").toBeGreaterThan(8);
    const history = readFileSync("src/client/ActivityList.tsx", "utf8");
    expect(history.match(/return empty;/g), "drawn in one place").toHaveLength(1);
    expect(history).toMatch(
      /if \(events\.error && !items\.length\)\s+return <ReadFailures .*\n.*return empty;/,
    );
  });

  it("puts the duplicate queue's finished screen behind its error too", () => {
    const source = readFileSync(AT_THE_USE_SITE, "utf8");
    // One or the other, never both: "No duplicates left to review" is the one
    // screen that says somebody is finished, and it was printed over an alert
    // saying the queue could not be read.
    expect(source).toMatch(/error \? <Alert>\{error\.message\}<\/Alert> : caughtUp/);
    expect(source).not.toMatch(
      /\{error \? <Alert>\{error\.message\}<\/Alert> : null\}\s*\{caughtUp\}/,
    );
  });
});

/**
 * `web.md` 12.1's error state, asked of every read rather than of every list.
 *
 * The check above holds a list's empty state behind its own query's error.
 * What it cannot see is a read that feeds no list — the accounts and
 * categories behind a picker, a label, a currency — and those are where the
 * defect kept being found. The staged queue's accounts or categories failing
 * read as every row on an "Unknown account", every amount a dash and every
 * category "Uncategorized", with nothing on the page to say the facts were
 * missing rather than absent; the CSV preview's categories the same. Written
 * over the client rather than over those two pages, the check found three
 * more: the settings page told somebody their deployment had no mail server
 * because the read that would say so had failed, and the budget form and the
 * recurrence form offered empty pickers with no word why.
 *
 * So the population is every `useQuery` and `useInfiniteQuery` bound to a name
 * in `src/client`, found by the hook rather than by page, and each has its
 * failure read in the component that holds it — `.error`, `.isError` or
 * `.status` — or is registered here with what makes nothing on the page untrue
 * while it has failed. What it cannot see is whether the reading is any good:
 * an `.error` mentioned in a comment-free expression that renders nothing
 * passes, and saying so is the honest version of this check.
 */
describe("a read whose failure nothing on the page says", () => {
  /** Each top-level function or `const` of a file, `export default function` included. */
  const components = (code: string) => {
    const lines = code.split("\n");
    const starts = lines.flatMap((line, index) =>
      /^(?:export\s+)?(?:default\s+)?(?:async\s+)?function\s|^(?:export\s+)?const\s+\w+\s*=/.test(
        line,
      )
        ? [index]
        : [],
    );
    return starts.map((start, position) => {
      const body = lines.slice(start, starts[position + 1] ?? lines.length).join("\n");
      return { name: /(?:function|const)\s+(\w+)/.exec(body)?.[1] ?? "(anonymous)", body };
    });
  };

  /**
   * Reads whose failure leaves the page saying nothing untrue, keyed by file,
   * component and query name. Each reason says what the page shows without the
   * answer; "it is only a lookup" is not one, because that is what the staged
   * queue's two were.
   */
  const SAYS_NOTHING_WITHOUT_IT = new Map([
    [
      "src/client/App.tsx Shell deployment",
      "The operator's privacy and terms links, drawn from the answer or not at all; nothing " +
        "on the page says the deployment has neither.",
    ],
    [
      "src/client/ActivityList.tsx ActivityList categories",
      "What a budget is for, by name. Without it the line says a budget plan was edited and " +
        "not which, as it does for one whose category has since been deleted.",
    ],
    [
      "src/client/ActivityList.tsx ActivityList groups",
      "The same name where a budget is for a group, on the same terms.",
    ],
    [
      "src/client/ActivityList.tsx ActivityList accounts",
      "Which account was reconciled, by name, on the same terms again.",
    ],
    [
      "src/client/pages/ReconcilePage.tsx ReconcilePage accounts",
      "What would bring a frozen account back, as on the account's own page. The account itself " +
        "says it is frozen, and that read shows its failure.",
    ],
    [
      "src/client/pages/AccountDetailPage.tsx AccountDetailPage accounts",
      "What would bring a frozen account back. The transactions below read the same list under " +
        "the same key and show its failure.",
    ],
    [
      "src/client/SplitAccounts.tsx InterestOffer loan",
      "A month's interest, offered beside a split. The form works without it, the statement has " +
        "the exact figure, and nothing on the page says a loan has none.",
    ],
    [
      "src/client/writable-accounts.ts useFreeze session",
      "The shell's own session, served from its cache: the shell reads its failure and renders " +
        "no page without it, so this copy is never the one that failed.",
    ],
    [
      "src/client/StarterCategories.tsx StarterCategories session",
      "The same copy of the shell's session, on the same terms.",
    ],
    [
      "src/client/StarterCategories.tsx StarterCategories existing",
      "Offers a list to somebody with no categories. Without the answer nothing is offered, and " +
        "nothing is said about how many there are.",
    ],
    [
      "src/client/forms.tsx usePayeeSuggestions suggestions",
      "Suggestions under every payee box. Without them the box takes what is typed, as it does " +
        "for a payee nobody has used yet.",
    ],
    [
      "src/client/forms.tsx TransactionForm templates",
      "Start from a template is drawn only when there are templates to start from; without the " +
        "answer the form is the form without that shortcut, and says nothing about templates.",
    ],
    [
      "src/client/forms.tsx useNotificationsAvailable options",
      "Answers undefined until the deployment has said whether it sends mail, and both forms " +
        "that ask claim nothing about mail while it is undefined.",
    ],
    [
      "src/client/pages/SettingsPage.tsx SettingsPage authOptions",
      "The plan tab and the note under the password form are each drawn only from an answer; " +
        "without one the tab is not offered and the note is not written.",
    ],
    [
      "src/client/pages/AgentPage.tsx AgentPage last",
      "The name of an agent whose access has ended, for the title. The list below reads the same " +
        "history and shows its failure, and the title falls back to what the page is.",
    ],
    [
      "src/client/pages/AgentPage.tsx Waiting accounts",
      "The account's name and currency beside a row that is waiting. Without them the row says " +
        "neither, and what is waiting is still all there.",
    ],
    [
      "src/client/pages/ReportsPage.tsx ReportPage accounts",
      "Chooses only where an empty report's button goes. Without an answer it goes to " +
        "Transactions, which is where it went before anybody asked, and says nothing about accounts.",
    ],
    [
      "src/client/pages/StagingPage.tsx StagingPage duplicateCount",
      "A shortcut into the duplicate review, offered only with a count. Every duplicate row " +
        "still carries its own flag and the Status filter still finds them.",
    ],
    [
      "src/client/pages/StagingPage.tsx StagingPage transferCount",
      "The same shortcut into the possible transfers, on the same terms: each row carries its " +
        "own badge and the Status filter still finds them.",
    ],
    [
      "src/client/review-queue.tsx useReviewQueue query",
      "Handed back whole to the page that walks the queue. Both read its error beside their " +
        "own, which tests/ui-copy.test.ts cannot follow through a hook.",
    ],
  ]);

  const reads = sourceFiles("src/client").flatMap((file) =>
    components(file.code).flatMap(({ name, body }) =>
      [...body.matchAll(/const\s+(\w+)\s*=\s*use(?:Infinite)?Query\b/g)].map((match) => {
        const query = match[1]!;
        return {
          key: `${file.path} ${name} ${query}`,
          read: new RegExp(`\\b${query}\\??\\.(?:error|isError|status)\\b`).test(body),
        };
      }),
    ),
  );

  it("finds the reads it is about", () => {
    // A pattern that stopped matching would pass every read it no longer saw.
    expect(reads.length).toBeGreaterThan(50);
    expect(reads.map((one) => one.key)).toContain(
      "src/client/pages/StagingPage.tsx StagingPage categories",
    );
  });

  it("says when one failed, or is registered with why nothing it shows is untrue", () => {
    const silent = reads
      .filter((one) => !one.read && !SAYS_NOTHING_WITHOUT_IT.has(one.key))
      .map((one) => one.key);
    expect(silent, "read the query's error where its answer is used").toEqual([]);
  });

  /**
   * The server answers an outage with one sentence whatever was asked, so on its
   * own it says that something is wrong and not what is missing. `ReadFailures`
   * says which, and has the button that asks again.
   */
  it("opens with what failed, through the one component that does", () => {
    const OF_THEIR_OWN = new Map([
      ["src/client/App.tsx options", "The sign-in form, which has nothing else on it."],
      ["src/client/App.tsx session", "The whole page, with its own Try again."],
      ["src/client/pages/ImportPage.tsx named", "Says which column was refused, or asks again."],
    ]);
    const bare = sourceFiles("src/client").flatMap(({ path, code }) =>
      [...code.matchAll(/const\s+(\w+)\s*=\s*use(?:Infinite)?Query\b/g)]
        .map((match) => match[1]!)
        .filter((query) =>
          new RegExp(`<Alert[^>]*>[^<]*\\{\\(?${query}\\.error( as Error\\))?\\.message\\}`).test(
            code,
          ),
        )
        .map((query) => `${path} ${query}`),
    );
    expect([...new Set(bare)].sort()).toEqual([...OF_THEIR_OWN.keys()].sort());
  });

  it("registers only reads that exist and still say nothing", () => {
    const silent = new Set(reads.filter((one) => !one.read).map((one) => one.key));
    for (const [key, reason] of SAYS_NOTHING_WITHOUT_IT) {
      expect(silent.has(key), `${key} is gone, or reads its failure now`).toBe(true);
      expect(reason.length).toBeGreaterThan(40);
    }
  });
});
