-- MATSUO ADD PLANNER — migration 0007
-- Secure one-time Telegram account linking.

CREATE TABLE IF NOT EXISTS telegram_link_tokens (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  token_hash TEXT NOT NULL UNIQUE,
  expires_at TEXT NOT NULL,
  used_at TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE INDEX IF NOT EXISTS idx_telegram_link_tokens_user
  ON telegram_link_tokens(user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_telegram_link_tokens_expiry
  ON telegram_link_tokens(expires_at, used_at);
