import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { sourceFiles, topLevelDeclarations } from "./support/source.js";

/**
 * `docs/standards/code/errors.md` 2 and 2.4, the two halves a type cannot hold.
 *
 * `ServiceErrorCode` already admits `FORBIDDEN` and `REAUTHENTICATION_REQUIRED`
 * (`src/shared/domain.ts:2597`), so `new AppError("FORBIDDEN", …)` type-checks
 * anywhere under `src/server`: what the compiler refuses is a *transport* code
 * in an `AppError`, and nothing else. Who may construct one, and who may hand a
 * second audience its own sentence, are populations rather than types — so they
 * are counted here, the way `tests/service-errors.test.ts` counts bare throws.
 */

/** Where the second audience has been argued for, and what the agent is given. */
const SECOND_AUDIENCE = [
  {
    where: "src/server/services/categories.ts",
    declaration: "assertNormalizedNameAvailable",
    raises: "duplicate",
    times: 1,
    because:
      "The name is an archived category's, and Categories leaves those out. A person turns on " +
      "Show archived to find it, and an agent calls archive_category to bring it back.",
  },
  {
    where: "src/server/services/accounts.ts",
    declaration: "assertAccountAllowance",
    raises: "conflict",
    times: 1,
    because:
      "The move that works is buying a plan, and buying one is session-only by AGENTS.md. " +
      "An agent told to upgrade is told to do something it holds no credential for, so it " +
      "is told the number and who to ask instead.",
  },
  {
    where: "src/server/services/accounts.ts",
    declaration: "setAccountArchived",
    raises: "conflict",
    times: 1,
    because:
      "The same ceiling met from the other side: coming out of the archive needs a free " +
      "place. Here the move that works is one an agent can make, so it is named — archive " +
      "or delete an account that is in use — rather than the browser's upgrade.",
  },
  {
    where: "src/server/services/accounts.ts",
    declaration: "assertAccountsWritable",
    raises: "validationError",
    times: 1,
    because:
      "A frozen account arrives under the code that means 'fix the arguments', and no " +
      "argument an agent can change gets past it. The browser is offered activating or " +
      "upgrading; the agent is told which tools report the freeze and what ends it.",
  },
  {
    where: "src/server/services/accounts.ts",
    declaration: "setActiveAccounts",
    raises: "conflict",
    times: 1,
    because:
      "The other direction: this is a call an agent can make, so the refusal names it and " +
      "says what a valid one looks like rather than handing the job to a person.",
  },
  {
    where: "src/server/services/ledger-file.ts",
    declaration: "planRefusal",
    raises: "validationError",
    times: 1,
    because:
      "Adding a Simple Balance file on a plan that keeps fewer accounts in use than the file " +
      "brings. The browser is offered choosing which arrive archived, or upgrading; an agent " +
      "can do the first and not the second, so it is told the numbers and the field that " +
      "takes the choice, and nothing about a bigger plan — the allowance's precedent.",
  },
  {
    where: "src/server/services/ledger-file.ts",
    declaration: "assertPlannedUnderLock",
    raises: "conflict",
    times: 1,
    because:
      "An add or a move that met a ledger changed after it was read — an account renamed or added " +
      "under the name the file's is matched by. The browser's way back is the button beside " +
      "the refusal, named in its own words — Check file again — and an agent has no " +
      "button, so it is told the tool that reads the file again.",
  },
  {
    where: "src/server/services/ledger-file.ts",
    declaration: "stageFileRows",
    raises: "conflict",
    times: 1,
    because:
      "Another import staging the same rows first, met by an add's transactions or by the " +
      "file's own staged rows in an add or a move. The same two ways back as the one above: " +
      "the browser's button, and for an agent the tool that reads the file again.",
  },
  {
    where: "src/server/services/ledger-file.ts",
    declaration: "movedEntryRefusal",
    raises: "conflict",
    times: 1,
    because:
      "Another import writing one of a move's transactions into the books first. The same " +
      "two ways back: Check file again for the browser, the preview tool for an agent.",
  },
  {
    where: "src/server/services/ledger-file.ts",
    declaration: "moveLedgerFile",
    raises: "conflict",
    times: 1,
    because:
      "A part whose balances would not come out. A person is told the two causes they can act on from " +
      "the page that shows which parts are in, and an agent, which cannot see that page, is " +
      "told to preview each earlier part, send the one not yet moved, and this one again.",
  },
  {
    where: "src/server/services/batches.ts",
    declaration: "rowsLeftOut",
    raises: "conflict",
    times: 1,
    because:
      "Rows that changed while a bulk write was going in, left out of it. The page reads its " +
      "list again by itself, so a person needs the count and the reason; an agent is told " +
      "where the ids and reasons are, and which call reads those rows again.",
  },
  {
    where: "src/server/services/csv-accounts.ts",
    declaration: "openCsvAccounts",
    raises: "validationError",
    times: 1,
    because:
      "An account to open for rows with no day anybody can read. The import page asks for no " +
      "opening day, so a person is sent to the column or to the Accounts page, and a program " +
      "is told the field that settles it.",
  },
  {
    where: "src/server/services/staging.ts",
    declaration: "stagedRowsMissing",
    raises: "notFound",
    times: 1,
    because:
      "A commit, a delete or a mass edit naming staged rows that are not waiting. The " +
      "diagnosis is one sentence; the advice is not — a person reloads the queue on screen, " +
      "and an agent has no screen, so it is told the ids that missed and the call that " +
      "lists what is still staged.",
  },
  {
    where: "src/server/services/transactions.ts",
    declaration: "selectBulkSnapshot",
    raises: "notFound",
    times: 1,
    because:
      "A mass edit or delete naming transactions this ledger never held. The same split: " +
      "reload the list for a person; the ids that missed, and the call that reads ids, for " +
      "an agent.",
  },
  {
    where: "src/server/services/transaction-templates.ts",
    declaration: "lockSelectedTemplates",
    raises: "notFound",
    times: 1,
    because: "The template mass edit and delete, the same refusal and the same split.",
  },
  {
    where: "src/server/services/transactions.ts",
    declaration: "assertKeepsJoinedHalf",
    raises: "conflict",
    times: 2,
    because:
      "An edit that would drop half of a joined transfer, or the line joined to one part of a " +
      "split. Both are sent to undo the join, " +
      "which is a menu item in the browser and, for an agent, a tool and the id it takes.",
  },
  {
    where: "src/server/services/reconciliations.ts",
    declaration: "assertTickable",
    raises: "notFound",
    times: 1,
    because:
      "Entries that cannot be ticked against this statement. A person sees them leave the list " +
      "when it is read again; an agent named them by id, so it is told which ones, the three " +
      "reasons there are, and the call whose ids can be ticked.",
  },
  {
    where: "src/server/services/reconciliations.ts",
    declaration: "assertSameDifference",
    raises: "conflict",
    times: 1,
    because:
      "A difference that moved after it was read. The page reads the record again by itself " +
      "and shows the new one; an agent is told where the new figure is, and to put it to the " +
      "person before sending it.",
  },
  {
    where: "src/server/services/reconciliations.ts",
    declaration: "finishReconciliation",
    raises: "validationError",
    times: 1,
    because:
      "Finishing with a difference left. The page asks about it in a dialog, so a person meets " +
      "this only by another tab; an agent is told the field that posts an adjusting entry, and " +
      "that it is the person who asks for one.",
  },
  {
    where: "src/server/services/billing.ts",
    declaration: "closeBillingForDeletion",
    raises: "conflict",
    times: 2,
    because:
      "Two refusals, and the browser half of each sends the person to whoever runs the " +
      "server. The agent half names the cause instead — keys that cannot vouch for the " +
      "answer, or Stripe unreachable — and says whether retrying helps. Reached today " +
      "only from the session-only deletion path, so nothing renders these yet; they are " +
      "right if that ever widens, and wrong to leave as the browser's sentence.",
  },
];

/** The throws those entries stand for, which is more than the entries. */
const EXPECTED_SITES = SECOND_AUDIENCE.reduce((total, known) => total + known.times, 0);

type Call = { where: string; declaration: string; raises: string };

/** Every refusal whose constructor takes a sentence for an agent, given one. */
const secondAudienceCalls = (): Call[] => {
  const found: Call[] = [];
  for (const file of sourceFiles("src/server/services")) {
    for (const declaration of topLevelDeclarations(file)) {
      for (const match of declaration.body.matchAll(
        /\b(conflict|validationError|notFound|duplicate)\(/g,
      )) {
        const open = match.index + match[0]!.length - 1;
        if (topLevelArguments(declaration.body, open) < 3) continue;
        found.push({
          where: file.path,
          declaration: declaration.name,
          raises: match[1]!,
        });
      }
    }
  }
  return found;
};

describe("a refusal that carries a sentence for an agent", () => {
  it("carries one only where somebody has written down why", () => {
    const unargued = secondAudienceCalls()
      .filter(
        (call) =>
          !SECOND_AUDIENCE.some(
            (known) =>
              known.where === call.where &&
              known.declaration === call.declaration &&
              known.raises === call.raises,
          ),
      )
      .map((call) => `${call.where} ${call.declaration} → ${call.raises}`);
    expect(
      unargued,
      "a second sentence is for a refusal whose remedy the two callers cannot both reach; " +
        "if the advice is the same for everyone, leave it off, and if it is not, add the " +
        "site to SECOND_AUDIENCE with the reason",
    ).toEqual([]);
  });

  // The other half of the ratchet, the shape `tests/service-errors.test.ts`
  // uses: an entry for a site that has gone must not sit there licensing the
  // next one.
  it("has no entry standing for a site that no longer passes one", () => {
    const calls = secondAudienceCalls();
    const stale = SECOND_AUDIENCE.filter(
      (known) =>
        !calls.some(
          (call) =>
            call.where === known.where &&
            call.declaration === known.declaration &&
            call.raises === known.raises,
        ),
    ).map((known) => `${known.where} ${known.declaration}`);
    expect(stale).toEqual([]);
  });

  it("is counted, so a scan that stopped matching cannot pass for a clean one", () => {
    expect(secondAudienceCalls()).toHaveLength(EXPECTED_SITES);
  });

  /**
   * And `errors.md` 2.4 states the count, twice. Both said nine while the move
   * brought three more, and the paragraph contradicted itself — "Nine throw
   * sites carry one today" and then "moving one brought more again"
   * (`writing.md`: a measured number carries a test or a date).
   */
  it("is the number errors.md states", () => {
    const words = ["nine", "ten", "eleven", "twelve", "thirteen", "fourteen", "fifteen"]
      .concat(["sixteen", "seventeen", "eighteen", "nineteen", "twenty", "twenty-one"])
      .concat(["twenty-two", "twenty-three", "twenty-four", "twenty-five"]);
    const word = words[EXPECTED_SITES - 9];
    expect(word, `${EXPECTED_SITES} is outside the words this check spells`).toBeDefined();
    const guide = readFileSync("docs/standards/code/errors.md", "utf8").replaceAll(/\s+/g, " ");
    const capitalized = `${word![0]!.toUpperCase()}${word!.slice(1)}`;
    expect(guide).toContain(`${capitalized} throw sites carry one today`);
    expect(guide).toContain(`holds the set to the ${word} argued for`);
  });

  /**
   * The constraint the rule carries that the prose cannot: the agent half may
   * not name a field the refusal is not carrying.
   *
   * Thirteen of the fifty-eight `staleVersion` sites send no details, which is
   * why `carries` exists; pointing an agent at `details.currentVersion` when
   * nothing is there is the "offer the move that works" rule failing one field
   * deeper. So a sentence naming `details.x` has to sit in a declaration that
   * either guards on `x` or builds it.
   */
  it("names no details field the declaration neither guards nor builds", () => {
    const unguarded: string[] = [];
    for (const file of sourceFiles("src/server")) {
      for (const declaration of topLevelDeclarations(file)) {
        for (const literal of stringLiterals(declaration.body)) {
          for (const named of literal.matchAll(/details\.([A-Za-z_][A-Za-z0-9_]*)/g)) {
            const key = named[1]!;
            const evidence = new RegExp(`carries\\(details,\\s*"${key}"\\)|\\b${key}\\s*:`);
            if (!evidence.test(declaration.body)) {
              unguarded.push(`${file.path} ${declaration.name} → details.${key}`);
            }
          }
        }
      }
    }
    expect(unguarded).toEqual([]);
  });

  /**
   * Only the MCP transport reads it. HTTP rendering it as well would change
   * browser copy silently, which is the whole reason the field is separate from
   * `message` rather than replacing it.
   *
   * `batches.ts` reads it to write it on: a refusal met part-way through a bulk
   * write is raised again with how far the write got after each sentence.
   * `staging.ts` asks only whether there is one: a commit raises that refusal
   * itself, where its own sentence would say less. `budgets.ts` reads it to
   * write it on too: several budgets are made by the one that makes one, and a
   * refusal of the fourth is raised again saying it was the fourth.
   */
  it("is rendered by the MCP transport and by nothing else", () => {
    const readers = [
      ...sourceFiles("src/server"),
      ...sourceFiles("src/client"),
      ...sourceFiles("src/shared"),
    ]
      .filter((file) => /\bagentMessage\b/.test(file.code))
      .map((file) => file.path);
    expect(readers).toEqual([
      "src/server/mcp.ts",
      "src/server/services/batches.ts",
      "src/server/services/budgets.ts",
      "src/server/services/errors.ts",
      "src/server/services/staging.ts",
    ]);
  });
});

/** Every `new AppError(…)` or `new TransportError(…)`, with the code it names. */
const constructions = (type: "AppError" | "TransportError") =>
  sourceFiles("src/server").flatMap((file) =>
    [...file.code.matchAll(new RegExp(`new ${type}\\(\\s*"([A-Z_]+)"`, "g"))].map((match) => ({
      where: file.path,
      code: match[1]!,
    })),
  );

describe("constructing an error by hand", () => {
  /**
   * `errors.md` 2's named exception, held to the two lines it claims.
   *
   * Both are about signing in rather than about the ledger, and both are on the
   * one route `AGENTS.md` keeps to a session. A third would be a service-shaped
   * refusal built outside the constructors, which is what the rule is for.
   */
  it("happens in the constructor module and at two transport lines", () => {
    const outside = constructions("AppError").filter(
      (site) => site.where !== "src/server/services/errors.ts",
    );
    expect(outside).toEqual([
      { where: "src/server/api.ts", code: "FORBIDDEN" },
      { where: "src/server/api.ts", code: "REAUTHENTICATION_REQUIRED" },
    ]);
  });

  // The transport half of the same count. `MALFORMED_BODY` is the one transport
  // refusal a route raises by throwing rather than by returning.
  it("builds the one TransportError a route throws, and no other", () => {
    expect(
      constructions("TransportError").filter(
        (site) => site.where !== "src/server/services/errors.ts",
      ),
    ).toEqual([{ where: "src/server/api.ts", code: "MALFORMED_BODY" }]);
  });

  it("never happens in a service", () => {
    const inServices = [...constructions("AppError"), ...constructions("TransportError")].filter(
      (site) =>
        site.where.startsWith("src/server/services/") &&
        site.where !== "src/server/services/errors.ts",
    );
    expect(
      inServices.map((site) => `${site.where} ${site.code}`),
      "a service names the situation with one of the five constructors",
    ).toEqual([]);
  });
});

/**
 * How many arguments the call opening at `open` was given.
 *
 * A regular expression cannot do this: the sentences these calls carry are
 * template literals holding `${…}`, commas and parentheses of their own, so the
 * count has to come from a scan that knows where a string starts. Comments are
 * already blanked by `sourceFiles`, which leaves strings as the only hazard.
 *
 * The blank segments are dropped at the end rather than the commas counted,
 * because `oxfmt` puts a trailing comma after the last argument of every call
 * it breaks over lines — which is most of these. Counting commas read every
 * two-argument refusal as a three-argument one.
 */
function topLevelArguments(code: string, open: number): number {
  const segments: string[] = [];
  let depth = 0;
  let start = open + 1;
  let index = open;
  while (index < code.length) {
    const character = code[index]!;
    if (character === '"' || character === "'") {
      index = skipString(code, index, character);
      continue;
    }
    if (character === "`") {
      index = skipTemplate(code, index);
      continue;
    }
    if (character === "(" || character === "[" || character === "{") {
      depth += 1;
      index += 1;
      continue;
    }
    if (character === ")" || character === "]" || character === "}") {
      depth -= 1;
      if (depth === 0) {
        segments.push(code.slice(start, index));
        break;
      }
      index += 1;
      continue;
    }
    if (character === "," && depth === 1) {
      segments.push(code.slice(start, index));
      start = index + 1;
    }
    index += 1;
  }
  return segments.filter((segment) => segment.trim() !== "").length;
}

/** Every string literal's contents, for a rule about what a sentence says. */
function stringLiterals(code: string): string[] {
  const found: string[] = [];
  let index = 0;
  while (index < code.length) {
    const character = code[index]!;
    if (character === '"' || character === "'") {
      const end = skipString(code, index, character);
      found.push(code.slice(index + 1, end - 1));
      index = end;
      continue;
    }
    if (character === "`") {
      const end = skipTemplate(code, index);
      found.push(code.slice(index + 1, end - 1));
      index = end;
      continue;
    }
    index += 1;
  }
  return found;
}

/** The index just past the string opening at `start`. */
function skipString(code: string, start: number, quote: string): number {
  let index = start + 1;
  while (index < code.length) {
    const character = code[index]!;
    if (character === "\\") {
      index += 2;
      continue;
    }
    if (character === "\n") return index;
    if (character === quote) return index + 1;
    index += 1;
  }
  return index;
}

/** The index just past the template literal opening at `start`, `${…}` and all. */
function skipTemplate(code: string, start: number): number {
  let index = start + 1;
  while (index < code.length) {
    const character = code[index]!;
    if (character === "\\") {
      index += 2;
      continue;
    }
    if (character === "`") return index + 1;
    if (character === "$" && code[index + 1] === "{") {
      let depth = 1;
      index += 2;
      while (index < code.length && depth > 0) {
        const inner = code[index]!;
        if (inner === '"' || inner === "'") {
          index = skipString(code, index, inner);
          continue;
        }
        if (inner === "`") {
          index = skipTemplate(code, index);
          continue;
        }
        if (inner === "{") depth += 1;
        if (inner === "}") depth -= 1;
        index += 1;
      }
      continue;
    }
    index += 1;
  }
  return index;
}
