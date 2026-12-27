import { eq } from "drizzle-orm";
import { getDb } from "../db/client.js";
import { oauthTransaction } from "../db/oauth-transaction.js";
import { oauthAccessToken, oauthClient, oauthRefreshToken } from "../db/schema.js";
import { getJwtPluginKeys } from "../mcp-token.js";
import type { TokenFields } from "../oauth-requests.js";
import { hashOauthToken } from "../oauth-token-hash.js";
import { clientHoldsSecret, deleteExpiredTokens, markClientAuthorized } from "./connected-apps.js";
import { codeStillApproved, readPendingCode } from "./oauth-consent.js";
import {
  adoptClient,
  adoptRefreshToken,
  dropRevokedLegacyGrants,
  lockPresented,
  settleTokens,
  waitingRefreshToken,
} from "./oauth-legacy.js";

/** What Better Auth's token endpoint answers with, of which these are the fields used here. */
type IssuedTokens = {
  access_token: string;
  token_type: string;
  expires_in: number;
  refresh_token?: string;
  scope: string;
  id_token?: string;
};

type Exchange =
  | { status: "issued"; tokens: IssuedTokens }
  | { status: "refused"; response: Response }
  | { status: "unknown" };

/**
 * What a request is holding, asked before it may take the lock.
 *
 * The endpoint answers anybody, and the lock is one for the deployment, so a
 * request that could change nothing must not wait for it or be waited for.
 * `nothing` is one the library refuses before it writes: no such client, or no
 * code and no refresh token. `unknown` is a code or a token that no row here
 * answers to. A code already used still counts as known while a token it led to
 * is here, because using it again is what takes that token back.
 *
 * Otherwise it is whose it is and the client it was issued to, which is not
 * always the client that sent it.
 */
async function holding(
  fields: TokenFields,
): Promise<"nothing" | "unknown" | { userId: string | null; clientId: string | null }> {
  const { client_id: clientId, code, refresh_token: refreshToken } = fields;
  const presented = fields.grant_type === "refresh_token" ? refreshToken : code;
  if (!clientId || !presented) return "nothing";
  const db = getDb();
  const [client] = await db
    .select({ id: oauthClient.id })
    .from(oauthClient)
    .where(eq(oauthClient.clientId, clientId))
    .limit(1);
  if (!client) return "nothing";
  const stored = hashOauthToken(presented);
  if (fields.grant_type === "refresh_token") {
    const [token] = await db
      .select({ userId: oauthRefreshToken.userId, clientId: oauthRefreshToken.clientId })
      .from(oauthRefreshToken)
      .where(eq(oauthRefreshToken.token, stored))
      .limit(1);
    return token ?? (await waitingRefreshToken(presented)) ?? "unknown";
  }
  const pending = await readPendingCode(presented);
  if (pending) return pending;
  for (const table of [oauthRefreshToken, oauthAccessToken]) {
    const [issued] = await db
      .select({ userId: table.userId, clientId: table.clientId })
      .from(table)
      .where(eq(table.authorizationCodeId, stored))
      .limit(1);
    if (issued) return issued;
  }
  return "unknown";
}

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
  // What a replica still running 0.2.2 registered, taken in before anything
  // looks for it. Its token is taken in below, once the lock is held.
  if (clientId) await adoptClient(clientId);
  const held = await holding(fields);
  if (held === "unknown") return { status: "unknown" };
  if (held === "nothing") return { status: "refused", response: await answer(false) };
  // The library signs an id token with it. The first read in a process takes a
  // connection, and in there the transaction may be holding the only one.
  await getJwtPluginKeys();
  return oauthTransaction(held.userId, async (tx) => {
    if (presented) await adoptRefreshToken(presented);
    await lockPresented(tx, presented);
    if (fields.grant_type === "authorization_code" && fields.code) {
      if (!(await codeStillApproved(tx, fields.code))) return { status: "unknown" };
    }
    const holdsSecret =
      clientId && fields.client_secret ? await clientHoldsSecret(tx, clientId) : false;
    const response = await answer(holdsSecret);
    if (!response.ok) {
      // A code or a refresh token used twice has just cost its client the
      // tokens it led to, and 0.2.2 would go on honoring them. That client,
      // whichever one sent it.
      if (response.status === 400 && held.clientId) {
        await dropRevokedLegacyGrants(tx, held.clientId);
      }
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
