-- A fourth way something is done to a ledger: a program calling the HTTP API
-- with a token, beside a browser, an agent over MCP and the scheduler.
--
-- `0029` says what adding a value costs, on one database and on a cluster: it
-- reads no row, and nothing here uses the value it adds.
ALTER TYPE "public"."actor_source" ADD VALUE 'http';
