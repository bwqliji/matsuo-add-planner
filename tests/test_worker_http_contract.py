from pathlib import Path
import re
import unittest

ROOT = Path(__file__).resolve().parents[1]
WORKER = ROOT / "backend" / "src" / "worker.js"


class WorkerHttpContractTests(unittest.TestCase):
    def test_cors_allows_every_api_method_used_by_worker(self):
        source = WORKER.read_text(encoding="utf-8")
        match = re.search(r'"access-control-allow-methods"\\s*:\\s*"([^"]+)"', source)
        self.assertIsNotNone(match, "CORS allow-methods header must be defined")
        methods = set(match.group(1).split(", "))
        for method in ("GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"):
            with self.subTest(method=method):
                self.assertIn(method, methods)

    def test_reminder_settings_endpoint_uses_put(self):
        source = WORKER.read_text(encoding="utf-8")
        self.assertRegex(source, r'path === "/api/v1/reminder-settings/me" && method === "PUT"')
