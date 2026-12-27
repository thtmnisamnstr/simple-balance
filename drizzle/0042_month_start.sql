-- The day somebody's month starts on, and from which month.
--
-- One new, empty table, so it takes the same time on any ledger. Nobody who
-- never chooses a day has a row in it, and no budget is touched: a budget's
-- `period_start` goes on being the first of a calendar month whatever day the
-- month begins on, and which days that is are worked out when they are read.
--
-- Which is what lets a 0.2.2 server run beside this one during a rollout. It
-- reads and writes budgets under the same dates and has never heard of the day,
-- so until it is replaced it shows somebody who chose one their calendar months.
CREATE TABLE "month_start" (
	"user_id" text NOT NULL,
	"first_month" date NOT NULL,
	"day" smallint NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "month_start_user_id_first_month_pk" PRIMARY KEY("user_id","first_month"),
	CONSTRAINT "month_start_day_check" CHECK ("month_start"."day" between 1 and 31),
	CONSTRAINT "month_start_first_month_check" CHECK (extract(day from "month_start"."first_month") = 1)
);
--> statement-breakpoint
-- Distributed by its owner on a cluster, for the reason and in the order `0030`
-- gives. Its key already has the owner in it.
DO $citus$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'citus') THEN
    RETURN;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_dist_partition WHERE logicalrelid = 'auth_user'::regclass) THEN
    RETURN;
  END IF;
  perform set_config('citus.multi_shard_modify_mode', 'sequential', true);
  perform create_distributed_table('month_start', 'user_id', colocate_with => 'user_preferences');
END
$citus$;
--> statement-breakpoint
ALTER TABLE "month_start" ADD CONSTRAINT "month_start_user_id_auth_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."auth_user"("id") ON DELETE cascade ON UPDATE no action;
