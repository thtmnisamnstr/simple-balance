import { and, arrayOverlaps, eq, isNull, lt, or, sql } from "drizzle-orm";
import { generateRandomString } from "better-auth/crypto";
import {
  ledgerTiers,
  readableAgentName,
  tiersWithin,
  withheldTiers,
} from "../../shared/agent-access.js";
import type { Actor } from "../../shared/domain.js";
import { getDb, type DbTransaction } from "../db/client.js";
import { oauthDb, oauthTransaction } from "../db/oauth-transaction.js";
import { oauthAccessToken, oauthClient, oauthConsent, oauthRefreshToken } from "../db/schema.js";
import { USED_REFRESH_TOKEN_SECONDS } from "../oauth-limits.js";
import { hashOauthToken } from "../oauth-token-hash.js";
import { notFound } from "./errors.js";
import { writeAudit } from "./helpers.js";
import {
  adoptPersonGrants,
  deleteLegacyGrants,
  deleteLegacyTokens,
  insertLegacyClient,
  lockLegacyGrants,
  markLegacyClientAuthorized,
  pruneAbandonedLegacyClients,
  unusedOnLegacy,
  waitingGrants,
} from "./oauth-legacy.js";

/**
 * The agents a person has let into their books, and taking that back.
 *
 * Authorizing an MCP client used to be a one-way door from the browser: the
 * only way back out was deleting rows from auth_oauth_access_token by hand,
 * which is not a remedy anyone signed in to a web app can reach. A token that
 * leaked therefore kept working until it expired, and its refresh token kept
 * minting new ones for as long as it lasted.
 *
 * Everything here is scoped to the signed-in person. Two people may have
 * authorized the same client, and revoking is about this person's grant, not
 * about the client itself, so revoking never disables or deletes a
 * registration another account may still be relying on. The sweep at the end
 * of this file does delete registrations, but only ones nobody has ever
 * approved and that have never held a token, which is a different thing.
 */

export type ConnectedApp = {
  clientId: string;
  name: string;
  scopes: string[];
  authorizedAt: string | null;
  lastIssuedAt: string | null;
  expiresAt: string | null;
  activeTokenCount: number;
  hasLiveAccess: boolean;
};

const iso = (value: Date | null | undefined) => value?.toISOString() ?? null;

export async function listConnectedApps(actor: Actor): Promise<ConnectedApp[]> {
  const runner = getDb();
  const now = new Date();
  const waiting = await waitingGrants(runner, actor.userId);

  // A grant shows up here once consent was given, even if no token is live
  // right now, because "this agent may come back without asking again" is
  // exactly the thing a person needs to be able to withdraw.
  const approved = await runner
    .select({
      clientId: oauthConsent.clientId,
      scopes: oauthConsent.scopes,
      // The latest approval. There is one row per client, and approving again
      // updates it.
      authorizedAt: oauthConsent.updatedAt,
      name: oauthClient.name,
    })
    .from(oauthConsent)
    .leftJoin(oauthClient, eq(oauthClient.clientId, oauthConsent.clientId))
    .where(eq(oauthConsent.userId, actor.userId));
  // Oldest first, so the latest approval of a client is the one that stays.
  const consents = [...approved, ...waiting.consents].sort(
    (left, right) => left.authorizedAt.getTime() - right.authorizedAt.getTime(),
  );

  // One entry per live grant: the refresh token where there is one, since it is
  // what outlasts the hour, and otherwise the access token on its own. A
  // refresh token that has been used stays in its table until it expires, so
  // that a second use can be recognized, and grants nothing.
  const grants = [
    ...(await runner
      .select({
        clientId: oauthRefreshToken.clientId,
        scopes: oauthRefreshToken.scopes,
        issuedAt: oauthRefreshToken.createdAt,
        expiresAt: oauthRefreshToken.expiresAt,
      })
      .from(oauthRefreshToken)
      .where(and(eq(oauthRefreshToken.userId, actor.userId), isNull(oauthRefreshToken.revoked)))),
    ...(await runner
      .select({
        clientId: oauthAccessToken.clientId,
        scopes: oauthAccessToken.scopes,
        issuedAt: oauthAccessToken.createdAt,
        expiresAt: oauthAccessToken.expiresAt,
      })
      .from(oauthAccessToken)
      .where(and(eq(oauthAccessToken.userId, actor.userId), isNull(oauthAccessToken.refreshId)))),
    ...waiting.grants,
  ];

  const byClient = new Map<string, ConnectedApp>();
  for (const consent of consents) {
    byClient.set(consent.clientId, {
      clientId: consent.clientId,
      name: readableAgentName(consent.name ?? "") || "Unnamed MCP client",
      scopes: [...consent.scopes],
      authorizedAt: iso(consent.authorizedAt),
      lastIssuedAt: null,
      expiresAt: null,
      activeTokenCount: 0,
      hasLiveAccess: false,
    });
  }

  for (const grant of grants) {
    // A token whose client has no consent row still represents real access, so
    // it is listed rather than hidden behind the grant it outlived.
    const app = byClient.get(grant.clientId) ?? {
      clientId: grant.clientId,
      name: "Unnamed MCP client",
      scopes: [...grant.scopes],
      authorizedAt: null,
      lastIssuedAt: null,
      expiresAt: null,
      activeTokenCount: 0,
      hasLiveAccess: false,
    };
    byClient.set(grant.clientId, app);

    if (grant.expiresAt <= now) continue;
    app.activeTokenCount += 1;
    app.hasLiveAccess = true;
    if (!app.lastIssuedAt || iso(grant.issuedAt)! > app.lastIssuedAt) {
      app.lastIssuedAt = iso(grant.issuedAt);
    }
    if (!app.expiresAt || iso(grant.expiresAt)! > app.expiresAt) {
      app.expiresAt = iso(grant.expiresAt);
    }
    for (const scope of grant.scopes) {
      if (!app.scopes.includes(scope)) app.scopes.push(scope);
    }
  }

  return [...byClient.values()].sort(
    (left, right) =>
      (right.authorizedAt ?? "").localeCompare(left.authorizedAt ?? "") ||
      left.name.localeCompare(right.name),
  );
}

/** Every scope this person has let one client hold, or null for a client that is new to them. */
export async function grantedScopes(actor: Actor, clientId: string) {
  const apps = await listConnectedApps(actor);
  return apps.find((app) => app.clientId === clientId)?.scopes ?? null;
}

/**
 * What the client behind this call asked for and was not given, for `whoami`.
 *
 * Against its approval and against its token, because either can be the wider.
 * A token from before the agent came back and was given more still holds what
 * it held, and saying the rest was refused would stop it asking. An approval
 * from 0.2.2's screen narrows nothing the agent already had.
 */
export async function withheldScopes(actor: Actor, held: Iterable<string>) {
  if (!actor.clientId) return [];
  const [consent] = await getDb()
    .select({ asked: oauthConsent.requestedScopes, granted: oauthConsent.scopes })
    .from(oauthConsent)
    .where(and(eq(oauthConsent.userId, actor.userId), eq(oauthConsent.clientId, actor.clientId)))
    .limit(1);
  return withheldTiers(consent?.asked ?? [], [...held, ...(consent?.granted ?? [])]);
}

/**
 * Delete every token a person's agents hold, or one agent's, and say which.
 *
 * Counted by grant, as the list counts them: an access token issued beside a
 * refresh token is the same access, not a second one, and a used refresh token
 * was no access at all.
 */
async function deleteGrants(tx: DbTransaction, userId: string, clientId?: string) {
  await lockGrants(tx, userId, clientId);
  const access = await tx
    .delete(oauthAccessToken)
    .where(
      and(
        eq(oauthAccessToken.userId, userId),
        clientId ? eq(oauthAccessToken.clientId, clientId) : undefined,
      ),
    )
    .returning({ clientId: oauthAccessToken.clientId, refreshId: oauthAccessToken.refreshId });
  const refresh = await tx
    .delete(oauthRefreshToken)
    .where(
      and(
        eq(oauthRefreshToken.userId, userId),
        clientId ? eq(oauthRefreshToken.clientId, clientId) : undefined,
      ),
    )
    .returning({ clientId: oauthRefreshToken.clientId, revoked: oauthRefreshToken.revoked });
  const consents = await tx
    .delete(oauthConsent)
    .where(
      and(
        eq(oauthConsent.userId, userId),
        clientId ? eq(oauthConsent.clientId, clientId) : undefined,
      ),
    )
    .returning({ clientId: oauthConsent.clientId });
  await deleteLegacyGrants(tx, userId, clientId);
  return {
    clientIds: [...new Set([...access, ...refresh, ...consents].map((row) => row.clientId))],
    revokedTokenCount:
      refresh.filter((row) => !row.revoked).length + access.filter((row) => !row.refreshId).length,
    revokedConsentCount: consents.length,
  };
}

/** Take a person's grants in, and hold the old rows, for a write about to change both sets. */
export async function lockGrants(tx: DbTransaction, userId: string, clientId?: string) {
  await adoptPersonGrants(tx, userId);
  await lockLegacyGrants(tx, userId, clientId);
}

/**
 * Take back the tokens an agent holds that reach further than `scopes` do.
 *
 * After `lockGrants`, and for somebody who has just said how far it may go. The
 * old row goes first and takes both of ours with it; what is left is a grant
 * with no old row, and used refresh tokens, which had let go of theirs. One
 * that reaches no further is left alone, so an agent already held to this is
 * not signed out by being told so again.
 */
export async function deleteWiderGrants(
  tx: DbTransaction,
  userId: string,
  clientId: string,
  scopes: readonly string[],
) {
  const reached = tiersWithin(scopes);
  const beyond = ledgerTiers.filter((tier) => !reached.includes(tier));
  const held = await tx
    .select({ legacyId: oauthAccessToken.legacyId })
    .from(oauthAccessToken)
    .where(
      and(
        eq(oauthAccessToken.userId, userId),
        eq(oauthAccessToken.clientId, clientId),
        arrayOverlaps(oauthAccessToken.scopes, beyond),
      ),
    );
  const renewals = await tx
    .select({ legacyId: oauthRefreshToken.legacyId })
    .from(oauthRefreshToken)
    .where(
      and(
        eq(oauthRefreshToken.userId, userId),
        eq(oauthRefreshToken.clientId, clientId),
        arrayOverlaps(oauthRefreshToken.scopes, beyond),
      ),
    );
  await deleteLegacyTokens(
    tx,
    userId,
    [...held, ...renewals].flatMap(({ legacyId }) => (legacyId ? [legacyId] : [])),
  );
  for (const table of [oauthAccessToken, oauthRefreshToken]) {
    await tx
      .delete(table)
      .where(
        and(
          eq(table.userId, userId),
          eq(table.clientId, clientId),
          arrayOverlaps(table.scopes, beyond),
        ),
      );
  }
}

export type RevokedConnectedApp = {
  clientId: string;
  name: string;
  revokedTokenCount: number;
};

/**
 * Cut one client off from this person's ledger, now rather than at expiry.
 *
 * Deleting the access-token row is what makes it immediate: an MCP request
 * presents a signed JWT, and the JWT is only honored while it still resolves
 * to a live row, so a token already in an agent's hands stops working on the
 * next call. The refresh token goes in the same transaction, so it cannot mint
 * a replacement.
 *
 * The consent goes too. Leaving it would let the client walk back in without
 * the person being asked, which is not what revoking means to anyone.
 */
export async function revokeConnectedApp(
  actor: Actor,
  clientId: string,
  transaction?: DbTransaction,
): Promise<RevokedConnectedApp> {
  return oauthTransaction(
    actor.userId,
    async (tx) => {
      const [client] = await tx
        .select({ name: oauthClient.name })
        .from(oauthClient)
        .where(eq(oauthClient.clientId, clientId))
        .limit(1);
      const { clientIds, revokedTokenCount, revokedConsentCount } = await deleteGrants(
        tx,
        actor.userId,
        clientId,
      );

      // Nothing of this person's was attached to that client. Saying so is a
      // different answer from silently succeeding, and it keeps a client id
      // belonging to somebody else from looking like it was ever theirs.
      if (!clientIds.length) throw notFound("No access for that application was found");

      const name = client?.name ?? "Unnamed MCP client";
      await writeAudit(tx, actor, {
        entityType: "connected_app",
        entityId: clientId,
        operation: "revoke",
        before: { clientId, name, revokedTokenCount, revokedConsentCount },
      });
      return { clientId, name, revokedTokenCount };
    },
    transaction,
  );
}

/**
 * Take every agent's access back, for a person who may not be reading a screen.
 *
 * Changing a password because somebody else has it signs every session out.
 * An MCP grant is not a session, so without this a token an agent already held
 * would keep full access to the ledger, and its refresh token would keep
 * minting replacements for as long as it was used. Recovering an account has to mean
 * recovering all of it.
 *
 * Takes a user id rather than an Actor because the reset path runs from an
 * emailed link with no session behind it.
 */
export async function revokeAllConnectedApps(userId: string, transaction?: DbTransaction) {
  return oauthTransaction(
    userId,
    async (tx) => {
      const { clientIds, revokedTokenCount, revokedConsentCount } = await deleteGrants(tx, userId);
      if (clientIds.length) {
        await writeAudit(
          tx,
          { userId, source: "web" },
          {
            entityType: "connected_app",
            entityId: userId,
            operation: "revoke",
            before: {
              reason: "password_changed",
              clientIds,
              revokedTokenCount,
              revokedConsentCount,
            },
          },
        );
      }
      return { revokedTokenCount, revokedConsentCount };
    },
    transaction,
  );
}

/**
 * Take a dynamic registration, in both the table this release reads and the
 * one a 0.2.2 replica beside it does.
 *
 * Always a public client, whatever it asked for; `boundedRegistration` in
 * `api.ts` says why. `scopes` stays null, which is every scope the server
 * supports: what an agent may do is decided by the person at the consent
 * screen, not by what the agent wrote about itself.
 */
export async function registerOauthClient(input: {
  name: string;
  icon?: string;
  redirectUris: string[];
}) {
  const clientId = generateRandomString(32, "a-z", "A-Z");
  const issuedAt = new Date();
  await oauthTransaction(null, async (tx) => {
    const [client] = await tx
      .insert(oauthClient)
      .values({
        id: generateRandomString(32, "a-z", "A-Z", "0-9"),
        clientId,
        disabled: false,
        name: input.name,
        icon: input.icon,
        redirectUris: input.redirectUris,
        tokenEndpointAuthMethod: "none",
        // Refreshing whether or not it was asked for, because 0.2.2 never
        // held a client to the list it registered with.
        grantTypes: ["authorization_code", "refresh_token"],
        responseTypes: ["code"],
        requirePKCE: true,
        createdAt: issuedAt,
        updatedAt: issuedAt,
      })
      .returning();
    await insertLegacyClient(tx, client!);
  });
  return { clientId, issuedAt };
}

/** Whether a client was registered with a secret, which only 0.1.3 and earlier did. */
export async function clientHoldsSecret(tx: DbTransaction, clientId: string) {
  const [client] = await tx
    .select({ clientSecret: oauthClient.clientSecret })
    .from(oauthClient)
    .where(eq(oauthClient.clientId, clientId))
    .limit(1);
  return Boolean(client?.clientSecret);
}

/** The name a client gave itself, for the consent screen. One from before 0.2.3 is as it was sent. */
export async function clientName(clientId: string) {
  const [client] = await oauthDb()
    .select({ name: oauthClient.name })
    .from(oauthClient)
    .where(eq(oauthClient.clientId, clientId))
    .limit(1);
  return readableAgentName(client?.name ?? "") || null;
}

/**
 * Record that a client has been authorized, once, and keep it from the sweep.
 *
 * Called when a consent is approved and when a token is issued. Revoking
 * deletes the consent and token rows, so without this a client that was used
 * and disconnected looked to `pruneAbandonedClients` exactly like one nobody
 * finished registering, and was deleted. ChatGPT registers once per connection
 * and keeps the client, so its next sign-in failed with `invalid_client`.
 * Writes only where the column is still empty, so the first time stays the
 * first time.
 */
export async function markClientAuthorized(tx: DbTransaction, clientId: string) {
  // Read first, because this runs on every token issued and the column is
  // set once: on a Citus cluster the OAuth tables are reference tables, so an
  // UPDATE — even one matching nothing — is a write to every node.
  const [client] = await tx
    .select({ firstAuthorizedAt: oauthClient.firstAuthorizedAt })
    .from(oauthClient)
    .where(eq(oauthClient.clientId, clientId))
    .limit(1);
  if (!client || client.firstAuthorizedAt) return;
  const now = new Date();
  await tx
    .update(oauthClient)
    .set({ firstAuthorizedAt: now })
    .where(and(eq(oauthClient.clientId, clientId), isNull(oauthClient.firstAuthorizedAt)));
  await markLegacyClientAuthorized(tx, clientId, now);
}

/**
 * Clear out what one client's grants from one person have left behind.
 *
 * A used refresh token is kept so its second use can be recognized, and one is
 * used every hour an agent is connected, so without this a busy agent would
 * add a row an hour for as long as it lived. It is kept for a week, and refused
 * after that as one nobody ever had: what is lost is only that the second use of
 * a token that old no longer takes the agent's other tokens with it. One nobody
 * used goes at its own expiry, when it is refused for that and there is nothing
 * left to recognize.
 *
 * It looks before it deletes, because this runs on every token issued and on a
 * cluster a delete is a write to every node whether or not it finds a row.
 */
export async function deleteExpiredTokens(tx: DbTransaction, refreshToken: string) {
  const [grant] = await tx
    .select({ clientId: oauthRefreshToken.clientId, userId: oauthRefreshToken.userId })
    .from(oauthRefreshToken)
    .where(eq(oauthRefreshToken.token, hashOauthToken(refreshToken)))
    .limit(1);
  if (!grant) return;
  const now = new Date();
  const forgotten = new Date(now.getTime() - USED_REFRESH_TOKEN_SECONDS * 1_000);
  for (const table of [oauthAccessToken, oauthRefreshToken]) {
    const expired = and(
      eq(table.userId, grant.userId),
      eq(table.clientId, grant.clientId),
      or(lt(table.expiresAt, now), lt(table.revoked, forgotten)),
    );
    const [found] = await tx.select({ id: table.id }).from(table).where(expired).limit(1);
    if (found) await tx.delete(table).where(expired);
  }
}

/**
 * How long an unclaimed dynamic registration is kept.
 *
 * Registration is open and unauthenticated, which RFC 7591 intends, but the
 * rows it creates had no expiry and nothing ever deleted them. A caller could
 * therefore leave permanent rows behind at the rate limiter's pace, and each
 * one could carry as much free text as the request body allowed.
 *
 * An authorization takes a person seconds to approve. A registration that after
 * a day has never been approved by anybody and has never been issued a token is
 * one nobody completed, so it is swept. "Never" is `firstAuthorizedAt`, not the
 * consent and token rows alone, because revoking deletes those.
 */
const ABANDONED_CLIENT_AGE_MS = 24 * 60 * 60 * 1000;

export async function pruneAbandonedClients(now = new Date()) {
  const cutoff = new Date(now.getTime() - ABANDONED_CLIENT_AGE_MS);
  return oauthTransaction(null, async (tx) => {
    const removed = await tx
      .delete(oauthClient)
      .where(
        and(
          // Only the anonymous ones. A registration tied to an account was made
          // deliberately and is not this sweep's business.
          isNull(oauthClient.userId),
          lt(oauthClient.createdAt, cutoff),
          // Never one that was ever authorized: revoking deletes the consent and
          // token rows the checks below look for, so only this can tell a
          // disconnected client from an abandoned registration.
          isNull(oauthClient.firstAuthorizedAt),
          sql`not exists (
          select 1 from ${oauthConsent}
          where ${oauthConsent.clientId} = ${oauthClient.clientId}
        )`,
          sql`not exists (
          select 1 from ${oauthAccessToken}
          where ${oauthAccessToken.clientId} = ${oauthClient.clientId}
        )`,
          sql`not exists (
          select 1 from ${oauthRefreshToken}
          where ${oauthRefreshToken.clientId} = ${oauthClient.clientId}
        )`,
          unusedOnLegacy(tx),
        ),
      )
      .returning({ clientId: oauthClient.clientId });
    await pruneAbandonedLegacyClients(tx, cutoff);
    return removed.length;
  });
}
