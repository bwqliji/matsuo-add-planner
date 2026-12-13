-- MATSUO ADD PLANNER — migration 0011
-- Durable per-device delivery state prevents resending to devices that already accepted a push.
CREATE TABLE IF NOT EXISTS push_reminder_deliveries (
  id TEXT PRIMARY KEY,
  reminder_id TEXT NOT NULL REFERENCES reminders(id) ON DELETE CASCADE,
  subscription_id TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending','sending','retry','sent','expired','failed')),
  attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  next_attempt_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  last_status INTEGER,
  last_error TEXT,
  delivered_at TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  UNIQUE(reminder_id, subscription_id)
);
CREATE INDEX IF NOT EXISTS idx_push_reminder_deliveries_due
  ON push_reminder_deliveries(status, next_attempt_at, updated_at);
CREATE INDEX IF NOT EXISTS idx_push_reminder_deliveries_reminder
  ON push_reminder_deliveries(reminder_id, status);
