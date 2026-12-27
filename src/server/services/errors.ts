import { ZodError } from "zod";
import type { ServiceErrorCode, TransportErrorCode, ValidationIssue } from "../../shared/domain.js";

/**
 * A refusal that belongs to the transport rather than to the ledger.
 *
 * Separate from `AppError` because the two enumerations are separate on
 * purpose: `mcp-output-schemas.ts` declares `serviceErrorCodes` alone, since a
 * transport code cannot reach a tool call. A body that is not JSON is the one
 * transport refusal a route raises by throwing rather than by returning, so it
 * needs a class; the rest are `errorResponse` in `http-security.ts`.
 */
export class TransportError extends Error {
  readonly code: TransportErrorCode;
  readonly status: number;

  constructor(code: TransportErrorCode, message: string, status: number) {
    super(message);
    this.name = "TransportError";
    this.code = code;
    this.status = status;
  }
}

/**
 * Narrower than the published `ApiErrorCode` on purpose. The transport half of
 * that union is `TransportError` above, refused before a route reaches a
 * service, so a service raising one would be reporting something it cannot have
 * seen; typing this on the service half lets the compiler say so.
 */
export class AppError extends Error {
  readonly code: ServiceErrorCode;
  readonly status: number;
  readonly details?: unknown;
  /**
   * The same diagnosis, with the move an agent can actually make.
   *
   * `common.md` rules that where two callers need different advice it is the
   * advice that differs and never the diagnosis, so this is not a second error:
   * it is the second half of the same sentence. Only `src/server/mcp.ts` reads
   * it. HTTP keeps rendering `message`, which leaves browser copy under the
   * browser's control and means a throw site that has nothing extra to tell an
   * agent says nothing extra.
   */
  readonly agentMessage?: string;

  constructor(
    code: ServiceErrorCode,
    message: string,
    status: number,
    details?: unknown,
    agentMessage?: string,
  ) {
    super(message);
    this.name = "AppError";
    this.code = code;
    this.status = status;
    this.details = details;
    this.agentMessage = agentMessage;
  }
}

/**
 * `agentMessage` widens this constructor as it widens `conflict` below, and for
 * the half of the reason that differs. "Not found" is read the same way by a
 * person and a program, so the diagnosis stays one sentence; what a bulk call
 * advises does not. "Reload the list" is a person's move, and an agent has no
 * list on screen — it is told which call reads the ids again, and which ids
 * missed, which the refusal carries in its details.
 */
export const notFound = (message: string, details?: unknown, agentMessage?: string) =>
  new AppError("NOT_FOUND", message, 404, details, agentMessage);

/**
 * `agentMessage` is optional and widens this constructor rather than adding a
 * sixth: the five-constructor rule in `docs/standards/code/errors.md` 2 is about
 * how a service raises a refusal, not about how many arguments the refusal
 * carries. The account limit is the first caller to need it, because the move
 * that works — upgrading a plan — is one only a person signed into a browser
 * can make, so the sentence an agent should hear is not the sentence a person
 * should read.
 */
export const conflict = (message: string, details?: unknown, agentMessage?: string) =>
  new AppError("CONFLICT", message, 409, details, agentMessage);

/**
 * Whether this throw site carried the number the agent sentence would name.
 *
 * Thirteen of the fifty-three `staleVersion` sites throw with no details at
 * all, and pointing an agent at `details.currentVersion` when nothing is there
 * is the "a refusal offers the move that works" rule failing one level down —
 * the same fault as telling an agent to refresh, one field deeper.
 */
const carries = (details: unknown, key: string) =>
  typeof details === "object" && details !== null && key in details;

/**
 * The same fault twice over, and the second one has no version to offer.
 *
 * A mass change describes its set with a count and a fingerprint rather than
 * with a version, so when the set has moved underneath it there is nothing to
 * "retry with the version it reports": the move that works is previewing the
 * selection again, which is what issues the next count and fingerprint. Both
 * messages said to read the row again, which is advice a caller cannot take on
 * a refusal that is not about a row.
 *
 * The code stays `STALE_VERSION` either way. It is the same event and a client
 * keying on the code has been seeing it since 0.1.4; only the sentence changes.
 */
export const staleVersion = (details?: unknown) =>
  new AppError(
    "STALE_VERSION",
    carries(details, "currentFingerprint")
      ? "The rows this was about have changed. Preview the selection again and retry with the count and fingerprint it returns."
      : carries(details, "proposalId")
        ? "What this proposal would change has changed since it was made, so nothing was written. Discard it, and ask for it again if you still want it."
        : "This changed while you were editing it. Reload to see the current version.",
    409,
    details,
    carries(details, "currentFingerprint")
      ? "The selected set has changed since it was previewed. Preview the selection again and send the count and fingerprint it returns."
      : carries(details, "proposalId")
        ? "What this proposal would change has changed since it was made, so nothing was written. Discard it, read the records again, and propose the change from what they say now if it is still wanted."
        : carries(details, "currentVersion")
          ? "This changed since you read it. Read it again and retry with the version in details.currentVersion."
          : "This changed since you read it. Read it again and retry with the version it reports.",
  );

/**
 * `agentMessage` is here as it is on `conflict`: what is in the way of a name can
 * be an archived record, which a person brings back on a page and an agent with
 * a call.
 */
export const duplicate = (message: string, details?: unknown, agentMessage?: string) =>
  new AppError("DUPLICATE", message, 409, details, agentMessage);

/**
 * What a person or an agent is told when the server failed and nothing about
 * the request can say why. It says what happened and the one move left,
 * because errors.md 3.1 refuses "an unexpected error occurred": three words of
 * apology-shaped noise and no information. The cause goes to the log, never
 * here.
 */
export const INTERNAL_ERROR_MESSAGE =
  "This could not be finished because of a problem on the server. Try again, and if it keeps happening, tell whoever runs this server.";

/**
 * `agentMessage` is here for the same reason `conflict` carries one, and for a
 * refusal that needs it more: a frozen account arrives under the code that
 * means "fix the arguments", and no argument an agent can change gets past it.
 * The browser sentence offers making the account active or upgrading a plan,
 * and a token handed to a program can do neither on its own.
 */
export const validationError = (message: string, details?: unknown, agentMessage?: string) =>
  new AppError("VALIDATION_ERROR", message, 422, details, agentMessage);

/**
 * A refusal a service raised, said again about something larger than the call
 * that raised it: both sentences retold the same way, the code and the status
 * kept, and the details the caller's.
 *
 * A move writes a whole part's transactions through the services, and a
 * service turning one down can only say what is wrong with its draft, which
 * nobody can find; the move knows the transaction by its type, amount, day and
 * payee. It names no situation of its own — a 422 stays a 422 and a 409 a 409
 * — so it is not a sixth constructor, and it lives here because the agent's
 * sentence is read nowhere but here and in the MCP transport.
 */
export function retold(
  error: AppError,
  retell: (sentence: string) => string,
  details: unknown,
): AppError {
  return new AppError(
    error.code,
    retell(error.message),
    error.status,
    details,
    error.agentMessage === undefined ? undefined : retell(error.agentMessage),
  );
}

const nestedTooDeeply = () =>
  validationError(
    "Something in this request is nested too deeply to be stored. Send it with fewer levels.",
  );

const outOfStack = (error: unknown): error is RangeError =>
  error instanceof RangeError && /call stack/i.test(error.message);

/**
 * Walks something a request sent, one call a level, and says so when there are
 * more levels than calls.
 */
export function walkingWhatWasSent<T>(walk: () => T): T {
  try {
    return walk();
  } catch (error) {
    throw outOfStack(error) ? nestedTooDeeply() : error;
  }
}

/**
 * What a failed write says about the request rather than about the server.
 *
 * PostgreSQL has no NUL in its text and no half of a character in its JSON. A
 * string holding either passes every check here and is refused at the far end,
 * a NUL with 22021 as a parameter and 22P05 inside JSON. Neither has it a year
 * before the first, which a report on the first year's opening month asks for,
 * nor room for JSON nested tens of thousands deep. Each would be the server's
 * failure to anybody watching, and anyone at all can send one.
 *
 * Node 22 and 24 run out of room for that JSON before the database is asked,
 * while Drizzle writes it out as a parameter, and Node 26 never does. Only an
 * overflow inside `JSON.stringify` is read as one: that calls itself for data
 * and for nothing else, and an overflow anywhere else is a loop of ours.
 */
export function asRefusal(error: unknown): unknown {
  for (let each = error; each; each = (each as { cause?: unknown }).cause) {
    if (outOfStack(each) && /^\s*at JSON\.stringify\b/.test(each.stack?.split("\n")[1] ?? "")) {
      return nestedTooDeeply();
    }
    const { code, detail } = each as { code?: unknown; detail?: unknown };
    if (code === "22021" || code === "22P05") {
      return validationError(
        "Something in this request holds a NUL character, which cannot be stored. Take it out and try again.",
      );
    }
    if (code === "22P02" && /surrogate/.test(String(detail))) {
      return validationError(
        "Something in this request holds half of an emoji, which cannot be stored. Take it out and try again.",
      );
    }
    if (code === "22008") {
      return validationError(
        "A date in this request, or a period it falls in, is outside the years 0001 to 9999. Choose another date.",
      );
    }
    if (code === "54001") return nestedTooDeeply();
  }
  return error;
}

/**
 * What to say about a field a draft left out, by the name it has in every
 * draft shape.
 *
 * Zod words a missing field "Invalid input: expected string, received
 * undefined", which is a sentence about its own types, and the staged queue
 * showed it under a row an agent had proposed without an account. A staged row
 * is the one place a person meets an incomplete draft — every form here marks
 * these fields required — so this is the queue's vocabulary rather than a
 * second error system: a name not listed keeps Zod's wording.
 */
const MISSING_FIELD: Record<string, string> = {
  type: "Choose deposit, withdrawal or transfer",
  date: "Enter the date",
  payee: "Enter a payee",
  // `common.md`'s worked sentence for an empty amount, for all three: the
  // field beside the message already says which amount it is.
  amount: "Enter an amount",
  sourceAmount: "Enter an amount",
  destinationAmount: "Enter an amount",
  fromAccountId: "Choose the account the money comes from",
  toAccountId: "Choose the account the money goes to",
};

/**
 * Missing rather than wrong, which Zod 4 does not record: an issue carries no
 * input unless the parse asked for it, so the caller hands the input over and
 * the path is walked to see whether anything is there.
 */
function missingFieldMessage(issue: ZodError["issues"][number], input: unknown) {
  // The second is a draft with no type, which is what its fields are chosen by.
  if (issue.code !== "invalid_type" && issue.code !== "invalid_union") return undefined;
  let value = input;
  for (const key of issue.path) {
    if (value === null || typeof value !== "object") return undefined;
    value = (value as Record<PropertyKey, unknown>)[key];
  }
  const leaf = issue.path.at(-1);
  return value === undefined && typeof leaf === "string" ? MISSING_FIELD[leaf] : undefined;
}

export function zodIssues(error: ZodError, input?: unknown): ValidationIssue[] {
  return error.issues.map((issue) => ({
    field: issue.path.join(".") || "draft",
    message: (input === undefined ? undefined : missingFieldMessage(issue, input)) ?? issue.message,
  }));
}
