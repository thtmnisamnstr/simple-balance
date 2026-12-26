import { randomBytes } from "node:crypto";
import { and, eq, gt } from "drizzle-orm";
import {
  ledgerTiers,
  scopesAt,
  withheldTiers,
  type LedgerTier,
} from "../../shared/agent-access.js";
import type { Actor } from "../../shared/domain.js";
import { getDb, type DbTransaction } from "../db/client.js";
import { oauthDb, oauthTransaction } from "../db/oauth-transaction.js";
import { oauthConsent, verification } from "../db/schema.js";
import { CONSENT_SECONDS } from "../oauth-limits.js";
import { scopeList } from "../oauth-requests.js";
import { hashOauthToken } from "../oauth-token-hash.js";
import type { Executor } from "./helpers.js";
import { deleteWiderGrants, lockGrants, markClientAuthorized } from "./connected-apps.js";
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
  /** What the client asked for, in its own words, whatever it is granted. */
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
 * together, so that is decided here. These transactions run one at a time, so
 * of two answers to one screen the second finds the record gone. It goes only
 * once the library has taken the answer: one it refused, for coming too fast
 * say, is still there to be given again.
 *
 * `tier` is how far into the ledger they chose to let it, which may be less
 * than was asked. Left out it is everything asked, which is what a page from
 * before there was a choice showed them.
 *
 * Where it is given it is the whole of what this agent may do, so whatever it
 * already holds beyond that goes: a token from an earlier approval would
 * otherwise go on doing what the screen just said it may not. That holds where
 * the agent asked for less than it has, too, or it could keep a level by not
 * mentioning it. The page from before says nothing of the kind, and one
 * approved there keeps what it held, as 0.2.2 had it.
 */
export async function answerConsentRequest(
  actor: Actor,
  code: string,
  accepted: boolean,
  tier: LedgerTier | undefined,
  answer: (granted: { signedQuery: string; scopes: string[] }) => Promise<Response>,
) {
  return oauthTransaction(actor.userId, async (tx) => {
    const found = await readConsentRequest(actor, code);
    if (found.status !== "pending") return found;
    const { clientId, signedQuery, scopes: asked } = found.request;
    const scopes = tier ? scopesAt(asked, tier) : asked;
    const limits = accepted && tier !== undefined && withheldTiers(ledgerTiers, scopes).length > 0;
    // Before the library writes anything, as `oauth-legacy.ts` says why.
    if (limits) await lockGrants(tx, actor.userId, clientId);
    const itsApproval = and(
      eq(oauthConsent.userId, actor.userId),
      eq(oauthConsent.clientId, clientId),
    );
    const [before] = await tx
      .select({ asked: oauthConsent.requestedScopes })
      .from(oauthConsent)
      .where(itsApproval)
      .limit(1);
    const response = await answer({ signedQuery, scopes });
    if (!response.ok) return { status: "answered" as const, response };
    await tx.delete(verification).where(eq(verification.identifier, code));
    // Approved, so this client has been authorized by somebody and is never an
    // abandoned registration again, whatever is revoked later. A denial is not
    // consent and marks nothing.
    if (accepted) {
      // Kept beside what was granted so that `whoami` can say which level a
      // person held back, which is not the same as one the agent never asked
      // for. With what it asked before, because a client that comes back for
      // one level names that one, and was still told no about the rest.
      await tx
        .update(oauthConsent)
        .set({ requestedScopes: [...new Set([...(before?.asked ?? []), ...asked])] })
        .where(itsApproval);
      if (limits) await deleteWiderGrants(tx, actor.userId, clientId, scopes);
      await markClientAuthorized(tx, clientId);
      await mirrorConsent(tx, actor.userId, clientId);
    }
    return { status: "answered" as const, response };
  });
}

/** Whose a code is, what it was issued to, and what it would buy. */
export async function readPendingCode(code: string, db: Executor = getDb()) {
  const [pending] = await db
    .select({ value: verification.value })
    .from(verification)
    .where(eq(verification.identifier, hashOauthToken(code)))
    .limit(1);
  if (!pending) return null;
  const { userId, query } = JSON.parse(pending.value) as {
    userId?: string;
    query?: { client_id?: string; scope?: string };
  };
  return {
    userId: userId ?? null,
    clientId: query?.client_id ?? null,
    scopes: scopeList(query?.scope ?? ""),
  };
}

/**
 * Whether the approval a code came from still allows what the code would buy.
 *
 * A code is good for ten minutes and carries its own scopes, and the library
 * asks nothing of the approval when one is traded. So a person who approved an
 * agent, thought better of it and revoked it, or let it in again to do less,
 * would find it holding all of the first answer once it traded that code. One
 * that is not here to read is the library's to refuse, because a code used
 * twice has to cost its client what it bought.
 */
export async function codeStillApproved(tx: DbTransaction, code: string): Promise<boolean> {
  const pending = await readPendingCode(code, tx);
  if (!pending) return true;
  const { userId, clientId, scopes } = pending;
  if (!userId || !clientId) return false;
  const [approval] = await tx
    .select({ scopes: oauthConsent.scopes })
    .from(oauthConsent)
    .where(and(eq(oauthConsent.userId, userId), eq(oauthConsent.clientId, clientId)))
    .limit(1);
  return !!approval && !withheldTiers(scopes, approval.scopes).length;
}
