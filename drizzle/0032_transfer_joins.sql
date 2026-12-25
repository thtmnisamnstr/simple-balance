-- Two records of one transfer made into that transfer: the card payment a
-- checking account's statement and the card's own each bring.
--
-- The half that goes is kept, as a staged row in a state of its own holding
-- what the other half said before, so importing its statement again finds it
-- and undoing the join gives both back. The transfer keeps both banks'
-- references, and a pair somebody turns down is remembered in a table that
-- starts empty.
--
-- `0026` says what this costs, and it is the same shape: three nullable columns
-- with no default, which are metadata only, and two partial indexes on columns
-- that are empty when this runs, so each reads its table once and indexes
-- nothing. The transaction holds both tables' locks while they do.
--
-- The check is replaced because it names every state a row may be in. It is
-- added NOT VALID, which holds every row written from here on and reads none:
-- what is there already passed the narrower check this one contains. It compares
-- the new state as text because a value may not be used in the transaction that
-- adds it, and the migrator runs every waiting file in one. Its columns are bare
-- because Citus adds it to each shard, where no table has this one's name.
ALTER TYPE "public"."proposal_kind" ADD VALUE 'join_transfer';--> statement-breakpoint
ALTER TYPE "public"."staged_status" ADD VALUE 'joined';--> statement-breakpoint
CREATE TABLE "declined_transfer" (
	"user_id" text NOT NULL,
	"withdrawal_id" uuid NOT NULL,
	"deposit_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "declined_transfer_user_id_withdrawal_id_deposit_id_pk" PRIMARY KEY("user_id","withdrawal_id","deposit_id")
);
--> statement-breakpoint
-- Distributed by its owner on a cluster, for the reason and in the order `0030`
-- gives. The owner is in this one's primary key already.
DO $citus$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'citus') THEN
    RETURN;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_dist_partition WHERE logicalrelid = 'auth_user'::regclass) THEN
    RETURN;
  END IF;
  perform set_config('citus.multi_shard_modify_mode', 'sequential', true);
  perform create_distributed_table('declined_transfer', 'user_id', colocate_with => 'user_preferences');
END
$citus$;
--> statement-breakpoint
ALTER TABLE "declined_transfer" ADD CONSTRAINT "declined_transfer_user_id_auth_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."auth_user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "staged_transaction" ADD COLUMN "joined_into_id" uuid;--> statement-breakpoint
ALTER TABLE "staged_transaction" ADD COLUMN "joined_draft" jsonb;--> statement-breakpoint
ALTER TABLE "ledger_transaction" ADD COLUMN "destination_external_id" text;--> statement-breakpoint
CREATE INDEX "staged_user_joined_into_idx" ON "staged_transaction" USING btree ("user_id","joined_into_id") WHERE "staged_transaction"."joined_into_id" is not null;--> statement-breakpoint
CREATE INDEX "transaction_destination_external_id_idx" ON "ledger_transaction" USING btree ("user_id","destination_external_id") WHERE "ledger_transaction"."destination_external_id" is not null;--> statement-breakpoint
ALTER TABLE "staged_transaction" DROP CONSTRAINT "staged_transaction_status_check";--> statement-breakpoint
ALTER TABLE "staged_transaction" ADD CONSTRAINT "staged_transaction_status_check" CHECK (
        (
          "status" = 'staged'
          and "deleted_at" is null
          and "committed_transaction_id" is null
        )
        or
        (
          "status" = 'deleted'
          and "deleted_at" is not null
          and "committed_transaction_id" is null
        )
        or
        (
          "status" = 'committed'
          and "deleted_at" is null
          and "committed_transaction_id" is not null
        )
        or
        (
          "status"::text = 'joined'
          and "deleted_at" is null
          and "joined_draft" is not null
          and ("joined_into_id" is not null or "committed_transaction_id" is not null)
        )
      ) NOT VALID;
