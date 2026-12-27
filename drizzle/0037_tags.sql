-- Tags: one empty table, and on an entry and on each part of a split the ids of
-- the ones it carries.
--
-- Both columns are nullable with no default, so they rewrite no row, and a
-- 0.2.2 server running beside this writes entries without them. Each index is
-- partial on a column that is empty when this runs, so it reads its table once
-- and indexes nothing: `0032` says what holding both tables for that long costs.
CREATE TABLE "tag" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" text NOT NULL,
	"name" text NOT NULL,
	"normalized_name" text NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "tag_user_normalized_unique" UNIQUE("user_id","normalized_name"),
	CONSTRAINT "tag_version_check" CHECK ("tag"."version" >= 1)
);
--> statement-breakpoint
-- Distributed by its owner on a cluster, for the reason and in the order `0030`
-- gives.
DO $citus$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'citus') THEN
    RETURN;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_dist_partition WHERE logicalrelid = 'auth_user'::regclass) THEN
    RETURN;
  END IF;
  perform set_config('citus.multi_shard_modify_mode', 'sequential', true);
  execute 'alter table tag drop constraint tag_pkey';
  execute 'alter table tag add primary key (user_id, id)';
  perform create_distributed_table('tag', 'user_id', colocate_with => 'user_preferences');
END
$citus$;
--> statement-breakpoint
ALTER TABLE "transaction_leg" ADD COLUMN "tag_ids" uuid[];--> statement-breakpoint
ALTER TABLE "ledger_transaction" ADD COLUMN "tag_ids" uuid[];--> statement-breakpoint
ALTER TABLE "tag" ADD CONSTRAINT "tag_user_id_auth_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."auth_user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "transaction_leg_tags_idx" ON "transaction_leg" USING gin ("tag_ids") WHERE "transaction_leg"."tag_ids" is not null;--> statement-breakpoint
CREATE INDEX "transaction_tags_idx" ON "ledger_transaction" USING gin ("tag_ids") WHERE "ledger_transaction"."tag_ids" is not null;
