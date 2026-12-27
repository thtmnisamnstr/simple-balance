import { globSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

/**
 * The history names an agent by looking its registration up, so the name it
 * shows is the one the agent had at the time only while a name is written once
 * and a registration somebody approved stays where it is.
 *
 * Read from the source, because what would break it is a write that does not
 * exist yet: a rename, or a sweep that takes agents nobody uses anymore.
 */
const SOURCES = globSync("src/server/**/*.ts").map((file) => ({
  file,
  text: readFileSync(file, "utf8"),
}));

/** Each statement starting with one of these calls on the registrations, to its semicolon. */
const statements = (call: string) =>
  SOURCES.flatMap(({ file, text }) =>
    [
      ...text.matchAll(
        new RegExp(
          `\\.${call}\\(\\s*(?:oauthClient|legacyOauthApplication)\\s*\\)[\\s\\S]*?;\\n`,
          "g",
        ),
      ),
    ].map((match) => ({ file, statement: match[0] })),
  );

describe("an agent's name", () => {
  it("is written when it registers and never again", () => {
    const updates = statements("update");
    expect(updates.length).toBeGreaterThan(0);
    for (const { file, statement } of [...updates, ...statements("insert")]) {
      const changed = [...statement.matchAll(/(?:\.set\(|onConflictDoUpdate\()[\s\S]*/g)].join("");
      expect(changed, file).not.toMatch(/\bname\b/);
    }
  });

  it("is deleted with its registration only where nobody ever approved it", () => {
    const deletes = statements("delete");
    expect(deletes.length).toBeGreaterThan(0);
    for (const { file, statement } of deletes) {
      expect(statement, file).toMatch(/isNull\(\w+\.firstAuthorizedAt\)/);
    }
  });
});
