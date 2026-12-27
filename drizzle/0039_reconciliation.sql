-- Reconciling an account with a statement, and setting its balance.
--
-- `adjustment` on an entry has a constant default, so it rewrites no row, and a
-- 0.2.2 server running beside this writes entries without it. The value added to
-- the enum reads no row either, and nothing here may use it: PostgreSQL refuses
-- an enum value in the transaction that added it. The three tables are new and
-- empty, so this takes the same time on any ledger. Their keys into the older
-- tables hold back writes to those while they are added, which on an empty table
-- is an instant.
--
-- Every key cascades. A 0.2.2 server deletes an account, or a person, without
-- having heard of these tables, and would be refused by one that did not.
CREATE TYPE "public"."reconciliation_kind" AS ENUM('statement', 'stated');--> statement-breakpoint
ALTER TYPE "public"."system_account_kind" ADD VALUE 'adjustment';--> statement-breakpoint
CREATE TABLE "reconciliation_entry" (
	"user_id" text NOT NULL,
	"account_id" uuid NOT NULL,
	"transaction_id" uuid NOT NULL,
	"reconciliation_id" uuid NOT NULL,
	"date" date NOT NULL,
	"amount" numeric(44, 18) NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "reconciliation_entry_user_id_account_id_transaction_id_pk" PRIMARY KEY("user_id","account_id","transaction_id")
);
--> statement-breakpoint
CREATE TABLE "reconciliation" (
	"user_id" text NOT NULL,
	"id" uuid DEFAULT gen_random_uuid() NOT NULL,
	"account_id" uuid NOT NULL,
	"kind" "reconciliation_kind" NOT NULL,
	"statement_date" date NOT NULL,
	"statement_balance" numeric(44, 18) NOT NULL,
	"finished_at" timestamp with time zone,
	"noted_at" timestamp with time zone,
	"adjustment_id" uuid,
	"opening_balance" numeric(44, 18),
	"noted_balance" numeric(44, 18),
	"later_entries" uuid[],
	"version" integer DEFAULT 1 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "reconciliation_user_id_id_pk" PRIMARY KEY("user_id","id"),
	CONSTRAINT "reconciliation_version_check" CHECK ("reconciliation"."version" >= 1),
	CONSTRAINT "reconciliation_stated_check" CHECK ("reconciliation"."kind" <> 'stated' or "reconciliation"."finished_at" is not null)
);
--> statement-breakpoint
CREATE TABLE "statement_balance" (
	"user_id" text NOT NULL,
	"import_batch_id" uuid NOT NULL,
	"account_id" uuid NOT NULL,
	"balance" numeric(44, 18),
	"balance_date" date,
	"entries_from" date,
	"entries_through" date,
	"covers_from" date,
	"covers_through" date,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "statement_balance_user_id_import_batch_id_account_id_pk" PRIMARY KEY("user_id","import_batch_id","account_id"),
	CONSTRAINT "statement_balance_dated_check" CHECK (("statement_balance"."balance" is null) = ("statement_balance"."balance_date" is null)),
	CONSTRAINT "statement_balance_covers_check" CHECK (("statement_balance"."covers_from" is null) = ("statement_balance"."covers_through" is null))
);
--> statement-breakpoint
-- Distributed by their owner on a cluster, before the keys, for the reason `0030`
-- gives. Each primary key leads with the owner already, so none is replaced.
DO $citus$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'citus') THEN
    RETURN;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_dist_partition WHERE logicalrelid = 'auth_user'::regclass) THEN
    RETURN;
  END IF;
  perform set_config('citus.multi_shard_modify_mode', 'sequential', true);
  perform create_distributed_table('reconciliation', 'user_id', colocate_with => 'user_preferences');
  perform create_distributed_table('reconciliation_entry', 'user_id', colocate_with => 'user_preferences');
  perform create_distributed_table('statement_balance', 'user_id', colocate_with => 'user_preferences');
END
$citus$;
--> statement-breakpoint
ALTER TABLE "ledger_transaction" ADD COLUMN "adjustment" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "reconciliation_entry" ADD CONSTRAINT "reconciliation_entry_user_id_auth_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."auth_user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "reconciliation_entry" ADD CONSTRAINT "reconciliation_entry_reconciliation_owner_fk" FOREIGN KEY ("user_id","reconciliation_id") REFERENCES "public"."reconciliation"("user_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "reconciliation_entry" ADD CONSTRAINT "reconciliation_entry_transaction_owner_fk" FOREIGN KEY ("user_id","transaction_id") REFERENCES "public"."ledger_transaction"("user_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "reconciliation" ADD CONSTRAINT "reconciliation_user_id_auth_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."auth_user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "reconciliation" ADD CONSTRAINT "reconciliation_account_owner_fk" FOREIGN KEY ("user_id","account_id") REFERENCES "public"."ledger_account"("user_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "statement_balance" ADD CONSTRAINT "statement_balance_user_id_auth_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."auth_user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "statement_balance" ADD CONSTRAINT "statement_balance_import_batch_owner_fk" FOREIGN KEY ("user_id","import_batch_id") REFERENCES "public"."import_batch"("user_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "statement_balance" ADD CONSTRAINT "statement_balance_account_owner_fk" FOREIGN KEY ("user_id","account_id") REFERENCES "public"."ledger_account"("user_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "reconciliation_entry_reconciliation_idx" ON "reconciliation_entry" USING btree ("user_id","reconciliation_id");--> statement-breakpoint
CREATE INDEX "reconciliation_entry_transaction_idx" ON "reconciliation_entry" USING btree ("user_id","transaction_id");--> statement-breakpoint
CREATE INDEX "reconciliation_account_date_idx" ON "reconciliation" USING btree ("user_id","account_id","statement_date");--> statement-breakpoint
CREATE UNIQUE INDEX "reconciliation_open_unique" ON "reconciliation" USING btree ("user_id","account_id") WHERE "reconciliation"."finished_at" is null;--> statement-breakpoint
CREATE INDEX "statement_balance_account_idx" ON "statement_balance" USING btree ("user_id","account_id");