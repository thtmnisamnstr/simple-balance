import type { TokenFields } from "../oauth-requests.js";
import { oauthTransaction } from "../db/oauth-transaction.js";
import { getJwtPluginKeys } from "../mcp-token.js";
import { clientHoldsSecret, deleteExpiredTokens, markClientAuthorized } from "./connected-apps.js";
import {
  adoptClient,
  adoptRefreshToken,
  dropRevokedLegacyGrants,
  lockPresented,
  settleTokens,
} from "./oauth-legacy.js";

/** What Better Auth's token endpoint answers with, of which these are the fields used here. */
export type IssuedTokens = {
  access_token: string;
  token_type: string;
  expires_in: number;
  refresh_token?: string;
  scope: string;
  id_token?: string;
};

type Exchange =
  | { status: "issued"; tokens: IssuedTokens }
  | { status: "refused"; response: Response };

/**
 * Trade a code or a refresh token for tokens, all of it or none of it.
 *
 * `answer` is the library's token endpoint. It runs inside the transaction, so
 * what it writes stands only if everything here does, and a request that fails
 * part-way leaves its code or its refresh token good for another try.
 */
export async function exchangeTokens(
  fields: TokenFields,
  answer: (holdsSecret: boolean) => Promise<Response>,
): Promise<Exchange> {
  const { client_id: clientId, refresh_token: presented } = fields;
  // The library signs an id token with it. The first read in a process takes a
  // connection, and in there the transaction may be holding the only one.
  await getJwtPluginKeys();
  return oauthTransaction(async (tx) => {
    // What a replica still running 0.2.2 issued, taken in before the library
    // looks for it.
    if (clientId) await adoptClient(clientId);
    if (presented) await adoptRefreshToken(presented);
    await lockPresented(tx, presented);
    const holdsSecret =
      clientId && fields.client_secret ? await clientHoldsSecret(tx, clientId) : false;
    const response = await answer(holdsSecret);
    if (!response.ok) {
      // A code or a refresh token used twice has just cost its client the
      // tokens it led to, and 0.2.2 would go on honoring them.
      if (response.status === 400 && clientId) await dropRevokedLegacyGrants(tx, clientId);
      return { status: "refused", response };
    }
    const tokens = (await response.json()) as IssuedTokens;
    await settleTokens(tx, {
      presented: fields.grant_type === "refresh_token" ? (presented ?? null) : null,
      access: tokens.access_token,
      refresh: tokens.refresh_token ?? null,
    });
    // Issued a token, so authorized, and out of the abandoned-registration
    // sweep from now on, revoked or not.
    if (clientId) await markClientAuthorized(tx, clientId);
    if (tokens.refresh_token) await deleteExpiredTokens(tx, tokens.refresh_token);
    return { status: "issued", tokens };
  });
}
