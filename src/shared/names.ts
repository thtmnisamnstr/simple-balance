/**
 * Normalize user-facing names without discarding the user's capitalization.
 * NFKC folds equivalent Unicode presentation forms, while trimming and
 * collapsing whitespace makes matching predictable across browser and CSV
 * input.
 */
export function cleanHumanName(value: string) {
  return value.normalize("NFKC").trim().replace(/\s+/gu, " ");
}

/**
 * The start of a text, never ending in half of a character. An emoji is two of
 * JavaScript's, and PostgreSQL refuses a whole import over one half of one.
 */
export const cutText = (value: string, limit: number) =>
  value.length > limit ? value.slice(0, limit).replace(/[\uD800-\uDBFF]$/, "") : value;

/**
 * For a bank's file only. A request holding a NUL or half of a character is
 * refused (`asRefusal`), but nobody can take one out of a file they did not write.
 */
export const storableText = (value: string) =>
  value.replaceAll("\0", "").replace(/\p{Surrogate}/gu, "\uFFFD");

/** "a", "a and b", "a, b and c": the house's list, with no serial comma. */
export const listed = (items: readonly string[], word: "and" | "or" = "and") =>
  items.length > 1 ? `${items.slice(0, -1).join(", ")} ${word} ${items.at(-1)}` : items.join("");

/**
 * Locale-independent comparison key for human-facing names.
 *
 * PostgreSQL's text stores half of an emoji as U+FFFD, so a name compared as it was
 * sent never finds itself. Only the key says so: a waiting row's JSON refuses half
 * of one, and a name tidied before it got there would be stored wrong instead.
 */
export function normalizeHumanName(value: string) {
  return cleanHumanName(value)
    .replace(/\p{Surrogate}/gu, "\uFFFD")
    .toLowerCase();
}

/**
 * Whether a name answers a search, asked of the name's normalized form.
 *
 * One function because the Payees page narrows its list as somebody types and
 * `list_payees` narrows the same list for an agent, and the two predicates had
 * drifted: the page lower-cased the spelling as typed, so "acme co" missed
 * "ACME  Co" in the browser and found it over MCP. A search left blank
 * matches every name, as an empty search box shows the whole list.
 */
export function nameSearch(search: string): (normalizedName: string) => boolean {
  const wanted = normalizeHumanName(search);
  return (normalizedName) => normalizedName.includes(wanted);
}
