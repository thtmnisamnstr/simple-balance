import { AGENT_SIGN_IN_DAYS, ledgerTiers } from "../shared/agent-access.js";

/**
 * What the OAuth server accepts and for how long, said once.
 *
 * Apart from `oauth-provider.ts` because the discovery documents, the request
 * adapter and the consent record all need these and none of them needs the
 * library.
 */

/** Every scope `/authorize` accepts, and what both discovery documents name. */
export const OAUTH_SCOPES = ["openid", "profile", "email", "offline_access", ...ledgerTiers];

/**
 * What a client that names no scope is granted. Ours to say because the library
 * has no such setting: left alone it reads silence as a request for every scope
 * the server supports, writing to the ledger included.
 */
export const DEFAULT_OAUTH_SCOPE = "openid profile email ledger:read";

export const ACCESS_TOKEN_SECONDS = 60 * 60;
/** From the last refresh, not from the approval: each one is answered with a new token. */
export const REFRESH_TOKEN_SECONDS = AGENT_SIGN_IN_DAYS * 24 * 60 * 60;

/**
 * How long a refresh token that has been used is remembered, so that a second
 * use can be told from a token nobody ever had. An agent in use leaves one an
 * hour, and at ninety days each that would be two thousand rows to an agent.
 */
export const USED_REFRESH_TOKEN_SECONDS = 7 * 24 * 60 * 60;

/** How long somebody has to answer the consent screen. */
export const CONSENT_SECONDS = 10 * 60;
