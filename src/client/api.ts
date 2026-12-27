import {
  createProgressDecoder,
  PROGRESS_MEDIA_TYPE,
  type ProgressEvent,
  type ProgressFrame,
} from "../shared/progress.js";
import type { MonthStarts } from "../shared/periods.js";
import type {
  CsvAccountsPreview,
  CsvLayoutPreview,
  CsvPreview as SharedCsvPreview,
} from "../shared/csv.js";
import type {
  ActorSource,
  BillingInterval,
  Entitlement,
  Plan,
  UserAccountType,
  CategoryKind,
  PaginatedPage,
  Page,
  PlanChangeInvoice,
  PostingAdjustment,
  RecurrenceFrequencyName,
  RecurrenceSchedule,
  RecurrenceShape,
  FlowReportName,
  ReportBucket,
  ReportName,
  SavedFilterFields,
  SavedFilterPage,
  AuthMode,
  BudgetPeriodState,
  BudgetPeriodUnit,
  BudgetSubjectKind,
  StagedDraft,
  StagedStatus,
  TransactionTemplateDraft,
  TransactionType,
  ValidationIssue,
  ReportAccumulation,
  BudgetGroupPolicy,
  BudgetAmountRule,
  ForecastBasis,
  ImportBatchKind,
} from "../shared/domain.js";
import type { AgreedBalance, EntryCountedIn } from "../shared/reconciliation.js";

export class ApiClientError extends Error {
  code: string;
  details?: unknown;
  /**
   * Every sentence the refusal carried, in server order, one entry per failing
   * field rather than one per distinct sentence, with `message` as the first.
   * Anything rendering a single message is unaffected; anything rendering a
   * summary gets the whole set.
   */
  messages: string[];
  /**
   * The same sentences with the field each is about, as a dotted path in the
   * request body (`draft.payee`, `name`). Kept beside `messages` rather than
   * instead of it so a `Field` can show its own sentence inline and the
   * summary can link to that field — GOV.UK's contract, which needed the path
   * this used to drop once it had deduplicated on it.
   */
  issues: { path: string; message: string }[];
  /** What it was answered with, or nothing where no answer came or it came in a stream. */
  status?: number;

  constructor(
    code: string,
    message: string,
    details?: unknown,
    messages?: string[],
    issues: { path: string; message: string }[] = [],
    status?: number,
  ) {
    super(message);
    this.code = code;
    this.details = details;
    this.messages = messages?.length ? messages : [message];
    this.issues = issues;
    this.status = status;
  }
}

/**
 * A request that got no answer, or none that can be read. Client-side,
 * deliberately, like `STREAM_TRUNCATED`: nothing on the wire names these.
 *
 * The browser says "Failed to fetch" for the first and "Unexpected token '<'"
 * for the last, and neither says what a person wants to know, which is whether
 * what they were saving was saved. Nobody knows, so a write says that.
 */
const NO_ANSWER = "HTTP_NO_ANSWER";
const TIMED_OUT = "HTTP_TIMED_OUT";
const UNREADABLE = "HTTP_UNREADABLE";

const writes = (init?: RequestInit) => (init?.method ?? "GET").toUpperCase() !== "GET";

function noAnswer(cause: unknown, init?: RequestInit) {
  const name = (cause as { name?: string } | null)?.name;
  // Ours: a read called off because something newer replaced it.
  if (name === "AbortError") return cause;
  if (name === "TimeoutError") return tookTooLong(init);
  return new ApiClientError(
    NO_ANSWER,
    writes(init)
      ? "The server could not be reached, so this may not have been saved. Check your connection and try again."
      : "The server could not be reached. Check your connection and try again.",
  );
}

const tookTooLong = (init?: RequestInit, status?: number) =>
  new ApiClientError(
    TIMED_OUT,
    writes(init)
      ? "The server took too long to answer, so this may or may not have been saved. Check whether it was before you try again."
      : "The server took too long to answer. Try again in a moment.",
    undefined,
    undefined,
    undefined,
    status,
  );

const ask = (path: string, init: RequestInit) =>
  fetch(path, init).catch((cause: unknown) => {
    throw noAnswer(cause, init);
  });

/** For the few requests something else sends: the same sentence when none came back. */
export const answered = <T>(asked: Promise<T>): Promise<T> =>
  asked.catch((cause: unknown) => {
    throw noAnswer(cause);
  });

/** The body of an answer that says it went well. */
async function read<T>(response: Response, init?: RequestInit): Promise<T> {
  try {
    return (await response.json()) as T;
  } catch {
    throw new ApiClientError(
      UNREADABLE,
      writes(init)
        ? "The server's answer could not be read, so this may or may not have been saved. Reload the page to see whether it was."
        : "The server's answer could not be read. Reload the page, and if it keeps happening, tell whoever runs this server.",
    );
  }
}

/** Every status a proxy gives for a server that had not answered in time. */
const TIMEOUT_STATUSES = new Set([408, 504, 522, 524]);

/**
 * What an answer that is not a success says. Every refusal of this server's
 * comes in the envelope, so one without it is from something in front of the
 * server, whose status text is a phrase like "Bad Gateway" or, over HTTP/2,
 * nothing at all.
 */
async function refused(response: Response, init?: RequestInit): Promise<ApiClientError> {
  const payload: unknown = await response.json().catch(() => null);
  const { status } = response;
  if (TIMEOUT_STATUSES.has(status) && !hasEnvelope(payload)) return tookTooLong(init, status);
  return refusalFrom(
    payload,
    status >= 500
      ? writes(init)
        ? `The server is not answering (error ${status}), so this may not have been saved. Try again in a moment, and if it keeps happening, tell whoever runs this server.`
        : `The server is not answering (error ${status}). Try again in a moment, and if it keeps happening, tell whoever runs this server.`
      : `The server refused this (error ${status}) and did not say why. Reload the page, and if it keeps happening, tell whoever runs this server.`,
    status,
  );
}

/**
 * What a sign-in endpoint refused with, whichever shape it came in.
 *
 * The auth library's client hands over the body it was answered with. Its own
 * refusals have a flat `message` there; the origin guard, the body cap and a
 * database that is down answer with the envelope alone, one level down.
 */
export function refusalSentence(said: unknown, otherwise: string): string {
  const { error, message } = (said ?? {}) as { error?: { message?: string }; message?: string };
  return error?.message || message || otherwise;
}

export async function api<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await ask(path, {
    credentials: "include",
    ...init,
    headers: {
      ...(init?.body ? { "Content-Type": "application/json" } : {}),
      ...init?.headers,
    },
  });
  if (!response.ok) throw await refused(response, init);
  return read<T>(response, init);
}

/**
 * A file the server writes, saved the way a link would save it, except that a
 * refusal is read as one.
 *
 * The export was a plain link, so a refusal — an export over the row cap, a
 * session that had lapsed — opened the JSON envelope as a page of raw text in
 * place of the app, and the sentence naming the remedy was there only for
 * somebody willing to read braces. Fetched instead, a refusal throws the same
 * `ApiClientError` every other call does and the page shows its sentence. The
 * filename is the server's, from `Content-Disposition`, so the dated name it
 * picks in the person's own timezone survives the detour.
 */
export async function download(path: string, fallbackName = "export.csv"): Promise<void> {
  const response = await ask(path, { credentials: "include" });
  if (!response.ok) throw await refused(response);
  const named = /filename="([^"]+)"/.exec(response.headers.get("Content-Disposition") ?? "");
  const url = URL.createObjectURL(await answered(response.blob()));
  const link = document.createElement("a");
  link.href = url;
  link.download = named?.[1] ?? fallbackName;
  link.click();
  URL.revokeObjectURL(url);
}

/**
 * One refusal envelope, read the same way wherever it arrives.
 *
 * A streamed reply cannot use a status code — its 200 went out with the first
 * frame — so the same object shows up in a terminal `error` frame instead. It
 * is read here rather than twice, because everything below is hard-won and a
 * second copy would be the copy that stops being updated.
 */
const hasEnvelope = (payload: unknown) =>
  typeof (payload as { error?: { message?: unknown } } | null)?.error?.message === "string";

function refusalFrom(payload: unknown, fallbackMessage: string, status?: number): ApiClientError {
  const envelope = payload as { error?: { code?: string; message?: string; details?: unknown } };
  const details = envelope?.error?.details;
  // A Zod refusal arrives as "Request validation failed" with the sentences
  // somebody actually wrote buried in details. Showing the envelope instead
  // of the messages is how "A budget cannot be negative" became
  // "Request validation failed" on screen, and taking only the first of them
  // is how a refusal naming three bad fields showed one, leaving the second to
  // be found by fixing the first and pressing the button again.
  //
  // Discriminated on `path`, not on `message`. A Zod issue always carries a
  // path; an AppError that happens to hand over an array of its own does not.
  // The CSV import passes Papa's parser errors — `{ type, code, message, row }`
  // — so reading those as field messages is how the sentence somebody wrote,
  // "CSV contains malformed quoted data", showed up on screen as Papa's
  // "Quoted field unterminated". Guarding on the path lets that one fall
  // through to the envelope, which is the sentence worth reading.
  const issues = Array.isArray(details)
    ? details.filter(
        (entry: unknown): entry is { path: unknown[]; message: string } =>
          typeof (entry as { message?: unknown })?.message === "string" &&
          Array.isArray((entry as { path?: unknown })?.path),
      )
    : [];
  // Deduplicated on the (path, sentence) pair rather than the sentence, because
  // Zod gives identical wording to different fields: two blank fields are two
  // "Invalid input: expected string, received undefined", and three split legs
  // left at zero are three "Amount must be greater than zero". Collapsing by
  // wording would say one amount is wrong when three are, which is the case a
  // summary exists for. Only an exact repeat — the same path refused twice, by
  // a regex and then a refinement — is dropped.
  const seen = new Set<string>();
  const kept: { path: string; message: string }[] = [];
  for (const issue of issues) {
    const path = issue.path.join(".");
    const key = `${path} ${issue.message}`;
    if (seen.has(key)) continue;
    seen.add(key);
    kept.push({ path, message: issue.message });
  }
  // A service names the field its refusal is about as `field`, where a schema
  // gives a path for each of several.
  const field = (details as { field?: unknown } | null | undefined)?.field;
  if (typeof field === "string" && envelope.error?.message) {
    kept.push({ path: field, message: envelope.error.message });
  }
  const messages = kept.map((issue) => issue.message);
  return new ApiClientError(
    envelope?.error?.code ?? (status === undefined ? "HTTP_ERROR" : `HTTP_${status}`),
    messages[0] ?? envelope?.error?.message ?? fallbackMessage,
    details,
    messages,
    kept,
    status,
  );
}

/**
 * Every sentence a failure carried, for the one component that renders them all.
 *
 * An `ApiClientError` kept the whole set; anything else has one sentence and no
 * `details` to have carried more.
 */
const errorMessages = (error: unknown): string[] =>
  error instanceof ApiClientError ? error.messages : error instanceof Error ? [error.message] : [];

/**
 * Every sentence with the field it is about, or with no field where the failure
 * named none — a network error, a duplicate-name conflict, anything that is not
 * a Zod issue. One entry per sentence, in the order `errorMessages` gives.
 */
export const errorIssues = (error: unknown): { path: string | null; message: string }[] =>
  error instanceof ApiClientError && error.issues.length
    ? error.issues
    : errorMessages(error).map((message) => ({ path: null, message }));

/**
 * A stream that stopped without saying how it went. Client-side, deliberately:
 * nothing on the wire names it, so the published enumeration is untouched.
 */
const STREAM_TRUNCATED = "HTTP_STREAM_TRUNCATED";

/**
 * Whether a bulk write stopped with some of it written, which it says by
 * counting what is in. Its own sentence says how to finish.
 */
export const wroteInPart = (error: unknown): boolean =>
  error instanceof ApiClientError &&
  typeof (error.details as { written?: unknown } | undefined)?.written === "number";

export const namesMissingTag = (error: unknown): boolean =>
  error instanceof ApiClientError &&
  Array.isArray((error.details as { tagIds?: unknown } | undefined)?.tagIds);

/**
 * Whether it wrote all it could and named the rows it left, so that sending the
 * same selection again would only be told the same.
 */
export const leftRowsOut = (error: unknown): boolean =>
  wroteInPart(error) &&
  Array.isArray(((error as ApiClientError).details as { refused?: unknown }).refused);

/**
 * Whether a failure means the write did not happen.
 *
 * Only true when the server answered and did not count anything written — a
 * refusal has a code and a sentence, and a write refused before its first batch
 * wrote nothing. A connection that died says nothing about the outcome: the
 * transaction is not canceled when a browser goes away, so a commit that
 * vanished on the way back may well be in the books, which is what the retained
 * idempotency key exists for. Telling somebody "nothing was committed" there is
 * a guess, and the wrong one more often than not.
 */
export const writeDidNotHappen = (error: unknown) =>
  error instanceof ApiClientError && !outcomeUnknown(error) && !wroteInPart(error);

/**
 * Whether a write may be in the books although no answer said so: the
 * connection went, or what answered was not this server.
 */
export const outcomeUnknown = (error: unknown): boolean =>
  error instanceof ApiClientError &&
  ([STREAM_TRUNCATED, NO_ANSWER, TIMED_OUT, UNREADABLE].includes(error.code) ||
    error.code.startsWith("HTTP_5"));

/** Whether the record had moved on since this page read it. */
export const changedSinceRead = (error: unknown): boolean =>
  error instanceof ApiClientError && error.code === "STALE_VERSION";

/** Whether nobody is signed in anymore, which every request says once one does. */
export const signedOut = (error: unknown): boolean =>
  error instanceof ApiClientError && error.code === "UNAUTHORIZED";

/**
 * Whether asking again could be answered differently. A request the server
 * looked at and refused gets the same refusal, so a missing account said
 * "Loading" for a second longer than the server took to say it was missing.
 */
export const worthAskingAgain = (error: unknown): boolean =>
  !(error instanceof ApiClientError && error.status !== undefined && error.status < 500) ||
  error.code === TIMED_OUT;

export const json = (value: unknown): RequestInit => ({
  method: "POST",
  body: JSON.stringify(value),
});

/**
 * The same call, watched rather than waited on.
 *
 * Some routes will report their own progress if asked, on the response that is
 * doing the work (`src/shared/progress.ts` says why nowhere else). Asking
 * costs a request header and nothing else: the request body, the work and the
 * final payload are identical either way.
 *
 * Falls back to reading the reply as JSON whenever it did not arrive as frames.
 * That is not defensive habit: it is what keeps an older deployment, a proxy
 * that rewrote the content type, and every test that stubs `fetch` with a plain
 * response all working through this function rather than only through the other
 * one.
 */
export async function apiStreamed<T>(
  path: string,
  init: RequestInit,
  onProgress: (event: ProgressEvent) => void,
): Promise<T> {
  const response = await ask(path, {
    credentials: "include",
    ...init,
    headers: {
      ...(init.body ? { "Content-Type": "application/json" } : {}),
      Accept: PROGRESS_MEDIA_TYPE,
      ...init.headers,
    },
  });
  const framed = (response.headers.get("Content-Type") ?? "").includes(PROGRESS_MEDIA_TYPE);
  if (!response.ok || !framed || !response.body) {
    if (!response.ok) throw await refused(response, init);
    if (response.status === 204) return undefined as T;
    return read<T>(response, init);
  }

  // `getReader`, not `for await`. Asynchronous iteration over a body is newer
  // than the browsers this is built for, and the reader loop is what the server
  // reads its own request bodies with.
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  const frames = createProgressDecoder();
  let terminal: ProgressFrame | null = null;
  for (;;) {
    const { done, value } = await reader.read().catch((cause: unknown) => {
      throw noAnswer(cause, init);
    });
    // `stream: true` keeps a multi-byte character split across two chunks
    // whole. A payee named in any alphabet but this one would otherwise arrive
    // as a replacement character on exactly the frames a person is watching.
    for (const frame of frames(decoder.decode(value, { stream: !done }))) {
      if (frame.type === "progress") onProgress(frame.event);
      else terminal = frame;
    }
    if (done) break;
  }
  if (!terminal) {
    // Ambiguous by nature, and the sentence has to be: the connection went away
    // before the outcome arrived, and the work may well have finished anyway.
    // Saying it failed would be a guess, and the wrong one more often than not.
    throw new ApiClientError(
      STREAM_TRUNCATED,
      "The connection ended before this reported back. Reload to see whether it completed.",
    );
  }
  if (terminal.type === "error") {
    throw refusalFrom(terminal.error, terminal.error.error.message);
  }
  return terminal.value as T;
}

export type Session = {
  user: { id: string; name: string; email: string; image?: string | null };
  preferences: Preferences;
  auth: UserAuthState;
  /**
   * Optional because the frontend and the server are separate containers in the
   * split deployment, and a rolling update briefly serves this bundle against a
   * server from the release before it. Absent reads as "this deployment sells
   * nothing", which is what every 0.1.x server means by not sending it.
   */
  plan?: PlanSummary;
  /**
   * What to render an ad from, and absent whenever nothing should be rendered.
   *
   * The server decides. A subscriber's session carries no `ads`, so this page
   * has nothing to build a slot from rather than a rule it has to apply
   * correctly — which means the failure mode of every bug in this area is "no
   * ad shown", not "an ad shown to somebody who paid not to see one".
   *
   * Optional for the same reason `plan` is: a rolling update briefly serves
   * this bundle against a server from the release before it, and absent has to
   * read as "no ads" there too.
   */
  ads?: AdPlacement | null;
  /**
   * Whether to show this product's own advertisement for the paid plan.
   *
   * The server decides, on the same rule as `ads` and one more: the plan it
   * offers has to be for sale. Where it is true, `ads` is null, so the two never
   * share a page and nothing here has to choose between them.
   *
   * Optional for the same reason `plan` is, and absent reads as false: a rolling
   * update briefly serves this bundle against a server from the release before
   * it, which never sends the field and never meant a house ad.
   */
  houseAd?: boolean;
};

/** The publisher and slot ids, as the deployment configured them. */
export type AdPlacement = {
  clientId: string;
  bannerSlotId: string;
  footerSlotId?: string;
  consentManaged: boolean;
};

/**
 * What this person's plan allows, and how much of it they have used.
 *
 * `accountsUsed` is null wherever there is no limit to measure against — a
 * deployment selling nothing, or somebody on the paid plan — so a screen that
 * has a number always has a limit to compare it with.
 */
export type PlanSummary = {
  entitlement: Entitlement;
  accountsUsed: number | null;
  /**
   * Whether the one-time choice of accounts in use is open, which `whoami`
   * reports to an agent from this same summary. Read by nothing here: the
   * Accounts page asks `activeChoicePending` itself over the rows it draws,
   * because the panel and its checkboxes render from the account list, and a
   * session refetched apart from that list could answer for a different set
   * of rows for a render. Optional for the reason `plan` is.
   */
  activeChoicePending?: boolean;
};

/** One of the two prices, as the plan tab shows it. */
export type PlanPrice = {
  id: string;
  unitAmount: number | null;
  currency: string;
  /**
   * How often Stripe bills this price, which is what the button says beside
   * the amount. Stripe's word rather than the setting's, so a price configured
   * in the wrong slot cannot be labeled as the one it is not.
   */
  interval: StripeInterval | null;
};

/**
 * What the plan tab reads, in one request.
 *
 * The amounts come from Stripe rather than from this deployment's settings,
 * which hold ids and no figures: an amount copied into configuration is a second
 * place for the price to live and the one that does not get charged. Either may
 * be null when Stripe could not be reached or has no such price, and the tab
 * still renders — somebody whose card expired has to reach the payment form
 * whether or not Stripe can say what a year costs today.
 *
 * Everything the route learned to say after this type was first written is
 * optional: where an owed payment has got to, and how many accounts a plan
 * freezes. The server sends each of them on every load, so the option is not
 * about the server withholding one — it is about which bundle is running. A
 * bundle built from this commit can be served by a container from before the
 * field existed, and reading a missing value as nothing to say — no retry
 * date, nothing frozen — is the only reading that does not crash the tab on
 * the release somebody upgrades through.
 */
export type BillingStatus = {
  /** False where nothing is for sale, and where the prices are known not to fit. */
  selling: boolean;
  /**
   * Whether this deployment serves advertising at all, so the tab can say that
   * the paid plan takes it away. Optional for the reason the later fields are,
   * and absent reads as "says nothing about ads" rather than as "no ads": a
   * bundle running against a container from before the field existed should
   * leave the claim out rather than make the wrong half of it.
   */
  advertises?: boolean;
  publishableKey: string;
  prices: {
    monthly: PlanPrice | null;
    yearly: PlanPrice | null;
  };
  entitlement: Entitlement;
  accountsUsed: number | null;
  /** Live accounts frozen now; absent or null where no limit is in force. */
  accountsFrozen?: number | null;
  /** Every live account wherever a plan is sold, the paid plan included. */
  accountsLive?: number | null;
  /** The one-time choice of which accounts stay usable is still open. */
  activeChoicePending?: boolean;
  /**
   * How many live accounts would be frozen if the paid plan ended now — the
   * shared `frozenAccountIds` under the entitlement somebody has once it does,
   * an operator's grant still in force then included — and 0 where nothing
   * would be. The server's answer rather than live minus the free limit: the
   * rule keeps the accounts marked in use, so somebody who chose three of five
   * before upgrading gets the same two frozen again, and one who then archived
   * one of the three gets two frozen and not one.
   */
  accountsFrozenOnFree?: number | null;
  /** Whether that ending would leave the one-time choice open (`activeChoicePending`). */
  activeChoicePendingOnFree?: boolean;
  subscription: {
    status: string;
    interval: BillingInterval | null;
    currentPeriodEnd: string | null;
    cancelAtPeriodEnd: boolean;
    pastDueSince: string | null;
    scheduledInterval: BillingInterval | null;
    scheduledAt: string | null;
    /**
     * Money is owed and the server would take it now, so the tab offers the
     * button only where pressing it is accepted. The server works it out,
     * because whether paying is a sale depends on the status as well as on
     * whether anything is for sale.
     */
    payable: boolean;
    /** Stripe's sentence for the last failed attempt at what is owed. */
    lastPaymentError?: string | null;
    /** The bank wants what is owed confirmed with 3-D Secure, which Stripe never retries. */
    awaitingAuthentication?: boolean;
    /** When Stripe next tries what is owed by itself; null where it will not. */
    nextRetryAt?: string | null;
    /** When an unfinished first payment lapses, with nothing charged. */
    expiresAt?: string | null;
    /**
     * The day the plan stops, where one is set, and null where none is.
     *
     * Not the same fact as `cancelAtPeriodEnd`, which means "it stops on the
     * day `currentPeriodEnd` names" and is false for a cancellation an
     * operator dated further out — that period really does renew. Read off
     * the flag alone a further-out one did not exist here at all, so the
     * interval buttons stayed live on a plan Stripe was about to stop. Ask
     * `cancellationPending` for whether one is pending; the status line goes
     * on asking the flag, because its date is the only one printable as an
     * ending.
     */
    cancelAt?: string | null;
  } | null;
  /**
   * `plan` is the wire value; `PLAN_LABELS` is the word a person reads. The
   * browser has that table, so it draws the word from there and has no use for
   * `planLabel`, which `whoami` sends to an agent because an agent does not.
   */
  override: { plan: Plan; expiresAt: string | null } | null;
};

export type SubscriptionResult = {
  /**
   * `subscriptionId` is Stripe's id for the subscription. The browser never
   * renders it and never sends it back: every later call names the signed-in
   * person's own subscription from the session, so an id on the page would be
   * an identifier nobody can use and one more thing to get wrong.
   */
  subscriptionId: string;
  clientSecret: string | null;
  status: string;
  /**
   * What the press raised to pay now, where it changed the interval on the
   * spot, and null where it changed no interval.
   *
   * Optional for the two reasons `CardConfirmation.invoice` is: the container
   * serving this bundle may be from before the field existed, and a replay of
   * an idempotency key stored before it hands back what was stored. Absent is
   * "nothing to say", which is the only reading that does not put "the
   * difference was charged to your payment method" in front of somebody whose
   * payment method was never touched.
   */
  changeInvoice?: PlanChangeInvoice | null;
};

export type { AuthMode };

export type AuthPublicOptions = {
  mode: AuthMode;
  localEnabled: boolean;
  googleEnabled: boolean;
  localRegistrationOpen: boolean;
  awaitingFirstAccount: boolean;
  setupTokenRequired: boolean;
  /** The claim path would accept a code, so the form offers the field. */
  setupTokenOffered: boolean;
  passwordResetAvailable: boolean;
  /** Whether this deployment can send mail at all, so reminders can arrive. */
  notificationsAvailable: boolean;
  /** Whether this deployment sells a plan, and whether it serves ads. */
  billingAvailable: boolean;
  /**
   * Read by the sign-in screen, which says so where there is none, and never by
   * a slot. Whether a slot renders is decided by whether the session carried an
   * `AdPlacement` at all, and `ads.tsx` argues at length why a second gate
   * written there would be the wrong shape: it would have to be the right way
   * round AND wait for an entitlement that lands after first paint.
   */
  adsAvailable: boolean;
  /**
   * The deployment's own documents, each absent where the operator has not
   * configured it. Linked from the sign-in screen, the sidebar and the plan tab.
   */
  privacyPolicyUrl?: string;
  termsOfUseUrl?: string;
  emailVerificationRequired: boolean;
  minimumPasswordLength: number;
};

export type UserAuthState = {
  mode: AuthMode;
  localEnabled: boolean;
  googleEnabled: boolean;
  localPasswordConfigured: boolean;
  googleLinked: boolean;
};

import type {
  Theme,
  EntryType,
  DuplicateSideKind,
  BudgetGroupLimitSource,
  BudgetLimitSource,
  StripeInterval,
  SuggestedCategory,
  InterestCompounding,
  LoanDifference,
  LoanEndingStatus,
} from "../shared/domain.js";
export type { Theme } from "../shared/domain.js";

export type Preferences = {
  /**
   * Never rendered and never sent. The id is the session's — a write that
   * accepted one from the browser would be the thing `AGENTS.md` forbids
   * outright — so `userId` is here only because the preferences row carries it.
   */
  userId: string;
  timezone: string;
  defaultCurrency: string;
  /**
   * `system` is a standing instruction rather than a value: it follows the
   * machine, including when the machine changes at sunset. It is what everybody
   * has until they say otherwise, which is why nothing detects a theme and
   * stores the answer.
   */
  theme: Theme;
  /** Whether waiting rows with no category are offered one. */
  suggestCategories: boolean;
  /**
   * The day this person's months start on, once everything they chose has
   * begun, and the month each choice counts from. Both left out by a server
   * from before there was a choice, where every month starts on the 1st.
   */
  monthStartDay?: number;
  monthStarts?: MonthStarts;
  /** Whether the starter categories have been taken or turned down. */
  starterCategoriesAnswered: boolean;
  /** False until somebody has actually picked these, rather than been given them. */
  chosen: boolean;
};

export type Account = {
  id: string;
  name: string;
  type: UserAccountType;
  currency: string;
  openingDate: string;
  openingBalance: string;
  institution?: string | null;
  notes?: string | null;
  archivedAt?: string | null;
  /** Whether the budget's "left to assign" figure counts this account. */
  inBudget?: boolean;
  /** What a lender says a loan costs. Sent for a loan alone, and by no 0.2.2 server. */
  interestRate?: string | null;
  loanPayment?: string | null;
  loanPaymentExtras?: string | null;
  interestCompounding?: InterestCompounding;
  /**
   * Whether this account refuses every change right now.
   *
   * The server's answer, not the stored choice: it combines the choice with
   * the plan, and a page that re-derived it would be a second copy of the rule
   * in `frozenAccountIds`. Optional because a rolling update briefly serves a
   * new bundle against an old server, and absent reads as "nothing is frozen"
   * — which is what every 0.1.x server means by not sending it.
   */
  frozen?: boolean;
  /**
   * The person's own choice, as opposed to `frozen`, which is the answer.
   *
   * The two differ in exactly one way that matters to a page: while nobody has
   * chosen yet, every account is still marked active and the ordering rule is
   * standing in — so the accounts page can offer a free first choice, and
   * afterward offer only the places that have opened up.
   */
  active?: boolean;
  /**
   * What it was last reconciled to, what somebody last set it to, and how many
   * of its entries no finished reconciliation has ticked. That count is null
   * where nothing ever was reconciled, so nobody is told to begin. Missing from
   * a server of the release before, which reads the same way.
   */
  reconciledTo?: AgreedBalance | null;
  balanceSetTo?: AgreedBalance | null;
  unreconciledCount?: number | null;
  version: number;
  balance: string;
  balancePresentation: { label: string; amount: string };
};

/**
 * How a loan ends if it goes on as it is, or why there is no saying.
 *
 * The page names the month, so `monthsLeft` would say it twice. `lastPayment` is
 * not shown: a few dollars more or less in a payment decades away is a figure
 * that looks surer than the month it is in.
 */
export type LoanEnding = {
  status: LoanEndingStatus;
  monthsLeft: number | null;
  /** The month of the last payment, as "2056-12". */
  endsIn: string | null;
  lastPayment: string | null;
  interestLeft: string | null;
  /** The month's interest that is the whole of the payment or more. */
  interestDue: string | null;
};

/** What `GET /api/v1/accounts/:id/loan` works out. A projection, and no part of any balance. */
export type Loan = {
  accountId: string;
  accountName: string;
  currency: string;
  interestRate: string | null;
  loanPayment: string | null;
  loanPaymentExtras: string | null;
  interestCompounding: InterestCompounding;
  asOf: string;
  owed: string;
  /** Null until the loan has a rate and a payment. */
  projection: LoanEnding | null;
  withExtra: (LoanEnding & { extra: string }) | null;
  next: { date: string; owed: string; interest: string; principal: string | null } | null;
  /** The payment that had this calendar month's interest, which is why `next` has none. */
  alreadyPaidOn: string | null;
  lastRecordedOn: string | null;
  noneForAMonth: boolean;
  recorded: {
    months: number;
    principal: string;
    expectedPrincipal: string;
    difference: LoanDifference;
  } | null;
};

export type AccountBalanceSnapshot = {
  accountId: string;
  currency: string;
  range: {
    start: string | null;
    end: string | null;
    today: string;
  };
  beginning: AccountBalanceView;
  ending: AccountBalanceView;
  current: AccountBalanceView;
  future: AccountBalanceView;
};

export type AccountBalanceView = {
  balance: string;
  balancePresentation: { label: string; amount: string };
};

export type Category = {
  id: string;
  name: string;
  kind: CategoryKind;
  /** The group it is filed under, or null. One level, never a group of groups. */
  groupId?: string | null;
  archivedAt?: string | null;
  version: number;
};

/**
 * A category plus how much it is used. Its own type rather than fields on
 * `Category`, because a category reached through a transaction, a merge result,
 * or a duplicate group carries no counts, and optional counts would leave every
 * reader guessing whether zero means zero or means nobody asked.
 */
export type CategorySummary = Category & {
  transactionCount: number;
  stagedTransactionCount: number;
  totalCount: number;
};

export type CategoryDuplicateGroup = {
  normalizedName: string;
  count: number;
  categories: Category[];
};

export type CategoryMergeResult = {
  targetCategory: Category;
  mergedSourceCategoryIds: string[];
  updatedTransactionCount: number;
  updatedStagedTransactionCount: number;
};

/**
 * Re-exported rather than restated, the way CsvPreview already is. A second
 * copy of a shape the server defines is a copy that can drift, and nothing here
 * would catch it: the browser would keep compiling against a shape the API had
 * stopped sending.
 */
export type { PayeeSummary, PayeeDuplicateGroup, PayeeMergeResult } from "../shared/domain.js";
/**
 * Two fields of `BulkTransactionEditResult` are read by nothing here, and both
 * are restraint rather than oversight. `selectionFingerprint` is the
 * fingerprint the request itself sent, handed back so a caller that did not
 * keep it can match the answer to the ask — this page kept it. `itemsTruncated`
 * says the `items` sample was cut short, and the register reports the count and
 * reloads the list rather than showing a sample, so there is nothing for the
 * flag to qualify.
 */
export type {
  BulkTransactionSelectionSnapshot as TransactionBulkSelectionPreview,
  BulkTransactionEditResult as TransactionBulkEditResult,
  BulkStageEditResult as StagedBulkEditResult,
} from "../shared/domain.js";

/**
 * One part of a split: a category's share, or money moved to or from another
 * account. `id` is what an edit sends back to keep meaning this leg rather than
 * replacing it with a new one.
 */
export type TransactionLeg = {
  id: string;
  categoryId: string | null;
  category: Category | null;
  /**
   * The account a part moved money to or from, in place of a category. The
   * three are missing from a 0.2.2 server, which has no such part.
   */
  accountId?: string | null;
  account?: Pick<Account, "id" | "name" | "currency"> | null;
  externalId?: string | null;
  /** Below zero only for a part in an account, where the money ran against the entry. */
  amount: string;
  note: string | null;
  /** Missing from a 0.2.2 server, which can answer while a release rolls out. */
  tags?: TagReference[];
};

export type TagReference = { id: string; name: string };
export type Tag = TagReference & { version: number };
export type TagSummary = Tag & {
  transactionCount: number;
  stagedTransactionCount: number;
  totalCount: number;
};

export type TagMergeResult = {
  targetTag: Tag;
  mergedSourceTagIds: string[];
  updatedTransactionCount: number;
  updatedStagedTransactionCount: number;
};

export type TagDeleteResult = {
  updatedTransactionCount: number;
  updatedStagedTransactionCount: number;
};

export type Transaction = {
  id: string;
  type: TransactionType;
  date: string;
  payee: string;
  description: string | null;
  categoryId?: string | null;
  category?: Category | null;
  notes?: string | null;
  externalId?: string | null;
  /** What the receiving account's bank calls a transfer. */
  destinationExternalId?: string | null;
  tags?: TagReference[];
  links?: string[];
  /** The template it was started from, which an edit has to send back to keep. */
  templateId?: string | null;
  sourceAccountId?: string | null;
  destinationAccountId?: string | null;
  sourceAccount?: Pick<Account, "id" | "name" | "currency"> | null;
  destinationAccount?: Pick<Account, "id" | "name" | "currency"> | null;
  sourceAmount?: string | null;
  destinationAmount?: string | null;
  sourceCurrency?: string | null;
  destinationCurrency?: string | null;
  /**
   * The implied rate the two native amounts work out to, kept for the audit
   * trail. `effectiveRate` is not shown back: the form asks for the two amounts
   * and says the implied rate is saved with the transfer, and printing the
   * quotient would read as a rate somebody chose rather than one derived.
   */
  effectiveRate?: string | null;
  /** Set on a transfer made of two records, for taking it apart again. */
  joinId?: string | null;
  /** Here to make a balance right. Counted as neither until it is filed. */
  adjustment?: boolean;
  /** What the balances agreed on its accounts had of it, where its day does not say. */
  countedIn?: EntryCountedIn[];
  deletedAt?: string | null;
  /**
   * `legCount` is for a caller that asked for rows without their legs. Every
   * page here receives `legs` with the row and reads `legs.length`, so a second
   * count that could disagree with it is left alone.
   */
  legCount?: number;
  legs: TransactionLeg[];
  version: number;
};

export type TransactionBulkEditFilter = {
  start?: string;
  end?: string;
  search?: string;
  type?: TransactionType;
  accountId?: string;
  accountIds?: readonly string[];
  tagIds?: readonly string[];
  categoryId?: string;
  payee?: string;
  includeDeleted: boolean;
  currency?: string;
};

export type TransactionBulkEditSelection =
  | {
      mode: "ids";
      items: { id: string; expectedVersion: number }[];
    }
  | {
      mode: "filter";
      filter: TransactionBulkEditFilter;
      excludedIds: string[];
      expectedCount: number;
      expectedFingerprint: string;
    };

export type TransactionBulkEditPatch = {
  date?: string;
  payee?: string;
  categoryId?: string | null;
  accountId?: string;
  description?: string | null;
  notes?: string | null;
  type?: EntryType;
  addTagIds?: string[];
  addTagNames?: string[];
  removeTagIds?: string[];
};

export type StagedTransaction = {
  id: string;
  draft: StagedDraft;
  validationIssues: ValidationIssue[];
  duplicateOfId?: string | null;
  /** Another row still waiting in the queue says the same thing. */
  repeatsStagedRow?: boolean;
  /** Its other half, on another account, is waiting here or in the books. */
  possibleTransfer?: boolean;
  /** Set on a transfer made of two records, for taking it apart again. */
  joinId?: string | null;
  /**
   * A committed transaction that looks like the same money: same account, same
   * direction, same amount, within a few days. Payee and category are ignored,
   * being the two most likely to differ between two records of one purchase.
   */
  likelyDuplicateOfId?: string | null;
  /**
   * For a row with no category, the one its payee's latest entries agree on.
   * Not in the draft, and nothing files the row under it until somebody says.
   */
  suggestedCategory?: SuggestedCategory | null;
  importBatchId?: string | null;
  recurrenceId?: string | null;
  occurrenceDate?: string | null;
  /**
   * The row as it arrived: a CSV line's cells by heading, whatever an agent
   * proposing the row attached, or a recurrence's name. Shown on the staged
   * row's form as it arrived; nothing reads it back into the entry.
   */
  rawData?:
    | (Record<string, unknown> & {
        recurrence?: {
          recurrenceId: string;
          recurrenceName: string;
          occurrenceDate: string;
        };
      })
    | null;
  version: number;
  /**
   * Always `staged` on any row this client reads: the queue lists only rows
   * still waiting, so `committedTransactionId` — the transaction a committed
   * row became — is not declared here. It answers a question about a row that
   * has left the queue, which only an agent reading one by id can be holding.
   */
  status: StagedStatus;
  createdAt: string;
};

/**
 * The staged queue works in explicit ids, because it already holds the selected
 * rows to decide whether a commit is safe. The server also accepts a filter
 * selection, which is what an agent uses to reach a whole import batch without
 * listing it.
 */
export type StagedBulkEditSelection = {
  mode: "ids";
  items: { id: string; expectedVersion: number }[];
};

export type StagedBulkEditPatch = {
  date?: string;
  payee?: string;
  categoryId?: string | null;
  accountId?: string;
  description?: string | null;
  notes?: string | null;
  type?: EntryType;
  addTagIds?: string[];
  addTagNames?: string[];
  removeTagIds?: string[];
};

/**
 * A reminder to make this template's transaction, or null when there is none.
 *
 * `repeats` is `frequency !== null` said outright, because the list has to show
 * single and repeating differently and reading a null as "once" is the kind of
 * inference a page should not be making.
 */
export type TemplateNotification = {
  frequency: RecurrenceFrequencyName | null;
  interval: number;
  anchorDate: string;
  monthPolicy: RecurrenceSchedule["monthPolicy"];
  weekendPolicy: RecurrenceSchedule["weekendPolicy"];
  position: { ordinal: number; weekday: number } | null;
  /** `HH:MM` on this person's own clock. */
  time: string;
  repeats: boolean;
  /**
   * `lastNotifiedDate` is the sweep's own watermark — what was sent, so a
   * backlog collapses to one message. The form shows `nextNotificationDate`
   * instead, which is the one somebody can still act on.
   */
  lastNotifiedDate: string | null;
  /**
   * Null when nothing further is owed, which is where a one-time reminder ends
   * up.
   */
  nextNotificationDate: string | null;
};

/**
 * A saved starting point for the transaction form. The draft is partial on
 * purpose: a key that is not there is a field the person left for later.
 */
export type TransactionTemplate = {
  transactionCount?: number;
  stagedTransactionCount?: number;
  totalTransactionCount?: number;
  id: string;
  name: string;
  draft: TransactionTemplateDraft;
  notification: TemplateNotification | null;
  version: number;
  createdAt: string;
  /**
   * `updatedAt` is carried on both this and `Recurrence` and rendered on
   * neither. "Has anybody touched this" is the activity log's question, and it
   * answers with who and what; a bare date on the row invites that question
   * without being able to answer it.
   */
  updatedAt: string;
};

/**
 * A standing instruction to propose a transaction on a schedule.
 *
 * `nextOccurrence` is recomputed by the server from the rule rather than read
 * from the cached column, so a stale cache shows as an overdue recurrence with
 * nothing proposed rather than as a wrong date on this page.
 */
export type Recurrence = {
  id: string;
  name: string;
  shape: RecurrenceShape;
  frequency: RecurrenceFrequencyName;
  interval: number;
  anchorDate: string;
  monthPolicy: RecurrenceSchedule["monthPolicy"];
  weekendPolicy: RecurrenceSchedule["weekendPolicy"];
  positionOrdinal: number | null;
  positionWeekday: number | null;
  proposesFrom: string;
  lastOccurrenceDate: string | null;
  /**
   * The cached column, which `nextOccurrence` above is recomputed in place of.
   * `nextOccurrenceDate` is not read here for exactly that reason: a stale
   * cache has to show as an overdue recurrence rather than as a wrong date.
   */
  nextOccurrenceDate: string;
  /** Whether proposing from this sends an email saying so. */
  notifyOnCreate: boolean;
  nextOccurrence: { occurrenceDate: string; postedDate: string | null };
  overdue: boolean;
  proposedCount: number;
  committedCount: number;
  discardedCount: number;
  version: number;
  createdAt: string;
  updatedAt: string;
};

export type RecurrenceList = { today: string; items: Recurrence[] };

export type ImportBatchSummary = {
  id: string;
  fileName: string;
  rowCount: number;
  stagedCount: number;
  createdAt: string;
  /**
   * What the batch was read from. Optional for the reason `plan` is on a
   * session: a rolling update briefly serves this bundle against a server from
   * before the Simple Balance file import, which sends no kind and only ever
   * staged a CSV, so absent reads as a CSV.
   */
  kind?: ImportBatchKind;
};

export type Summary = {
  range: { start: string | null; end: string | null };
  /** The day the figures are really as of, which is today when the range runs past it. */
  asOf: string;
  /**
   * `includesArchived` echoes the request's own toggle, and the Overview — the
   * only page that asks for a summary — shows that toggle as its Include
   * archived accounts box, directly above the figures. Printing the answer back
   * beneath it would read as a second control, which is why
   * `Report.includesArchived`, below, is not printed either. Unlike Reports,
   * the Overview's flag means one thing — archived accounts and what moved
   * through them are counted or they are not — so there is no note to choose
   * between two meanings.
   */
  includesArchived: boolean;
  currencies: {
    currency: string;
    balance: string;
    deposits: string;
    withdrawals: string;
    netCashFlow: string;
    accounts: {
      id: string;
      name: string;
      type: UserAccountType;
      balance: string;
      archivedAt: string | null;
    }[];
    spendingByCategory: {
      categoryId: string | null;
      category: string;
      amount: string;
    }[];
  }[];
};

export type Report = {
  report: ReportName;
  range: { start: string | null; end: string | null };
  /** The day the figures are really as of, which is today when the range runs past it. */
  asOf: string;
  bucket: ReportBucket;
  accumulation: ReportAccumulation;
  includesArchived: boolean;
  buckets: { start: string; end: string }[];
  /** The same columns a year before, where the report was asked to compare. */
  previousBuckets?: { start: string; end: string }[];
  currencies: {
    currency: string;
    rows: {
      key: string;
      label: string;
      kind: string | null;
      /** A closed account, whose history a balance report still reports. */
      archived: boolean;
      values: string[];
      total: string;
      previousValues?: string[];
      previousTotal?: string;
    }[];
    /** Empty on the tags report, whose rows overlap and so have no sum. */
    totals: string[];
    previousTotals?: string[];
  }[];
};

/** What is behind a figure on a report of income and spending, oldest first. */
export type ReportEntries = {
  report: FlowReportName;
  range: { start: string | null; end: string | null };
  asOf: string;
  includesArchived: boolean;
  entries: ReportEntry[];
};

export type ReportEntry = {
  transactionId: string;
  legId: string | null;
  date: string;
  payee: string;
  description: string | null;
  accountId: string;
  accountName: string;
  /** The report row the amount is in, by the key and the name it has there. */
  row: string;
  rowLabel: string;
  currency: string;
  amount: string;
};

export type AccountStatement = {
  accountId: string;
  accountName: string;
  type: UserAccountType;
  currency: string;
  archivedAt: string | null;
  range: { start: string | null; end: string | null };
  asOf: string;
  openingBalance: string;
  /** What the account was opened with, where it was opened inside the dates. */
  openedWith: string;
  moneyIn: string;
  moneyOut: string;
  /** What archiving moved out of it, where that happened inside the dates. */
  closedOut: string;
  closingBalance: string;
  entries: {
    transactionId: string | null;
    origin: PostingOrigin;
    date: string;
    payee: string | null;
    description: string | null;
    categories: string[];
    otherAccount: string | null;
    partAccounts: { accountName: string; amount: string }[];
    adjustment?: true;
    amount: string;
    balance: string;
  }[];
};

/** An entry, or one of the two postings an account has of its own. */
export type PostingOrigin = "transaction" | "opening" | "closing";

export type SavedFilter = {
  id: string;
  page: SavedFilterPage;
  name: string;
  filters: SavedFilterFields;
  /** Its days as they fall today, null at an end it leaves open. */
  range: { start: string | null; end: string | null };
  /** What it narrows by that is no longer here. */
  missing: { accountIds: string[]; tagIds: string[] };
  version: number;
};

export type AccountRegister = {
  accountId: string;
  accountName: string;
  type: UserAccountType;
  currency: string;
  archivedAt: string | null;
  range: { start: string | null; end: string | null };
  asOf: string;
  openingBalance: string;
  closingBalance: string;
  entries: {
    postingId: string;
    transactionId: string | null;
    date: string;
    /** The entry's payee. Null on an opening or a closing. */
    payee: string | null;
    amount: string;
    balanceBefore: string;
    balanceAfter: string;
    origin: PostingOrigin;
    /** Left out on what an entry put here the first time. */
    adjustment?: PostingAdjustment;
  }[];
};

/**
 * A staged row beside the one thing it looks like a repeat of.
 *
 * `second` is null when nothing matches it anymore, which is what a pair
 * somebody has already resolved looks like. A committed transaction is always
 * `second`; where both sides are staged, the older one is.
 */
export type StagedDuplicateReview = {
  first: DuplicateReviewSide;
  second: DuplicateReviewSide | null;
};

export type DuplicateReviewSide = {
  kind: DuplicateSideKind;
  staged: StagedTransaction | null;
  committed: Transaction | null;
};

/** An agent somebody let into their books, as Settings and the agent's own page read one. */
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

export type AuditEvent = {
  id: string;
  actorSource: ActorSource;
  /** Which agent, and the name it goes by. Null for a person and the schedule. */
  clientId?: string | null;
  clientName?: string | null;
  entityType: string;
  /**
   * `entityId` is not shown and is not a link. The log writes a sentence naming
   * what changed and what happened to it; a link would need a route per entity
   * type and would land on nothing for a record deleted since.
   */
  entityId: string;
  operation: string;
  /** The record before and after, as stored. Read only to name it on screen. */
  before?: unknown;
  after?: unknown;
  createdAt: string;
};

// The preview the server returns is exactly what the shared parser produces, and
// so is each row of a stage's sample, so the browser reads those types rather
// than keeping a second copy of either that can drift.
export type { CsvSampleRow } from "../shared/csv.js";

/**
 * The shared parser's preview, with the two answers it reached from the
 * headings made optional.
 *
 * Optional for the reason `plan` is on a session: a rolling update briefly
 * serves this bundle against a server from before the preview carried them,
 * and the import page then works them out from `headers` with the same shared
 * functions the server calls. Derived rather than restated, so a field the
 * parser adds is a field this type has. The accounts it names are optional for
 * the same reason, and there is no working those out here: without them the page
 * offers no way to read accounts from the file, since that server cannot.
 *
 * `usedAt`, on each remembered layout, is not shown: the page offers one, the
 * account's own, and an agent choosing between several is who the day is for.
 */
export type CsvPreview = Omit<SharedCsvPreview, "simpleBalanceExport" | "suggestedMapping"> &
  Partial<Pick<SharedCsvPreview, "simpleBalanceExport" | "suggestedMapping">> &
  Partial<CsvAccountsPreview & CsvLayoutPreview>;

/**
 * `cursorAvailable` is never read in the browser. Both lists that carry it draw
 * page numbers, so whether an ordering could be resumed with a cursor is a
 * question this client never asks; an agent walking a list asks it on every
 * page.
 */
export type { PaginatedPage, Page };

export type BudgetPeriodUnitName = BudgetPeriodUnit;

export type CategoryGroup = {
  id: string;
  name: string;
  policy: BudgetGroupPolicy;
  categoryCount: number;
  version: number;
};

/**
 * `activeFrom`, `activeTo` and a fund's one `targetDate` are the dates its
 * periods are kept under and not the days they start on. The answer has those
 * days as well, in `start`, `end` and `targetPeriod`, for a program that has
 * only the answer to go by. The browser drops them, because it has the days
 * this person's months start on and works every other period out from those.
 */
export type BudgetPlan = {
  id: string;
  /** A budget is about a category or a group, so one of these is always null. */
  categoryId: string | null;
  currency: string;
  periodUnit: BudgetPeriodUnitName;
  amount: string;
  activeFrom: string;
  activeTo: string | null;
  rollover: boolean;
  rolloverCap: string | null;
  categoryName: string | null;
  groupId: string | null;
  groupName: string | null;
  targetName: string;
  targetAmount: string | null;
  targetDate: string | null;
  targetRepeatMonths: number | null;
  lookbackPeriods: number | null;
  percentOfPrevious: string | null;
  percentOfIncome: string | null;
  priority: number;
  amountRule: BudgetAmountRule;
  version: number;
};

export type BudgetEntry = {
  id: string;
  categoryId: string | null;
  categoryName: string | null;
  groupId: string | null;
  groupName: string | null;
  targetName: string;
  currency: string;
  periodUnit: BudgetPeriodUnitName;
  periodStart: string;
  amount: string;
  version: number;
};

/**
 * How far a fund has got. The server settles which bill a payment was for.
 * `duePeriod` is dropped for the reason `targetPeriod` is: `dueDate` is a day,
 * and which period that is in is worked out here like any other.
 */
export type FundGoal = {
  targetAmount: string;
  dueDate: string;
  repeatMonths: number | null;
  nextDueDate: string | null;
  saved: string;
  periodsLeft: number;
  perPeriod: string | null;
  paid: { amount: string; periodStart: string } | null;
  previous: {
    dueDate: string;
    paid: { amount: string; periodStart: string } | null;
    held: string;
  } | null;
};

export type BudgetReportRow = {
  categoryId: string | null;
  category: string;
  limit: string | null;
  actual: string;
  remaining: string | null;
  source: BudgetLimitSource;
  /** Null when this budget does not carry anything forward. */
  carriedIn: string | null;
  available: string | null;
  carriedOut: string | null;
  priority: number;
  /** Null unless some budget in the period names a funding order. */
  funded: string | null;
  goal: FundGoal | null;
};

export type Forecast = {
  from: string;
  periodUnit: BudgetPeriodUnitName;
  basis: ForecastBasis;
  unprojectable: { id: string; name: string; reason: string }[];
  /** Units this person budgets in that this projection did not read. */
  otherPeriodUnits: BudgetPeriodUnitName[];
  currencies: {
    currency: string;
    openingBalance: string;
    periods: {
      periodStart: string;
      start: string;
      end: string;
      openingBalance: string;
      expectedIncome: string;
      expectedSpending: string;
      budgetedSpending: string;
      uncoveredBudget: string;
      /** Parts of the two expected figures, zero unless the basis is `recurring_and_history`. */
      typicalSpending: string;
      typicalIncome: string;
      projectedBalance: string;
      occurrences: number;
      /**
       * Entries already in the books and dated after today that the figures
       * count. Optional for the reason `kind` is on an import batch: a server
       * from before 0.2.3 leaves it out, and counts none of them.
       */
      datedEntries?: number;
    }[];
  }[];
};

export type BudgetGroupRow = {
  groupId: string;
  name: string;
  policy: BudgetGroupPolicy;
  limit: string | null;
  actual: string;
  remaining: string | null;
  source: BudgetGroupLimitSource;
  carriedIn: string | null;
  available: string | null;
  carriedOut: string | null;
  priority: number;
  funded: string | null;
  goal: FundGoal | null;
};

export type BudgetReport = {
  periodUnit: BudgetPeriodUnitName;
  start: string;
  asOf: string;
  otherPeriodUnits: BudgetPeriodUnitName[];
  /** Where the carry was folded from, or null when nothing rolls over. */
  rollover: { from: string; clipped: boolean } | null;
  periods: {
    periodStart: string;
    start: string;
    end: string;
    partial: boolean;
    currency: string;
    budgeted: string;
    spent: string;
    carriedIn: string;
    available: string;
    /** What the budgets allow and what was spent on what they cover, or null for none. */
    againstBudget: { budgeted: string; available: string; spent: string } | null;
    income: string;
    unfunded: string | null;
    toAssign: string | null;
    perimeter: string;
    /** To accounts outside the budget, less what came back. Not sent by the release before this. */
    movedOut?: string;
    rows: BudgetReportRow[];
    groups: BudgetGroupRow[];
  }[];
};

/** A period of a budget: the day it is kept under, and the days it covers. */
type PeriodDays = { periodStart: string; start: string; end: string };

/** One budget in one period of a year, in the order its section names the periods. */
export type BudgetYearCell = {
  planned: string | null;
  spent: string | null;
  /** Budgeted by a rule that reads figures which are not in yet. */
  undecided?: true;
};

export type BudgetYearSoFar = {
  planned: string | null;
  spent: string;
  left: string | null;
  periods: number;
  spentWithoutBudget: string;
};

export type BudgetYearRow = {
  kind: BudgetSubjectKind;
  id: string | null;
  name: string;
  groupId: string | null;
  policy: BudgetGroupPolicy | null;
  cells: BudgetYearCell[];
  soFar: BudgetYearSoFar;
  carriedIn: string | null;
};

export type BudgetYearPeriod = PeriodDays & { state: BudgetPeriodState };

export type BudgetYearSection = {
  /** Never a week, which belongs to no month. */
  periodUnit: Exclude<BudgetPeriodUnitName, "week">;
  periods: BudgetYearPeriod[];
  rows: BudgetYearRow[];
  total: { cells: BudgetYearCell[]; soFar: BudgetYearSoFar };
  carryCutAt: string | null;
};

export type BudgetYear = {
  year: number;
  start: string;
  end: string;
  asOf: string;
  years: { first: number; last: number };
  currencies: { currency: string; sections: BudgetYearSection[] }[];
  leftOut: { name: string; currency: string; periodUnit: BudgetPeriodUnitName }[];
};

export type BudgetSuggestion = {
  categoryId: string;
  category: string;
  currency: string;
  average: string;
  highest: { amount: string } & PeriodDays;
  monthsWithSpending: number;
  monthly: { amount: string };
  fund: {
    activeFrom: string;
    targetAmount: string;
    targetDate: string;
    targetRepeatMonths: number;
  } | null;
  budgets: { id: string; periodUnit: BudgetPeriodUnitName; activeFrom: string }[];
  coveredBy: { groupId: string; name: string } | null;
};

export type BudgetSuggestions = {
  months: number;
  start: string | null;
  end: string | null;
  startsIn: PeriodDays;
  firstMonthEnds: string | null;
  suggestions: BudgetSuggestion[];
  uncategorized: { currency: string; average: string }[];
};

type BudgetMoveSide = {
  categoryId: string | null;
  groupId: string | null;
  name: string;
  before: string;
  after: string;
};

export type BudgetMove = {
  id: string;
  periodUnit: BudgetPeriodUnitName;
  periodStart: string;
  currency: string;
  amount: string;
  from: BudgetMoveSide;
  to: BudgetMoveSide;
  movedBack: boolean;
  movedAt: string;
};

type StillDue = {
  currency: string;
  /** Below zero where more is due back than is due. */
  amount: string;
  datedEntries: number;
  occurrences: number;
};

/** What is due in the rest of the period under way. None of it has happened. */
export type ScheduledSpending = {
  periodUnit: BudgetPeriodUnitName;
  periodStart: string;
  start: string;
  end: string;
  from: string;
  categories: (StillDue & { categoryId: string; category: string })[];
  groups: (StillDue & { groupId: string; name: string })[];
  withoutAmount: { recurrenceId: string; name: string; date: string }[];
};

export function queryString(values: Record<string, string | undefined | null>) {
  const params = new URLSearchParams();
  Object.entries(values).forEach(([key, value]) => {
    if (value) params.set(key, value);
  });
  return params.toString();
}

/**
 * The three replies of the Simple Balance file import, read as the shared
 * modules declare them rather than restated: the page plans with the very
 * functions the server runs, over the very shapes it answers with, and a copy
 * of any of them here would be the one that drifted.
 *
 * What the preview sends that the page does not render is argued here (`web.md`
 * 11.9). Each part's own `plan`, and its `movePlan` beside it, is that part
 * planned with nothing decided, one way and the other; the page plans the
 * whole file itself, from the facts every part read, each time somebody
 * decides something or picks a way in, so a part's plan would be a second and
 * partial answer beside the one on screen. Within a move's plan,
 * `recurrencesDeferred` is always none for the whole file — the page plans it
 * as the last part, which is the one that creates them — so the sentence the
 * page says instead is about the parts, and `waiting` is said by the problem
 * that refuses the move while it is not none. And `carriedForward` on the
 * destination's own accounts is the format's field for a file whose entries
 * start partway through: `here` is assembled with no entries, so it is never
 * set, and the planner, not the page, is what compares an opening.
 *
 * A move's reply is summed over its parts. `archived` is rendered as the
 * accounts it counts, by name, from the records the parts carried out: each
 * part counts the archived accounts it wrote into, so one account with
 * transactions in three parts would be three, and summed the count would say
 * something false. `skipped` and `written` are each split into live and
 * deleted, and are added up.
 */
export type { LedgerFileAddResult, LedgerFilePreview } from "../shared/ledger-file-import.js";
export type { LedgerFileMoveResult } from "../shared/ledger-file-move.js";

/*
 * What the money-guide tools send, argued rather than rendered (`web.md` 11.9):
 * a guide's `slug`, its `markdown`, the `syncedAt` of this server's copy, and
 * `inSimpleBalance` with each step's `tools`. No route carries them, so no page
 * receives them. A person reads the same guides at smpl.money/learn, where the
 * steps are the browser's own; the copy and the step map exist for an agent,
 * which has neither the site's page nor this one in front of it.
 */
