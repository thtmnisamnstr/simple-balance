import { randomBytes } from "node:crypto";
import { and, eq, inArray, isNotNull, isNull, lt, notExists, type SQL } from "drizzle-orm";
import type { DbTransaction } from "../db/client.js";
import { oauthDb, oauthTransaction } from "../db/oauth-transaction.js";
import {
  legacyOauthAccessToken,
  legacyOauthApplication,
  legacyOauthConsent,
  oauthAccessToken,
  oauthClient,
  oauthConsent,
  oauthRefreshToken,
} from "../db/schema.js";
import { hashOauthToken } from "../oauth-token-hash.js";
import type { Executor } from "./helpers.js";

/**
 * One release's worth of keeping two sets of OAuth tables agreeing.
 *
 * The split deployment and the chart replace replicas one at a time, so for a
 * while a 0.2.2 replica and this one answer for the same agents, and neither
 * can read what the other writes: 0.2.2 keeps raw tokens in the tables it has
 * always had, Better Auth 1.7 keeps hashes in new ones. An agent does not know
 * there are two. So whatever either writes, the other has to be able to find.
 *
 * It works in two directions, and each is one rule:
 *
 * - **Adopt.** A row 0.2.2 wrote has no `adopted_at`. The first time something
 *   here needs it, it is copied into the new tables and marked. A marked row is
 *   never copied again, so a grant the library has since taken back stays
 *   taken back.
 * - **Mirror.** A token or an approval issued here is written to the old tables
 *   as well, already marked, under the id its JWT names. `legacy_id` on the new
 *   row points at it and cascades, so when 0.2.2 rotates or revokes the old row
 *   the new one goes with it, in the same statement.
 *
 * Every write here goes through `oauthTransaction`, and one that touches both
 * takes the old row first. 0.2.2 knows nothing of the first and can only do the
 * second, since its delete reaches the new row by the cascade, and two
 * transactions taking them in opposite orders would deadlock.
 *
 * What this does not carry is a sign-in half done when the replicas change
 * over: the two libraries keep an authorization code in different shapes, and
 * the agent starts that sign-in again.
 *
 * The next release runs beside this one rather than beside 0.2.2, so it stops
 * mirroring and adopting, and the one after that drops the three old tables
 * with `legacy_id` (`docs/roadmap.md`, SB-031).
 */

type LegacyToken = typeof legacyOauthAccessToken.$inferSelect;

const scopeList = (scopes: string) => scopes.split(/\s+/).filter(Boolean);

/** Copy a registration 0.2.2 took, unless it is already here. */
async function copyClient(tx: DbTransaction, clientId: string) {
  const [here] = await tx
    .select({ id: oauthClient.id })
    .from(oauthClient)
    .where(eq(oauthClient.clientId, clientId))
    .limit(1);
  if (here) return;
  const [old] = await tx
    .select()
    .from(legacyOauthApplication)
    .where(eq(legacyOauthApplication.clientId, clientId))
    .limit(1);
  if (!old) return;
  const isPublic = old.type === "public";
  await tx
    .insert(oauthClient)
    .values({
      id: old.id,
      clientId: old.clientId,
      clientSecret: !isPublic && old.clientSecret ? hashOauthToken(old.clientSecret) : null,
      disabled: old.disabled ?? false,
      userId: old.userId,
      name: old.name,
      icon: old.icon,
      redirectUris: old.redirectUrls.split(","),
      tokenEndpointAuthMethod: isPublic ? "none" : "client_secret_post",
      grantTypes: ["authorization_code", "refresh_token"],
      responseTypes: ["code"],
      requirePKCE: true,
      firstAuthorizedAt: old.firstAuthorizedAt,
      createdAt: old.createdAt,
      updatedAt: old.updatedAt,
    })
    .onConflictDoNothing();
}

/** The old registration a mirrored row has to point at. 0.2.2 may have swept it. */
async function mirrorClient(tx: DbTransaction, clientId: string) {
  const [there] = await tx
    .select({ id: legacyOauthApplication.id })
    .from(legacyOauthApplication)
    .where(eq(legacyOauthApplication.clientId, clientId))
    .limit(1);
  if (there) return;
  const [client] = await tx
    .select()
    .from(oauthClient)
    .where(eq(oauthClient.clientId, clientId))
    .limit(1);
  if (client) await insertLegacyClient(tx, client);
}

/** Write a registration into the table 0.2.2 reads clients from. */
export async function insertLegacyClient(
  tx: DbTransaction,
  client: typeof oauthClient.$inferSelect,
) {
  await tx
    .insert(legacyOauthApplication)
    .values({
      id: client.id,
      clientId: client.clientId,
      name: client.name ?? "Unnamed MCP client",
      icon: client.icon,
      clientSecret: "",
      redirectUrls: client.redirectUris.join(","),
      type: "public",
      disabled: client.disabled,
      firstAuthorizedAt: client.firstAuthorizedAt,
      createdAt: client.createdAt,
      updatedAt: client.updatedAt,
    })
    .onConflictDoNothing();
}

/**
 * Take in a registration, for a client that has just named itself.
 *
 * Read before the transaction opens, in both tables. Almost every client is
 * here already, and one in neither is a name anybody can make up, which must
 * not be a way to take the lock.
 */
export async function adoptClient(clientId: string) {
  const [here] = await oauthDb()
    .select({ id: oauthClient.id })
    .from(oauthClient)
    .where(eq(oauthClient.clientId, clientId))
    .limit(1);
  if (here) return;
  const [old] = await oauthDb()
    .select({ id: legacyOauthApplication.id })
    .from(legacyOauthApplication)
    .where(eq(legacyOauthApplication.clientId, clientId))
    .limit(1);
  if (old) await oauthTransaction(null, (tx) => copyClient(tx, clientId));
}

async function copyToken(tx: DbTransaction, old: LegacyToken) {
  if (!old.userId) return;
  const now = Date.now();
  const scopes = scopeList(old.scopes);
  // 0.2.2 wrote a refresh token on every row and handed it out only here.
  const refreshable =
    scopes.includes("offline_access") && old.refreshTokenExpiresAt.getTime() > now;
  const shared = {
    id: old.id,
    clientId: old.clientId,
    userId: old.userId,
    scopes,
    createdAt: old.createdAt,
    legacyId: old.id,
  };
  await copyClient(tx, old.clientId);
  if (refreshable) {
    await tx
      .insert(oauthRefreshToken)
      .values({
        ...shared,
        token: hashOauthToken(old.refreshToken),
        expiresAt: old.refreshTokenExpiresAt,
      })
      .onConflictDoNothing();
  }
  if (old.accessTokenExpiresAt.getTime() > now) {
    await tx
      .insert(oauthAccessToken)
      .values({
        ...shared,
        token: hashOauthToken(old.accessToken),
        refreshId: refreshable ? old.id : null,
        expiresAt: old.accessTokenExpiresAt,
      })
      .onConflictDoNothing();
  }
}

const waiting = (condition: SQL) => and(isNull(legacyOauthAccessToken.adoptedAt), condition);

/**
 * Copy the tokens a condition picks out, once each.
 *
 * Marking and copying are one transaction and the mark is the lock: of two
 * requests that both need the row, the second waits on the update and then
 * matches nothing, by which time the copy is committed and readable.
 */
async function adoptTokens(tx: DbTransaction, condition: SQL) {
  const rows = await tx
    .update(legacyOauthAccessToken)
    .set({ adoptedAt: new Date() })
    .where(waiting(condition))
    .returning();
  for (const row of rows) await copyToken(tx, row);
}

/**
 * The same for one token on a request that may not need it. The read in front
 * keeps the ordinary case, where there is nothing to adopt, from being a write,
 * which on a Citus cluster goes to every node.
 */
async function adoptToken(condition: SQL) {
  const token = await waitingToken(condition);
  if (token) await oauthTransaction(token.userId, (tx) => adoptTokens(tx, condition));
}

async function waitingToken(condition: SQL) {
  const [token] = await oauthDb()
    .select({ userId: legacyOauthAccessToken.userId, clientId: legacyOauthAccessToken.clientId })
    .from(legacyOauthAccessToken)
    .where(waiting(condition))
    .limit(1);
  return token;
}

/** Whose a refresh token is that 0.2.2 issued and nothing here has taken in yet. */
export const waitingRefreshToken = (refreshToken: string) =>
  waitingToken(eq(legacyOauthAccessToken.refreshToken, refreshToken));

/** Take in the grant a refresh token belongs to, before the library looks for it. */
export async function adoptRefreshToken(refreshToken: string) {
  await adoptToken(eq(legacyOauthAccessToken.refreshToken, refreshToken));
}

/** Take in the grant an access token's JWT names, when it is not here. */
export async function adoptGrant(grantId: string) {
  await adoptToken(eq(legacyOauthAccessToken.id, grantId));
}

/** Take in everything one person approved on 0.2.2, for a write that is about to change it. */
export async function adoptPersonGrants(tx: DbTransaction, userId: string) {
  await adoptTokens(tx, eq(legacyOauthAccessToken.userId, userId));
  const approved = await tx
    .update(legacyOauthConsent)
    .set({ adoptedAt: new Date() })
    .where(
      and(
        isNull(legacyOauthConsent.adoptedAt),
        eq(legacyOauthConsent.consentGiven, true),
        eq(legacyOauthConsent.userId, userId),
      ),
    )
    .returning();
  // Oldest first, because 0.2.2 added a row per approval and 1.7 keeps one.
  for (const old of approved.sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime())) {
    await copyClient(tx, old.clientId);
    const scopes = scopeList(old.scopes);
    const [updated] = await tx
      .update(oauthConsent)
      // 0.2.2 granted whatever was asked, so nothing was held back.
      .set({ scopes, requestedScopes: null, updatedAt: old.createdAt, legacyId: old.id })
      .where(and(eq(oauthConsent.userId, userId), eq(oauthConsent.clientId, old.clientId)))
      .returning({ id: oauthConsent.id });
    if (updated) continue;
    await tx.insert(oauthConsent).values({
      id: old.id,
      clientId: old.clientId,
      userId,
      scopes,
      createdAt: old.createdAt,
      updatedAt: old.createdAt,
      legacyId: old.id,
    });
  }
}

/**
 * What one person approved on 0.2.2 that nothing here has taken in yet.
 *
 * Read where it lies rather than adopted, because the callers are lists and a
 * list that writes is one an agent has been told is read-only.
 */
export async function waitingGrants(runner: Executor, userId: string) {
  const consents = await runner
    .select({
      clientId: legacyOauthConsent.clientId,
      scopes: legacyOauthConsent.scopes,
      authorizedAt: legacyOauthConsent.createdAt,
      name: legacyOauthApplication.name,
    })
    .from(legacyOauthConsent)
    .leftJoin(
      legacyOauthApplication,
      eq(legacyOauthApplication.clientId, legacyOauthConsent.clientId),
    )
    .where(
      and(
        isNull(legacyOauthConsent.adoptedAt),
        eq(legacyOauthConsent.consentGiven, true),
        eq(legacyOauthConsent.userId, userId),
      ),
    );
  const tokens = await runner
    .select()
    .from(legacyOauthAccessToken)
    .where(waiting(eq(legacyOauthAccessToken.userId, userId)));
  return {
    consents: consents.map((consent) => ({ ...consent, scopes: scopeList(consent.scopes) })),
    grants: tokens.map((token) => {
      const scopes = scopeList(token.scopes);
      return {
        clientId: token.clientId,
        scopes,
        issuedAt: token.createdAt,
        expiresAt: scopes.includes("offline_access")
          ? token.refreshTokenExpiresAt
          : token.accessTokenExpiresAt,
      };
    }),
  };
}

/** Take the old rows of one person's grants, first, for a write that is about to delete both. */
export async function lockLegacyGrants(tx: DbTransaction, userId: string, clientId?: string) {
  await tx
    .select({ id: legacyOauthAccessToken.id })
    .from(legacyOauthAccessToken)
    .where(
      and(
        eq(legacyOauthAccessToken.userId, userId),
        clientId ? eq(legacyOauthAccessToken.clientId, clientId) : undefined,
      ),
    )
    .for("update");
  await tx
    .select({ id: legacyOauthConsent.id })
    .from(legacyOauthConsent)
    .where(
      and(
        eq(legacyOauthConsent.userId, userId),
        clientId ? eq(legacyOauthConsent.clientId, clientId) : undefined,
      ),
    )
    .for("update");
}

/** Delete what 0.2.2 would still honor of one person's grants. */
export async function deleteLegacyGrants(tx: DbTransaction, userId: string, clientId?: string) {
  await tx
    .delete(legacyOauthAccessToken)
    .where(
      and(
        eq(legacyOauthAccessToken.userId, userId),
        clientId ? eq(legacyOauthAccessToken.clientId, clientId) : undefined,
      ),
    );
  await tx
    .delete(legacyOauthConsent)
    .where(
      and(
        eq(legacyOauthConsent.userId, userId),
        clientId ? eq(legacyOauthConsent.clientId, clientId) : undefined,
      ),
    );
}

/** Delete some of one person's old grants, and with them the rows here that point at each. */
export async function deleteLegacyTokens(tx: DbTransaction, userId: string, ids: string[]) {
  if (!ids.length) return;
  await tx
    .delete(legacyOauthAccessToken)
    .where(and(eq(legacyOauthAccessToken.userId, userId), inArray(legacyOauthAccessToken.id, ids)));
}

/** Write an approval given here where 0.2.2 lists and revokes them. */
export async function mirrorConsent(tx: DbTransaction, userId: string, clientId: string) {
  const [consent] = await tx
    .select()
    .from(oauthConsent)
    .where(and(eq(oauthConsent.userId, userId), eq(oauthConsent.clientId, clientId)))
    .limit(1);
  if (!consent) return;
  const scopes = consent.scopes.join(" ");
  if (consent.legacyId) {
    await tx
      .update(legacyOauthConsent)
      .set({ scopes, updatedAt: consent.updatedAt })
      .where(
        and(eq(legacyOauthConsent.id, consent.legacyId), eq(legacyOauthConsent.userId, userId)),
      );
    return;
  }
  await mirrorClient(tx, clientId);
  await tx
    .insert(legacyOauthConsent)
    .values({
      id: consent.id,
      clientId,
      userId,
      scopes,
      consentGiven: true,
      createdAt: consent.createdAt,
      updatedAt: consent.updatedAt,
      adoptedAt: new Date(),
    })
    .onConflictDoNothing();
  await tx
    .update(oauthConsent)
    .set({ legacyId: consent.id })
    .where(and(eq(oauthConsent.id, consent.id), eq(oauthConsent.userId, userId)));
}

/**
 * Take the old row for the token being presented, before the library is asked.
 *
 * That row is where the two releases meet: whichever takes it first rotates
 * the token. If it was 0.2.2, its delete took our row as well and the library
 * finds nothing to rotate. If it is this, 0.2.2 waits, finds nothing to delete,
 * and lets go of its own replacement. One chain survives either way.
 *
 * Asked even when there is no such row, because on a cluster a locking read
 * takes the whole table, and that has to come before the library's first write
 * for the same reason the row does.
 */
export async function lockPresented(tx: DbTransaction, presented: string | undefined) {
  const [here] = presented
    ? await tx
        .select({ legacyId: oauthRefreshToken.legacyId })
        .from(oauthRefreshToken)
        .where(eq(oauthRefreshToken.token, hashOauthToken(presented)))
        .limit(1)
    : [];
  await tx
    .select({ id: legacyOauthAccessToken.id })
    .from(legacyOauthAccessToken)
    .where(eq(legacyOauthAccessToken.id, here?.legacyId ?? ""))
    .for("update");
}

/**
 * Retire the refresh token a rotation was made with, in both sets.
 *
 * The library has marked its own row used and written a replacement. Two things
 * are left. The access token issued with the old one stops here rather than at
 * its hour, as it did on 0.2.2. And 0.2.2's row for the grant has to go, or a
 * 0.2.2 replica would rotate the same token a second time and leave two chains
 * where there was one.
 */
async function retirePresented(tx: DbTransaction, presented: string) {
  const [current] = await tx
    .select({
      id: oauthRefreshToken.id,
      userId: oauthRefreshToken.userId,
      legacyId: oauthRefreshToken.legacyId,
    })
    .from(oauthRefreshToken)
    .where(eq(oauthRefreshToken.token, hashOauthToken(presented)))
    .limit(1);
  if (!current) return;
  const { userId } = current;
  await tx
    .delete(oauthAccessToken)
    .where(and(eq(oauthAccessToken.refreshId, current.id), eq(oauthAccessToken.userId, userId)));
  if (!current.legacyId) return;
  // Let go of the old row before deleting it, or the cascade would take ours,
  // and a used token has to be remembered for its second use to mean anything.
  await tx
    .update(oauthRefreshToken)
    .set({ legacyId: null })
    .where(and(eq(oauthRefreshToken.id, current.id), eq(oauthRefreshToken.userId, userId)));
  await tx
    .delete(legacyOauthAccessToken)
    .where(
      and(
        eq(legacyOauthAccessToken.id, current.legacyId),
        eq(legacyOauthAccessToken.userId, userId),
      ),
    );
}

/** Write a grant issued here where 0.2.2 looks one up, under the id its JWT names. */
async function mirrorTokens(tx: DbTransaction, access: string, refresh: string | null) {
  const [issued] = await tx
    .select()
    .from(oauthAccessToken)
    .where(eq(oauthAccessToken.token, hashOauthToken(access)))
    .limit(1);
  if (!issued?.userId || issued.legacyId) return;
  const { userId } = issued;
  const [renewal] = refresh
    ? await tx
        .select({ id: oauthRefreshToken.id, expiresAt: oauthRefreshToken.expiresAt })
        .from(oauthRefreshToken)
        .where(eq(oauthRefreshToken.token, hashOauthToken(refresh)))
        .limit(1)
    : [];
  await mirrorClient(tx, issued.clientId);
  await tx.insert(legacyOauthAccessToken).values({
    id: issued.id,
    accessToken: access,
    // The column is required and unique. A value nobody was given is one
    // nobody can present.
    refreshToken: refresh ?? randomBytes(32).toString("base64url"),
    accessTokenExpiresAt: issued.expiresAt,
    refreshTokenExpiresAt: renewal?.expiresAt ?? issued.expiresAt,
    clientId: issued.clientId,
    userId,
    scopes: issued.scopes.join(" "),
    createdAt: issued.createdAt,
    updatedAt: issued.createdAt,
    adoptedAt: new Date(),
  });
  await tx
    .update(oauthAccessToken)
    .set({ legacyId: issued.id, sessionId: null })
    .where(and(eq(oauthAccessToken.id, issued.id), eq(oauthAccessToken.userId, userId)));
  if (renewal) {
    await tx
      .update(oauthRefreshToken)
      .set({ legacyId: issued.id, sessionId: null })
      .where(and(eq(oauthRefreshToken.id, renewal.id), eq(oauthRefreshToken.userId, userId)));
  }
}

/**
 * Finish what the library's token endpoint started.
 *
 * Safe to run twice on one reply, which happens: the library answers a retried
 * refresh with the reply it already gave.
 */
export async function settleTokens(
  tx: DbTransaction,
  tokens: { presented: string | null; access: string; refresh: string | null },
) {
  if (tokens.presented) await retirePresented(tx, tokens.presented);
  await mirrorTokens(tx, tokens.access, tokens.refresh);
}

/**
 * Take from 0.2.2 what the library has just taken back.
 *
 * A refresh token or a code used twice makes the library delete the tokens it
 * led to, and it knows nothing of the old tables. What it leaves there is a
 * marked row that nothing points at anymore, which no ordinary path produces,
 * so this finds them by that and needs telling only which client to look under.
 */
export async function dropRevokedLegacyGrants(tx: DbTransaction, clientId: string) {
  const orphans = await tx
    .select({ id: legacyOauthAccessToken.id, userId: legacyOauthAccessToken.userId })
    .from(legacyOauthAccessToken)
    .where(
      and(
        eq(legacyOauthAccessToken.clientId, clientId),
        isNotNull(legacyOauthAccessToken.adoptedAt),
        notExists(
          tx
            .select({ id: oauthAccessToken.id })
            .from(oauthAccessToken)
            .where(eq(oauthAccessToken.legacyId, legacyOauthAccessToken.id)),
        ),
        notExists(
          tx
            .select({ id: oauthRefreshToken.id })
            .from(oauthRefreshToken)
            .where(eq(oauthRefreshToken.legacyId, legacyOauthAccessToken.id)),
        ),
      ),
    );
  if (!orphans.length) return;
  await tx.delete(legacyOauthAccessToken).where(
    and(
      inArray(
        legacyOauthAccessToken.id,
        orphans.map((row) => row.id),
      ),
      isNotNull(legacyOauthAccessToken.userId),
    ),
  );
}

/** Stamp the old registration as authorized, so 0.2.2's sweep keeps it too. */
export async function markLegacyClientAuthorized(tx: DbTransaction, clientId: string, when: Date) {
  await tx
    .update(legacyOauthApplication)
    .set({ firstAuthorizedAt: when })
    .where(
      and(
        eq(legacyOauthApplication.clientId, clientId),
        isNull(legacyOauthApplication.firstAuthorizedAt),
      ),
    );
}

/**
 * That 0.2.2 has nothing against a client's name, for the sweep of abandoned
 * registrations. A replica of it may have authorized a client registered here.
 */
export function unusedOnLegacy(tx: DbTransaction) {
  return and(
    notExists(
      tx
        .select({ id: legacyOauthApplication.id })
        .from(legacyOauthApplication)
        .where(
          and(
            eq(legacyOauthApplication.clientId, oauthClient.clientId),
            isNotNull(legacyOauthApplication.firstAuthorizedAt),
          ),
        ),
    ),
    notExists(
      tx
        .select({ id: legacyOauthAccessToken.id })
        .from(legacyOauthAccessToken)
        .where(eq(legacyOauthAccessToken.clientId, oauthClient.clientId)),
    ),
    notExists(
      tx
        .select({ id: legacyOauthConsent.id })
        .from(legacyOauthConsent)
        .where(eq(legacyOauthConsent.clientId, oauthClient.clientId)),
    ),
  );
}

/** Sweep the old registrations nobody finished and nothing here still lists. */
export async function pruneAbandonedLegacyClients(tx: DbTransaction, cutoff: Date) {
  await tx
    .delete(legacyOauthApplication)
    .where(
      and(
        isNull(legacyOauthApplication.userId),
        lt(legacyOauthApplication.createdAt, cutoff),
        isNull(legacyOauthApplication.firstAuthorizedAt),
        notExists(
          tx
            .select({ id: oauthClient.id })
            .from(oauthClient)
            .where(eq(oauthClient.clientId, legacyOauthApplication.clientId)),
        ),
        notExists(
          tx
            .select({ id: legacyOauthAccessToken.id })
            .from(legacyOauthAccessToken)
            .where(eq(legacyOauthAccessToken.clientId, legacyOauthApplication.clientId)),
        ),
        notExists(
          tx
            .select({ id: legacyOauthConsent.id })
            .from(legacyOauthConsent)
            .where(eq(legacyOauthConsent.clientId, legacyOauthApplication.clientId)),
        ),
      ),
    );
}
