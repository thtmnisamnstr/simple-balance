import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

/**
 * Every service function that bumps a version compares before it writes.
 *
 * `AGENTS.md` (the postings bullet) and `docs/standards/code/services.md` §2.2:
 * an edit that changes nothing writes nothing, not even a new version. The
 * 0.2.0 sandbox smoke test found the rule held for postings alone — every
 * update rewrote its row and bumped its version whatever it had been sent — so
 * this derives its population from the product: any service function whose
 * body writes `version: … + 1` has to show one of the comparisons, or be
 * named below with the reason its writes always change something.
 * `tests/integration/unchanged-edits.integration.test.ts` is what proves the
 * comparisons are right; this is what stops a new update path forgetting one.
 */
const SERVICES = path.join(import.meta.dirname, "..", "src/server/services");

const ALWAYS_A_CHANGE: Record<string, string> = {
  mergeCategories: "rewrites only rows that name a category being merged away, so each one moves",
  mergePayees: "rewrites only rows that carry a payee being merged away, so each one moves",
  replaceTags: "rewrites only entries that carry a tag being merged away or deleted",
  deleteStageBatch: "takes rows still in the queue out of it, which changes their status",
  commitBatch: "turns queued rows into transactions, which changes their status",
  voidTransactions: "passes over a row already deleted and voids the rest",
  resolveCategoryByName: "writes only to bring a category back or to widen what it may carry",
  settleImportedCategories: "writes only to bring an archived category back",
  writeRecord:
    "finishes a reconciliation, reopens it or brings its adjustment into line; the one caller that may be told what is already so compares first",
  settleJoinedHalves: "gives each half the entry its transfer became, or takes it out of the queue",
  writeStage: "joins a row, gives it back, or changes its type to or from a transfer",
};

/** A write whose rows were compared by the function that planned them. */
const COMPARED_BY: Record<string, string> = {
  writeStageEdits: "planStageEdits",
  writeBulkEdits: "planBulkEdits",
  // Its other caller moves an amount, which is always more than nothing.
  writeBudgetEntry: "setBudgetEntry",
};

/**
 * Any `version: <something> + 1`, and the SQL spelling. It named the six
 * operands it had met, so `existing.version + 1` — four writes in the category
 * and import services — bumped a version and was never asked to compare.
 */
const BUMP = /version:\s*[A-Za-z_$][\w$.]*\s*\+\s*1\b|version:\s*sql`\$\{[\w.]+\.version\} \+ 1`/;
const COMPARES =
  /changesNothing\(|same(?:StagedRow|StoredValue)\(|\(before\.(?:archivedAt|deletedAt) !== null\) ===|deletedAt === null\)/i;

/** Private ones too: a bulk write's rows are written by a helper of its own. */
function serviceFunctions() {
  return readdirSync(SERVICES)
    .filter((name) => name.endsWith(".ts"))
    .flatMap((file) =>
      readFileSync(path.join(SERVICES, file), "utf8")
        .split(/^(?=(?:export )?(?:async )?function |(?:export )?const \w+ = )/m)
        .flatMap((body) => {
          const name = /^(?:export )?(?:async )?(?:function|const) (\w+)/.exec(body)?.[1];
          return name ? [{ file, name, body }] : [];
        }),
    );
}

function versionBumpingFunctions() {
  const all = serviceFunctions();
  const compares = (name: string) =>
    all.some((one) => one.name === name && COMPARES.test(one.body));
  return all
    .filter((one) => BUMP.test(one.body))
    .map(({ file, name }) => ({ file, name, compares: compares(COMPARED_BY[name] ?? name) }));
}

describe("a write that bumps a version", () => {
  it("compares what it would store with what is stored first", () => {
    const missing = versionBumpingFunctions()
      .filter((one) => !one.compares && !(one.name in ALWAYS_A_CHANGE))
      .map((one) => `${one.file}: ${one.name}`);
    expect(missing).toEqual([]);
  });

  it("names an exception only for a function that still bumps without comparing", () => {
    const bumping = new Map(versionBumpingFunctions().map((one) => [one.name, one]));
    for (const name of Object.keys(ALWAYS_A_CHANGE)) {
      expect(bumping.get(name)?.compares, `${name} is still an exception`).toBe(false);
    }
  });

  it("finds the updates it is about", () => {
    const names = versionBumpingFunctions().map((one) => one.name);
    for (const name of [
      "updateTransaction",
      "updateAccount",
      "updateCategory",
      "updateStage",
      ...Object.keys(COMPARED_BY),
    ]) {
      expect(names).toContain(name);
    }
  });
});
