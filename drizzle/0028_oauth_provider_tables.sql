-- Better Auth 1.7's OAuth server, in tables of its own.
--
-- 1.7 keeps clients, access tokens, refresh tokens and approvals in four tables
-- where 1.6 had three, under different columns, and stores tokens as hashes. The
-- old three are kept rather than renamed: the split deployment and the chart
-- run a 0.2.2 replica beside this release while a rollout moves, and it reads
-- them by name. src/server/services/oauth-legacy.ts keeps the two sets agreeing
-- for the length of this release.
--
-- Everything an agent holds is copied, so nobody signs one in again: its
-- registration, the approval, and each token that has not expired, under the
-- same row id. The id matters because the access token an agent carries is a
-- JWT naming the row it came from, and that JWT has to go on finding it.
--
-- `adopted_at` is what stops a row being copied twice. A 0.2.2 replica never
-- writes it, so null is a grant one of them made after this ran, and set is one
-- that has been copied, whatever has become of the copy since.
--
-- `sha256()` is PostgreSQL's own from 11, so this needs no extension. The
-- `translate` and `rtrim` turn its base64 into the unpadded base64url the
-- library compares with. The two ADD COLUMNs are nullable with no default and
-- rewrite nothing, but each takes a lock on its table that holds off a 0.2.2
-- replica's sign-ins and agent requests until this commits, which is what makes
-- the copy complete. The tables hold one row per client and per grant.
CREATE TABLE "auth_agent_access" (
	"id" text PRIMARY KEY NOT NULL,
	"token" text NOT NULL,
	"client_id" text NOT NULL,
	"session_id" text,
	"user_id" text,
	"reference_id" text,
	"authorization_code_id" text,
	"resources" text[],
	"requested_user_info_claims" text[],
	"refresh_id" text,
	"expires_at" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"revoked" timestamp with time zone,
	"confirmation" jsonb,
	"scopes" text[] NOT NULL,
	"legacy_id" text,
	CONSTRAINT "auth_agent_access_token_unique" UNIQUE("token")
);
--> statement-breakpoint
CREATE TABLE "auth_agent_client" (
	"id" text PRIMARY KEY NOT NULL,
	"client_id" text NOT NULL,
	"client_secret" text,
	"client_discovery_id" text,
	"disabled" boolean DEFAULT false,
	"skip_consent" boolean,
	"enable_end_session" boolean,
	"subject_type" text,
	"scopes" text[],
	"client_credentials_scopes" text[],
	"user_id" text,
	"name" text,
	"uri" text,
	"icon" text,
	"contacts" text[],
	"tos" text,
	"policy" text,
	"software_id" text,
	"software_version" text,
	"software_statement" text,
	"redirect_uris" text[] NOT NULL,
	"post_logout_redirect_uris" text[],
	"backchannel_logout_uri" text,
	"backchannel_logout_session_required" boolean,
	"token_endpoint_auth_method" text,
	"application_type" text,
	"jwks" text,
	"jwks_uri" text,
	"grant_types" text[],
	"response_types" text[],
	"require_pkce" boolean,
	"dpop_bound_access_tokens" boolean DEFAULT false,
	"reference_id" text,
	"metadata" jsonb,
	"first_authorized_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "auth_agent_client_client_id_unique" UNIQUE("client_id")
);
--> statement-breakpoint
CREATE TABLE "auth_agent_consent" (
	"id" text PRIMARY KEY NOT NULL,
	"client_id" text NOT NULL,
	"user_id" text,
	"reference_id" text,
	"resources" text[],
	"requested_user_info_claims" text[],
	"scopes" text[] NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"legacy_id" text
);
--> statement-breakpoint
CREATE TABLE "auth_agent_refresh" (
	"id" text PRIMARY KEY NOT NULL,
	"token" text NOT NULL,
	"client_id" text NOT NULL,
	"session_id" text,
	"user_id" text NOT NULL,
	"reference_id" text,
	"authorization_code_id" text,
	"resources" text[],
	"requested_user_info_claims" text[],
	"expires_at" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"revoked" timestamp with time zone,
	"rotated_at" timestamp with time zone,
	"rotation_replay_response" text,
	"rotation_replay_expires_at" timestamp with time zone,
	"auth_time" timestamp with time zone,
	"confirmation" jsonb,
	"scopes" text[] NOT NULL,
	"legacy_id" text,
	CONSTRAINT "auth_agent_refresh_token_unique" UNIQUE("token")
);
--> statement-breakpoint
-- Reference tables on a cluster, as the three they replace are in 0023, which
-- runs once and would leave these as plain tables on the coordinator. Done while
-- they are empty and before any key names them, because Citus refuses a foreign
-- key between a reference table and one it does not know about. Nothing happens
-- where Citus is absent, or present on a database 0023 never distributed.
--
-- Two checks rather than one: `pg_dist_partition` exists only once the
-- extension does, and PL/pgSQL plans a condition whole.
DO $citus$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'citus') THEN
    RETURN;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_dist_partition WHERE logicalrelid = 'auth_user'::regclass) THEN
    RETURN;
  END IF;
  -- One connection per node for the rest of this transaction, for the reason
  -- 0023 gives: the keys and the copy below touch the same tables again.
  perform set_config('citus.multi_shard_modify_mode', 'sequential', true);
  perform create_reference_table('auth_agent_client');
  perform create_reference_table('auth_agent_refresh');
  perform create_reference_table('auth_agent_access');
  perform create_reference_table('auth_agent_consent');
END
$citus$;
--> statement-breakpoint
ALTER TABLE "auth_oauth_access_token" ADD COLUMN "adopted_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "auth_oauth_consent" ADD COLUMN "adopted_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "auth_agent_access" ADD CONSTRAINT "auth_agent_access_client_id_auth_agent_client_client_id_fk" FOREIGN KEY ("client_id") REFERENCES "public"."auth_agent_client"("client_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "auth_agent_access" ADD CONSTRAINT "auth_agent_access_user_id_auth_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."auth_user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "auth_agent_access" ADD CONSTRAINT "auth_agent_access_refresh_id_auth_agent_refresh_id_fk" FOREIGN KEY ("refresh_id") REFERENCES "public"."auth_agent_refresh"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "auth_agent_access" ADD CONSTRAINT "auth_agent_access_legacy_id_auth_oauth_access_token_id_fk" FOREIGN KEY ("legacy_id") REFERENCES "public"."auth_oauth_access_token"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "auth_agent_client" ADD CONSTRAINT "auth_agent_client_user_id_auth_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."auth_user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "auth_agent_consent" ADD CONSTRAINT "auth_agent_consent_client_id_auth_agent_client_client_id_fk" FOREIGN KEY ("client_id") REFERENCES "public"."auth_agent_client"("client_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "auth_agent_consent" ADD CONSTRAINT "auth_agent_consent_user_id_auth_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."auth_user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "auth_agent_consent" ADD CONSTRAINT "auth_agent_consent_legacy_id_auth_oauth_consent_id_fk" FOREIGN KEY ("legacy_id") REFERENCES "public"."auth_oauth_consent"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "auth_agent_refresh" ADD CONSTRAINT "auth_agent_refresh_client_id_auth_agent_client_client_id_fk" FOREIGN KEY ("client_id") REFERENCES "public"."auth_agent_client"("client_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "auth_agent_refresh" ADD CONSTRAINT "auth_agent_refresh_user_id_auth_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."auth_user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "auth_agent_refresh" ADD CONSTRAINT "auth_agent_refresh_legacy_id_auth_oauth_access_token_id_fk" FOREIGN KEY ("legacy_id") REFERENCES "public"."auth_oauth_access_token"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "agent_access_client_idx" ON "auth_agent_access" USING btree ("client_id");--> statement-breakpoint
CREATE INDEX "agent_access_user_idx" ON "auth_agent_access" USING btree ("user_id");--> statement-breakpoint
CREATE INDEX "agent_access_session_idx" ON "auth_agent_access" USING btree ("session_id");--> statement-breakpoint
CREATE INDEX "agent_access_code_idx" ON "auth_agent_access" USING btree ("authorization_code_id");--> statement-breakpoint
CREATE INDEX "agent_access_refresh_idx" ON "auth_agent_access" USING btree ("refresh_id");--> statement-breakpoint
CREATE INDEX "agent_access_legacy_idx" ON "auth_agent_access" USING btree ("legacy_id");--> statement-breakpoint
CREATE INDEX "agent_client_user_idx" ON "auth_agent_client" USING btree ("user_id");--> statement-breakpoint
CREATE INDEX "agent_consent_client_idx" ON "auth_agent_consent" USING btree ("client_id");--> statement-breakpoint
CREATE INDEX "agent_consent_user_idx" ON "auth_agent_consent" USING btree ("user_id");--> statement-breakpoint
CREATE INDEX "agent_consent_legacy_idx" ON "auth_agent_consent" USING btree ("legacy_id");--> statement-breakpoint
CREATE INDEX "agent_refresh_client_idx" ON "auth_agent_refresh" USING btree ("client_id");--> statement-breakpoint
CREATE INDEX "agent_refresh_user_idx" ON "auth_agent_refresh" USING btree ("user_id");--> statement-breakpoint
CREATE INDEX "agent_refresh_session_idx" ON "auth_agent_refresh" USING btree ("session_id");--> statement-breakpoint
CREATE INDEX "agent_refresh_code_idx" ON "auth_agent_refresh" USING btree ("authorization_code_id");--> statement-breakpoint
CREATE INDEX "agent_refresh_legacy_idx" ON "auth_agent_refresh" USING btree ("legacy_id");--> statement-breakpoint
-- A client registered before 0.1.4 may hold a secret, which 1.6 kept and
-- compared as sent. It is hashed here, and the client that holds it goes on
-- sending the same one. Everything registered since is public and has none.
INSERT INTO "auth_agent_client"
  ("id", "client_id", "client_secret", "disabled", "user_id", "name", "icon", "redirect_uris",
   "token_endpoint_auth_method", "grant_types", "response_types", "require_pkce",
   "first_authorized_at", "created_at", "updated_at")
SELECT "id", "client_id",
  CASE WHEN "type" <> 'public' AND "client_secret" <> '' THEN translate(rtrim(encode(sha256(convert_to("client_secret", 'UTF8')), 'base64'), '='), '+/', '-_') END,
  coalesce("disabled", false), "user_id", "name", "icon", string_to_array("redirect_urls", ','),
  CASE WHEN "type" = 'public' THEN 'none' ELSE 'client_secret_post' END,
  ARRAY['authorization_code', 'refresh_token'], ARRAY['code'], true,
  "first_authorized_at", "created_at", "updated_at"
FROM "auth_oauth_application";--> statement-breakpoint
-- One approval per person and client, the latest: 1.6 added a row each time and
-- 1.7 keeps one and updates it.
INSERT INTO "auth_agent_consent"
  ("id", "client_id", "user_id", "scopes", "created_at", "updated_at", "legacy_id")
SELECT DISTINCT ON ("client_id", "user_id")
  "id", "client_id", "user_id", string_to_array("scopes", ' '), "created_at", "updated_at", "id"
FROM "auth_oauth_consent"
WHERE "consent_given"
ORDER BY "client_id", "user_id", "created_at" DESC, "id";--> statement-breakpoint
-- 1.6 wrote a refresh token on every row and handed it out only where
-- `offline_access` was granted, so those are the only ones anybody holds.
INSERT INTO "auth_agent_refresh"
  ("id", "token", "client_id", "user_id", "expires_at", "created_at", "scopes", "legacy_id")
SELECT "id", translate(rtrim(encode(sha256(convert_to("refresh_token", 'UTF8')), 'base64'), '='), '+/', '-_'), "client_id", "user_id", "refresh_token_expires_at",
  "created_at", string_to_array("scopes", ' '), "id"
FROM "auth_oauth_access_token"
WHERE "user_id" IS NOT NULL AND "refresh_token_expires_at" > now()
  AND 'offline_access' = ANY (string_to_array("scopes", ' '));--> statement-breakpoint
INSERT INTO "auth_agent_access"
  ("id", "token", "client_id", "user_id", "refresh_id", "expires_at", "created_at", "scopes", "legacy_id")
SELECT old."id", translate(rtrim(encode(sha256(convert_to(old."access_token", 'UTF8')), 'base64'), '='), '+/', '-_'), old."client_id", old."user_id", refresh."id",
  old."access_token_expires_at", old."created_at", string_to_array(old."scopes", ' '), old."id"
FROM "auth_oauth_access_token" AS old
LEFT JOIN "auth_agent_refresh" AS refresh ON refresh."id" = old."id"
WHERE old."user_id" IS NOT NULL AND old."access_token_expires_at" > now();--> statement-breakpoint
UPDATE "auth_oauth_access_token" SET "adopted_at" = now();--> statement-breakpoint
UPDATE "auth_oauth_consent" SET "adopted_at" = now();
