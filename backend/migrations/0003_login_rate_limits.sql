-- MATSUO ADD PLANNER — migration 0003
-- Persistent login throttling. Store only HMAC bucket keys, never raw IPs or usernames.

PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS login_rate_limits (
  bucket_key TEXT PRIMARY KEY,
  window_started_at TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  blocked_until TEXT,
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);

CREATE INDEX IF NOT EXISTS idx_login_rate_limits_updated
  ON login_rate_limits(updated_at);
CREATE INDEX IF NOT EXISTS idx_login_rate_limits_blocked
  ON login_rate_limits(blocked_until);
