-- Links on an entry: addresses of a receipt or a document kept somewhere else.
--
-- One nullable column with no default, which is metadata only on any PostgreSQL
-- and which Citus carries to every shard. A 0.2.2 server running beside this
-- writes entries without it and edits one without touching it.
ALTER TABLE "ledger_transaction" ADD COLUMN "links" text[];
