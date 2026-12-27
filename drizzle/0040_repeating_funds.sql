-- How often the bill a fund saves for comes back, in months.
--
-- One nullable column with no default, which is metadata only on any PostgreSQL
-- and which Citus carries to every shard. Null is a fund that saves up once,
-- which is what every fund already here goes on being.
--
-- The check reads the table once, holding the lock the column already took. That
-- is one row per budget anybody has set, not per entry in a ledger. It is added
-- whole rather than NOT VALID because the column is empty when this runs, so
-- there is nothing it could refuse. Its columns are bare because Citus adds it
-- to each shard, where no table has this one's name.
--
-- A 0.2.2 server running beside this reads plans without the column. It asks a
-- fund that repeats for what one that does not would be asked for until the
-- rollout finishes, and changes nothing stored unless somebody edits that fund
-- on it, which rounds its date to the first day of a period.
ALTER TABLE "budget_plan" ADD COLUMN "target_repeat_months" smallint;--> statement-breakpoint
ALTER TABLE "budget_plan" ADD CONSTRAINT "budget_plan_target_repeat_check" CHECK ("target_repeat_months" is null or (
        "target_amount" is not null
        and "target_repeat_months" <= 120
        and "target_repeat_months" >= case "period_unit"::text
          when 'week' then 1
          when 'month' then 2
          when 'quarter' then 6
          else 24
        end
      ));
