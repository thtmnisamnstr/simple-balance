import { randomBytes } from "node:crypto";
import { and, eq, gt } from "drizzle-orm";
import type { Actor } from "../../shared/domain.js";
import { oauthDb, oauthTransaction } from "../db/oauth-transaction.js";
import { verification } from "../db/schema.js";
import { CONSENT_SECONDS } from "../oauth-limits.js";
import { markClientAuthorized } from "./connected-apps.js";
import { mirrorConsent } from "./oauth-legacy.js";

/**
 * An authorization somebody has not answered yet.
 *
 * Better Auth 1.7 keeps no record of one. It signs the whole request into the
 * consent page's address and takes whatever comes back with the signature
 * intact, which proves that this deployment wrote the link and says nothing
 * about whom it was written for.
 *
 * So the signed request is kept here instead, beside the person it was made
 * for, and the page is given a code that names it, as 0.2.2 did. What the
 * screen shows comes from this record, only that person can read or answer it,
 * and answering takes it, so it is answered once.
 */
type ConsentRequest = {
  consentFor: string;
  clientId: string;
  scopes: string[];
  redirectURI: string;
  /** What the library signed, given back to it whole when the answer is yes or no. */
  signedQuery: string;
};

/** Keep a request for this person to answer, and return the code that names it. */
export async function openConsentRequest(
  actor: Actor,
  request: Omit<ConsentRequest, "consentFor">,
): Promise<string> {
  const code = randomBytes(24).toString("base64url");
  const now = new Date();
  await oauthDb()
    .insert(verification)
    .values({
      id: randomBytes(24).toString("base64url"),
      identifier: code,
      // The owner's id as a JSON string is what `deleteOwnAccount` looks for.
      value: JSON.stringify({ consentFor: actor.userId, ...request } satisfies ConsentRequest),
      expiresAt: new Date(now.getTime() + CONSENT_SECONDS * 1_000),
      createdAt: now,
      updatedAt: now,
    });
  return code;
}

/**
 * A stored value as a consent request, or null. The table holds password
 * resets, account links and a 0.2.2 replica's own pending authorizations too,
 * and a code naming one of those names no request here.
 */
function readRequest(value: string): ConsentRequest | null {
  try {
    const parsed = JSON.parse(value) as Partial<ConsentRequest> | null;
    return parsed &&
      typeof parsed === "object" &&
      typeof parsed.consentFor === "string" &&
      typeof parsed.signedQuery === "string"
      ? (parsed as ConsentRequest)
      : null;
  } catch {
    // A password reset stores a bare id, which is not JSON.
    return null;
  }
}

type Lookup =
  | { status: "pending"; request: ConsentRequest }
  | { status: "not_pending" }
  | { status: "not_yours" };

/** What a code is asking this person to approve. */
export async function readConsentRequest(actor: Actor, code: string): Promise<Lookup> {
  const [row] = await oauthDb()
    .select({ value: verification.value })
    .from(verification)
    .where(and(eq(verification.identifier, code), gt(verification.expiresAt, new Date())))
    .limit(1);
  const request = row ? readRequest(row.value) : null;
  if (!request) return { status: "not_pending" };
  if (request.consentFor !== actor.userId) return { status: "not_yours" };
  return { status: "pending", request };
}

/**
 * Answer a request, for the person it belongs to.
 *
 * `answer` is the library's own consent endpoint, given back what it signed. It
 * takes a signed query and a session and never asks whether the two belong
 * together, so that is decided here, and deleting the record is the claim: of
 * two answers to one screen the second finds nothing pending. All of it is one
 * transaction, so an answer that fails is still there to be given again.
 */
export async function answerConsentRequest(
  actor: Actor,
  code: string,
  accepted: boolean,
  answer: (signedQuery: string) => Promise<Response>,
) {
  return oauthTransaction(async (tx) => {
    const found = await readConsentRequest(actor, code);
    if (found.status !== "pending") return found;
    const [taken] = await tx
      .delete(verification)
      .where(eq(verification.identifier, code))
      .returning({ id: verification.id });
    if (!taken) return { status: "not_pending" as const };
    const { clientId, signedQuery } = found.request;
    const response = await answer(signedQuery);
    // Approved, so this client has been authorized by somebody and is never an
    // abandoned registration again, whatever is revoked later. A denial is not
    // consent and marks nothing.
    if (response.ok && accepted) {
      await markClientAuthorized(tx, clientId);
      await mirrorConsent(tx, actor.userId, clientId);
    }
    return { status: "answered" as const, response };
  });
}
