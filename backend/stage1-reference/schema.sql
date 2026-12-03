PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS roles (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL UNIQUE,
  is_system INTEGER NOT NULL DEFAULT 0 CHECK (is_system IN (0,1)),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE TABLE IF NOT EXISTS permissions (
  id TEXT PRIMARY KEY,
  description TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS role_permissions (
  role_id TEXT NOT NULL REFERENCES roles(id) ON DELETE CASCADE,
  permission_id TEXT NOT NULL REFERENCES permissions(id) ON DELETE CASCADE,
  PRIMARY KEY (role_id, permission_id)
);
CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY,
  username TEXT NOT NULL UNIQUE COLLATE NOCASE,
  display_name TEXT NOT NULL,
  password_hash TEXT NOT NULL,
  password_salt TEXT NOT NULL,
  password_iterations INTEGER NOT NULL DEFAULT 310000,
  is_active INTEGER NOT NULL DEFAULT 1 CHECK (is_active IN (0,1)),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE TABLE IF NOT EXISTS user_roles (
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  role_id TEXT NOT NULL REFERENCES roles(id) ON DELETE RESTRICT,
  PRIMARY KEY (user_id, role_id)
);
CREATE TABLE IF NOT EXISTS user_permissions (
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  permission_id TEXT NOT NULL REFERENCES permissions(id) ON DELETE CASCADE,
  allowed INTEGER NOT NULL CHECK (allowed IN (0,1)),
  PRIMARY KEY (user_id, permission_id)
);
CREATE TABLE IF NOT EXISTS sessions (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  token_hash TEXT NOT NULL UNIQUE,
  expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  last_seen_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions(user_id);
CREATE INDEX IF NOT EXISTS idx_sessions_expiry ON sessions(expires_at);

CREATE TABLE IF NOT EXISTS telegram_accounts (
  telegram_id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL UNIQUE REFERENCES users(id) ON DELETE CASCADE,
  username TEXT,
  first_name TEXT,
  linked_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE TABLE IF NOT EXISTS access_requests (
  id TEXT PRIMARY KEY,
  telegram_id TEXT NOT NULL,
  username TEXT,
  first_name TEXT,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','approved','rejected')),
  reviewed_by TEXT REFERENCES users(id),
  reviewed_at TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE INDEX IF NOT EXISTS idx_access_requests_status ON access_requests(status);

CREATE TABLE IF NOT EXISTS projects (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL UNIQUE,
  short_code TEXT NOT NULL UNIQUE,
  is_active INTEGER NOT NULL DEFAULT 1 CHECK (is_active IN (0,1)),
  settings_json TEXT NOT NULL DEFAULT '{}'
);
CREATE TABLE IF NOT EXISTS calendars (
  id TEXT PRIMARY KEY,
  month_key TEXT NOT NULL UNIQUE,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','archived')),
  created_by TEXT REFERENCES users(id),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  archived_at TEXT
);
CREATE TABLE IF NOT EXISTS materials (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id),
  placement TEXT NOT NULL CHECK (placement IN ('story','feed')),
  material_type TEXT NOT NULL CHECK (material_type IN ('banner','video','adbanner','photo')),
  ad_text TEXT NOT NULL DEFAULT '',
  file_id TEXT,
  created_by TEXT REFERENCES users(id),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  CHECK ((placement='story' AND material_type IN ('banner','video')) OR (placement='feed' AND material_type IN ('adbanner','photo') AND length(trim(ad_text))>0))
);
CREATE TABLE IF NOT EXISTS files (
  id TEXT PRIMARY KEY,
  r2_key TEXT NOT NULL UNIQUE,
  original_name TEXT NOT NULL,
  content_type TEXT NOT NULL,
  size_bytes INTEGER NOT NULL CHECK (size_bytes >= 0),
  uploaded_by TEXT REFERENCES users(id),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE TABLE IF NOT EXISTS schedule_items (
  id TEXT PRIMARY KEY,
  calendar_id TEXT REFERENCES calendars(id),
  scheduled_date TEXT NOT NULL,
  placement TEXT NOT NULL CHECK (placement IN ('story','feed')),
  project_id TEXT NOT NULL REFERENCES projects(id),
  material_type TEXT NOT NULL CHECK (material_type IN ('banner','video','adbanner','photo')),
  material_id TEXT REFERENCES materials(id) ON DELETE SET NULL,
  assignee_id TEXT REFERENCES users(id),
  original_assignee_id TEXT REFERENCES users(id),
  status TEXT NOT NULL DEFAULT 'planned' CHECK (status IN ('planned','assigned','in_progress','material_ready','transferred','published','overdue','cancelled')),
  assignment_locked INTEGER NOT NULL DEFAULT 0 CHECK (assignment_locked IN (0,1)),
  manually_confirmed INTEGER NOT NULL DEFAULT 0 CHECK (manually_confirmed IN (0,1)),
  is_completed_day INTEGER NOT NULL DEFAULT 0 CHECK (is_completed_day IN (0,1)),
  version INTEGER NOT NULL DEFAULT 1,
  created_by TEXT REFERENCES users(id),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  CHECK ((placement='story' AND material_type IN ('banner','video')) OR (placement='feed' AND material_type IN ('adbanner','photo')))
);
CREATE INDEX IF NOT EXISTS idx_schedule_date ON schedule_items(scheduled_date, placement);
CREATE INDEX IF NOT EXISTS idx_schedule_assignee ON schedule_items(assignee_id, scheduled_date, status);
CREATE INDEX IF NOT EXISTS idx_schedule_project ON schedule_items(project_id, scheduled_date);
CREATE UNIQUE INDEX IF NOT EXISTS idx_schedule_slot_unique ON schedule_items(scheduled_date, placement, project_id, material_type);

CREATE TABLE IF NOT EXISTS assignment_rules (
  id TEXT PRIMARY KEY,
  project_id TEXT REFERENCES projects(id),
  weekday INTEGER CHECK (weekday BETWEEN 0 AND 6),
  starts_on TEXT,
  ends_on TEXT,
  user_id TEXT NOT NULL REFERENCES users(id),
  priority INTEGER NOT NULL DEFAULT 0,
  is_active INTEGER NOT NULL DEFAULT 1 CHECK (is_active IN (0,1)),
  created_by TEXT REFERENCES users(id)
);
CREATE TABLE IF NOT EXISTS individual_assignments (
  id TEXT PRIMARY KEY,
  schedule_item_id TEXT NOT NULL REFERENCES schedule_items(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id),
  starts_at TEXT,
  ends_at TEXT,
  created_by TEXT REFERENCES users(id)
);
CREATE TABLE IF NOT EXISTS transfers (
  id TEXT PRIMARY KEY,
  schedule_item_id TEXT NOT NULL REFERENCES schedule_items(id),
  from_user_id TEXT REFERENCES users(id),
  to_user_id TEXT NOT NULL REFERENCES users(id),
  transferred_by TEXT NOT NULL REFERENCES users(id),
  reason TEXT,
  reversed_at TEXT,
  reversed_by TEXT REFERENCES users(id),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE INDEX IF NOT EXISTS idx_transfers_task ON transfers(schedule_item_id, created_at);
CREATE TABLE IF NOT EXISTS task_status_history (
  id TEXT PRIMARY KEY,
  schedule_item_id TEXT NOT NULL REFERENCES schedule_items(id) ON DELETE CASCADE,
  old_status TEXT,
  new_status TEXT NOT NULL,
  changed_by TEXT REFERENCES users(id),
  note TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE TABLE IF NOT EXISTS reminders (
  id TEXT PRIMARY KEY,
  schedule_item_id TEXT REFERENCES schedule_items(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  reminder_type TEXT NOT NULL,
  scheduled_at TEXT NOT NULL,
  sent_at TEXT,
  status TEXT NOT NULL DEFAULT 'pending'
);
CREATE TABLE IF NOT EXISTS reminder_snoozes (
  id TEXT PRIMARY KEY,
  reminder_id TEXT NOT NULL REFERENCES reminders(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id),
  snooze_until TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE TABLE IF NOT EXISTS daily_reports (
  id TEXT PRIMARY KEY,
  work_date TEXT NOT NULL UNIQUE,
  report_json TEXT NOT NULL,
  corrected_from_id TEXT REFERENCES daily_reports(id),
  correction_reason TEXT,
  created_by TEXT REFERENCES users(id),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE TABLE IF NOT EXISTS monthly_statistics (
  id TEXT PRIMARY KEY,
  month_key TEXT NOT NULL,
  user_id TEXT REFERENCES users(id),
  project_id TEXT REFERENCES projects(id),
  stats_json TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  UNIQUE(month_key, user_id, project_id)
);
CREATE TABLE IF NOT EXISTS audit_log (
  id TEXT PRIMARY KEY,
  actor_user_id TEXT REFERENCES users(id),
  action TEXT NOT NULL,
  entity_type TEXT NOT NULL,
  entity_id TEXT,
  details_json TEXT NOT NULL DEFAULT '{}',
  ip_hash TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE INDEX IF NOT EXISTS idx_audit_created ON audit_log(created_at DESC);
CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value_json TEXT NOT NULL,
  updated_by TEXT REFERENCES users(id),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE TABLE IF NOT EXISTS backup_log (
  id TEXT PRIMARY KEY,
  backup_type TEXT NOT NULL,
  status TEXT NOT NULL,
  details_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);

INSERT OR IGNORE INTO roles(id,name,is_system) VALUES
 ('owner','Владелец',1),('admin','Администратор',1),('moderator','Модератор',1),('member','Участник',1);
INSERT OR IGNORE INTO permissions(id,description) VALUES
 ('calendar.view','Просмотр календаря'),('calendar.manage','Управление календарём'),
 ('materials.view','Просмотр разрешённых материалов'),('materials.manage','Управление материалами'),('files.download','Скачивание файлов'),
 ('tasks.view_assigned','Просмотр назначенных задач'),('tasks.update_status','Изменение статусов'),('tasks.transfer','Передача задач'),
 ('tasks.confirm_publish','Подтверждение публикации'),('users.manage','Управление участниками'),('roles.manage','Управление ролями и разрешениями'),
 ('projects.manage','Управление проектами'),('statistics.view','Просмотр статистики'),('archive.manage','Управление архивом'),
 ('telegram.manage','Настройка Telegram'),('audit.view','Просмотр истории действий'),('system.manage','Системные настройки'),('ownership.manage','Передача прав владения');
INSERT OR IGNORE INTO role_permissions(role_id,permission_id)
 SELECT 'owner',id FROM permissions;
INSERT OR IGNORE INTO role_permissions(role_id,permission_id)
 SELECT 'admin',id FROM permissions WHERE id NOT IN ('ownership.manage');
INSERT OR IGNORE INTO role_permissions(role_id,permission_id) VALUES
 ('moderator','calendar.view'),('moderator','materials.view'),('moderator','materials.manage'),('moderator','files.download'),('moderator','tasks.view_assigned'),('moderator','tasks.update_status'),('moderator','tasks.transfer'),('moderator','statistics.view'),
 ('member','calendar.view'),('member','materials.view'),('member','files.download'),('member','tasks.view_assigned'),('member','tasks.update_status');
INSERT OR IGNORE INTO projects(id,name,short_code) VALUES
 ('matsuo-agency','Matsuo Agency','AG'),('matsuo-dispatch','Matsuo Dispatch','DP'),('matsuo-chat','Matsuo Chat','CH'),('matsuo-kf','Matsuo KF','KF');
INSERT OR IGNORE INTO settings(key,value_json) VALUES
 ('rotation.anchor_date','"2026-12-01"'),('rotation.cycle_days','14'),('workday.timezone','"Europe/Moscow"'),('workday.start','"06:00"'),('workday.end','"05:59"');