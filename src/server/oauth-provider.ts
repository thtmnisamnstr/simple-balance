import { oauthProvider } from "@better-auth/oauth-provider";
import type { BetterAuthPlugin } from "better-auth";
import { APIError, createAuthEndpoint } from "better-auth/api";
import { jwt } from "better-auth/plugins";
import { z } from "zod";
import { getJwtPluginKeys } from "./mcp-token.js";
import {
  ACCESS_TOKEN_SECONDS,
  CONSENT_SECONDS,
  OAUTH_SCOPES,
  REFRESH_TOKEN_SECONDS,
} from "./oauth-limits.js";
import { registerOauthClient } from "./services/connected-apps.js";

/**
 * The OAuth server agents sign in through, as Better Auth 1.7 provides it.
 *
 * The library does the protocol: codes, PKCE, consent, rotation, replay. What
 * is around it here is what keeps every client that worked against 0.2.2
 * working, because 1.7 moved the endpoints and tightened several things those
 * clients do. `src/server/oauth-requests.ts` turns their requests into the ones
 * the library takes, and `api.ts` keeps the addresses they already know.
 */

/**
 * Leave a plugin only the tables this schema has.
 *
 * The Drizzle adapter compares every table a plugin declares with ours before
 * it does anything, and refuses to start over one that is missing. That check
 * is worth having for the tables that are used, so the ones that are not come
 * out of the plugin's list rather than the check being turned off. None of them
 * is reached: the signing key is ours, no request names a resource past
 * `oauth-requests.ts`, and no client here signs an assertion.
 */
function withoutTables<Plugin extends { schema?: object }>(
  plugin: Plugin,
  ...unused: (keyof NonNullable<Plugin["schema"]> & string)[]
): Plugin {
  plugin.schema = Object.fromEntries(
    Object.entries(plugin.schema ?? {}).filter(([table]) => !(unused as string[]).includes(table)),
  );
  return plugin;
}

/** What 1.6 put in an id token for the scopes that ask for it, and 1.7 does not. */
function profileClaims(
  user: { name: string; image?: string | null; updatedAt: Date } & {
    email: string;
    emailVerified: boolean;
  },
  scopes: string[],
) {
  const [givenName, familyName] = user.name.split(" ");
  return {
    ...(scopes.includes("profile")
      ? {
          name: user.name,
          given_name: givenName,
          family_name: familyName,
          profile: user.image,
          updated_at: Math.floor(new Date(user.updatedAt).getTime() / 1_000),
        }
      : {}),
    ...(scopes.includes("email") ? { email: user.email, email_verified: user.emailVerified } : {}),
  };
}

/** Read as a browser reads it, which drops control characters and spaces first. */
const isSafeRedirect = (value: string) =>
  !/^(?:javascript|data|vbscript):/i.test(value.replace(/[\0- ]/g, ""));

/**
 * What a registration may say, which is what 1.6 let it say.
 *
 * The library has a registration endpoint of its own and it stays off, because
 * it refuses redirects that agents already use: a scheme with no host, a plain
 * http address on a private network, an https one on localhost.
 */
const registrationSchema = z.object({
  redirect_uris: z.array(
    z.string().refine(isSafeRedirect, {
      message: "redirect_uri cannot use a javascript:, data:, or vbscript: scheme",
    }),
  ),
  token_endpoint_auth_method: z.string().optional(),
  grant_types: z
    .array(
      z.enum([
        "authorization_code",
        "implicit",
        "password",
        "client_credentials",
        "refresh_token",
        "urn:ietf:params:oauth:grant-type:jwt-bearer",
        "urn:ietf:params:oauth:grant-type:saml2-bearer",
      ]),
    )
    .optional(),
  response_types: z.array(z.enum(["code", "token"])).optional(),
  client_name: z.string(),
  client_uri: z.string().optional(),
  logo_uri: z.string().optional(),
  scope: z.string().optional(),
  contacts: z.array(z.string()).optional(),
  tos_uri: z.string().optional(),
  policy_uri: z.string().optional(),
  jwks_uri: z.string().optional(),
  jwks: z.record(z.string(), z.any()).optional(),
  metadata: z.record(z.string(), z.any()).optional(),
  software_id: z.string().optional(),
  software_version: z.string().optional(),
  software_statement: z.string().optional(),
});

/**
 * Dynamic client registration, at the address 0.2.2 published.
 *
 * A plugin endpoint rather than a Hono route so the library's own rate limiter
 * counts it, in the same table and by the same rule as it always has.
 */
const registration: BetterAuthPlugin = {
  id: "simple-balance-registration",
  endpoints: {
    registerMcpClient: createAuthEndpoint(
      "/mcp/register",
      { method: "POST", body: registrationSchema },
      async (ctx) => {
        const body = ctx.body;
        const grantTypes = body.grant_types ?? ["authorization_code"];
        const refuse = (error: string, description: string) => {
          throw new APIError("BAD_REQUEST", { error, error_description: description });
        };
        const redirects = grantTypes.some((type) => /^(?:authorization_code|implicit)$/.test(type));
        if (redirects && !body.redirect_uris.length) {
          refuse(
            "invalid_redirect_uri",
            "Redirect URIs are required for authorization_code and implicit grant types",
          );
        }
        const responseTypes = body.response_types ?? ["code"];
        if (grantTypes.includes("authorization_code") && !responseTypes.includes("code")) {
          refuse(
            "invalid_client_metadata",
            "When 'authorization_code' grant type is used, 'code' response type must be included",
          );
        }
        if (grantTypes.includes("implicit") && !responseTypes.includes("token")) {
          refuse(
            "invalid_client_metadata",
            "When 'implicit' grant type is used, 'token' response type must be included",
          );
        }
        const { clientId, issuedAt } = await registerOauthClient({
          name: body.client_name,
          icon: body.logo_uri,
          redirectUris: body.redirect_uris,
        });
        return new Response(
          JSON.stringify({
            client_id: clientId,
            client_id_issued_at: Math.floor(issuedAt.getTime() / 1_000),
            ...body,
            // Whatever was asked for: every client is public, and
            // `boundedRegistration` in `api.ts` says why.
            token_endpoint_auth_method: "none",
            grant_types: grantTypes,
            response_types: responseTypes,
          }),
          {
            status: 201,
            headers: {
              "Content-Type": "application/json",
              "Cache-Control": "no-store",
              Pragma: "no-cache",
            },
          },
        );
      },
    ),
  },
};

export function oauthPlugins(baseUrl: string): BetterAuthPlugin[] {
  return [
    registration,
    withoutTables(
      jwt({
        // The library would otherwise answer every session read with a signed
        // token in a header, for nobody.
        disableSettingJwtHeader: true,
        jwt: { issuer: baseUrl },
        jwks: { keyPairConfig: { alg: "RS256" }, disablePrivateKeyEncryption: true },
        // The key 0.2.2 made and every replica shares, so a token either
        // release signed is good at both.
        adapter: {
          getJwks: getJwtPluginKeys,
          createJwk: () => {
            throw new Error("The MCP signing key is created by src/server/mcp-token.ts");
          },
        },
      }),
      "jwks",
    ),
    withoutTables(
      oauthProvider({
        loginPage: "/sign-in",
        consentPage: "/oauth/consent",
        scopes: OAUTH_SCOPES,
        grantTypes: ["authorization_code", "refresh_token"],
        accessTokenExpiresIn: ACCESS_TOKEN_SECONDS,
        refreshTokenExpiresIn: REFRESH_TOKEN_SECONDS,
        idTokenExpiresIn: ACCESS_TOKEN_SECONDS,
        // A client whose reply was lost asks again with the token it still has.
        // Inside this window it is given the same reply. After it, the library
        // reads a second use as theft and drops every token that client holds
        // for that person, which is what OAuth 2.1 asks of a public client.
        refreshTokenReuseInterval: 30,
        storeClientSecret: "hashed",
        // Longer than the consent screen waits, so the screen's own clock is
        // the one that runs out.
        signedQueryExpiresIn: CONSENT_SECONDS + 60,
        // Registered redirects only, and 0.2.2 registered plain http on a
        // private network. The consent screen names the host.
        allowInsecureRedirectUri: () => true,
        customIdTokenClaims: ({ user, scopes }) => profileClaims(user, scopes),
        // The library's own bounds are per address and a hosted agent has one
        // address for everybody it serves: twenty refreshes a minute is one
        // busy provider. The limit every other auth route has still applies.
        rateLimit: {
          token: false,
          authorize: false,
          introspect: false,
          revoke: false,
          register: false,
          rotateClientKeys: false,
          userinfo: false,
        },
      }),
      "oauthResource",
      "oauthClientResource",
      "oauthClientAssertion",
    ),
  ];
}
