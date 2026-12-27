/**
 * What an agent may be let into the books to do, said once for the screen that
 * grants it, the page that explains it, and the server that holds it to it.
 */

/**
 * The three levels a tool can be registered behind, in widening order. Each
 * holds everything the ones before it do, so a grant's level is its widest.
 *
 * A tuple with the type derived from it (`typescript.md` 2.3), because the
 * MCP instructions read the set at run time to say which of them a connection
 * holds. It was a bare union beside a plain array spelling the same three, so
 * a tier renamed in the type left the array filtering the old name and the
 * compiler saw nothing: the array widened to `string[]`, and a connection
 * holding the renamed tier was told it held no ledger scope at all.
 */
export const ledgerTiers = ["ledger:read", "ledger:stage", "ledger:write"] as const;
export type LedgerTier = (typeof ledgerTiers)[number];

/**
 * What an agent calls itself, without the characters that turn text around.
 *
 * Registration is open, and the name is drawn inside this product's own
 * sentences, the one asking for access among them. Isolating it is not enough:
 * a U+2069 in the name closes the isolate, and a U+202E after it reverses the
 * rest of the sentence all the same. Letters that run right to left need none
 * of these and are left as they are.
 */
export const readableAgentName = (name: string) =>
  name.replace(/[\u202A-\u202E\u2066-\u2069]/g, "");

/** How long an agent stays signed in without being used. Every refresh starts it again. */
export const AGENT_SIGN_IN_DAYS = 90;

/** The widest level a list of scopes reaches, or null where it reaches no ledger at all. */
export const widestTier = (scopes: readonly string[]): LedgerTier | null =>
  ledgerTiers.filter((tier) => scopes.includes(tier)).at(-1) ?? null;

/** The levels somebody can choose between when asked for these: all of them up to the widest. */
export function tiersWithin(scopes: readonly string[]): LedgerTier[] {
  const widest = widestTier(scopes);
  return widest ? ledgerTiers.slice(0, ledgerTiers.indexOf(widest) + 1) : [];
}

/**
 * What a request for `asked` is granted when somebody chooses `tier`.
 *
 * Never more than was asked: a level above the request is the request. The
 * scopes that are not about the ledger are answered as asked, because the
 * screen lists each and offers no choice about them.
 */
export function scopesAt(asked: readonly string[], tier: LedgerTier): string[] {
  const offered = tiersWithin(asked);
  if (!offered.includes(tier) || offered.at(-1) === tier) return [...asked];
  return [
    ...asked.filter((scope) => !(ledgerTiers as readonly string[]).includes(scope)),
    ...offered.slice(0, offered.indexOf(tier) + 1),
  ];
}

/** The levels up to the one asked for that `held` does not reach. */
export function withheldTiers(asked: readonly string[], held: readonly string[]): LedgerTier[] {
  const reached = tiersWithin(held);
  return tiersWithin(asked).filter((tier) => !reached.includes(tier));
}
