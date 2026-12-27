import { describe, expect, it } from "vitest";
import {
  ADJUSTMENT_LABEL,
  categorySide,
  isUnfiledAdjustment,
  otherHalfWords,
  resolveOtherHalf,
  unfiledLabel,
} from "../src/shared/adjustment.js";
import type { CategoryKind, EntryType } from "../src/shared/domain.js";

const adjusting = { type: "withdrawal" as EntryType, adjustment: true };

/**
 * Where the other half of an entry goes is one answer that the form shows and
 * the service posts, so what matters is every way of asking it agrees.
 */
describe("where an adjusting entry's other half goes", () => {
  it.each(["deposit", "withdrawal"] as const)(
    "is neither side for a %s nobody has filed",
    (type) => {
      const half = resolveOtherHalf({ type, adjustment: true }, []);
      expect(half).toEqual({ ok: true, kind: "adjustment", reversal: false });
      expect(otherHalfWords(type, "adjustment")).toBe("neither income nor spending");
      // No category decides a side it is not on.
      expect(categorySide("adjustment")).toBeUndefined();
    },
  );

  it.each<[string, Record<string, unknown>, CategoryKind[], string]>([
    ["a category", { categoryId: "c1" }, ["expense"], "expense"],
    ["a category nobody has made yet", { categoryName: "Fees" }, ["expense"], "expense"],
    ["a split, even one with no category named", { legs: [{}, {}] }, [], "expense"],
    ["no marker", { adjustment: false }, [], "expense"],
    ["a category for money coming in", { categoryId: "c1" }, ["income"], "income"],
  ])("follows the category rule for one with %s", (_, extra, kinds, kind) => {
    expect(resolveOtherHalf({ ...adjusting, ...extra }, kinds)).toMatchObject({ ok: true, kind });
  });

  it("has no other half where every part of a split is in an account", () => {
    const moves = { ...adjusting, legs: [{ accountId: "a1" }, { accountId: "a2" }] };
    expect(resolveOtherHalf(moves, [])).toEqual({ ok: true, kind: null, reversal: false });
    expect(isUnfiledAdjustment(moves)).toBe(false);
    // One of them left to file, and what is left of it counts as any split's does.
    const part = { ...adjusting, legs: [{ accountId: "a1" }, {}] };
    expect(resolveOtherHalf(part, [])).toMatchObject({ kind: "expense" });
    expect(isUnfiledAdjustment(part)).toBe(false);
  });

  it("still refuses an entry that names both kinds", () => {
    expect(resolveOtherHalf({ ...adjusting, legs: [{}, {}] }, ["income", "expense"]).ok).toBe(
      false,
    );
  });

  it("is never a transfer, which has two accounts of its own", () => {
    expect(isUnfiledAdjustment({ type: "transfer", adjustment: true })).toBe(false);
  });

  it("is called an adjustment where an entry nobody filed is called uncategorized", () => {
    expect(unfiledLabel(adjusting)).toBe(ADJUSTMENT_LABEL);
    expect(unfiledLabel({ ...adjusting, adjustment: false })).toBe("Uncategorized");
    // A copy from a release that never had the marker says nothing about it.
    expect(unfiledLabel({ type: "withdrawal" })).toBe("Uncategorized");
  });
});
