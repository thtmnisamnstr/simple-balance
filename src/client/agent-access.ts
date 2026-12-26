import { ledgerTiers, type LedgerTier, widestTier } from "../shared/agent-access.js";

/**
 * What each level of access is called and allows, in the words both the screen
 * that grants one and the page that explains them use.
 *
 * What was asked for and held back, `withheldScopes` in `whoami`, is for the
 * agent and is on no page: the person is the one who held it back.
 */
export const ACCESS_LEVELS: Record<LedgerTier, { label: string; allows: string }> = {
  "ledger:read": {
    label: "Read only",
    allows: "See your accounts, transactions, budgets and reports, and change nothing.",
  },
  "ledger:stage": {
    label: "Read and propose",
    allows:
      "Put transactions and changes in your staged queue as well. Nothing reaches your books until you commit it.",
  },
  "ledger:write": {
    label: "Read, propose and write",
    allows: "Change your books directly as well: commit, edit and delete, without asking first.",
  },
};

/**
 * Where somebody starts who has not decided: an agent held to it is useful from
 * the first day, and there is nothing it can do that they do not see first.
 */
export const STARTING_LEVEL: LedgerTier = "ledger:stage";

export const isLedgerScope = (scope: string) => (ledgerTiers as readonly string[]).includes(scope);

export const accessLabel = (scopes: readonly string[]) => {
  const tier = widestTier(scopes);
  return tier ? ACCESS_LEVELS[tier].label : "No ledger access";
};

/** An agent's own page, which outlives its access: what it did is still there to read. */
export const agentPath = (clientId: string) => `/settings/agents/${encodeURIComponent(clientId)}`;
