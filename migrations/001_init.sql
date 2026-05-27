-- qbrowser v1 schema (reused from Rust stack, Path B port 2026-05-27)

CREATE TABLE IF NOT EXISTS domain_success (
  domain          TEXT        NOT NULL,
  engine          TEXT        NOT NULL,            -- 'chromium' | 'camoufox'
  ok_count        BIGINT      NOT NULL DEFAULT 0,
  fail_count      BIGINT      NOT NULL DEFAULT 0,
  challenge_count BIGINT      NOT NULL DEFAULT 0,
  last_ok_at      TIMESTAMPTZ,
  last_fail_at    TIMESTAMPTZ,
  PRIMARY KEY (domain, engine)
);

CREATE TABLE IF NOT EXISTS request_log (
  id                   BIGSERIAL   PRIMARY KEY,
  received_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  url                  TEXT        NOT NULL,
  domain               TEXT        NOT NULL,
  proxy_url_present    BOOLEAN     NOT NULL DEFAULT FALSE,
  total_render_time_ms INTEGER,
  status_code          INTEGER,
  captcha_detected     BOOLEAN,
  ok                   BOOLEAN     NOT NULL,
  egress_ip            TEXT,
  attempts_json        JSONB,
  err                  TEXT,
  qcrawl_request_id    TEXT
);
CREATE INDEX IF NOT EXISTS idx_request_log_domain      ON request_log(domain);
CREATE INDEX IF NOT EXISTS idx_request_log_received_at ON request_log(received_at);
CREATE INDEX IF NOT EXISTS idx_request_log_qcrawl_id   ON request_log(qcrawl_request_id);

CREATE TABLE IF NOT EXISTS failure_artifacts (
  attempt_id      UUID         PRIMARY KEY,
  request_id      BIGINT       NOT NULL REFERENCES request_log(id) ON DELETE CASCADE,
  har_path        TEXT,
  screenshot_path TEXT,
  created_at      TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  expires_at      TIMESTAMPTZ  NOT NULL DEFAULT (NOW() + INTERVAL '7 days')
);
CREATE INDEX IF NOT EXISTS idx_failure_artifacts_expires ON failure_artifacts(expires_at);
CREATE INDEX IF NOT EXISTS idx_failure_artifacts_request ON failure_artifacts(request_id);

CREATE TABLE IF NOT EXISTS schema_migrations (
  filename   TEXT        PRIMARY KEY,
  applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
