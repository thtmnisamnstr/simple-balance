-- Filters somebody saved by name, for Transactions and for Reports. A new type
-- and a new, empty table, so it takes the same time on any ledger, and a 0.2.2
-- server running beside it reads neither.
CREATE TYPE "public"."saved_filter_page" AS ENUM('transactions', 'reports');--> statement-breakpoint
CREATE TABLE "saved_filter" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" text NOT NULL,
	"page" "saved_filter_page" NOT NULL,
	"name" text NOT NULL,
	"normalized_name" text NOT NULL,
	"filters" jsonb NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "saved_filter_user_page_name_unique" UNIQUE("user_id","page","normalized_name"),
	CONSTRAINT "saved_filter_version_check" CHECK ("saved_filter"."version" >= 1)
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
  execute 'alter table saved_filter drop constraint saved_filter_pkey';
  execute 'alter table saved_filter add primary key (user_id, id)';
  perform create_distributed_table('saved_filter', 'user_id', colocate_with => 'user_preferences');
END
$citus$;
--> statement-breakpoint
ALTER TABLE "saved_filter" ADD CONSTRAINT "saved_filter_user_id_auth_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."auth_user"("id") ON DELETE cascade ON UPDATE no action;
