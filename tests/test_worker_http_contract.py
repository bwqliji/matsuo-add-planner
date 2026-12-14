from pathlib import Path
import re
import tomllib
import unittest

ROOT = Path(__file__).resolve().parents[1]
WORKER = ROOT / "backend" / "src" / "worker.js"
FRONTEND = ROOT / "web" / "index.html"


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
            'path === "/api/v1/users/assignees" && method === "GET"',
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
        self.assertIn("slot_order", source)
        self.assertIn("ORDER BY s.scheduled_date,s.placement,s.slot_order", source)

    def test_manual_lock_protects_only_its_own_daily_slot(self):
        source = WORKER.read_text(encoding="utf-8")
        self.assertIn("locked.scheduled_date=? AND locked.slot_order=? AND (locked.assignment_locked=1 OR locked.manually_confirmed=1)", source)
        self.assertIn(".bind(id(), date, placement, slotOrder, projectId, materialType, auth.user.id, monthKey, date, slotOrder)", source)

    def test_worker_rotation_matches_the_original_frontend_template(self):
        worker = WORKER.read_text(encoding="utf-8")
        frontend = FRONTEND.read_text(encoding="utf-8")
        worker_block = re.search(r"const ROTATION_TEMPLATE = \[(.*?)\n\];", worker, re.S)
        frontend_block = re.search(r"const schedule=\[(.*?)\n\];", frontend, re.S)
        self.assertIsNotNone(worker_block)
        self.assertIsNotNone(frontend_block)
        project_ids = {"matsuo agency": "matsuo-agency", "matsuo dispatch": "matsuo-dispatch", "matsuo chat": "matsuo-chat", "matsuo kf": "matsuo-kf"}
        worker_days = []
        for line in worker_block.group(1).splitlines():
            entries = re.findall(r'\["(story|feed)","([^"]+)","([^"]+)"\]', line)
            if entries:
                worker_days.append(entries)
        frontend_days = []
        for line in frontend_block.group(1).splitlines():
            pairs = re.findall(r"\['([^']+)','([^']+)'\]", line)
            if len(pairs) != 4:
                continue
            entries = [("story", project_ids[project], kind) for project, kind in pairs[:2]]
            entries += [("feed", project_ids[project], kind) for project, kind in pairs[2:]]
            frontend_days.append(entries)
        self.assertEqual(len(worker_days), 14)
        self.assertEqual(worker_days, frontend_days)
        for day in worker_days:
            self.assertEqual(len(day), 4)
            self.assertEqual(sum(1 for item in day if item[0] == "story"), 2)
            self.assertEqual(sum(1 for item in day if item[0] == "feed"), 2)

    def test_authenticated_frontend_calendar_uses_server_rotation_and_patch(self):
        frontend = (ROOT / "web" / "index.html").read_text(encoding="utf-8")
        self.assertIn("async function loadServerCalendar()", frontend)
        self.assertIn("apiRequest('/calendar/generate'", frontend)
        self.assertIn("apiRequest('/calendar?from='", frontend)
        self.assertIn("apiRequest('/schedule-items/'+encodeURIComponent(meta.id)", frontend)
        self.assertIn("serverCalendar=next;serverSlotMeta=meta", frontend)
        self.assertIn("if(authUser)await loadServerCalendar()", frontend)
        self.assertIn("serverCalendar=null;serverSlotMeta={}", frontend)

    def test_assignment_sets_sent_status_and_publication_is_manual(self):
        source = WORKER.read_text(encoding="utf-8")
        self.assertIn('if (hasAssignee && assigneeId && current.status === "planned") nextStatus = "assigned"', source)
        self.assertIn("task_status_history(id,schedule_item_id,old_status,new_status,changed_by,note)", source)
        self.assertIn('path.match(/^\\/api\\/v1\\/schedule-items\\/([^/]+)\\/status$/)', source)
        frontend = FRONTEND.read_text(encoding="utf-8")
        self.assertIn("data-task-action=\"publish\"", frontend)
        self.assertIn("status:action==='publish'?'published':'assigned'", frontend)

    def test_frontend_does_not_clear_assignee_when_assignment_control_is_hidden(self):
        frontend = FRONTEND.read_text(encoding="utf-8")
        self.assertIn("if(!$('#planAssigneeField').hidden)patch.assigneeId=$('#planAssignee').value||null", frontend)

    def test_private_d1_media_upload_and_material_routes_are_present(self):
        source = WORKER.read_text(encoding="utf-8")
        for route in (
            'path === "/api/v1/files" && method === "POST"',
            'fileContentMatch && method === "PUT"',
            'fileContentGetMatch && method === "GET"',
            'path === "/api/v1/materials" && method === "GET"',
            'path === "/api/v1/materials" && method === "POST"',
        ):
            with self.subTest(route=route):
                self.assertIn(route, source)
        self.assertIn("storeMediaObject(env,fileId", source)
        self.assertIn("mediaReadableStream(env,fileId", source)
        self.assertIn("env.MEDIA.prepare", source)
        self.assertIn("deleteMediaObject(env", source)
        self.assertIn("expected_size_bytes", source)
        self.assertIn("cleanupExpiredUploads(env)", source)
        self.assertIn("MEDIA_DB_NOT_CONFIGURED", source)

    def test_material_api_enforces_feed_text_and_file_type(self):
        source = WORKER.read_text(encoding="utf-8")
        self.assertIn("if (body.placement === \"feed\" && !adText)", source)
        self.assertIn("FILE_FORMAT_MISMATCH", source)
        self.assertIn("m.scheduled_date AS date", source)

    def test_file_upload_checks_signature_and_uses_private_bucket(self):
        source = WORKER.read_text(encoding="utf-8")
        self.assertIn("async function matchesFileSignature(stream, contentType)", source)
        self.assertIn("FILE_SIGNATURE_MISMATCH", source)
        self.assertIn("body.size > 90 * 1024 * 1024", source)
        self.assertIn('"d1://" + fileId', source)
        self.assertIn("expired-upload-cleanup", source)

    def test_frontend_materials_use_server_upload_and_crud_when_signed_in(self):
        frontend = FRONTEND.read_text(encoding="utf-8")
        self.assertIn("async function loadServerMaterials(date)", frontend)
        self.assertIn("async function uploadServerFile(file,fileName='',fileType='')", frontend)
        self.assertIn("method:'PUT'", frontend)
        self.assertIn("apiRequest('/materials',{method:'POST'", frontend)
        self.assertIn("apiRequest('/materials/'+encodeURIComponent(old.id),{method:'PATCH'", frontend)
        self.assertIn("apiRequest('/materials/'+encodeURIComponent(editing),{method:'DELETE'", frontend)
        self.assertIn("materials.filter(m=>!m.remote)", frontend)

    def test_transfer_requires_recipient_acceptance_and_frontend_actions(self):
        source = WORKER.read_text(encoding="utf-8")
        self.assertIn('if (!can(auth.user, "calendar.manage") && !can(auth.user, "tasks.transfer"))', source)
        self.assertIn("current.assignee_id !== auth.user.id", source)
        self.assertIn("NOT_ASSIGNEE", source)
        frontend = FRONTEND.read_text(encoding="utf-8")
        self.assertIn('data-task-action="transfer"', frontend)
        self.assertIn('data-task-action="accept"', frontend)
        self.assertIn("function closeTransferModal()", frontend)
        self.assertIn("apiRequest('/schedule-items/'+encodeURIComponent(pendingTransfer.id)+'/transfer'", frontend)

    def test_user_management_api_supports_roles_permissions_and_deactivation(self):
        source = WORKER.read_text(encoding="utf-8")
        for marker in (
            'path === "/api/v1/users" && method === "GET"',
            'path === "/api/v1/users" && method === "POST"',
            'path === "/api/v1/permissions" && method === "GET"',
            'userPermissionsMatch && method === "GET"',
            'userPermissionsMatch && method === "PATCH"',
            'userRoleMatch && method === "PATCH"',
            'userMatch && method === "PATCH"',
        ):
            with self.subTest(marker=marker):
                self.assertIn(marker, source)
        self.assertIn("LAST_OWNER", source)
        self.assertIn("SELF_DEACTIVATION", source)
        self.assertIn("DELETE FROM sessions WHERE user_id=?", source)
        frontend = FRONTEND.read_text(encoding="utf-8")
        self.assertIn("async function loadUserManagement()", frontend)
        self.assertIn("async function openPermissionEditor(userId)", frontend)
        self.assertIn("data-user-action=\"save-role\"", frontend)
        self.assertIn("data-user-action=\"permissions\"", frontend)
        self.assertIn("Индивидуальные права", frontend)

    def test_workday_close_reopen_statistics_and_audit_routes(self):
        source = WORKER.read_text(encoding="utf-8")
        self.assertIn('path === "/api/v1/workdays" && method === "GET"', source)
        self.assertIn("workdayActionMatch && method === \"POST\"", source)
        self.assertIn("async function closeWorkdayAutomatically", source)
        self.assertIn('hour !== "06"', source)
        self.assertIn('timeZone: "Europe/Moscow"', source)
        self.assertIn('path.startsWith("/api/v1/statistics") && method === "GET"', source)
        self.assertIn('path === "/api/v1/audit" && method === "GET"', source)
        frontend = FRONTEND.read_text(encoding="utf-8")
        self.assertIn("async function loadWorkdayStatus(date)", frontend)
        self.assertIn("data-workday-action=\"close\"", frontend)
        self.assertIn("data-workday-action=\"reopen\"", frontend)
        self.assertIn("expectedVersion:pendingWorkdayReopen.version", frontend)

    def test_reporting_ui_uses_statistics_and_audit_endpoints(self):
        frontend = FRONTEND.read_text(encoding="utf-8")
        self.assertIn("async function loadStatistics()", frontend)
        self.assertIn("apiRequest('/statistics?month='", frontend)
        self.assertIn("async function loadAudit()", frontend)
        self.assertIn("apiRequest('/audit?from='", frontend)
        self.assertIn("id=\"reportingPanel\"", frontend)

    def test_telegram_channel_is_retired(self):
        source = WORKER.read_text(encoding="utf-8")
        frontend = FRONTEND.read_text(encoding="utf-8")
        self.assertIn('path.startsWith("/api/v1/telegram")', source)
        self.assertIn('"CHANNEL_RETIRED"', source)
        self.assertIn("return error(\"CHANNEL_RETIRED\"", source)
        self.assertNotIn("        deliverTelegramReminders(env),", source)
        self.assertNotIn('id="telegramSettings"', frontend)
        self.assertNotIn("@MatsuoAddPlannerBot", frontend)
        self.assertNotIn("createTelegramCode", frontend)
        self.assertNotIn("loadTelegramSettings", frontend)

    def test_web_push_sender_and_cron_delivery_are_wired(self):
        source = WORKER.read_text(encoding="utf-8")
        sender = (ROOT / "backend" / "src" / "web-push.js").read_text(encoding="utf-8")
        self.assertIn('import { sendWebPush } from "./web-push.js"', source)
        self.assertIn("async function deliverWebPushReminders(env)", source)
        self.assertIn("deliverWebPushReminders(env)", source)
        self.assertIn("sendWebPush(device, payload, env)", source)
        self.assertIn("VAPID_PRIVATE_KEY", sender)
        self.assertIn("ECDH", sender)
        self.assertIn("AES-GCM", sender)
        self.assertIn("aes128gcm", sender)
        self.assertIn("ECDSA", sender)
        self.assertIn('result.status === 404 || result.status === 410', source)
        self.assertIn("DELETE FROM user_push_subscriptions WHERE id=?", source)
        self.assertIn("push_reminder_deliveries", source)
        self.assertIn("status='retry'", source)
        self.assertIn("attempts >= 6", source)
        migration = (ROOT / "backend" / "migrations" / "0011_push_delivery_attempts.sql").read_text(encoding="utf-8")
        self.assertIn("UNIQUE(reminder_id, subscription_id)", migration)
        self.assertIn("next_attempt_at", migration)

    def test_terminal_push_failures_close_the_reminder_instead_of_leaving_it_pending(self):
        source = WORKER.read_text(encoding="utf-8")
        self.assertIn("totals.finished === totals.total", source)
        self.assertIn("status=CASE WHEN ? > 0 THEN status ELSE 'failed' END", source)

    def test_snoozing_and_daily_bundle_updates_reset_push_delivery_ledger(self):
        source = WORKER.read_text(encoding="utf-8")
        self.assertIn("DELETE FROM push_reminder_deliveries WHERE reminder_id=? AND changes()=1", source)
        self.assertIn("DELETE FROM push_reminder_deliveries WHERE reminder_id IN (SELECT id FROM reminders WHERE user_id=? AND reminder_type='ad_day' AND bundle_date=? AND status IN ('pending','snoozed')) AND changes()=1", source)
        snooze_start = source.index("const batch = await env.DB.batch([", source.index("const reminderActionMatch"))
        snooze_end = source.index("\n    ]);", snooze_start)
        snooze_block = source[snooze_start:snooze_end]
        self.assertIn("DELETE FROM push_reminder_deliveries", snooze_block)

    def test_reminder_preferences_reschedule_or_cancel_daily_bundles(self):
        source = WORKER.read_text(encoding="utf-8")
        self.assertIn("scheduled_at=strftime('%Y-%m-%dT%H:%M:%fZ',bundle_date || 'T' || ? || ':00','-3 hours')", source)
        self.assertIn("status='cancelled',bundle_date=NULL,sent_at=NULL", source)
        self.assertIn("DELETE FROM reminder_items WHERE reminder_id IN", source)
        self.assertIn("LEFT JOIN user_reminder_preferences pref ON pref.user_id=r.user_id WHERE COALESCE(pref.enabled,1)=1", source)
        self.assertIn("UPDATE reminders SET sent_at=NULL WHERE user_id=? AND reminder_type='ad_day' AND bundle_date=? AND status IN ('pending','snoozed') AND changes()=1", source)

    def test_pages_configuration_declares_the_api_service_binding(self):
        config = tomllib.loads((ROOT / "wrangler.toml").read_text(encoding="utf-8"))
        self.assertEqual(config["name"], "matsuo-add-planner")
        self.assertEqual(config["pages_build_output_dir"], "./web")
        self.assertEqual(config["services"], [{"binding": "API", "service": "matsuo-add-planner-api"}])

    def test_worker_configuration_template_has_relative_entrypoint_and_bindings(self):
        config = tomllib.loads((ROOT / "backend" / "wrangler.toml.example").read_text(encoding="utf-8"))
        self.assertEqual(config["main"], "src/worker.js")
        self.assertEqual([item["binding"] for item in config["d1_databases"]], ["DB", "MEDIA"])
        self.assertEqual(config["d1_databases"][0]["database_name"], "matsuo-add-planner")
        self.assertEqual(config["d1_databases"][1]["database_name"], "matsuo-add-planner-media")
        self.assertEqual(config["triggers"]["crons"], ["* * * * *"])
        test_config = tomllib.loads((ROOT / "backend" / "wrangler.test.toml.example").read_text(encoding="utf-8"))
        self.assertEqual(test_config["name"], "matsuo-add-planner-api-test")
        self.assertEqual(test_config["main"], "src/worker.js")
        self.assertEqual([item["binding"] for item in test_config["d1_databases"]], ["DB", "MEDIA"])
        self.assertEqual(test_config["d1_databases"][1]["database_name"], "matsuo-add-planner-media-test")

    def test_mailing_done_marker_is_server_synced_and_distinct_from_workday_close(self):
        source = WORKER.read_text(encoding="utf-8")
        self.assertIn("workday_mailing_marks", source)
        self.assertIn("mailingMarkMatch && (method === \"POST\" || method === \"DELETE\")", source)
        self.assertIn("'workday.mailing_done'", source)
        self.assertIn("'workday.mailing_undone'", source)
        frontend = FRONTEND.read_text(encoding="utf-8")
        self.assertIn("serverMailingMarks", frontend)
        self.assertIn("'/workdays/'+k+'/mailing-done'", frontend)
        self.assertIn("'/workdays/'+pendingUndo+'/mailing-done'", frontend)
        self.assertIn("'/workdays/'+date+'/mailing-done'", frontend)

    def test_backup_export_excludes_credentials_and_media_binary_data(self):
        source = WORKER.read_text(encoding="utf-8")
        self.assertIn('path === "/api/v1/backup/export" && method === "GET"', source)
        self.assertIn('"archive.manage"', source)
        self.assertIn("format: \"matsuo-add-planner-backup-v1\"", source)
        self.assertIn("Пароли, сессии, Telegram ID", source)
        self.assertIn("бинарное содержимое файлов из отдельной базы MEDIA", source)
        self.assertNotIn("telegram_accounts:", source)
        frontend = FRONTEND.read_text(encoding="utf-8")
        self.assertIn("backupExportButton", frontend)
        self.assertIn("apiRequest('/backup/export')", frontend)

    def test_archive_api_and_dashboard_filter_are_present(self):
        source = WORKER.read_text(encoding="utf-8")
        self.assertIn('path === "/api/v1/archive" && method === "GET"', source)
        self.assertIn('"archive.manage"', source)
        self.assertIn("s.status IN ('published','cancelled')", source)
        frontend = FRONTEND.read_text(encoding="utf-8")
        self.assertIn("async function loadArchive()", frontend)
        self.assertIn("apiRequest('/archive?from='", frontend)
        self.assertIn('id="archiveSection"', frontend)


    def test_isolated_deploy_applies_all_push_migrations_without_telegram_secrets(self):
        workflow = (ROOT / ".github" / "workflows" / "deploy-test.yml").read_text(encoding="utf-8")
        self.assertIn("Apply migrations 0002–0011 to test D1", workflow)
        self.assertNotIn("TELEGRAM_BOT_TOKEN", workflow)
        self.assertNotIn("TELEGRAM_WEBHOOK_SECRET", workflow)
        migrations = sorted((ROOT / "backend" / "migrations").glob("*.sql"))
        self.assertEqual([path.name for path in migrations], [
            "0002_workday_files_history.sql",
            "0003_login_rate_limits.sql",
            "0004_reminder_preferences.sql",
            "0005_grouped_daily_reminders.sql",
            "0006_material_dates.sql",
            "0007_telegram_linking.sql",
            "0008_schedule_slot_order.sql",
            "0009_workday_mailing_marks.sql",
            "0010_web_push_subscriptions.sql",
            "0011_push_delivery_attempts.sql",
        ])
