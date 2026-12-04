from pathlib import Path
import re
import sqlite3
import unittest

ROOT = Path(__file__).resolve().parents[1]
SCHEMA = ROOT / "backend" / "stage1-reference" / "schema.sql"
MIGRATION_0002 = ROOT / "backend" / "migrations" / "0002_workday_files_history.sql"
MIGRATION_0003 = ROOT / "backend" / "migrations" / "0003_login_rate_limits.sql"
MIGRATION_0004 = ROOT / "backend" / "migrations" / "0004_reminder_preferences.sql"
MIGRATION_0005 = ROOT / "backend" / "migrations" / "0005_grouped_daily_reminders.sql"
MIGRATION_0006 = ROOT / "backend" / "migrations" / "0006_material_dates.sql"
MIGRATION_0007 = ROOT / "backend" / "migrations" / "0007_telegram_linking.sql"
MIGRATION_0008 = ROOT / "backend" / "migrations" / "0008_schedule_slot_order.sql"
MIGRATION_0009 = ROOT / "backend" / "migrations" / "0009_workday_mailing_marks.sql"

RATE_LIMIT_UPSERT = """
INSERT INTO login_rate_limits(bucket_key,window_started_at,attempts,blocked_until,updated_at)
VALUES(?,strftime('%Y-%m-%dT%H:%M:%fZ','now'),1,NULL,strftime('%Y-%m-%dT%H:%M:%fZ','now'))
ON CONFLICT(bucket_key) DO UPDATE SET
 attempts=CASE WHEN login_rate_limits.window_started_at <= strftime('%Y-%m-%dT%H:%M:%fZ','now','-15 minutes') THEN 1 ELSE login_rate_limits.attempts+1 END,
 window_started_at=CASE WHEN login_rate_limits.window_started_at <= strftime('%Y-%m-%dT%H:%M:%fZ','now','-15 minutes') THEN strftime('%Y-%m-%dT%H:%M:%fZ','now') ELSE login_rate_limits.window_started_at END,
 blocked_until=CASE
  WHEN login_rate_limits.blocked_until > strftime('%Y-%m-%dT%H:%M:%fZ','now') THEN login_rate_limits.blocked_until
  WHEN login_rate_limits.window_started_at <= strftime('%Y-%m-%dT%H:%M:%fZ','now','-15 minutes') THEN NULL
  WHEN login_rate_limits.attempts >= 5 THEN strftime('%Y-%m-%dT%H:%M:%fZ','now','+15 minutes')
  ELSE NULL END,
 updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now')
"""

class SchemaMigrationTests(unittest.TestCase):
    def setUp(self):
        self.db = sqlite3.connect(":memory:")
        self.db.execute("PRAGMA foreign_keys = ON")
        self.db.executescript(SCHEMA.read_text(encoding="utf-8"))

    def tearDown(self):
        self.db.close()

    def apply_all_migrations(self):
        self.db.executescript(MIGRATION_0002.read_text(encoding="utf-8"))
        self.db.executescript(MIGRATION_0003.read_text(encoding="utf-8"))
        self.db.executescript(MIGRATION_0004.read_text(encoding="utf-8"))
        self.db.executescript(MIGRATION_0005.read_text(encoding="utf-8"))
        self.db.executescript(MIGRATION_0006.read_text(encoding="utf-8"))
        self.db.executescript(MIGRATION_0007.read_text(encoding="utf-8"))
        self.db.executescript(MIGRATION_0008.read_text(encoding="utf-8"))
        self.db.executescript(MIGRATION_0009.read_text(encoding="utf-8"))

    def test_backup_export_queries_match_the_full_migrated_schema(self):
        self.apply_all_migrations()
        worker = (ROOT / "backend" / "src" / "worker.js").read_text(encoding="utf-8")
        block = re.search(r"const queries = \\{(.*?)\\n    \\};", worker, re.S)
        self.assertIsNotNone(block)
        queries = re.findall(r'^\\s*\\w+: "([^"]+)"[,]?
        self.apply_all_migrations()
        columns = {row[1] for row in self.db.execute("PRAGMA table_info(workday_mailing_marks)")}
        self.assertIn("work_date", columns)
        self.assertIn("marked_by", columns)
        self.assertIn("marked_at", columns)

    def test_schedule_slot_order_migration_adds_indexed_order_column(self):
        self.apply_all_migrations()
        columns = {row[1] for row in self.db.execute("PRAGMA table_info(schedule_items)")}
        self.assertIn("slot_order", columns)
        indexes = {row[1] for row in self.db.execute("PRAGMA index_list(schedule_items)")}
        self.assertIn("idx_schedule_items_date_placement_order", indexes)

    def test_telegram_link_migration_adds_one_time_token_table(self):
        self.apply_all_migrations()
        columns = {row[1] for row in self.db.execute("PRAGMA table_info(telegram_link_tokens)")}
        self.assertIn("token_hash", columns)
        self.assertIn("expires_at", columns)
        self.assertIn("used_at", columns)

    def test_material_date_migration_adds_indexed_date_column(self):
        self.apply_all_migrations()
        columns = {row[1] for row in self.db.execute("PRAGMA table_info(materials)")}
        self.assertIn("scheduled_date", columns)
        indexes = {row[1] for row in self.db.execute("PRAGMA index_list(materials)")}
        self.assertIn("idx_materials_scheduled_date", indexes)

    def test_base_schema_and_seed_data(self):
        tables = {row[0] for row in self.db.execute("SELECT name FROM sqlite_master WHERE type='table'")}
        self.assertEqual(len(tables), 25)
        self.assertEqual(self.db.execute("SELECT COUNT(*) FROM projects").fetchone()[0], 4)

    def test_all_migrations_on_full_base_schema(self):
        self.apply_all_migrations()
        tables = {row[0] for row in self.db.execute("SELECT name FROM sqlite_master WHERE type='table'")}
        for name in ("workday_closures", "workday_closure_events", "file_uploads", "schedule_item_history", "login_rate_limits", "user_reminder_preferences", "reminder_items"):
            self.assertIn(name, tables)
        self.assertEqual(self.db.execute("PRAGMA foreign_key_check").fetchall(), [])

    def test_migration_foreign_key_targets_exist(self):
        self.apply_all_migrations()
        expected = {"users", "files", "schedule_items", "workday_closures"}
        actual = {
            row[2]
            for table in ("workday_closures", "workday_closure_events", "file_uploads", "schedule_item_history")
            for row in self.db.execute("PRAGMA foreign_key_list(" + table + ")")
        }
        self.assertTrue(expected.issubset(actual))

    def test_reminder_preference_time_rejects_out_of_range_hours(self):
        self.apply_all_migrations()
        self.db.execute(
            "INSERT INTO users(id,username,display_name,password_hash,password_salt) VALUES(?,?,?,?,?)",
            ("clock-user", "clock-user", "Clock User", "hash", "salt"),
        )
        for invalid in ("24:00", "29:59", "12:60", "9:00", "ab:cd"):
            with self.subTest(value=invalid):
                with self.assertRaises(sqlite3.IntegrityError):
                    self.db.execute(
                        "INSERT INTO user_reminder_preferences(user_id,reminder_time) VALUES(?,?)",
                        ("clock-user", invalid),
                    )
        self.db.execute(
            "INSERT INTO user_reminder_preferences(user_id,reminder_time) VALUES(?,?)",
            ("clock-user", "23:59"),
        )

    def test_reminder_preferences_and_snooze_are_persisted(self):
        self.apply_all_migrations()
        self.db.execute(
            "INSERT INTO users(id,username,display_name,password_hash,password_salt) VALUES(?,?,?,?,?)",
            ("reminder-user", "reminder-user", "Reminder User", "hash", "salt"),
        )
        self.db.execute(
            "INSERT INTO user_reminder_preferences(user_id,reminder_time,timezone,enabled) VALUES(?,?,?,1)",
            ("reminder-user", "19:45", "Europe/Moscow"),
        )
        self.db.execute(
            "INSERT INTO reminders(id,user_id,reminder_type,scheduled_at,status,bundle_date) VALUES(?,?,?,?,?,?)",
            ("reminder-1", "reminder-user", "ad_day", "2026-12-05T06:00:00.000Z", "pending", "2026-12-05"),
        )
        self.db.execute(
            "UPDATE reminders SET scheduled_at=?,status='pending' WHERE id=?",
            ("2026-12-05T16:15:00.000Z", "reminder-1"),
        )
        self.db.execute(
            "INSERT INTO reminder_snoozes(id,reminder_id,user_id,snooze_until) VALUES(?,?,?,?)",
            ("snooze-1", "reminder-1", "reminder-user", "2026-12-05T16:15:00.000Z"),
        )
        pref = self.db.execute(
            "SELECT reminder_time,timezone,enabled FROM user_reminder_preferences WHERE user_id=?",
            ("reminder-user",),
        ).fetchone()
        self.assertEqual(pref, ("19:45", "Europe/Moscow", 1))
        self.assertEqual(
            self.db.execute("SELECT COUNT(*) FROM reminder_snoozes WHERE reminder_id='reminder-1'").fetchone()[0],
            1,
        )

    def test_daily_reminder_bundle_links_multiple_tasks_and_prevents_duplicates(self):
        self.apply_all_migrations()
        self.db.execute(
            "INSERT INTO users(id,username,display_name,password_hash,password_salt) VALUES(?,?,?,?,?)",
            ("bundle-user", "bundle-user", "Bundle User", "hash", "salt"),
        )
        self.db.execute(
            "INSERT INTO schedule_items(id,scheduled_date,placement,project_id,material_type,status,assignee_id) VALUES(?,?,?,?,?,?,?)",
            ("bundle-task-1", "2026-12-10", "story", "matsuo-agency", "banner", "assigned", "bundle-user"),
        )
        self.db.execute(
            "INSERT INTO schedule_items(id,scheduled_date,placement,project_id,material_type,status,assignee_id) VALUES(?,?,?,?,?,?,?)",
            ("bundle-task-2", "2026-12-10", "feed", "matsuo-dispatch", "photo", "assigned", "bundle-user"),
        )
        self.db.execute(
            "INSERT INTO reminders(id,user_id,reminder_type,scheduled_at,status,bundle_date) VALUES(?,?,?,?,?,?)",
            ("bundle-reminder", "bundle-user", "ad_day", "2026-12-10T06:00:00.000Z", "pending", "2026-12-10"),
        )
        self.db.executemany(
            "INSERT INTO reminder_items(reminder_id,schedule_item_id) VALUES(?,?)",
            [("bundle-reminder", "bundle-task-1"), ("bundle-reminder", "bundle-task-2")],
        )
        self.assertEqual(
            self.db.execute("SELECT COUNT(*) FROM reminder_items WHERE reminder_id='bundle-reminder'").fetchone()[0],
            2,
        )
        with self.assertRaises(sqlite3.IntegrityError):
            self.db.execute(
                "INSERT INTO reminders(id,user_id,reminder_type,scheduled_at,status,bundle_date) VALUES(?,?,?,?,?,?)",
                ("bundle-reminder-duplicate", "bundle-user", "ad_day", "2026-12-10T06:00:00.000Z", "pending", "2026-12-10"),
            )

    def test_manual_assignee_change_cancels_old_reminder_atomically(self):
        self.apply_all_migrations()
        self.db.executemany(
            "INSERT INTO users(id,username,display_name,password_hash,password_salt) VALUES(?,?,?,?,?)",
            [("assignee-a", "assignee-a", "A", "hash", "salt"), ("assignee-b", "assignee-b", "B", "hash", "salt")],
        )
        self.db.execute(
            "INSERT INTO schedule_items(id,scheduled_date,placement,project_id,material_type,status,assignee_id,version) VALUES(?,?,?,?,?,?,?,1)",
            ("assign-task", "2026-12-10", "story", "matsuo-agency", "banner", "assigned", "assignee-a"),
        )
        self.db.execute(
            "INSERT INTO reminders(id,user_id,reminder_type,scheduled_at,status,bundle_date) VALUES(?,?,?,?,?,?)",
            ("assign-reminder", "assignee-a", "ad_day", "2026-12-10T06:00:00.000Z", "pending", "2026-12-10"),
        )
        self.db.execute("INSERT INTO reminder_items(reminder_id,schedule_item_id) VALUES('assign-reminder','assign-task')")
        self.db.execute(
            "UPDATE schedule_items SET assignee_id='assignee-b',version=version+1 WHERE id='assign-task' AND version=1"
        )
        self.db.execute(
            "UPDATE reminders SET status='cancelled' WHERE schedule_item_id='assign-task' AND status IN ('pending','snoozed') AND EXISTS (SELECT 1 FROM schedule_items WHERE id='assign-task' AND version=2 AND assignee_id='assignee-b')"
        )
        self.db.execute(
            "DELETE FROM reminder_items WHERE schedule_item_id='assign-task' AND EXISTS (SELECT 1 FROM schedule_items WHERE id='assign-task' AND version=2 AND assignee_id='assignee-b')"
        )
        self.db.execute(
            "UPDATE reminders SET status='cancelled' WHERE bundle_date IS NOT NULL AND status IN ('pending','snoozed') AND NOT EXISTS (SELECT 1 FROM reminder_items ri WHERE ri.reminder_id=reminders.id) AND EXISTS (SELECT 1 FROM schedule_items WHERE id='assign-task' AND version=2 AND assignee_id='assignee-b')"
        )
        self.assertEqual(self.db.execute("SELECT status FROM reminders WHERE id='assign-reminder'").fetchone()[0], "cancelled")
        self.assertEqual(self.db.execute("SELECT COUNT(*) FROM reminder_items WHERE schedule_item_id='assign-task'").fetchone()[0], 0)
        self.assertEqual(self.db.execute("SELECT assignee_id FROM schedule_items WHERE id='assign-task'").fetchone()[0], "assignee-b")

    def test_published_task_closes_its_grouped_reminder(self):
        self.apply_all_migrations()
        self.db.execute(
            "INSERT INTO users(id,username,display_name,password_hash,password_salt) VALUES(?,?,?,?,?)",
            ("publish-user", "publish-user", "Publish", "hash", "salt"),
        )
        self.db.execute(
            "INSERT INTO schedule_items(id,scheduled_date,placement,project_id,material_type,status,assignee_id,version) VALUES(?,?,?,?,?,?,?,1)",
            ("publish-task", "2026-12-10", "feed", "matsuo-agency", "photo", "assigned", "publish-user"),
        )
        self.db.execute(
            "INSERT INTO reminders(id,user_id,reminder_type,scheduled_at,status,bundle_date) VALUES(?,?,?,?,?,?)",
            ("publish-reminder", "publish-user", "ad_day", "2026-12-10T06:00:00.000Z", "pending", "2026-12-10"),
        )
        self.db.execute("INSERT INTO reminder_items(reminder_id,schedule_item_id) VALUES('publish-reminder','publish-task')")
        self.db.execute(
            "UPDATE schedule_items SET status='published',manually_confirmed=1,version=version+1 WHERE id='publish-task' AND version=1"
        )
        self.db.execute(
            "UPDATE reminders SET status='cancelled' WHERE schedule_item_id='publish-task' AND status IN ('pending','snoozed') AND EXISTS (SELECT 1 FROM schedule_items WHERE id='publish-task' AND version=2 AND status IN ('published','cancelled'))"
        )
        self.db.execute(
            "DELETE FROM reminder_items WHERE schedule_item_id='publish-task' AND EXISTS (SELECT 1 FROM schedule_items WHERE id='publish-task' AND version=2 AND status IN ('published','cancelled'))"
        )
        self.db.execute(
            "UPDATE reminders SET status='cancelled' WHERE bundle_date IS NOT NULL AND status IN ('pending','snoozed') AND NOT EXISTS (SELECT 1 FROM reminder_items ri WHERE ri.reminder_id=reminders.id) AND EXISTS (SELECT 1 FROM schedule_items WHERE id='publish-task' AND version=2 AND status IN ('published','cancelled'))"
        )
        self.assertEqual(self.db.execute("SELECT status FROM reminders WHERE id='publish-reminder'").fetchone()[0], "cancelled")
        self.assertEqual(self.db.execute("SELECT status FROM schedule_items WHERE id='publish-task'").fetchone()[0], "published")

    def test_grouped_reminder_survives_partial_transfer_and_closes_when_empty(self):
        self.apply_all_migrations()
        self.db.executemany(
            "INSERT INTO users(id,username,display_name,password_hash,password_salt) VALUES(?,?,?,?,?)",
            [
                ("old-owner", "old-owner", "Old", "hash", "salt"),
                ("new-owner", "new-owner", "New", "hash", "salt"),
            ],
        )
        self.db.executemany(
            "INSERT INTO schedule_items(id,scheduled_date,placement,project_id,material_type,status,assignee_id,version) VALUES(?,?,?,?,?,?,?,1)",
            [
                ("move-task", "2026-12-10", "story", "matsuo-agency", "banner", "assigned", "old-owner"),
                ("stay-task", "2026-12-10", "feed", "matsuo-dispatch", "photo", "assigned", "old-owner"),
            ],
        )
        self.db.execute(
            "INSERT INTO reminders(id,user_id,reminder_type,scheduled_at,status,bundle_date) VALUES(?,?,?,?,?,?)",
            ("old-bundle", "old-owner", "ad_day", "2026-12-10T06:00:00.000Z", "pending", "2026-12-10"),
        )
        self.db.executemany(
            "INSERT INTO reminder_items(reminder_id,schedule_item_id) VALUES(?,?)",
            [("old-bundle", "move-task"), ("old-bundle", "stay-task")],
        )

        # Transfer the first task: the old bundle must retain its other task.
        self.db.execute(
            "UPDATE schedule_items SET assignee_id='new-owner',status='transferred',version=version+1 "
            "WHERE id='move-task' AND version=1"
        )
        self.db.execute(
            "DELETE FROM reminder_items WHERE schedule_item_id='move-task' "
            "AND EXISTS (SELECT 1 FROM schedule_items WHERE id='move-task' AND version=2 "
            "AND assignee_id='new-owner' AND status='transferred')"
        )
        self.db.execute(
            "UPDATE reminders SET status='cancelled' WHERE bundle_date IS NOT NULL "
            "AND status IN ('pending','snoozed') "
            "AND NOT EXISTS (SELECT 1 FROM reminder_items ri WHERE ri.reminder_id=reminders.id) "
            "AND EXISTS (SELECT 1 FROM schedule_items WHERE id='move-task' AND version=2 "
            "AND assignee_id='new-owner' AND status='transferred')"
        )
        self.assertEqual(
            self.db.execute("SELECT status FROM reminders WHERE id='old-bundle'").fetchone()[0],
            "pending",
        )
        self.assertEqual(
            self.db.execute("SELECT COUNT(*) FROM reminder_items WHERE reminder_id='old-bundle'").fetchone()[0],
            1,
        )

        # The new responsible person gets the transferred task in their daily bundle.
        self.db.execute(
            "INSERT INTO reminders(id,user_id,reminder_type,scheduled_at,status,bundle_date) VALUES(?,?,?,?,?,?)",
            ("new-bundle", "new-owner", "ad_day", "2026-12-10T06:00:00.000Z", "pending", "2026-12-10"),
        )
        self.db.execute(
            "INSERT INTO reminder_items(reminder_id,schedule_item_id) VALUES('new-bundle','move-task')"
        )
        self.assertEqual(
            self.db.execute("SELECT schedule_item_id FROM reminder_items WHERE reminder_id='new-bundle'").fetchone()[0],
            "move-task",
        )

        # When the last old task is transferred, the old person's bundle closes.
        self.db.execute(
            "UPDATE schedule_items SET assignee_id='new-owner',status='transferred',version=version+1 "
            "WHERE id='stay-task' AND version=1"
        )
        self.db.execute(
            "DELETE FROM reminder_items WHERE schedule_item_id='stay-task' "
            "AND EXISTS (SELECT 1 FROM schedule_items WHERE id='stay-task' AND version=2 "
            "AND assignee_id='new-owner' AND status='transferred')"
        )
        self.db.execute(
            "UPDATE reminders SET status='cancelled' WHERE bundle_date IS NOT NULL "
            "AND status IN ('pending','snoozed') "
            "AND NOT EXISTS (SELECT 1 FROM reminder_items ri WHERE ri.reminder_id=reminders.id) "
            "AND EXISTS (SELECT 1 FROM schedule_items WHERE id='stay-task' AND version=2 "
            "AND assignee_id='new-owner' AND status='transferred')"
        )
        self.db.execute(
            "INSERT INTO reminder_items(reminder_id,schedule_item_id) VALUES('new-bundle','stay-task')"
        )
        self.assertEqual(
            self.db.execute("SELECT status FROM reminders WHERE id='old-bundle'").fetchone()[0],
            "cancelled",
        )
        self.assertEqual(
            self.db.execute("SELECT COUNT(*) FROM reminder_items WHERE reminder_id='new-bundle'").fetchone()[0],
            2,
        )

    def test_dismissed_reminder_does_not_change_advertising_task_status(self):
        self.apply_all_migrations()
        self.db.execute(
            "INSERT INTO users(id,username,display_name,password_hash,password_salt) VALUES(?,?,?,?,?)",
            ("dismiss-user", "dismiss-user", "Dismiss", "hash", "salt"),
        )
        self.db.execute(
            "INSERT INTO schedule_items(id,scheduled_date,placement,project_id,material_type,status,assignee_id) VALUES(?,?,?,?,?,?,?)",
            ("dismiss-task", "2026-12-10", "story", "matsuo-agency", "banner", "assigned", "dismiss-user"),
        )
        self.db.execute(
            "INSERT INTO reminders(id,user_id,reminder_type,scheduled_at,status,bundle_date) VALUES(?,?,?,?,?,?)",
            ("dismiss-reminder", "dismiss-user", "ad_day", "2026-12-10T06:00:00.000Z", "pending", "2026-12-10"),
        )
        self.db.execute("UPDATE reminders SET status='dismissed' WHERE id='dismiss-reminder'")
        self.assertEqual(
            self.db.execute("SELECT status FROM reminders WHERE id='dismiss-reminder'").fetchone()[0],
            "dismissed",
        )
        self.assertEqual(
            self.db.execute("SELECT status FROM schedule_items WHERE id='dismiss-task'").fetchone()[0],
            "assigned",
        )

    def test_login_throttle_blocks_after_five_failed_attempts(self):
        self.db.executescript(MIGRATION_0003.read_text(encoding="utf-8"))
        key = "test-hmac-bucket"
        for attempt in range(5):
            self.db.execute(RATE_LIMIT_UPSERT, (key,))
            blocked = self.db.execute("SELECT blocked_until FROM login_rate_limits WHERE bucket_key=?", (key,)).fetchone()[0]
            self.assertIsNone(blocked, "First five attempts should be evaluated without a lockout")
        self.db.execute(RATE_LIMIT_UPSERT, (key,))
        blocked = self.db.execute("SELECT blocked_until FROM login_rate_limits WHERE bucket_key=?", (key,)).fetchone()[0]
        self.assertIsNotNone(blocked, "Sixth attempt should start a 15-minute lockout")

    def test_bootstrap_sql_creates_exactly_one_complete_owner(self):
        def run_bootstrap(user_id):
            self.db.execute("BEGIN")
            self.db.execute(
                "INSERT INTO users(id,username,display_name,password_hash,password_salt,password_iterations) "
                "SELECT ?,?,?,?,?,? WHERE NOT EXISTS (SELECT 1 FROM users)",
                (user_id, "owner-" + user_id, "Owner", "hash", "salt", 310000),
            )
            self.db.execute(
                "INSERT INTO user_roles(user_id,role_id) SELECT ?, 'owner' WHERE EXISTS (SELECT 1 FROM users WHERE id=?)",
                (user_id, user_id),
            )
            self.db.execute(
                "INSERT INTO audit_log(id,actor_user_id,action,entity_type,entity_id,details_json) "
                "SELECT ?,?,'owner.bootstrap','user',?,'{}' WHERE EXISTS "
                "(SELECT 1 FROM user_roles WHERE user_id=? AND role_id='owner')",
                ("audit-" + user_id, user_id, user_id, user_id),
            )
            self.db.commit()
        run_bootstrap("owner-a")
        run_bootstrap("owner-b")
        self.assertEqual(self.db.execute("SELECT COUNT(*) FROM users").fetchone()[0], 1)
        self.assertEqual(self.db.execute("SELECT COUNT(*) FROM user_roles WHERE role_id='owner'").fetchone()[0], 1)
        self.assertEqual(self.db.execute("SELECT COUNT(*) FROM audit_log WHERE action='owner.bootstrap'").fetchone()[0], 1)

    def test_task_transfer_updates_assignment_and_writes_all_history(self):
        self.db.executescript(MIGRATION_0002.read_text(encoding="utf-8"))
        self.db.execute(
            "INSERT INTO users(id,username,display_name,password_hash,password_salt) VALUES(?,?,?,?,?)",
            ("user-from", "from-user", "From", "hash", "salt"),
        )
        self.db.execute(
            "INSERT INTO users(id,username,display_name,password_hash,password_salt) VALUES(?,?,?,?,?)",
            ("user-to", "to-user", "To", "hash", "salt"),
        )
        self.db.execute(
            "INSERT INTO schedule_items(id,scheduled_date,placement,project_id,material_type,assignee_id,status,version) "
            "VALUES(?,?,?,?,?,?,?,1)",
            ("slot-transfer", "2026-12-04", "story", "matsuo-agency", "banner", "user-from", "in_progress"),
        )
        self.db.commit()
        self.db.execute("BEGIN")
        self.db.execute(
            "UPDATE schedule_items SET original_assignee_id=COALESCE(original_assignee_id,assignee_id),"
            "assignee_id=?,status='transferred',assignment_locked=1,version=version+1 WHERE id=? AND version=?",
            ("user-to", "slot-transfer", 1),
        )
        self.db.execute(
            "INSERT INTO transfers(id,schedule_item_id,from_user_id,to_user_id,transferred_by,reason) "
            "SELECT ?,?,?,?,?,? WHERE changes()=1",
            ("transfer-1", "slot-transfer", "user-from", "user-to", "user-from", "handoff"),
        )
        self.db.execute(
            "INSERT INTO task_status_history(id,schedule_item_id,old_status,new_status,changed_by,note) "
            "SELECT ?,?,?,'transferred',?,? WHERE changes()=1",
            ("status-1", "slot-transfer", "in_progress", "user-from", "handoff"),
        )
        self.db.execute(
            "INSERT INTO schedule_item_history(id,schedule_item_id,actor_user_id,change_type,reason) "
            "SELECT ?,?,?,'transfer',? WHERE changes()=1",
            ("history-transfer-1", "slot-transfer", "user-from", "handoff"),
        )
        self.db.commit()
        item = self.db.execute("SELECT assignee_id,status,assignment_locked,version FROM schedule_items WHERE id='slot-transfer'").fetchone()
        self.assertEqual(item, ("user-to", "transferred", 1, 2))
        self.assertEqual(self.db.execute("SELECT COUNT(*) FROM transfers").fetchone()[0], 1)
        self.assertEqual(self.db.execute("SELECT COUNT(*) FROM task_status_history").fetchone()[0], 1)
        self.assertEqual(self.db.execute("SELECT COUNT(*) FROM schedule_item_history").fetchone()[0], 1)

    def test_schedule_history_is_written_only_when_optimistic_update_succeeds(self):
        self.db.executescript(MIGRATION_0002.read_text(encoding="utf-8"))
        self.db.execute(
            "INSERT INTO schedule_items(id,scheduled_date,placement,project_id,material_type,version) VALUES(?,?,?,?,?,1)",
            ("slot-a", "2026-12-04", "story", "matsuo-agency", "banner"),
        )
        update_sql = "UPDATE schedule_items SET assignment_locked=1,version=version+1 WHERE id=? AND version=?"
        history_sql = "INSERT INTO schedule_item_history(id,schedule_item_id,change_type) SELECT ?,?,'manual_update' WHERE changes()=1"
        self.db.execute(update_sql, ("slot-a", 1))
        self.db.execute(history_sql, ("history-1", "slot-a"))
        self.assertEqual(self.db.execute("SELECT COUNT(*) FROM schedule_item_history").fetchone()[0], 1)
        self.db.execute(update_sql, ("slot-a", 1))  # stale expectedVersion
        self.db.execute(history_sql, ("history-stale", "slot-a"))
        self.assertEqual(self.db.execute("SELECT version FROM schedule_items WHERE id='slot-a'").fetchone()[0], 2)
        self.assertEqual(self.db.execute("SELECT COUNT(*) FROM schedule_item_history").fetchone()[0], 1)

    def test_login_throttle_keeps_lockout_and_cleans_up_by_age(self):
        self.db.executescript(MIGRATION_0003.read_text(encoding="utf-8"))
        key = "test-hmac-bucket"
        for _ in range(6):
            self.db.execute(RATE_LIMIT_UPSERT, (key,))
        before = self.db.execute("SELECT blocked_until FROM login_rate_limits WHERE bucket_key=?", (key,)).fetchone()[0]
        self.db.execute(RATE_LIMIT_UPSERT, (key,))
        after = self.db.execute("SELECT blocked_until FROM login_rate_limits WHERE bucket_key=?", (key,)).fetchone()[0]
        self.assertEqual(before, after)
        self.db.execute("UPDATE login_rate_limits SET updated_at='2000-01-01T00:00:00.000Z' WHERE bucket_key=?", (key,))
        self.db.execute("DELETE FROM login_rate_limits WHERE updated_at < strftime('%Y-%m-%dT%H:%M:%fZ','now','-30 days')")
        self.assertEqual(self.db.execute("SELECT COUNT(*) FROM login_rate_limits").fetchone()[0], 0)

if __name__ == "__main__":
    unittest.main()
, block.group(1), re.M)
        self.assertGreaterEqual(len(queries), 15)
        for sql in queries:
            with self.subTest(sql=sql[:80]):
                self.db.execute(sql + " LIMIT 1").fetchall()

    def test_workday_mailing_marker_migration_creates_server_table(self):
        self.apply_all_migrations()
        columns = {row[1] for row in self.db.execute("PRAGMA table_info(workday_mailing_marks)")}
        self.assertIn("work_date", columns)
        self.assertIn("marked_by", columns)
        self.assertIn("marked_at", columns)

    def test_schedule_slot_order_migration_adds_indexed_order_column(self):
        self.apply_all_migrations()
        columns = {row[1] for row in self.db.execute("PRAGMA table_info(schedule_items)")}
        self.assertIn("slot_order", columns)
        indexes = {row[1] for row in self.db.execute("PRAGMA index_list(schedule_items)")}
        self.assertIn("idx_schedule_items_date_placement_order", indexes)

    def test_telegram_link_migration_adds_one_time_token_table(self):
        self.apply_all_migrations()
        columns = {row[1] for row in self.db.execute("PRAGMA table_info(telegram_link_tokens)")}
        self.assertIn("token_hash", columns)
        self.assertIn("expires_at", columns)
        self.assertIn("used_at", columns)

    def test_material_date_migration_adds_indexed_date_column(self):
        self.apply_all_migrations()
        columns = {row[1] for row in self.db.execute("PRAGMA table_info(materials)")}
        self.assertIn("scheduled_date", columns)
        indexes = {row[1] for row in self.db.execute("PRAGMA index_list(materials)")}
        self.assertIn("idx_materials_scheduled_date", indexes)

    def test_base_schema_and_seed_data(self):
        tables = {row[0] for row in self.db.execute("SELECT name FROM sqlite_master WHERE type='table'")}
        self.assertEqual(len(tables), 25)
        self.assertEqual(self.db.execute("SELECT COUNT(*) FROM projects").fetchone()[0], 4)

    def test_all_migrations_on_full_base_schema(self):
        self.apply_all_migrations()
        tables = {row[0] for row in self.db.execute("SELECT name FROM sqlite_master WHERE type='table'")}
        for name in ("workday_closures", "workday_closure_events", "file_uploads", "schedule_item_history", "login_rate_limits", "user_reminder_preferences", "reminder_items"):
            self.assertIn(name, tables)
        self.assertEqual(self.db.execute("PRAGMA foreign_key_check").fetchall(), [])

    def test_migration_foreign_key_targets_exist(self):
        self.apply_all_migrations()
        expected = {"users", "files", "schedule_items", "workday_closures"}
        actual = {
            row[2]
            for table in ("workday_closures", "workday_closure_events", "file_uploads", "schedule_item_history")
            for row in self.db.execute("PRAGMA foreign_key_list(" + table + ")")
        }
        self.assertTrue(expected.issubset(actual))

    def test_reminder_preference_time_rejects_out_of_range_hours(self):
        self.apply_all_migrations()
        self.db.execute(
            "INSERT INTO users(id,username,display_name,password_hash,password_salt) VALUES(?,?,?,?,?)",
            ("clock-user", "clock-user", "Clock User", "hash", "salt"),
        )
        for invalid in ("24:00", "29:59", "12:60", "9:00", "ab:cd"):
            with self.subTest(value=invalid):
                with self.assertRaises(sqlite3.IntegrityError):
                    self.db.execute(
                        "INSERT INTO user_reminder_preferences(user_id,reminder_time) VALUES(?,?)",
                        ("clock-user", invalid),
                    )
        self.db.execute(
            "INSERT INTO user_reminder_preferences(user_id,reminder_time) VALUES(?,?)",
            ("clock-user", "23:59"),
        )

    def test_reminder_preferences_and_snooze_are_persisted(self):
        self.apply_all_migrations()
        self.db.execute(
            "INSERT INTO users(id,username,display_name,password_hash,password_salt) VALUES(?,?,?,?,?)",
            ("reminder-user", "reminder-user", "Reminder User", "hash", "salt"),
        )
        self.db.execute(
            "INSERT INTO user_reminder_preferences(user_id,reminder_time,timezone,enabled) VALUES(?,?,?,1)",
            ("reminder-user", "19:45", "Europe/Moscow"),
        )
        self.db.execute(
            "INSERT INTO reminders(id,user_id,reminder_type,scheduled_at,status,bundle_date) VALUES(?,?,?,?,?,?)",
            ("reminder-1", "reminder-user", "ad_day", "2026-12-05T06:00:00.000Z", "pending", "2026-12-05"),
        )
        self.db.execute(
            "UPDATE reminders SET scheduled_at=?,status='pending' WHERE id=?",
            ("2026-12-05T16:15:00.000Z", "reminder-1"),
        )
        self.db.execute(
            "INSERT INTO reminder_snoozes(id,reminder_id,user_id,snooze_until) VALUES(?,?,?,?)",
            ("snooze-1", "reminder-1", "reminder-user", "2026-12-05T16:15:00.000Z"),
        )
        pref = self.db.execute(
            "SELECT reminder_time,timezone,enabled FROM user_reminder_preferences WHERE user_id=?",
            ("reminder-user",),
        ).fetchone()
        self.assertEqual(pref, ("19:45", "Europe/Moscow", 1))
        self.assertEqual(
            self.db.execute("SELECT COUNT(*) FROM reminder_snoozes WHERE reminder_id='reminder-1'").fetchone()[0],
            1,
        )

    def test_daily_reminder_bundle_links_multiple_tasks_and_prevents_duplicates(self):
        self.apply_all_migrations()
        self.db.execute(
            "INSERT INTO users(id,username,display_name,password_hash,password_salt) VALUES(?,?,?,?,?)",
            ("bundle-user", "bundle-user", "Bundle User", "hash", "salt"),
        )
        self.db.execute(
            "INSERT INTO schedule_items(id,scheduled_date,placement,project_id,material_type,status,assignee_id) VALUES(?,?,?,?,?,?,?)",
            ("bundle-task-1", "2026-12-10", "story", "matsuo-agency", "banner", "assigned", "bundle-user"),
        )
        self.db.execute(
            "INSERT INTO schedule_items(id,scheduled_date,placement,project_id,material_type,status,assignee_id) VALUES(?,?,?,?,?,?,?)",
            ("bundle-task-2", "2026-12-10", "feed", "matsuo-dispatch", "photo", "assigned", "bundle-user"),
        )
        self.db.execute(
            "INSERT INTO reminders(id,user_id,reminder_type,scheduled_at,status,bundle_date) VALUES(?,?,?,?,?,?)",
            ("bundle-reminder", "bundle-user", "ad_day", "2026-12-10T06:00:00.000Z", "pending", "2026-12-10"),
        )
        self.db.executemany(
            "INSERT INTO reminder_items(reminder_id,schedule_item_id) VALUES(?,?)",
            [("bundle-reminder", "bundle-task-1"), ("bundle-reminder", "bundle-task-2")],
        )
        self.assertEqual(
            self.db.execute("SELECT COUNT(*) FROM reminder_items WHERE reminder_id='bundle-reminder'").fetchone()[0],
            2,
        )
        with self.assertRaises(sqlite3.IntegrityError):
            self.db.execute(
                "INSERT INTO reminders(id,user_id,reminder_type,scheduled_at,status,bundle_date) VALUES(?,?,?,?,?,?)",
                ("bundle-reminder-duplicate", "bundle-user", "ad_day", "2026-12-10T06:00:00.000Z", "pending", "2026-12-10"),
            )

    def test_manual_assignee_change_cancels_old_reminder_atomically(self):
        self.apply_all_migrations()
        self.db.executemany(
            "INSERT INTO users(id,username,display_name,password_hash,password_salt) VALUES(?,?,?,?,?)",
            [("assignee-a", "assignee-a", "A", "hash", "salt"), ("assignee-b", "assignee-b", "B", "hash", "salt")],
        )
        self.db.execute(
            "INSERT INTO schedule_items(id,scheduled_date,placement,project_id,material_type,status,assignee_id,version) VALUES(?,?,?,?,?,?,?,1)",
            ("assign-task", "2026-12-10", "story", "matsuo-agency", "banner", "assigned", "assignee-a"),
        )
        self.db.execute(
            "INSERT INTO reminders(id,user_id,reminder_type,scheduled_at,status,bundle_date) VALUES(?,?,?,?,?,?)",
            ("assign-reminder", "assignee-a", "ad_day", "2026-12-10T06:00:00.000Z", "pending", "2026-12-10"),
        )
        self.db.execute("INSERT INTO reminder_items(reminder_id,schedule_item_id) VALUES('assign-reminder','assign-task')")
        self.db.execute(
            "UPDATE schedule_items SET assignee_id='assignee-b',version=version+1 WHERE id='assign-task' AND version=1"
        )
        self.db.execute(
            "UPDATE reminders SET status='cancelled' WHERE schedule_item_id='assign-task' AND status IN ('pending','snoozed') AND EXISTS (SELECT 1 FROM schedule_items WHERE id='assign-task' AND version=2 AND assignee_id='assignee-b')"
        )
        self.db.execute(
            "DELETE FROM reminder_items WHERE schedule_item_id='assign-task' AND EXISTS (SELECT 1 FROM schedule_items WHERE id='assign-task' AND version=2 AND assignee_id='assignee-b')"
        )
        self.db.execute(
            "UPDATE reminders SET status='cancelled' WHERE bundle_date IS NOT NULL AND status IN ('pending','snoozed') AND NOT EXISTS (SELECT 1 FROM reminder_items ri WHERE ri.reminder_id=reminders.id) AND EXISTS (SELECT 1 FROM schedule_items WHERE id='assign-task' AND version=2 AND assignee_id='assignee-b')"
        )
        self.assertEqual(self.db.execute("SELECT status FROM reminders WHERE id='assign-reminder'").fetchone()[0], "cancelled")
        self.assertEqual(self.db.execute("SELECT COUNT(*) FROM reminder_items WHERE schedule_item_id='assign-task'").fetchone()[0], 0)
        self.assertEqual(self.db.execute("SELECT assignee_id FROM schedule_items WHERE id='assign-task'").fetchone()[0], "assignee-b")

    def test_published_task_closes_its_grouped_reminder(self):
        self.apply_all_migrations()
        self.db.execute(
            "INSERT INTO users(id,username,display_name,password_hash,password_salt) VALUES(?,?,?,?,?)",
            ("publish-user", "publish-user", "Publish", "hash", "salt"),
        )
        self.db.execute(
            "INSERT INTO schedule_items(id,scheduled_date,placement,project_id,material_type,status,assignee_id,version) VALUES(?,?,?,?,?,?,?,1)",
            ("publish-task", "2026-12-10", "feed", "matsuo-agency", "photo", "assigned", "publish-user"),
        )
        self.db.execute(
            "INSERT INTO reminders(id,user_id,reminder_type,scheduled_at,status,bundle_date) VALUES(?,?,?,?,?,?)",
            ("publish-reminder", "publish-user", "ad_day", "2026-12-10T06:00:00.000Z", "pending", "2026-12-10"),
        )
        self.db.execute("INSERT INTO reminder_items(reminder_id,schedule_item_id) VALUES('publish-reminder','publish-task')")
        self.db.execute(
            "UPDATE schedule_items SET status='published',manually_confirmed=1,version=version+1 WHERE id='publish-task' AND version=1"
        )
        self.db.execute(
            "UPDATE reminders SET status='cancelled' WHERE schedule_item_id='publish-task' AND status IN ('pending','snoozed') AND EXISTS (SELECT 1 FROM schedule_items WHERE id='publish-task' AND version=2 AND status IN ('published','cancelled'))"
        )
        self.db.execute(
            "DELETE FROM reminder_items WHERE schedule_item_id='publish-task' AND EXISTS (SELECT 1 FROM schedule_items WHERE id='publish-task' AND version=2 AND status IN ('published','cancelled'))"
        )
        self.db.execute(
            "UPDATE reminders SET status='cancelled' WHERE bundle_date IS NOT NULL AND status IN ('pending','snoozed') AND NOT EXISTS (SELECT 1 FROM reminder_items ri WHERE ri.reminder_id=reminders.id) AND EXISTS (SELECT 1 FROM schedule_items WHERE id='publish-task' AND version=2 AND status IN ('published','cancelled'))"
        )
        self.assertEqual(self.db.execute("SELECT status FROM reminders WHERE id='publish-reminder'").fetchone()[0], "cancelled")
        self.assertEqual(self.db.execute("SELECT status FROM schedule_items WHERE id='publish-task'").fetchone()[0], "published")

    def test_grouped_reminder_survives_partial_transfer_and_closes_when_empty(self):
        self.apply_all_migrations()
        self.db.executemany(
            "INSERT INTO users(id,username,display_name,password_hash,password_salt) VALUES(?,?,?,?,?)",
            [
                ("old-owner", "old-owner", "Old", "hash", "salt"),
                ("new-owner", "new-owner", "New", "hash", "salt"),
            ],
        )
        self.db.executemany(
            "INSERT INTO schedule_items(id,scheduled_date,placement,project_id,material_type,status,assignee_id,version) VALUES(?,?,?,?,?,?,?,1)",
            [
                ("move-task", "2026-12-10", "story", "matsuo-agency", "banner", "assigned", "old-owner"),
                ("stay-task", "2026-12-10", "feed", "matsuo-dispatch", "photo", "assigned", "old-owner"),
            ],
        )
        self.db.execute(
            "INSERT INTO reminders(id,user_id,reminder_type,scheduled_at,status,bundle_date) VALUES(?,?,?,?,?,?)",
            ("old-bundle", "old-owner", "ad_day", "2026-12-10T06:00:00.000Z", "pending", "2026-12-10"),
        )
        self.db.executemany(
            "INSERT INTO reminder_items(reminder_id,schedule_item_id) VALUES(?,?)",
            [("old-bundle", "move-task"), ("old-bundle", "stay-task")],
        )

        # Transfer the first task: the old bundle must retain its other task.
        self.db.execute(
            "UPDATE schedule_items SET assignee_id='new-owner',status='transferred',version=version+1 "
            "WHERE id='move-task' AND version=1"
        )
        self.db.execute(
            "DELETE FROM reminder_items WHERE schedule_item_id='move-task' "
            "AND EXISTS (SELECT 1 FROM schedule_items WHERE id='move-task' AND version=2 "
            "AND assignee_id='new-owner' AND status='transferred')"
        )
        self.db.execute(
            "UPDATE reminders SET status='cancelled' WHERE bundle_date IS NOT NULL "
            "AND status IN ('pending','snoozed') "
            "AND NOT EXISTS (SELECT 1 FROM reminder_items ri WHERE ri.reminder_id=reminders.id) "
            "AND EXISTS (SELECT 1 FROM schedule_items WHERE id='move-task' AND version=2 "
            "AND assignee_id='new-owner' AND status='transferred')"
        )
        self.assertEqual(
            self.db.execute("SELECT status FROM reminders WHERE id='old-bundle'").fetchone()[0],
            "pending",
        )
        self.assertEqual(
            self.db.execute("SELECT COUNT(*) FROM reminder_items WHERE reminder_id='old-bundle'").fetchone()[0],
            1,
        )

        # The new responsible person gets the transferred task in their daily bundle.
        self.db.execute(
            "INSERT INTO reminders(id,user_id,reminder_type,scheduled_at,status,bundle_date) VALUES(?,?,?,?,?,?)",
            ("new-bundle", "new-owner", "ad_day", "2026-12-10T06:00:00.000Z", "pending", "2026-12-10"),
        )
        self.db.execute(
            "INSERT INTO reminder_items(reminder_id,schedule_item_id) VALUES('new-bundle','move-task')"
        )
        self.assertEqual(
            self.db.execute("SELECT schedule_item_id FROM reminder_items WHERE reminder_id='new-bundle'").fetchone()[0],
            "move-task",
        )

        # When the last old task is transferred, the old person's bundle closes.
        self.db.execute(
            "UPDATE schedule_items SET assignee_id='new-owner',status='transferred',version=version+1 "
            "WHERE id='stay-task' AND version=1"
        )
        self.db.execute(
            "DELETE FROM reminder_items WHERE schedule_item_id='stay-task' "
            "AND EXISTS (SELECT 1 FROM schedule_items WHERE id='stay-task' AND version=2 "
            "AND assignee_id='new-owner' AND status='transferred')"
        )
        self.db.execute(
            "UPDATE reminders SET status='cancelled' WHERE bundle_date IS NOT NULL "
            "AND status IN ('pending','snoozed') "
            "AND NOT EXISTS (SELECT 1 FROM reminder_items ri WHERE ri.reminder_id=reminders.id) "
            "AND EXISTS (SELECT 1 FROM schedule_items WHERE id='stay-task' AND version=2 "
            "AND assignee_id='new-owner' AND status='transferred')"
        )
        self.db.execute(
            "INSERT INTO reminder_items(reminder_id,schedule_item_id) VALUES('new-bundle','stay-task')"
        )
        self.assertEqual(
            self.db.execute("SELECT status FROM reminders WHERE id='old-bundle'").fetchone()[0],
            "cancelled",
        )
        self.assertEqual(
            self.db.execute("SELECT COUNT(*) FROM reminder_items WHERE reminder_id='new-bundle'").fetchone()[0],
            2,
        )

    def test_dismissed_reminder_does_not_change_advertising_task_status(self):
        self.apply_all_migrations()
        self.db.execute(
            "INSERT INTO users(id,username,display_name,password_hash,password_salt) VALUES(?,?,?,?,?)",
            ("dismiss-user", "dismiss-user", "Dismiss", "hash", "salt"),
        )
        self.db.execute(
            "INSERT INTO schedule_items(id,scheduled_date,placement,project_id,material_type,status,assignee_id) VALUES(?,?,?,?,?,?,?)",
            ("dismiss-task", "2026-12-10", "story", "matsuo-agency", "banner", "assigned", "dismiss-user"),
        )
        self.db.execute(
            "INSERT INTO reminders(id,user_id,reminder_type,scheduled_at,status,bundle_date) VALUES(?,?,?,?,?,?)",
            ("dismiss-reminder", "dismiss-user", "ad_day", "2026-12-10T06:00:00.000Z", "pending", "2026-12-10"),
        )
        self.db.execute("UPDATE reminders SET status='dismissed' WHERE id='dismiss-reminder'")
        self.assertEqual(
            self.db.execute("SELECT status FROM reminders WHERE id='dismiss-reminder'").fetchone()[0],
            "dismissed",
        )
        self.assertEqual(
            self.db.execute("SELECT status FROM schedule_items WHERE id='dismiss-task'").fetchone()[0],
            "assigned",
        )

    def test_login_throttle_blocks_after_five_failed_attempts(self):
        self.db.executescript(MIGRATION_0003.read_text(encoding="utf-8"))
        key = "test-hmac-bucket"
        for attempt in range(5):
            self.db.execute(RATE_LIMIT_UPSERT, (key,))
            blocked = self.db.execute("SELECT blocked_until FROM login_rate_limits WHERE bucket_key=?", (key,)).fetchone()[0]
            self.assertIsNone(blocked, "First five attempts should be evaluated without a lockout")
        self.db.execute(RATE_LIMIT_UPSERT, (key,))
        blocked = self.db.execute("SELECT blocked_until FROM login_rate_limits WHERE bucket_key=?", (key,)).fetchone()[0]
        self.assertIsNotNone(blocked, "Sixth attempt should start a 15-minute lockout")

    def test_bootstrap_sql_creates_exactly_one_complete_owner(self):
        def run_bootstrap(user_id):
            self.db.execute("BEGIN")
            self.db.execute(
                "INSERT INTO users(id,username,display_name,password_hash,password_salt,password_iterations) "
                "SELECT ?,?,?,?,?,? WHERE NOT EXISTS (SELECT 1 FROM users)",
                (user_id, "owner-" + user_id, "Owner", "hash", "salt", 310000),
            )
            self.db.execute(
                "INSERT INTO user_roles(user_id,role_id) SELECT ?, 'owner' WHERE EXISTS (SELECT 1 FROM users WHERE id=?)",
                (user_id, user_id),
            )
            self.db.execute(
                "INSERT INTO audit_log(id,actor_user_id,action,entity_type,entity_id,details_json) "
                "SELECT ?,?,'owner.bootstrap','user',?,'{}' WHERE EXISTS "
                "(SELECT 1 FROM user_roles WHERE user_id=? AND role_id='owner')",
                ("audit-" + user_id, user_id, user_id, user_id),
            )
            self.db.commit()
        run_bootstrap("owner-a")
        run_bootstrap("owner-b")
        self.assertEqual(self.db.execute("SELECT COUNT(*) FROM users").fetchone()[0], 1)
        self.assertEqual(self.db.execute("SELECT COUNT(*) FROM user_roles WHERE role_id='owner'").fetchone()[0], 1)
        self.assertEqual(self.db.execute("SELECT COUNT(*) FROM audit_log WHERE action='owner.bootstrap'").fetchone()[0], 1)

    def test_task_transfer_updates_assignment_and_writes_all_history(self):
        self.db.executescript(MIGRATION_0002.read_text(encoding="utf-8"))
        self.db.execute(
            "INSERT INTO users(id,username,display_name,password_hash,password_salt) VALUES(?,?,?,?,?)",
            ("user-from", "from-user", "From", "hash", "salt"),
        )
        self.db.execute(
            "INSERT INTO users(id,username,display_name,password_hash,password_salt) VALUES(?,?,?,?,?)",
            ("user-to", "to-user", "To", "hash", "salt"),
        )
        self.db.execute(
            "INSERT INTO schedule_items(id,scheduled_date,placement,project_id,material_type,assignee_id,status,version) "
            "VALUES(?,?,?,?,?,?,?,1)",
            ("slot-transfer", "2026-12-04", "story", "matsuo-agency", "banner", "user-from", "in_progress"),
        )
        self.db.commit()
        self.db.execute("BEGIN")
        self.db.execute(
            "UPDATE schedule_items SET original_assignee_id=COALESCE(original_assignee_id,assignee_id),"
            "assignee_id=?,status='transferred',assignment_locked=1,version=version+1 WHERE id=? AND version=?",
            ("user-to", "slot-transfer", 1),
        )
        self.db.execute(
            "INSERT INTO transfers(id,schedule_item_id,from_user_id,to_user_id,transferred_by,reason) "
            "SELECT ?,?,?,?,?,? WHERE changes()=1",
            ("transfer-1", "slot-transfer", "user-from", "user-to", "user-from", "handoff"),
        )
        self.db.execute(
            "INSERT INTO task_status_history(id,schedule_item_id,old_status,new_status,changed_by,note) "
            "SELECT ?,?,?,'transferred',?,? WHERE changes()=1",
            ("status-1", "slot-transfer", "in_progress", "user-from", "handoff"),
        )
        self.db.execute(
            "INSERT INTO schedule_item_history(id,schedule_item_id,actor_user_id,change_type,reason) "
            "SELECT ?,?,?,'transfer',? WHERE changes()=1",
            ("history-transfer-1", "slot-transfer", "user-from", "handoff"),
        )
        self.db.commit()
        item = self.db.execute("SELECT assignee_id,status,assignment_locked,version FROM schedule_items WHERE id='slot-transfer'").fetchone()
        self.assertEqual(item, ("user-to", "transferred", 1, 2))
        self.assertEqual(self.db.execute("SELECT COUNT(*) FROM transfers").fetchone()[0], 1)
        self.assertEqual(self.db.execute("SELECT COUNT(*) FROM task_status_history").fetchone()[0], 1)
        self.assertEqual(self.db.execute("SELECT COUNT(*) FROM schedule_item_history").fetchone()[0], 1)

    def test_schedule_history_is_written_only_when_optimistic_update_succeeds(self):
        self.db.executescript(MIGRATION_0002.read_text(encoding="utf-8"))
        self.db.execute(
            "INSERT INTO schedule_items(id,scheduled_date,placement,project_id,material_type,version) VALUES(?,?,?,?,?,1)",
            ("slot-a", "2026-12-04", "story", "matsuo-agency", "banner"),
        )
        update_sql = "UPDATE schedule_items SET assignment_locked=1,version=version+1 WHERE id=? AND version=?"
        history_sql = "INSERT INTO schedule_item_history(id,schedule_item_id,change_type) SELECT ?,?,'manual_update' WHERE changes()=1"
        self.db.execute(update_sql, ("slot-a", 1))
        self.db.execute(history_sql, ("history-1", "slot-a"))
        self.assertEqual(self.db.execute("SELECT COUNT(*) FROM schedule_item_history").fetchone()[0], 1)
        self.db.execute(update_sql, ("slot-a", 1))  # stale expectedVersion
        self.db.execute(history_sql, ("history-stale", "slot-a"))
        self.assertEqual(self.db.execute("SELECT version FROM schedule_items WHERE id='slot-a'").fetchone()[0], 2)
        self.assertEqual(self.db.execute("SELECT COUNT(*) FROM schedule_item_history").fetchone()[0], 1)

    def test_login_throttle_keeps_lockout_and_cleans_up_by_age(self):
        self.db.executescript(MIGRATION_0003.read_text(encoding="utf-8"))
        key = "test-hmac-bucket"
        for _ in range(6):
            self.db.execute(RATE_LIMIT_UPSERT, (key,))
        before = self.db.execute("SELECT blocked_until FROM login_rate_limits WHERE bucket_key=?", (key,)).fetchone()[0]
        self.db.execute(RATE_LIMIT_UPSERT, (key,))
        after = self.db.execute("SELECT blocked_until FROM login_rate_limits WHERE bucket_key=?", (key,)).fetchone()[0]
        self.assertEqual(before, after)
        self.db.execute("UPDATE login_rate_limits SET updated_at='2000-01-01T00:00:00.000Z' WHERE bucket_key=?", (key,))
        self.db.execute("DELETE FROM login_rate_limits WHERE updated_at < strftime('%Y-%m-%dT%H:%M:%fZ','now','-30 days')")
        self.assertEqual(self.db.execute("SELECT COUNT(*) FROM login_rate_limits").fetchone()[0], 0)

if __name__ == "__main__":
    unittest.main()
