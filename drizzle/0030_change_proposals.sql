-- Changes an agent may ask for and a person decides: an edit, a mass edit or
-- delete, a category or payee merge. A new type and a new, empty table, so it
-- takes the same time on any ledger, and a 0.2.2 replica running beside it reads
-- neither.
CREATE TYPE "public"."proposal_kind" AS ENUM('update_transaction', 'bulk_edit_transactions', 'bulk_delete_transactions', 'merge_categories', 'merge_payees');--> statement-breakpoint
CREATE TABLE "change_proposal" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" text NOT NULL,
	"kind" "proposal_kind" NOT NULL,
	"request" jsonb NOT NULL,
	"note" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
-- Distributed by its owner on a cluster, as every table of somebody's is in
-- 0023, which runs once and would leave this one plain on the coordinator. Done
-- while it is empty and before the key below, because a plain table's foreign
-- key to a reference table stops it being distributed. The checks are two for
-- the reason 0028 gives, and the owner goes into the primary key because Citus
-- refuses one without it.
DO $citus$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'citus') THEN
    RETURN;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_dist_partition WHERE logicalrelid = 'auth_user'::regclass) THEN
    RETURN;
  END IF;
  perform set_config('citus.multi_shard_modify_mode', 'sequential', true);
  execute 'alter table change_proposal drop constraint change_proposal_pkey';
  execute 'alter table change_proposal add primary key (user_id, id)';
  perform create_distributed_table('change_proposal', 'user_id', colocate_with => 'user_preferences');
END
$citus$;
--> statement-breakpoint
ALTER TABLE "change_proposal" ADD CONSTRAINT "change_proposal_user_id_auth_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."auth_user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "change_proposal_user_created_idx" ON "change_proposal" USING btree ("user_id","created_at");
