-- Whether waiting rows are offered the category their payee was last filed
-- under. The suggestion itself is worked out when somebody looks and is on
-- no record, so this is the only thing there is to keep.
--
-- Metadata-only on any PostgreSQL: a constant default rewrites no rows. Citus
-- propagates ADD COLUMN to the shards, so it needs no gate the way 0023 does.
ALTER TABLE "user_preferences" ADD COLUMN "suggest_categories" boolean DEFAULT true NOT NULL;
