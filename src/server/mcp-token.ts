import { generateKeyPairSync } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import { decodeProtectedHeader, decodeJwt, importJWK, jwtVerify, SignJWT, type JWK } from "jose";
import { getConfig } from "./config.js";
import { MCP_SIGNING_KEY_LOCK } from "./db/advisory-locks.js";
import { getDb } from "./db/client.js";
import { mcpSigningKeys, oauthAccessToken } from "./db/schema.js";
import { hashOauthToken } from "./oauth-token-hash.js";
import { adoptGrant } from "./services/oauth-legacy.js";

const ACTIVE_KEY_ID = "mcp-active-rs256";

type SigningKey = {
  id: string;
  algorithm: string;
  createdAt: Date;
  publicJwk: JWK;
  privateJwk: JWK;
};

/**
 * The key is generated once in a deployment's life and never rotated, so it is
 * held for the process after the first read.
 *
 * Reading it used to mean opening a transaction and taking an exclusive
 * advisory lock, which is right for creating it and far too heavy for using it:
 * every MCP request, every token issued, and every unauthenticated fetch of the
 * public JWKS queued behind the same cluster-wide lock, so a stranger could
 * hold up the whole deployment by asking for the public keys in a loop.
 */
let cachedSigningKey: SigningKey | undefined;

const asSigningKey = (row: typeof mcpSigningKeys.$inferSelect): SigningKey => ({
  ...row,
  publicJwk: row.publicJwk as JWK,
  privateJwk: row.privateJwk as JWK,
});

async function getSigningKey(): Promise<SigningKey> {
  if (cachedSigningKey) return cachedSigningKey;

  // Almost always present, and reading it needs no lock at all.
  const [present] = await getDb()
    .select()
    .from(mcpSigningKeys)
    .where(eq(mcpSigningKeys.id, ACTIVE_KEY_ID))
    .limit(1);
  if (present) {
    cachedSigningKey = asSigningKey(present);
    return cachedSigningKey;
  }

  // Only creating one is worth serializing, and only two containers starting
  // together would ever contend for it.
  cachedSigningKey = await getDb().transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(${MCP_SIGNING_KEY_LOCK})`);
    const [existing] = await tx
      .select()
      .from(mcpSigningKeys)
      .where(eq(mcpSigningKeys.id, ACTIVE_KEY_ID))
      .limit(1);
    if (existing) return asSigningKey(existing);

    const { publicKey, privateKey } = generateKeyPairSync("rsa", {
      modulusLength: 2048,
    });
    const publicJwk = publicKey.export({ format: "jwk" }) as JWK;
    const privateJwk = privateKey.export({ format: "jwk" }) as JWK;
    const [created] = await tx
      .insert(mcpSigningKeys)
      .values({
        id: ACTIVE_KEY_ID,
        algorithm: "RS256",
        publicJwk,
        privateJwk,
      })
      .returning();
    return asSigningKey(created);
  });
  return cachedSigningKey;
}

export async function getMcpJwks() {
  const key = await getSigningKey();
  return {
    keys: [
      {
        ...key.publicJwk,
        kid: key.id,
        alg: key.algorithm,
        use: "sig",
      },
    ],
  };
}

/**
 * The same key in the shape Better Auth's `jwt` plugin reads its own from,
 * which is how the id tokens the library signs carry a signature this
 * deployment's one published key verifies.
 */
export async function getJwtPluginKeys() {
  const key = await getSigningKey();
  return [
    {
      id: key.id,
      alg: "RS256" as const,
      publicKey: JSON.stringify(key.publicJwk),
      privateKey: JSON.stringify(key.privateJwk),
      createdAt: key.createdAt,
    },
  ];
}

/**
 * Wrap the opaque token the library issued in a JWT bound to `/mcp`.
 *
 * Null when the token names no grant. That is not a fault: the library answers
 * a retried refresh with the reply it already gave, and by then the client may
 * have moved on to the next token, taking that one's row with it.
 */
export async function issueMcpAccessToken(opaqueToken: string) {
  const [record] = await getDb()
    .select()
    .from(oauthAccessToken)
    .where(eq(oauthAccessToken.token, hashOauthToken(opaqueToken)))
    .limit(1);
  if (!record?.userId) return null;
  const config = getConfig();
  const key = await getSigningKey();
  const privateKey = await importJWK(key.privateJwk, key.algorithm);
  // The row's primary key, not the opaque token it holds. A JWT is signed, not
  // encrypted, so any claim in it is readable by whatever handles the token: a
  // proxy, a log, an error report. Carrying the opaque token there meant every
  // one of those saw a credential good for seven days at every endpoint that
  // accepts the bare token. A row id opens nothing on its own.
  return new SignJWT({
    scope: record.scopes.join(" "),
    client_id: record.clientId,
    grant_id: record.id,
  })
    .setProtectedHeader({ alg: key.algorithm, kid: key.id, typ: "JWT" })
    .setIssuer(config.baseUrl)
    .setAudience(`${config.baseUrl}/mcp`)
    .setSubject(record.userId)
    .setJti(record.token)
    .setIssuedAt()
    .setExpirationTime(Math.floor(record.expiresAt.getTime() / 1_000))
    .sign(privateKey);
}

/**
 * Sign an id token again without `at_hash`.
 *
 * The library computes that over the opaque access token, and what the client
 * is handed is the JWT above, so a client that checks it would refuse a good
 * reply. The claim is optional where the token came from the token endpoint,
 * and 0.2.2 never sent one.
 */
export async function resignMcpIdToken(idToken: string) {
  const claims = decodeJwt(idToken);
  if (!claims.sub || !claims.aud) {
    throw new Error("OAuth ID token is missing its subject or audience");
  }
  const { aud, at_hash: _atHash, exp, iat: _iat, iss: _iss, jti, nbf, sub, ...rest } = claims;
  const config = getConfig();
  const key = await getSigningKey();
  const privateKey = await importJWK(key.privateJwk, key.algorithm);
  let token = new SignJWT(rest)
    .setProtectedHeader({ alg: key.algorithm, kid: key.id, typ: "JWT" })
    .setIssuer(config.baseUrl)
    .setAudience(aud)
    .setSubject(sub)
    .setIssuedAt()
    .setExpirationTime(exp ?? Math.floor(Date.now() / 1_000) + 3_600);
  if (jti) token = token.setJti(jti);
  if (nbf) token = token.setNotBefore(nbf);
  return token.sign(privateKey);
}

const grantById = async (id: string) => {
  const [record] = await getDb()
    .select()
    .from(oauthAccessToken)
    .where(eq(oauthAccessToken.id, id))
    .limit(1);
  return record;
};

/**
 * What a token says, where this deployment signed it and it has not run out.
 *
 * Only the checks on the token itself are caught. The key is read outside them,
 * because a database that cannot be reached says nothing about a token, and an
 * agent told that its own is no good asks somebody to sign it in again.
 */
async function claimsOf(jwt: string) {
  const none = () => null;
  const header = await Promise.resolve(jwt).then(decodeProtectedHeader).catch(none);
  if (header?.kid !== ACTIVE_KEY_ID || header.alg !== "RS256") return null;
  const config = getConfig();
  const key = await getSigningKey();
  const verified = await jwtVerify(jwt, await importJWK(key.publicJwk, key.algorithm), {
    algorithms: ["RS256"],
    issuer: config.baseUrl,
    audience: `${config.baseUrl}/mcp`,
  }).catch(none);
  return verified?.payload ?? null;
}

/** Who a bearer token speaks for and what it may do, or null for one that is no good here. */
export async function sessionForMcpToken(jwt: string) {
  const claims = await claimsOf(jwt);
  const grantId = claims?.grant_id;
  if (typeof grantId !== "string" || !grantId) return null;
  let record = await grantById(grantId);
  if (!record) {
    // Signed by this deployment and not here: revoked, or issued a moment ago
    // by a replica still running 0.2.2.
    await adoptGrant(grantId);
    record = await grantById(grantId);
  }
  // A grant that has been revoked is gone from this table, so a JWT naming it
  // stops working the moment somebody takes the access back rather than when
  // it would have expired. The three checks below are the claims agreeing
  // with the row: a signature proves this deployment issued the token, not
  // that the grant it names is still the one it was issued for.
  //
  // `revoked` is not one of them. The library sets it when the browser
  // session that approved the agent signs out, and signing out of a browser
  // has never disconnected an agent here. Settings is where that is done, and
  // it deletes the row.
  if (
    !record?.userId ||
    record.userId !== claims?.sub ||
    record.clientId !== claims.client_id ||
    record.expiresAt.getTime() <= Date.now()
  ) {
    return null;
  }
  return { userId: record.userId, clientId: record.clientId, scopes: record.scopes };
}
