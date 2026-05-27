-- v1.3: sessions for /v1/session/* with Camoufox persistent_context

CREATE TABLE IF NOT EXISTS sessions (
  id              UUID         PRIMARY KEY,
  engine          TEXT         NOT NULL,           -- 'chromium' | 'camoufox'
  user_data_dir   TEXT         NOT NULL,
  created_at      TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  last_used_at    TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  expires_at      TIMESTAMPTZ  NOT NULL DEFAULT (NOW() + INTERVAL '7 days'),
  use_count       BIGINT       NOT NULL DEFAULT 0,
  metadata        JSONB        NOT NULL DEFAULT '{}'::jsonb
);

CREATE INDEX IF NOT EXISTS idx_sessions_expires_at ON sessions(expires_at);
