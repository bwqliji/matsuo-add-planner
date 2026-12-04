-- MATSUO ADD PLANNER — migration 0002
-- Add explicit workday closure, upload lifecycle, and schedule change history.
-- Apply only after a backup and only through the planned D1 migration workflow.

PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS workday_closures (
  work_date TEXT PRIMARY KEY,
  status TEXT NOT NULL DEFAULT 'closed' CHECK (status IN ('closed','reopened')),
  closed_by TEXT REFERENCES users(id),
  closed_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  reopened_by TEXT REFERENCES users(id),
  reopened_at TEXT,
  reopen_reason TEXT,
  report_json TEXT NOT NULL DEFAULT '{}',
  version INTEGER NOT NULL DEFAULT 1,
  CHECK (
    (status='closed' AND reopened_at IS NULL AND reopened_by IS NULL) OR
    (status='reopened' AND reopened_at IS NOT NULL AND reopened_by IS NOT NULL AND length(trim(COALESCE(reopen_reason,'')))>0)
  )
);

CREATE TABLE IF NOT EXISTS workday_closure_events (
  id TEXT PRIMARY KEY,
  work_date TEXT NOT NULL REFERENCES workday_closures(work_date) ON DELETE CASCADE,
  event_type TEXT NOT NULL CHECK (event_type IN ('closed','reopened')),
  actor_user_id TEXT REFERENCES users(id),
  reason TEXT,
  report_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE INDEX IF NOT EXISTS idx_workday_events_date ON workday_closure_events(work_date, created_at);

CREATE TABLE IF NOT EXISTS file_uploads (
  id TEXT PRIMARY KEY,
  uploader_user_id TEXT NOT NULL REFERENCES users(id),
  r2_key TEXT NOT NULL UNIQUE,
  original_name TEXT NOT NULL,
  declared_content_type TEXT NOT NULL,
  actual_content_type TEXT,
  expected_size_bytes INTEGER NOT NULL CHECK (expected_size_bytes > 0),
  actual_size_bytes INTEGER CHECK (actual_size_bytes >= 0),
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','uploaded','failed','deleting')),
  file_id TEXT UNIQUE REFERENCES files(id) ON DELETE SET NULL,
  expires_at TEXT NOT NULL,
  uploaded_at TEXT,
  failure_code TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  CHECK (
    (status='uploaded' AND file_id IS NOT NULL AND uploaded_at IS NOT NULL AND actual_size_bytes IS NOT NULL) OR
    (status<>'uploaded')
  )
);
CREATE INDEX IF NOT EXISTS idx_file_uploads_expiry ON file_uploads(status, expires_at);
CREATE INDEX IF NOT EXISTS idx_file_uploads_owner ON file_uploads(uploader_user_id, created_at DESC);

CREATE TABLE IF NOT EXISTS schedule_item_history (
  id TEXT PRIMARY KEY,
  schedule_item_id TEXT NOT NULL REFERENCES schedule_items(id) ON DELETE CASCADE,
  actor_user_id TEXT REFERENCES users(id),
  change_type TEXT NOT NULL,
  old_values_json TEXT NOT NULL DEFAULT '{}',
  new_values_json TEXT NOT NULL DEFAULT '{}',
  reason TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE INDEX IF NOT EXISTS idx_schedule_history_item ON schedule_item_history(schedule_item_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_schedule_history_actor ON schedule_item_history(actor_user_id, created_at DESC);
