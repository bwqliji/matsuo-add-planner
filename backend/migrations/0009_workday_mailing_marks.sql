-- MATSUO ADD PLANNER — migration 0009
-- Server-side "mailing done" marker, distinct from workday closure and publication status.

CREATE TABLE IF NOT EXISTS workday_mailing_marks (
  work_date TEXT PRIMARY KEY,
  marked_by TEXT REFERENCES users(id) ON DELETE SET NULL,
  marked_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE INDEX IF NOT EXISTS idx_workday_mailing_marks_marked_at
  ON workday_mailing_marks(marked_at);
