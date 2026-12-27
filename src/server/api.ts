import { existsSync } from "node:fs";
import { serveStatic } from "@hono/node-server/serve-static";
import { getSessionCookie } from "better-auth/cookies";
import { Hono, type Context, type Handler } from "hono";
import { etag } from "hono/etag";
import { routePath } from "hono/route";
import type { PoolClient } from "pg";
import { z } from "zod";
import type { Actor } from "../shared/domain.js";
import {
  accountCreateSchema,
  accountUpdateSchema,
  activeAccountsSchema,
  budgetEntrySetSchema,
  budgetMoveCreateSchema,
  budgetPlanBulkCreateSchema,
  budgetPlanCreateSchema,
  budgetPlanUpdateSchema,
  bulkDeleteStageSchema,
  bulkStageEditSchema,
  bulkStageFilterSelectionRequestSchema,
  bulkTransactionDeleteSchema,
  bulkTransactionEditSchema,
  bulkTransactionFilterSelectionRequestSchema,
  categoryCreateSchema,
  categoryGroupCreateSchema,
  categoryGroupUpdateSchema,
  categoryMergeSchema,
  tagMergeSchema,
  tagUpdateSchema,
  categoryUpdateSchema,
  commitStageSchema,
  dateRangeSchema,
  directTransactionCreateSchema,
  localPasswordSchema,
  payeeMergeSchema,
  proposalCommitSchema,
  proposalCreateSchema,
  declineTransferSchema,
  joinTransferSchema,
  queryBooleanSchema,
  recurrenceCreateSchema,
  recurrenceUpdateSchema,
  savedFilterCreateSchema,
  savedFilterUpdateSchema,
  reportNameSchema,
  stageCreateSchema,
  stageUpdateSchema,
  transactionDeletedMutationSchema,
  transactionTemplateBulkDeleteSchema,
  transactionTemplateBulkEditSchema,
  transactionTemplateCreateSchema,
  transactionTemplateUpdateSchema,
  transactionUpdateSchema,
  versionedMutationSchema,
} from "../shared/domain.js";
import { actorFromMcpSession, getAuth, getWebIdentity } from "./auth.js";
import {
  getPublicAuthOptions,
  getUserAuthState,
  hasLocalPassword,
  isLocalBootstrapOpen,
} from "./auth-policy.js";
import {
  adsEnabled,
  getConfig,
  isEmailAllowed,
  isLoopbackHostname,
  isRegistrationClosed,
} from "./config.js";
import { LOCAL_BOOTSTRAP_LOCK } from "./db/advisory-locks.js";
import { getAuthBootstrapLockPool } from "./db/client.js";
import { onBehalfOf } from "./db/fair-share.js";
import {
  boundRequestBody,
  countableClientAddress,
  createAttemptLimiter,
  hardenAuthCookies,
  protectAuthMutation,
  protectBrowserMutation,
  rejectRequestBody,
  requestBodyLimit,
  CSP_REPORT_PATH,
  isStripeSurfacePath,
  rawPathOf,
  responseHeaders,
  securityHeaderOptions,
  withCountableClientAddress,
  envelopeAuthRefusals,
  oauthRefusals,
  withholdSessionTokens,
} from "./http-security.js";
import { handleMcpRequest, satisfiesToolScope, stepUpScope } from "./mcp.js";
import { ROUTE_QUERIES, ROUTE_SCOPES, routeOf } from "./http-scopes.js";
import {
  AUTH_ROUTES,
  authRequests,
  billingWebhookDeliveries,
  CSP_DIRECTIVES,
  cspViolations,
  httpDuration,
  httpRequests,
  httpRequestsAborted,
  httpRequestsInFlight,
  internalErrors,
  rateLimited,
  setMetricsComponent,
  startDefaultMetrics,
  type AuthOutcome,
  type AuthRoute,
  type CspDirective,
  type InternalErrorSurface,
} from "./metrics.js";
import { serveMetrics } from "./metrics-route.js";
import { answerReadiness } from "./readiness.js";
import { runAsBootstrapClaim } from "./registration-context.js";
import { APP_VERSION } from "../shared/version.js";
import { acceptsFrames, streamProgress } from "./stream.js";
import { readableAgentName } from "../shared/agent-access.js";
import type { ApiErrorEnvelope } from "../shared/progress.js";
import {
  getMcpJwks,
  issueMcpAccessToken,
  resignMcpIdToken,
  sessionForMcpToken,
} from "./mcp-token.js";
import { OAUTH_SCOPES } from "./oauth-limits.js";
import {
  authorizeParameters,
  authorizeRequest,
  chosenTier,
  consentRequest,
  pagePath,
  scopeList,
  tokenFields,
  tokenRequest,
  tokenResource,
} from "./oauth-requests.js";
import { warnOfRedirect, warnOfResource } from "./oauth-warnings.js";
import {
  createAccount,
  deleteAccount,
  getAccount,
  getAccountBalances,
  listAccounts,
  setAccountArchived,
  setActiveAccounts,
  updateAccount,
} from "./services/accounts.js";
import { listAuditEvents } from "./services/audit.js";
import { log } from "./log.js";
import {
  createCategory,
  deleteCategory,
  getCategory,
  listCategories,
  listCategorySummaries,
  listDuplicateCategories,
  mergeCategories,
  setCategoryArchived,
  updateCategory,
} from "./services/categories.js";
import { deleteTag, listTags, listTagSummaries, mergeTags, updateTag } from "./services/tags.js";
import {
  bulkDeleteTransactionTemplates,
  bulkEditTransactionTemplates,
  createTransactionTemplate,
  deleteTransactionTemplate,
  getTransactionTemplate,
  listTransactionTemplates,
  updateTransactionTemplate,
} from "./services/transaction-templates.js";
import {
  commitProposal,
  createProposal,
  discardProposal,
  getProposal,
  listProposals,
} from "./services/proposals.js";
import {
  createRecurrence,
  deleteRecurrence,
  getRecurrence,
  listRecurrences,
  updateRecurrence,
} from "./services/recurrences.js";
import {
  createBudgetPlan,
  createBudgetPlans,
  deleteBudgetEntry,
  deleteBudgetPlan,
  getBudgetPlan,
  getBudgetReport,
  listBudgetEntries,
  listBudgetPlans,
  setBudgetEntry,
  updateBudgetPlan,
} from "./services/budgets.js";
import { listBudgetMoves, moveBudgetAmount, undoBudgetMove } from "./services/budget-moves.js";
import { getBudgetSuggestions } from "./services/budget-suggestions.js";
import { getBudgetYear } from "./services/budget-year.js";
import { getForecast, getScheduledSpending } from "./services/forecast.js";
import {
  createCategoryGroup,
  deleteCategoryGroup,
  listCategoryGroups,
  updateCategoryGroup,
} from "./services/category-groups.js";
import {
  AppError,
  conflict,
  notFound,
  TransportError,
  asRefusal,
  validationError,
  INTERNAL_ERROR_MESSAGE,
} from "./services/errors.js";
import {
  assertCsvWithinSizeLimit,
  exportTransactionsCsv,
  previewCsvAccounts,
  listActiveImportBatches,
  stageCsv,
} from "./services/import-export.js";
import { csvPreviewInputSchema, csvStageInputSchema } from "../shared/csv.js";
import {
  parseStatementExportQuery,
  statementExportSelectionSchema,
  statementFormatInfo,
  statementPreviewInputSchema,
  statementStageInputSchema,
} from "../shared/statement-file.js";
import {
  assertStatementWithinSizeLimit,
  exportStatementFile,
  previewStatementFile,
  stageStatementFile,
} from "./services/statement-file.js";
import { deleteOwnAccount, summarizeOwnData } from "./services/account-deletion.js";
import {
  clientName,
  grantedScopes,
  listConnectedApps,
  pruneAbandonedClients,
  revokeAllConnectedApps,
  revokeConnectedApp,
} from "./services/connected-apps.js";
import {
  answerConsentRequest,
  openConsentRequest,
  readConsentRequest,
} from "./services/oauth-consent.js";
import { exchangeTokens } from "./services/oauth-exchange.js";
import { adoptClient } from "./services/oauth-legacy.js";
import { CSV_MEDIA_TYPE } from "../shared/csv.js";
import { CSV_EXPORT_MAX_ROWS, LEDGER_FILE_CONTENT_MAX_BYTES } from "./config-limits.js";
import { LEDGER_FILE_MEDIA_TYPE, parseLedgerFileQuery } from "../shared/ledger-file.js";
import {
  ledgerFileAddInputSchema,
  ledgerFilePreviewInputSchema,
} from "../shared/ledger-file-import.js";
import { ledgerFileMoveInputSchema } from "../shared/ledger-file-move.js";
import {
  reconciliationAlignSchema,
  reconciliationFinishSchema,
  reconciliationStartSchema,
  reconciliationTicksSchema,
  reconciliationUpdateSchema,
  statedBalanceSchema,
} from "../shared/reconciliation.js";
import {
  addLedgerFile,
  exportLedgerFile,
  moveLedgerFile,
  previewLedgerFile,
} from "./services/ledger-file.js";
import { getPreferences, preferencePatchSchema, setPreferences } from "./services/preferences.js";
import {
  applyCustomerDeletion,
  applySetupIntentSucceeded,
  applyStripeDelivery,
  confirmPaymentSetup,
  createPaymentSetup,
  isNoteworthyEvent,
  getAdvertising,
  getBillingStatus,
  setSubscription,
  setSubscriptionCancellation,
  getPlanSummary,
  stripeCustomerIdForEvent,
  subscriptionIdForEvent,
  userForStripeCustomer,
} from "./services/billing.js";
import { fetchSubscriptionSnapshot, stripeEventFrom } from "./stripe.js";
import {
  listDuplicatePayees,
  listPayees,
  listPayeeSuggestions,
  mergePayees,
} from "./services/payees.js";
import {
  bulkEditStages,
  commitStages,
  previewBulkStageSelection,
  createStage,
  deleteStages,
  getStage,
  listStages,
  getStagedDuplicateReview,
  updateStage,
} from "./services/staging.js";
import { getAccountStatement } from "./services/account-statement.js";
import { getLoan } from "./services/loans.js";
import {
  alignAdjustment,
  discardReconciliation,
  finishReconciliation,
  getReconciliation,
  listReconciliationEntries,
  listReconciliations,
  reopenReconciliation,
  setStatedBalance,
  startReconciliation,
  tickReconciliationEntries,
  updateReconciliation,
} from "./services/reconciliations.js";
import { getReportEntries } from "./services/report-entries.js";
import { getAccountRegister, getReport } from "./services/reports.js";
import {
  createSavedFilter,
  deleteSavedFilter,
  listSavedFilters,
  updateSavedFilter,
} from "./services/saved-filters.js";
import { getSummary } from "./services/summary.js";
import {
  bulkDeleteTransactions,
  bulkEditTransactions,
  createTransaction,
  getBulkTransactionSelection,
  getTransaction,
  listTransactions,
  setTransactionDeleted,
  updateTransaction,
} from "./services/transactions.js";
import {
  declineTransfer,
  getTransferJoin,
  getTransferMatches,
  joinTransfer,
  undoTransferJoin,
} from "./services/transfer-matches.js";
import { isOwnerSetupTokenValid } from "./setup-token.js";

const uuidPathSchema = z.string().uuid("Use an id returned by a list or a create");

type Variables = {
  actor: Actor;
  /** Whether this caller may change the ledger's own records, or only propose. */
  mayDecide: boolean;
  /** Set where a bearer token said who this is, and so nothing below asks a cookie. */
  program?: Actor;
  authUser: { id: string; name: string; email: string; image?: string | null };
  sessionCreatedAt: Date;
  /**
   * Set by a route that answers in frames rather than in one body. A streamed
   * response object is handed back before any of it has been written, so
   * without this the timer below would call a ninety second commit a
   * sub-millisecond 200.
   */
  streamSettled?: Promise<void>;
  /**
   * Set where the browser app is served, once it has answered: the shell, or
   * a file at the bundle's root beside it.
   *
   * Both answer under `/*`, the same as middleware mounted on everything and
   * the same as a path nothing matched, so the matched pattern alone cannot
   * say that this request was a page load. Set only after a file went out, so
   * a request the bundle had nothing for is counted as what it then is: a
   * path that matched nothing.
   */
  servedShell?: true;
};

type AppEnv = { Variables: Variables };
const app = new Hono<AppEnv>();

/**
 * The headers, chosen per request rather than once at startup.
 *
 * One page needs a weaker policy — the plan tab, which mounts Stripe's payment
 * form. This is the authority for every document this process serves, which in
 * the single container is all of them.
 *
 * It is *not* the only place the decision is made. The split deployment puts
 * nginx in front, and nginx serves the shell itself rather than proxying it —
 * `/api`, `/mcp`, `/health` and `/.well-known` are the only prefixes that reach
 * this process — so the same choice is written again in
 * `deploy/docker/nginx.conf.template`. Believing otherwise is how the split
 * deployment shipped a plan tab whose payment form could not load;
 * `tests/security-header-parity.test.ts` now compares both surfaces.
 *
 * `responseHeaders` is built per policy rather than per request: there are three
 * of them and the objects are constants, so building one on every request would
 * be work for nothing. All say `X-Robots-Tag: noindex`, whatever the policy.
 */
const policies = {
  strict: responseHeaders(securityHeaderOptions(getConfig().isProduction, { surface: "app" })),
  ads: responseHeaders(
    securityHeaderOptions(getConfig().isProduction, { surface: "app", ads: true }),
  ),
  stripe: responseHeaders(
    securityHeaderOptions(getConfig().isProduction, {
      surface: "stripe",
      reportOnly: getConfig().cspReportOnly,
    }),
  ),
};

/**
 * Which policy a request is answered under.
 *
 * The ads policy only where the browser sent a session cookie. An ad renders in
 * the shell and nowhere else, so without one the page is the sign-in form, and
 * that is the last page to let a script in from anywhere. Signing in loads the
 * document again, so the page that can carry an ad is asked for with the
 * cookie. Whether the session is any good is not asked: that is a read of the
 * database on every file, to narrow the policy for somebody who was signed in
 * a moment ago.
 */
const policyOf = (c: Context): keyof typeof policies => {
  // Only where Stripe is configured. A deployment that sells nothing cannot be
  // talked into the weaker policy by asking for a path whose page it does not
  // have.
  if (getConfig().billing && isStripeSurfacePath(rawPathOf(c.req.url))) return "stripe";
  return adsEnabled() && getSessionCookie(c.req.raw) ? "ads" : "strict";
};
app.use("*", (c, next) => policies[policyOf(c)](c, next));

setMetricsComponent("api");
startDefaultMetrics();
/**
 * Timed and counted above everything, including the guards below it.
 *
 * A request refused by a body limit or a content-type check took time and
 * happened; leaving it out would report a system that is fast and idle at
 * exactly the moment it is being hammered by something it is refusing.
 *
 * The pattern rather than the path: Hono hands back the one that matched,
 * `/api/v1/accounts/:id`, so a ledger with ten thousand transactions is ten
 * thousand requests against one series rather than ten thousand series. An
 * unmatched path has no pattern of its own and is counted under one literal,
 * because a 404 for a mistyped URL is exactly where unbounded labels come from.
 */
app.use("*", async (c, next) => {
  const reached = furthestRoute(c);
  const stop = httpDuration.startTimer();
  httpRequestsInFlight.inc();
  const startedAt = Date.now();
  // Deferred rather than awaited, and that distinction is the whole of it. A
  // streamed route hands its response back before a byte of it is written, and
  // this middleware sits above the adapter: awaiting here would hold the head
  // until the last frame, which is the one thing the stream exists to avoid.
  // So the measurement waits and the response does not.
  const record = () => {
    // First, and here rather than beside the `inc` in a `finally` of its own:
    // this is the one place that runs exactly once per request and, for a
    // stream, only after the last frame. Anything later in this function
    // throwing would otherwise leave the request in flight forever, and a
    // gauge that only climbs reads as load nobody is generating.
    httpRequestsInFlight.dec();
    const labels = { method: c.req.method, route: routeLabel(c, reached()) };
    stop(labels);
    httpRequests.inc({ ...labels, status: String(c.res.status) });
    // Read now, before the adapter writes a byte of an ordinary response, so
    // what this counts is a caller who left while the handler was still
    // working — a proxy that gave up, a closed tab — and never one whose
    // connection dropped after a complete answer was already on its way.
    if (c.req.raw.signal.aborted) httpRequestsAborted.inc({ route: labels.route });
    // The one line that says a request happened, in the channel that is on by
    // default. `/metrics` answers only where a deployment asked for it, and an
    // aggregate cannot answer "what did that browser just do" anyway.
    //
    // The path, not the pattern the metric uses. A label has to stay bounded or
    // it costs a time series per account; a line costs one line, and the id in
    // it is the difference between a log an operator can follow and a log that
    // says a request happened somewhere. Nothing in a query string is written:
    // filters carry payees and search terms, which is somebody's ledger.
    //
    // Under `/api/auth` the line takes the closed label the metric does. The
    // path there is the caller's, and the password-reset link carries a live
    // credential in it — Better Auth sends `/reset-password/<token>`, and the
    // GET that link makes only checks the token and redirects, so the token
    // stays good for up to an hour after the line that wrote it. The ids this
    // argues for live under `/api/v1`, and nothing under `/api/auth` carries
    // one an operator needs (`code/observability.md` §2.4).
    //
    // Built whether or not `debug` is on, because `log` takes the finished
    // string: one template literal against a request that has just been through
    // the database, which is not worth a predicate at two call sites.
    //
    // As it was sent, percent signs and all: read, a path can hold the end of
    // this line and the whole of another.
    const path = c.req.path.startsWith("/api/auth/")
      ? authRouteLabel(c.req.path)
      : new URL(c.req.url).pathname;
    log.debug(`${c.req.method} ${path} ${c.res.status} in ${Date.now() - startedAt}ms`);
  };
  try {
    await next();
  } finally {
    const settled = c.get("streamSettled");
    // `void`, because nothing above this is waiting for it and a rejection
    // cannot happen: the stream helper settles in a `finally`.
    if (settled) void settled.then(record);
    else record();
  }
});

// An address of the server's own with an empty segment in it is nobody's. The
// router matches `//api/v1/accounts` as written, so it passed every guard and
// catch-all under `/api` and came back as the application shell with a 200, and
// as bare text for anything but a GET. Refused rather than collapsed to the
// address it was probably meant to be, because each guard above and below reads
// the path for itself and one that read the other spelling would let the request
// around it. A page's is left alone: the browser's router ignores the empty
// segment, so `//accounts` opens Accounts, as it always has.
app.use("*", (c, next) => {
  const path = rawPathOf(c.req.url);
  const [first = ""] = path.split("/").filter(Boolean);
  if (path.includes("//") && (KNOWN_PREFIXES as readonly string[]).includes(first)) {
    throw notFound("No such endpoint");
  }
  return next();
});

// What nothing else answered: a method no route takes, or a hashed asset that
// is not here. Hono's own answer is bare text, which a client reading this
// product's refusals cannot.
app.notFound(() => {
  throw notFound("No such endpoint");
});

/**
 * The pattern of the furthest handler a request reaches, asked for once it has
 * been answered.
 *
 * `routePath` alone cannot say. Hono 5 puts `routeIndex` back as each `next()`
 * settles, so out here it names this middleware's own `/*` whatever answered,
 * and `routePath(c, -1)` names the last pattern that matched, which is a
 * catch-all registered after the routes and usually never ran. A request a
 * guard refused has to be counted under the guard, so what is wanted is how far
 * it got.
 */
function furthestRoute(c: Context<AppEnv>) {
  let index = c.req.routeIndex;
  let furthest = index;
  Object.defineProperty(c.req, "routeIndex", {
    get: () => index,
    set: (next: number) => {
      index = next;
      furthest = Math.max(furthest, next);
    },
  });
  return () => routePath(c, furthest);
}

/**
 * The series a request belongs to, always from a closed set.
 *
 * `matched` is Hono's matched pattern, which is what keeps a ledger with ten
 * thousand transactions to one series rather than ten thousand. It is `/*`
 * twice over, though, and those two cases are not the same thing: a mistyped
 * URL that matched no route, and a request answered by middleware mounted on
 * `*` before any route ran — which is where a 413 from the body limit lands.
 * Labeling both "unmatched" put a refused CSV upload in the same series as a
 * typo, so the prefix decides between them, from a fixed list.
 *
 * And it is `/*` a third time where the single container serves the browser
 * app: the shell for every page path, and the icon and theme script beside
 * it at the bundle's root, `/` among them. Those are the browser app loading
 * rather than a miss, and on a deployment serving its own pages they were
 * most of what `unmatched` counted, beside the requests nothing answered at
 * all. They are `spa_shell` instead, which leaves `unmatched` meaning what it
 * says: a method no route takes, or a refusal before any route ran. A GET for
 * a page that does not exist is still `spa_shell`, because the shell answers
 * it and the browser app, not this process, is what knows its pages. After
 * the prefixes rather than before them, so a
 * stale link to a hashed asset that the shell answered is still counted as
 * the asset request it was, as it always has been. The split deployment never
 * reaches any of it: nginx serves the browser app there, and this process
 * never sees a page load at all.
 */
const KNOWN_PREFIXES = ["api", "mcp", "health", ".well-known", "metrics", "assets"] as const;

function routeLabel(c: Context<AppEnv>, matched: string) {
  if (matched !== "/*") return matched;
  const prefix = c.req.path.split("/")[1] ?? "";
  if (KNOWN_PREFIXES.includes(prefix as (typeof KNOWN_PREFIXES)[number])) return `/${prefix}/*`;
  return c.get("servedShell") ? "spa_shell" : "unmatched";
}

/**
 * The `AUTH_ROUTES` entry a request path belongs to, or the catch-all's own
 * pattern when it is none of them.
 *
 * Matched segment by segment rather than by prefix, so `/api/auth/callback/:id`
 * takes any provider name and nothing longer, and a parameter takes exactly
 * one segment and never an empty one. What arrives is the caller's path and
 * may be anything at all — the reset link puts a token in it — and what leaves
 * is always one of a fixed list, so neither a token nor a probe for paths that
 * do not exist can become a series.
 */
const AUTH_ROUTE_SEGMENTS = AUTH_ROUTES.filter((route) => route !== "/api/auth/*").map(
  (route) => [route, route.split("/")] as const,
);

function authRouteLabel(path: string): AuthRoute {
  const segments = path.split("/");
  const found = AUTH_ROUTE_SEGMENTS.find(
    ([, pattern]) =>
      pattern.length === segments.length &&
      pattern.every((part, index) =>
        part.startsWith(":") ? segments[index] !== "" : part === segments[index],
      ),
  );
  return found?.[0] ?? "/api/auth/*";
}

/** The status class an auth answer fell in, with a 429 apart from the other refusals. */
function authOutcome(status: number): AuthOutcome {
  if (status >= 500) return "error";
  if (status === 429) return "rate_limited";
  if (status >= 400) return "refused";
  if (status >= 300) return "redirected";
  return "ok";
}

/**
 * Every request under `/api/auth`, by the endpoint it named and how it ended.
 *
 * Mounted here, above the body limit and the auth routes' own guards, for the
 * reason the timing middleware is mounted above everything: a sign-in refused
 * for its size or its origin is still a sign-in somebody attempted, and a wave
 * of them is what this exists to show. Counted after `next()`, from the status
 * that went out, and never in a Better Auth database hook — a hook sees a
 * sign-up that may still roll back, and runs on the one connection the sign-up
 * transaction holds.
 */
app.use("/api/auth/*", async (c, next) => {
  await next();
  const { status } = c.res;
  authRequests.inc({ route: authRouteLabel(c.req.path), outcome: authOutcome(status) });
  // Better Auth's limiter sets `X-Retry-After`, and so does the token
  // endpoint's, which stands in for it. The setup code's limiter sets the
  // standard header alone and is counted where it refuses, so the non-standard
  // one is what tells the two 429s apart without either knowing of the other.
  if (status === 429 && c.res.headers.has("X-Retry-After")) rateLimited.inc({ limiter: "auth" });
});

// Registered only when it was asked for, so a deployment that never set
// `METRICS_ENABLED` has no such route rather than a route that refuses.
if (getConfig().metrics.enabled) app.get("/metrics", serveMetrics);

// Outside every guard, because each turns an agent's request away as well.
app.use("/api/auth/mcp/*", oauthRefusals());

const globalBodyLimit = boundRequestBody({
  maxBytes: (context) => requestBodyLimit(context.req.path),
});
app.use("*", async (context, next) => {
  if (
    context.req.path === "/mcp" ||
    context.req.path === "/mcp/" ||
    context.req.path === "/api/v1" ||
    context.req.path.startsWith("/api/v1/")
  ) {
    await next();
    return;
  }
  return globalBodyLimit(context, next);
});

/**
 * One refusal, rendered once, for the two places that can carry it.
 *
 * A streamed response spends its status line on the first frame, so a failure
 * that arrives afterward has nowhere to be a 409 and becomes a terminal
 * `error` frame instead. Both renderings come from here so the code, the
 * sentence and the details cannot drift apart between them — the same reason
 * the two transports share a service rather than a shape.
 *
 * `surface` says which of the two this is, for the one branch that counts. A
 * failed stream is a 200 in `http_requests_total`, so without the name an
 * internal error there would land in the same series as a 500 and the two
 * could not be told apart by anybody asking which kind of request is failing.
 */
export function errorEnvelope(
  thrown: unknown,
  surface: Extract<InternalErrorSurface, "http" | "stream">,
): { envelope: ApiErrorEnvelope; status: number } {
  const error = asRefusal(thrown);
  if (error instanceof TransportError) {
    return {
      envelope: { error: { code: error.code, message: error.message } },
      status: error.status,
    };
  }
  if (error instanceof AppError) {
    return {
      envelope: {
        error: {
          code: error.code,
          message: error.message,
          details: error.details,
        },
      },
      status: error.status,
    };
  }
  if (error instanceof z.ZodError) {
    return {
      envelope: {
        error: {
          code: "VALIDATION_ERROR",
          message: "Request validation failed",
          // `field` beside the issue rather than instead of it. `http.md` says
          // a field error is `{field, message}` with a dotted path, which is
          // what `zodIssues()` produces and what the MCP surface has always
          // sent; this transport shipped Zod's own issue objects, putting the
          // validator's discriminators on the wire as public contract.
          //
          // Both, because 0.1.5 shipped the raw issues and a client reading
          // `path` still works. Dropping `path` is a later release's job, after
          // the documented shape has been in the field — the same rule the
          // renamed routes follow.
          details: error.issues.map((issue) => ({
            ...issue,
            field: issue.path.join(".") || "draft",
          })),
        },
      },
      status: 422,
    };
  }
  // Narrowed rather than logged whole, and narrowed in `log.failure` rather
  // than here: the same error reaches an MCP tool call, and this transport
  // holding the rule while the other one did not is how a bound parameter would
  // still have reached the log.
  log.failure("Request failed", error);
  // Only this branch. A refusal above is somebody's request being wrong, and
  // counting those here would make a rise mean a form somebody kept
  // submitting as easily as a bug or a dependency that went away.
  internalErrors.inc({ surface });
  return {
    envelope: { error: { code: "INTERNAL_ERROR", message: INTERNAL_ERROR_MESSAGE } },
    status: 500,
  };
}

app.onError((error, c) => {
  const { envelope, status } = errorEnvelope(error, "http");
  return c.json(envelope, status as 400);
});

// The version too, on both, because the question an operator asks a health
// endpoint during a rolling deploy is "which build is answering", and the
// alternative is reading it off an image tag that may not be what is running.
app.get("/health/live", (c) => c.json({ status: "ok", version: APP_VERSION }));
// The scheduler's copy of the same route, from one function, so the two
// processes count readiness the same way; `readiness.ts` says what the check
// deliberately leaves out.
app.get("/health/ready", answerReadiness);

app.use("/api/auth/*", async (c, next) => {
  // These answer with a cookie for authorization and hand back session tokens,
  // IP addresses and user agents, which is exactly what a shared cache or a
  // browser's back-forward store will hold on to by default.
  //
  // Set on the way out, not on the way in: most of this prefix is served by
  // Better Auth's own handler, which returns a Response of its own and takes
  // everything set beforehand with it. Only where nothing has already said
  // otherwise, so the JWKS route keeps the public caching every MCP client
  // depends on.
  await next();
  if (!c.res.headers.has("Cache-Control")) {
    c.res.headers.set("Cache-Control", "no-store");
  }
  // Better Auth's own limiter answers a 429 with `X-Retry-After` and nothing
  // standard, so a client that knows only RFC 9110 section 10.2.3 cannot see
  // the one number the refusal is about and retries at whatever interval it
  // guessed. Mirrored rather than renamed: a client already reading the
  // non-standard header keeps working, which is what a release owes the one
  // before it.
  if (c.res.status === 429 && !c.res.headers.has("Retry-After")) {
    const seconds = c.res.headers.get("X-Retry-After");
    if (seconds) c.res.headers.set("Retry-After", seconds);
  }
});
app.use("/api/auth/*", protectAuthMutation(getConfig().baseUrl));
app.use("/api/auth/*", hardenAuthCookies(getConfig().baseUrl));
app.use("/api/auth/*", withholdSessionTokens());
app.use("/api/auth/*", envelopeAuthRefusals());

// Everything below hands its request to Better Auth through this, so the
// rate limiter always counts against an address the caller cannot choose.
const authRequest = (c: Context, request: Request = c.req.raw) =>
  withCountableClientAddress(request, c, getConfig().trustProxy);

app.get("/api/auth/methods", async (c) => c.json(await getPublicAuthOptions()));

const FRESH_SESSION_MS = 15 * 60 * 1000;

const setupCodeAttempts = createAttemptLimiter({
  max: 5,
  windowMs: 15 * 60 * 1000,
});

/**
 * The auth, consent, setup and webhook routes' error shape, in both spellings.
 *
 * `docs/standards/http.md` asks for one envelope on every route this process
 * serves, and these fifteen answer with a flat `{code, message}` — a shape the
 * browser's own reader cannot see, because it looks inside `error`. Adding the
 * envelope rather than replacing the flat pair is what keeps 0.1.5's clients
 * working: anything reading `body.code` still finds it, anything reading
 * `body.error.code` now does too. Dropping the flat half is a later release's
 * job, after the envelope has been in the field, which is the rule the renamed
 * routes already follow.
 */
const transportError = (code: string, message: string, details?: Record<string, unknown>) => ({
  code,
  message,
  error: details ? { code, message, details } : { code, message },
});

let localBootstrapBusy = false;
app.post("/api/auth/sign-up/email", async (c) => {
  if (!getConfig().localAuthEnabled) {
    return c.json(transportError("LOCAL_AUTH_DISABLED", "Local authentication is disabled"), 403);
  }
  const contentType = c.req.header("content-type") ?? "";
  const sent = c.req.raw.clone();
  const payload = await (
    contentType.includes("application/x-www-form-urlencoded")
      ? sent.formData().then((form) => Object.fromEntries(form))
      : sent.json()
  )
    // A body that cannot be read is the client's input rather than a failure.
    .catch(() => null);
  if (!payload || typeof payload !== "object") {
    return c.json(transportError("MALFORMED_BODY", "Request body must be JSON"), 400);
  }
  const field = (name: string) => (payload as Record<string, unknown>)[name];

  // Before the registration rule, which is about an address. A request with
  // none was told its address was turned away, on a deployment open to anybody.
  const email = field("email");
  if (typeof email !== "string" || !email.trim()) {
    return c.json(
      transportError("EMAIL_REQUIRED", "Registering needs an email address, as `email`."),
      400,
    );
  }

  // Anyone the registration rule admits signs up directly. The setup code is
  // for the other case: a deployment nobody has claimed yet, where the rule
  // admits nobody and the code printed in the log is the only way in. Holding
  // the code proves you can read the server's output, which is a good enough
  // stand-in for owning it.
  if (isEmailAllowed(email)) {
    return await getAuth().handler(authRequest(c));
  }

  if (!(await isLocalBootstrapOpen())) {
    return c.json(
      transportError(
        "REGISTRATION_CLOSED",
        isRegistrationClosed()
          ? "This instance is not accepting new accounts."
          : "That email address is not allowed to register here.",
      ),
      403,
    );
  }

  // Every path that reaches here has already been turned away by the
  // registration rule, so the code is the only thing standing between a caller
  // and the deployment. Better Auth's limiter never sees these attempts, since
  // a wrong code is refused above without its handler being called.
  const setupCaller = countableClientAddress(c.req.raw, c, getConfig().trustProxy);
  if (!(await setupCodeAttempts.take(setupCaller))) {
    // Counted here because this is the only place that knows which limiter
    // refused. The auth counter above sees a 429 and nothing that says it
    // was the code being guessed rather than a password.
    rateLimited.inc({ limiter: "setup_code" });
    // The whole window rather than what is left of it. The remaining time is
    // known only to whichever replica counted the first attempt, so a local
    // reading can be shorter than the truth and would send the caller back for
    // a second 429; over-reporting only ever makes them wait longer than they
    // had to, which is the safe direction for a number a client obeys.
    c.header("Retry-After", String(setupCodeAttempts.retryAfterSeconds));
    return c.json(
      transportError(
        "TOO_MANY_SETUP_ATTEMPTS",
        "Too many setup attempts. Wait a few minutes and try again.",
      ),
      429,
    );
  }
  if (!(await isOwnerSetupTokenValid(field("setupToken")))) {
    return c.json(
      transportError(
        "INVALID_SETUP_TOKEN",
        "That setup code was not recognized. Copy it from the server log at startup.",
      ),
      403,
    );
  }
  await setupCodeAttempts.clear(setupCaller);
  // Only the claim races, and it happens once in a deployment's life. Sign-ups
  // that the rule already admits returned above without coming near this lock.
  if (localBootstrapBusy) {
    return c.json(
      transportError("REGISTRATION_BUSY", "Setup is already in progress. Try again."),
      409,
    );
  }
  localBootstrapBusy = true;
  let client: PoolClient | undefined;
  let acquired = false;
  try {
    client = await getAuthBootstrapLockPool().connect();
    const result = await client.query<{ acquired: boolean }>(
      "select pg_try_advisory_lock($1) as acquired",
      [LOCAL_BOOTSTRAP_LOCK],
    );
    acquired = result.rows[0]?.acquired === true;
    if (!acquired) {
      return c.json(
        transportError(
          "REGISTRATION_BUSY",
          "Setup is already in progress on another instance. Try again.",
        ),
        409,
      );
    }
    // Re-read under the lock: two people may have raced to claim this, and the
    // loser's code no longer buys anything the rule would not have given them.
    if (!(await isLocalBootstrapOpen())) {
      return c.json(
        transportError(
          "REGISTRATION_CLOSED",
          isRegistrationClosed()
            ? "This instance is not accepting new accounts."
            : "That email address is not allowed to register here.",
        ),
        403,
      );
    }
    return await runAsBootstrapClaim(() => getAuth().handler(authRequest(c)));
  } finally {
    try {
      if (client && acquired) {
        await client.query("select pg_advisory_unlock($1)", [LOCAL_BOOTSTRAP_LOCK]);
      }
    } finally {
      client?.release();
      localBootstrapBusy = false;
    }
  }
});

// Changing a password from Settings is the same recovery as resetting one, and
// Better Auth's onPasswordReset hook does not fire for it. An agent's grant
// outliving the credential it was authorized under is the thing being fixed,
// so both doors close the same way.
app.post("/api/auth/change-password", async (c) => {
  const identity = await getWebIdentity(c.req.raw.headers);
  const response = await getAuth().handler(authRequest(c));
  if (identity && response.ok) {
    await revokeAllConnectedApps(identity.user.id);
  }
  return response;
});

app.on(["GET", "POST"], "/api/auth/callback/google", async (c) => {
  if (!getConfig().googleAuthEnabled) {
    return c.json(transportError("GOOGLE_AUTH_DISABLED", "Google authentication is disabled"), 404);
  }
  return getAuth().handler(authRequest(c));
});

/**
 * Dynamic client registration, bounded.
 *
 * RFC 7591 registration is open and unauthenticated by design, and Better Auth
 * stored whatever arrived. Two things followed. `client_name` is optional in
 * the spec, but the column it lands in is not null, so a client within its
 * rights to omit it got a 500 with nothing to act on. And every free-text field
 * was unbounded, so a caller could park close to the whole 64 KiB request body
 * in a permanent row and repeat at the rate limiter's pace.
 *
 * So the text is clamped to lengths a real client has no trouble with, an
 * unnamed one gets the placeholder the consent screen can show, and each
 * registration sweeps away the anonymous ones nobody ever completed.
 */
const REGISTRATION_TEXT_LIMITS: Record<string, number> = {
  client_name: 200,
  client_uri: 2_000,
  logo_uri: 2_000,
  tos_uri: 2_000,
  policy_uri: 2_000,
  software_id: 200,
  software_version: 100,
  software_statement: 8_000,
  contacts: 500,
  scope: 2_000,
  // The one field with no shape at all, and the one Better Auth stores
  // verbatim. Bounding everything else and leaving this open would have moved
  // the problem rather than fixed it.
  metadata: 4_000,
};

function boundedRegistration(body: Record<string, unknown>) {
  const bounded: Record<string, unknown> = { ...body };
  // Without the one character PostgreSQL's text cannot hold.
  const text = (entry: unknown, limit: number) =>
    typeof entry === "string"
      ? entry
          .replaceAll("\0", "")
          .slice(0, limit)
          // Or half of the character the cut fell in the middle of.
          .replace(/[\uD800-\uDBFF]$/, "")
      : entry;
  for (const [field, limit] of Object.entries(REGISTRATION_TEXT_LIMITS)) {
    const value = bounded[field];
    if (typeof value === "string") bounded[field] = text(value, limit);
    if (Array.isArray(value)) {
      bounded[field] = value.slice(0, 20).map((entry) => text(entry, limit));
    }
  }
  // Each redirect is a URL a browser has to be able to reach, and twenty is
  // already more than any real client registers.
  const redirects = bounded.redirect_uris;
  if (Array.isArray(redirects)) {
    bounded.redirect_uris = redirects.slice(0, 20).map((entry) => text(entry, 2_000));
  }
  if (
    bounded.metadata !== undefined &&
    typeof bounded.metadata === "object" &&
    bounded.metadata !== null
  ) {
    const encoded = JSON.stringify(bounded.metadata);
    if (encoded.length > REGISTRATION_TEXT_LIMITS.metadata) delete bounded.metadata;
  }
  if (typeof bounded.client_name === "string") {
    bounded.client_name = readableAgentName(bounded.client_name);
  }
  if (!bounded.client_name) bounded.client_name = "Unnamed MCP client";
  // Registration here is unauthenticated, so a secret would be handed to
  // whoever asked for one and authenticate nothing. Every client is public
  // instead, whatever it asked for. PKCE is already required and plain
  // challenges are refused, which is what actually binds a code to its caller.
  bounded.token_endpoint_auth_method = "none";
  return bounded;
}

// Registration is unauthenticated, so one sweep per request would let a caller
// drive a table-wide delete at the rate limiter's pace. Once every ten minutes
// is plenty for rows that are only eligible after a day.
const PRUNE_INTERVAL_MS = 10 * 60 * 1000;
let lastPruneAt = 0;

app.post("/api/auth/mcp/register", async (c) => {
  // A failed sweep must never fail a registration, and the clock moves before
  // the work starts so concurrent requests cannot all decide to sweep.
  const now = Date.now();
  if (now - lastPruneAt >= PRUNE_INTERVAL_MS) {
    lastPruneAt = now;
    void pruneAbandonedClients().catch((error) => {
      log.failure("Could not prune abandoned OAuth clients", error);
    });
  }
  const body = await c.req.raw
    .clone()
    .json()
    // Not JSON is the client's input, not a failure: the library answers it.
    .catch(() => null);
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return getAuth().handler(authRequest(c));
  }
  const bounded = boundedRegistration(body as Record<string, unknown>);
  const headers = new Headers(c.req.raw.headers);
  headers.delete("content-length");
  const response = await getAuth().handler(
    authRequest(
      c,
      new Request(c.req.raw.url, {
        method: "POST",
        headers,
        body: JSON.stringify(bounded),
      }),
    ),
  );
  // Taken, so every one of them is text: the schema says so.
  if (response.ok) (bounded.redirect_uris as string[]).forEach(warnOfRedirect);
  return response;
});

/** The token endpoint's own refusal, in the shape RFC 6749 section 5.2 gives it. */
const invalidGrant = (c: Context, description: string) => {
  c.header("Cache-Control", "no-store");
  c.header("Pragma", "no-cache");
  return c.json({ error: "invalid_grant", error_description: description }, 400);
};

/**
 * The bound every other auth route has, a hundred in ten seconds from one
 * address, counted here because the library would count it inside the exchange.
 * An exchange holds a lock the whole deployment shares, so a request that is
 * going to be turned away has to be turned away first.
 */
const tokenAttempts = createAttemptLimiter({ max: 100, windowMs: 10_000 });

app.post("/api/auth/mcp/token", async (c) => {
  const { isProduction, trustProxy } = getConfig();
  const caller = countableClientAddress(c.req.raw, c, trustProxy);
  if (isProduction && !(await tokenAttempts.take(`mcp-token:${caller}`))) {
    // The library's own header, so the middleware above counts this 429 with
    // the rest and adds the standard one.
    c.header("X-Retry-After", String(tokenAttempts.retryAfterSeconds));
    return c.json({ message: "Too many requests. Wait a few seconds and try again." }, 429);
  }
  const fields = await tokenFields(c.req.raw);
  const exchange = await exchangeTokens(fields, (holdsSecret) =>
    getAuth().handler(authRequest(c, tokenRequest(c.req.raw, fields, holdsSecret))),
  );
  if (exchange.status === "refused") return exchange.response;
  if (exchange.status === "unknown") {
    return invalidGrant(c, "That code or refresh token was not recognized. Sign in again.");
  }
  const issued = exchange.tokens;
  const accessToken = await issueMcpAccessToken(issued.access_token);
  if (!accessToken) {
    return invalidGrant(c, "That refresh token has already been used. Sign in again.");
  }
  warnOfResource(await tokenResource(c.req.raw), getConfig().baseUrl);
  c.header("Cache-Control", "no-store");
  c.header("Pragma", "no-cache");
  // Named one by one rather than passed through, because the library's reply
  // carries fields 0.2.2's did not and may gain more.
  return c.json({
    access_token: accessToken,
    token_type: issued.token_type,
    expires_in: issued.expires_in,
    refresh_token: issued.refresh_token,
    scope: issued.scope,
    id_token: issued.id_token ? await resignMcpIdToken(issued.id_token) : undefined,
  });
});
app.get("/api/auth/mcp/jwks", async (c) => {
  c.header("Access-Control-Allow-Origin", "*");
  c.header("Cache-Control", "public, max-age=300");
  return c.json(await getMcpJwks());
});
/** The signed-in person, as the services take one. */
const webActor = (identity: { user: { id: string } }): Actor => ({
  userId: identity.user.id,
  source: "web",
});

app.get("/api/auth/mcp/authorize", async (c) => {
  const parameters = authorizeParameters(new URL(c.req.raw.url));
  const clientId = parameters.get("client_id");
  if (clientId) await adoptClient(clientId);
  const response = await getAuth().handler(authRequest(c, authorizeRequest(c.req.raw, parameters)));
  const location = response.headers.get("location");
  const page = pagePath(location, getConfig().baseUrl);
  if (page === "/sign-in" || page === "/oauth/consent") {
    // Again, because an agent 0.2.2 registered will not be back to register.
    warnOfRedirect(parameters.get("redirect_uri") ?? "");
    warnOfResource(new URL(c.req.raw.url).searchParams.getAll("resource"), getConfig().baseUrl);
  }
  // Two of the library's redirects are to pages of ours, and it writes the
  // whole request into both with a signature and a clock. The sign-in page
  // sends its parameters back here once somebody has signed in, so it gets the
  // ones that mean something and can take as long as it likes.
  if (page === "/sign-in") {
    parameters.set("prompt", "consent");
    return c.redirect(`/sign-in?${parameters}`);
  }
  if (page !== "/oauth/consent") return response;
  const identity = await getWebIdentity(c.req.raw.headers);
  if (!identity) return c.redirect(`/sign-in?${parameters}`);
  const scope = parameters.get("scope")!;
  const consentCode = await openConsentRequest(webActor(identity), {
    clientId: clientId!,
    scopes: scopeList(scope),
    redirectURI: parameters.get("redirect_uri")!,
    signedQuery: new URL(location!, getConfig().baseUrl).search.slice(1),
  });
  const consent = new URLSearchParams({ consent_code: consentCode, client_id: clientId!, scope });
  return c.redirect(`/oauth/consent?${consent}`);
});

/**
 * Where an approval sends the code, as a person can recognize it.
 *
 * The host of the redirect URI the authorize request was checked against,
 * because registration is open and a client may call itself anything: the
 * name on the screen is the client's own claim, and the host is where the
 * code actually goes. Only for `http` and `https` is that a site, though:
 * `myapp://chatgpt.com/cb` goes to whichever program on the machine owns
 * `myapp:`, so any other scheme is shown with its scheme in front, and one
 * with no host at all by its scheme alone. Loopback is said separately, and
 * only over http, because it is the one host that names no site: a program on
 * the person's own machine.
 */
export function redirectDestination(redirectURI: string | null) {
  if (!redirectURI) return { redirectHost: null, redirectIsLoopback: false };
  let parsed: URL;
  try {
    parsed = new URL(redirectURI);
  } catch {
    return { redirectHost: null, redirectIsLoopback: false };
  }
  const host = parsed.hostname;
  const scheme = parsed.protocol.replace(/:$/, "");
  const web = scheme === "http" || scheme === "https";
  return {
    redirectHost: web ? host : host ? `${scheme}://${host}` : scheme,
    redirectIsLoopback: web && isLoopbackHostname(host),
  };
}

const consentNotPending = (c: Context) =>
  c.json(
    transportError(
      "CONSENT_NOT_PENDING",
      "That authorization request has expired or was already answered.",
    ),
    404,
  );
const consentNotYours = (c: Context) =>
  c.json(
    transportError(
      "CONSENT_NOT_YOURS",
      "That authorization request was started by a different account.",
    ),
    403,
  );

/**
 * What the consent screen is being asked to approve.
 *
 * The client name and scopes come from the stored authorize request rather
 * than from the query string, because the query string is whatever the link
 * said: one naming a familiar client and `ledger:read` would display exactly
 * that while the record it approves grants something else. Only the record the
 * consent code names says what is really being granted.
 */
app.get("/api/auth/oauth2/consent-request", async (c) => {
  const identity = await getWebIdentity(c.req.raw.headers);
  if (!identity) {
    return c.json(transportError("UNAUTHORIZED", "Sign in is required"), 401);
  }
  const found = await readConsentRequest(webActor(identity), c.req.query("consent_code") ?? "");
  if (found.status === "not_pending") return consentNotPending(c);
  if (found.status === "not_yours") return consentNotYours(c);
  const { clientId, scopes, redirectURI } = found.request;
  return c.json({
    clientId,
    clientName: (await clientName(clientId)) ?? "An unnamed MCP client",
    scopes,
    // What this very client was let do before, so the screen can start from
    // the answer they already gave. By its id and never by its name: anything
    // can call itself Claude, and would be offered what Claude was given.
    grantedScopes: await grantedScopes(webActor(identity), clientId),
    ...redirectDestination(redirectURI),
    // Which ledger is being granted. A browser still signed in to one account
    // approves for that account, which is easy to miss when the client was
    // started for another — a reviewer's, say.
    accountEmail: identity.user.email,
  });
});

// Answering an authorization, which has to be done by the person it belongs to.
// Consent is forced on for every client here, so this screen is the only gate,
// and `answerConsentRequest` is what holds it.
//
// `access` is how far into the ledger they chose to let it. One this server
// does not know is refused rather than read as no choice, which would grant
// everything that was asked.
app.post("/api/auth/oauth2/consent", async (c) => {
  const identity = await getWebIdentity(c.req.raw.headers);
  if (!identity) {
    return c.json(transportError("UNAUTHORIZED", "Sign in is required"), 401);
  }
  const body: { accept?: unknown; access?: unknown; consent_code?: unknown } | null =
    await c.req.raw
      .clone()
      .json()
      // Not JSON is the client's input, not a failure: there is no code in it.
      .catch(() => null);
  const code = typeof body?.consent_code === "string" ? body.consent_code : "";
  const accepted = body?.accept === true;
  const tier = chosenTier(body?.access);
  if (body?.access !== undefined && !tier) {
    return c.json(
      transportError("INVALID_ACCESS", "Choose what this agent may do and try again."),
      400,
    );
  }
  const answered = await answerConsentRequest(webActor(identity), code, accepted, tier, (granted) =>
    getAuth().handler(authRequest(c, consentRequest(c.req.raw, accepted, granted))),
  );
  if (answered.status === "not_pending") return consentNotPending(c);
  if (answered.status === "not_yours") return consentNotYours(c);
  const { response } = answered;
  if (!response.ok) return response;
  const { url } = (await response.json()) as { url: string };
  return c.json({ redirectURI: url });
});

// Both discovery documents under the auth base path as well as at the root,
// because that is where the 401 from `/mcp` has always sent a client, and where
// 0.2.2 answered. Registered above the catch-all because Hono runs matching
// handlers in registration order and the catch-all answers; and through an
// arrow, because the two are declared further down and a bare reference here
// would be read before its initializer has run.
app.get("/api/auth/.well-known/oauth-protected-resource", (c) => protectedResourceMetadata(c));
app.get("/api/auth/.well-known/oauth-authorization-server", (c) => authorizationServerMetadata(c));

/**
 * Everything else the OAuth library publishes, answered as though it did not.
 *
 * It registers some thirty routes: a second registration endpoint, client and
 * consent management, introspection, a token for any signed-in session, key and
 * discovery documents of its own. Nothing here calls one from outside, and each
 * would be a way to an agent's access that does not pass through the checks
 * above. They are refused by prefix rather than by name, so one a later version
 * adds is refused too, and `tests/oauth-surface.test.ts` asks the library for
 * its list and tries every one.
 */
const noSuchEndpoint: Handler = (c) => c.json(transportError("NOT_FOUND", "No such endpoint"), 404);
for (const path of [
  "/api/auth/mcp/*",
  "/api/auth/oauth2/*",
  "/api/auth/admin/*",
  "/api/auth/.well-known/*",
  "/api/auth/jwks",
  "/api/auth/token",
]) {
  app.all(path, noSuchEndpoint);
}
app.on(["GET", "POST"], "/api/auth/*", (c) => getAuth().handler(authRequest(c)));
/**
 * What each discovery document says this deployment supports.
 *
 * They answer two different questions and so give two different answers. RFC
 * 8414's `scopes_supported` is what the authorization server accepts, and
 * `/authorize` accepts all seven, so naming all seven there is true.
 *
 * RFC 9728's is the one a client builds its scope request from — the MCP SDK
 * joins `scopes_supported` verbatim and prefers it to the client's own
 * configured scope — so publishing every tier there means a fresh connection
 * asks for write access it may have no use for, which the security document
 * names by hand as a thing worth fixing.
 *
 * **It is not fixed here, and that is deliberate.** Narrowing this to
 * `ledger:read` is a behavior change for anybody who re-authorizes after
 * upgrading: they would come back read-only and regain write only if their
 * client implements the RFC 6750 step-up. The MCP SDK does; a client written
 * against an older SDK, or by hand, may not, and would lose the ability to
 * write with nothing on screen saying why. An upgrade that quietly takes a
 * capability away is the kind this project does not ship.
 *
 * So both documents name all seven, as they did before. What did land is the
 * half that costs nobody anything: an under-scoped tool call now answers with
 * an `insufficient_scope` challenge naming the tier it needs, so a client that
 * *does* ask for less has a way back up. Narrowing the first ask belongs in a
 * release that can carry the change, with the step-up already in the field.
 */
const resourceScopes = OAUTH_SCOPES;
const discoveryHeaders = (c: Context) => {
  // Discovery is read by clients that are not browsers and have no origin to
  // speak of.
  c.header("Access-Control-Allow-Origin", "*");
  c.header("Cache-Control", "public, max-age=300");
};

/**
 * Written out rather than taken from the library, whose own document names its
 * own endpoints, a userinfo and an introspection route among them that nobody
 * here can reach. A document that names a dead endpoint is believed.
 */
const authorizationServerMetadata = (c: Context) => {
  discoveryHeaders(c);
  const { baseUrl } = getConfig();
  return c.json({
    issuer: baseUrl,
    authorization_endpoint: `${baseUrl}/api/auth/mcp/authorize`,
    token_endpoint: `${baseUrl}/api/auth/mcp/token`,
    jwks_uri: `${baseUrl}/api/auth/mcp/jwks`,
    registration_endpoint: `${baseUrl}/api/auth/mcp/register`,
    scopes_supported: OAUTH_SCOPES,
    response_types_supported: ["code"],
    response_modes_supported: ["query"],
    grant_types_supported: ["authorization_code", "refresh_token"],
    // An authorization's answer names its issuer, so a client that talks to
    // several servers can tell which one is replying (RFC 9207).
    authorization_response_iss_parameter_supported: true,
    acr_values_supported: ["0"],
    subject_types_supported: ["public"],
    id_token_signing_alg_values_supported: ["RS256"],
    // What registration actually does. `boundedRegistration` makes every
    // client public, whatever method it asked for, so advertising the two
    // secret-based methods invited a client to register as confidential and
    // then be told it was not. ChatGPT is the client where whether that
    // override is accepted is unconfirmed; saying "none" alone removes the
    // question, and a client that looks for "none" still finds it.
    token_endpoint_auth_methods_supported: ["none"],
    code_challenge_methods_supported: ["S256"],
    claims_supported: [
      "sub",
      "iss",
      "aud",
      "exp",
      "nbf",
      "iat",
      "jti",
      "email",
      "email_verified",
      "name",
    ],
  });
};

const protectedResourceMetadata = (c: Context) => {
  discoveryHeaders(c);
  const { baseUrl } = getConfig();
  return c.json({
    resource: `${baseUrl}/mcp`,
    authorization_servers: [baseUrl],
    jwks_uri: `${baseUrl}/api/auth/mcp/jwks`,
    scopes_supported: resourceScopes,
    bearer_methods_supported: ["header"],
    resource_signing_alg_values_supported: ["RS256"],
  });
};

app.get("/.well-known/oauth-authorization-server", authorizationServerMetadata);
app.get("/.well-known/oauth-protected-resource", protectedResourceMetadata);

// RFC 9728 puts the resource's own path after the well-known segment, so a
// client told the resource is <origin>/mcp looks here first. It is the same
// document; answering only at the root left the single-page app returning its
// HTML with a 200, which a client cannot parse and will not retry.
app.get("/.well-known/oauth-protected-resource/mcp", protectedResourceMetadata);
app.get("/.well-known/oauth-authorization-server/mcp", authorizationServerMetadata);
// And with the slash, for the same reason the transport accepts one.
app.get("/.well-known/oauth-protected-resource/mcp/", protectedResourceMetadata);
app.get("/.well-known/oauth-authorization-server/mcp/", authorizationServerMetadata);

// This deployment issues id tokens, so a client that discovers the OpenID way
// rather than the OAuth way is asking a fair question and gets the same answer.
app.get("/.well-known/openid-configuration", authorizationServerMetadata);
app.get("/.well-known/openid-configuration/mcp", authorizationServerMetadata);
app.get("/.well-known/openid-configuration/mcp/", authorizationServerMetadata);

// OpenAI's app portal proves control of the MCP host by fetching this and
// comparing the body with the token it issued, byte for byte: the token and
// nothing else, not JSON, so `c.text` rather than `c.json` and no trailing
// newline. Unset, it is one more path nobody here publishes and answers the
// same 404 as the catch-all below, read per request so setting it needs a
// restart and nothing else.
app.get("/.well-known/openai-apps-challenge", (c) => {
  const token = getConfig().openaiAppsChallenge;
  if (!token) {
    return c.json({ error: "not_found", error_description: "No metadata is published here" }, 404);
  }
  return c.text(token, 200, {
    "Content-Type": "text/plain; charset=utf-8",
    "Cache-Control": "no-store",
  });
});

// Anything else under /.well-known belongs to a protocol nobody here speaks.
// Say so, rather than letting the catch-all hand back an HTML page that a
// client will try to parse as JSON.
app.all("/.well-known/*", (c) =>
  c.json({ error: "not_found", error_description: "No metadata is published here" }, 404),
);

const authenticatedMcpBodyLimit = boundRequestBody({
  maxBytes: (context) => requestBodyLimit(context.req.path),
});
/**
 * The endpoint answers on `/mcp` and on `/mcp/`.
 *
 * They are different paths to a router, and only the first was registered, so a
 * client configured with the trailing slash got a bare 404 from the catch-all
 * after completing OAuth perfectly well. The grant appeared in Settings, the
 * token was valid, and every call failed on a route that did not exist. A
 * trailing slash is the most ordinary thing in the world to paste, so it is
 * accepted rather than corrected.
 *
 * `/mcp` stays the canonical form: it is what discovery advertises and what the
 * audience on every token is bound to, neither of which depends on the path a
 * request happened to arrive on.
 */
app.all("/mcp/", (c) => mcpTransport(c));
app.all("/mcp", (c) => mcpTransport(c));

/** The refusals this endpoint makes itself are JSON-RPC, which is all an MCP client can parse. */
async function refuseMcp(
  c: Context,
  status: 400 | 401 | 403 | 413,
  error: Record<string, unknown>,
) {
  await rejectRequestBody(c);
  return new Response(
    JSON.stringify({ jsonrpc: "2.0", error: { code: -32000, ...error }, id: null }),
    { status, headers: { "Content-Type": "application/json", Connection: "close" } },
  );
}

const bearerToken = (c: Context) =>
  /^bearer +(.+)$/i.exec(c.req.raw.headers.get("authorization") ?? "")?.[1];

/**
 * Where to sign in and what to ask for, for a caller with no token that works.
 *
 * `scope` is there because a client that takes its scopes from the challenge,
 * or sends none, otherwise gets the default grant: the read tools and no
 * refresh token, because refresh tokens need `offline_access`. Docker's gateway
 * reads nothing else, and the MCP authorization spec says a server SHOULD name
 * it here. The value is the same seven both discovery documents advertise, for
 * the reason given above them: a narrower first ask would leave anybody whose
 * client follows the challenge reconnecting read-only after an upgrade.
 */
const signInChallenge = (error?: "invalid_token") =>
  `Bearer ${error ? `error="${error}", ` : ""}resource_metadata="${getConfig().baseUrl}/api/auth/.well-known/oauth-protected-resource", scope="${resourceScopes.join(" ")}"`;

async function mcpTransport(c: Context<{ Variables: Variables }>) {
  // Only an audience-bound JWT this deployment signed names a grant, so the
  // opaque token inside one, or a header with no scheme at all, is no way in.
  const presented = bearerToken(c);
  const session = presented ? await sessionForMcpToken(presented) : null;
  // `invalid_token` only where one was sent: it is what tells a client whose
  // token ran out to use its refresh token rather than start over, and RFC 6750
  // says a request that carried none is to be given no error at all.
  if (!session) return unauthorizedMcp(c, presented ? "invalid_token" : undefined);
  const identity = await actorFromMcpSession(session);
  if (!identity) {
    return refuseMcp(c, 403, {
      message: "This token's account cannot reach the ledger. Connect again.",
    });
  }
  let handled: Response | undefined;
  const limited = await authenticatedMcpBodyLimit(c, async () => {
    handled = await onBehalfOf(identity.actor.userId, () =>
      handleMcpRequest(c.req.raw, identity.actor, identity.scopes),
    );
  });
  if (limited) {
    // The limiter is shared with the REST routes and refuses in their envelope,
    // which an MCP client cannot read. The same refusal and the same status.
    const { error } = (await limited.json()) as ApiErrorEnvelope;
    return refuseMcp(c, limited.status as 400 | 413, {
      message: error.message,
      data: { code: error.code, ...(error.details ? { details: error.details } : {}) },
    });
  }
  return handled ?? new Response(null, { status: 500 });
}

/**
 * The 401 `/mcp` answers with. The body repeats the challenge for clients that
 * cannot read headers.
 */
async function unauthorizedMcp(c: Context, error?: "invalid_token") {
  const challenge = signInChallenge(error);
  const response = await refuseMcp(c, 401, {
    message: "Unauthorized: Authentication required",
    "www-authenticate": challenge,
  });
  response.headers.set("WWW-Authenticate", challenge);
  response.headers.set("Access-Control-Expose-Headers", "WWW-Authenticate");
  return response;
}

/**
 * Where Stripe tells this deployment what happened.
 *
 * Registered only when Stripe is configured, the way `/metrics` is registered
 * only when metrics are on: a deployment that sells nothing has no such route
 * rather than a route that refuses, and nothing about its surface changes by
 * upgrading into this release.
 *
 * Mounted outside `/api/v1` deliberately. Everything under that prefix is
 * guarded by `protectBrowserMutation`, which refuses a mutation whose `Origin`
 * is not this app — and a webhook has no `Origin` at all, so it would be
 * refused 403 before it was ever read. It sits beside `/api/auth/mcp/token` for
 * the same reason: both are real callers that are not browsers.
 *
 * The shape of the handler is the design. The Stripe read happens before any
 * transaction opens, so no lock is held across a network call; the claim and
 * the write then commit together, so a failure between them rolls both back and
 * Stripe's retry does the work rather than being swallowed by the dedupe.
 *
 * Every deliberate no-op answers 2xx. A non-2xx tells Stripe to retry, and
 * Stripe delays finalization of *every* auto-collection invoice on the account
 * for up to 72 hours while it does — so "this event is not mine" must never be
 * spelled as a failure. Only a genuine inability to find out answers 5xx.
 */
if (getConfig().billing) {
  app.post("/api/billing/webhook", async (c) => {
    /**
     * Every exit leaves through here, and that is why it is a function rather
     * than a counter line copied onto each `return`.
     *
     * Five of the exits answer the same `200 {"received":true}`, so the generic
     * HTTP counter above cannot tell them apart and four of them wrote nothing
     * to the log either. Routing the answer through one place makes "counted
     * exactly once" structural: a branch added later cannot return without
     * naming what it did, because there is no other way out.
     *
     * `outcome` is the branch's name and nothing else. Not the customer, not
     * the event id, not the event type — that last one is Stripe's vocabulary
     * rather than a closed set, and it grows whenever Stripe ships an event,
     * which is a series per event type on the one route whose body an
     * unauthenticated caller supplies.
     */
    const answered = (outcome: string, acted: boolean) => {
      billingWebhookDeliveries.inc({ outcome });
      return c.json({ received: true, acted });
    };

    const raw = await c.req.text();
    let event;
    try {
      event = stripeEventFrom(raw, c.req.header("stripe-signature"));
    } catch {
      // Counted, not explained. The body is attacker-reachable until this
      // succeeds, so neither the log line nor the response says what was wrong
      // with the signature — an oracle that tells you how close you were is
      // worth more to somebody guessing than to an operator.
      log.warn("Refused a Stripe delivery whose signature did not verify");
      billingWebhookDeliveries.inc({ outcome: "signature_refused" });
      return c.json(transportError("INVALID_SIGNATURE", "Signature verification failed"), 400);
    }

    const customerId = stripeCustomerIdForEvent(event);

    // A customer Stripe no longer has. The subscriptions it owned were
    // canceled by the same action and arrive as their own deliveries, so all
    // that is left here is the mapping — which, kept, would make the next
    // attempt to subscribe fail against a customer that does not exist.
    if (event.type === "customer.deleted" && customerId) {
      const outcome = await applyCustomerDeletion(customerId, event);
      return answered("customer_deleted", outcome === "written");
    }

    // A card saved in a browser that then went away — a 3-D Secure redirect
    // that came back somewhere else, or a tab closed on the confirmation. The
    // request path normally does this; without the delivery as a second route
    // the card would stay attached and unused.
    if (event.type === "setup_intent.succeeded" && customerId) {
      const owner = await userForStripeCustomer(customerId);
      // The same `unknown_customer` as the subscription path's, because it is
      // the same fact: a customer this deployment never mapped. Counted under
      // one name so an operator watching that series sees every delivery it
      // happened to, rather than the half that reached the later branch.
      if (!owner) return answered("unknown_customer", false);
      const outcome = await applySetupIntentSucceeded(owner, event);
      return answered("payment_method_pinned", outcome === "written");
    }

    // Money moved and no entitlement did. Said out loud because the decision
    // these need is a person's — `docs/billing-operations.md` — and not claimed,
    // because nothing was done that a retry would repeat harmfully.
    if (isNoteworthyEvent(event.type)) {
      log.info(`A Stripe ${event.type} delivery arrived and changed no entitlement`);
      return answered("noteworthy", false);
    }

    const subscriptionId = subscriptionIdForEvent(event);
    // An event this route has no branch for and which names no subscription to
    // re-read. Its own name rather than folded into `noteworthy`: this is the
    // exit a Stripe endpoint subscribed to more than it needs takes, and an
    // operator who sees it climbing can narrow the endpoint, while one whose
    // `noteworthy` climbs has money to look at.
    if (!subscriptionId) return answered("ignored", false);

    const userId = customerId ? await userForStripeCustomer(customerId) : null;
    if (!userId) {
      // A customer this deployment has never heard of — created in Stripe's
      // dashboard, or belonging to a different deployment sharing the account.
      // Acknowledged and not claimed, so an operator who later maps it can
      // replay the event rather than find it marked handled.
      log.info("Ignored a Stripe delivery for a customer this deployment does not know");
      return answered("unknown_customer", false);
    }

    const snapshot = await fetchSubscriptionSnapshot(subscriptionId);
    const outcome = await applyStripeDelivery(userId, event, snapshot);
    return answered("reconciled", outcome === "written");
  });
}

/**
 * One field of a violation report, made safe to put in a line of a log.
 *
 * The body is attacker-controlled: anybody who can reach this path can post
 * whatever they like, and the browser's own reports carry URLs from pages this
 * app does not control. Newlines would let one report write several log lines —
 * a forged "error" among them — and an unbounded string would let one request
 * fill a disk. Neither is exotic; both are what an unsanitized log line is for.
 */
const field = (value: unknown) => {
  if (typeof value !== "string" || value === "") return "something";
  // Control characters out, length capped. A blocked URI long enough to be
  // truncated has already said which host it was.
  return value.replaceAll(/[\u0000-\u001f\u007f]/g, " ").slice(0, 200);
};

/**
 * The directive a violation report names, as one of `CSP_DIRECTIVES`.
 *
 * The effective directive first, in both spellings, because that is the one a
 * browser names on its own terms — `script-src-elem` — where the older
 * `violated-directive` may carry the whole directive with its sources after
 * it. Only the first word is read, and only an exact match from the list
 * becomes a label: whatever else is posted here, however it is spelled, is
 * `other`, so the caller chooses which of a fixed set of series moves and
 * never what a series is called.
 */
function cspDirectiveLabel(violation: Record<string, unknown>): CspDirective {
  const named =
    violation["effective-directive"] ??
    violation["effectiveDirective"] ??
    violation["violated-directive"];
  if (typeof named !== "string") return "other";
  const directive = named.trim().split(/\s/, 1)[0]!.toLowerCase();
  return CSP_DIRECTIVES.find((known) => known === directive) ?? "other";
}

/**
 * Where a browser posts what the policy would have blocked.
 *
 * Registered only while `SB_CSP_REPORT_ONLY` is on, the way `/metrics` and the
 * Stripe webhook are: a deployment that is not rehearsing has no such route
 * rather than one that accepts anything posted to it.
 *
 * Outside `/api/v1` and above its guards, and that is forced rather than
 * chosen. A violation report is sent by the browser with no `Origin` this app
 * would recognize and a content type of its own — `application/csp-report` or
 * `application/reports+json`, never `application/json` — so under
 * `protectBrowserMutation` every report would be refused before it was read,
 * and the rehearsal would produce silence indistinguishable from a clean run.
 *
 * Always 204, for the same reason the Stripe webhook always answers 2xx: this
 * is a one-way message and there is nobody to tell about a failure.
 */
if (getConfig().cspReportOnly) {
  app.post(CSP_REPORT_PATH, async (c) => {
    // A report that is not JSON is a browser's input, not a failure here.
    const report = await c.req.json().catch(() => null);
    // Both shapes. The deprecated `report-uri` sends `{"csp-report": {...}}` and
    // the `report-to` replacement sends an array of `{type, body}`, and this
    // asks for both because which one arrives depends on the browser.
    const bodies: unknown[] = Array.isArray(report)
      ? report.map((entry) => (entry as { body?: unknown })?.body)
      : [(report as { "csp-report"?: unknown })?.["csp-report"] ?? report];
    for (const body of bodies) {
      const violation = body as Record<string, unknown> | null;
      if (!violation) continue;
      cspViolations.inc({ directive: cspDirectiveLabel(violation) });
      // Three fields and no more. A report also carries the full URL of the
      // document, which on this app is a path that can name an account or a
      // transaction id, and the source file and line of whatever triggered it.
      // The two that matter for deciding a policy are what was blocked and
      // which rule blocked it.
      log.info(
        `Content security policy would have blocked ${field(
          violation["blocked-uri"] ?? violation["blockedURL"],
        )} under ${field(violation["violated-directive"] ?? violation["effectiveDirective"])}`,
      );
    }
    return c.body(null, 204);
  });
}

/**
 * The authorized-sellers file, derived rather than configured.
 *
 * An ad is only paid for if the domain serving it declares who may sell its
 * inventory, at `/ads.txt`, in plain text, at the root. Without it AdSense
 * treats the inventory as unauthorized and the operator earns nothing — which
 * is the whole point of the feature failing silently.
 *
 * Derived from the publisher id rather than asked for, because there is exactly
 * one correct answer for a deployment whose only ad partner is AdSense, and
 * asking an operator to write a file they have never heard of is asking them to
 * get it wrong. It cannot ship *in* the image for the same reason the publisher
 * id cannot: one image serves every operator.
 *
 * Note the id loses its `ca-` prefix here. `ca-pub-…` is the ad code's spelling
 * and `pub-…` is this file's; using the wrong one is a file that parses and
 * authorizes nobody. The trailing constant is Google's own certification
 * authority id, the same for every publisher.
 *
 * An operator selling through other partners as well needs more lines than
 * this, and `docs/monetization.md` says to serve their own file at the edge
 * rather than pretending this setting could carry them.
 */
if (adsEnabled()) {
  app.get("/ads.txt", (c) => {
    const ads = getConfig().ads;
    const publisher = ads ? ads.clientId.replace(/^ca-/, "") : "";
    return c.text(`google.com, ${publisher}, DIRECT, f08c47fec0942fa0\n`, 200, {
      "Content-Type": "text/plain; charset=utf-8",
      // Crawled rather than browsed, and a stale answer costs revenue while a
      // fresh one costs nothing. An hour is what Google's own guidance asks of
      // a publisher changing partners.
      "Cache-Control": "public, max-age=3600",
    });
  });
}

/**
 * When they were deprecated, and when they stop answering.
 *
 * `Deprecation` carries a date rather than `true`: RFC 9745 supersedes the
 * draft that spelled it as a boolean, and its value "MUST be a Date as per
 * Section 3.3.7 of RFC 9651", which on the wire is `@` and seconds since the
 * epoch. The first version of this shipped `true`, which is the draft nobody
 * implements anymore.
 *
 * The sunset is 188 days after the deprecation, which clears the ninety days
 * and the one minor release `docs/standards/http.md` asks for. It was a date in
 * the past for a while — a window that had closed before the release carrying
 * it shipped, which tells a client the path is already gone while it is still
 * answering. `tests/http-route-table.test.ts` now reads both values as dates and
 * fails once the sunset is in the past, so the day it expires is a decision
 * somebody makes rather than a promise that quietly went stale.
 */
const RENAMED_PATH_DEPRECATION = "@1787616000";
const RENAMED_PATH_SUNSET = "Mon, 01 Mar 2027 00:00:00 GMT";
/**
 * The changelog entry, not the changelog. `http.md` asks the `deprecation`
 * relation to point at the entry that announced the change, and the whole file
 * is three thousand lines of every other change; the release heading is the
 * nearest anchor GitHub generates.
 */
const RENAMED_PATH_CHANGELOG =
  "https://github.com/thtmnisamnstr/simple-balance/blob/main/CHANGELOG.md#016---2026-09-12";

/**
 * The four paths renamed in 0.1.6, still answering on their old spelling.
 *
 * `/api/v1` was cookie-only and same-origin then, so the argument for renaming
 * rather than deprecating was that the only client which could be calling the
 * old ones shipped in the same image. That was true of *that* image and not of
 * the one already running: a browser tab left open across the upgrade would have met a 404 on
 * the first archive or bulk delete somebody tried, indistinguishable from a bug.
 *
 * Each old path is registered against the same handler as its replacement. Not
 * a redirect — an old tab cannot rewrite its own URLs, so a 307 would cost a
 * round trip to say something it cannot act on.
 */
const RENAMED_PATHS: readonly { method: string; path: string; successor: string }[] = [
  {
    method: "POST",
    path: "/api/v1/accounts/:id/archive",
    successor: "/api/v1/accounts/:id/archived",
  },
  {
    method: "POST",
    path: "/api/v1/categories/:id/archive",
    successor: "/api/v1/categories/:id/archived",
  },
  {
    method: "POST",
    path: "/api/v1/staged-transactions/delete",
    successor: "/api/v1/staged-transactions/bulk-delete",
  },
  {
    method: "GET",
    path: "/api/v1/staged/:id/duplicate",
    successor: "/api/v1/staged-transactions/:id/duplicate",
  },
];

const renamedPathPatterns = RENAMED_PATHS.map((renamed) => ({
  ...renamed,
  pattern: new RegExp(`^${renamed.path.replace(":id", "([^/]+)")}$`),
}));

/**
 * Where this request should have gone, if it came in on an old spelling.
 *
 * With the id it was sent with, rather than the `{id}` template the first
 * version linked: a brace is not allowed in a URI reference (RFC 3986), so the
 * `successor-version` link was one no client could follow. Encoded, because
 * the segment is whatever the caller sent and a `>` or `,` in it would end the
 * link early.
 */
function renamedPathSuccessor(method: string, path: string): string | null {
  const asked = method === "HEAD" ? "GET" : method;
  for (const renamed of renamedPathPatterns) {
    if (renamed.method !== asked) continue;
    const match = renamed.pattern.exec(path);
    if (match) return renamed.successor.replace(":id", encodeURIComponent(match[1] ?? ""));
  }
  return null;
}

/** A route by the name it has now, for one asked for by the name it used to have. */
const currentSpelling = (route: string) => {
  const renamed = RENAMED_PATHS.find(({ method, path }) => `${method} ${path}` === route);
  return renamed ? `${renamed.method} ${renamed.successor}` : route;
};
const scopeFor = (route = "") => ROUTE_SCOPES.get(currentSpelling(route));

/**
 * What every `/api/v1` response says about itself, said before anything can
 * refuse the request.
 *
 * Both used to be set later — `no-store` inside the session check and the
 * deprecation headers by a middleware on each old route — so the refusals that
 * come first went out without them: a cross-origin 403 or a 415 could be held
 * by a cache, and a 401 on an old spelling did not say the spelling was going.
 * The 401 is the one an old tab is likeliest to meet, since it is what a tab
 * left open across an upgrade gets once its session lapses. One middleware, and
 * first, is also what `http.md` §Deprecation asks: one place sets both headers,
 * never a route.
 */
app.use("/api/v1/*", async (c, next) => {
  // Everything below this line is somebody's ledger, and a browser reaches it
  // with a cookie rather than an Authorization header, so nothing stops a shared
  // cache or a browser's back-forward store holding on to it by default. Said
  // once here rather than remembered on every route.
  c.header("Cache-Control", "no-store");
  const successor = renamedPathSuccessor(c.req.method, c.req.path);
  if (successor) {
    c.header("Deprecation", RENAMED_PATH_DEPRECATION);
    c.header("Sunset", RENAMED_PATH_SUNSET);
    // Two relations, because they answer different questions: `successor-version`
    // is where to go instead, and `deprecation` is where to read why.
    c.header(
      "Link",
      `<${successor}>; rel="successor-version", <${RENAMED_PATH_CHANGELOG}>; rel="deprecation"`,
    );
  }
  await next();
});

/**
 * A program holding an agent's token, let in on the scopes that token has.
 *
 * Asked before the same-origin check, because that check is about a browser
 * sending a cookie nobody meant it to, and a token is only ever sent on purpose.
 *
 * A token that is no good here leaves a browser's request a browser's, origin
 * check and all: a proxy in front may put a bearer of its own on everything it
 * forwards, and the app behind one worked before this was read. Our own session
 * cookie is what says it is a browser, because a program behind a load balancer
 * holds cookies too, and has to be told that its token ran out.
 */
app.use("/api/v1/*", async (c, next) => {
  const presented = bearerToken(c);
  if (!presented) return next();
  const session = await sessionForMcpToken(presented);
  const route = routeOf(c);
  const required = scopeFor(route);
  if (!session) {
    if (!required || getSessionCookie(c.req.raw)) return next();
    return refuseProgram(c, 401, "This token has expired, was revoked, or is not for here.", {
      challenge: signInChallenge("invalid_token"),
    });
  }
  const grant = await actorFromMcpSession(session);
  if (!grant) {
    return refuseProgram(c, 403, "This token's account cannot reach the ledger. Connect again.");
  }
  if (route && !required) {
    return refuseProgram(c, 403, "Only somebody signed in to the browser app can do this.");
  }
  if (required && !satisfiesToolScope(grant.scopes, required)) {
    return refuseProgram(
      c,
      403,
      `This needs the ${required} scope, which this token was not granted.`,
      {
        challenge: `Bearer error="insufficient_scope", scope="${stepUpScope(required)}"`,
        details: { requiredScope: required },
      },
    );
  }
  c.set("program", { ...grant.actor, source: "http" });
  c.set("mayDecide", grant.scopes.has("ledger:write"));
  await next();
});

async function refuseProgram(
  c: Context<AppEnv>,
  status: 401 | 403,
  message: string,
  { challenge, details }: { challenge?: string; details?: Record<string, unknown> } = {},
) {
  await rejectRequestBody(c);
  if (challenge) c.header("WWW-Authenticate", challenge);
  return c.json(
    transportError(status === 401 ? "UNAUTHORIZED" : "FORBIDDEN", message, details),
    status,
  );
}

app.use(
  "/api/v1/*",
  protectBrowserMutation({
    allowedOrigin: getConfig().baseUrl,
    allowedContentTypes: new Set(["application/json"]),
    requireContentType: true,
    carriesToken: (context) => context.get("program") !== undefined,
  }),
);
app.use("/api/v1/*", async (c, next) => {
  const program = c.get("program");
  if (program) {
    c.set("actor", program);
    await onBehalfOf(program.userId, next);
    return;
  }
  const identity = await getWebIdentity(c.req.raw.headers);
  if (!identity) {
    await rejectRequestBody(c);
    // The browser's first question on every load is "is anybody signed in?",
    // and a 401 answering "no" is logged by every browser as a failed request
    // on every signed-out visit. Asked with `optional=true`, "no" is an answer
    // rather than a failure: `200 null`. Opt-in, so a client that has always
    // read the 401 still gets it, and on this one route only, because
    // everywhere else being signed out really is the request failing.
    if (
      c.req.path === "/api/v1/session" &&
      queryBooleanSchema.safeParse(c.req.query("optional") ?? false).data === true
    ) {
      return c.json(null);
    }
    // Only where a token would be let in: naming a way to get one on a route
    // that takes none sends a program off to sign in for nothing.
    if (scopeFor(routeOf(c))) c.header("WWW-Authenticate", signInChallenge());
    // Through `transportError`, as this file's two other "Sign in is required"
    // refusals are: one shape for one refusal, and a construct the error-body
    // check counts, where an envelope spelled inline was neither.
    return c.json(transportError("UNAUTHORIZED", "Sign in is required"), 401);
  }
  c.set("authUser", identity.user);
  c.set("sessionCreatedAt", new Date(identity.session.createdAt));
  c.set("actor", webActor(identity));
  c.set("mayDecide", true);
  await onBehalfOf(identity.user.id, next);
});
app.use(
  "/api/v1/*",
  boundRequestBody({ maxBytes: (context) => requestBodyLimit(context.req.path) }),
);
/**
 * A program is held to the parameters and the fields there are, as an agent is by
 * its tool's schema: a misspelled `dryRun` is otherwise dropped, and the
 * rehearsal it asked for is a write. A browser is not, because a tab left open
 * across an upgrade may send one this release has stopped reading.
 */
const refuseUnknown = (
  sent: object,
  known: readonly string[],
  what: string,
  inside: readonly string[] = [],
) => {
  const keys = Object.keys(sent).filter((key) => !known.includes(key));
  if (keys.length === 0) return;
  throw new z.ZodRealError(
    keys.map((key) => ({
      code: "unrecognized_keys" as const,
      keys: [key],
      // On the key rather than on the whole request, so `field` names it.
      path: [...inside, key],
      message: `This request takes no ${what} called "${key}"`,
    })),
  );
};
/** Only the first of two is read, so the answer would be about that one alone. */
const refuseRepeated = (sent: Partial<Record<string, string[]>>) => {
  const keys = Object.keys(sent).filter((key) => sent[key]!.length > 1);
  if (keys.length === 0) return;
  throw new z.ZodRealError(
    keys.map((key) => ({
      code: "custom" as const,
      path: [key],
      message: `This request gives "${key}" more than once. Send it once`,
    })),
  );
};
app.use("/api/v1/*", async (c, next) => {
  const route = c.get("program") && routeOf(c);
  if (route) {
    refuseUnknown(query(c), ROUTE_QUERIES.get(currentSpelling(route)) ?? [], "query parameter");
    refuseRepeated(c.req.queries());
  }
  await next();
});
type Fields = Record<string, unknown>;
const isFields = (value: unknown): value is Fields =>
  Boolean(value) && typeof value === "object" && !Array.isArray(value);
const fieldsFor = (
  schema: unknown,
  sent: Fields,
): { object: z.ZodObject; known: string[] } | undefined => {
  if (schema instanceof z.ZodOptional) return fieldsFor(schema.unwrap(), sent);
  if (schema instanceof z.ZodObject) return { object: schema, known: Object.keys(schema.shape) };
  if (!(schema instanceof z.ZodDiscriminatedUnion)) return undefined;
  const { discriminator } = schema.def;
  const options = schema.options.flatMap((option) => fieldsFor(option, sent) ?? []);
  const named = options.find(
    ({ object }) => object.shape[discriminator]?.safeParse(sent[discriminator]).success,
  );
  return named && { object: named.object, known: options.flatMap(({ known }) => known) };
};
/**
 * Inside a `draft` and a `mapping` as well. An edit is the whole of an entry, so
 * `note` for `notes` is otherwise an edit that takes the notes off it. What only
 * another type of entry takes is passed over: a template keeps both accounts
 * whatever its type, and its draft is made to be copied into an entry. A draft
 * that is waiting keeps whatever it is sent, and its schema says so.
 */
const refuseUnknownFields = (schema: unknown, sent: unknown, inside: readonly string[] = []) => {
  const fields = isFields(sent) ? fieldsFor(schema, sent) : undefined;
  if (!fields || !isFields(sent)) return;
  const { catchall } = fields.object.def;
  if (catchall && !(catchall instanceof z.ZodNever)) return;
  refuseUnknown(sent, fields.known, "field", inside);
  for (const [field, inner] of Object.entries(fields.object.shape)) {
    refuseUnknownFields(inner, sent[field], [...inside, field]);
  }
};
/** A request's JSON, for a service that checks it against `schema` itself. */
const body = async (c: Context<AppEnv>, schema?: z.ZodType) => {
  const read = await jsonBody(c);
  if (c.get("program")) refuseUnknownFields(schema, read);
  return read;
};
const parsedBody = async <Schema extends z.ZodType>(c: Context<AppEnv>, schema: Schema) =>
  schema.parse(await body(c, schema));

const jsonBody = async (c: Context<AppEnv>) => {
  try {
    return await c.req.json<unknown>();
  } catch {
    // Every mutation reads its body through here, so a truncated or absent one
    // threw past all of them and arrived as a 500 with a stack trace in the log
    // — for what is only ever a malformed request. The same reasoning as
    // `pathId` below.
    throw new TransportError("MALFORMED_BODY", "Request body must be JSON", 400);
  }
};

/**
 * The id out of the path, checked before it reaches a query.
 *
 * Without this an id that is not a uuid travels all the way to PostgreSQL and
 * comes back as a failed cast, which the caller sees as an unexplained 500 and
 * the operator as a stack trace in the log, for what was only ever a mistyped
 * URL. The same reasoning as the date parse in listAccounts.
 */
const pathId = (c: Context<{ Variables: Variables }>) => uuidPathSchema.parse(c.req.param("id"));
const pathReport = (c: Context<{ Variables: Variables }>) =>
  reportNameSchema.parse(c.req.param("report"));
const query = (c: Context<{ Variables: Variables }>) => c.req.query();

/** The parameters that carry a set, which an address writes as one value with commas in it. */
const SET_PARAMETERS = ["accountIds", "tagIds"] as const;

const filterQuery = (c: Context<{ Variables: Variables }>) => {
  const sent: Record<string, string | string[] | undefined> = query(c);
  for (const name of SET_PARAMETERS) {
    const value = sent[name];
    if (typeof value === "string") sent[name] = value.split(",").filter(Boolean);
  }
  return sent;
};
/**
 * A create answers with the row and with where the row now lives.
 *
 * RFC 9110 section 10.2.2 puts the created resource's URI in `Location`, and a
 * public API is where that stops being ceremony: a caller that has just posted
 * eight rows has eight paths without composing each one out of a collection
 * name and a field it has to know is the id.
 *
 * Written once rather than remembered on each of the eight creates, because a
 * route that forgot the header would be indistinguishable from a route that
 * meant not to send one. Additive, so no client that worked against 0.1.5
 * stops working.
 */
const created = <T extends { id: string }>(
  c: Context<{ Variables: Variables }>,
  collection: string,
  row: T,
) => {
  c.header("Location", `/api/v1/${collection}/${row.id}`);
  return c.json(row, 201);
};
/** An import opens accounts and makes categories only for a caller who may decide to. */
const importPowers = (c: Context<AppEnv>) => ({
  mayMutateCategories: c.get("mayDecide"),
  mayCreateAccounts: c.get("mayDecide"),
});
/**
 * `?includeArchived=` read through the shared schema rather than by hand.
 *
 * Five routes compared the raw string with `"true"`, so anything else — `yes`,
 * `1`, `TRUE` — quietly meant false. The schema refuses those instead, which
 * turns a silently wrong answer into one the caller can correct.
 */
const includeArchivedFlag = (c: Context) =>
  queryBooleanSchema.parse(c.req.query("includeArchived") ?? false);

app.get("/api/v1/session", async (c) => {
  // Both halves of one decision, read once: the house ad takes the AdSense
  // slot for whoever it is shown to, so the two fields are never set together.
  const advertising = await getAdvertising(c.get("actor"));
  return c.json({
    user: c.get("authUser"),
    preferences: await getPreferences(c.get("actor")),
    auth: await getUserAuthState(c.get("authUser").id),
    // The plan, its ceiling, and how many places are in use. The count is here
    // rather than derived in the browser because freezing is worked out from
    // the entitlement as well as the rows, so a page holding whichever accounts
    // it happened to fetch cannot arrive at it. The browser invalidates this
    // query when it creates or deletes an account, so the only window in which
    // the number is stale is a second tab — and the server refuses there
    // regardless, which is what makes the disabled button a courtesy rather
    // than the enforcement.
    plan: await getPlanSummary(c.get("actor")),
    // The ad slots this person should see, or null. Decided here rather than in
    // the browser so that a paying subscriber's session carries no ad
    // configuration at all — the page cannot show them an ad by mistake because
    // it was never told how. Absent is the safe reading, which is the direction
    // a bug in this should fail.
    ads: advertising.ads,
    // Whether to show this product's own advertisement for the paid plan, and
    // always sent, false included. A field of its own rather than a kind of
    // `ads`: a bundle from the release before reads `ads` as an AdSense
    // placement and nothing else, so it ignores this name rather than being
    // handed a shape it was never written to tell apart, and a bundle meeting
    // a server from before reads the field's absence as no.
    houseAd: advertising.houseAd,
  });
});
/**
 * The plan tab's five routes, registered only where Stripe is configured.
 *
 * Absent rather than refusing, the way `/metrics` is: a deployment that sells
 * nothing has no billing surface at all, which is both one less thing to
 * misconfigure and an honest answer to anybody probing for one. The browser
 * already knows not to ask — `/api/auth/methods` reports `billingAvailable`.
 *
 * State sub-resources rather than verbs, as `docs/standards/http.md` requires:
 * the subscription and its cancellation are each a thing with a value, and a
 * `PUT` that sets it to what it already is succeeds without doing anything.
 * That is what makes the buttons safe to press twice, on top of the idempotency
 * key each one carries.
 *
 * None of them is on the MCP surface. Starting or stopping a paid subscription
 * is spending somebody's money, and an MCP token is a credential handed to a
 * program — a different class of authority from writing a transaction, and one
 * `AGENTS.md` keeps to a signed-in session alongside account deletion and
 * setting a password.
 */
if (getConfig().billing) {
  app.get("/api/v1/billing", async (c) => c.json(await getBillingStatus(c.get("actor"))));
  app.put("/api/v1/billing/subscription", async (c) =>
    c.json(await setSubscription(c.get("actor"), await body(c))),
  );
  app.put("/api/v1/billing/subscription/cancellation", async (c) =>
    c.json(await setSubscriptionCancellation(c.get("actor"), await body(c))),
  );
  // 200 rather than 201 with a `Location`, unlike every other create here:
  // what this makes lives at Stripe and has no address in this deployment, so a
  // header pointing at one would be pointing at nothing.
  app.post("/api/v1/billing/payment-setups", async (c) =>
    c.json(await createPaymentSetup(c.get("actor"), await body(c))),
  );
  // The second half, and the half without which the first is decoration:
  // confirming a card in the browser attaches it to the customer and changes
  // nothing about what Stripe bills. A route rather than only the
  // `setup_intent.succeeded` delivery, because whether a deployment's dashboard
  // endpoint subscribes to that event is configuration outside this repository
  // — and a card replacement that silently does nothing is exactly the defect
  // this pair exists to close.
  app.post("/api/v1/billing/payment-setups/confirmations", async (c) =>
    c.json(await confirmPaymentSetup(c.get("actor"), await body(c))),
  );
}
app.post("/api/v1/auth/local-password", async (c) => {
  if (!getConfig().localAuthEnabled) {
    throw new AppError("FORBIDDEN", "Local authentication is disabled", 403);
  }
  const parsed = await parsedBody(c, localPasswordSchema);
  const userId = c.get("authUser").id;
  if (await hasLocalPassword(userId)) {
    throw conflict("A local password is already configured. Use the password change action.");
  }
  // A password added here is a second, permanent way into the account, and an
  // account that has only ever signed in with Google has no existing password
  // to confirm against. A recently created session is the re-authentication
  // that is available to every account: whoever is asking has just proved they
  // hold the credential the account already has, rather than only a cookie
  // that has been sitting in a browser since last month.
  if (Date.now() - c.get("sessionCreatedAt").getTime() > FRESH_SESSION_MS) {
    throw new AppError(
      "REAUTHENTICATION_REQUIRED",
      "Sign in again before adding a password, so that a session on its own cannot add one.",
      403,
    );
  }
  try {
    await getAuth().api.setPassword({
      headers: c.req.raw.headers,
      body: { newPassword: parsed.newPassword },
    });
  } catch (error) {
    // The product's own sentence, never the library's: an exception message is
    // written for a stack trace, and this one lands on the settings screen.
    // The narrowed error still reaches the log for the operator.
    log.failure("Setting a password was refused", error);
    throw validationError(
      "The password could not be set. Check the new password meets the length rule and try again.",
    );
  }
  return c.json(await getUserAuthState(userId));
});
app.put("/api/v1/preferences", async (c) =>
  c.json(await setPreferences(c.get("actor"), await body(c, preferencePatchSchema))),
);

// What deleting this account would destroy, and then destroying it. Both are
// reachable only with a session cookie, because that is what every /api/v1 route
// resolves: an MCP token cannot get here, and an agent must never be able to
// delete the person whose ledger it was given a corner of.
app.get("/api/v1/me/data", async (c) => c.json(await summarizeOwnData(c.get("actor"))));

app.delete("/api/v1/me", async (c) =>
  c.json(await deleteOwnAccount(c.get("actor"), await body(c))),
);

// Taking back an agent's access. The same thing is reachable over MCP, where
// listing needs ledger:read and revoking needs ledger:write, so a stolen
// read-only token cannot spend its last minutes locking out the agents it was
// stolen from. Every revocation is written to the audit log either way.
app.get("/api/v1/connected-apps", async (c) => c.json(await listConnectedApps(c.get("actor"))));

app.delete("/api/v1/connected-apps/:clientId", async (c) =>
  c.json(await revokeConnectedApp(c.get("actor"), c.req.param("clientId"))),
);

app.get("/api/v1/accounts", async (c) =>
  c.json(await listAccounts(c.get("actor"), c.req.query("end"), includeArchivedFlag(c))),
);
app.get("/api/v1/accounts/:id/balances", async (c) =>
  c.json(
    await getAccountBalances(
      c.get("actor"),
      pathId(c),
      dateRangeSchema.parse({
        start: c.req.query("start"),
        end: c.req.query("end"),
      }),
    ),
  ),
);
app.get("/api/v1/accounts/:id", async (c) => c.json(await getAccount(c.get("actor"), pathId(c))));
app.post("/api/v1/accounts", async (c) =>
  created(c, "accounts", await createAccount(c.get("actor"), await body(c, accountCreateSchema))),
);
// A collection, not a sub-resource on one account: which accounts stay usable
// is one decision about the set, and a switch per account would make somebody
// pass through a state their plan does not allow to get to one it does.
app.put("/api/v1/accounts/active", async (c) =>
  c.json(await setActiveAccounts(c.get("actor"), await body(c, activeAccountsSchema))),
);
app.put("/api/v1/accounts/:id", async (c) =>
  c.json(await updateAccount(c.get("actor"), pathId(c), await body(c, accountUpdateSchema))),
);
const archiveAccount: Handler<AppEnv> = async (c) => {
  const parsed = await parsedBody(c, versionedMutationSchema.extend({ archived: z.boolean() }));
  return c.json(
    await setAccountArchived(c.get("actor"), pathId(c), parsed.expectedVersion, parsed.archived),
  );
};
app.post("/api/v1/accounts/:id/archived", archiveAccount);
app.post("/api/v1/accounts/:id/archive", archiveAccount);
app.delete("/api/v1/accounts/:id", async (c) => {
  const parsed = await parsedBody(c, versionedMutationSchema);
  return c.json(await deleteAccount(c.get("actor"), pathId(c), parsed.expectedVersion));
});

app.get("/api/v1/accounts/:id/reconciliations", async (c) =>
  c.json(await listReconciliations(c.get("actor"), pathId(c), query(c))),
);
app.post("/api/v1/accounts/:id/reconciliations", async (c) =>
  created(
    c,
    "reconciliations",
    await startReconciliation(c.get("actor"), pathId(c), await body(c, reconciliationStartSchema)),
  ),
);
app.post("/api/v1/accounts/:id/stated-balances", async (c) =>
  created(
    c,
    "reconciliations",
    await setStatedBalance(c.get("actor"), pathId(c), await body(c, statedBalanceSchema)),
  ),
);
app.get("/api/v1/reconciliations/:id", async (c) =>
  c.json(await getReconciliation(c.get("actor"), pathId(c))),
);
app.put("/api/v1/reconciliations/:id", async (c) =>
  c.json(
    await updateReconciliation(
      c.get("actor"),
      pathId(c),
      await body(c, reconciliationUpdateSchema),
    ),
  ),
);
app.delete("/api/v1/reconciliations/:id", async (c) => {
  const parsed = await parsedBody(c, versionedMutationSchema);
  return c.json(await discardReconciliation(c.get("actor"), pathId(c), parsed.expectedVersion));
});
app.get("/api/v1/reconciliations/:id/entries", async (c) =>
  c.json(await listReconciliationEntries(c.get("actor"), pathId(c), query(c))),
);
// The ticks it is sent and not the whole set, so a page that holds a hundred of
// ten thousand can say what it knows. Sending the same ones again changes
// nothing, which is why it takes no version.
app.put("/api/v1/reconciliations/:id/entries", async (c) =>
  c.json(
    await tickReconciliationEntries(
      c.get("actor"),
      pathId(c),
      await body(c, reconciliationTicksSchema),
    ),
  ),
);
app.post("/api/v1/reconciliations/:id/finished", async (c) =>
  c.json(
    await finishReconciliation(
      c.get("actor"),
      pathId(c),
      await body(c, reconciliationFinishSchema),
    ),
  ),
);
app.delete("/api/v1/reconciliations/:id/finished", async (c) => {
  const parsed = await parsedBody(c, versionedMutationSchema);
  return c.json(await reopenReconciliation(c.get("actor"), pathId(c), parsed.expectedVersion));
});
app.put("/api/v1/reconciliations/:id/adjustment", async (c) =>
  c.json(
    await alignAdjustment(c.get("actor"), pathId(c), await body(c, reconciliationAlignSchema)),
  ),
);

app.get("/api/v1/categories", async (c) =>
  c.json(await listCategories(c.get("actor"), includeArchivedFlag(c))),
);
app.get("/api/v1/categories/duplicates", async (c) =>
  c.json(await listDuplicateCategories(c.get("actor"))),
);
app.get("/api/v1/categories/summaries", async (c) =>
  c.json(await listCategorySummaries(c.get("actor"), includeArchivedFlag(c))),
);
app.get("/api/v1/categories/:id", async (c) =>
  c.json(await getCategory(c.get("actor"), pathId(c))),
);
app.get("/api/v1/tags", async (c) => c.json(await listTags(c.get("actor"))));
app.get("/api/v1/tags/summaries", async (c) => c.json(await listTagSummaries(c.get("actor"))));
app.post("/api/v1/tags:merge", async (c) =>
  c.json(await mergeTags(c.get("actor"), await parsedBody(c, tagMergeSchema))),
);
app.put("/api/v1/tags/:id", async (c) =>
  c.json(await updateTag(c.get("actor"), pathId(c), await body(c, tagUpdateSchema))),
);
app.delete("/api/v1/tags/:id", async (c) => {
  const parsed = await parsedBody(c, versionedMutationSchema);
  return c.json(await deleteTag(c.get("actor"), pathId(c), parsed.expectedVersion));
});
app.get("/api/v1/recurrences", async (c) => c.json(await listRecurrences(c.get("actor"))));
app.get("/api/v1/recurrences/:id", async (c) =>
  c.json(await getRecurrence(c.get("actor"), pathId(c))),
);
app.post("/api/v1/recurrences", async (c) =>
  created(
    c,
    "recurrences",
    await createRecurrence(c.get("actor"), await body(c, recurrenceCreateSchema)),
  ),
);
app.put("/api/v1/recurrences/:id", async (c) =>
  c.json(await updateRecurrence(c.get("actor"), pathId(c), await body(c, recurrenceUpdateSchema))),
);
app.delete("/api/v1/recurrences/:id", async (c) => {
  const parsed = await parsedBody(c, versionedMutationSchema);
  return c.json(await deleteRecurrence(c.get("actor"), pathId(c), parsed.expectedVersion));
});
app.get("/api/v1/category-groups", async (c) => c.json(await listCategoryGroups(c.get("actor"))));
app.post("/api/v1/category-groups", async (c) =>
  created(
    c,
    "category-groups",
    await createCategoryGroup(c.get("actor"), await body(c, categoryGroupCreateSchema)),
  ),
);
app.put("/api/v1/category-groups/:id", async (c) =>
  c.json(
    await updateCategoryGroup(c.get("actor"), pathId(c), await body(c, categoryGroupUpdateSchema)),
  ),
);
app.delete("/api/v1/category-groups/:id", async (c) => {
  const parsed = await parsedBody(c, versionedMutationSchema);
  return c.json(await deleteCategoryGroup(c.get("actor"), pathId(c), parsed.expectedVersion));
});
app.get("/api/v1/budget-plans", async (c) => c.json(await listBudgetPlans(c.get("actor"))));
app.get("/api/v1/budget-plans/:id", async (c) =>
  c.json(await getBudgetPlan(c.get("actor"), pathId(c))),
);
app.post("/api/v1/budget-plans", async (c) =>
  created(
    c,
    "budget-plans",
    await createBudgetPlan(c.get("actor"), await body(c, budgetPlanCreateSchema)),
  ),
);
app.put("/api/v1/budget-plans/:id", async (c) =>
  c.json(await updateBudgetPlan(c.get("actor"), pathId(c), await body(c, budgetPlanUpdateSchema))),
);
app.delete("/api/v1/budget-plans/:id", async (c) => {
  const parsed = await parsedBody(c, versionedMutationSchema);
  return c.json(await deleteBudgetPlan(c.get("actor"), pathId(c), parsed.expectedVersion));
});
app.get("/api/v1/budget-entries", async (c) => c.json(await listBudgetEntries(c.get("actor"))));
app.put("/api/v1/budget-entries", async (c) =>
  c.json(await setBudgetEntry(c.get("actor"), await body(c, budgetEntrySetSchema))),
);
app.delete("/api/v1/budget-entries/:id", async (c) => {
  const parsed = await parsedBody(c, versionedMutationSchema);
  return c.json(await deleteBudgetEntry(c.get("actor"), pathId(c), parsed.expectedVersion));
});
app.get("/api/v1/forecast", async (c) => c.json(await getForecast(c.get("actor"), c.req.query())));
app.get("/api/v1/budget-report", async (c) =>
  c.json(
    await getBudgetReport(
      c.get("actor"),
      // The raw query, because the schema knows how to read a flag off one and
      // refuses `?includeArchived=1` rather than reading it as off. This route
      // used to coerce the two flags itself with `=== "true"`, which is the
      // defect `queryBoolean` exists against — and on this report, off means
      // spending through a closed account silently leaves the figures.
      c.req.query(),
    ),
  ),
);
app.get("/api/v1/budget-year", async (c) =>
  c.json(await getBudgetYear(c.get("actor"), c.req.query())),
);
app.get("/api/v1/scheduled-spending", async (c) =>
  c.json(await getScheduledSpending(c.get("actor"), c.req.query())),
);
app.get("/api/v1/budget-suggestions", async (c) =>
  c.json(await getBudgetSuggestions(c.get("actor"))),
);
app.post("/api/v1/budget-plans:bulkCreate", async (c) =>
  c.json(await createBudgetPlans(c.get("actor"), await body(c, budgetPlanBulkCreateSchema))),
);
app.get("/api/v1/budget-moves", async (c) =>
  c.json(await listBudgetMoves(c.get("actor"), c.req.query())),
);
app.post("/api/v1/budget-moves", async (c) =>
  created(
    c,
    "budget-moves",
    await moveBudgetAmount(c.get("actor"), await body(c, budgetMoveCreateSchema)),
  ),
);
app.delete("/api/v1/budget-moves/:id", async (c) =>
  c.json(await undoBudgetMove(c.get("actor"), pathId(c))),
);
app.get("/api/v1/transaction-templates", async (c) =>
  c.json(await listTransactionTemplates(c.get("actor"))),
);
app.get("/api/v1/transaction-templates/:id", async (c) =>
  c.json(await getTransactionTemplate(c.get("actor"), pathId(c))),
);
app.post("/api/v1/transaction-templates", async (c) =>
  created(
    c,
    "transaction-templates",
    await createTransactionTemplate(c.get("actor"), await body(c, transactionTemplateCreateSchema)),
  ),
);
app.put("/api/v1/transaction-templates/:id", async (c) =>
  c.json(
    await updateTransactionTemplate(
      c.get("actor"),
      pathId(c),
      await body(c, transactionTemplateUpdateSchema),
    ),
  ),
);
app.post("/api/v1/transaction-templates/bulk-edit", async (c) =>
  c.json(
    await bulkEditTransactionTemplates(
      c.get("actor"),
      await body(c, transactionTemplateBulkEditSchema),
    ),
  ),
);
app.post("/api/v1/transaction-templates/bulk-delete", async (c) =>
  c.json(
    await bulkDeleteTransactionTemplates(
      c.get("actor"),
      await body(c, transactionTemplateBulkDeleteSchema),
    ),
  ),
);
app.delete("/api/v1/transaction-templates/:id", async (c) => {
  const parsed = await parsedBody(c, versionedMutationSchema);
  return c.json(await deleteTransactionTemplate(c.get("actor"), pathId(c), parsed.expectedVersion));
});
app.post("/api/v1/categories/merge", async (c) =>
  c.json(await mergeCategories(c.get("actor"), await parsedBody(c, categoryMergeSchema))),
);
app.get("/api/v1/payees/suggestions", async (c) =>
  c.json(await listPayeeSuggestions(c.get("actor"), c.req.query("search"))),
);
app.get("/api/v1/payees/duplicates", async (c) =>
  c.json(await listDuplicatePayees(c.get("actor"))),
);
app.post("/api/v1/payees/merge", async (c) =>
  c.json(await mergePayees(c.get("actor"), await parsedBody(c, payeeMergeSchema))),
);
app.get("/api/v1/payees", async (c) =>
  c.json(await listPayees(c.get("actor"), { search: c.req.query("search") })),
);
app.post("/api/v1/categories", async (c) =>
  created(
    c,
    "categories",
    await createCategory(c.get("actor"), await body(c, categoryCreateSchema)),
  ),
);
app.put("/api/v1/categories/:id", async (c) =>
  c.json(await updateCategory(c.get("actor"), pathId(c), await body(c, categoryUpdateSchema))),
);
const archiveCategory: Handler<AppEnv> = async (c) => {
  const parsed = await parsedBody(c, versionedMutationSchema.extend({ archived: z.boolean() }));
  return c.json(
    await setCategoryArchived(c.get("actor"), pathId(c), parsed.expectedVersion, parsed.archived),
  );
};
app.post("/api/v1/categories/:id/archived", archiveCategory);
app.post("/api/v1/categories/:id/archive", archiveCategory);
app.delete("/api/v1/categories/:id", async (c) => {
  const parsed = await parsedBody(c, versionedMutationSchema);
  return c.json(await deleteCategory(c.get("actor"), pathId(c), parsed.expectedVersion));
});

app.get("/api/v1/transactions", async (c) =>
  c.json(await listTransactions(c.get("actor"), filterQuery(c))),
);
app.post("/api/v1/transactions/bulk-selection", async (c) =>
  c.json(
    await getBulkTransactionSelection(
      c.get("actor"),
      await parsedBody(c, bulkTransactionFilterSelectionRequestSchema),
    ),
  ),
);
app.post("/api/v1/transactions/bulk-edit", async (c) =>
  c.json(
    await bulkEditTransactions(c.get("actor"), await parsedBody(c, bulkTransactionEditSchema)),
  ),
);
app.post("/api/v1/transactions/bulk-delete", async (c) =>
  c.json(
    await bulkDeleteTransactions(c.get("actor"), await parsedBody(c, bulkTransactionDeleteSchema)),
  ),
);
app.get("/api/v1/transactions/:id", async (c) =>
  c.json(await getTransaction(c.get("actor"), pathId(c))),
);
app.post("/api/v1/transactions", async (c) => {
  const parsed = await parsedBody(c, directTransactionCreateSchema);
  return created(
    c,
    "transactions",
    await createTransaction(
      c.get("actor"),
      parsed.draft,
      parsed.idempotencyKey,
      parsed.allowDuplicate,
    ),
  );
});
app.put("/api/v1/transactions/:id", async (c) =>
  c.json(
    await updateTransaction(c.get("actor"), pathId(c), await body(c, transactionUpdateSchema)),
  ),
);
app.post("/api/v1/transactions/:id/deleted", async (c) => {
  const parsed = await parsedBody(c, transactionDeletedMutationSchema);
  return c.json(
    await setTransactionDeleted(
      c.get("actor"),
      pathId(c),
      parsed.expectedVersion,
      parsed.deleted,
      parsed.allowDuplicate,
    ),
  );
});

app.get("/api/v1/staged-transactions", async (c) =>
  c.json(await listStages(c.get("actor"), filterQuery(c))),
);
app.get("/api/v1/staged-transactions/:id", async (c) =>
  c.json(await getStage(c.get("actor"), pathId(c))),
);
app.post("/api/v1/staged-transactions", async (c) =>
  created(
    c,
    "staged-transactions",
    await createStage(c.get("actor"), await body(c, stageCreateSchema)),
  ),
);
app.put("/api/v1/staged-transactions/:id", async (c) =>
  c.json(
    await updateStage(c.get("actor"), pathId(c), await body(c, stageUpdateSchema), {
      mayEditLedgerRecords: c.get("mayDecide"),
    }),
  ),
);
// The same two shapes the committed routes take: resolve a filter selection
// into a count and a fingerprint first, then send that back with the edit.
app.post("/api/v1/staged-transactions/bulk-selection", async (c) =>
  c.json(
    await previewBulkStageSelection(
      c.get("actor"),
      await body(c, bulkStageFilterSelectionRequestSchema),
    ),
  ),
);

app.post("/api/v1/staged-transactions/bulk-edit", async (c) =>
  c.json(
    await bulkEditStages(c.get("actor"), await body(c, bulkStageEditSchema), {
      mayEditLedgerRecords: c.get("mayDecide"),
    }),
  ),
);

const bulkDeleteStaged: Handler<AppEnv> = async (c) =>
  c.json(
    await deleteStages(c.get("actor"), await parsedBody(c, bulkDeleteStageSchema), undefined, {
      mayEditLedgerRecords: c.get("mayDecide"),
    }),
  );
app.post("/api/v1/staged-transactions/bulk-delete", bulkDeleteStaged);
app.post("/api/v1/staged-transactions/delete", bulkDeleteStaged);
/**
 * Whether this caller can read frames, and therefore whether to send them.
 *
 * `Accept`, not a field in the body, and the HTTP guide records why: the
 * request, the work and the final payload are identical either way, so this
 * chooses a representation rather than stating anything about the contract. A
 * body field would have published the switch on the MCP tool as well, whose
 * transport answers in one JSON object and could never honor it.
 */
const wantsFrames = (c: Context<AppEnv>) => acceptsFrames(c.req.header("Accept"));

/**
 * The refusal a terminal frame carries: the envelope, without the status.
 *
 * A frame has no status line to put one on — the 200 went out with the first
 * frame — and the browser reads the code, which every refusal on a streaming
 * path already has.
 */
const framedRefusal = (error: unknown) => errorEnvelope(error, "stream").envelope;

app.post("/api/v1/staged-transactions/commit", async (c) => {
  const input = await parsedBody(c, commitStageSchema);
  if (!wantsFrames(c)) return c.json(await commitStages(c.get("actor"), input));
  // The same service, by name, with a fourth argument. Not a second function:
  // `tests/mcp-parity.test.ts` compares the services each transport calls, and
  // a streaming branch that called something else would empty that
  // intersection while looking perfectly correct. The actor is read inline in
  // both branches for the same reason — that comparison reads the call, and a
  // local would make this route look as though it reached no service at all.
  const { response, settled } = streamProgress(
    c,
    (report) => commitStages(c.get("actor"), input, { onProgress: report }),
    framedRefusal,
  );
  c.set("streamSettled", settled);
  return response;
});

app.get("/api/v1/proposals", async (c) => c.json(await listProposals(c.get("actor"))));
app.get("/api/v1/proposals/:id", async (c) => c.json(await getProposal(c.get("actor"), pathId(c))));
app.post("/api/v1/proposals", async (c) =>
  created(
    c,
    "proposals",
    await createProposal(c.get("actor"), await body(c, proposalCreateSchema)),
  ),
);
app.post("/api/v1/proposals:commit", async (c) =>
  c.json(await commitProposal(c.get("actor"), await body(c, proposalCommitSchema))),
);
app.delete("/api/v1/proposals/:id", async (c) =>
  c.json(await discardProposal(c.get("actor"), pathId(c))),
);

app.post("/api/v1/csv/preview", async (c) => {
  return c.json(await previewCsvAccounts(c.get("actor"), await body(c, csvPreviewInputSchema)));
});
app.post("/api/v1/csv/stage", async (c) => {
  // The request's own shape and the byte cap before choosing to stream, as the
  // commit route does: once frames start the status line is spent at 200, so a
  // body that was never a stage request came back as 200 and an error frame
  // rather than the 422 it is. What only reading the file can find — a row
  // over the cap, a broken quote — still arrives as a frame, which is the
  // streaming rule.
  const input = await parsedBody(c, csvStageInputSchema);
  assertCsvWithinSizeLimit(input.csv);
  if (!wantsFrames(c)) return c.json(await stageCsv(c.get("actor"), input, importPowers(c)));
  const { response, settled } = streamProgress(
    c,
    (report) => stageCsv(c.get("actor"), input, { ...importPowers(c), onProgress: report }),
    framedRefusal,
  );
  c.set("streamSettled", settled);
  return response;
});
// A bank's own file, read and staged as a CSV is, less the column mapping: the
// three spellings are the Simple Balance file's, below.
app.post("/api/v1/statement-file:preview", async (c) =>
  c.json(
    await previewStatementFile(c.get("actor"), await parsedBody(c, statementPreviewInputSchema)),
  ),
);
app.post("/api/v1/statement-file:stage", async (c) => {
  const input = await parsedBody(c, statementStageInputSchema);
  assertStatementWithinSizeLimit(input.file);
  if (!wantsFrames(c))
    return c.json(await stageStatementFile(c.get("actor"), input, importPowers(c)));
  const { response, settled } = streamProgress(
    c,
    (report) =>
      stageStatementFile(c.get("actor"), input, { ...importPowers(c), onProgress: report }),
    framedRefusal,
  );
  c.set("streamSettled", settled);
  return response;
});
app.get("/api/v1/statement-file", async (c) => {
  const selection = statementExportSelectionSchema.parse(parseStatementExportQuery(query(c)));
  const result = await exportStatementFile(c.get("actor"), selection, {
    maxRows: CSV_EXPORT_MAX_ROWS,
    maxContentBytes: LEDGER_FILE_CONTENT_MAX_BYTES,
  });
  c.header("Content-Type", statementFormatInfo[selection.format].mediaType);
  c.header("Content-Disposition", `attachment; filename="${result.fileName}"`);
  return c.body(result.statementFile);
});
app.get("/api/v1/import-batches", async (c) =>
  c.json(await listActiveImportBatches(c.get("actor"), query(c))),
);
app.get("/api/v1/csv/export", async (c) => {
  const result = await exportTransactionsCsv(c.get("actor"), filterQuery(c));
  c.header("Content-Type", CSV_MEDIA_TYPE);
  // The service names the file, dated by today where the person lives, so
  // this download and `export_transactions_csv` carry one name.
  c.header("Content-Disposition", `attachment; filename="${result.fileName}"`);
  return c.body(result.csv);
});
// The Simple Balance file, beside the CSV export because it is the same kind of
// thing: a read, buffered and handed over as a download. The service dates the
// file name itself, by today where the person lives, since it has already read
// their timezone inside the snapshot and a second read here could disagree.
app.get("/api/v1/ledger-file", async (c) => {
  const result = await exportLedgerFile(c.get("actor"), parseLedgerFileQuery(query(c)), {
    maxRows: CSV_EXPORT_MAX_ROWS,
    maxContentBytes: LEDGER_FILE_CONTENT_MAX_BYTES,
  });
  c.header("Content-Type", LEDGER_FILE_MEDIA_TYPE);
  c.header("Content-Disposition", `attachment; filename="${result.fileName}"`);
  return c.body(result.ledgerFile);
});
// Reading one back. The colon is the house's spelling for a custom method on a
// collection (`http.md`), and Hono matches it as a literal: neither path has a
// parameter, so a request for `ledger-file%3Apreview` is a 404 rather than
// either of these.
//
// The preview is a POST that reads, because a file of up to sixteen mebibytes
// does not fit in a query string, and writes nothing at all.
app.post("/api/v1/ledger-file:preview", async (c) =>
  c.json(
    await previewLedgerFile(c.get("actor"), await parsedBody(c, ledgerFilePreviewInputSchema)),
  ),
);
// Streamed the way `csv/stage` is, and parsed first for the same reason: a
// body that was never an add request is a 422 with a status line to say so,
// not a 200 and an error frame. What only reading the file and the ledger
// can find arrives as the terminal frame.
app.post("/api/v1/ledger-file:add", async (c) => {
  const input = await parsedBody(c, ledgerFileAddInputSchema);
  if (!wantsFrames(c)) return c.json(await addLedgerFile(c.get("actor"), input));
  const { response, settled } = streamProgress(
    c,
    (report) => addLedgerFile(c.get("actor"), input, { onProgress: report }),
    framedRefusal,
  );
  c.set("streamSettled", settled);
  return response;
});
// The add's shape exactly, for the add's reasons: parsed before a frame is
// written, so a body that was never a move is a 422 with a status line, and
// everything only the ledger can answer — whether it may take a move at all,
// a transaction a service refuses, a balance that does not come out — is the
// terminal frame.
app.post("/api/v1/ledger-file:move", async (c) => {
  const input = await parsedBody(c, ledgerFileMoveInputSchema);
  if (!wantsFrames(c)) return c.json(await moveLedgerFile(c.get("actor"), input));
  const { response, settled } = streamProgress(
    c,
    (report) => moveLedgerFile(c.get("actor"), input, { onProgress: report }),
    framedRefusal,
  );
  c.set("streamSettled", settled);
  return response;
});

app.get("/api/v1/summary", async (c) =>
  c.json(await getSummary(c.get("actor"), query(c), includeArchivedFlag(c))),
);
const stagedDuplicate: Handler<AppEnv> = async (c) =>
  c.json(await getStagedDuplicateReview(c.get("actor"), pathId(c)));
app.get("/api/v1/staged-transactions/:id/duplicate", stagedDuplicate);
app.get("/api/v1/staged/:id/duplicate", stagedDuplicate);
app.get("/api/v1/staged-transactions/:id/transfer-matches", async (c) =>
  c.json(await getTransferMatches(c.get("actor"), pathId(c), query(c))),
);
app.post("/api/v1/transfer-joins", async (c) =>
  created(
    c,
    "transfer-joins",
    await joinTransfer(c.get("actor"), await body(c, joinTransferSchema)),
  ),
);
app.get("/api/v1/transfer-joins/:id", async (c) =>
  c.json(await getTransferJoin(c.get("actor"), pathId(c))),
);
app.post("/api/v1/transfer-joins:decline", async (c) =>
  c.json(await declineTransfer(c.get("actor"), await body(c, declineTransferSchema))),
);
app.delete("/api/v1/transfer-joins/:id", async (c) => {
  const parsed = await parsedBody(c, versionedMutationSchema);
  return c.json(await undoTransferJoin(c.get("actor"), pathId(c), parsed.expectedVersion));
});
app.get("/api/v1/reports/:report", async (c) =>
  c.json(
    await getReport(
      c.get("actor"),
      { ...filterQuery(c), report: pathReport(c) },
      includeArchivedFlag(c),
    ),
  ),
);
app.get("/api/v1/accounts/:id/register", async (c) =>
  c.json(
    await getAccountRegister(c.get("actor"), pathId(c), {
      start: c.req.query("start"),
      end: c.req.query("end"),
    }),
  ),
);
app.get("/api/v1/reports/:report/entries", async (c) =>
  c.json(
    await getReportEntries(
      c.get("actor"),
      { ...filterQuery(c), report: c.req.param("report") },
      includeArchivedFlag(c),
    ),
  ),
);
app.get("/api/v1/accounts/:id/statement", async (c) =>
  c.json(await getAccountStatement(c.get("actor"), pathId(c), query(c))),
);
app.get("/api/v1/accounts/:id/loan", async (c) =>
  c.json(await getLoan(c.get("actor"), pathId(c), query(c))),
);
app.get("/api/v1/saved-filters", async (c) =>
  c.json(await listSavedFilters(c.get("actor"), query(c))),
);
app.post("/api/v1/saved-filters", async (c) =>
  created(
    c,
    "saved-filters",
    await createSavedFilter(c.get("actor"), await body(c, savedFilterCreateSchema)),
  ),
);
app.put("/api/v1/saved-filters/:id", async (c) =>
  c.json(
    await updateSavedFilter(c.get("actor"), pathId(c), await body(c, savedFilterUpdateSchema)),
  ),
);
app.delete("/api/v1/saved-filters/:id", async (c) => {
  const parsed = await parsedBody(c, versionedMutationSchema);
  return c.json(await deleteSavedFilter(c.get("actor"), pathId(c), parsed.expectedVersion));
});
app.get("/api/v1/audit-events", async (c) =>
  c.json(await listAuditEvents(c.get("actor"), query(c))),
);

// Below every route this prefix owns and above the single-page fallback. A
// mistyped path, and any path with a trailing slash, otherwise reached the shell
// and came back as 200 text/html — an API client parsing that gets a syntax
// error rather than the 404 it asked for, and a person debugging a URL sees a
// working page. The same path with a non-GET method already answered 404, so the
// prefix disagreed with itself.
app.all("/api/v1/*", () => {
  throw notFound("No such endpoint");
});

// The same reasoning for the one prefix that lives outside `/api/v1`. Without
// it a webhook aimed at a misspelled path — or at a deployment that has no
// Stripe configured, where the endpoint genuinely does not exist — gets the
// single-page shell and a 200, which Stripe records as delivered. A missed
// delivery that Stripe believes arrived is the shape nothing ever retries.
app.all("/api/billing/*", () => {
  throw notFound("No such endpoint");
});

// Every other path under a prefix this process owns: the set the split
// deployment's nginx proxies here (`deploy/docker/nginx.conf.template`), where
// the API image has no shell and they already answered 404. The single
// container answered them with the shell and a 200, so a client probing
// `/api/v2/…` parsed HTML, and a probe at a mistyped health path such as
// `/health/readyz` reported the process ready with the database down. And the
// two routes a deployment turns on: `/metrics` and `/ads.txt` read as absent
// where they were not asked for, rather than as a page.
//
// Bare `/health` and `/health/` keep answering 200, now as liveness rather than
// as the shell, because `/health/*` would otherwise catch both: a load
// balancer pointed at either passed on the release before this one, and an
// upgrade that takes a backend out of service is not one a release may make.
app.get("/health", (c) => c.json({ status: "ok", version: APP_VERSION }));
app.get("/health/", (c) => c.json({ status: "ok", version: APP_VERSION }));
for (const owned of ["/api/*", "/mcp/*", "/health/*", "/metrics", "/ads.txt"]) {
  app.all(owned, () => {
    throw notFound("No such endpoint");
  });
}

// Only when there is a bundle to serve. The decomposed deployment builds an
// API image with no client in it and puts nginx in front, and serveStatic warns
// on every request about a root it cannot find - which is right when the bundle
// should be there and pure noise when it deliberately is not.
if (getConfig().isProduction && existsSync("./dist/client")) {
  // Set after the file is served: the static handler answers with a response of
  // its own, so a header put on the context beforehand does not survive.
  //
  // Vite puts a content hash in every asset filename, so an asset at a given
  // name never changes and can be kept indefinitely. The shell is the opposite:
  // its name never changes and its contents do, and it is what names the hashed
  // assets. Served with no directive at all, a browser is free to guess how
  // long it stays fresh, and a guess that outlives an upgrade leaves somebody
  // holding a page that asks for assets which are no longer there.
  //
  // One that is not here is a 404, as nginx answers in the other profile, and
  // never the shell: during a rolling update a page from the new replica asks
  // the old one for an asset it does not have, and the shell kept under that
  // name for a year is an application that stays broken in that browser.
  app.use("/assets/*", async (c, next) => {
    await next();
    if (c.res.ok) c.res.headers.set("Cache-Control", "public, max-age=31536000, immutable");
  });
  app.use("/assets/*", serveStatic({ root: "./dist/client" }));
  app.get("/assets/*", (c) => c.notFound());
  app.use("*", async (c, next) => {
    await next();
    if (!c.res.headers.has("Cache-Control")) {
      c.res.headers.set("Cache-Control", "no-cache");
    }
    // `policyOf` reads the cookie only here, and a browser may store the page.
    if (adsEnabled()) c.res.headers.append("Vary", "Cookie");
    // Everything below this is the browser app: the bundle's root files — `/`
    // itself is `index.html` served from there — and the shell fallback. A
    // request that got past every route to here and came back without a
    // refusal was answered by one of them, so the request counter is told so
    // rather than filing it as a path nothing matched. Read off the outcome
    // rather than set inside each handler, because both are `serveStatic` and
    // neither says whether it found a file except by answering.
    if (c.res.status < 400) c.set("servedShell", true);
  });
  // So that asking whether one of these has changed costs a header and not the
  // file. Over the bytes rather than the date, because two replicas built from
  // one source disagree about a date, and weak because a proxy that compresses
  // the file keeps the tag. The 304 carries the policy of the request it answers
  // and a browser takes it, so signing in is not held to the policy the shell
  // was first stored with.
  //
  // Not over a range, whose tag would be of the part and not of the file.
  const revalidated = etag({ weak: true });
  app.use("*", (c, next) => (c.req.header("Range") ? next() : revalidated(c, next)));
  // Anything the build actually produced at the root of the client bundle:
  // the icon, and whatever is added beside it later. Without this the only
  // static route was /assets/*, so a request for /favicon.svg fell through to
  // the catch-all below and was answered with index.html under a
  // text/html content type. The file was in the image the whole time; nothing
  // routed to it, and a browser handed HTML for an image shows no icon.
  //
  // serveStatic calls next() when there is no such file, so a real page path
  // still reaches the single-page shell underneath.
  app.use("*", serveStatic({ root: "./dist/client" }));
  app.get("*", serveStatic({ path: "./dist/client/index.html" }));
}

export default app;
