-- A part of a split that lands in one of the person's own accounts, and what a
-- lender says about a loan.
--
-- A leg gains the account it reached and that account's bank's reference for it,
-- so a loan payment is one entry whose principal lowers the loan and whose
-- interest is spending. An account gains a rate, a payment, what else the
-- payment carries and how the interest is compounded. No figure in the books
-- reads any of those four.
--
-- What it costs is `0026`'s shape: five nullable columns with no default and one
-- with a constant default, all metadata only, and two partial indexes on columns
-- that are empty when this runs, so each reads `transaction_leg` once and
-- indexes nothing. The foreign key reads it once more and finds nothing to
-- check. Both tables' locks are held from the first ALTER until the migrator's
-- one transaction commits. Only a split has rows here, so it is a fraction of
-- the tables `0026` measured.
--
-- The third index is on the entries, over the adjustments nobody has filed. The
-- column is `0039`'s, and the index is here because what reads it is: the server
-- looks through those, and through the parts in accounts, for what a 0.2.2
-- server posted in the wrong place. It reads `ledger_transaction` once, which is
-- the scan `0026` measured, and on a ledger coming from 0.2.2 indexes nothing.
--
-- The checks on the legs are added NOT VALID, which holds every row written from
-- here on and reads none: the narrower amount check held what is there already,
-- and no row can name an account in a column that has just been added. They name
-- their columns bare because Citus adds each one to every shard, where no table
-- has this one's name. The account's own check is validated, over a table with a
-- few rows to a person.
--
-- A 0.2.2 server running beside this writes legs with neither column, which is
-- a category's share as it always was, and an account with no loan terms.
ALTER TABLE "transaction_leg" DROP CONSTRAINT "transaction_leg_amount_check";--> statement-breakpoint
ALTER TABLE "ledger_account" ADD COLUMN "interest_rate" numeric(9, 6);--> statement-breakpoint
ALTER TABLE "ledger_account" ADD COLUMN "loan_payment" numeric(44, 18);--> statement-breakpoint
ALTER TABLE "ledger_account" ADD COLUMN "loan_payment_extras" numeric(44, 18);--> statement-breakpoint
ALTER TABLE "ledger_account" ADD COLUMN "interest_compounding" text DEFAULT 'monthly' NOT NULL;--> statement-breakpoint
ALTER TABLE "transaction_leg" ADD COLUMN "account_id" uuid;--> statement-breakpoint
ALTER TABLE "transaction_leg" ADD COLUMN "external_id" text;--> statement-breakpoint
ALTER TABLE "transaction_leg" ADD CONSTRAINT "transaction_leg_account_owner_fk" FOREIGN KEY ("user_id","account_id") REFERENCES "public"."ledger_account"("user_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "transaction_leg_user_account_idx" ON "transaction_leg" USING btree ("user_id","account_id","transaction_id") WHERE "transaction_leg"."account_id" is not null;--> statement-breakpoint
CREATE INDEX "transaction_leg_external_id_idx" ON "transaction_leg" USING btree ("user_id","external_id") WHERE "transaction_leg"."external_id" is not null;--> statement-breakpoint
CREATE INDEX "transaction_unfiled_adjustment_idx" ON "ledger_transaction" USING btree ("user_id","id") WHERE "ledger_transaction"."adjustment" and "ledger_transaction"."category_id" is null and "ledger_transaction"."deleted_at" is null;--> statement-breakpoint
ALTER TABLE "ledger_account" ADD CONSTRAINT "ledger_account_loan_check" CHECK (("interest_rate" is null or "interest_rate" >= 0)
        and ("loan_payment" is null or "loan_payment" > 0)
        and ("loan_payment_extras" is null or "loan_payment_extras" >= 0)
        and "interest_compounding" in ('monthly', 'twice_yearly'));--> statement-breakpoint
ALTER TABLE "transaction_leg" ADD CONSTRAINT "transaction_leg_one_name_check" CHECK ("account_id" is null or "category_id" is null) NOT VALID;--> statement-breakpoint
ALTER TABLE "transaction_leg" ADD CONSTRAINT "transaction_leg_reference_check" CHECK ("external_id" is null or "account_id" is not null) NOT VALID;--> statement-breakpoint
ALTER TABLE "transaction_leg" ADD CONSTRAINT "transaction_leg_amount_check" CHECK ("amount" >= 0 or "account_id" is not null) NOT VALID;
