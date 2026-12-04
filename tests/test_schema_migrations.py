from pathlib import Path
import sqlite3
import unittest

ROOT = Path(__file__).resolve().parents[1]
SCHEMA = ROOT / "backend" / "stage1-reference" / "schema.sql"
MIGRATION = ROOT / "backend" / "migrations" / "0002_workday_files_history.sql"

class SchemaMigrationTests(unittest.TestCase):
    def setUp(self):
        self.db = sqlite3.connect(":memory:")
        self.db.execute("PRAGMA foreign_keys = ON")
        self.db.executescript(SCHEMA.read_text(encoding="utf-8"))

    def tearDown(self):
        self.db.close()

    def test_base_schema_and_seed_data(self):
        tables = {
            row[0] for row in self.db.execute(
                "SELECT name FROM sqlite_master WHERE type='table'"
            )
        }
        self.assertEqual(len(tables), 25)
        projects = self.db.execute("SELECT COUNT(*) FROM projects").fetchone()[0]
        self.assertEqual(projects, 4)

    def test_migration_0002_on_full_base_schema(self):
        sql = MIGRATION.read_text(encoding="utf-8")
        self.db.executescript(sql)
        self.db.executescript(sql)  # CREATE IF NOT EXISTS must be repeatable in test DB.
        tables = {
            row[0] for row in self.db.execute(
                "SELECT name FROM sqlite_master WHERE type='table'"
            )
        }
        for name in (
            "workday_closures",
            "workday_closure_events",
            "file_uploads",
            "schedule_item_history",
        ):
            self.assertIn(name, tables)
        violations = self.db.execute("PRAGMA foreign_key_check").fetchall()
        self.assertEqual(violations, [])

    def test_migration_foreign_key_targets_exist(self):
        self.db.executescript(MIGRATION.read_text(encoding="utf-8"))
        expected = {"users", "files", "schedule_items", "workday_closures"}
        actual = {
            row[2]
            for table in (
                "workday_closures",
                "workday_closure_events",
                "file_uploads",
                "schedule_item_history",
            )
            for row in self.db.execute(f"PRAGMA foreign_key_list({table})")
        }
        self.assertTrue(expected.issubset(actual))

if __name__ == "__main__":
    unittest.main()
