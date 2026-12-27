import {
  bigint,
  boolean,
  check,
  date,
  foreignKey,
  index,
  integer,
  jsonb,
  numeric,
  pgEnum,
  pgTable,
  primaryKey,
  smallint,
  text,
  timestamp,
  unique,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";
import { LEAST_TARGET_REPEAT_MONTHS, MAX_TARGET_REPEAT_MONTHS } from "../../shared/budget-funds.js";
import {
  accountTypes,
  budgetAmountRules,
  budgetGroupPolicies,
  budgetPeriodUnits,
  systemAccountKinds,
  actorSources,
  billingOperationStates,
  categoryKinds,
  importBatchKinds,
  plans,
  MAX_RECURRENCE_INTERVAL,
  MAX_TRANSACTION_LEGS,
  recurrenceFrequencies,
  recurrenceMonthPolicies,
  recurrenceWeekendPolicies,
  savedFilterPages,
  proposalKinds,
  stagedStatuses,
  themes,
  transactionTypes,
} from "../../shared/domain.js";
import { reconciliationKinds } from "../../shared/reconciliation.js";

const timestamps = {
  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
};

// Better Auth core tables. Property names are intentionally the model names
// expected by the Better Auth Drizzle adapter.
export const user = pgTable("auth_user", {
  id: text("id").primaryKey(),
  name: text("name").notNull(),
  email: text("email").notNull().unique(),
  emailVerified: boolean("email_verified").default(false).notNull(),
  image: text("image"),
  ...timestamps,
});

export const session = pgTable(
  "auth_session",
  {
    id: text("id").primaryKey(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    token: text("token").notNull().unique(),
    ipAddress: text("ip_address"),
    userAgent: text("user_agent"),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    ...timestamps,
  },
  (table) => [index("auth_session_user_idx").on(table.userId)],
);

export const account = pgTable(
  "auth_account",
  {
    id: text("id").primaryKey(),
    accountId: text("account_id").notNull(),
    providerId: text("provider_id").notNull(),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    accessToken: text("access_token"),
    refreshToken: text("refresh_token"),
    idToken: text("id_token"),
    accessTokenExpiresAt: timestamp("access_token_expires_at", { withTimezone: true }),
    refreshTokenExpiresAt: timestamp("refresh_token_expires_at", { withTimezone: true }),
    scope: text("scope"),
    password: text("password"),
    ...timestamps,
  },
  (table) => [
    index("auth_account_user_idx").on(table.userId),
    unique("auth_account_provider_account_unique").on(table.providerId, table.accountId),
  ],
);

export const verification = pgTable(
  "auth_verification",
  {
    id: text("id").primaryKey(),
    identifier: text("identifier").notNull(),
    value: text("value").notNull(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    ...timestamps,
  },
  (table) => [index("auth_verification_identifier_idx").on(table.identifier)],
);

/**
 * The agents people have connected, on Better Auth 1.7's OAuth server.
 *
 * Property names are the library's again: the Drizzle adapter finds a model by
 * the name it is exported under and a field by its property, and the library
 * compares the two with its own list before it touches either, so a column it
 * expects has to be here whether or not this deployment uses it. The models it
 * has and these do not — resources, client assertions, a key set — are taken
 * out of its list in `src/server/oauth-provider.ts`, which says why none of
 * them is reached.
 *
 * Tokens are stored as SHA-256 hashes, never as sent. `legacyId` is ours, on
 * the three tables that have it: it names the row a 0.2.2 replica reads for the
 * same grant, and `src/server/services/oauth-legacy.ts` says what the pair is
 * for and when it goes.
 */
export const oauthClient = pgTable(
  "auth_agent_client",
  {
    id: text("id").primaryKey(),
    clientId: text("client_id").notNull().unique(),
    clientSecret: text("client_secret"),
    clientDiscoveryId: text("client_discovery_id"),
    disabled: boolean("disabled").default(false),
    skipConsent: boolean("skip_consent"),
    enableEndSession: boolean("enable_end_session"),
    subjectType: text("subject_type"),
    // Null for every client this deployment registers, which the library reads
    // as "whatever the server supports". A list here would pin a client to the
    // scopes that existed on the day it registered.
    scopes: text("scopes").array(),
    clientCredentialsScopes: text("client_credentials_scopes").array(),
    userId: text("user_id").references(() => user.id, { onDelete: "cascade" }),
    name: text("name"),
    uri: text("uri"),
    icon: text("icon"),
    contacts: text("contacts").array(),
    tos: text("tos"),
    policy: text("policy"),
    softwareId: text("software_id"),
    softwareVersion: text("software_version"),
    softwareStatement: text("software_statement"),
    redirectUris: text("redirect_uris").array().notNull(),
    postLogoutRedirectUris: text("post_logout_redirect_uris").array(),
    backchannelLogoutUri: text("backchannel_logout_uri"),
    backchannelLogoutSessionRequired: boolean("backchannel_logout_session_required"),
    tokenEndpointAuthMethod: text("token_endpoint_auth_method"),
    // Null here too, which is neither "web" nor "native": a web client may not
    // use a loopback redirect, and a native one may not use some that 0.2.2
    // accepted.
    applicationType: text("application_type"),
    jwks: text("jwks"),
    jwksUri: text("jwks_uri"),
    grantTypes: text("grant_types").array(),
    responseTypes: text("response_types").array(),
    requirePKCE: boolean("require_pkce"),
    dpopBoundAccessTokens: boolean("dpop_bound_access_tokens").default(false),
    referenceId: text("reference_id"),
    metadata: jsonb("metadata"),
    // When somebody first approved this client or it was first issued a token,
    // and never cleared. Revoking deletes the consent and token rows, so their
    // absence cannot tell a client nobody finished registering from one that
    // was used and then disconnected; this can, and `pruneAbandonedClients`
    // keeps every client it is set on. Not a Better Auth field: the library
    // neither reads nor writes it, and the column is nullable so its inserts
    // need not know it is here.
    firstAuthorizedAt: timestamp("first_authorized_at", { withTimezone: true }),
    ...timestamps,
  },
  (table) => [index("agent_client_user_idx").on(table.userId)],
);

export const oauthRefreshToken = pgTable(
  "auth_agent_refresh",
  {
    id: text("id").primaryKey(),
    token: text("token").notNull().unique(),
    clientId: text("client_id")
      .notNull()
      .references(() => oauthClient.clientId, { onDelete: "cascade" }),
    // The browser session that approved the grant, which the library writes and
    // `settleTokens` clears before anything can read it: an agent outlives the
    // session it was connected from. No foreign key, because on a cluster one
    // would lock every session in the deployment for each token issued.
    sessionId: text("session_id"),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    referenceId: text("reference_id"),
    authorizationCodeId: text("authorization_code_id"),
    resources: text("resources").array(),
    requestedUserInfoClaims: text("requested_user_info_claims").array(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    revoked: timestamp("revoked", { withTimezone: true }),
    rotatedAt: timestamp("rotated_at", { withTimezone: true }),
    rotationReplayResponse: text("rotation_replay_response"),
    rotationReplayExpiresAt: timestamp("rotation_replay_expires_at", { withTimezone: true }),
    authTime: timestamp("auth_time", { withTimezone: true }),
    confirmation: jsonb("confirmation"),
    scopes: text("scopes").array().notNull(),
    legacyId: text("legacy_id").references(() => legacyOauthAccessToken.id, {
      onDelete: "cascade",
    }),
  },
  (table) => [
    index("agent_refresh_client_idx").on(table.clientId),
    index("agent_refresh_user_idx").on(table.userId),
    index("agent_refresh_session_idx").on(table.sessionId),
    index("agent_refresh_code_idx").on(table.authorizationCodeId),
    index("agent_refresh_legacy_idx").on(table.legacyId),
  ],
);

export const oauthAccessToken = pgTable(
  "auth_agent_access",
  {
    id: text("id").primaryKey(),
    token: text("token").notNull().unique(),
    clientId: text("client_id")
      .notNull()
      .references(() => oauthClient.clientId, { onDelete: "cascade" }),
    sessionId: text("session_id"),
    userId: text("user_id").references(() => user.id, { onDelete: "cascade" }),
    referenceId: text("reference_id"),
    authorizationCodeId: text("authorization_code_id"),
    resources: text("resources").array(),
    requestedUserInfoClaims: text("requested_user_info_claims").array(),
    refreshId: text("refresh_id").references(() => oauthRefreshToken.id, { onDelete: "cascade" }),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    revoked: timestamp("revoked", { withTimezone: true }),
    confirmation: jsonb("confirmation"),
    scopes: text("scopes").array().notNull(),
    legacyId: text("legacy_id").references(() => legacyOauthAccessToken.id, {
      onDelete: "cascade",
    }),
  },
  (table) => [
    index("agent_access_client_idx").on(table.clientId),
    index("agent_access_user_idx").on(table.userId),
    index("agent_access_session_idx").on(table.sessionId),
    index("agent_access_code_idx").on(table.authorizationCodeId),
    index("agent_access_refresh_idx").on(table.refreshId),
    index("agent_access_legacy_idx").on(table.legacyId),
  ],
);

export const oauthConsent = pgTable(
  "auth_agent_consent",
  {
    id: text("id").primaryKey(),
    clientId: text("client_id")
      .notNull()
      .references(() => oauthClient.clientId, { onDelete: "cascade" }),
    userId: text("user_id").references(() => user.id, { onDelete: "cascade" }),
    referenceId: text("reference_id"),
    resources: text("resources").array(),
    requestedUserInfoClaims: text("requested_user_info_claims").array(),
    scopes: text("scopes").array().notNull(),
    // What the client asked for, where `scopes` is what the person granted.
    // Ours rather than the library's, and null for an approval from before
    // there was a choice, which granted everything asked.
    requestedScopes: text("requested_scopes").array(),
    ...timestamps,
    legacyId: text("legacy_id").references(() => legacyOauthConsent.id, { onDelete: "cascade" }),
  },
  (table) => [
    index("agent_consent_client_idx").on(table.clientId),
    index("agent_consent_user_idx").on(table.userId),
    index("agent_consent_legacy_idx").on(table.legacyId),
  ],
);

/**
 * The same three things as 0.2.2 and everything before it kept them.
 *
 * Nothing here is the record anymore. They stay for one release because a
 * rolling update runs a 0.2.2 replica beside this one, reading these names, and
 * `src/server/services/oauth-legacy.ts` is the only file that touches them.
 * `adoptedAt` is this release's and 0.2.2 never writes it, which is what makes
 * it say whether the row has a counterpart above: null is a grant an older
 * replica made that nobody here has seen, and set is one that has been copied
 * once and is never copied again, however its counterpart went.
 */
export const legacyOauthApplication = pgTable(
  "auth_oauth_application",
  {
    id: text("id").primaryKey(),
    name: text("name").notNull(),
    icon: text("icon"),
    metadata: text("metadata"),
    clientId: text("client_id").notNull().unique(),
    clientSecret: text("client_secret"),
    redirectUrls: text("redirect_urls").notNull(),
    type: text("type").notNull(),
    disabled: boolean("disabled").default(false),
    userId: text("user_id").references(() => user.id, { onDelete: "cascade" }),
    firstAuthorizedAt: timestamp("first_authorized_at", { withTimezone: true }),
    ...timestamps,
  },
  (table) => [index("oauth_application_user_idx").on(table.userId)],
);

export const legacyOauthAccessToken = pgTable(
  "auth_oauth_access_token",
  {
    id: text("id").primaryKey(),
    accessToken: text("access_token").notNull().unique(),
    refreshToken: text("refresh_token").notNull().unique(),
    accessTokenExpiresAt: timestamp("access_token_expires_at", { withTimezone: true }).notNull(),
    refreshTokenExpiresAt: timestamp("refresh_token_expires_at", { withTimezone: true }).notNull(),
    clientId: text("client_id")
      .notNull()
      .references(() => legacyOauthApplication.clientId, { onDelete: "cascade" }),
    userId: text("user_id").references(() => user.id, { onDelete: "cascade" }),
    scopes: text("scopes").notNull(),
    ...timestamps,
    adoptedAt: timestamp("adopted_at", { withTimezone: true }),
  },
  (table) => [
    index("oauth_access_token_client_idx").on(table.clientId),
    index("oauth_access_token_user_idx").on(table.userId),
  ],
);

export const legacyOauthConsent = pgTable(
  "auth_oauth_consent",
  {
    id: text("id").primaryKey(),
    clientId: text("client_id")
      .notNull()
      .references(() => legacyOauthApplication.clientId, { onDelete: "cascade" }),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    scopes: text("scopes").notNull(),
    consentGiven: boolean("consent_given").default(false),
    ...timestamps,
    adoptedAt: timestamp("adopted_at", { withTimezone: true }),
  },
  (table) => [
    index("oauth_consent_client_idx").on(table.clientId),
    index("oauth_consent_user_idx").on(table.userId),
  ],
);

export const mcpSigningKeys = pgTable("auth_mcp_signing_key", {
  id: text("id").primaryKey(),
  algorithm: text("algorithm").default("RS256").notNull(),
  publicJwk: jsonb("public_jwk").notNull(),
  privateJwk: jsonb("private_jwk").notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  retiredAt: timestamp("retired_at", { withTimezone: true }),
});

/**
 * The one-time code that claims an unclaimed deployment, when the operator did
 * not choose one.
 *
 * A row rather than a module variable because the web tier can run more than one
 * replica: a code generated per process is printed by the pod that generated it
 * and rejected by every other, so the claim documented in the chart's own notes
 * failed about half the time. One row, so it is the same code whichever pod
 * answers.
 */
export const ownerSetupTokens = pgTable("auth_owner_setup_token", {
  id: text("id").primaryKey(),
  token: text("token").notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
});

// Exported although nothing outside this file names them: drizzle-kit discovers
// enums by enumerating this module's exports, and un-exporting one makes it
// generate a `DROP TYPE` for a type every column of that kind still uses.
export const accountTypeEnum = pgEnum("ledger_account_type", accountTypes);
export const systemAccountKindEnum = pgEnum("system_account_kind", systemAccountKinds);
export const categoryKindEnum = pgEnum("category_kind", categoryKinds);
export const transactionTypeEnum = pgEnum("transaction_type", transactionTypes);
export const stagedStatusEnum = pgEnum("staged_status", stagedStatuses);
export const proposalKindEnum = pgEnum("proposal_kind", proposalKinds);
export const reconciliationKindEnum = pgEnum("reconciliation_kind", reconciliationKinds);
export const actorSourceEnum = pgEnum("actor_source", actorSources);
export const recurrenceFrequencyEnum = pgEnum("recurrence_frequency", recurrenceFrequencies);
export const recurrenceMonthPolicyEnum = pgEnum("recurrence_month_policy", recurrenceMonthPolicies);
export const recurrenceWeekendPolicyEnum = pgEnum(
  "recurrence_weekend_policy",
  recurrenceWeekendPolicies,
);
export const userThemeEnum = pgEnum("user_theme", themes);
export const budgetPeriodUnitEnum = pgEnum("budget_period_unit", budgetPeriodUnits);
export const budgetAmountRuleEnum = pgEnum("budget_amount_rule", budgetAmountRules);
export const budgetGroupPolicyEnum = pgEnum("budget_group_policy", budgetGroupPolicies);
export const planEnum = pgEnum("billing_plan", plans);
export const billingOperationStateEnum = pgEnum("billing_operation_state", billingOperationStates);
export const importBatchKindEnum = pgEnum("import_batch_kind", importBatchKinds);
export const savedFilterPageEnum = pgEnum("saved_filter_page", savedFilterPages);

export const userPreferences = pgTable(
  "user_preferences",
  {
    userId: text("user_id")
      .primaryKey()
      .references(() => user.id, { onDelete: "cascade" }),
    timezone: text("timezone").default("UTC").notNull(),
    defaultCurrency: text("default_currency").default("USD").notNull(),
    // Defaults to following the machine, which is also what every row that
    // existed before this column lands on. A NOT NULL add with a constant default
    // is metadata-only on PostgreSQL 11 and later, so there is no backfill to
    // write and no table rewrite to wait for.
    theme: userThemeEnum("theme").default("system").notNull(),
    // Whether a waiting row with no category is offered the one its payee was
    // last filed under. On for everybody, those who were here before it too: it
    // writes nothing until somebody says to use one.
    suggestCategories: boolean("suggest_categories").default(true).notNull(),
    // Whether the starter categories have been answered, by taking some or by
    // turning them down, which is what offering them once means.
    starterCategoriesAnswered: boolean("starter_categories_answered").default(false).notNull(),
    ...timestamps,
  },
  (table) => [
    check(
      "user_preferences_default_currency_check",
      sql`${table.defaultCurrency} ~ '^[A-Z]{2,12}$'`,
    ),
  ],
);

/**
 * Which day somebody's month starts on, from which month (`src/shared/periods.ts`).
 *
 * A row per choice that was ever in force and not one day on the preferences,
 * because a month that is over keeps the days it had: a carry is folded from
 * the first month on every read, and one day for all of them would move money
 * between months that have closed. Nobody who never chose has a row.
 *
 * Its key is the person and the month, so choosing again before a choice begins
 * replaces it, and a cluster can distribute the table as it is.
 */
export const monthStarts = pgTable(
  "month_start",
  {
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    /** A month's key, the first of a calendar month, as a budget's period has. */
    firstMonth: date("first_month").notNull(),
    day: smallint("day").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.userId, table.firstMonth] }),
    check("month_start_day_check", sql`${table.day} between 1 and 31`),
    check("month_start_first_month_check", sql`extract(day from ${table.firstMonth}) = 1`),
  ],
);

/**
 * Sign-in and other auth attempts, counted where every replica can see them.
 *
 * Better Auth counts in the process by default, which bounds nothing once there
 * is more than one: each replica keeps its own tally, so the allowance is
 * multiplied by the replica count and a guesser only has to spread their
 * attempts. The model name and its three fields are Better Auth's, not ours.
 *
 * `key` is unique because two rows for one key split the count between them,
 * which reads as half the attempts having happened. A race to insert raises
 * here and Better Auth re-reads rather than failing the request.
 */
export const rateLimit = pgTable(
  "auth_rate_limit",
  {
    id: text("id").primaryKey(),
    key: text("key").notNull(),
    count: integer("count").notNull(),
    // Milliseconds since the epoch, which is past what an integer holds.
    lastRequest: bigint("last_request", { mode: "number" }).notNull(),
  },
  (table) => [
    uniqueIndex("auth_rate_limit_key_unique").on(table.key),
    index("auth_rate_limit_last_request_idx").on(table.lastRequest),
  ],
);

export const ledgerAccounts = pgTable(
  "ledger_account",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    type: accountTypeEnum("type").notNull(),
    // Set only on the server-owned counter-accounts that balance deposits,
    // withdrawals, and cross-currency transfers. Null means a real account.
    systemKind: systemAccountKindEnum("system_kind"),
    /**
     * Whether the money here is money the budget is about.
     *
     * On by default and on for credit cards, which is the decision worth
     * writing down: a card sits outside the cash flow statement's set on
     * purpose, and leaving it out here too would mean spending on a card
     * empties an envelope while no cash leaves the perimeter — so the page
     * would say there is more money to assign than there is.
     */
    inBudget: boolean("in_budget").default(true).notNull(),
    currency: text("currency").notNull(),
    institution: text("institution"),
    notes: text("notes"),
    openingDate: date("opening_date").notNull(),
    openingBalance: numeric("opening_balance", { precision: 44, scale: 18 }).default("0").notNull(),
    archivedAt: timestamp("archived_at", { withTimezone: true }),
    /**
     * Whether this is one of the accounts the person keeps usable.
     *
     * The *choice*, not the answer. On a plan with no account limit it means
     * nothing and every account is writable whatever it says; on a limited one
     * it is how somebody says which of their accounts stay live and which go
     * read-only. `frozenAccountIds` in `src/shared/domain.ts` combines the two
     * and is the only thing that decides, because whether an account is frozen
     * has to change the moment an entitlement does — an operator override can
     * expire overnight with no code running, and a column somebody wrote on the
     * way down would still say what it said then.
     *
     * Defaulting to true is what makes this safe to add to a ledger that
     * already exists: nothing is frozen until a plan says so, and then the
     * ordering rule decides until the person chooses.
     *
     * Two writers, not one. The chooser writes the choice, and every change to
     * the live set writes true across it whenever the live accounts all fit on
     * the free plan — `accountsToMarkActive` — because at that point every one
     * of them is in use, and a false left standing there comes back to freeze
     * an account somebody has been using the next time the count goes over.
     */
    active: boolean("active").default(true).notNull(),
    /**
     * What a lender would tell somebody about a loan, and nothing the books
     * use: no posting, balance or report reads any of these. They are what the
     * payoff projection starts from (`src/shared/loans.ts`), and every one is
     * optional because a loan is a balance whether or not its terms are known.
     *
     * Read only where the type is `loan`, and no check says so. A server on an
     * earlier release can change an account's type while a rollout moves and has
     * never heard of these, so a check would refuse that edit for a reason
     * nobody could see. The service clears them instead.
     */
    interestRate: numeric("interest_rate", { precision: 9, scale: 6 }),
    // Principal and interest alone, which is what a rate and a balance explain.
    loanPayment: numeric("loan_payment", { precision: 44, scale: 18 }),
    // What the same payment also carries: taxes, insurance, a fee.
    loanPaymentExtras: numeric("loan_payment_extras", { precision: 44, scale: 18 }),
    interestCompounding: text("interest_compounding").default("monthly").notNull(),
    version: integer("version").default(1).notNull(),
    ...timestamps,
  },
  (table) => [
    // Names are unique among the accounts a person keeps. The server's own
    // counter-accounts are excluded, because naming an account "Expenses (USD)"
    // would otherwise collide with one and leave the ledger unable to open it.
    uniqueIndex("ledger_account_user_name_unique")
      .on(table.userId, table.name)
      .where(sql`${table.systemKind} is null`),
    // Also the index every "this person's accounts" read uses. A bare
    // user_id index would be a second copy of this one's leading column.
    unique("ledger_account_user_id_id_unique").on(table.userId, table.id),
    // Lets postings and transactions carry a foreign key that includes the
    // currency, so no row can name an amount in a currency its account does
    // not hold.
    unique("ledger_account_user_id_currency_unique").on(table.userId, table.id, table.currency),
    uniqueIndex("ledger_account_system_kind_unique")
      .on(table.userId, table.systemKind, table.currency)
      .where(sql`${table.systemKind} is not null`),
    check("ledger_account_currency_check", sql`${table.currency} ~ '^[A-Z]{2,12}$'`),
    check("ledger_account_version_check", sql`${table.version} >= 1`),
    check(
      "ledger_account_loan_check",
      sql`(${table.interestRate} is null or ${table.interestRate} >= 0)
        and (${table.loanPayment} is null or ${table.loanPayment} > 0)
        and (${table.loanPaymentExtras} is null or ${table.loanPaymentExtras} >= 0)
        and ${table.interestCompounding} in ('monthly', 'twice_yearly')`,
    ),
  ],
);

export const categories = pgTable(
  "category",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    kind: categoryKindEnum("kind").notNull(),
    /**
     * At most one group, and never a group of groups.
     *
     * A single-column reference, unlike every other cross-table link here but
     * a template's reminder, which pair the tenant with the id. `on delete set null` sets *every*
     * column of the constraint, so the composite form would null the tenant as
     * well and fail against `user_id not null` — PostgreSQL 15 can name the
     * column to clear and Drizzle cannot emit that. What the composite key
     * bought was a cross-tenant assignment being impossible in the database;
     * that is checked in `resolveCategoryGroup` instead, on the one path that
     * writes this column, and `tests/integration/tenant-isolation...` holds it.
     */
    groupId: uuid("group_id").references(() => categoryGroups.id, { onDelete: "set null" }),
    archivedAt: timestamp("archived_at", { withTimezone: true }),
    version: integer("version").default(1).notNull(),
    ...timestamps,
  },
  (table) => [
    // Leads with the tenant, so it is also the index a read of one person's
    // categories uses. A bare user_id index would duplicate its first column.
    unique("category_user_name_unique").on(table.userId, table.name),
    unique("category_user_id_id_unique").on(table.userId, table.id),
    // Deleting a group leaves its categories where they are, ungrouped. The
    // group was a way of reading them, and removing it is not a reason to lose
    // what it was reading.
    index("category_group_idx").on(table.userId, table.groupId),
    // For the SET NULL action itself. The foreign key is single-column (the
    // 0016 comment says why the tenant cannot be in it), so its referential
    // update runs `where group_id = $1` with no user_id — which the composite
    // above, led by the tenant, cannot serve. Without this, every group
    // delete sequentially scanned the whole cross-tenant category table.
    //
    // A cluster drops it, in `0023` step 2b: there the key is composite and
    // NO ACTION, so the check carries the owner and the composite above serves
    // it, and nothing in `src/` ever filters `group_id` alone. It stays here
    // because a plain PostgreSQL keeps the single-column key that needs it.
    index("category_group_reference_idx").on(table.groupId),
    check("category_version_check", sql`${table.version} >= 1`),
  ],
);

/**
 * One level of grouping over categories, and one level only.
 *
 * Arbitrary depth is refused rather than unimplemented. hledger shows what it
 * costs: spending in an unbudgeted grandchild rolls up to the nearest budgeted
 * ancestor, and the totals stop agreeing with themselves. One level has no
 * grandchild, so there is nothing to misattribute.
 */
export const categoryGroups = pgTable(
  "category_group",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    /**
     * The name with case and spacing taken out, which is what uniqueness is
     * about. The same normalization categories and payees already use, so
     * "Fixed Costs" and "fixed costs" are one group here as they would be one
     * category there.
     */
    normalizedName: text("normalized_name").notNull(),
    policy: budgetGroupPolicyEnum("policy").notNull(),
    version: integer("version").default(1).notNull(),
    ...timestamps,
  },
  (table) => [
    unique("category_group_user_normalized_unique").on(table.userId, table.normalizedName),
    unique("category_group_user_id_id_unique").on(table.userId, table.id),
    check("category_group_version_check", sql`${table.version} >= 1`),
  ],
);

/**
 * A word somebody puts on entries: a trip, a client, "owed to me".
 *
 * It has no kind, no group and no budget, because a category already says what
 * the money was for and this must not become a second way to say it. An entry
 * names its tags by id, so renaming one is this row and nothing else.
 */
export const tags = pgTable(
  "tag",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    /** The name with case and spacing set aside, as a category group keeps it. */
    normalizedName: text("normalized_name").notNull(),
    version: integer("version").default(1).notNull(),
    ...timestamps,
  },
  (table) => [
    unique("tag_user_normalized_unique").on(table.userId, table.normalizedName),
    check("tag_version_check", sql`${table.version} >= 1`),
  ],
);

export const importBatches = pgTable(
  "import_batch",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    fileName: text("file_name").notNull(),
    fileHash: text("file_hash").notNull(),
    delimiter: text("delimiter").notNull(),
    mapping: jsonb("mapping").notNull(),
    rowCount: integer("row_count").notNull(),
    // A CSV or a Simple Balance file. The delimiter and the mapping above
    // describe a CSV and mean nothing for the other, so the batch says which it
    // was rather than leaving an empty mapping to be read as a CSV nobody
    // mapped. `csv` by default, because every batch written before the
    // ledger-file import was one, and a constant default is what lets 0026 add
    // the column without rewriting a row.
    kind: importBatchKindEnum("kind").default("csv").notNull(),
    ...timestamps,
  },
  (table) => [
    unique("import_batch_user_id_id_unique").on(table.userId, table.id),
    index("import_batch_user_created_idx").on(table.userId, table.createdAt, table.id),
    check("import_batch_row_count_check", sql`${table.rowCount} >= 0`),
  ],
);

export const transactions = pgTable(
  "ledger_transaction",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    type: transactionTypeEnum("type").notNull(),
    date: date("date").notNull(),
    description: text("description"),
    payee: text("payee").notNull(),
    categoryId: uuid("category_id"),
    // Its tags, in the order they were typed, and null for none. An array rather
    // than a table between the two, so an entry's tags are read, compared,
    // versioned and audited with the entry, as its category is. No foreign key
    // can hold an array: `services/tags.ts` takes a tag off everything in the
    // transaction that deletes it, under the lock every write naming one takes.
    tagIds: uuid("tag_ids").array(),
    // Which template this came from, if any. Provenance rather than current
    // state, so it carries no foreign key: deleting a template is allowed and
    // leaves the transactions made from it untouched, which a restricting key
    // would forbid and a cascading one would turn into data loss.
    templateId: uuid("template_id"),
    // The id this entry was first written under, when it arrived in a Simple
    // Balance file: identity, and nothing else. It is what recognizes the same
    // entry arriving a second time — a transfer in two accounts' files, a
    // ledger moved away and back — so the second is skipped rather than
    // flagged, and what an export writes as the entry's id, so the identity
    // survives every move after the first. Null on an entry written here,
    // whose own id is its origin. No foreign key, because what it names is a
    // row in another ledger, and never sent in a view, because nothing on a
    // page shows it.
    importOrigin: uuid("import_origin"),
    notes: text("notes"),
    // Where the papers behind this entry are: a receipt, a document in somebody's
    // own archive. Addresses and nothing else, and nothing here ever opens one.
    // Null rather than an empty list where there is none, so the entries without
    // any — nearly all of them — hold no bytes for it.
    links: text("links").array(),
    externalId: text("external_id"),
    // A transfer is a line on two statements, and each bank numbers its own.
    // `external_id` is the only reference of an entry one file brought, and
    // the sending bank's once a second file has brought the other half.
    destinationExternalId: text("destination_external_id"),
    sourceAccountId: uuid("source_account_id"),
    destinationAccountId: uuid("destination_account_id"),
    sourceAmount: numeric("source_amount", { precision: 44, scale: 18 }),
    destinationAmount: numeric("destination_amount", { precision: 44, scale: 18 }),
    sourceCurrency: text("source_currency"),
    destinationCurrency: text("destination_currency"),
    effectiveRate: numeric("effective_rate", { precision: 44, scale: 18 }),
    // How many legs this is split across, read by nothing but the check below.
    // Every "is this a split" question elsewhere counts leg rows instead, so if
    // this ever drifted it would weaken the check rather than answer anything
    // incorrectly.
    legCount: smallint("leg_count").default(0).notNull(),
    // Whether it is here to make a balance right rather than to record money
    // somebody knows about. It stays set while the entry is filed under a
    // category, which decides where the other half goes until it is taken off.
    adjustment: boolean("adjustment").default(false).notNull(),
    version: integer("version").default(1).notNull(),
    deletedAt: timestamp("deleted_at", { withTimezone: true }),
    ...timestamps,
  },
  (table) => [
    unique("ledger_transaction_user_id_id_unique").on(table.userId, table.id),
    foreignKey({
      columns: [table.userId, table.categoryId],
      foreignColumns: [categories.userId, categories.id],
      name: "ledger_transaction_category_owner_fk",
    }),
    foreignKey({
      columns: [table.userId, table.sourceAccountId],
      foreignColumns: [ledgerAccounts.userId, ledgerAccounts.id],
      name: "ledger_transaction_source_account_owner_fk",
    }),
    foreignKey({
      columns: [table.userId, table.destinationAccountId],
      foreignColumns: [ledgerAccounts.userId, ledgerAccounts.id],
      name: "ledger_transaction_destination_account_owner_fk",
    }),
    // The normalized payee, indexed as the expression that reads it. Resolving a
    // payee to the spelling the ledger already keeps runs on every single
    // transaction write, and matching on
    // `lower(regexp_replace(trim(normalize(payee, NFKC)), ...))` is an expression
    // no plain column index serves — so each save sequentially scanned the
    // tenant's own rows. Measured on five thousand transactions: 6.3ms and 205
    // buffers became 0.02ms and 3.
    //
    // Every function in it is immutable, which is what lets it be indexed at all.
    // The spelling has to stay identical to the one in
    // services/payees.ts, and a test compares the two rather than trusting them.
    index("transaction_user_payee_normalized_idx").on(
      table.userId,
      sql`lower(regexp_replace(trim(normalize(${table.payee}, NFKC)), '\\s+', ' ', 'g'))`,
    ),
    index("transaction_user_date_idx").on(table.userId, table.date, table.id),
    index("transaction_user_source_account_idx").on(table.userId, table.sourceAccountId),
    index("transaction_user_destination_account_idx").on(table.userId, table.destinationAccountId),
    index("transaction_user_category_idx").on(table.userId, table.categoryId),
    index("transaction_user_template_idx").on(table.userId, table.templateId),
    // Every entry with one tag. The owner is not in it because GIN has no
    // operator for text here, and need not be: a tag's id belongs to one person.
    // Asking for a tag implies there are some, so the planner uses it unprompted.
    index("transaction_tags_idx")
      .using("gin", table.tagIds)
      .where(sql`${table.tagIds} is not null`),
    index("transaction_external_id_idx").on(table.userId, table.externalId),
    index("transaction_destination_external_id_idx")
      .on(table.userId, table.destinationExternalId)
      .where(sql`${table.destinationExternalId} is not null`),
    // The adjustments nobody has filed, which `repairMispostedEntries` looks
    // through on every tick of the scheduler, in every ledger at once.
    index("transaction_unfiled_adjustment_idx")
      .on(table.userId, table.id)
      .where(
        sql`${table.adjustment} and ${table.categoryId} is null and ${table.deletedAt} is null`,
      ),
    // One entry per origin per ledger, which is the rule an import's skip
    // rests on, held where two concurrent imports cannot both pass it.
    // Unique rather than only indexed because the skip is a read and a read
    // can race: two parts naming one origin, or a commit landing between an
    // import's two lookups, would otherwise both write it. Partial, so the
    // entries typed here — nearly all of them, on most ledgers — cost the
    // index nothing; and led by the owner, which is what lets Citus enforce
    // it at all, since a unique index there must hold the distribution
    // column.
    uniqueIndex("transaction_user_import_origin_unique")
      .on(table.userId, table.importOrigin)
      .where(sql`${table.importOrigin} is not null`),
    check("ledger_transaction_version_check", sql`${table.version} >= 1`),
    check(
      "ledger_transaction_payee_check",
      sql`char_length(trim(${table.payee})) between 1 and 160`,
    ),
    check(
      "ledger_transaction_description_check",
      sql`${table.description} is null or char_length(${table.description}) <= 240`,
    ),
    check(
      "ledger_transaction_shape_check",
      sql`
        (
          ${table.type} = 'deposit'
          and ${table.sourceAccountId} is null
          and ${table.sourceAmount} is null
          and ${table.sourceCurrency} is null
          and ${table.destinationAccountId} is not null
          and ${table.destinationAmount} is not null
          and ${table.destinationAmount} > 0
          and ${table.destinationCurrency} is not null
          and ${table.destinationCurrency} ~ '^[A-Z]{2,12}$'
          and ${table.effectiveRate} is null
        )
        or
        (
          ${table.type} = 'withdrawal'
          and ${table.sourceAccountId} is not null
          and ${table.sourceAmount} is not null
          and ${table.sourceAmount} > 0
          and ${table.sourceCurrency} is not null
          and ${table.sourceCurrency} ~ '^[A-Z]{2,12}$'
          and ${table.destinationAccountId} is null
          and ${table.destinationAmount} is null
          and ${table.destinationCurrency} is null
          and ${table.effectiveRate} is null
        )
        or
        (
          ${table.type} = 'transfer'
          and ${table.sourceAccountId} is not null
          and ${table.destinationAccountId} is not null
          and ${table.sourceAccountId} <> ${table.destinationAccountId}
          and ${table.sourceAmount} is not null
          and ${table.sourceAmount} > 0
          and ${table.destinationAmount} is not null
          and ${table.destinationAmount} > 0
          and ${table.sourceCurrency} is not null
          and ${table.sourceCurrency} ~ '^[A-Z]{2,12}$'
          and ${table.destinationCurrency} is not null
          and ${table.destinationCurrency} ~ '^[A-Z]{2,12}$'
          and ${table.effectiveRate} is not null
          and ${table.effectiveRate} > 0
          and (
            (
              ${table.sourceCurrency} = ${table.destinationCurrency}
              and ${table.sourceAmount} = ${table.destinationAmount}
              and ${table.effectiveRate} = 1
            )
            or ${table.sourceCurrency} <> ${table.destinationCurrency}
          )
        )
      `,
    ),
    // A split is a cardinality inside an existing shape, not a fourth shape: a
    // split withdrawal still names one account and one source amount, so the
    // shape check above needs no clause about it and stays frozen.
    //
    // What this does enforce is that legs and a single category can never both
    // be recorded, so no query has to decide which of two labels wins, and that
    // a split has at least two legs, making "one leg is not a split" a fact
    // about the row rather than a rule every screen has to remember.
    check(
      "ledger_transaction_split_check",
      sql`
        ${table.legCount} = 0
        or (
          ${table.legCount} between 2 and ${sql.raw(String(MAX_TRANSACTION_LEGS))}
          and ${table.categoryId} is null
          and ${table.type} <> 'transfer'
        )
      `,
    ),
  ],
);

/**
 * One part of a split transaction: a category's share, or money that went to or
 * came from another of the person's accounts.
 *
 * A leg is not a second record of the money. It **is** the other side of the
 * transaction, cut into pieces: each leg has its own postings, and those
 * postings are what make the entry balance. So "the legs add up to the total"
 * needs no rule of its own — it is the double-entry check that was already
 * there, and there is no way to write a split that satisfies one and not the
 * other.
 *
 * `amount` may be zero because a leg is never deleted. Removing a category from
 * a split posts the leg back down to nothing and leaves the row, since the
 * postings that reference it are append-only. A zeroed leg falls out of every
 * report through the existing `sum(amount) <> 0` filters, and putting the
 * category back reuses the row rather than orphaning it.
 */
export const transactionLegs = pgTable(
  "transaction_leg",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    transactionId: uuid("transaction_id").notNull(),
    // Null is a real answer here, not a missing one: it is the share of the
    // receipt the person chose to leave unfiled.
    categoryId: uuid("category_id"),
    /**
     * The account this part reached, where it moved money rather than spent or
     * earned it: the principal of a loan payment, the 401(k) out of a paycheck.
     * Its postings then name this account in place of a counter-account.
     *
     * Never beside a category, never the account the entry itself is on, and
     * always one in the entry's currency. The check below holds the first. The
     * other two compare rows of three tables, so `prepareTransaction` does.
     */
    accountId: uuid("account_id"),
    // That account's bank's own reference for this part, for the reason a
    // transfer keeps two: its statement, imported again, has to be recognized.
    externalId: text("external_id"),
    // The tags on this share alone. One on the whole entry is on the entry.
    tagIds: uuid("tag_ids").array(),
    // The order the legs were entered in, which is the order they are shown in.
    // Nothing sorts them by amount or by name, because reordering them is an
    // edit the person made on purpose.
    ordinal: smallint("ordinal").default(0).notNull(),
    // On the other side of the entry, so the legs add up to its total. Negative
    // only for a part that names an account and runs the entry's own way: the
    // contribution taken out of a deposit.
    amount: numeric("amount", { precision: 44, scale: 18 }).notNull(),
    note: text("note"),
    ...timestamps,
  },
  (table) => [
    // The target of posting_leg_owner_fk, carrying the transaction so that key
    // can pin a posting's leg, transaction and tenant together in one place.
    //
    // Currency is deliberately not a column here. A leg's postings already have
    // theirs pinned to their account by posting_account_currency_fk, and an
    // entry can be moved to an account in another currency, so a currency on
    // the leg would be a mutable copy that append-only postings could never
    // follow.
    unique("transaction_leg_posting_target_unique").on(table.userId, table.transactionId, table.id),
    foreignKey({
      columns: [table.userId, table.transactionId],
      foreignColumns: [transactions.userId, transactions.id],
      name: "transaction_leg_transaction_owner_fk",
    }).onDelete("cascade"),
    foreignKey({
      columns: [table.userId, table.categoryId],
      foreignColumns: [categories.userId, categories.id],
      name: "transaction_leg_category_owner_fk",
    }),
    foreignKey({
      columns: [table.userId, table.accountId],
      foreignColumns: [ledgerAccounts.userId, ledgerAccounts.id],
      name: "transaction_leg_account_owner_fk",
    }),
    index("transaction_leg_transaction_idx").on(table.userId, table.transactionId, table.ordinal),
    // Serves the category screens, which ask which transactions touched one
    // category without knowing which of them are splits.
    index("transaction_leg_user_category_idx").on(
      table.userId,
      table.categoryId,
      table.transactionId,
    ),
    // Which entries reached one account through a part of a split. Partial,
    // because nearly every leg is a category's share and none of those is asked
    // for this way.
    index("transaction_leg_user_account_idx")
      .on(table.userId, table.accountId, table.transactionId)
      .where(sql`${table.accountId} is not null`),
    index("transaction_leg_external_id_idx")
      .on(table.userId, table.externalId)
      .where(sql`${table.externalId} is not null`),
    index("transaction_leg_tags_idx")
      .using("gin", table.tagIds)
      .where(sql`${table.tagIds} is not null`),
    check("transaction_leg_ordinal_check", sql`${table.ordinal} >= 0`),
    check(
      "transaction_leg_amount_check",
      sql`${table.amount} >= 0 or ${table.accountId} is not null`,
    ),
    check(
      "transaction_leg_one_name_check",
      sql`${table.accountId} is null or ${table.categoryId} is null`,
    ),
    check(
      "transaction_leg_reference_check",
      sql`${table.externalId} is null or ${table.accountId} is not null`,
    ),
    check(
      "transaction_leg_note_check",
      sql`${table.note} is null or char_length(${table.note}) <= 240`,
    ),
  ],
);

export const postings = pgTable(
  "posting",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    // A posting records a transaction, where an account started, or where one
    // was closed. Exactly one of these is set, which the origin check below
    // enforces.
    transactionId: uuid("transaction_id"),
    openingAccountId: uuid("opening_account_id"),
    // Archiving an account posts its remaining balance out to equity so the
    // account ends at zero. Both halves name the account being closed, the same
    // way an opening pair does, so unarchiving can find and undo them.
    closingAccountId: uuid("closing_account_id"),
    accountId: uuid("account_id").notNull(),
    // Which leg of a split this line belongs to: on the side of a split that is
    // cut into parts, and nowhere else. The line lands on a counter-account
    // where the leg is a category's share, and on the person's own account where
    // it names one. Null on the entry's own account, on openings and closings,
    // and on every transaction that is not split.
    legId: uuid("leg_id"),
    // A journal line carries its own date. Money moved on the day it moved, so
    // balances as of a date read this table alone rather than reaching through
    // to a transaction, and changing when something happened moves the posting.
    //
    // A category is deliberately still NOT here. A posting names the leg it
    // belongs to, and the leg holds the one copy of the label, so recategorizing
    // is a single update that leaves the postings alone and cannot make the
    // books and the reports disagree.
    date: date("date").notNull(),
    amount: numeric("amount", { precision: 44, scale: 18 }).notNull(),
    currency: text("currency").notNull(),
    ...timestamps,
    // When the posting was written, and not when its transaction began, which is
    // what the column's own default says. A write that waits for an account began
    // before whatever it waited for, so an entry made after a balance was set
    // read as one that balance had. It is one instant for every posting of one
    // insert, which is what the register tells one write from the next by.
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .$defaultFn(() => sql`statement_timestamp()`)
      .notNull(),
  },
  (table) => [
    foreignKey({
      columns: [table.userId, table.transactionId],
      foreignColumns: [transactions.userId, transactions.id],
      name: "posting_transaction_owner_fk",
    }).onDelete("cascade"),
    // Ties the posting to its account and pins its currency to that account's
    // in one constraint, so a balance can sum without grouping by currency.
    foreignKey({
      columns: [table.userId, table.accountId, table.currency],
      foreignColumns: [ledgerAccounts.userId, ledgerAccounts.id, ledgerAccounts.currency],
      name: "posting_account_currency_fk",
    }),
    // Three columns, so a posting cannot name a leg of a different transaction
    // or a different tenant. MATCH SIMPLE makes it vacuously true whenever any
    // column is null, which is how account-side lines, openings and closings
    // pass it untouched; posting_leg_origin_check closes the one hole that
    // leaves.
    //
    // Every column here is immutable. A key over anything an edit can change
    // could not hold, because these rows are append-only and cannot be brought
    // along: moving an entry to an account in another currency would fail on
    // the key rather than on anything a person could act on.
    //
    // The cascade is required rather than preferred: deleting an account is a
    // single delete of the user row with nothing enumerating tables, and both
    // sides already cascade from there. "A leg is never deleted" is upheld by
    // resyncLegs never issuing one, not by this key.
    foreignKey({
      columns: [table.userId, table.transactionId, table.legId],
      foreignColumns: [transactionLegs.userId, transactionLegs.transactionId, transactionLegs.id],
      name: "posting_leg_owner_fk",
    }).onDelete("cascade"),
    // Both halves of an opening pair name the account they open, so moving an
    // opening date moves the equity side with it.
    foreignKey({
      columns: [table.userId, table.openingAccountId],
      foreignColumns: [ledgerAccounts.userId, ledgerAccounts.id],
      name: "posting_opening_account_owner_fk",
    }),
    index("posting_opening_account_idx").on(table.userId, table.openingAccountId),
    foreignKey({
      columns: [table.userId, table.closingAccountId],
      foreignColumns: [ledgerAccounts.userId, ledgerAccounts.id],
      name: "posting_closing_account_owner_fk",
    }),
    index("posting_closing_account_idx").on(table.userId, table.closingAccountId),
    // Serves every balance-as-of query: one account, dates up to a bound.
    index("posting_user_account_date_idx").on(table.userId, table.accountId, table.date),
    // Serves the dashboard, which sums a date range across counter-accounts.
    index("posting_user_date_idx").on(table.userId, table.date),
    index("posting_transaction_idx").on(table.transactionId),
    index("posting_user_leg_idx").on(table.userId, table.legId),
    // Only a transaction line can belong to a leg. Without this, a null
    // transaction_id would leave posting_leg_owner_fk vacuously satisfied and
    // an opening posting could claim a leg that does not exist.
    check(
      "posting_leg_origin_check",
      sql`${table.legId} is null or ${table.transactionId} is not null`,
    ),
    check(
      "posting_origin_check",
      sql`(case when ${table.transactionId} is null then 0 else 1 end)
        + (case when ${table.openingAccountId} is null then 0 else 1 end)
        + (case when ${table.closingAccountId} is null then 0 else 1 end) = 1`,
    ),
    check("posting_amount_check", sql`${table.amount} <> 0`),
    check("posting_currency_check", sql`${table.currency} ~ '^[A-Z]{2,12}$'`),
  ],
);

export const stagedTransactions = pgTable(
  "staged_transaction",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    status: stagedStatusEnum("status").default("staged").notNull(),
    draft: jsonb("draft").notNull(),
    rawData: jsonb("raw_data"),
    validationIssues: jsonb("validation_issues")
      .default(sql`'[]'::jsonb`)
      .notNull(),
    duplicateOfId: uuid("duplicate_of_id"),
    // What this row would collide with. `duplicateOfId` names a committed
    // transaction it repeats; `duplicateKey` is the same fingerprint the commit
    // check uses, stored so two staged rows that repeat EACH OTHER can be found
    // before the commit refuses them. Without it that kind of duplicate exists
    // only for the instant a commit is attempted.
    duplicateKey: text("duplicate_key"),
    importBatchId: uuid("import_batch_id"),
    committedTransactionId: uuid("committed_transaction_id"),
    // Which recurrence proposed this row, and which occurrence of it.
    // Provenance rather than ownership, so no foreign key: deleting a
    // recurrence must leave what it already proposed alone, which a cascade
    // would destroy and a restricting key would forbid.
    recurrenceId: uuid("recurrence_id"),
    // The instance in the schedule's own sequence, which is not always the date
    // the row carries: a weekend policy moves the date and leaves this alone.
    // This is the identity an occurrence is proposed exactly once under.
    occurrenceDate: date("occurrence_date"),
    // The origin of the entry this row will become, when it arrived in a
    // Simple Balance file, copied onto the entry when the row is committed.
    // `ledger_transaction.import_origin` says why it exists; here it is also
    // what stops a second import of the same file staging the row twice while
    // the first is still waiting for review.
    importOrigin: uuid("import_origin"),
    // Set on a `joined` row, which is one half of a transfer somebody made of
    // two records. The row keeps what it said, so that importing its statement
    // again finds it and undoing the join gives it back. `joinedIntoId` is the
    // waiting row that became the transfer, and `committedTransactionId` the
    // entry it is, or has since been committed as. `joinedDraft` is what that
    // other record said before, which is the half this row does not hold.
    joinedIntoId: uuid("joined_into_id"),
    joinedDraft: jsonb("joined_draft"),
    version: integer("version").default(1).notNull(),
    deletedAt: timestamp("deleted_at", { withTimezone: true }),
    ...timestamps,
  },
  (table) => [
    foreignKey({
      columns: [table.userId, table.duplicateOfId],
      foreignColumns: [transactions.userId, transactions.id],
      name: "staged_transaction_duplicate_owner_fk",
    }),
    foreignKey({
      columns: [table.userId, table.importBatchId],
      foreignColumns: [importBatches.userId, importBatches.id],
      name: "staged_transaction_import_batch_owner_fk",
    }),
    foreignKey({
      columns: [table.userId, table.committedTransactionId],
      foreignColumns: [transactions.userId, transactions.id],
      name: "staged_transaction_committed_owner_fk",
    }),
    index("staged_user_status_created_idx").on(
      table.userId,
      table.status,
      table.createdAt,
      table.id,
    ),
    index("staged_user_import_batch_idx").on(table.userId, table.importBatchId),
    // For the two NO ACTION foreign keys onto ledger_transaction. Deleting a
    // transaction (an account deletion's cascade deletes thousands) makes
    // PostgreSQL check both references per deleted row, and with no index the
    // check is a sequential scan of the queue for every transaction removed.
    index("staged_duplicate_of_reference_idx").on(table.userId, table.duplicateOfId),
    index("staged_committed_reference_idx").on(table.userId, table.committedTransactionId),
    // From a waiting transfer to the row that was joined into it.
    index("staged_user_joined_into_idx")
      .on(table.userId, table.joinedIntoId)
      .where(sql`${table.joinedIntoId} is not null`),
    // Finding the rows that share a fingerprint is a grouped lookup.
    index("staged_user_duplicate_key_idx").on(table.userId, table.duplicateKey),
    // The same expression over the draft's payee, for the same reason: the
    // resolve reads both sides.
    index("staged_user_payee_normalized_idx").on(
      table.userId,
      sql`lower(regexp_replace(trim(normalize(${table.draft} ->> 'payee', NFKC)), '\\s+', ' ', 'g'))`,
    ),
    // Deliberately not qualified by status. A row somebody threw out keeps its
    // place here, which is what stops the next tick proposing that occurrence
    // again as though it had never happened.
    uniqueIndex("staged_recurrence_occurrence_unique")
      .on(table.userId, table.recurrenceId, table.occurrenceDate)
      .where(sql`${table.recurrenceId} is not null`),
    // One waiting row per origin, and only while it waits, unlike the
    // occurrence index above. A row somebody discarded is not a decision about
    // the entry, so importing the file again may stage it again; a row that was
    // committed has handed its origin to the entry, whose own unique index
    // holds it from then on.
    uniqueIndex("staged_user_import_origin_unique")
      .on(table.userId, table.importOrigin)
      .where(sql`${table.importOrigin} is not null and ${table.status} = 'staged'`),
    check(
      "staged_transaction_recurrence_check",
      sql`(${table.recurrenceId} is null) = (${table.occurrenceDate} is null)`,
    ),
    // A proposed row has no bank behind it, said in the schema rather than in a
    // comment somebody has to go and find.
    check(
      "staged_transaction_recurrence_import_check",
      sql`${table.recurrenceId} is null or ${table.importBatchId} is null`,
    ),
    check("staged_transaction_version_check", sql`${table.version} >= 1`),
    check(
      "staged_transaction_status_check",
      sql`
        (
          ${table.status} = 'staged'
          and ${table.deletedAt} is null
          and ${table.committedTransactionId} is null
        )
        or
        (
          ${table.status} = 'deleted'
          and ${table.deletedAt} is not null
          and ${table.committedTransactionId} is null
        )
        or
        (
          ${table.status} = 'committed'
          and ${table.deletedAt} is null
          and ${table.committedTransactionId} is not null
        )
        or
        (
          ${table.status}::text = 'joined'
          and ${table.deletedAt} is null
          and ${table.joinedDraft} is not null
          and (${table.joinedIntoId} is not null or ${table.committedTransactionId} is not null)
        )
      `,
    ),
  ],
);

/**
 * Two records somebody has said are not one transfer, so they are not offered
 * as one again.
 *
 * Each id is what that record was first known by here: a staged row's own, also
 * once it has been committed and is an entry, and an entry's only where no row
 * was ever behind it. No foreign key, because the answer outlives either record
 * and says nothing about anything else once they are gone.
 */
export const declinedTransfers = pgTable(
  "declined_transfer",
  {
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    withdrawalId: uuid("withdrawal_id").notNull(),
    depositId: uuid("deposit_id").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [primaryKey({ columns: [table.userId, table.withdrawalId, table.depositId] })],
);

/**
 * What an account was said to hold on a day, and whether somebody has agreed it
 * with these books.
 *
 * A `statement` is worked through, its entries ticked one by one, and is open
 * until it is finished. A `stated` one is "it holds this much" with no
 * statement behind it, and is finished as it is written. Neither is ever part
 * of a balance: a difference reaches the books as an ordinary entry, and this
 * says which one.
 */
export const reconciliations = pgTable(
  "reconciliation",
  {
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    id: uuid("id").defaultRandom().notNull(),
    accountId: uuid("account_id").notNull(),
    kind: reconciliationKindEnum("kind").notNull(),
    statementDate: date("statement_date").notNull(),
    // In the ledger's sign, so what is owed is negative, whatever the page asked.
    statementBalance: numeric("statement_balance", { precision: 44, scale: 18 }).notNull(),
    finishedAt: timestamp("finished_at", { withTimezone: true }),
    // When what it is made of was last written down: on finishing it, on putting
    // its adjustment right, and at the end of a move that brought it. What is
    // posted after that is a change. Null while there is nothing to compare.
    notedAt: timestamp("noted_at", { withTimezone: true }),
    // The entry that made up the difference. Provenance, so no key: it is an
    // entry like any other, and may be deleted or filed as something else.
    adjustmentId: uuid("adjustment_id"),
    // What the account opened with when that was. Changing it later
    // moves every balance since, and no entry would say why.
    openingBalance: numeric("opening_balance", { precision: 44, scale: 18 }),
    // What the books came to for a statement when that was. Whatever is different
    // now and no changed entry explains, ticks on an earlier statement do.
    notedBalance: numeric("noted_balance", { precision: 44, scale: 18 }),
    // Entries of a stated balance's own day that came after it was set, where the
    // instant above cannot say so: aligning moves that on, and a move of a file
    // writes every entry at once. Provenance, so no key.
    laterEntries: uuid("later_entries").array(),
    version: integer("version").default(1).notNull(),
    ...timestamps,
  },
  (table) => [
    primaryKey({ columns: [table.userId, table.id] }),
    // Cascading, because a server of the release before this one deletes an
    // account without having heard of this table.
    foreignKey({
      columns: [table.userId, table.accountId],
      foreignColumns: [ledgerAccounts.userId, ledgerAccounts.id],
      name: "reconciliation_account_owner_fk",
    }).onDelete("cascade"),
    index("reconciliation_account_date_idx").on(table.userId, table.accountId, table.statementDate),
    uniqueIndex("reconciliation_open_unique")
      .on(table.userId, table.accountId)
      .where(sql`${table.finishedAt} is null`),
    check("reconciliation_version_check", sql`${table.version} >= 1`),
    check(
      "reconciliation_stated_check",
      sql`${table.kind} <> 'stated' or ${table.finishedAt} is not null`,
    ),
  ],
);

/**
 * An entry ticked against a statement, once for each account it moved.
 *
 * By account, because a transfer is a line on two statements that come on
 * different days. The amount and the date are what the entry said when the
 * reconciliation was finished. Nothing is worked out from them: they are here to
 * name what has changed since.
 */
export const reconciliationEntries = pgTable(
  "reconciliation_entry",
  {
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    accountId: uuid("account_id").notNull(),
    transactionId: uuid("transaction_id").notNull(),
    reconciliationId: uuid("reconciliation_id").notNull(),
    date: date("date").notNull(),
    amount: numeric("amount", { precision: 44, scale: 18 }).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.userId, table.accountId, table.transactionId] }),
    foreignKey({
      columns: [table.userId, table.reconciliationId],
      foreignColumns: [reconciliations.userId, reconciliations.id],
      name: "reconciliation_entry_reconciliation_owner_fk",
    }).onDelete("cascade"),
    foreignKey({
      columns: [table.userId, table.transactionId],
      foreignColumns: [transactions.userId, transactions.id],
      name: "reconciliation_entry_transaction_owner_fk",
    }).onDelete("cascade"),
    index("reconciliation_entry_reconciliation_idx").on(table.userId, table.reconciliationId),
    // The primary key starts with the account, and deleting an entry's owner
    // looks for what names the entry.
    index("reconciliation_entry_transaction_idx").on(table.userId, table.transactionId),
  ],
);

/**
 * What an import was about, an account at a time: the days its lines run over,
 * the days the file says it is for, and the balance it gave on the day it gives
 * for it.
 *
 * A file with no balance in it still has a row, because which accounts a file
 * was about is said nowhere else, and an entry a file for one account mentions
 * may be a transfer whose other side is on another's statement.
 */
export const statementBalances = pgTable(
  "statement_balance",
  {
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    importBatchId: uuid("import_batch_id").notNull(),
    accountId: uuid("account_id").notNull(),
    balance: numeric("balance", { precision: 44, scale: 18 }),
    balanceDate: date("balance_date"),
    entriesFrom: date("entries_from"),
    entriesThrough: date("entries_through"),
    // The file's own range, which a quiet month's lines stop short of. Null for a
    // format that has none, and never past the day the file came.
    coversFrom: date("covers_from"),
    coversThrough: date("covers_through"),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.userId, table.importBatchId, table.accountId] }),
    foreignKey({
      columns: [table.userId, table.importBatchId],
      foreignColumns: [importBatches.userId, importBatches.id],
      name: "statement_balance_import_batch_owner_fk",
    }).onDelete("cascade"),
    foreignKey({
      columns: [table.userId, table.accountId],
      foreignColumns: [ledgerAccounts.userId, ledgerAccounts.id],
      name: "statement_balance_account_owner_fk",
    }).onDelete("cascade"),
    index("statement_balance_account_idx").on(table.userId, table.accountId),
    check(
      "statement_balance_dated_check",
      sql`(${table.balance} is null) = (${table.balanceDate} is null)`,
    ),
    check(
      "statement_balance_covers_check",
      sql`(${table.coversFrom} is null) = (${table.coversThrough} is null)`,
    ),
  ],
);

export const idempotencyRecords = pgTable(
  "idempotency_record",
  {
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    operation: text("operation").notNull(),
    key: text("key").notNull(),
    requestHash: text("request_hash").notNull(),
    response: jsonb("response").notNull(),
    ...timestamps,
  },
  (table) => [
    primaryKey({ columns: [table.userId, table.operation, table.key] }),
    check("idempotency_record_request_hash_check", sql`${table.requestHash} ~ '^[0-9a-f]{64}$'`),
    // For the retention sweep, which reads by age and nothing else. The primary
    // key is (user, operation, key), so without this a sweep is a full scan of
    // the table it exists to keep small — and it runs every few minutes.
    index("idempotency_record_created_at_idx").on(table.createdAt),
  ],
);

export const auditEvents = pgTable(
  "audit_event",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    actorSource: actorSourceEnum("actor_source").notNull(),
    clientId: text("client_id"),
    entityType: text("entity_type").notNull(),
    entityId: text("entity_id").notNull(),
    operation: text("operation").notNull(),
    before: jsonb("before"),
    after: jsonb("after"),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    index("audit_user_created_idx").on(table.userId, table.createdAt, table.id),
    index("audit_user_entity_idx").on(table.userId, table.entityType, table.entityId),
    // What one agent did, newest first, and which waiting rows it brought. Only
    // the entries that name one, so a person's own writes pay nothing for it.
    index("audit_user_client_idx")
      .on(table.userId, table.clientId, table.createdAt, table.id)
      .where(sql`${table.clientId} is not null`),
  ],
);

/**
 * A change to the ledger that somebody has asked for and nobody has decided.
 *
 * `request` is the body the direct write would take, already checked once. It
 * names transactions, accounts and categories with no foreign key, because what
 * it asked for may stop being possible before anyone looks: committing it then
 * is refused, which says more than its having quietly gone. Deciding deletes the
 * row and the audit entry keeps what it said, so every row here is waiting.
 */
export const changeProposals = pgTable(
  "change_proposal",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    kind: proposalKindEnum("kind").notNull(),
    request: jsonb("request").notNull(),
    note: text("note"),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [index("change_proposal_user_created_idx").on(table.userId, table.createdAt)],
);

/**
 * A view of Transactions or Reports somebody named to come back to.
 *
 * What it narrows by is JSON checked on the way in, and the accounts, category
 * and tags it names carry no foreign key, for the reason a template's do not: a
 * key would take the view with an old account. One that names something gone
 * says so when it is opened, and shows nothing in its place.
 */
export const savedFilters = pgTable(
  "saved_filter",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    page: savedFilterPageEnum("page").notNull(),
    name: text("name").notNull(),
    /** The name with case and spacing set aside, which is what two of them share. */
    normalizedName: text("normalized_name").notNull(),
    filters: jsonb("filters").notNull(),
    version: integer("version").default(1).notNull(),
    ...timestamps,
  },
  (table) => [
    unique("saved_filter_user_page_name_unique").on(table.userId, table.page, table.normalizedName),
    check("saved_filter_version_check", sql`${table.version} >= 1`),
  ],
);

/**
 * A saved starting point for the transaction form. It records nothing that has
 * happened, posts nothing, and touches no balance.
 *
 * The account and category it names live inside the JSON with no foreign key,
 * deliberately. A key would cascade, so cleaning up an old account would take
 * the user's saved templates with it, which is a loss they never asked for.
 * What they hold instead is an id that is looked up when the template is used
 * and quietly dropped if it no longer resolves.
 */
export const transactionTemplates = pgTable(
  "transaction_template",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    // A partial draft: a field the user left blank is absent rather than empty,
    // so "not saved" and "saved as nothing" cannot be confused at the point of
    // use.
    draft: jsonb("draft").notNull(),
    version: integer("version").default(1).notNull(),
    ...timestamps,
  },
  (table) => [
    // Leads with the tenant, so it serves a read of one person's templates
    // too. A bare user_id index would duplicate its first column.
    unique("transaction_template_user_name_unique").on(table.userId, table.name),
    check(
      "transaction_template_name_check",
      sql`char_length(btrim(${table.name})) between 1 and 120`,
    ),
    check("transaction_template_version_check", sql`${table.version} >= 1`),
  ],
);

/**
 * A reminder to make a transaction from a template, at most one per template.
 *
 * Its own table rather than columns on the template. A template with no reminder
 * is the common case and would carry eight null columns describing a schedule it
 * does not have, and the scheduler needs an index leading with the due date,
 * which on the template table would be an index over mostly nulls.
 *
 * The schedule is a recurrence's, and deliberately the same shape so the same
 * date arithmetic serves both. What a recurrence has no need for is the two
 * things below: a time of day, and a null frequency.
 */
export const templateNotifications = pgTable(
  "template_notification",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    // One reminder per template, and it goes when the template does. By id
    // alone on a single node, the other exception to the composite-key habit
    // besides a category's group: a reminder is written only from a template
    // the person owns, so the id cannot name somebody else's, and `0023` makes
    // the key composite on a cluster, where Citus needs the tenant in it.
    templateId: uuid("template_id")
      .notNull()
      .unique()
      .references(() => transactionTemplates.id, { onDelete: "cascade" }),

    // Null is a reminder that happens once, on the anchor date. A template is
    // filled in by hand and half the reason to be reminded of one is a payment
    // that only ever happens once, so "once" is a first-class answer here rather
    // than a yearly rule nobody means.
    frequency: recurrenceFrequencyEnum("frequency"),
    interval: smallint("interval").default(1).notNull(),
    anchorDate: date("anchor_date").notNull(),
    monthPolicy: recurrenceMonthPolicyEnum("month_policy").default("last_day").notNull(),
    weekendPolicy: recurrenceWeekendPolicyEnum("weekend_policy").default("allow").notNull(),
    positionOrdinal: smallint("position_ordinal"),
    positionWeekday: smallint("position_weekday"),

    // The wall-clock time in the person's own timezone, not an instant. The zone
    // is a preference they can change, and a reminder set for half past eight
    // means half past eight after they move as well as before.
    notifyAt: text("notify_at").notNull(),

    // The last occurrence this has sent for, and the next it will. Null next is
    // "nothing further", which is where a one-time reminder ends up and is what
    // stops the scheduler looking at it again. Same watermark discipline as a
    // recurrence: whether to send is decided from the rule and the person's own
    // clock, never from these, and they only ever move forwards.
    lastNotifiedDate: date("last_notified_date"),
    nextNotificationDate: date("next_notification_date"),

    // No `version` here, unlike every other table. A reminder is replaced whole
    // rather than patched, and the template it belongs to carries the version an
    // edit is checked against, so there is nothing for a second one to guard.
    ...timestamps,
  },
  (table) => [
    index("template_notification_user_idx").on(table.userId),
    // The scheduler's due query, which like the recurrence one has to find work
    // across every ledger before it can know whose it is.
    index("template_notification_due_idx").on(table.nextNotificationDate, table.userId, table.id),
    check(
      "template_notification_interval_check",
      sql`${table.interval} between 1 and ${sql.raw(String(MAX_RECURRENCE_INTERVAL))}`,
    ),
    check(
      "template_notification_notify_at_check",
      sql`${table.notifyAt} ~ '^([01][0-9]|2[0-3]):[0-5][0-9]$'`,
    ),
    // Both or neither, and only where a month is being counted within.
    check(
      "template_notification_position_check",
      sql`(${table.positionOrdinal} is null) = (${table.positionWeekday} is null)`,
    ),
    check(
      "template_notification_position_frequency_check",
      sql`${table.positionOrdinal} is null or ${table.frequency} in ('monthly', 'yearly')`,
    ),
    // A reminder that happens once has no interval and no policies to apply, so
    // it must not be storing a repeating rule's leftovers.
    check(
      "template_notification_once_check",
      sql`${table.frequency} is not null or (${table.interval} = 1 and ${table.positionOrdinal} is null)`,
    ),
  ],
);

/**
 * A saved shape, a schedule, and what to do about the dates a calendar does not
 * have. It posts nothing and commits nothing: on its due date it puts an
 * ordinary row in the review queue and waits for somebody.
 *
 * The accounts and category it names live inside the JSON with no foreign key,
 * for the reason a template's do: a key would cascade, so cleaning up an old
 * account would take the recurrence with it. What differs is what happens when
 * an id stops resolving. A template quietly drops it, because a person is
 * looking at the form. Nobody is looking when this fires, so the row is proposed
 * carrying the reason instead.
 */
export const recurrences = pgTable(
  "recurrence",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    shape: jsonb("shape").notNull(),

    frequency: recurrenceFrequencyEnum("frequency").notNull(),
    // How many periods between occurrences: 1 is every month, 3 is every
    // quarter, and a weekly 2 is what other products call skipping every other
    // one. `interval` is a PostgreSQL type name, so hand-written SQL must quote
    // it; everything here goes through Drizzle, which always does.
    interval: smallint("interval").default(1).notNull(),
    // The first candidate occurrence, and the phase of every later one. Monthly
    // on the 31st is an anchor on the 31st; weekly on Tuesdays is an anchor that
    // is a Tuesday. A separate day-of-month and day-of-week beside this would be
    // two more ways to say what the anchor already says, and two more things
    // that can disagree with it.
    anchorDate: date("anchor_date").notNull(),
    monthPolicy: recurrenceMonthPolicyEnum("month_policy").default("last_day").notNull(),
    weekendPolicy: recurrenceWeekendPolicyEnum("weekend_policy").default("allow").notNull(),
    // "The second Tuesday", "the last Friday", for the monthly and yearly rules
    // that are about a weekday rather than a date. Set together or not at all,
    // and when they are set the anchor's day of the month is not read.
    positionOrdinal: smallint("position_ordinal"),
    positionWeekday: smallint("position_weekday"),

    // Nothing dated before this is ever proposed. Set to the day this was made,
    // in the person's own timezone, and never rewritten. Without it a recurrence
    // anchored in 2019 and created today would open by proposing six years of
    // back-dated rent, and moving the anchor backwards later would do it again.
    proposesFrom: date("proposes_from").notNull(),
    // The last nominal occurrence this has decided: proposed, or passed over by
    // a policy. Null is "has never run", which is the difference between a
    // scheduler that is silent and one with nothing to say. It advances past a
    // skipped occurrence too, or the month a policy passed over is reconsidered
    // on every tick, and turning that policy off a year later would propose a
    // year of back-dated rows at once.
    lastOccurrenceDate: date("last_occurrence_date"),
    // Where the scheduler's due query looks, and nowhere else. A pure function
    // of the rule, proposes_from and last_occurrence_date, written in the same
    // statement as the watermark it follows. Whether to propose is decided from
    // the rule and the person's own calendar date, never from this column, and
    // the read view recomputes it rather than reporting it, so a value that
    // drifted shows up as a recurrence overdue with nothing proposed rather than
    // as a wrong date on a row.
    nextOccurrenceDate: date("next_occurrence_date").notNull(),

    // Whether the scheduler tells this person it proposed something. Beside the
    // rule rather than in it: the rule decides what is proposed, this decides
    // whether anybody hears about it, and a tick that proposes nothing sends
    // nothing whatever this says.
    notifyOnCreate: boolean("notify_on_create").default(false).notNull(),

    version: integer("version").default(1).notNull(),
    ...timestamps,
  },
  (table) => [
    // Leads with the tenant, so it serves a read of one person's recurrences
    // too. A bare user_id index would duplicate its first column.
    unique("recurrence_user_name_unique").on(table.userId, table.name),
    // The one index here that does not lead with the tenant, for the one query
    // that cannot: the scheduler has to find work across every ledger before it
    // can know whose it is. It reads the id and the user id and nothing else,
    // and everything after it runs through an Actor built from that user id.
    index("recurrence_due_idx").on(table.nextOccurrenceDate, table.userId, table.id),
    check("recurrence_name_check", sql`char_length(btrim(${table.name})) between 1 and 120`),
    check(
      "recurrence_interval_check",
      sql`${table.interval} between 1 and ${sql.raw(String(MAX_RECURRENCE_INTERVAL))}`,
    ),
    check("recurrence_version_check", sql`${table.version} >= 1`),
    // A relative day is both halves or neither, and only the ordinals that
    // exist in every month. There is no fifth Tuesday in half the year.
    check(
      "recurrence_position_check",
      sql`(${table.positionOrdinal} is null) = (${table.positionWeekday} is null)
          and (${table.positionOrdinal} is null
               or (${table.positionOrdinal} in (1, 2, 3, 4, -1)
                   and ${table.positionWeekday} between 0 and 6))`,
    ),
    // Both hold by construction, and both are here because the column they
    // guard is derived: a writer that advances the watermark and forgets the
    // cursor is a recurrence that silently stops, which is the failure this
    // whole feature exists to prevent.
    check(
      "recurrence_cursor_floor_check",
      sql`${table.nextOccurrenceDate} >= ${table.proposesFrom}`,
    ),
    check(
      "recurrence_cursor_watermark_check",
      sql`${table.lastOccurrenceDate} is null
          or ${table.nextOccurrenceDate} > ${table.lastOccurrenceDate}`,
    ),
  ],
);

/**
 * The standing instruction for one budget target.
 *
 * One row covers every period, so a budget that runs all year is one row rather
 * than twelve, and nothing has to materialize the months nobody has reached
 * yet. That is the whole reason there is no scheduler anywhere near budgeting:
 * an amount that is derived on read cannot drift from what it was derived from,
 * and there is no backlog for a stopped cron to eat.
 *
 * The window is what keeps history honest. Raising the grocery budget in July
 * closes one plan and opens another, so asking what March intended still
 * answers with what March intended. The service refuses an overlap under the
 * category namespace lock, because two plans covering one month would leave the
 * amount depending on which row was read first.
 */
export const budgetPlans = pgTable(
  "budget_plan",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    /**
     * The target, which is a category or a group and never both.
     *
     * Nullable rather than two tables, because everything else about a budget
     * — the window, the carry, the rule, the priority — is identical whichever
     * it points at, and two tables would be the same columns twice with two
     * copies of the fold to read them.
     */
    categoryId: uuid("category_id"),
    groupId: uuid("group_id"),
    currency: text("currency").notNull(),
    periodUnit: budgetPeriodUnitEnum("period_unit").notNull(),
    amount: numeric("amount", { precision: 44, scale: 18 }).notNull(),
    activeFrom: date("active_from").notNull(),
    activeTo: date("active_to"),
    /**
     * Whether what a period did not spend belongs to the next one.
     *
     * Off is a limit: every period starts again at the amount, and last month
     * having gone well buys nothing. On is an envelope: the unspent carries
     * forward and so does the overspend, as a debt against the next period.
     * Nothing is stored per period either way — the carry is folded at read
     * time from the same plans, entries and postings the figures already come
     * from, so turning this on invents no rows and turning it off leaves none
     * behind.
     */
    rollover: boolean("rollover").default(false).notNull(),
    /**
     * How far a carry may run in either direction, or null for no limit.
     *
     * Symmetric on purpose. A vacation fund that nobody has drawn on for three
     * years is not a budget anymore, and a category three thousand in debt to
     * itself will never come back inside its limit, so both ends of the same
     * runaway are the same setting.
     */
    rolloverCap: numeric("rollover_cap", { precision: 44, scale: 18 }),
    /** What a sinking fund is saving up for, with the date it is needed by. */
    targetAmount: numeric("target_amount", { precision: 44, scale: 18 }),
    targetDate: date("target_date"),
    /**
     * How many months lie between one bill and the next, or null for a fund
     * that saves up once.
     *
     * `target_date` is then a date it is due, kept to the day rather than to
     * its period: the others are worked out from it and never stored, and a
     * weekly budget's fourth bill falls in the wrong week when the day it is
     * counted from has been rounded away.
     */
    targetRepeatMonths: smallint("target_repeat_months"),
    /**
     * How many finished periods a trailing average looks back over.
     *
     * Bounded by a check rather than by taste: an average over four hundred
     * periods is a fold over four hundred periods, and the one thing this
     * design will not do is let a budget's arithmetic grow without a bound
     * somebody can see.
     */
    ruleLookback: integer("rule_lookback"),
    /**
     * The percentage an incremental budget adds to the last period, or the
     * share of income a percent-of-income budget takes. One column for two
     * rules, because a row is only ever one of them.
     */
    rulePercent: numeric("rule_percent", { precision: 9, scale: 4 }),
    /**
     * Which budgets are funded first when a period's income will not cover
     * them all. Lower goes first, the way `nice` does, and the default of zero
     * means a ledger that never sets one has every budget equal.
     */
    priority: integer("priority").default(0).notNull(),
    amountRule: budgetAmountRuleEnum("amount_rule").default("fixed").notNull(),
    version: integer("version").default(1).notNull(),
    ...timestamps,
  },
  (table) => [
    // The composite key the category already carries, so one cascade satisfies
    // both halves of the rule: deleting a category takes its budgets with it,
    // and a budget is never a reason a category cannot be deleted.
    foreignKey({
      columns: [table.userId, table.categoryId],
      foreignColumns: [categories.userId, categories.id],
      name: "budget_plan_category_fk",
    }).onDelete("cascade"),
    foreignKey({
      columns: [table.userId, table.groupId],
      foreignColumns: [categoryGroups.userId, categoryGroups.id],
      name: "budget_plan_group_fk",
    }).onDelete("cascade"),
    // Two partial indexes rather than one constraint over both columns.
    // PostgreSQL counts NULLs as distinct in a unique constraint, so the
    // original would have let a person write the same group budget as many
    // times as they liked the moment `category_id` became nullable.
    uniqueIndex("budget_plan_category_window_unique")
      .on(table.userId, table.categoryId, table.periodUnit, table.currency, table.activeFrom)
      .where(sql`${table.categoryId} is not null`),
    uniqueIndex("budget_plan_group_window_unique")
      .on(table.userId, table.groupId, table.periodUnit, table.currency, table.activeFrom)
      .where(sql`${table.groupId} is not null`),
    check(
      "budget_plan_target_check",
      sql`(${table.categoryId} is null) <> (${table.groupId} is null)`,
    ),
    // Zero is a budget, and a useful one: it says any spending here is over.
    check("budget_plan_amount_check", sql`${table.amount} >= 0`),
    check("budget_plan_currency_check", sql`${table.currency} ~ '^[A-Z]{2,12}$'`),
    check("budget_plan_version_check", sql`${table.version} >= 1`),
    check(
      "budget_plan_window_check",
      sql`${table.activeTo} is null or ${table.activeTo} >= ${table.activeFrom}`,
    ),
    check(
      "budget_plan_rollover_cap_check",
      sql`${table.rolloverCap} is null or ${table.rolloverCap} >= 0`,
    ),
    check(
      "budget_plan_target_amount_check",
      sql`${table.targetAmount} is null or ${table.targetAmount} > 0`,
    ),
    // Beside a target or not at all, and longer than the budget's own period:
    // a bill that comes in every period is what the period costs.
    check(
      "budget_plan_target_repeat_check",
      sql`${table.targetRepeatMonths} is null or (
        ${table.targetAmount} is not null
        and ${table.targetRepeatMonths} <= ${sql.raw(String(MAX_TARGET_REPEAT_MONTHS))}
        and ${table.targetRepeatMonths} >= case ${table.periodUnit}::text
          when 'week' then ${sql.raw(String(LEAST_TARGET_REPEAT_MONTHS.week))}
          when 'month' then ${sql.raw(String(LEAST_TARGET_REPEAT_MONTHS.month))}
          when 'quarter' then ${sql.raw(String(LEAST_TARGET_REPEAT_MONTHS.quarter))}
          else ${sql.raw(String(LEAST_TARGET_REPEAT_MONTHS.year))}
        end
      )`,
    ),
    // The rule and its parameters, held to each other in the one place both
    // transports go through. A sinking fund with no target is a fixed budget
    // wearing the wrong name, and a target with the rule left at fixed is a
    // number nothing reads.
    check(
      "budget_plan_rule_check",
      sql`(${table.amountRule} = 'sinking_fund') = (${table.targetAmount} is not null and ${table.targetDate} is not null)`,
    ),
    // Half a target is not a fund and not a fixed budget either: it is a date
    // nothing reads sitting on a row. The rule check above passes it, because
    // both sides come out false, so the pair needs a check of its own.
    check(
      "budget_plan_target_pair_check",
      sql`(${table.targetAmount} is null) = (${table.targetDate} is null)`,
    ),
    // A fund that does not keep what it saved saves nothing: each period would
    // start again from the target divided by the periods left, and the money
    // put aside last month would be invisible to this month's figure.
    check(
      "budget_plan_sinking_rollover_check",
      sql`${table.amountRule} <> 'sinking_fund' or ${table.rollover}`,
    ),
    // Each rule holds exactly the parameter it is named for, and the others
    // hold none. A trailing average with a percentage beside it is a row that
    // cannot say what it meant.
    // Compared as text, and this is not a style choice. `ALTER TYPE ... ADD
    // VALUE` and a constraint naming the value it added cannot share a
    // transaction — PostgreSQL refuses with `unsafe use of new value of enum
    // type`, and every migration runs in one. Casting to text means the
    // constraint never touches the new enum value, so the rules and the
    // vocabulary they are about can arrive together.
    check(
      "budget_plan_lookback_check",
      sql`(${table.amountRule}::text = 'trailing_average') = (${table.ruleLookback} is not null)`,
    ),
    check(
      "budget_plan_percent_check",
      sql`(${table.amountRule}::text in ('incremental', 'percent_of_income')) = (${table.rulePercent} is not null)`,
    ),
    check(
      "budget_plan_lookback_range_check",
      sql`${table.ruleLookback} is null or (${table.ruleLookback} >= 1 and ${table.ruleLookback} <= 24)`,
    ),
    // A taper is a real budget — "ten percent less each month" is how somebody
    // winds spending down — so an incremental plan may carry a negative
    // percentage, floored at -100 because a period cannot budget less than
    // nothing. A share of income may not: a negative share is not a share.
    check(
      "budget_plan_percent_range_check",
      sql`${table.rulePercent} is null
        or (${table.amountRule}::text = 'incremental' and ${table.rulePercent} >= -100 and ${table.rulePercent} <= 1000)
        or (${table.amountRule}::text = 'percent_of_income' and ${table.rulePercent} >= 0 and ${table.rulePercent} <= 1000)`,
    ),
  ],
);

/**
 * One period's amount, set explicitly, overriding whatever the plan would say.
 *
 * The exception rather than the rule. Three hundred for December only is a row
 * here; two hundred a month is a plan and no rows at all. An entry with no plan
 * behind it is a budget for one period and nothing else, which is what somebody
 * setting a single month means.
 */
export const budgetEntries = pgTable(
  "budget_entry",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    /** A category or a group, and never both. See `budgetPlans` above. */
    categoryId: uuid("category_id"),
    groupId: uuid("group_id"),
    currency: text("currency").notNull(),
    periodUnit: budgetPeriodUnitEnum("period_unit").notNull(),
    // Always the first day of the period it names, truncated the same way the
    // report grid truncates, so a limit and its actual cannot land on different
    // grids. The service is what holds it to that; the column only stores it.
    periodStart: date("period_start").notNull(),
    amount: numeric("amount", { precision: 44, scale: 18 }).notNull(),
    version: integer("version").default(1).notNull(),
    ...timestamps,
  },
  (table) => [
    foreignKey({
      columns: [table.userId, table.categoryId],
      foreignColumns: [categories.userId, categories.id],
      name: "budget_entry_category_fk",
    }).onDelete("cascade"),
    foreignKey({
      columns: [table.userId, table.groupId],
      foreignColumns: [categoryGroups.userId, categoryGroups.id],
      name: "budget_entry_group_fk",
    }).onDelete("cascade"),
    uniqueIndex("budget_entry_category_period_unique")
      .on(table.userId, table.categoryId, table.periodUnit, table.periodStart, table.currency)
      .where(sql`${table.categoryId} is not null`),
    uniqueIndex("budget_entry_group_period_unique")
      .on(table.userId, table.groupId, table.periodUnit, table.periodStart, table.currency)
      .where(sql`${table.groupId} is not null`),
    check(
      "budget_entry_target_check",
      sql`(${table.categoryId} is null) <> (${table.groupId} is null)`,
    ),
    check("budget_entry_amount_check", sql`${table.amount} >= 0`),
    check("budget_entry_currency_check", sql`${table.currency} ~ '^[A-Z]{2,12}$'`),
    check("budget_entry_version_check", sql`${table.version} >= 1`),
  ],
);

export type CategoryRow = typeof categories.$inferSelect;
export type TagRow = typeof tags.$inferSelect;
export type TransactionRow = typeof transactions.$inferSelect;
export type TransactionLegRow = typeof transactionLegs.$inferSelect;
export type StagedTransactionRow = typeof stagedTransactions.$inferSelect;
export type ChangeProposalRow = typeof changeProposals.$inferSelect;
export type RecurrenceRow = typeof recurrences.$inferSelect;
export type ReconciliationRow = typeof reconciliations.$inferSelect;
export type CategoryGroupRow = typeof categoryGroups.$inferSelect;
export type BudgetPlanRow = typeof budgetPlans.$inferSelect;
export type BudgetEntryRow = typeof budgetEntries.$inferSelect;

/**
 * Who this person is to Stripe.
 *
 * One row per person, so the primary key is the user and nothing else. The
 * unique on the Stripe id is the load-bearing half: a webhook arrives naming a
 * customer and has to find its way back to a user, and two rows claiming the
 * same customer would make that lookup a coin toss about whose plan changed.
 *
 * That unique does not contain `user_id`, and so does this table's neighbor
 * below. Both are therefore candidates to leave the distributed set when the
 * Citus work lands, exactly as the OAuth tables are — recorded here so that
 * migration does not have to rediscover it. The trade was made deliberately:
 * these two tables are small and they map money to people, and integrity on
 * that mapping is worth more than the convenience of distributing it.
 */
export const billingCustomers = pgTable(
  "billing_customer",
  {
    userId: text("user_id")
      .primaryKey()
      .references(() => user.id, { onDelete: "cascade" }),
    stripeCustomerId: text("stripe_customer_id").notNull(),
    ...timestamps,
  },
  (table) => [unique("billing_customer_stripe_id_unique").on(table.stripeCustomerId)],
);

/**
 * What Stripe last said about somebody's subscription.
 *
 * A cache of Stripe's answer, never the authority for it: every field here is
 * re-read from Stripe rather than inferred from an event, because Stripe
 * guarantees no ordering between deliveries and two events can describe one
 * change.
 *
 * `status` is `text` rather than an enum, and that is the one column here worth
 * arguing about. `docs/standards/code/database.md` 2.2 says an enum column is
 * generated from a shared tuple, and this set is not ours to close: Stripe may
 * add a status, and a `pgEnum` would then refuse to store what Stripe actually
 * said. A reconciler that cannot record the truth is worse than one holding a
 * word it does not recognize, and `resolveEntitlement` already treats anything
 * it has not heard of as unentitled.
 */
export const billingSubscriptions = pgTable(
  "billing_subscription",
  {
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    stripeSubscriptionId: text("stripe_subscription_id").notNull(),
    status: text("status").notNull(),
    priceId: text("price_id").notNull(),
    /** The paid-through boundary, for display. The grace does not count from it. */
    currentPeriodEnd: timestamp("current_period_end", { withTimezone: true }),
    /**
     * When this subscription first went `past_due`, and null whenever it is not.
     *
     * Recorded here rather than derived from `current_period_end`, which is the
     * obvious anchor and the wrong one: Stripe rolls the period forward when it
     * raises the renewal invoice, so a card that declines leaves
     * `current_period_end` a month in the *future*. Counting the grace from
     * there would hand somebody whose payment failed the rest of an unpaid
     * period and two weeks on top.
     *
     * The writer sets it on the transition into `past_due` and clears it on any
     * transition out, so the grace is fifteen days from the failure rather than
     * from anything Stripe's period arithmetic happens to say.
     */
    pastDueSince: timestamp("past_due_since", { withTimezone: true }),
    cancelAtPeriodEnd: boolean("cancel_at_period_end").default(false).notNull(),
    /**
     * The day this subscription stops, where one is set, and null where none
     * is. Stripe's own `cancel_at`, stored rather than inferred.
     *
     * Beside `cancel_at_period_end` rather than folded into it, because the two
     * answer different questions and one boolean answering both is what this
     * column was added to undo. `cancel_at_period_end` means "it ends on the
     * day stored as `current_period_end`", which is what the plan tab's date is
     * true for; this means "it ends", whichever side of the period boundary the
     * day falls. A cancellation dated past the period end — Stripe's dashboard
     * will set one, and only it will — was read as no cancellation at all, so
     * a downgrade press folded it into a schedule that destroyed it and an
     * upgrade press billed a full year against a subscription set to stop.
     */
    cancelAt: timestamp("cancel_at", { withTimezone: true }),
    /**
     * A price this subscription has been agreed to move onto, and when.
     *
     * Both null in the ordinary case. They are filled when somebody asks to go
     * from the annual price to the monthly one, which cannot take effect now
     * without taking back a year they have already paid for, so Stripe holds it
     * as a schedule and this records what that schedule says. Stored rather than
     * fetched so the plan tab is a database read; kept honest by being derived
     * from the schedule on every reconcile rather than written once and trusted,
     * because a schedule can also be changed in Stripe's own dashboard.
     */
    scheduledPriceId: text("scheduled_price_id"),
    scheduledAt: timestamp("scheduled_at", { withTimezone: true }),
    /**
     * When the snapshot above was read from Stripe. The reconciliation sweep
     * also stamps it with the time an attempt began when Stripe cannot answer
     * about the row, which moves the row to the back of the sweep's
     * oldest-first line without changing what it says.
     *
     * The monotonic guard, and the reason it is our clock rather than Stripe's:
     * a Subscription carries no version, and its `created` is the subscription's
     * birthday rather than the revision's. Two replicas fetching concurrently
     * both hold a true answer, and the later fetch saw the later state, so a
     * write whose fetch is older than the stored one is refused rather than
     * allowed to put a canceled subscriber back on the paid plan.
     */
    syncedAt: timestamp("synced_at", { withTimezone: true }).notNull(),
    ...timestamps,
  },
  (table) => [
    primaryKey({ columns: [table.userId, table.stripeSubscriptionId] }),
    unique("billing_subscription_stripe_id_unique").on(table.stripeSubscriptionId),
    // The reconciliation sweep reads by staleness and nothing else:
    // `synced_at < cutoff` ordered by `synced_at`, fifty at a time. Neither key
    // above helps with that, so without this the sweep scans the whole table
    // and sorts it to take the oldest fifty — every tick, for the life of the
    // deployment, on the one query that runs whether or not there is anything
    // to do.
    //
    // On `synced_at` alone rather than on `(status, synced_at)`: the status
    // filter admits six of the eight values, so it removes almost nothing,
    // while the ordering is what the plan actually needs.
    index("billing_subscription_synced_at_idx").on(table.syncedAt),
  ],
);

/**
 * A plan an operator granted by hand, outranking whatever Stripe says.
 *
 * One row per person. `expiresAt` is nullable because a permanent grant is a
 * real thing an operator wants, and it is spelled out rather than defaulted so
 * that giving somebody a month is not one keystroke away from giving them
 * forever. `reason` and `operator` are not decoration: an override is the one
 * place this product lets a human overrule its own records, and an unexplained
 * one is indistinguishable from a mistake a year later.
 */
export const billingOverrides = pgTable("billing_override", {
  userId: text("user_id")
    .primaryKey()
    .references(() => user.id, { onDelete: "cascade" }),
  plan: planEnum("plan").notNull(),
  expiresAt: timestamp("expires_at", { withTimezone: true }),
  reason: text("reason").notNull(),
  operator: text("operator").notNull(),
  ...timestamps,
});

/**
 * A mutation this process intended to make at Stripe, recorded before it tried.
 *
 * The row exists so an ambiguous answer is recoverable. A create that times out
 * may or may not have charged a card, and the only safe retry is one carrying
 * the same idempotency key Stripe already saw — which means the key has to
 * outlive the request that generated it. Shaped like `idempotency_record` for
 * the same reason that table is shaped that way, and keyed the same way.
 */
export const billingOperations = pgTable(
  "billing_operation",
  {
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    operation: text("operation").notNull(),
    /** The caller's key, exactly as `idempotency_record` uses one. */
    key: text("key").notNull(),
    requestHash: text("request_hash").notNull(),
    /**
     * The key handed to *Stripe*, and a fresh UUID rather than the caller's.
     *
     * Stripe scopes an idempotency key to the whole account, not to a customer,
     * so reusing the caller's would let two people who happened to choose the
     * same key collide at Stripe — one of them receiving the other's answer.
     * Minted here, stored before the call, and reused by every retry of the
     * same caller key, which is what makes an ambiguous answer recoverable
     * rather than a second charge.
     */
    stripeIdempotencyKey: text("stripe_idempotency_key").notNull(),
    state: billingOperationStateEnum("state").notNull(),
    result: jsonb("result"),
    ...timestamps,
  },
  (table) => [
    primaryKey({ columns: [table.userId, table.operation, table.key] }),
    unique("billing_operation_stripe_key_unique").on(table.stripeIdempotencyKey),
    check("billing_operation_request_hash_check", sql`${table.requestHash} ~ '^[0-9a-f]{64}$'`),
  ],
);

/**
 * Which Stripe deliveries have already been handled.
 *
 * The one table here that carries no `user_id` and cascades from nobody, and
 * that is deliberate rather than an oversight. An event names a Stripe
 * customer, not a user, so it cannot be written tenant-first — the mapping is
 * what the handler looks up, and it may be missing. More importantly, cascading
 * this away with a deleted account would drop the record that a delivery had
 * been processed, and Stripe retries for up to 72 hours: the next attempt would
 * be handled a second time, as new.
 *
 * It is Stripe's record of what Stripe sent, and it belongs to the deployment
 * rather than to any one person.
 *
 * There is no `processed_at`, deliberately. The row is written in the same
 * transaction as the work it guards, so it exists if and only if the work
 * committed: a column recording *when* it was processed could only ever repeat
 * `created_at`, and a nullable one would advertise a half-handled state this
 * design cannot produce.
 */
export const billingWebhookEvents = pgTable(
  "billing_webhook_event",
  {
    eventId: text("event_id").primaryKey(),
    type: text("type").notNull(),
    ...timestamps,
  },
  // No index beyond the primary key, deliberately. An earlier draft carried one
  // on `created_at` for a retention sweep that keeps 72 hours of history; that
  // sweep was never written, so the index had no reader and cost a write on the
  // webhook hot path for nothing.
  //
  // Keeping every event is affordable: a row is an id, a type and two
  // timestamps, and it is only ever read by primary key, when a delivery asks
  // whether it has been handled before. A deployment taking a thousand
  // deliveries a day accumulates a few megabytes a year. If that ever stops
  // being true, the sweep and the index arrive together.
);
