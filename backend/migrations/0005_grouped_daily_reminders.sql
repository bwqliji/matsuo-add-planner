-- MATSUO ADD PLANNER — migration 0005
-- Group multiple same-day placement tasks into one reminder per responsible user.

PRAGMA foreign_keys = ON;

ALTER TABLE reminders ADD COLUMN bundle_date TEXT;

CREATE TABLE IF NOT EXISTS reminder_items (
  reminder_id TEXT NOT NULL REFERENCES reminders(id) ON DELETE CASCADE,
  schedule_item_id TEXT NOT NULL REFERENCES schedule_items(id) ON DELETE CASCADE,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  PRIMARY KEY (reminder_id, schedule_item_id),
  UNIQUE (schedule_item_id)
);

CREATE INDEX IF NOT EXISTS idx_reminder_items_task
  ON reminder_items(schedule_item_id);
CREATE UNIQUE INDEX IF NOT EXISTS idx_reminders_daily_bundle
  ON reminders(user_id, reminder_type, bundle_date)
  WHERE bundle_date IS NOT NULL AND reminder_type = 'ad_day';
