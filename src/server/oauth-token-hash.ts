import { createHash } from "node:crypto";

/**
 * An OAuth token as it is stored: the unpadded base64url SHA-256 that Better
 * Auth 1.7 writes and looks up by. Ours to compute because the MCP endpoint
 * and the grant list read those rows without going through the library, and
 * `drizzle/0028_oauth_provider_tables.sql` computes the same one in SQL.
 */
export const hashOauthToken = (token: string) =>
  createHash("sha256").update(token).digest("base64url");
