import { hashOauthToken } from "../../../src/server/oauth-token-hash.js";

/**
 * An agent, and what somebody approved it to do, as the sign-in flow leaves
 * them. For a test about something else: one about the flow itself walks it.
 *
 * The client and schema modules are imported on each call because several of
 * these files reset the module registry to point at a database of their own,
 * and a copy held from before that would write to the wrong one.
 */
const modules = async () => ({
  ...(await import("../../../src/server/db/client.js")),
  ...(await import("../../../src/server/db/schema.js")),
});

const HOUR = 60 * 60 * 1000;

export async function seedAgent(
  clientId: string,
  name: string,
  more: { userId?: string; createdAt?: Date; firstAuthorizedAt?: Date } = {},
) {
  const { getDb, oauthClient } = await modules();
  await getDb()
    .insert(oauthClient)
    .values({
      id: `app-${clientId}`,
      clientId,
      name,
      redirectUris: ["http://127.0.0.1:7777/callback"],
      tokenEndpointAuthMethod: "none",
      grantTypes: ["authorization_code", "refresh_token"],
      responseTypes: ["code"],
      ...more,
    });
}

let seeded = 0;

/** Returns the opaque access token and the id of its row, which is what a JWT names. */
export async function seedGrant(
  userId: string,
  clientId: string,
  scopes: string,
  options: { accessMs?: number; refreshMs?: number; consent?: boolean; token?: boolean } = {},
) {
  const { accessMs = HOUR, refreshMs = 24 * HOUR, consent = true, token = true } = options;
  const { getDb, oauthAccessToken, oauthConsent, oauthRefreshToken } = await modules();
  const tag = `${clientId}-${userId}-${(seeded += 1)}`;
  const shared = { clientId, userId, scopes: scopes.split(" ") };
  if (consent) {
    await getDb()
      .insert(oauthConsent)
      .values({
        id: `consent-${tag}`,
        ...shared,
        createdAt: new Date(),
        updatedAt: new Date(),
      });
  }
  if (token) {
    await getDb()
      .insert(oauthRefreshToken)
      .values({
        id: `refresh-${tag}`,
        token: hashOauthToken(`opaque-refresh-${tag}`),
        expiresAt: new Date(Date.now() + refreshMs),
        ...shared,
      });
    await getDb()
      .insert(oauthAccessToken)
      .values({
        id: `access-${tag}`,
        token: hashOauthToken(`opaque-access-${tag}`),
        refreshId: `refresh-${tag}`,
        expiresAt: new Date(Date.now() + accessMs),
        ...shared,
      });
  }
  return { grantId: `access-${tag}`, accessToken: `opaque-access-${tag}` };
}
