import { describe, expect, it } from "vitest";
import { activitySentence } from "../src/client/ActivityList.js";
import { sourceFiles } from "./support/source.js";

/**
 * The Activity page's line for an audit event, as the words the stylesheet
 * then gives a capital first letter.
 *
 * Two shapes of stored operation reach it: a bare snake_case verb, which is
 * most of them, and the `entity.camelCaseVerb` the budget and category-group
 * services write. The second used to render as "BudgetPlan.Create Budget
 * Plan". The 0.2.0 sandbox smoke test then found the lines read as code —
 * "Create from stage transaction", "Payee merge transaction" — and named no
 * record at all, so a line now says what happened, in words, to which record.
 */
describe("activitySentence", () => {
  it("says what happened in words rather than the stored identifier", () => {
    expect(activitySentence({ operation: "create_from_stage", entityType: "transaction" })).toBe(
      "transaction committed from the staged queue",
    );
    expect(activitySentence({ operation: "payee_merge", entityType: "transaction" })).toBe(
      "transaction moved to another payee by a merge",
    );
    expect(activitySentence({ operation: "repair", entityType: "transaction" })).toBe(
      "transaction put right: an older version of the server had recorded part of it in the wrong place",
    );
    expect(activitySentence({ operation: "budgetPlan.create", entityType: "budget_plan" })).toBe(
      "budget plan created",
    );
    expect(
      activitySentence({ operation: "categoryGroup.delete", entityType: "category_group" }),
    ).toBe("category group deleted");
  });

  it("names a budget by the category or group it is for", () => {
    const names = new Map([
      ["c1", "Groceries"],
      ["g1", "Household"],
    ]);
    const line = (event: Parameters<typeof activitySentence>[0]) => activitySentence(event, names);
    expect(
      line({
        operation: "budgetPlan.update",
        entityType: "budget_plan",
        before: { categoryId: "c1", groupId: null },
        after: { categoryId: "c1", groupId: null },
      }),
    ).toBe("budget plan “Groceries” edited");
    expect(
      line({
        operation: "budgetEntry.delete",
        entityType: "budget_entry",
        before: { categoryId: null, groupId: "g1" },
      }),
    ).toBe("budget entry “Household” deleted");
    // Deleted since, and so in no list.
    expect(
      line({
        operation: "budgetPlan.delete",
        entityType: "budget_plan",
        before: { categoryId: "gone" },
      }),
    ).toBe("budget plan deleted");
  });

  it("says which payees were merged, and into what", () => {
    const merge = (sourcePayees: string[]) =>
      activitySentence({
        operation: "merge",
        entityType: "payee",
        before: { sourcePayees },
        after: { targetPayee: "Amazon", mergedSourcePayees: sourcePayees },
      });
    expect(merge(["AMZN"])).toBe("payee “AMZN” merged into “Amazon”");
    expect(merge(["AMZN", "Amzn Mktp"])).toBe("payees “AMZN” and “Amzn Mktp” merged into “Amazon”");
    expect(merge(["a", "b", "c", "d", "e"])).toBe(
      "payees “a”, “b”, “c” and 2 more merged into “Amazon”",
    );
  });

  it("names the record, keeping the spelling it was given", () => {
    expect(
      activitySentence({
        operation: "update",
        entityType: "transaction",
        before: { payee: "Old Grocer" },
        after: { payee: "Grocer McGee" },
      }),
    ).toBe("transaction “Grocer McGee” edited");
    expect(
      activitySentence({
        operation: "delete",
        entityType: "category",
        before: { name: "Fuel" },
        after: null,
      }),
    ).toBe("category “Fuel” deleted");
    expect(
      activitySentence({
        operation: "create_from_recurrence",
        entityType: "staged_transaction",
        after: { draft: { payee: "Gym" } },
      }),
    ).toBe("staged row “Gym” proposed by a recurring transaction");
  });

  /**
   * A Simple Balance file's two operations. The second is the one that has to
   * be said exactly: a move writes a transaction that was deleted where the
   * file came from and deletes it again, and "deleted" alone would tell the
   * person they deleted it on the day they moved their ledger.
   */
  it("says what came in from a Simple Balance file, and what came in deleted", () => {
    expect(
      activitySentence({
        operation: "create_from_ledger_file",
        entityType: "account",
        after: { name: "Checking" },
      }),
    ).toBe("account “Checking” brought in from a Simple Balance file");
    expect(
      activitySentence({
        operation: "delete_from_ledger_file",
        entityType: "transaction",
        after: { payee: "Kiosk" },
      }),
    ).toBe("transaction “Kiosk” brought in deleted from a Simple Balance file");
  });

  it.each([
    ["create", "created"],
    ["finish", "finished"],
    ["reopen", "reopened"],
    ["delete", "deleted"],
    ["align", "brought back into line"],
    ["set_balance", "recorded by setting a balance"],
  ])("names the account a reconciliation is of, on %s", (operation, said) => {
    expect(
      activitySentence(
        { operation, entityType: "reconciliation", after: { accountId: "a1" } },
        new Map([["a1", "Checking"]]),
      ),
    ).toBe(`reconciliation “Checking” ${said}`);
  });

  it("says both halves of the choice of accounts in use", () => {
    expect(
      activitySentence({
        operation: "activate",
        entityType: "account",
        after: { name: "Savings" },
      }),
    ).toBe("account “Savings” marked in use");
    expect(
      activitySentence({ operation: "freeze", entityType: "account", after: { name: "Savings" } }),
    ).toBe("account “Savings” frozen by the choice of accounts in use");
  });

  /**
   * Every operation a service writes has words, so none reaches the fallback
   * below. `freeze` did, for a release: the choice of accounts in use writes it
   * for every account left unchecked, and the line read "Account “Savings”
   * freeze" — the bare stored verb, which is what this file exists to stop.
   *
   * Read off the services' own source: a quoted identifier on a line that
   * names an operation — `operation: "x"`, either side of a ternary, the
   * default after `??`, or an `_OPERATION` constant. One written as a bare
   * argument on a line of its own is out of reach of a line scan, which is why
   * the floor is a floor rather than the whole population.
   */
  it("has words for every operation a service writes", () => {
    /** Quoted beside the word "operation" and never an audit row's verb. */
    const NOT_AN_AUDIT_OPERATION: Record<string, string> = {
      succeeded:
        "src/server/services/billing.ts: the state a billing operation's idempotency row finishes in.",
      failed:
        "src/server/services/billing.ts: the state a billing operation's idempotency row finishes in.",
      "account.stated_balance":
        "src/server/services/reconciliations.ts: what a balance somebody set is filed under for a retry. The record of it is audited as set_balance.",
      "stage.bulkEdit":
        "src/server/services/staging.ts: what a staged mass edit's idempotency record is filed under. Each row it changes is audited as an update.",
      "budgetPlan.createMany":
        "src/server/services/budgets.ts: what creating several budgets at once files its idempotency record under. Each budget is audited as created.",
    };
    const written = new Map<string, string>();
    for (const file of sourceFiles("src/server/services")) {
      file.code.split("\n").forEach((line, index) => {
        if (/^\s*(?:\/\/|\*)/.test(line) || !/operation\b|_OPERATION\b|Operation\b/.test(line)) {
          return;
        }
        for (const [, name] of line.matchAll(/"([a-z][\w.]*)"/g)) {
          if (!written.has(name!)) written.set(name!, `${file.path}:${index + 1}`);
        }
      });
    }
    expect(written.size, "the scan is reading the services").toBeGreaterThan(30);
    expect(written.has("freeze"), "and finds the one that had no words").toBe(true);
    const fallback = (operation: string) =>
      operation
        .slice(operation.lastIndexOf(".") + 1)
        .replace(/([a-z])([A-Z])/g, "$1 $2")
        .replaceAll("_", " ")
        .toLowerCase();
    const unworded = [...written]
      .filter(([name]) => !(name in NOT_AN_AUDIT_OPERATION))
      .filter(
        ([name]) =>
          activitySentence({ operation: name, entityType: "account" }) ===
          `account ${fallback(name)}`,
      )
      .map(([name, at]) => `${at} ${name}`);
    expect(unworded, "give it words in ActivityPage's operationWords").toEqual([]);
    expect(
      Object.keys(NOT_AN_AUDIT_OPERATION).filter((name) => !written.has(name)),
      "the register excuses something the scan no longer finds",
    ).toEqual([]);
  });

  it("says how much moved between which budgets, and for when", () => {
    const after = {
      periodUnit: "month",
      periodStart: "2026-11-01",
      currency: "USD",
      amount: "50",
      from: { categoryId: "dining", name: "Dining", before: "200", after: "150" },
      to: { categoryId: "groceries", name: "Groceries", before: "400", after: "450" },
    };
    const about = { entityType: "budget_move", after };
    expect(activitySentence({ operation: "budgetMove.create", ...about })).toBe(
      "$50.00 moved from the “Dining” budget to the “Groceries” budget for November 2026",
    );
    expect(activitySentence({ operation: "budgetMove.undo", ...about })).toBe(
      "$50.00 moved back from the “Groceries” budget to the “Dining” budget for November 2026",
    );
    expect(activitySentence({ operation: "budgetMove.create", entityType: "budget_move" })).toBe(
      "budget move created",
    );
  });

  it("says which month a budget was changed from", () => {
    const names = new Map([["rent", "Rent"]]);
    const plan = { categoryId: "rent", periodUnit: "month", activeFrom: "2026-12-01" };
    expect(
      activitySentence(
        { operation: "budgetPlan.changeFrom", entityType: "budget_plan", after: plan },
        names,
      ),
    ).toBe("budget plan “Rent” changed from December 2026 on");
    expect(
      activitySentence(
        { operation: "budgetPlan.endForChange", entityType: "budget_plan", after: plan },
        names,
      ),
    ).toBe("budget plan “Rent” ended where a change to it starts");
  });

  it("falls back to the words of an operation it does not know", () => {
    expect(activitySentence({ operation: "budgetPlan.recompute", entityType: "budget_plan" })).toBe(
      "budget plan recompute",
    );
  });

  it("leaves no code identifier for the stylesheet to capitalize", () => {
    for (const operation of ["budgetPlan.update", "budgetEntry.moveOnMerge", "create_from_csv"]) {
      const line = activitySentence({ operation, entityType: "budget_entry" });
      // A dot, an underscore or an inner capital is an identifier; an acronym
      // such as CSV is a word.
      expect(line).not.toMatch(/[._]|[a-z][A-Z]/);
    }
  });
});
