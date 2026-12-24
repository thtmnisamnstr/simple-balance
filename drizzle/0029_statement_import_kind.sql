-- A third kind of import batch: a bank's own statement file, beside a CSV and a
-- Simple Balance file.
--
-- `ALTER TYPE ... ADD VALUE` changes the catalog and reads no row, so it takes
-- the same time on any ledger. The value may not be used in the transaction
-- that adds it, and nothing here does: the first use is somebody's import.
-- Citus carries a new value of a type its shards use to the workers itself.
ALTER TYPE "public"."import_batch_kind" ADD VALUE 'statement';
