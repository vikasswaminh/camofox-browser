-- Down migration for 001_init.sql
-- Drops in reverse dependency order. Run by hand with psql; not automated.

DROP INDEX IF EXISTS idx_failure_artifacts_expires;
DROP INDEX IF EXISTS idx_failure_artifacts_request;
DROP TABLE IF EXISTS failure_artifacts;

DROP INDEX IF EXISTS idx_request_log_qcrawl_id;
DROP INDEX IF EXISTS idx_request_log_received_at;
DROP INDEX IF EXISTS idx_request_log_domain;
DROP TABLE IF EXISTS request_log;

DROP TABLE IF EXISTS domain_success;

-- schema_migrations table is intentionally retained so a re-up doesn't double-apply.
-- If you really want a clean slate: DROP TABLE schema_migrations;
