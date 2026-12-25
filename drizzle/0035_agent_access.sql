-- How far an agent asked to be let in, beside how far it was, and an index for
-- what one agent did.
--
-- `requested_scopes` is nullable with no default, so it is metadata only on any
-- PostgreSQL. The table is a reference table on a cluster, and Citus carries an
-- ADD COLUMN to every copy, as it carries CREATE INDEX to every shard.
--
-- The index is partial on the entry naming an agent, so what a person writes in
-- a browser is read once here and indexed never. `CREATE INDEX` scans its
-- table, and it cannot be `CONCURRENTLY` inside the migrator's one transaction,
-- so nobody writes to the history until it has: `0026` says what that costs a
-- rolling update. Measured on 2026-12-24 against a million entries in a 710 MB
-- table, a tenth of them an agent's, on PostgreSQL 18: 0.4 s with the table in
-- memory, and 6.6 MB of index. It is linear in the table, and slower than that
-- by the time it takes to read one that is not in memory.
ALTER TABLE "auth_agent_consent" ADD COLUMN "requested_scopes" text[];--> statement-breakpoint
CREATE INDEX "audit_user_client_idx" ON "audit_event" USING btree ("user_id","client_id","created_at","id") WHERE "audit_event"."client_id" is not null;
