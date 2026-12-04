-- MATSUO ADD PLANNER — migration 0004
-- Per-user reminder schedule preferences. Does not enable any external delivery.

PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS user_reminder_preferences (
  user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  reminder_time TEXT NOT NULL DEFAULT '18:00'
    CHECK (length(reminder_time) = 5 AND substr(reminder_time, 3, 1) = ':' AND substr(reminder_time, 1, 2) BETWEEN '00' AND '23' AND substr(reminder_time, 4, 2) BETWEEN '00' AND '59'),
  timezone TEXT NOT NULL DEFAULT 'Europe/Moscow'
    CHECK (timezone = 'Europe/Moscow'),
  enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0,1)),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);

CREATE INDEX IF NOT EXISTS idx_reminders_due
  ON reminders(user_id, status, scheduled_at);
CREATE INDEX IF NOT EXISTS idx_reminder_snoozes_user
  ON reminder_snoozes(user_id, snooze_until);
