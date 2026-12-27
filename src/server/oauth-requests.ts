import { ledgerTiers, tiersWithin } from "../shared/agent-access.js";
import { DEFAULT_OAUTH_SCOPE } from "./oauth-limits.js";

/**
 * Turning the requests agents already send into the ones Better Auth 1.7 takes.
 *
 * Its OAuth server listens at other addresses and is stricter than 0.2.2 was
 * about what arrives there. An agent written against 0.2.2 has no reason to
 * change, so what it sends is rebuilt here from the fields this deployment acts
 * on, by name. Anything else is dropped rather than passed along, which is what
 * 0.2.2 did with a field it did not know. Nothing in here touches the database.
 */

const AUTHORIZE = "/api/auth/oauth2/authorize";
const TOKEN = "/api/auth/oauth2/token";
const CONSENT = "/api/auth/oauth2/consent";

/**
 * `resource` is not among them, and it is the one MCP clients do send. This
 * server protects one resource, every token is bound to it when it is wrapped,
 * and naming another changes nothing about it: `warnOfResource` says so. The
 * library given one would issue a JWT of its own, which no row records and so
 * nobody could revoke.
 */
const AUTHORIZE_FIELDS = [
  "response_type",
  "client_id",
  "redirect_uri",
  "scope",
  "state",
  "code_challenge",
  "code_challenge_method",
  "nonce",
] as const;

const TOKEN_FIELDS = [
  "grant_type",
  "code",
  "redirect_uri",
  "client_id",
  "client_secret",
  "code_verifier",
  "refresh_token",
] as const;

export type TokenFields = Partial<Record<(typeof TOKEN_FIELDS)[number], string>>;

/** The parameters of an authorization request that mean something here. */
export function authorizeParameters(url: URL) {
  const kept = new URLSearchParams();
  for (const field of AUTHORIZE_FIELDS) {
    const value = url.searchParams.get(field);
    if (value) kept.set(field, value);
  }
  if (!kept.get("scope")?.trim()) kept.set("scope", DEFAULT_OAUTH_SCOPE);
  // 0.2.2 took this in either case, and the library takes one.
  const method = kept.get("code_challenge_method");
  if (method) kept.set("code_challenge_method", method.toUpperCase());
  return kept;
}

/**
 * The request the library answers for `/api/auth/mcp/authorize`.
 *
 * `prompt=consent` always. Registration is open, so a client that was approved
 * once is still only a name somebody typed, and asking every time is this
 * server's policy rather than the client's choice.
 *
 * Every level under the one asked for is named as well. A client that asks to
 * write asks for `ledger:write` alone, and the library grants nothing that was
 * not in the request, so somebody choosing to let it only read could not be
 * answered. What is granted is always sent back by name, so none of these is
 * given to a client unless it was chosen.
 */
export function authorizeRequest(request: Request, parameters: URLSearchParams) {
  const url = new URL(request.url);
  url.pathname = AUTHORIZE;
  const sent = new URLSearchParams([...parameters, ["prompt", "consent"]]);
  const asked = scopeList(parameters.get("scope") ?? "");
  const implied = tiersWithin(asked).filter((tier) => !asked.includes(tier));
  sent.set("scope", [...asked, ...implied].join(" "));
  url.search = sent.toString();
  const headers = new Headers(request.headers);
  // The library answers a script's fetch with the address in JSON and a
  // browser's navigation with a redirect. An agent opening this in a browser is
  // always the second, whatever its HTTP library claims to accept.
  headers.set("accept", "text/html");
  headers.delete("sec-fetch-mode");
  return new Request(url, { method: "GET", headers });
}

/**
 * A field from a form or a JSON body, where it was sent once and as text. One
 * holding a NUL is no field: PostgreSQL has no such character, so looking the
 * client or the code up by it would be a failure rather than a refusal.
 */
const textField = (value: unknown) =>
  typeof value === "string" && value && !value.includes("\0") ? value : undefined;

function basicCredentials(authorization: string | null) {
  const encoded = /^basic +(\S+)$/i.exec(authorization ?? "")?.[1];
  if (!encoded) return {};
  const [id, ...secret] = Buffer.from(encoded, "base64").toString("utf8").split(":");
  try {
    return {
      client_id: textField(decodeURIComponent(id!)),
      client_secret: textField(decodeURIComponent(secret.join(":"))),
    };
  } catch {
    // A percent sign that starts no escape: not credentials anybody was given.
    return {};
  }
}

async function tokenBody(request: Request) {
  const type = request.headers.get("content-type") ?? "";
  const body: unknown = await (
    type.includes("application/json")
      ? request.clone().json()
      : request
          .clone()
          .text()
          .then((text) => Object.fromEntries(new URLSearchParams(text)))
  )
    // Not a body this route accepts. It reads as empty, and the library refuses it.
    .catch(() => null);
  return body && typeof body === "object" ? (body as Record<string, unknown>) : {};
}

/** The server a token request names, which is not a field the exchange is given. */
export async function tokenResource(request: Request) {
  const { resource } = await tokenBody(request);
  const named = textField(resource);
  return named ? [named] : [];
}

/** What a token request says, from a form, a JSON body, or a Basic header. */
export async function tokenFields(request: Request): Promise<TokenFields> {
  const sent = await tokenBody(request);
  const fields: TokenFields = {};
  for (const field of TOKEN_FIELDS) {
    const value = textField(sent[field]);
    if (value) fields[field] = value;
  }
  return { ...basicCredentials(request.headers.get("authorization")), ...fields };
}

/**
 * The request the library answers for `/api/auth/mcp/token`.
 *
 * A form always, because that is all it reads, with the credentials in it. The
 * Authorization header goes: 0.2.2 ignored a stray Bearer one, and the library
 * refuses the request over it. So does a secret from a client that was never
 * given one, for the same reason.
 */
export function tokenRequest(request: Request, fields: TokenFields, holdsSecret: boolean) {
  const url = new URL(request.url);
  url.pathname = TOKEN;
  url.search = "";
  const { client_secret: secret, ...rest } = fields;
  const headers = new Headers(request.headers);
  for (const header of ["authorization", "dpop", "content-length", "cookie"])
    headers.delete(header);
  headers.set("content-type", "application/x-www-form-urlencoded");
  return new Request(url, {
    method: "POST",
    headers,
    body: new URLSearchParams({
      ...rest,
      ...(secret && holdsSecret ? { client_secret: secret } : {}),
    }),
  });
}

/** A space-separated `scope`, as OAuth writes one, in a list. */
export const scopeList = (scope: string) => scope.split(/\s+/).filter(Boolean);

/** The level somebody chose on the consent screen, where the page sent one at all. */
export const chosenTier = (sent: unknown) => ledgerTiers.find((tier) => tier === sent);

/** The request that gives the library somebody's answer, and exactly what it grants. */
export function consentRequest(
  request: Request,
  accept: boolean,
  { signedQuery, scopes }: { signedQuery: string; scopes: readonly string[] },
) {
  const url = new URL(request.url);
  url.pathname = CONSENT;
  url.search = "";
  const headers = new Headers(request.headers);
  headers.delete("content-length");
  headers.set("content-type", "application/json");
  return new Request(url, {
    method: "POST",
    headers,
    body: JSON.stringify({ accept, scope: scopes.join(" "), oauth_query: signedQuery }),
  });
}

/** Where a redirect goes, when it goes to a page of ours rather than to a client. */
export function pagePath(location: string | null, baseUrl: string) {
  if (!location) return null;
  const url = new URL(location, baseUrl);
  return url.origin === new URL(baseUrl).origin ? url.pathname : null;
}
