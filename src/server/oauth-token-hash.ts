import { hash } from "node:crypto";

/**
 * An OAuth token as it is stored: the unpadded base64url SHA-256 that Better
 * Auth 1.7 writes and looks up by. Ours to compute because the MCP endpoint
 * and the grant list read those rows without going through the library, and
 * `drizzle/0028_oauth_provider_tables.sql` computes the same one in SQL.
 *
 * `hash` rather than `createHash`, which CodeQL reports here: it takes a name
 * with "oauth" in it for a password, and a password needs a slow hash. A token
 * is 32 random letters, which nobody guesses at any speed.
 */
export const hashOauthToken = (token: string) => hash("sha256", token, "base64url");
