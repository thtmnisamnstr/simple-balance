import { type EntryType, entryTypes } from "./domain.js";

const said = (draft: Record<string, unknown>, field: string) =>
  typeof draft[field] === "string" ? draft[field].trim() : "";

/**
 * Who a waiting row is with and which way its money went, where nobody has said
 * what it was for. A category a file named and nothing here answers to yet is
 * still somebody saying.
 *
 * Only such a row is ever offered a category, so the page asks this to know
 * which rows of a commit are worth asking the server about.
 */
export function unfiled(input: unknown): { payee: string; type: EntryType } | null {
  if (!input || typeof input !== "object" || Array.isArray(input)) return null;
  const draft = input as Record<string, unknown>;
  const type = entryTypes.find((entry) => entry === draft.type);
  const payee = said(draft, "payee");
  if (!type || !payee) return null;
  if (said(draft, "categoryId") || said(draft, "categoryName")) return null;
  if (Array.isArray(draft.legs) && draft.legs.length) return null;
  // Neither income nor spending on purpose, so there is nothing to guess.
  if (draft.adjustment === true) return null;
  return { payee, type };
}
