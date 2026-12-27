import {
  countsAsWords,
  counterKinds,
  onlyMovesMoney,
  resolveEntrySide,
  type CategoryKind,
  type CounterKind,
  type EntryType,
} from "./domain.js";

/**
 * An entry that is there to make a balance right.
 *
 * It is a deposit or a withdrawal like any other, and what it lacks is a
 * reason: nobody knows what the money was, only that the account holds it or
 * does not. Counted as income or spending it would change what somebody is said
 * to have earned by a figure nobody earned, so its other half has an account of
 * its own until somebody files it.
 */

export const otherHalfKinds = [...counterKinds, "adjustment"] as const;
export type OtherHalfKind = (typeof otherHalfKinds)[number];

/** What an unfiled adjustment is called where a category's name would be. */
export const ADJUSTMENT_LABEL = "Balance adjustment";

/** What the line a report gives them is called, and the account behind it. */
export const ADJUSTMENTS_LABEL = "Balance adjustments";

type Marked = {
  readonly adjustment?: unknown;
  readonly categoryId?: unknown;
  readonly categoryName?: unknown;
  readonly legs?: unknown;
  readonly type?: unknown;
};

/**
 * Whether an entry, or a draft of one, is an adjustment nobody has filed.
 *
 * A split says where the money went even where none of its parts names a
 * category, so it is filed: once 300 of an unexplained 500 is known to have gone
 * to savings, the 200 beside it is spending somebody has yet to file. One that
 * names a category it has yet to make is filed too: the name is the answer, and
 * the record follows.
 */
export const isUnfiledAdjustment = (entry: Marked) =>
  entry.adjustment === true &&
  !onlyMovesMoney(entry) &&
  !entry.categoryId &&
  !entry.categoryName &&
  !(Array.isArray(entry.legs) && entry.legs.length > 0);

export const unfiledLabel = (entry: Marked) =>
  isUnfiledAdjustment(entry) ? ADJUSTMENT_LABEL : "Uncategorized";

export type OtherHalf =
  /** `kind` is null for an entry with no such half, whose every part is in an account. */
  { ok: true; kind: OtherHalfKind | null; reversal: boolean } | { ok: false; message: string };

/**
 * Where the other half of an entry posts: nowhere for a split that only moves
 * money, Balance adjustments for one nobody has filed, and otherwise wherever
 * `resolveEntrySide` puts it.
 *
 * One function for both, because the form says what an entry will count as
 * before it is saved, and the service posts it there.
 */
export function resolveOtherHalf(
  entry: Marked & { readonly type: EntryType },
  namedKinds: Iterable<CategoryKind>,
): OtherHalf {
  if (onlyMovesMoney(entry)) return { ok: true, kind: null, reversal: false };
  if (isUnfiledAdjustment(entry)) return { ok: true, kind: "adjustment", reversal: false };
  const side = resolveEntrySide(entry.type, namedKinds);
  return side.ok ? { ok: true, kind: side.counterKind, reversal: side.reversal } : side;
}

export const otherHalfWords = (type: EntryType, kind: OtherHalfKind) =>
  kind === "adjustment" ? "neither income nor spending" : countsAsWords[type][kind];

/** The side a category decides, where the other half is on one. */
export const categorySide = (kind: OtherHalfKind | undefined): CounterKind | undefined =>
  kind === "adjustment" ? undefined : kind;
