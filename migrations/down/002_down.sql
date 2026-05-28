-- Down migration for 002_v1_1_contract.sql

ALTER TABLE request_log DROP COLUMN IF EXISTS qcrawl_request_id;
-- (idx_request_log_qcrawl_id drops automatically when column drops)
