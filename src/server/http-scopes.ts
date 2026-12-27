import type { Context } from "hono";
import { matchedRoutes } from "hono/route";
import type { LedgerTier } from "../shared/agent-access.js";
import { auditListQuerySchema, listQuerySchema, stageListQuerySchema } from "../shared/domain.js";
import {
  reconciliationEntriesQuerySchema,
  reconciliationListQuerySchema,
} from "../shared/reconciliation.js";

/**
 * What a program's token has to hold to reach each route under `/api/v1`: the
 * scope of the MCP tool that does the same thing.
 *
 * A route that is not here answers a signed-in browser and nobody else, so one
 * added without a line here is closed to programs rather than open to all of
 * them. The seven that are left out for good are argued in `AGENTS.md`, and the
 * session route, which is the page's own, in `docs/standards/http.md`.
 */
const ROUTES_BY_TIER: Record<LedgerTier, readonly string[]> = {
  "ledger:read": [
    "GET /api/v1/me/data",
    "GET /api/v1/connected-apps",
    "GET /api/v1/accounts",
    "GET /api/v1/accounts/:id/balances",
    "GET /api/v1/accounts/:id",
    "GET /api/v1/categories",
    "GET /api/v1/categories/duplicates",
    "GET /api/v1/categories/summaries",
    "GET /api/v1/categories/:id",
    "GET /api/v1/tags",
    "GET /api/v1/tags/summaries",
    "GET /api/v1/recurrences",
    "GET /api/v1/recurrences/:id",
    "GET /api/v1/category-groups",
    "GET /api/v1/budget-plans",
    "GET /api/v1/budget-plans/:id",
    "GET /api/v1/budget-entries",
    "GET /api/v1/forecast",
    "GET /api/v1/budget-report",
    "GET /api/v1/budget-year",
    "GET /api/v1/scheduled-spending",
    "GET /api/v1/budget-suggestions",
    "GET /api/v1/budget-moves",
    "GET /api/v1/transaction-templates",
    "GET /api/v1/transaction-templates/:id",
    "GET /api/v1/payees/suggestions",
    "GET /api/v1/payees/duplicates",
    "GET /api/v1/payees",
    "GET /api/v1/transactions",
    "POST /api/v1/transactions/bulk-selection",
    "GET /api/v1/transactions/:id",
    "GET /api/v1/staged-transactions",
    "GET /api/v1/staged-transactions/:id",
    "POST /api/v1/staged-transactions/bulk-selection",
    "GET /api/v1/proposals",
    "GET /api/v1/proposals/:id",
    "POST /api/v1/csv/preview",
    "POST /api/v1/statement-file:preview",
    "GET /api/v1/statement-file",
    "GET /api/v1/import-batches",
    "GET /api/v1/csv/export",
    "GET /api/v1/ledger-file",
    "POST /api/v1/ledger-file:preview",
    "GET /api/v1/summary",
    "GET /api/v1/staged-transactions/:id/duplicate",
    "GET /api/v1/staged-transactions/:id/transfer-matches",
    "GET /api/v1/transfer-joins/:id",
    "GET /api/v1/reports/:report",
    "GET /api/v1/reports/:report/entries",
    "GET /api/v1/accounts/:id/register",
    "GET /api/v1/accounts/:id/statement",
    "GET /api/v1/accounts/:id/loan",
    "GET /api/v1/accounts/:id/reconciliations",
    "GET /api/v1/reconciliations/:id",
    "GET /api/v1/reconciliations/:id/entries",
    "GET /api/v1/saved-filters",
    "GET /api/v1/audit-events",
  ],
  "ledger:stage": [
    "POST /api/v1/staged-transactions",
    "PUT /api/v1/staged-transactions/:id",
    "POST /api/v1/staged-transactions/bulk-edit",
    "POST /api/v1/staged-transactions/bulk-delete",
    "POST /api/v1/proposals",
    "DELETE /api/v1/proposals/:id",
    "POST /api/v1/accounts/:id/reconciliations",
    "PUT /api/v1/reconciliations/:id",
    "PUT /api/v1/reconciliations/:id/entries",
    "DELETE /api/v1/reconciliations/:id",
    "POST /api/v1/csv/stage",
    "POST /api/v1/statement-file:stage",
  ],
  "ledger:write": [
    "PUT /api/v1/preferences",
    "DELETE /api/v1/connected-apps/:clientId",
    "POST /api/v1/accounts",
    "PUT /api/v1/accounts/active",
    "PUT /api/v1/accounts/:id",
    "POST /api/v1/accounts/:id/archived",
    "DELETE /api/v1/accounts/:id",
    "POST /api/v1/accounts/:id/stated-balances",
    "POST /api/v1/reconciliations/:id/finished",
    "DELETE /api/v1/reconciliations/:id/finished",
    "PUT /api/v1/reconciliations/:id/adjustment",
    "POST /api/v1/recurrences",
    "PUT /api/v1/recurrences/:id",
    "DELETE /api/v1/recurrences/:id",
    "POST /api/v1/saved-filters",
    "PUT /api/v1/saved-filters/:id",
    "DELETE /api/v1/saved-filters/:id",
    "POST /api/v1/category-groups",
    "PUT /api/v1/category-groups/:id",
    "DELETE /api/v1/category-groups/:id",
    "POST /api/v1/budget-plans",
    "PUT /api/v1/budget-plans/:id",
    "DELETE /api/v1/budget-plans/:id",
    "PUT /api/v1/budget-entries",
    "DELETE /api/v1/budget-entries/:id",
    "POST /api/v1/budget-plans:bulkCreate",
    "POST /api/v1/budget-moves",
    "DELETE /api/v1/budget-moves/:id",
    "POST /api/v1/transaction-templates",
    "PUT /api/v1/transaction-templates/:id",
    "POST /api/v1/transaction-templates/bulk-edit",
    "POST /api/v1/transaction-templates/bulk-delete",
    "DELETE /api/v1/transaction-templates/:id",
    "POST /api/v1/categories/merge",
    "POST /api/v1/payees/merge",
    "POST /api/v1/categories",
    "PUT /api/v1/categories/:id",
    "POST /api/v1/categories/:id/archived",
    "DELETE /api/v1/categories/:id",
    "POST /api/v1/tags:merge",
    "PUT /api/v1/tags/:id",
    "DELETE /api/v1/tags/:id",
    "POST /api/v1/transactions/bulk-edit",
    "POST /api/v1/transactions/bulk-delete",
    "POST /api/v1/transactions",
    "PUT /api/v1/transactions/:id",
    "POST /api/v1/transactions/:id/deleted",
    "POST /api/v1/staged-transactions/commit",
    "POST /api/v1/proposals:commit",
    "POST /api/v1/transfer-joins",
    "POST /api/v1/transfer-joins:decline",
    "DELETE /api/v1/transfer-joins/:id",
    "POST /api/v1/ledger-file:add",
    "POST /api/v1/ledger-file:move",
  ],
};

export const ROUTE_SCOPES: ReadonlyMap<string, LedgerTier> = new Map(
  Object.entries(ROUTES_BY_TIER).flatMap(([tier, routes]) =>
    routes.map((route) => [route, tier as LedgerTier] as const),
  ),
);

/**
 * The query parameters each route reads, for a program to be held to. A route
 * that is not here reads none.
 *
 * A misspelled filter is otherwise dropped and the whole ledger comes back with a
 * 200. The matching tool refuses it, and `tests/mcp-parity.test.ts` holds these
 * to that tool's own inputs.
 */
export const ROUTE_QUERIES: ReadonlyMap<string, readonly string[]> = new Map([
  ["GET /api/v1/accounts", ["end", "includeArchived"]],
  ["GET /api/v1/accounts/:id/balances", ["start", "end"]],
  ["GET /api/v1/accounts/:id/reconciliations", Object.keys(reconciliationListQuerySchema.shape)],
  ["GET /api/v1/accounts/:id/register", ["start", "end"]],
  ["GET /api/v1/accounts/:id/statement", ["start", "end"]],
  ["GET /api/v1/accounts/:id/loan", ["date", "exceptTransactionId"]],
  ["GET /api/v1/audit-events", Object.keys(auditListQuerySchema.shape)],
  ["GET /api/v1/budget-moves", ["periodUnit", "start", "end", "cursor", "limit"]],
  [
    "GET /api/v1/budget-report",
    ["start", "end", "periodUnit", "includeArchived", "includeUnbudgeted"],
  ],
  ["GET /api/v1/budget-year", ["year", "includeUnbudgeted"]],
  ["GET /api/v1/categories", ["includeArchived"]],
  ["GET /api/v1/categories/summaries", ["includeArchived"]],
  [
    "GET /api/v1/csv/export",
    [
      "start",
      "end",
      "accountId",
      "accountIds",
      "categoryId",
      "uncategorized",
      "tagIds",
      "templateId",
      "payee",
      "type",
      "currency",
      "search",
    ],
  ],
  ["GET /api/v1/forecast", ["periodUnit", "periods", "basis", "lookback"]],
  ["GET /api/v1/import-batches", ["cursor", "limit"]],
  ["GET /api/v1/ledger-file", ["kinds", "accountIds", "start", "end"]],
  ["GET /api/v1/payees", ["search"]],
  ["GET /api/v1/payees/suggestions", ["search"]],
  ["GET /api/v1/reconciliations/:id/entries", Object.keys(reconciliationEntriesQuerySchema.shape)],
  [
    "GET /api/v1/reports/:report",
    ["start", "end", "bucket", "accountIds", "tagIds", "compare", "includeArchived"],
  ],
  [
    "GET /api/v1/reports/:report/entries",
    ["start", "end", "row", "currency", "accountIds", "tagIds", "includeArchived"],
  ],
  ["GET /api/v1/saved-filters", ["page"]],
  ["GET /api/v1/scheduled-spending", ["periodUnit"]],
  ["GET /api/v1/staged-transactions", Object.keys(stageListQuerySchema.shape)],
  ["GET /api/v1/staged-transactions/:id/transfer-matches", ["wider"]],
  [
    "GET /api/v1/statement-file",
    ["format", "accountIds", "start", "end", "dateFormat", "quickenBankId"],
  ],
  ["GET /api/v1/summary", ["start", "end", "includeArchived"]],
  ["GET /api/v1/transactions", Object.keys(listQuerySchema.shape)],
]);

/** The route a request will be answered by, as it is registered, or nothing for a path that is none. */
export function routeOf(c: Context): string | undefined {
  const route = matchedRoutes(c).find(
    ({ method, path }) => method !== "ALL" && path.startsWith("/api/v1/"),
  );
  return route && `${route.method} ${route.path}`;
}
