from pathlib import Path
import re
import unittest

ROOT = Path(__file__).resolve().parents[1]
WORKER = ROOT / "backend" / "src" / "worker.js"


class WorkerHttpContractTests(unittest.TestCase):
    def test_cors_allows_every_api_method_used_by_worker(self):
        source = WORKER.read_text(encoding="utf-8")
        match = re.search(r'"access-control-allow-methods"\s*:\s*"([^"]+)"', source)
        self.assertIsNotNone(match, "CORS allow-methods header must be defined")
        methods = set(match.group(1).split(", "))
        for method in ("GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"):
            with self.subTest(method=method):
                self.assertIn(method, methods)

    def test_reminder_settings_endpoint_uses_put(self):
        source = WORKER.read_text(encoding="utf-8")
        self.assertRegex(source, r'path === "/api/v1/reminder-settings/me" && method === "PUT"')

    def test_worker_exposes_the_currently_implemented_core_routes(self):
        source = WORKER.read_text(encoding="utf-8")
        expected = (
            'path === "/api/health" && method === "GET"',
            'path === "/api/v1/auth/bootstrap" && method === "POST"',
            'path === "/api/v1/auth/login" && method === "POST"',
            'path === "/api/v1/auth/logout" && method === "POST"',
            'path === "/api/v1/auth/me" && method === "GET"',
            'path === "/api/v1/projects" && method === "GET"',
            'path === "/api/v1/calendar" && method === "GET"',
            'path === "/api/v1/calendar/generate" && method === "POST"',
            'path === "/api/v1/reminder-settings/me" && method === "GET"',
            'path === "/api/v1/reminder-settings/me" && method === "PUT"',
            'path === "/api/v1/reminders" && method === "GET"',
        )
        for route in expected:
            with self.subTest(route=route):
                self.assertIn(route, source)

    def test_calendar_generation_uses_the_approved_14_day_rotation(self):
        source = WORKER.read_text(encoding="utf-8")
        self.assertIn('const ROTATION_ANCHOR = "2026-12-01"', source)
        self.assertIn("const ROTATION_TEMPLATE = [", source)
        self.assertIn("function rotationDayIndex(date)", source)
        self.assertIn("((offset % ROTATION_TEMPLATE.length) + ROTATION_TEMPLATE.length) % ROTATION_TEMPLATE.length", source)
        self.assertIn("assignment_locked=1 OR locked.manually_confirmed=1", source)
        self.assertIn("INSERT OR IGNORE INTO schedule_items", source)
        self.assertNotIn('path === "/api/v1/files"', source)