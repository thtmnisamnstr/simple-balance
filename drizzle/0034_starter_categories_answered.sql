-- Whether the starter categories have been answered, by taking some or by
-- turning them down. They are offered once, and a browser is no place to keep
-- that: the same person opens another one.
--
-- Metadata-only on any PostgreSQL: a constant default rewrites no rows. Citus
-- propagates ADD COLUMN to the shards, so it needs no gate the way 0023 does.
ALTER TABLE "user_preferences" ADD COLUMN "starter_categories_answered" boolean DEFAULT false NOT NULL;
