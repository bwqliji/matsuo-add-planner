import { sendWebPush } from "./web-push.js";
const JSON_HEADERS = { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" };
const PASSWORD_ITERATIONS = 310000;
const SESSION_DAYS = 7;
const SESSION_COOKIE = "matsuo_session";
function response(data, status = 200, headers = {}) {
  return new Response(JSON.stringify(data), { status, headers: { ...JSON_HEADERS, ...headers } });
}
function error(code, message, status = 400, headers = {}) {
  return response({ ok: false, error: { code, message } }, status, headers);
}
function id() { return crypto.randomUUID(); }
function bytesToBase64(bytes) {
  let binary = "";
  for (const byte of new Uint8Array(bytes)) binary += String.fromCharCode(byte);
  return btoa(binary);
}
function base64ToBytes(value) { return Uint8Array.from(atob(value), char => char.charCodeAt(0)); }
async function digest(value) {
  return bytesToBase64(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value)));
}
async function derivePassword(password, salt, iterations = PASSWORD_ITERATIONS) {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(password), "PBKDF2", false, ["deriveBits"]);
  const bits = await crypto.subtle.deriveBits({ name: "PBKDF2", hash: "SHA-256", salt: base64ToBytes(salt), iterations }, key, 256);
  return bytesToBase64(bits);
}
async function createPassword(password) {
  const salt = bytesToBase64(crypto.getRandomValues(new Uint8Array(16)));
  return { salt, hash: await derivePassword(password, salt) };
}
function equalConstantTime(a, b) {
  if (typeof a !== "string" || typeof b !== "string" || a.length !== b.length) return false;
  let result = 0;
  for (let i = 0; i < a.length; i++) result |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return result === 0;
}
function readCookie(request, name) {
  const cookies = request.headers.get("Cookie") || "";
  const item = cookies.split(";").map(value => value.trim()).find(value => value.startsWith(name + "="));
  if (!item) return null;
  try { return decodeURIComponent(item.slice(name.length + 1)); } catch { return null; }
}
function cookieSettings(env) {
  const sameSite = env.COOKIE_SAMESITE === "None" ? "None" : "Lax";
  return "; Path=/api/v1; HttpOnly; Secure; SameSite=" + sameSite;
}
function cors(request, env) {
  const origin = request.headers.get("Origin");
  if (!origin || !env.APP_ORIGIN || origin !== env.APP_ORIGIN) return {};
  return {
    "access-control-allow-origin": env.APP_ORIGIN,
    "access-control-allow-credentials": "true",
    "access-control-allow-headers": "Content-Type, X-CSRF-Token, X-Setup-Secret",
    "access-control-allow-methods": "GET, POST, PUT, PATCH, DELETE, OPTIONS",
    "access-control-max-age": "86400",
    "vary": "Origin"
  };
}
function validOrigin(request, env) { return !!env.APP_ORIGIN && request.headers.get("Origin") === env.APP_ORIGIN; }
async function matchesFileSignature(stream, contentType) {
  const reader = stream.getReader();
  const bytes = [];
  try {
    while (bytes.length < 16) {
      const part = await reader.read();
      if (part.done) break;
      const needed = 16 - bytes.length;
      for (let index = 0; index < Math.min(needed, part.value.length); index++) bytes.push(part.value[index]);
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
  const b = bytes;
  const starts = values => values.every((value, index) => b[index] === value);
  if (contentType === "image/jpeg") return starts([0xff,0xd8,0xff]);
  if (contentType === "image/png") return starts([0x89,0x50,0x4e,0x47,0x0d,0x0a,0x1a,0x0a]);
  if (contentType === "image/gif") return String.fromCharCode(...b.slice(0,6)) === "GIF87a" || String.fromCharCode(...b.slice(0,6)) === "GIF89a";
  if (contentType === "image/webp") return String.fromCharCode(...b.slice(0,4)) === "RIFF" && String.fromCharCode(...b.slice(8,12)) === "WEBP";
  if (contentType === "video/webm") return starts([0x1a,0x45,0xdf,0xa3]);
  if (contentType === "video/mp4" || contentType === "video/quicktime") return String.fromCharCode(...b.slice(4,8)) === "ftyp";
  return false;
}
async function deleteMediaObject(env, fileId) {
  if (!env.MEDIA) return;
  await env.MEDIA.batch([
    env.MEDIA.prepare("DELETE FROM media_chunks WHERE file_id=?").bind(fileId),
    env.MEDIA.prepare("DELETE FROM media_objects WHERE file_id=?").bind(fileId)
  ]);
}
async function storeMediaObject(env, fileId, stream, expectedSize, contentType) {
  if (!env.MEDIA) throw new Error("MEDIA binding is not configured");
  const reader = stream.getReader();
  const chunkSize = 256 * 1024;
  let carry = new Uint8Array(0), total = 0, index = 0, batch = [];
  async function flush() {
    if (!batch.length) return;
    await env.MEDIA.batch(batch);
    batch = [];
  }
  try {
    while (true) {
      const part = await reader.read();
      if (part.done) break;
      const incoming = part.value instanceof Uint8Array ? part.value : new Uint8Array(part.value);
      total += incoming.byteLength;
      if (total > expectedSize) throw new Error("FILE_SIZE_EXCEEDED");
      const merged = new Uint8Array(carry.byteLength + incoming.byteLength);
      merged.set(carry);
      merged.set(incoming, carry.byteLength);
      let offset = 0;
      while (merged.byteLength - offset >= chunkSize) {
        const chunk = merged.slice(offset, offset + chunkSize);
        batch.push(env.MEDIA.prepare("INSERT INTO media_chunks(file_id,chunk_index,chunk_data) VALUES(?,?,?)").bind(fileId, index++, chunk));
        offset += chunkSize;
        if (batch.length >= 4) await flush();
      }
      carry = merged.slice(offset);
    }
    if (carry.byteLength) batch.push(env.MEDIA.prepare("INSERT INTO media_chunks(file_id,chunk_index,chunk_data) VALUES(?,?,?)").bind(fileId, index++, carry));
    await flush();
    if (total !== expectedSize) throw new Error("FILE_SIZE_MISMATCH");
    await env.MEDIA.prepare("INSERT INTO media_objects(file_id,total_size,content_type,chunk_count) VALUES(?,?,?,?)").bind(fileId,total,contentType,index).run();
    return {size:total,chunks:index};
  } catch (err) {
    await reader.cancel().catch(() => {});
    await deleteMediaObject(env,fileId).catch(() => {});
    throw err;
  }
}
function mediaReadableStream(env,fileId,chunkCount) {
  let index=0;
  return new ReadableStream({
    async pull(controller) {
      if (index>=chunkCount) { controller.close(); return; }
      const row=await env.MEDIA.prepare("SELECT chunk_data FROM media_chunks WHERE file_id=? AND chunk_index=?").bind(fileId,index++).first();
      if (!row) { controller.error(new Error("MEDIA_CHUNK_MISSING")); return; }
      controller.enqueue(row.chunk_data instanceof Uint8Array ? row.chunk_data : new Uint8Array(row.chunk_data));
    }
  });
}
async function readJson(request) {
  if (!(request.headers.get("Content-Type") || "").toLowerCase().includes("application/json")) return null;
  return request.json().catch(() => null);
}
function validDate(value) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value || "")) return false;
  const date = new Date(value + "T00:00:00Z");
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value;
}
async function audit(db, actor, action, entityType, entityId, details = {}) {
  await db.prepare("INSERT INTO audit_log(id,actor_user_id,action,entity_type,entity_id,details_json) VALUES(?,?,?,?,?,?)")
    .bind(id(), actor || null, action, entityType, entityId || null, JSON.stringify(details)).run();
}
async function getUser(request, env) {
  const token = readCookie(request, SESSION_COOKIE);
  if (!token) return null;
  const tokenHash = await digest(token);
  const row = await env.DB.prepare("SELECT u.id,u.username,u.display_name,u.is_active,s.id AS session_id FROM sessions s JOIN users u ON u.id=s.user_id WHERE s.token_hash=? AND s.expires_at > strftime('%Y-%m-%dT%H:%M:%fZ','now') AND u.is_active=1")
    .bind(tokenHash).first();
  if (!row) return null;
  const [roles, permissions, denied] = await Promise.all([
    env.DB.prepare("SELECT r.id,r.name FROM user_roles ur JOIN roles r ON r.id=ur.role_id WHERE ur.user_id=?").bind(row.id).all(),
    env.DB.prepare("SELECT DISTINCT p.id FROM permissions p JOIN role_permissions rp ON rp.permission_id=p.id JOIN user_roles ur ON ur.role_id=rp.role_id WHERE ur.user_id=? UNION SELECT permission_id AS id FROM user_permissions WHERE user_id=? AND allowed=1").bind(row.id, row.id).all(),
    env.DB.prepare("SELECT permission_id FROM user_permissions WHERE user_id=? AND allowed=0").bind(row.id).all()
  ]);
  const deniedIds = new Set((denied.results || []).map(item => item.permission_id));
  return {
    id: row.id, username: row.username, displayName: row.display_name,
    roles: roles.results || [],
    permissions: (permissions.results || []).map(item => item.id).filter(value => !deniedIds.has(value)),
    sessionId: row.session_id, csrfToken: await digest("matsuo-csrf:" + token)
  };
}
function can(user, permission) {
  return !!user && (user.roles.some(role => role.id === "owner") || user.permissions.includes(permission));
}
async function requireUser(request, env, headers) {
  const user = await getUser(request, env);
  return user ? { user } : { response: error("UNAUTHORIZED", "Требуется авторизация", 401, headers) };
}
async function requirePermission(request, env, permission, headers) {
  const result = await requireUser(request, env, headers);
  if (result.response) return result;
  if (!can(result.user, permission)) return { response: error("FORBIDDEN", "Недостаточно прав", 403, headers) };
  return result;
}
function requireCsrf(request, user, headers) {
  const supplied = request.headers.get("X-CSRF-Token") || "";
  return equalConstantTime(supplied, user.csrfToken) ? null : error("CSRF_FAILED", "Обновите страницу и повторите действие", 403, headers);
}
async function hmacBucket(secret, value) {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const signature = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(value));
  return bytesToBase64(signature);
}
async function loginRateLimitKeys(request, username, env) {
  if (!env.RATE_LIMIT_SECRET || env.RATE_LIMIT_SECRET.length < 32) return null;
  const ip = request.headers.get("CF-Connecting-IP") || "unknown";
  const normalized = username.trim().toLowerCase();
  const [ipKey, identityKey] = await Promise.all([
    hmacBucket(env.RATE_LIMIT_SECRET, "ip:" + ip),
    hmacBucket(env.RATE_LIMIT_SECRET, "login:" + ip + ":" + normalized)
  ]);
  return [ipKey, identityKey];
}
const RATE_LIMIT_UPSERT = "INSERT INTO login_rate_limits(bucket_key,window_started_at,attempts,blocked_until,updated_at) VALUES(?,strftime('%Y-%m-%dT%H:%M:%fZ','now'),1,NULL,strftime('%Y-%m-%dT%H:%M:%fZ','now')) ON CONFLICT(bucket_key) DO UPDATE SET attempts=CASE WHEN login_rate_limits.window_started_at <= strftime('%Y-%m-%dT%H:%M:%fZ','now','-15 minutes') THEN 1 ELSE login_rate_limits.attempts+1 END, window_started_at=CASE WHEN login_rate_limits.window_started_at <= strftime('%Y-%m-%dT%H:%M:%fZ','now','-15 minutes') THEN strftime('%Y-%m-%dT%H:%M:%fZ','now') ELSE login_rate_limits.window_started_at END, blocked_until=CASE WHEN login_rate_limits.blocked_until > strftime('%Y-%m-%dT%H:%M:%fZ','now') THEN login_rate_limits.blocked_until WHEN login_rate_limits.window_started_at <= strftime('%Y-%m-%dT%H:%M:%fZ','now','-15 minutes') THEN NULL WHEN login_rate_limits.attempts >= 5 THEN strftime('%Y-%m-%dT%H:%M:%fZ','now','+15 minutes') ELSE NULL END, updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now')";
async function getLoginRateLimitBlock(db, keys) {
  const placeholders = keys.map(() => "?").join(",");
  const row = await db.prepare("SELECT MAX(blocked_until) AS blocked_until FROM login_rate_limits WHERE bucket_key IN (" + placeholders + ") AND blocked_until > strftime('%Y-%m-%dT%H:%M:%fZ','now')")
    .bind(...keys).first();
  return row && row.blocked_until ? row.blocked_until : null;
}
async function recordLoginFailure(db, keys) {
  await db.batch(keys.map(key => db.prepare(RATE_LIMIT_UPSERT).bind(key)));
  return getLoginRateLimitBlock(db, keys);
}
async function clearLoginRateLimit(db, keys) {
  const placeholders = keys.map(() => "?").join(",");
  await db.prepare("DELETE FROM login_rate_limits WHERE bucket_key IN (" + placeholders + ")").bind(...keys).run();
}

const ROTATION_ANCHOR = "2026-12-01";
const ROTATION_PROJECTS = {
  "matsuo agency": "matsuo-agency",
  "matsuo dispatch": "matsuo-dispatch",
  "matsuo chat": "matsuo-chat",
  "matsuo kf": "matsuo-kf"
};
// The 14-day template is kept in sync with web/index.html's original schedule.
const ROTATION_TEMPLATE = [
  [["story","matsuo-agency","banner"],["story","matsuo-dispatch","video"],["feed","matsuo-chat","adbanner"],["feed","matsuo-kf","adbanner"]],
  [["story","matsuo-chat","banner"],["story","matsuo-kf","video"],["feed","matsuo-agency","adbanner"],["feed","matsuo-dispatch","adbanner"]],
  [["story","matsuo-agency","video"],["story","matsuo-chat","banner"],["feed","matsuo-dispatch","adbanner"],["feed","matsuo-kf","adbanner"]],
  [["story","matsuo-dispatch","video"],["story","matsuo-kf","banner"],["feed","matsuo-agency","photo"],["feed","matsuo-chat","photo"]],
  [["story","matsuo-agency","video"],["story","matsuo-kf","banner"],["feed","matsuo-dispatch","adbanner"],["feed","matsuo-chat","adbanner"]],
  [["story","matsuo-dispatch","banner"],["story","matsuo-chat","video"],["feed","matsuo-agency","adbanner"],["feed","matsuo-kf","adbanner"]],
  [["story","matsuo-agency","banner"],["story","matsuo-dispatch","video"],["feed","matsuo-chat","photo"],["feed","matsuo-kf","photo"]],
  [["story","matsuo-chat","banner"],["story","matsuo-kf","video"],["feed","matsuo-agency","adbanner"],["feed","matsuo-dispatch","adbanner"]],
  [["story","matsuo-agency","video"],["story","matsuo-dispatch","banner"],["feed","matsuo-chat","adbanner"],["feed","matsuo-kf","adbanner"]],
  [["story","matsuo-dispatch","video"],["story","matsuo-kf","banner"],["feed","matsuo-agency","adbanner"],["feed","matsuo-chat","adbanner"]],
  [["story","matsuo-agency","banner"],["story","matsuo-chat","video"],["feed","matsuo-dispatch","photo"],["feed","matsuo-kf","photo"]],
  [["story","matsuo-dispatch","banner"],["story","matsuo-chat","video"],["feed","matsuo-agency","adbanner"],["feed","matsuo-kf","adbanner"]],
  [["story","matsuo-agency","video"],["story","matsuo-kf","banner"],["feed","matsuo-dispatch","adbanner"],["feed","matsuo-chat","adbanner"]],
  [["story","matsuo-chat","banner"],["story","matsuo-kf","video"],["feed","matsuo-agency","photo"],["feed","matsuo-dispatch","photo"]]
];
function rotationDayIndex(date) {
  const day = Date.parse(date + "T00:00:00Z");
  const anchor = Date.parse(ROTATION_ANCHOR + "T00:00:00Z");
  const offset = Math.floor((day - anchor) / 86400000);
  return ((offset % ROTATION_TEMPLATE.length) + ROTATION_TEMPLATE.length) % ROTATION_TEMPLATE.length;
}

async function sendTelegramMessage(env, chatId, message, replyMarkup = null) {
  if (!env.TELEGRAM_BOT_TOKEN) throw new Error("TELEGRAM_NOT_CONFIGURED");
  const body = { chat_id: chatId, text: message, disable_web_page_preview: true };
  if (replyMarkup) body.reply_markup = replyMarkup;
  const result = await fetch("https://api.telegram.org/bot" + env.TELEGRAM_BOT_TOKEN + "/sendMessage", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body)
  });
  const payload = await result.json().catch(() => ({}));
  if (!result.ok || !payload.ok) throw new Error("TELEGRAM_DELIVERY_FAILED");
  return payload.result;
}
async function answerTelegramCallback(env, callbackId, message) {
  const result = await fetch("https://api.telegram.org/bot" + env.TELEGRAM_BOT_TOKEN + "/answerCallbackQuery", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ callback_query_id: callbackId, text: message, show_alert: false })
  });
  const payload = await result.json().catch(() => ({}));
  if (!result.ok || !payload.ok) throw new Error("TELEGRAM_CALLBACK_FAILED");
}
async function clearTelegramReminderButtons(env, chatId, messageId) {
  const result = await fetch("https://api.telegram.org/bot" + env.TELEGRAM_BOT_TOKEN + "/editMessageReplyMarkup", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ chat_id: chatId, message_id: messageId, reply_markup: { inline_keyboard: [] } })
  });
  const payload = await result.json().catch(() => ({}));
  if (!result.ok || !payload.ok) throw new Error("TELEGRAM_KEYBOARD_UPDATE_FAILED");
}
async function deliverTelegramReminders(env) {
  if (!env.TELEGRAM_BOT_TOKEN) return { sent: 0, skipped: "bot-token-not-configured" };
  const due = await env.DB.prepare(
    "SELECT r.id,r.user_id,r.schedule_item_id,r.scheduled_at,t.telegram_id,u.display_name AS userName FROM reminders r JOIN telegram_accounts t ON t.user_id=r.user_id JOIN users u ON u.id=r.user_id AND u.is_active=1 LEFT JOIN user_reminder_preferences pref ON pref.user_id=r.user_id WHERE COALESCE(pref.enabled,1)=1 AND r.status IN ('pending','snoozed') AND (r.sent_at IS NULL OR (r.sent_at LIKE 'sending|%' AND substr(r.sent_at,9)<=strftime('%Y-%m-%dT%H:%M:%fZ','now','-5 minutes'))) AND r.scheduled_at<=strftime('%Y-%m-%dT%H:%M:%fZ','now') ORDER BY r.scheduled_at LIMIT 50"
  ).all();
  let sent = 0, failed = 0;
  for (const reminder of due.results || []) {
    const claim = await env.DB.prepare(
      "UPDATE reminders SET sent_at='sending|' || strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id=? AND (sent_at IS NULL OR (sent_at LIKE 'sending|%' AND substr(sent_at,9)<=strftime('%Y-%m-%dT%H:%M:%fZ','now','-5 minutes'))) AND status IN ('pending','snoozed')"
    ).bind(reminder.id).run();
    if (!claim.meta?.changes) continue;
    try {
      let rows = await env.DB.prepare(
        "SELECT s.scheduled_date AS date,p.name AS project,s.placement,s.material_type AS materialType FROM reminder_items ri JOIN schedule_items s ON s.id=ri.schedule_item_id JOIN projects p ON p.id=s.project_id WHERE ri.reminder_id=? AND s.status IN ('assigned','transferred') ORDER BY s.placement,p.name"
      ).bind(reminder.id).all();
      if (!(rows.results || []).length && reminder.schedule_item_id) {
        rows = await env.DB.prepare(
          "SELECT s.scheduled_date AS date,p.name AS project,s.placement,s.material_type AS materialType FROM schedule_items s JOIN projects p ON p.id=s.project_id WHERE s.id=? AND s.status IN ('assigned','transferred')"
        ).bind(reminder.schedule_item_id).all();
      }
      if (!(rows.results || []).length) {
        await env.DB.prepare("UPDATE reminders SET status='cancelled',sent_at=NULL WHERE id=? AND sent_at LIKE 'sending|%'").bind(reminder.id).run();
        continue;
      }
      const lines = rows.results.map(item =>
        "• " + item.project + " — " + (item.placement === "story" ? "Stories" : "Feed") + " — " + item.materialType
      );
      const reminderTime = new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/Moscow", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(new Date(reminder.scheduled_at));
      const message = "🌸 MATSUO ADD PLANNER\n\nНапоминание о рекламе · " + (rows.results[0].date || "сегодня") + " · " + reminderTime + " МСК\n\n" +
        "Ответственный: " + reminder.userName + "\n" + lines.join("\n") +
        "\n\nПосле публикации отметьте её в планере вручную.\n\nЕсли нужно больше времени, выберите срок переноса:";
      const keyboard = {
        inline_keyboard: [
          [
            { text: "⏱ 5 минут", callback_data: "reminder_snooze:" + reminder.id + ":5" },
            { text: "15 минут", callback_data: "reminder_snooze:" + reminder.id + ":15" }
          ],
          [
            { text: "30 минут", callback_data: "reminder_snooze:" + reminder.id + ":30" },
            { text: "1 час", callback_data: "reminder_snooze:" + reminder.id + ":60" }
          ]
        ]
      };
      await sendTelegramMessage(env, reminder.telegram_id, message.slice(0, 3900), keyboard);
      await env.DB.prepare("UPDATE reminders SET sent_at=strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id=? AND sent_at LIKE 'sending|%'").bind(reminder.id).run();
      sent++;
    } catch (error) {
      await env.DB.prepare("UPDATE reminders SET sent_at=NULL WHERE id=? AND sent_at LIKE 'sending|%'").bind(reminder.id).run();
      failed++;
    }
  }
  return { sent, failed };
}
async function deliverWebPushReminders(env) {
  if (!env.VAPID_PUBLIC_KEY || !env.VAPID_PRIVATE_KEY || !env.VAPID_SUBJECT) {
    return { sent: 0, skipped: "vapid-not-configured" };
  }
  const nowSql = "strftime('%Y-%m-%dT%H:%M:%fZ','now')";
  const due = await env.DB.prepare(
    "SELECT r.id,r.user_id,r.schedule_item_id,r.scheduled_at,u.display_name AS userName " +
    "FROM reminders r JOIN users u ON u.id=r.user_id AND u.is_active=1 " +
    "LEFT JOIN user_reminder_preferences pref ON pref.user_id=r.user_id " +
    "WHERE COALESCE(pref.enabled,1)=1 AND r.status IN ('pending','snoozed') " +
    "AND r.sent_at IS NULL AND r.scheduled_at<=" + nowSql + " " +
    "AND EXISTS (SELECT 1 FROM user_push_subscriptions ps WHERE ps.user_id=r.user_id AND (" +
    "NOT EXISTS (SELECT 1 FROM push_reminder_deliveries d WHERE d.reminder_id=r.id AND d.subscription_id=ps.id) " +
    "OR EXISTS (SELECT 1 FROM push_reminder_deliveries d WHERE d.reminder_id=r.id AND d.subscription_id=ps.id AND " +
    "(d.status='pending' OR (d.status='retry' AND d.next_attempt_at<=" + nowSql + ") OR " +
    "(d.status='sending' AND d.updated_at<strftime('%Y-%m-%dT%H:%M:%fZ','now','-5 minutes')))))) " +
    "ORDER BY r.scheduled_at LIMIT 50"
  ).all();
  let sent = 0, failed = 0, expired = 0, retried = 0;
  for (const reminder of due.results || []) {
    try {
      const rows = await env.DB.prepare(
        "SELECT s.scheduled_date AS date,p.name AS project,s.placement,s.material_type AS materialType " +
        "FROM reminder_items ri JOIN schedule_items s ON s.id=ri.schedule_item_id " +
        "JOIN projects p ON p.id=s.project_id WHERE ri.reminder_id=? " +
        "AND s.status IN ('assigned','transferred') ORDER BY s.placement,p.name"
      ).bind(reminder.id).all();
      const items = rows.results || [];
      if (!items.length && reminder.schedule_item_id) {
        const fallback = await env.DB.prepare(
          "SELECT s.scheduled_date AS date,p.name AS project,s.placement,s.material_type AS materialType " +
          "FROM schedule_items s JOIN projects p ON p.id=s.project_id " +
          "WHERE s.id=? AND s.status IN ('assigned','transferred')"
        ).bind(reminder.schedule_item_id).all();
        items.push(...(fallback.results || []));
      }
      if (!items.length) {
        await env.DB.prepare("UPDATE reminders SET status='cancelled' WHERE id=? AND sent_at IS NULL").bind(reminder.id).run();
        continue;
      }

      // Add one durable delivery record per registered device. A device that already
      // accepted this reminder is never sent it again when another device needs retry.
      await env.DB.prepare(
        "INSERT OR IGNORE INTO push_reminder_deliveries(id,reminder_id,subscription_id,status) " +
        "SELECT lower(hex(randomblob(16))),?,id,'pending' FROM user_push_subscriptions WHERE user_id=?"
      ).bind(reminder.id, reminder.user_id).run();

      const lines = items.map(item =>
        "• " + item.project + " — " + (item.placement === "story" ? "Stories" : "Лента") + " — " + item.materialType
      );
      const reminderTime = new Intl.DateTimeFormat("en-GB", {
        timeZone: "Europe/Moscow", hour: "2-digit", minute: "2-digit", hourCycle: "h23"
      }).format(new Date(reminder.scheduled_at));
      const body = "Реклама сегодня · " + (items[0].date || "сегодня") + " · " + reminderTime + " МСК\n" +
        "Ответственный: " + reminder.userName + "\n" + lines.join("\n") +
        "\nПосле публикации отметьте её в планере.";
      const payload = {
        title: "MATSUO ADD PLANNER",
        body: body.slice(0, 1800),
        tag: "matsuo-reminder-" + reminder.id,
        url: "/"
      };

      const pending = await env.DB.prepare(
        "SELECT d.id AS deliveryId,d.subscription_id AS subscriptionId,s.id AS activeSubscriptionId," +
        "s.endpoint,s.p256dh,s.auth_key,d.attempts " +
        "FROM push_reminder_deliveries d LEFT JOIN user_push_subscriptions s ON s.id=d.subscription_id " +
        "WHERE d.reminder_id=? AND (d.status='pending' OR " +
        "(d.status='retry' AND d.next_attempt_at<=" + nowSql + ") OR " +
        "(d.status='sending' AND d.updated_at<strftime('%Y-%m-%dT%H:%M:%fZ','now','-5 minutes'))) " +
        "ORDER BY d.created_at LIMIT 20"
      ).bind(reminder.id).all();

      for (const device of pending.results || []) {
        if (!device.activeSubscriptionId) {
          await env.DB.prepare(
            "UPDATE push_reminder_deliveries SET status='expired',updated_at=" + nowSql + " WHERE id=?"
          ).bind(device.deliveryId).run();
          continue;
        }
        const claimed = await env.DB.prepare(
          "UPDATE push_reminder_deliveries SET status='sending',updated_at=" + nowSql +
          " WHERE id=? AND (status='pending' OR (status='retry' AND next_attempt_at<=" + nowSql + ") " +
          "OR (status='sending' AND updated_at<strftime('%Y-%m-%dT%H:%M:%fZ','now','-5 minutes')))"
        ).bind(device.deliveryId).run();
        if (!claimed.meta?.changes) continue;
        try {
          const result = await sendWebPush(device, payload, env);
          if (result.status === 404 || result.status === 410) {
            await env.DB.prepare(
              "UPDATE push_reminder_deliveries SET status='expired',last_status=?,attempts=attempts+1,updated_at=" + nowSql + " WHERE id=?"
            ).bind(result.status, device.deliveryId).run();
            await env.DB.prepare("DELETE FROM user_push_subscriptions WHERE id=?").bind(device.subscriptionId).run();
            expired++;
          } else if (result.ok) {
            await env.DB.prepare(
              "UPDATE push_reminder_deliveries SET status='sent',last_status=?,attempts=attempts+1,delivered_at=" + nowSql + ",updated_at=" + nowSql + " WHERE id=?"
            ).bind(result.status, device.deliveryId).run();
            sent++;
          } else {
            const attempts = Number(device.attempts || 0) + 1;
            const terminal = attempts >= 6;
            const delayMinutes = [2, 5, 15, 30, 60][Math.min(attempts - 1, 4)];
            await env.DB.prepare(
              "UPDATE push_reminder_deliveries SET status=?,last_status=?,attempts=?,next_attempt_at=?," +
              "last_error=?,updated_at=" + nowSql + " WHERE id=?"
            ).bind(
              terminal ? "failed" : "retry", result.status, attempts,
              new Date(Date.now() + delayMinutes * 60000).toISOString(),
              "Push provider returned HTTP " + result.status, device.deliveryId
            ).run();
            failed++;
            if (!terminal) retried++;
          }
        } catch (sendError) {
          const attempts = Number(device.attempts || 0) + 1;
          const terminal = attempts >= 6;
          const delayMinutes = [2, 5, 15, 30, 60][Math.min(attempts - 1, 4)];
          await env.DB.prepare(
            "UPDATE push_reminder_deliveries SET status=?,attempts=?,next_attempt_at=?,last_error=?,updated_at=" +
            nowSql + " WHERE id=?"
          ).bind(
            terminal ? "failed" : "retry", attempts,
            new Date(Date.now() + delayMinutes * 60000).toISOString(),
            String(sendError).slice(0, 240), device.deliveryId
          ).run();
          failed++;
          if (!terminal) retried++;
        }
      }

      const totals = await env.DB.prepare(
        "SELECT COUNT(*) AS total,SUM(CASE WHEN status IN ('sent','expired','failed') THEN 1 ELSE 0 END) AS finished," +
        "SUM(CASE WHEN status='sent' THEN 1 ELSE 0 END) AS delivered " +
        "FROM push_reminder_deliveries WHERE reminder_id=?"
      ).bind(reminder.id).first();
      if (totals && totals.total > 0 && totals.finished === totals.total) {
        // Close the reminder even if every device permanently rejected it; otherwise it stays visible forever.
        await env.DB.prepare(
          "UPDATE reminders SET sent_at=" + nowSql + ",status=CASE WHEN ? > 0 THEN status ELSE 'failed' END WHERE id=? AND sent_at IS NULL"
        ).bind(Number(totals.delivered || 0), reminder.id).run();
      }
    } catch (deliveryError) {
      failed++;
    }
  }
  return { sent, failed, expired, retried };
}
async function buildWorkdayReport(env, workDate) {
  const rows = await env.DB.prepare(
    "SELECT s.status,p.id AS projectId,p.name AS project,s.placement,COUNT(*) AS total FROM schedule_items s JOIN projects p ON p.id=s.project_id WHERE s.scheduled_date=? GROUP BY s.status,p.id,p.name,s.placement ORDER BY p.name,s.placement,s.status"
  ).bind(workDate).all();
  const report = { workDate, timezone: "Europe/Moscow", totals: { tasks: 0, planned: 0, assigned: 0, transferred: 0, published: 0, cancelled: 0 }, projects: {}, placements: { story: 0, feed: 0 } };
  for (const row of rows.results || []) {
    const count = Number(row.total || 0);
    report.totals.tasks += count;
    if (Object.prototype.hasOwnProperty.call(report.totals, row.status)) report.totals[row.status] += count;
    report.placements[row.placement] = (report.placements[row.placement] || 0) + count;
    if (!report.projects[row.projectId]) report.projects[row.projectId] = { name: row.project, tasks: 0, published: 0, cancelled: 0 };
    report.projects[row.projectId].tasks += count;
    if (row.status === "published") report.projects[row.projectId].published += count;
    if (row.status === "cancelled") report.projects[row.projectId].cancelled += count;
  }
  return report;
}
async function closeWorkdayAutomatically(env, referenceTime = Date.now()) {
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone: "Europe/Moscow", year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", hourCycle: "h23"
  }).formatToParts(new Date(referenceTime));
  const values = Object.fromEntries(parts.map(part => [part.type, part.value]));
  if (values.hour !== "06" || Number(values.minute) > 4) return { closed: false, reason: "outside-close-window" };
  const today = values.year + "-" + values.month + "-" + values.day;
  const previousDate = new Date(Date.parse(today + "T00:00:00Z") - 86400000).toISOString().slice(0, 10);
  const existing = await env.DB.prepare("SELECT status FROM workday_closures WHERE work_date=?").bind(previousDate).first();
  if (existing) return { closed: false, reason: "already-recorded" };
  const report = await buildWorkdayReport(env, previousDate);
  const reportJson = JSON.stringify(report);
  const closure = await env.DB.batch([
    env.DB.prepare("INSERT INTO workday_closures(work_date,status,closed_by,report_json) VALUES(?,'closed',NULL,?) ON CONFLICT(work_date) DO NOTHING")
      .bind(previousDate, reportJson),
    env.DB.prepare("INSERT INTO workday_closure_events(id,work_date,event_type,actor_user_id,report_json) SELECT ?,?,'closed',NULL,? WHERE changes()=1")
      .bind(id(), previousDate, reportJson),
    env.DB.prepare("INSERT INTO daily_reports(id,work_date,report_json,created_by) SELECT ?,?,?,NULL WHERE changes()=1")
      .bind(id(), previousDate, reportJson)
  ]);
  return { closed: !!closure[0]?.meta?.changes, workDate: previousDate };
}

async function cleanupExpiredTelegramTokens(env) {
  const result = await env.DB.prepare(
    "DELETE FROM telegram_link_tokens WHERE expires_at<=strftime('%Y-%m-%dT%H:%M:%fZ','now') OR used_at IS NOT NULL"
  ).run();
  return result.meta?.changes || 0;
}
async function cleanupExpiredUploads(env) {
  const expired = await env.DB.prepare(
    "SELECT id,r2_key FROM file_uploads WHERE status='pending' AND expires_at<=strftime('%Y-%m-%dT%H:%M:%fZ','now') ORDER BY expires_at LIMIT 100"
  ).all();
  const rows = expired.results || [];
  if (env.MEDIA) await Promise.all(rows.map(row => deleteMediaObject(env,row.id)));
  if (rows.length) {
    await env.DB.batch(rows.map(row => env.DB.prepare(
      "UPDATE file_uploads SET status='failed',failure_code='EXPIRED' WHERE id=? AND status='pending'"
    ).bind(row.id)));
  }
  let unusedCount = 0;
  if (env.MEDIA) {
    const unused = await env.DB.prepare(
      "SELECT fu.id,fu.file_id,f.r2_key FROM file_uploads fu JOIN files f ON f.id=fu.file_id LEFT JOIN materials m ON m.file_id=f.id WHERE fu.status='uploaded' AND fu.created_at<strftime('%Y-%m-%dT%H:%M:%fZ','now','-1 day') AND m.id IS NULL LIMIT 100"
    ).all();
    const unusedRows = unused.results || [];
    await Promise.all(unusedRows.map(row => deleteMediaObject(env,row.file_id)));
    if (unusedRows.length) {
      await env.DB.batch(unusedRows.flatMap(row => [
        env.DB.prepare("UPDATE file_uploads SET status='deleting',file_id=NULL WHERE id=? AND status='uploaded'").bind(row.id),
        env.DB.prepare("DELETE FROM files WHERE id=?").bind(row.file_id)
      ]));
    }
    unusedCount = unusedRows.length;
  }
  return rows.length + unusedCount;
}

async function generateDailyReminderBundles(env, referenceTime = Date.now()) {
  const now = new Date(referenceTime);
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone: "Europe/Moscow", year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", hourCycle: "h23"
  }).formatToParts(now);
  const values = Object.fromEntries(parts.filter(part => part.type !== "literal").map(part => [part.type, part.value]));
  const localDate = values.year + "-" + values.month + "-" + values.day;
  const localTime = values.hour + ":" + values.minute;
  const dueUsers = await env.DB.prepare(
    "SELECT u.id,COALESCE(pref.reminder_time,'18:00') AS reminderTime FROM users u LEFT JOIN user_reminder_preferences pref ON pref.user_id=u.id WHERE u.is_active=1 AND COALESCE(pref.enabled,1)=1 AND COALESCE(pref.reminder_time,'18:00')<=? AND EXISTS (SELECT 1 FROM schedule_items s WHERE s.assignee_id=u.id AND s.scheduled_date=? AND s.status IN ('assigned','transferred'))"
  ).bind(localTime, localDate).all();
  const results = dueUsers.results || [];
  for (const user of results) {
    const tasks = await env.DB.prepare(
      "SELECT id FROM schedule_items WHERE assignee_id=? AND scheduled_date=? AND status IN ('assigned','transferred') ORDER BY placement,project_id,material_type"
    ).bind(user.id, localDate).all();
    const taskIds = (tasks.results || []).map(task => task.id);
    if (!taskIds.length) continue;
    const [hour, minute] = user.reminderTime.split(":").map(Number);
    const scheduledAt = new Date(Date.UTC(
      Number(values.year), Number(values.month) - 1, Number(values.day), hour - 3, minute
    )).toISOString();
    const statements = [
      env.DB.prepare("INSERT OR IGNORE INTO reminders(id,user_id,reminder_type,scheduled_at,status,bundle_date) VALUES(?,?,'ad_day',?,'pending',?)")
        .bind(id(), user.id, scheduledAt, localDate)
    ];
    for (const taskId of taskIds) {
      statements.push(
        env.DB.prepare("INSERT OR IGNORE INTO reminder_items(reminder_id,schedule_item_id) SELECT id,? FROM reminders WHERE user_id=? AND reminder_type='ad_day' AND bundle_date=? AND status IN ('pending','snoozed')")
          .bind(taskId, user.id, localDate)
      );
      statements.push(
        env.DB.prepare("UPDATE reminders SET sent_at=NULL WHERE user_id=? AND reminder_type='ad_day' AND bundle_date=? AND status IN ('pending','snoozed') AND changes()=1")
          .bind(user.id, localDate)
      );
      // A changed daily bundle must be delivered again so devices receive the updated task list.
      statements.push(
        env.DB.prepare("DELETE FROM push_reminder_deliveries WHERE reminder_id IN (SELECT id FROM reminders WHERE user_id=? AND reminder_type='ad_day' AND bundle_date=? AND status IN ('pending','snoozed')) AND changes()=1")
          .bind(user.id, localDate)
      );
    }
    await env.DB.batch(statements);
  }
  return { date: localDate, dueUsers: results.length };
}

async function handle(request, env) {
  if (!env.DB) return error("CONFIG_ERROR", "Не настроена база D1 с именем DB", 500);
  const url = new URL(request.url);
  const path = url.pathname.replace(/\/+$/, "") || "/";
  const method = request.method.toUpperCase();
  const headers = cors(request, env);
  if (method === "OPTIONS") {
    if (!headers["access-control-allow-origin"]) return new Response(null, { status: 403 });
    return new Response(null, { status: 204, headers });
  }
  if (request.headers.has("Origin") && !headers["access-control-allow-origin"]) return error("ORIGIN_DENIED", "Источник запроса не разрешён", 403);
  if (path.startsWith("/api/v1/telegram")) return error("CHANNEL_RETIRED", "Telegram больше не поддерживается. Используйте уведомления приложения.", 410, headers);
  if (path === "/api/health" && method === "GET") {
    const row = await env.DB.prepare("SELECT COUNT(*) AS count FROM users").first();
    return response({ ok: true, service: "MATSUO ADD PLANNER API", database: "connected", initialized: row.count > 0 }, 200, headers);
  }
  if (path === "/api/v1/auth/bootstrap" && method === "POST") {
    if (!validOrigin(request, env)) return error("ORIGIN_DENIED", "Источник запроса не разрешён", 403);
    if (!env.BOOTSTRAP_SECRET) return error("BOOTSTRAP_DISABLED", "Первоначальная настройка не включена", 503, headers);
    const supplied = request.headers.get("X-Setup-Secret") || "";
    if (!equalConstantTime(supplied, env.BOOTSTRAP_SECRET)) return error("INVALID_SETUP_SECRET", "Неверный код настройки", 403, headers);
    const body = await readJson(request);
    if (!body || !/^[a-zA-Z0-9._-]{3,32}$/.test(body.username || "") || typeof body.displayName !== "string" ||
        body.displayName.trim().length < 2 || typeof body.password !== "string" || body.password.length < 12 || body.password.length > 200) {
      return error("VALIDATION_ERROR", "Укажите логин 3–32 символа, имя и пароль длиной от 12 до 200 символов", 400, headers);
    }
    const password = await createPassword(body.password);
    const userId = id();
    const bootstrapBatch = await env.DB.batch([
      env.DB.prepare("INSERT INTO users(id,username,display_name,password_hash,password_salt,password_iterations) SELECT ?,?,?,?,?,? WHERE NOT EXISTS (SELECT 1 FROM users)")
        .bind(userId, body.username.trim(), body.displayName.trim(), password.hash, password.salt, PASSWORD_ITERATIONS),
      env.DB.prepare("INSERT INTO user_roles(user_id,role_id) SELECT ?, 'owner' WHERE EXISTS (SELECT 1 FROM users WHERE id=?)")
        .bind(userId, userId),
      env.DB.prepare("INSERT INTO audit_log(id,actor_user_id,action,entity_type,entity_id,details_json) SELECT ?,?,'owner.bootstrap','user',?,'{}' WHERE EXISTS (SELECT 1 FROM user_roles WHERE user_id=? AND role_id='owner')")
        .bind(id(), userId, userId, userId)
    ]);
    if (!bootstrapBatch[0] || !bootstrapBatch[0].meta || bootstrapBatch[0].meta.changes !== 1) {
      return error("ALREADY_INITIALIZED", "Первоначальная настройка уже выполнена", 409, headers);
    }
    return response({ ok: true, message: "Владелец создан. Теперь выполните вход." }, 201, headers);
  }
  if (path === "/api/v1/auth/login" && method === "POST") {
    if (!validOrigin(request, env)) return error("ORIGIN_DENIED", "Источник запроса не разрешён", 403);
    const body = await readJson(request);
    if (!body || typeof body.username !== "string" || typeof body.password !== "string" || body.username.length > 64 || body.password.length > 200) {
      return error("VALIDATION_ERROR", "Введите логин и пароль", 400, headers);
    }
    const bucketKeys = await loginRateLimitKeys(request, body.username, env);
    if (!bucketKeys) return error("RATE_LIMIT_NOT_CONFIGURED", "Защита входа не настроена", 503, headers);
    const blockedUntil = await getLoginRateLimitBlock(env.DB, bucketKeys);
    if (blockedUntil) {
      const retrySeconds = Math.max(1, Math.ceil((Date.parse(blockedUntil) - Date.now()) / 1000));
      return error("TOO_MANY_ATTEMPTS", "Слишком много попыток. Попробуйте позже.", 429, { ...headers, "retry-after": String(retrySeconds) });
    }
    const row = await env.DB.prepare("SELECT id,password_hash,password_salt,password_iterations,is_active FROM users WHERE username=? COLLATE NOCASE")
      .bind(body.username.trim()).first();
    let passwordMatches = false;
    if (row && row.is_active) {
      const candidate = await derivePassword(body.password, row.password_salt, row.password_iterations);
      passwordMatches = equalConstantTime(candidate, row.password_hash);
    }
    if (!passwordMatches) {
      const failureBlock = await recordLoginFailure(env.DB, bucketKeys);
      if (failureBlock) {
        const retrySeconds = Math.max(1, Math.ceil((Date.parse(failureBlock) - Date.now()) / 1000));
        return error("TOO_MANY_ATTEMPTS", "Слишком много попыток. Попробуйте позже.", 429, { ...headers, "retry-after": String(retrySeconds) });
      }
      return error("INVALID_CREDENTIALS", "Неверный логин или пароль", 401, headers);
    }
    const token = bytesToBase64(crypto.getRandomValues(new Uint8Array(32)));
    const expires = new Date(Date.now() + SESSION_DAYS * 86400000).toISOString();
    await env.DB.prepare("INSERT INTO sessions(id,user_id,token_hash,expires_at) VALUES(?,?,?,?)")
      .bind(id(), row.id, await digest(token), expires).run();
    await audit(env.DB, row.id, "auth.login", "user", row.id);
    await clearLoginRateLimit(env.DB, [bucketKeys[1]]);
    return response({ ok: true, csrfToken: await digest("matsuo-csrf:" + token), expiresAt: expires }, 200, {
      ...headers, "set-cookie": SESSION_COOKIE + "=" + encodeURIComponent(token) + cookieSettings(env) + "; Expires=" + new Date(expires).toUTCString()
    });
  }
  if (path === "/api/v1/auth/logout" && method === "POST") {
    if (!validOrigin(request, env)) return error("ORIGIN_DENIED", "Источник запроса не разрешён", 403);
    const auth = await requireUser(request, env, headers);
    if (auth.response) return auth.response;
    const csrfError = requireCsrf(request, auth.user, headers);
    if (csrfError) return csrfError;
    await env.DB.prepare("DELETE FROM sessions WHERE id=?").bind(auth.user.sessionId).run();
    await audit(env.DB, auth.user.id, "auth.logout", "user", auth.user.id);
    return response({ ok: true }, 200, { ...headers, "set-cookie": SESSION_COOKIE + "=; Max-Age=0" + cookieSettings(env) });
  }
  if (path === "/api/v1/auth/me" && method === "GET") {
    const auth = await requireUser(request, env, headers);
    if (auth.response) return auth.response;
    const user = auth.user;
    return response({
      ok: true,
      user: { id: user.id, username: user.username, displayName: user.displayName, roles: user.roles, permissions: user.permissions },
      csrfToken: user.csrfToken
    }, 200, headers);
  }
  if (path === "/api/v1/push/public-key" && method === "GET") {
    const configured = typeof env.VAPID_PUBLIC_KEY === "string" && /^[A-Za-z0-9_-]{80,120}$/.test(env.VAPID_PUBLIC_KEY);
    return response({ ok: true, configured, publicKey: configured ? env.VAPID_PUBLIC_KEY : null }, 200, headers);
  }
  if (path === "/api/v1/push/subscriptions" && method === "GET") {
    const auth = await requireUser(request, env, headers);
    if (auth.response) return auth.response;
    const endpoint = url.searchParams.get("endpoint") || "";
    const [row, currentDevice] = await Promise.all([
      env.DB.prepare("SELECT COUNT(*) AS count FROM user_push_subscriptions WHERE user_id=?").bind(auth.user.id).first(),
      endpoint ? env.DB.prepare("SELECT 1 AS found FROM user_push_subscriptions WHERE user_id=? AND endpoint=?").bind(auth.user.id, endpoint).first() : Promise.resolve(null)
    ]);
    return response({ ok: true, subscribed: (row?.count || 0) > 0, currentDeviceSubscribed: !!currentDevice, devices: row?.count || 0 }, 200, headers);
  }
  if (path === "/api/v1/push/subscriptions" && method === "POST") {
    const auth = await requireUser(request, env, headers);
    if (auth.response) return auth.response;
    const csrfError = requireCsrf(request, auth.user, headers);
    if (csrfError) return csrfError;
    if (typeof env.VAPID_PUBLIC_KEY !== "string" || !/^[A-Za-z0-9_-]{80,120}$/.test(env.VAPID_PUBLIC_KEY)) {
      return error("PUSH_NOT_CONFIGURED", "Push-уведомления ещё не настроены на сервере", 503, headers);
    }
    const body = await readJson(request);
    const endpoint = body?.subscription?.endpoint;
    const p256dh = body?.subscription?.keys?.p256dh;
    const authKey = body?.subscription?.keys?.auth;
    let parsedEndpoint;
    try { parsedEndpoint = new URL(endpoint); } catch { return error("INVALID_SUBSCRIPTION", "Некорректный адрес push-подписки", 400, headers); }
    const pushHostAllowed = ["fcm.googleapis.com", "updates.push.services.mozilla.com", "web.push.apple.com", "wns.windows.com"].some(host => parsedEndpoint.hostname === host || parsedEndpoint.hostname.endsWith("." + host));
    if (parsedEndpoint.protocol !== "https:" || parsedEndpoint.username || parsedEndpoint.password ||
        (parsedEndpoint.port && parsedEndpoint.port !== "443") || !pushHostAllowed || endpoint.length > 2048 ||
        typeof p256dh !== "string" || !/^[A-Za-z0-9_-]{80,120}$/.test(p256dh) ||
        typeof authKey !== "string" || !/^[A-Za-z0-9_-]{16,64}$/.test(authKey)) {
      return error("INVALID_SUBSCRIPTION", "Данные push-подписки не прошли проверку", 400, headers);
    }
    const expirationTime = body.subscription.expirationTime;
    await env.DB.prepare(
      "INSERT INTO user_push_subscriptions(id,user_id,endpoint,p256dh,auth_key,expiration_time,user_agent,updated_at) VALUES(?,?,?,?,?,?,?,strftime('%Y-%m-%dT%H:%M:%fZ','now')) ON CONFLICT(endpoint) DO UPDATE SET user_id=excluded.user_id,p256dh=excluded.p256dh,auth_key=excluded.auth_key,expiration_time=excluded.expiration_time,user_agent=excluded.user_agent,updated_at=excluded.updated_at"
    ).bind(id(), auth.user.id, endpoint, p256dh, authKey,
      Number.isFinite(expirationTime) ? expirationTime : null,
      (request.headers.get("User-Agent") || "").slice(0, 300)).run();
    await audit(env.DB, auth.user.id, "push.subscription_added", "push_subscription", null, { endpointHost: parsedEndpoint.host });
    return response({ ok: true, subscribed: true }, 201, headers);
  }
  if (path === "/api/v1/push/subscriptions" && method === "DELETE") {
    const auth = await requireUser(request, env, headers);
    if (auth.response) return auth.response;
    const csrfError = requireCsrf(request, auth.user, headers);
    if (csrfError) return csrfError;
    const body = await readJson(request);
    const endpoint = body?.endpoint;
    if (typeof endpoint !== "string" || endpoint.length > 2048) return error("VALIDATION_ERROR", "Укажите адрес push-подписки", 400, headers);
    await env.DB.prepare("DELETE FROM user_push_subscriptions WHERE user_id=? AND endpoint=?").bind(auth.user.id, endpoint).run();
    await audit(env.DB, auth.user.id, "push.subscription_removed", "push_subscription", null);
    return response({ ok: true }, 200, headers);
  }
  if (path === "/api/v1/reminder-settings/me" && method === "GET") {
    const auth = await requireUser(request, env, headers);
    if (auth.response) return auth.response;
    const row = await env.DB.prepare("SELECT reminder_time AS reminderTime,timezone,enabled FROM user_reminder_preferences WHERE user_id=?")
      .bind(auth.user.id).first();
    return response({ ok: true, settings: row || { reminderTime: "18:00", timezone: "Europe/Moscow", enabled: 1 } }, 200, headers);
  }
  if (path === "/api/v1/reminder-settings/me" && method === "PUT") {
    const auth = await requireUser(request, env, headers);
    if (auth.response) return auth.response;
    const csrfError = requireCsrf(request, auth.user, headers);
    if (csrfError) return csrfError;
    const body = await readJson(request);
    if (!body || !/^([01]\d|2[0-3]):[0-5]\d$/.test(body.reminderTime || "") ||
        (body.enabled !== undefined && typeof body.enabled !== "boolean")) {
      return error("VALIDATION_ERROR", "Укажите время в формате ЧЧ:ММ и настройку включения", 400, headers);
    }
    const enabled = body.enabled !== false;
    const statements = [
      env.DB.prepare("INSERT INTO user_reminder_preferences(user_id,reminder_time,timezone,enabled,updated_at) VALUES(?,?,'Europe/Moscow',?,strftime('%Y-%m-%dT%H:%M:%fZ','now')) ON CONFLICT(user_id) DO UPDATE SET reminder_time=excluded.reminder_time,timezone='Europe/Moscow',enabled=excluded.enabled,updated_at=excluded.updated_at")
        .bind(auth.user.id, body.reminderTime, enabled ? 1 : 0)
    ];
    if (enabled) {
      statements.push(env.DB.prepare(
        "UPDATE reminders SET scheduled_at=strftime('%Y-%m-%dT%H:%M:%fZ',bundle_date || 'T' || ? || ':00','-3 hours'),sent_at=NULL WHERE user_id=? AND reminder_type='ad_day' AND bundle_date>=strftime('%Y-%m-%d','now','+3 hours') AND status='pending' AND sent_at IS NULL"
      ).bind(body.reminderTime, auth.user.id));
    } else {
      statements.push(env.DB.prepare(
        "UPDATE reminders SET status='cancelled',bundle_date=NULL,sent_at=NULL WHERE user_id=? AND reminder_type='ad_day' AND status IN ('pending','snoozed')"
      ).bind(auth.user.id));
      statements.push(env.DB.prepare(
        "DELETE FROM reminder_items WHERE reminder_id IN (SELECT id FROM reminders WHERE user_id=? AND reminder_type='ad_day' AND status='cancelled' AND bundle_date IS NULL)"
      ).bind(auth.user.id));
    }
    statements.push(env.DB.prepare("INSERT INTO audit_log(id,actor_user_id,action,entity_type,entity_id,details_json) VALUES(?,?,'reminders.settings_update','user',?,?)")
      .bind(id(), auth.user.id, auth.user.id, JSON.stringify({ reminderTime: body.reminderTime, enabled })));
    await env.DB.batch(statements);
    return response({ ok: true, settings: { reminderTime: body.reminderTime, timezone: "Europe/Moscow", enabled: enabled ? 1 : 0 } }, 200, headers);
  }
  if (path === "/api/v1/reminders" && method === "GET") {
    const auth = await requireUser(request, env, headers);
    if (auth.response) return auth.response;
    const rows = await env.DB.prepare("SELECT r.id,r.schedule_item_id AS scheduleItemId,r.reminder_type AS reminderType,r.scheduled_at AS scheduledAt,r.bundle_date AS bundleDate,r.status FROM reminders r WHERE r.user_id=? AND r.status IN ('pending','snoozed') AND r.scheduled_at<=strftime('%Y-%m-%dT%H:%M:%fZ','now') ORDER BY r.scheduled_at LIMIT 100")
      .bind(auth.user.id).all();
    const reminders = rows.results || [];
    if (reminders.length) {
      const ids = reminders.map(item => item.id);
      const marks = ids.map(() => "?").join(",");
      const itemRows = await env.DB.prepare(
        "SELECT ri.reminder_id AS reminderId,s.id AS scheduleItemId,s.scheduled_date AS adDate,s.placement,s.material_type AS materialType,s.status AS taskStatus,p.name AS project FROM reminder_items ri JOIN schedule_items s ON s.id=ri.schedule_item_id JOIN projects p ON p.id=s.project_id WHERE ri.reminder_id IN (" + marks + ") UNION ALL SELECT r.id AS reminderId,s.id AS scheduleItemId,s.scheduled_date AS adDate,s.placement,s.material_type AS materialType,s.status AS taskStatus,p.name AS project FROM reminders r JOIN schedule_items s ON s.id=r.schedule_item_id JOIN projects p ON p.id=s.project_id WHERE r.id IN (" + marks + ") AND NOT EXISTS (SELECT 1 FROM reminder_items ri WHERE ri.reminder_id=r.id)"
      ).bind(...ids, ...ids).all();
      const grouped = new Map();
      for (const item of itemRows.results || []) {
        if (!grouped.has(item.reminderId)) grouped.set(item.reminderId, []);
        grouped.get(item.reminderId).push({
          id: item.scheduleItemId, date: item.adDate, placement: item.placement,
          materialType: item.materialType, status: item.taskStatus, project: item.project
        });
      }
      for (const reminder of reminders) {
        reminder.items = grouped.get(reminder.id) || [];
        reminder.timezone = "Europe/Moscow";
        reminder.timezoneLabel = "МСК";
      }
    }
    return response({ ok: true, reminders }, 200, headers);
  }
  const reminderActionMatch = path.match(/^\/api\/v1\/reminders\/([^/]+)\/(snooze|dismiss)$/);
  if (reminderActionMatch && method === "POST") {
    const auth = await requireUser(request, env, headers);
    if (auth.response) return auth.response;
    const csrfError = requireCsrf(request, auth.user, headers);
    if (csrfError) return csrfError;
    const reminderId = decodeURIComponent(reminderActionMatch[1]);
    const action = reminderActionMatch[2];
    const current = await env.DB.prepare("SELECT id,user_id,status FROM reminders WHERE id=?")
      .bind(reminderId).first();
    if (!current || current.user_id !== auth.user.id) return error("NOT_FOUND", "Напоминание не найдено", 404, headers);
    if (!["pending", "snoozed"].includes(current.status)) return error("REMINDER_CLOSED", "Напоминание уже закрыто", 409, headers);
    if (action === "dismiss") {
      const dismissed = await env.DB.prepare("UPDATE reminders SET status='dismissed' WHERE id=? AND user_id=? AND status IN ('pending','snoozed')")
        .bind(reminderId, auth.user.id).run();
      if (!dismissed.meta || dismissed.meta.changes !== 1) return error("REMINDER_CLOSED", "Напоминание уже закрыто", 409, headers);
      await audit(env.DB, auth.user.id, "reminder.dismiss", "reminder", reminderId);
      return response({ ok: true, dismissed: true }, 200, headers);
    }
    const body = await readJson(request);
    let snoozeUntil;
    if (body && Number.isInteger(body.minutes) && [5, 15, 30, 60].includes(body.minutes)) {
      snoozeUntil = new Date(Date.now() + body.minutes * 60000).toISOString();
    } else if (body && typeof body.snoozeUntil === "string" && Number.isFinite(Date.parse(body.snoozeUntil)) &&
        Date.parse(body.snoozeUntil) > Date.now() && Date.parse(body.snoozeUntil) <= Date.now() + 7 * 86400000) {
      snoozeUntil = new Date(Date.parse(body.snoozeUntil)).toISOString();
    } else {
      return error("VALIDATION_ERROR", "Выберите 5, 15, 30 или 60 минут либо укажите время не дальше семи дней", 400, headers);
    }
    const batch = await env.DB.batch([
      env.DB.prepare("UPDATE reminders SET scheduled_at=?,status='pending',sent_at=NULL WHERE id=? AND user_id=? AND status IN ('pending','snoozed')")
        .bind(snoozeUntil, reminderId, auth.user.id),
      env.DB.prepare("INSERT INTO reminder_snoozes(id,reminder_id,user_id,snooze_until) SELECT ?,?,?,? WHERE changes()=1")
        .bind(id(), reminderId, auth.user.id, snoozeUntil),
      // Snoozing creates a new delivery cycle; otherwise already-sent device ledger rows suppress the push.
      env.DB.prepare("DELETE FROM push_reminder_deliveries WHERE reminder_id=? AND changes()=1")
        .bind(reminderId)
    ]);
    if (!batch[0] || !batch[0].meta || batch[0].meta.changes !== 1) return error("REMINDER_CLOSED", "Напоминание уже закрыто", 409, headers);
    await audit(env.DB, auth.user.id, "reminder.snooze", "reminder", reminderId, { snoozeUntil });
    return response({ ok: true, snoozedUntil: snoozeUntil }, 200, headers);
  }
  if (path === "/api/v1/projects" && method === "GET") {
    const auth = await requirePermission(request, env, "calendar.view", headers);
    if (auth.response) return auth.response;
    const rows = await env.DB.prepare("SELECT id,name,short_code AS shortCode FROM projects WHERE is_active=1 ORDER BY name").all();
    return response({ ok: true, projects: rows.results || [] }, 200, headers);
  }

  if (path === "/api/v1/files" && method === "POST") {
    const auth = await requirePermission(request, env, "materials.manage", headers);
    if (auth.response) return auth.response;
    const csrfError = requireCsrf(request, auth.user, headers);
    if (csrfError) return csrfError;
    if (!env.MEDIA) return error("MEDIA_DB_NOT_CONFIGURED", "Не подключена вторая база D1 для файлов", 503, headers);
    const body = await readJson(request);
    const allowedTypes = ["image/jpeg","image/png","image/webp","image/gif","video/mp4","video/webm","video/quicktime"];
    const name = typeof body?.fileName === "string" ? body.fileName.split(/[\\/]/).pop().replace(/[\u0000-\u001f\u007f]/g, "").trim().slice(0,255) : "";
    if (!name || !allowedTypes.includes(body?.contentType) || !Number.isInteger(body?.size) || body.size < 1 || body.size > 90 * 1024 * 1024) {
      return error("INVALID_FILE", "Допустимы изображения и видео до 90 МБ", 400, headers);
    }
    const uploadId = id();
    const key = "private/" + auth.user.id + "/" + uploadId;
    await env.DB.prepare(
      "INSERT INTO file_uploads(id,uploader_user_id,r2_key,original_name,declared_content_type,expected_size_bytes,expires_at) VALUES(?,?,?,?,?,?,strftime('%Y-%m-%dT%H:%M:%fZ','now','+30 minutes'))"
    ).bind(uploadId, auth.user.id, key, name, body.contentType, body.size).run();
    await audit(env.DB, auth.user.id, "file.upload_started", "file_upload", uploadId, { fileName: name, size: body.size });
    return response({ ok: true, uploadId, uploadUrl: "/api/v1/files/" + uploadId + "/content" }, 201, headers);
  }

  const fileContentMatch = path.match(/^\/api\/v1\/files\/([^/]+)\/content$/);
  if (fileContentMatch && method === "PUT") {
    const auth = await requirePermission(request, env, "materials.manage", headers);
    if (auth.response) return auth.response;
    const csrfError = requireCsrf(request, auth.user, headers);
    if (csrfError) return csrfError;
    if (!env.MEDIA) return error("MEDIA_DB_NOT_CONFIGURED", "Не подключена вторая база D1 для файлов", 503, headers);
    const uploadId = decodeURIComponent(fileContentMatch[1]);
    const upload = await env.DB.prepare(
      "SELECT id,r2_key,original_name,declared_content_type,expected_size_bytes FROM file_uploads WHERE id=? AND uploader_user_id=? AND status='pending' AND expires_at>strftime('%Y-%m-%dT%H:%M:%fZ','now')"
    ).bind(uploadId, auth.user.id).first();
    if (!upload) return error("UPLOAD_NOT_FOUND", "Загрузка не найдена или срок её действия истёк", 404, headers);
    if (!request.body) return error("EMPTY_FILE", "Файл не содержит данных", 400, headers);
    const incomingType = (request.headers.get("Content-Type") || "").split(";")[0].trim().toLowerCase();
    const incomingLength = Number(request.headers.get("Content-Length") || upload.expected_size_bytes);
    if (incomingType !== upload.declared_content_type || incomingLength !== upload.expected_size_bytes) {
      return error("FILE_METADATA_MISMATCH", "Тип или размер файла не совпадает с заявленными данными", 400, headers);
    }
    const [uploadStream, signatureStream] = request.body.tee();
    if (!await matchesFileSignature(signatureStream, upload.declared_content_type)) {
      await uploadStream.cancel();
      return error("FILE_SIGNATURE_MISMATCH", "Содержимое файла не соответствует заявленному типу", 400, headers);
    }
    const fileId = uploadId;
    let object;
    try {
      object = await storeMediaObject(env,fileId,uploadStream,upload.expected_size_bytes,upload.declared_content_type);
    } catch (err) {
      await env.DB.prepare("UPDATE file_uploads SET status='failed',failure_code=? WHERE id=? AND status='pending'")
        .bind(err?.message === "FILE_SIZE_MISMATCH" ? "SIZE_MISMATCH" : "MEDIA_STORAGE_FAILED",uploadId).run();
      return error("MEDIA_STORAGE_FAILED","Не удалось сохранить файл во второй базе D1. Проверьте свободное место и повторите загрузку.",507,headers);
    }
    const saved = await env.DB.batch([
      env.DB.prepare(
        "INSERT INTO files(id,r2_key,original_name,content_type,size_bytes,uploaded_by) SELECT ?,?,?,?,?,? WHERE EXISTS (SELECT 1 FROM file_uploads WHERE id=? AND uploader_user_id=? AND status='pending' AND expires_at>strftime('%Y-%m-%dT%H:%M:%fZ','now'))"
      ).bind(fileId, "d1://" + fileId, upload.original_name, upload.declared_content_type, object.size, auth.user.id, uploadId, auth.user.id),
      env.DB.prepare(
        "UPDATE file_uploads SET status='uploaded',file_id=?,actual_content_type=?,actual_size_bytes=?,uploaded_at=strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id=? AND uploader_user_id=? AND status='pending' AND expires_at>strftime('%Y-%m-%dT%H:%M:%fZ','now')"
      ).bind(fileId, upload.declared_content_type, object.size, uploadId, auth.user.id)
    ]);
    if (!saved[0]?.meta?.changes || !saved[1]?.meta?.changes) {
      await deleteMediaObject(env,fileId);
      await env.DB.prepare("UPDATE file_uploads SET status='failed',failure_code='UPLOAD_RACE' WHERE id=? AND status='pending'").bind(uploadId).run();
      return error("UPLOAD_CONFLICT", "Загрузка уже завершилась или была отменена", 409, headers);
    }
    await audit(env.DB, auth.user.id, "file.uploaded", "file", fileId, { uploadId, size: object.size });
    return response({ ok: true, fileId, fileName: upload.original_name, contentType: upload.declared_content_type, size: object.size }, 201, headers);
  }

  const fileContentGetMatch = path.match(/^\/api\/v1\/files\/([^/]+)\/content$/);
  if (fileContentGetMatch && method === "GET") {
    const auth = await requirePermission(request, env, "files.download", headers);
    if (auth.response) return auth.response;
    if (!env.MEDIA) return error("MEDIA_DB_NOT_CONFIGURED", "Не подключена вторая база D1 для файлов", 503, headers);
    const fileId = decodeURIComponent(fileContentGetMatch[1]);
    const file = await env.DB.prepare("SELECT id,original_name,content_type,size_bytes FROM files WHERE id=?").bind(fileId).first();
    if (!file) return error("NOT_FOUND", "Файл не найден", 404, headers);
    const media = await env.MEDIA.prepare("SELECT chunk_count FROM media_objects WHERE file_id=?").bind(fileId).first();
    if (!media) return error("FILE_OBJECT_MISSING", "Файл отсутствует во второй базе D1", 404, headers);
    return new Response(mediaReadableStream(env,fileId,media.chunk_count), { status: 200, headers: {
      ...headers, "content-type": file.content_type, "content-length": String(file.size_bytes),
      "content-disposition": "inline; filename*=UTF-8''" + encodeURIComponent(file.original_name),
      "cache-control": "private, no-store", "x-content-type-options": "nosniff"
    }});
  }

  const fileMatch = path.match(/^\/api\/v1\/files\/([^/]+)$/);
  if (fileMatch && method === "DELETE") {
    const auth = await requirePermission(request, env, "materials.manage", headers);
    if (auth.response) return auth.response;
    const csrfError = requireCsrf(request, auth.user, headers);
    if (csrfError) return csrfError;
    if (!env.MEDIA) return error("MEDIA_DB_NOT_CONFIGURED", "Не подключена вторая база D1 для файлов", 503, headers);
    const fileId = decodeURIComponent(fileMatch[1]);
    const file = await env.DB.prepare("SELECT id FROM files WHERE id=?").bind(fileId).first();
    if (!file) return error("NOT_FOUND", "Файл не найден", 404, headers);
    const usage = await env.DB.prepare("SELECT COUNT(*) AS count FROM materials WHERE file_id=?").bind(fileId).first();
    if (usage?.count) return error("FILE_IN_USE", "Файл используется материалом. Удалите или замените материал.", 409, headers);
    await deleteMediaObject(env,fileId);
    await env.DB.batch([
      env.DB.prepare("UPDATE file_uploads SET status='deleting',file_id=NULL WHERE file_id=?").bind(fileId),
      env.DB.prepare("DELETE FROM files WHERE id=?").bind(fileId)
    ]);
    await audit(env.DB, auth.user.id, "file.deleted", "file", fileId);
    return response({ ok: true }, 200, headers);
  }

  if (path === "/api/v1/materials" && method === "GET") {
    const auth = await requirePermission(request, env, "materials.view", headers);
    if (auth.response) return auth.response;
    const date = url.searchParams.get("date") || "";
    if (date && !validDate(date)) return error("VALIDATION_ERROR", "Некорректная дата", 400, headers);
    const rows = await env.DB.prepare(
      "SELECT m.id,m.scheduled_date AS date,m.project_id AS projectId,p.name AS project,m.placement,m.material_type AS materialType,m.ad_text AS adText,m.file_id AS fileId,f.original_name AS fileName,f.content_type AS contentType,f.size_bytes AS size FROM materials m JOIN projects p ON p.id=m.project_id LEFT JOIN files f ON f.id=m.file_id WHERE (?='' OR m.scheduled_date=?) ORDER BY m.scheduled_date,m.placement,p.name"
    ).bind(date, date).all();
    return response({ ok: true, materials: rows.results || [] }, 200, headers);
  }

  if (path === "/api/v1/materials" && method === "POST") {
    const auth = await requirePermission(request, env, "materials.manage", headers);
    if (auth.response) return auth.response;
    const csrfError = requireCsrf(request, auth.user, headers);
    if (csrfError) return csrfError;
    const body = await readJson(request);
    if (!body || !validDate(body.date) || !["story","feed"].includes(body.placement) ||
        !["banner","video","adbanner","photo"].includes(body.materialType) || typeof body.projectId !== "string" ||
        typeof body.fileId !== "string" || !body.fileId.trim()) {
      return error("VALIDATION_ERROR", "Укажите дату, проект, размещение, формат и загруженный файл", 400, headers);
    }
    if (!((body.placement === "story" && ["banner","video"].includes(body.materialType)) ||
          (body.placement === "feed" && ["adbanner","photo"].includes(body.materialType)))) {
      return error("FORMAT_MISMATCH", "Для Stories доступны баннер и видео, для Feed — рекламный баннер и фото", 400, headers);
    }
    const adText = typeof body.adText === "string" ? body.adText.trim() : "";
    if (body.placement === "feed" && !adText) return error("AD_TEXT_REQUIRED", "Для Feed обязателен рекламный текст", 400, headers);
    const project = await env.DB.prepare("SELECT id FROM projects WHERE id=? AND is_active=1").bind(body.projectId).first();
    if (!project) return error("INVALID_PROJECT", "Проект не найден или отключён", 400, headers);
    const file = await env.DB.prepare("SELECT id,content_type FROM files WHERE id=?").bind(body.fileId).first();
    if (!file) return error("INVALID_FILE", "Файл не найден или ещё не загружен", 400, headers);
    const isImage = file.content_type.startsWith("image/");
    const isVideo = file.content_type.startsWith("video/");
    if ((body.placement === "feed" && !isImage) ||
        (body.placement === "story" && body.materialType === "banner" && !isImage) ||
        (body.placement === "story" && body.materialType === "video" && !isVideo)) {
      return error("FILE_FORMAT_MISMATCH", "Тип файла не соответствует выбранному формату размещения", 400, headers);
    }
    const materialId = id();
    await env.DB.batch([
      env.DB.prepare("INSERT INTO materials(id,project_id,placement,material_type,ad_text,file_id,scheduled_date,created_by) VALUES(?,?,?,?,?,?,?,?)")
        .bind(materialId, body.projectId, body.placement, body.materialType, adText, body.fileId, body.date, auth.user.id),
      env.DB.prepare("UPDATE schedule_items SET material_id=?,version=version+1,updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE scheduled_date=? AND project_id=? AND placement=? AND material_type=? AND status NOT IN ('published','cancelled')")
        .bind(materialId, body.date, body.projectId, body.placement, body.materialType),
      env.DB.prepare("INSERT INTO audit_log(id,actor_user_id,action,entity_type,entity_id,details_json) VALUES(?,?,'material.created','material',?,?)")
        .bind(id(), auth.user.id, materialId, JSON.stringify({ date: body.date, projectId: body.projectId, placement: body.placement, materialType: body.materialType, fileId: body.fileId }))
    ]);
    return response({ ok: true, material: { id: materialId, date: body.date, projectId: body.projectId, placement: body.placement, materialType: body.materialType, adText, fileId: body.fileId } }, 201, headers);
  }

  const materialMatch = path.match(/^\/api\/v1\/materials\/([^/]+)$/);
  if (materialMatch && method === "PATCH") {
    const auth = await requirePermission(request, env, "materials.manage", headers);
    if (auth.response) return auth.response;
    const csrfError = requireCsrf(request, auth.user, headers);
    if (csrfError) return csrfError;
    const materialId = decodeURIComponent(materialMatch[1]);
    const current = await env.DB.prepare("SELECT id,scheduled_date,project_id,placement,material_type,ad_text,file_id FROM materials WHERE id=?").bind(materialId).first();
    if (!current) return error("NOT_FOUND", "Материал не найден", 404, headers);
    const body = await readJson(request);
    if (!body) return error("VALIDATION_ERROR", "Некорректные данные материала", 400, headers);
    const date = body.date ?? current.scheduled_date;
    const projectId = body.projectId ?? current.project_id;
    const placement = body.placement ?? current.placement;
    const materialType = body.materialType ?? current.material_type;
    const adText = body.adText === undefined ? current.ad_text : String(body.adText).trim();
    const fileId = body.fileId ?? current.file_id;
    if (!validDate(date) || !["story","feed"].includes(placement) ||
        !((placement === "story" && ["banner","video"].includes(materialType)) ||
          (placement === "feed" && ["adbanner","photo"].includes(materialType))) ||
        (placement === "feed" && !adText)) return error("VALIDATION_ERROR", "Проверьте дату, формат и рекламный текст", 400, headers);
    const project = await env.DB.prepare("SELECT id FROM projects WHERE id=? AND is_active=1").bind(projectId).first();
    const file = await env.DB.prepare("SELECT id,content_type FROM files WHERE id=?").bind(fileId).first();
    if (!project || !file) return error("INVALID_REFERENCE", "Проект или файл не найден", 400, headers);
    const isImage = file.content_type.startsWith("image/"), isVideo = file.content_type.startsWith("video/");
    if ((placement === "feed" && !isImage) || (placement === "story" && materialType === "banner" && !isImage) ||
        (placement === "story" && materialType === "video" && !isVideo)) return error("FILE_FORMAT_MISMATCH", "Тип файла не соответствует выбранному формату размещения", 400, headers);
    if (current.file_id && current.file_id !== fileId && !env.MEDIA) return error("MEDIA_DB_NOT_CONFIGURED", "Не подключена вторая база D1 для файлов", 503, headers);
    await env.DB.batch([
      env.DB.prepare("UPDATE materials SET scheduled_date=?,project_id=?,placement=?,material_type=?,ad_text=?,file_id=?,updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id=?")
        .bind(date, projectId, placement, materialType, adText, fileId, materialId),
      env.DB.prepare("UPDATE schedule_items SET material_id=NULL,version=version+1,updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE material_id=?")
        .bind(materialId),
      env.DB.prepare("UPDATE schedule_items SET material_id=?,version=version+1,updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE scheduled_date=? AND project_id=? AND placement=? AND material_type=? AND status NOT IN ('published','cancelled')")
        .bind(materialId, date, projectId, placement, materialType),
      env.DB.prepare("INSERT INTO audit_log(id,actor_user_id,action,entity_type,entity_id,details_json) VALUES(?,?,'material.updated','material',?,?)")
        .bind(id(), auth.user.id, materialId, JSON.stringify({ date, projectId, placement, materialType, fileId }))
    ]);
    if (current.file_id && current.file_id !== fileId) {
      const usage = await env.DB.prepare("SELECT COUNT(*) AS count FROM materials WHERE file_id=?").bind(current.file_id).first();
      if (!usage?.count) {
        const oldFile = await env.DB.prepare("SELECT id FROM files WHERE id=?").bind(current.file_id).first();
        if (oldFile) {
          await deleteMediaObject(env,current.file_id);
          await env.DB.batch([
            env.DB.prepare("UPDATE file_uploads SET status='deleting',file_id=NULL WHERE file_id=?").bind(current.file_id),
            env.DB.prepare("DELETE FROM files WHERE id=?").bind(current.file_id)
          ]);
        }
      }
    }
    return response({ ok: true, material: { id: materialId, date, projectId, placement, materialType, adText, fileId } }, 200, headers);
  }

  if (materialMatch && method === "DELETE") {
    const auth = await requirePermission(request, env, "materials.manage", headers);
    if (auth.response) return auth.response;
    const csrfError = requireCsrf(request, auth.user, headers);
    if (csrfError) return csrfError;
    const materialId = decodeURIComponent(materialMatch[1]);
    const current = await env.DB.prepare("SELECT id,file_id FROM materials WHERE id=?").bind(materialId).first();
    if (!current) return error("NOT_FOUND", "Материал не найден", 404, headers);
    if (current.file_id && !env.MEDIA) return error("MEDIA_DB_NOT_CONFIGURED", "Не подключена вторая база D1 для файлов", 503, headers);
    await env.DB.prepare("DELETE FROM materials WHERE id=?").bind(materialId).run();
    if (current.file_id) {
      const usage = await env.DB.prepare("SELECT COUNT(*) AS count FROM materials WHERE file_id=?").bind(current.file_id).first();
      if (!usage?.count) {
        const file = await env.DB.prepare("SELECT id FROM files WHERE id=?").bind(current.file_id).first();
        if (file && env.MEDIA) await deleteMediaObject(env,current.file_id);
        if (file) await env.DB.batch([
          env.DB.prepare("UPDATE file_uploads SET status='deleting',file_id=NULL WHERE file_id=?").bind(current.file_id),
          env.DB.prepare("DELETE FROM files WHERE id=?").bind(current.file_id)
        ]);
      }
    }
    await audit(env.DB, auth.user.id, "material.deleted", "material", materialId);
    return response({ ok: true }, 200, headers);
  }

  const scheduleMatch = path.match(/^\/api\/v1\/schedule-items\/([^/]+)$/);
  if (scheduleMatch && method === "PATCH") {
    const auth = await requirePermission(request, env, "calendar.manage", headers);
    if (auth.response) return auth.response;
    const csrfError = requireCsrf(request, auth.user, headers);
    if (csrfError) return csrfError;
    const body = await readJson(request);
    if (!body || !Number.isInteger(body.expectedVersion) || body.expectedVersion < 1) {
      return error("VALIDATION_ERROR", "Ожидаемая версия записи обязательна", 400, headers);
    }
    const allowedKeys = ["projectId", "placement", "materialType", "assigneeId", "reason", "expectedVersion"];
    if (Object.keys(body).some(key => !allowedKeys.includes(key))) {
      return error("VALIDATION_ERROR", "Запрос содержит неподдерживаемые поля", 400, headers);
    }
    const hasProject = Object.prototype.hasOwnProperty.call(body, "projectId");
    const hasPlacement = Object.prototype.hasOwnProperty.call(body, "placement");
    const hasMaterial = Object.prototype.hasOwnProperty.call(body, "materialType");
    const hasAssignee = Object.prototype.hasOwnProperty.call(body, "assigneeId");
    if (!hasProject && !hasPlacement && !hasMaterial && !hasAssignee) {
      return error("VALIDATION_ERROR", "Не указано ни одного поля для изменения", 400, headers);
    }
    if (body.reason !== undefined && (typeof body.reason !== "string" || body.reason.length > 500)) {
      return error("VALIDATION_ERROR", "Причина не должна превышать 500 символов", 400, headers);
    }
    const itemId = decodeURIComponent(scheduleMatch[1]);
    const current = await env.DB.prepare("SELECT id,project_id,scheduled_date,placement,material_type,assignee_id,original_assignee_id,assignment_locked,status,version FROM schedule_items WHERE id=?")
      .bind(itemId).first();
    if (!current) return error("NOT_FOUND", "Запись календаря не найдена", 404, headers);
    if (current.version !== body.expectedVersion) {
      return error("VERSION_CONFLICT", "Запись уже изменена другим пользователем. Обновите календарь.", 409, headers);
    }
    let projectId = current.project_id;
    let placement = current.placement;
    let materialType = current.material_type;
    let assigneeId = current.assignee_id;
    if (hasProject) {
      if (typeof body.projectId !== "string" || !body.projectId.trim()) return error("VALIDATION_ERROR", "Некорректный проект", 400, headers);
      const project = await env.DB.prepare("SELECT id FROM projects WHERE id=? AND is_active=1").bind(body.projectId).first();
      if (!project) return error("INVALID_PROJECT", "Проект не найден или отключён", 400, headers);
      projectId = project.id;
    }
    if (hasPlacement) {
      if (!["story", "feed"].includes(body.placement)) return error("INVALID_PLACEMENT", "Размещение должно быть story или feed", 400, headers);
      placement = body.placement;
    }
    if (hasMaterial) {
      if (!["banner", "video", "adbanner", "photo"].includes(body.materialType)) return error("INVALID_MATERIAL_TYPE", "Недопустимый формат материала", 400, headers);
      materialType = body.materialType;
    }
    if (!((placement === "story" && ["banner", "video"].includes(materialType)) ||
          (placement === "feed" && ["adbanner", "photo"].includes(materialType)))) {
      return error("FORMAT_MISMATCH", "Для Stories доступны баннер и видео, для Feed — рекламный баннер и фото", 400, headers);
    }
    if (hasAssignee) {
      if (body.assigneeId !== null && (typeof body.assigneeId !== "string" || !body.assigneeId.trim())) {
        return error("VALIDATION_ERROR", "Некорректный ответственный", 400, headers);
      }
      if (body.assigneeId !== null) {
        const assignee = await env.DB.prepare("SELECT id FROM users WHERE id=? AND is_active=1").bind(body.assigneeId).first();
        if (!assignee) return error("INVALID_ASSIGNEE", "Участник не найден или отключён", 400, headers);
      }
      assigneeId = body.assigneeId;
    }
    const duplicateSlot = await env.DB.prepare("SELECT id FROM schedule_items WHERE scheduled_date=? AND placement=? AND project_id=? AND material_type=? AND id<>?")
      .bind(current.scheduled_date, placement, projectId, materialType, itemId).first();
    if (duplicateSlot) return error("SLOT_CONFLICT", "Такой слот уже занят другим назначением", 409, headers);
    let nextStatus = current.status;
    if (hasAssignee && assigneeId && current.status === "planned") nextStatus = "assigned";
    if (hasAssignee && !assigneeId && current.status === "assigned") nextStatus = "planned";
    const oldValues = {
      projectId: current.project_id, placement: current.placement, materialType: current.material_type,
      assigneeId: current.assignee_id, status: current.status, assignmentLocked: !!current.assignment_locked, version: current.version
    };
    const newValues = {
      projectId, placement, materialType, assigneeId, status: nextStatus, assignmentLocked: true, version: current.version + 1
    };
    const assignments = [];
    const values = [];
    if (hasProject) { assignments.push("project_id=?"); values.push(projectId); }
    if (hasPlacement) { assignments.push("placement=?"); values.push(placement); }
    if (hasMaterial) { assignments.push("material_type=?"); values.push(materialType); }
    if (hasAssignee) {
      assignments.push("original_assignee_id=COALESCE(original_assignee_id,assignee_id)");
      assignments.push("assignee_id=?");
      values.push(assigneeId);
    }
    if (nextStatus !== current.status) { assignments.push("status=?"); values.push(nextStatus); }
    assignments.push("assignment_locked=1");
    assignments.push("version=version+1");
    assignments.push("updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now')");
    const updateSql = "UPDATE schedule_items SET " + assignments.join(",") + " WHERE id=? AND version=?";
    const historySql = "INSERT INTO schedule_item_history(id,schedule_item_id,actor_user_id,change_type,old_values_json,new_values_json,reason) SELECT ?,?,?, 'manual_update',?,?,? WHERE changes()=1";
    const auditSql = "INSERT INTO audit_log(id,actor_user_id,action,entity_type,entity_id,details_json) SELECT ?,?,'schedule.manual_update','schedule_item',?,? WHERE changes()=1";
    const reminderCleanup = hasAssignee && assigneeId !== current.assignee_id ? [
      env.DB.prepare("UPDATE reminders SET status='cancelled',bundle_date=NULL,sent_at=NULL WHERE schedule_item_id=? AND status IN ('pending','snoozed') AND EXISTS (SELECT 1 FROM schedule_items WHERE id=? AND version=? AND assignee_id IS ?)")
        .bind(itemId, itemId, body.expectedVersion + 1, assigneeId),
      env.DB.prepare("DELETE FROM reminder_items WHERE schedule_item_id=? AND EXISTS (SELECT 1 FROM schedule_items WHERE id=? AND version=? AND assignee_id IS ?)")
        .bind(itemId, itemId, body.expectedVersion + 1, assigneeId),
      env.DB.prepare("UPDATE reminders SET status='cancelled',bundle_date=NULL,sent_at=NULL WHERE bundle_date IS NOT NULL AND status IN ('pending','snoozed') AND NOT EXISTS (SELECT 1 FROM reminder_items ri WHERE ri.reminder_id=reminders.id) AND EXISTS (SELECT 1 FROM schedule_items WHERE id=? AND version=? AND assignee_id IS ?)")
        .bind(itemId, body.expectedVersion + 1, assigneeId)
    ] : [];
    const batch = await env.DB.batch([
      env.DB.prepare(updateSql).bind(...values, itemId, body.expectedVersion),
      env.DB.prepare(historySql).bind(id(), itemId, auth.user.id, JSON.stringify(oldValues), JSON.stringify(newValues), body.reason || null),
      env.DB.prepare(auditSql).bind(id(), auth.user.id, itemId, JSON.stringify({ oldValues, newValues, reason: body.reason || null })),
      ...(nextStatus !== current.status ? [env.DB.prepare(
        "INSERT INTO task_status_history(id,schedule_item_id,old_status,new_status,changed_by,note) SELECT ?,?,?,?,?,? WHERE EXISTS (SELECT 1 FROM schedule_items WHERE id=? AND version=? AND status=?)"
      ).bind(id(), itemId, current.status, nextStatus, auth.user.id, "Статус изменён при назначении ответственного", itemId, body.expectedVersion + 1, nextStatus)] : []),
      ...reminderCleanup
    ]);
    if (!batch[0] || !batch[0].meta || batch[0].meta.changes !== 1) {
      return error("VERSION_CONFLICT", "Запись уже изменена другим пользователем. Обновите календарь.", 409, headers);
    }
    return response({ ok: true, item: { id: itemId, ...newValues } }, 200, headers);
  }
  const transferMatch = path.match(/^\/api\/v1\/schedule-items\/([^/]+)\/transfer$/);
  if (transferMatch && method === "POST") {
    const auth = await requirePermission(request, env, "tasks.transfer", headers);
    if (auth.response) return auth.response;
    const csrfError = requireCsrf(request, auth.user, headers);
    if (csrfError) return csrfError;
    const body = await readJson(request);
    if (!body || !Number.isInteger(body.expectedVersion) || body.expectedVersion < 1 ||
        typeof body.toUserId !== "string" || !body.toUserId.trim() ||
        typeof body.reason !== "string" || !body.reason.trim() || body.reason.trim().length > 500) {
      return error("VALIDATION_ERROR", "Укажите получателя, причину передачи и ожидаемую версию записи", 400, headers);
    }
    const itemId = decodeURIComponent(transferMatch[1]);
    const current = await env.DB.prepare("SELECT id,assignee_id,original_assignee_id,status,version FROM schedule_items WHERE id=?")
      .bind(itemId).first();
    if (!current) return error("NOT_FOUND", "Задача не найдена", 404, headers);
    if (current.version !== body.expectedVersion) {
      return error("VERSION_CONFLICT", "Задача уже изменена другим пользователем. Обновите календарь.", 409, headers);
    }
    if (["published", "cancelled"].includes(current.status)) {
      return error("INVALID_STATUS", "Опубликованную или отменённую задачу нельзя передать", 409, headers);
    }
    if (current.assignee_id === body.toUserId) {
      return error("SAME_ASSIGNEE", "Задача уже назначена этому участнику", 400, headers);
    }
    const recipient = await env.DB.prepare("SELECT id FROM users WHERE id=? AND is_active=1").bind(body.toUserId).first();
    if (!recipient) return error("INVALID_ASSIGNEE", "Получатель не найден или отключён", 400, headers);
    const oldValues = {
      assigneeId: current.assignee_id, status: current.status, version: current.version,
      originalAssigneeId: current.original_assignee_id
    };
    const newValues = {
      assigneeId: recipient.id, status: "transferred", version: current.version + 1,
      originalAssigneeId: current.original_assignee_id || current.assignee_id, assignmentLocked: true
    };
    const transferUpdate = "UPDATE schedule_items SET original_assignee_id=COALESCE(original_assignee_id,assignee_id),assignee_id=?,status='transferred',assignment_locked=1,version=version+1,updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id=? AND version=?";
    const transferInsert = "INSERT INTO transfers(id,schedule_item_id,from_user_id,to_user_id,transferred_by,reason) SELECT ?,?,?,?,?,? WHERE changes()=1";
    const statusInsert = "INSERT INTO task_status_history(id,schedule_item_id,old_status,new_status,changed_by,note) SELECT ?,?,?,'transferred',?,? WHERE changes()=1";
    const historyInsert = "INSERT INTO schedule_item_history(id,schedule_item_id,actor_user_id,change_type,old_values_json,new_values_json,reason) SELECT ?,?,?, 'transfer',?,?,? WHERE changes()=1";
    const auditInsert = "INSERT INTO audit_log(id,actor_user_id,action,entity_type,entity_id,details_json) SELECT ?,?,'task.transfer','schedule_item',?,? WHERE changes()=1";
    const batch = await env.DB.batch([
      env.DB.prepare(transferUpdate).bind(recipient.id, itemId, body.expectedVersion),
      env.DB.prepare(transferInsert).bind(id(), itemId, current.assignee_id, recipient.id, auth.user.id, body.reason.trim()),
      env.DB.prepare(statusInsert).bind(id(), itemId, current.status, auth.user.id, body.reason.trim()),
      env.DB.prepare(historyInsert).bind(id(), itemId, auth.user.id, JSON.stringify(oldValues), JSON.stringify(newValues), body.reason.trim()),
      env.DB.prepare(auditInsert).bind(id(), auth.user.id, itemId, JSON.stringify({ oldValues, newValues, reason: body.reason.trim() })),
      env.DB.prepare("UPDATE reminders SET status='cancelled',bundle_date=NULL,sent_at=NULL WHERE schedule_item_id=? AND status IN ('pending','snoozed') AND EXISTS (SELECT 1 FROM schedule_items WHERE id=? AND version=? AND assignee_id=? AND status='transferred')").bind(itemId, itemId, body.expectedVersion + 1, recipient.id),
      env.DB.prepare("DELETE FROM reminder_items WHERE schedule_item_id=? AND EXISTS (SELECT 1 FROM schedule_items WHERE id=? AND version=? AND assignee_id=? AND status='transferred')").bind(itemId, itemId, body.expectedVersion + 1, recipient.id),
      env.DB.prepare("UPDATE reminders SET status='cancelled',bundle_date=NULL,sent_at=NULL WHERE bundle_date IS NOT NULL AND status IN ('pending','snoozed') AND NOT EXISTS (SELECT 1 FROM reminder_items ri WHERE ri.reminder_id=reminders.id) AND EXISTS (SELECT 1 FROM schedule_items WHERE id=? AND version=? AND assignee_id=? AND status='transferred')").bind(itemId, body.expectedVersion + 1, recipient.id)
    ]);
    if (!batch[0] || !batch[0].meta || batch[0].meta.changes !== 1) {
      return error("VERSION_CONFLICT", "Задача уже изменена другим пользователем. Обновите календарь.", 409, headers);
    }
    return response({ ok: true, item: { id: itemId, ...newValues } }, 200, headers);
  }
  const statusMatch = path.match(/^\/api\/v1\/schedule-items\/([^/]+)\/status$/);
  if (statusMatch && method === "POST") {
    const body = await readJson(request);
    if (!body || !Number.isInteger(body.expectedVersion) || body.expectedVersion < 1 ||
        !["assigned", "published", "cancelled"].includes(body.status)) {
      return error("VALIDATION_ERROR", "Укажите допустимое действие и ожидаемую версию записи", 400, headers);
    }
    const permission = body.status === "published" ? "tasks.confirm_publish" : "tasks.update_status";
    const auth = await requirePermission(request, env, permission, headers);
    if (auth.response) return auth.response;
    const csrfError = requireCsrf(request, auth.user, headers);
    if (csrfError) return csrfError;
    if (body.reason !== undefined && (typeof body.reason !== "string" || body.reason.trim().length > 500)) {
      return error("VALIDATION_ERROR", "Причина не должна превышать 500 символов", 400, headers);
    }
    const itemId = decodeURIComponent(statusMatch[1]);
    const current = await env.DB.prepare("SELECT id,status,assignee_id,version,manually_confirmed FROM schedule_items WHERE id=?")
      .bind(itemId).first();
    if (!current) return error("NOT_FOUND", "Задача не найдена", 404, headers);
    if (current.version !== body.expectedVersion) {
      return error("VERSION_CONFLICT", "Задача уже изменена. Обновите календарь.", 409, headers);
    }
    const allowed = (current.status === "planned" && ["assigned", "cancelled"].includes(body.status)) ||
      (current.status === "transferred" && ["assigned", "cancelled"].includes(body.status)) ||
      (current.status === "assigned" && ["published", "cancelled"].includes(body.status));
    if (!allowed) {
      return error("INVALID_STATUS_TRANSITION", "Такой переход статуса не разрешён", 409, headers);
    }
    if (body.status === "assigned" && !current.assignee_id) {
      return error("ASSIGNEE_REQUIRED", "Сначала назначьте ответственного", 409, headers);
    }
    if (body.status === "assigned" && current.status === "transferred" &&
        current.assignee_id !== auth.user.id && !can(auth.user, "calendar.manage")) {
      return error("NOT_ASSIGNEE", "Принять переданную задачу может только назначенный ответственный", 403, headers);
    }
    if (body.status === "published" && current.manually_confirmed) {
      return error("ALREADY_PUBLISHED", "Публикация уже подтверждена", 409, headers);
    }
    if (body.status === "cancelled" && !body.reason?.trim()) {
      return error("REASON_REQUIRED", "Для отмены укажите причину", 400, headers);
    }
    const oldStatus = current.status;
    const confirmed = body.status === "published" ? 1 : 0;
    const updateSql = "UPDATE schedule_items SET status=?,manually_confirmed=?,version=version+1,updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id=? AND version=?";
    const statusSql = "INSERT INTO task_status_history(id,schedule_item_id,old_status,new_status,changed_by,note) SELECT ?,?,?,?,?,? WHERE changes()=1";
    const historySql = "INSERT INTO schedule_item_history(id,schedule_item_id,actor_user_id,change_type,old_values_json,new_values_json,reason) SELECT ?,?,?, 'status_change',?,?,? WHERE changes()=1";
    const auditSql = "INSERT INTO audit_log(id,actor_user_id,action,entity_type,entity_id,details_json) SELECT ?,?,?,'schedule_item',?,? WHERE changes()=1";
    const batch = await env.DB.batch([
      env.DB.prepare(updateSql).bind(body.status, confirmed, itemId, body.expectedVersion),
      env.DB.prepare(statusSql).bind(id(), itemId, oldStatus, body.status, auth.user.id, body.reason?.trim() || null),
      env.DB.prepare(historySql).bind(id(), itemId, auth.user.id, JSON.stringify({ status: oldStatus, manuallyConfirmed: !!current.manually_confirmed }), JSON.stringify({ status: body.status, manuallyConfirmed: !!confirmed }), body.reason?.trim() || null),
      env.DB.prepare(auditSql).bind(id(), auth.user.id, "schedule.status_change", itemId, JSON.stringify({ oldStatus, newStatus: body.status, reason: body.reason?.trim() || null })),
      ...(["published", "cancelled"].includes(body.status) ? [
        env.DB.prepare("UPDATE reminders SET status='cancelled' WHERE schedule_item_id=? AND status IN ('pending','snoozed') AND EXISTS (SELECT 1 FROM schedule_items WHERE id=? AND version=? AND status IN ('published','cancelled'))")
          .bind(itemId, itemId, body.expectedVersion + 1),
        env.DB.prepare("DELETE FROM reminder_items WHERE schedule_item_id=? AND EXISTS (SELECT 1 FROM schedule_items WHERE id=? AND version=? AND status IN ('published','cancelled'))")
          .bind(itemId, itemId, body.expectedVersion + 1),
        env.DB.prepare("UPDATE reminders SET status='cancelled' WHERE bundle_date IS NOT NULL AND status IN ('pending','snoozed') AND NOT EXISTS (SELECT 1 FROM reminder_items ri WHERE ri.reminder_id=reminders.id) AND EXISTS (SELECT 1 FROM schedule_items WHERE id=? AND version=? AND status IN ('published','cancelled'))")
          .bind(itemId, body.expectedVersion + 1)
      ] : [])
    ]);
    if (!batch[0] || !batch[0].meta || batch[0].meta.changes !== 1) {
      return error("VERSION_CONFLICT", "Задача уже изменена. Обновите календарь.", 409, headers);
    }
    return response({ ok: true, item: { id: itemId, status: body.status, manuallyConfirmed: !!confirmed, version: body.expectedVersion + 1 } }, 200, headers);
  }




  if (path === "/api/v1/telegram/webhook" && method === "POST") {
    if (!env.TELEGRAM_BOT_TOKEN || !env.TELEGRAM_WEBHOOK_SECRET ||
        !equalConstantTime(request.headers.get("X-Telegram-Bot-Api-Secret-Token") || "", env.TELEGRAM_WEBHOOK_SECRET)) {
      return error("UNAUTHORIZED", "Недействительный webhook secret", 401, headers);
    }
    const update = await readJson(request);
    const callback = update?.callback_query;
    if (callback?.id && callback?.from?.id && callback?.message?.chat?.id && typeof callback.data === "string") {
      const callbackChat = callback.message.chat;
      if (callbackChat.type !== "private") {
        await answerTelegramCallback(env, callback.id, "Действие доступно только в личном чате с ботом.");
        return response({ ok: true }, 200, headers);
      }
      const match = callback.data.match(/^reminder_snooze:([A-Za-z0-9_-]{1,48}):(5|15|30|60)$/);
      if (!match) {
        await answerTelegramCallback(env, callback.id, "Эта кнопка больше недоступна.");
        return response({ ok: true }, 200, headers);
      }
      const telegramId = String(callback.from.id);
      const chatId = String(callbackChat.id);
      const linked = await env.DB.prepare("SELECT user_id FROM telegram_accounts WHERE telegram_id=?")
        .bind(telegramId).first();
      if (!linked) {
        await answerTelegramCallback(env, callback.id, "Сначала привяжите Telegram к своему аккаунту планера.");
        return response({ ok: true }, 200, headers);
      }
      const reminderId = match[1];
      const minutes = Number(match[2]);
      const reminder = await env.DB.prepare("SELECT id,status FROM reminders WHERE id=? AND user_id=? AND status IN ('pending','snoozed')")
        .bind(reminderId, linked.user_id).first();
      if (!reminder) {
        await answerTelegramCallback(env, callback.id, "Напоминание уже закрыто или недоступно.");
        await clearTelegramReminderButtons(env, chatId, callback.message.message_id);
        return response({ ok: true }, 200, headers);
      }
      const snoozeUntil = new Date(Date.now() + minutes * 60000).toISOString();
      const saved = await env.DB.batch([
        env.DB.prepare("UPDATE reminders SET scheduled_at=?,status='pending',sent_at=NULL WHERE id=? AND user_id=? AND status IN ('pending','snoozed')")
          .bind(snoozeUntil, reminderId, linked.user_id),
        env.DB.prepare("INSERT INTO reminder_snoozes(id,reminder_id,user_id,snooze_until) SELECT ?,?,?,? WHERE changes()=1")
          .bind(id(), reminderId, linked.user_id, snoozeUntil)
      ]);
      if (!saved[0]?.meta?.changes) {
        await answerTelegramCallback(env, callback.id, "Не удалось перенести напоминание. Возможно, оно уже закрыто.");
        return response({ ok: true }, 200, headers);
      }
      await audit(env.DB, linked.user_id, "reminder.snooze", "reminder", reminderId, { minutes, snoozeUntil, source: "telegram" });
      await answerTelegramCallback(env, callback.id, "Отложено на " + (minutes === 60 ? "1 час" : minutes + " мин."));
      await clearTelegramReminderButtons(env, chatId, callback.message.message_id);
      await sendTelegramMessage(env, chatId, "🌸 Напоминание перенесено на " + (minutes === 60 ? "1 час" : minutes + " мин.") + ". Время повтора будет рассчитано автоматически.");
      return response({ ok: true }, 200, headers);
    }
    const message = update?.message;
    if (!message?.from?.id || !message?.chat?.id || typeof message.text !== "string") {
      return response({ ok: true }, 200, headers);
    }
    if (message.chat.type !== "private") return response({ ok: true }, 200, headers);
    const telegramId = String(message.from.id);
    const chatId = String(message.chat.id);
    const text = message.text.trim();
    if (text.startsWith("/start")) {
      const linked = await env.DB.prepare(
        "SELECT u.display_name AS displayName FROM telegram_accounts t JOIN users u ON u.id=t.user_id WHERE t.telegram_id=? AND u.is_active=1"
      ).bind(telegramId).first();
      await sendTelegramMessage(env, chatId, linked
        ? "Аккаунт MATSUO ADD PLANNER уже привязан к " + linked.displayName + ". Персональные напоминания будут приходить сюда."
        : "Это бот MATSUO ADD PLANNER. Чтобы привязать аккаунт, войдите на сайт, откройте настройки Telegram, получите код и отправьте сюда команду /link ВАШ_КОД.");
    } else if (text.startsWith("/link ")) {
      const code = text.slice(6).trim();
      if (code.length < 20 || code.length > 100) {
        await sendTelegramMessage(env, chatId, "Код привязки некорректен. Получите новый код на сайте.");
      } else {
        const tokenHash = await digest(code);
        const link = await env.DB.prepare(
          "SELECT t.id,t.user_id FROM telegram_link_tokens t JOIN users u ON u.id=t.user_id AND u.is_active=1 WHERE t.token_hash=? AND t.used_at IS NULL AND t.expires_at>strftime('%Y-%m-%dT%H:%M:%fZ','now')"
        ).bind(tokenHash).first();
        if (!link) {
          await sendTelegramMessage(env, chatId, "Код не найден или срок его действия истёк. Получите новый код на сайте.");
        } else {
          const existing = await env.DB.prepare("SELECT user_id FROM telegram_accounts WHERE telegram_id=?").bind(telegramId).first();
          if (existing && existing.user_id !== link.user_id) {
            await sendTelegramMessage(env, chatId, "Этот Telegram уже привязан к другой учётной записи. Сначала отвяжите его от прежнего аккаунта.");
          } else if (existing && existing.user_id === link.user_id) {
            await sendTelegramMessage(env, chatId, "Этот Telegram уже привязан к вашей учётной записи.");
          } else {
            const account = await env.DB.batch([
              env.DB.prepare("UPDATE telegram_link_tokens SET used_at=strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE token_hash=? AND used_at IS NULL AND expires_at>strftime('%Y-%m-%dT%H:%M:%fZ','now')")
                .bind(tokenHash),
              env.DB.prepare("INSERT INTO telegram_accounts(telegram_id,user_id,username,first_name) SELECT ?,?,?,? WHERE changes()=1 ON CONFLICT(user_id) DO UPDATE SET telegram_id=excluded.telegram_id,username=excluded.username,first_name=excluded.first_name,linked_at=strftime('%Y-%m-%dT%H:%M:%fZ','now')")
                .bind(telegramId, link.user_id, message.from.username || null, message.from.first_name || null),
              env.DB.prepare("INSERT INTO audit_log(id,actor_user_id,action,entity_type,entity_id,details_json) SELECT ?,?,'telegram.linked','user',?,? WHERE changes()=1")
                .bind(id(), link.user_id, link.user_id, JSON.stringify({ telegramId }))
            ]);
            if (account[0]?.meta?.changes) {
              await sendTelegramMessage(env, chatId, "Готово! Telegram привязан к MATSUO ADD PLANNER. Персональные напоминания будут приходить сюда.");
            } else {
              await sendTelegramMessage(env, chatId, "Код уже использован. Получите новый код на сайте.");
            }
          }
        }
      }
    } else if (text.startsWith("/unlink")) {
      await env.DB.prepare("DELETE FROM telegram_accounts WHERE telegram_id=?").bind(telegramId).run();
      await sendTelegramMessage(env, chatId, "Telegram отвязан от MATSUO ADD PLANNER.");
    } else {
      await sendTelegramMessage(env, chatId, "Команды: /start — справка, /link КОД — привязать аккаунт, /unlink — отвязать Telegram.");
    }
    return response({ ok: true }, 200, headers);
  }

  if (path === "/api/v1/telegram/me" && method === "GET") {
    const auth = await requireUser(request, env, headers);
    if (auth.response) return auth.response;
    const account = await env.DB.prepare("SELECT telegram_id AS telegramId,username,first_name AS firstName,linked_at AS linkedAt FROM telegram_accounts WHERE user_id=?")
      .bind(auth.user.id).first();
    return response({ ok: true, linked: !!account, account: account || null }, 200, headers);
  }

  if (path === "/api/v1/telegram/link-token" && method === "POST") {
    const auth = await requireUser(request, env, headers);
    if (auth.response) return auth.response;
    const csrfError = requireCsrf(request, auth.user, headers);
    if (csrfError) return csrfError;
    const code = bytesToBase64(crypto.getRandomValues(new Uint8Array(24))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
    const tokenHash = await digest(code);
    await env.DB.batch([
      env.DB.prepare("DELETE FROM telegram_link_tokens WHERE user_id=? AND used_at IS NULL").bind(auth.user.id),
      env.DB.prepare("INSERT INTO telegram_link_tokens(id,user_id,token_hash,expires_at) VALUES(?,?,?,strftime('%Y-%m-%dT%H:%M:%fZ','now','+10 minutes'))")
        .bind(id(), auth.user.id, tokenHash)
    ]);
    return response({ ok: true, code, expiresInSeconds: 600, bot: "@MatsuoAddPlannerBot" }, 201, headers);
  }

  if (path === "/api/v1/telegram/me" && method === "DELETE") {
    const auth = await requireUser(request, env, headers);
    if (auth.response) return auth.response;
    const csrfError = requireCsrf(request, auth.user, headers);
    if (csrfError) return csrfError;
    await env.DB.prepare("DELETE FROM telegram_accounts WHERE user_id=?").bind(auth.user.id).run();
    await audit(env.DB, auth.user.id, "telegram.unlinked", "user", auth.user.id);
    return response({ ok: true }, 200, headers);
  }

  if (path === "/api/v1/telegram/webhook/register" && method === "POST") {
    const auth = await requirePermission(request, env, "telegram.manage", headers);
    if (auth.response) return auth.response;
    const csrfError = requireCsrf(request, auth.user, headers);
    if (csrfError) return csrfError;
    if (!env.TELEGRAM_BOT_TOKEN || !env.TELEGRAM_WEBHOOK_SECRET || !env.APP_ORIGIN) {
      return error("TELEGRAM_NOT_CONFIGURED", "Добавьте TELEGRAM_BOT_TOKEN и TELEGRAM_WEBHOOK_SECRET в Worker Secrets и укажите APP_ORIGIN", 503, headers);
    }
    if (!/^[A-Za-z0-9_-]{32,256}$/.test(env.TELEGRAM_WEBHOOK_SECRET)) {
      return error("INVALID_TELEGRAM_SECRET", "TELEGRAM_WEBHOOK_SECRET должен содержать 32–256 символов A–Z, a–z, 0–9, _ или -", 400, headers);
    }
    const webhookUrl = new URL("/api/v1/telegram/webhook", env.APP_ORIGIN).toString();
    const result = await fetch("https://api.telegram.org/bot" + env.TELEGRAM_BOT_TOKEN + "/setWebhook", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ url: webhookUrl, secret_token: env.TELEGRAM_WEBHOOK_SECRET, allowed_updates: ["message"] })
    });
    const payload = await result.json().catch(() => ({}));
    if (!result.ok || !payload.ok) return error("TELEGRAM_WEBHOOK_FAILED", "Telegram не принял адрес webhook. Проверьте токен и публичный HTTPS-адрес.", 502, headers);
    await audit(env.DB, auth.user.id, "telegram.webhook_registered", "telegram", null, { webhookUrl });
    return response({ ok: true, webhookUrl }, 200, headers);
  }

  if (path === "/api/v1/workdays" && method === "GET") {
    const auth = await requirePermission(request, env, "calendar.view", headers);
    if (auth.response) return auth.response;
    const from = url.searchParams.get("from") || "";
    const to = url.searchParams.get("to") || "";
    if (!validDate(from) || !validDate(to) || from > to) return error("VALIDATION_ERROR", "Укажите диапазон дат", 400, headers);
    const rows = await env.DB.prepare(
      "SELECT c.work_date AS date,c.status,c.closed_by AS closedBy,c.closed_at AS closedAt,c.reopened_by AS reopenedBy,c.reopened_at AS reopenedAt,c.reopen_reason AS reopenReason,c.report_json AS reportJson,c.version,cu.display_name AS closedByName,ru.display_name AS reopenedByName FROM workday_closures c LEFT JOIN users cu ON cu.id=c.closed_by LEFT JOIN users ru ON ru.id=c.reopened_by WHERE c.work_date BETWEEN ? AND ? ORDER BY c.work_date"
    ).bind(from, to).all();
    const marks = await env.DB.prepare("SELECT work_date AS date,marked_by AS markedBy,marked_at AS markedAt FROM workday_mailing_marks WHERE work_date BETWEEN ? AND ?")
      .bind(from, to).all();
    return response({ ok: true, workdays: (rows.results || []).map(row => ({ ...row, report: JSON.parse(row.reportJson || "{}") })), mailingMarks: marks.results || [] }, 200, headers);
  }

  const mailingMarkMatch = path.match(/^\/api\/v1\/workdays\/(\d{4}-\d{2}-\d{2})\/mailing-done$/);
  if (mailingMarkMatch && (method === "POST" || method === "DELETE")) {
    const workDate = mailingMarkMatch[1];
    if (!validDate(workDate)) return error("VALIDATION_ERROR", "Некорректная дата", 400, headers);
    const auth = await requirePermission(request, env, "calendar.manage", headers);
    if (auth.response) return auth.response;
    const csrfError = requireCsrf(request, auth.user, headers);
    if (csrfError) return csrfError;
    if (method === "POST") {
      const result = await env.DB.batch([
        env.DB.prepare("INSERT OR IGNORE INTO workday_mailing_marks(work_date,marked_by) VALUES(?,?)").bind(workDate, auth.user.id),
        env.DB.prepare("INSERT INTO audit_log(id,actor_user_id,action,entity_type,entity_id,details_json) SELECT ?,?,'workday.mailing_done','workday',?,? WHERE changes()=1")
          .bind(id(), auth.user.id, workDate, JSON.stringify({ workDate }))
      ]);
      return response({ ok: true, workDate, alreadyMarked: !result[0]?.meta?.changes }, 200, headers);
    }
    const result = await env.DB.batch([
      env.DB.prepare("DELETE FROM workday_mailing_marks WHERE work_date=?").bind(workDate),
      env.DB.prepare("INSERT INTO audit_log(id,actor_user_id,action,entity_type,entity_id,details_json) SELECT ?,?,'workday.mailing_undone','workday',?,? WHERE changes()=1")
        .bind(id(), auth.user.id, workDate, JSON.stringify({ workDate }))
    ]);
    return response({ ok: true, workDate, removed: !!result[0]?.meta?.changes }, 200, headers);
  }

  const workdayActionMatch = path.match(/^\/api\/v1\/workdays\/(\d{4}-\d{2}-\d{2})\/(close|reopen)$/);
  if (workdayActionMatch && method === "POST") {
    const workDate = workdayActionMatch[1];
    const action = workdayActionMatch[2];
    if (!validDate(workDate)) return error("VALIDATION_ERROR", "Некорректная дата рабочего дня", 400, headers);
    const permission = action === "close" ? "calendar.manage" : "archive.manage";
    const auth = await requirePermission(request, env, permission, headers);
    if (auth.response) return auth.response;
    const csrfError = requireCsrf(request, auth.user, headers);
    if (csrfError) return csrfError;
    const body = await readJson(request) || {};
    const current = await env.DB.prepare("SELECT status,version FROM workday_closures WHERE work_date=?").bind(workDate).first();
    if (action === "close") {
      if (current?.status === "closed") return response({ ok: true, alreadyClosed: true, workDate }, 200, headers);
      const report = await buildWorkdayReport(env, workDate);
      const reportJson = JSON.stringify(report);
      const result = await env.DB.batch([
        env.DB.prepare(
          "INSERT INTO workday_closures(work_date,status,closed_by,report_json) VALUES(?,'closed',?,?) ON CONFLICT(work_date) DO UPDATE SET status='closed',closed_by=excluded.closed_by,closed_at=strftime('%Y-%m-%dT%H:%M:%fZ','now'),reopened_by=NULL,reopened_at=NULL,reopen_reason=NULL,report_json=excluded.report_json,version=workday_closures.version+1 WHERE workday_closures.status='reopened'"
        ).bind(workDate, auth.user.id, reportJson),
        env.DB.prepare("INSERT INTO workday_closure_events(id,work_date,event_type,actor_user_id,report_json) SELECT ?,?,'closed',?,? WHERE changes()=1")
          .bind(id(), workDate, auth.user.id, reportJson),
        env.DB.prepare("INSERT INTO daily_reports(id,work_date,report_json,created_by) SELECT ?,?,?,? WHERE changes()=1 ON CONFLICT(work_date) DO UPDATE SET report_json=excluded.report_json,created_by=excluded.created_by")
          .bind(id(), workDate, reportJson, auth.user.id),
        env.DB.prepare("INSERT INTO audit_log(id,actor_user_id,action,entity_type,entity_id,details_json) SELECT ?,?,'workday.closed','workday',?,? WHERE changes()=1")
          .bind(id(), auth.user.id, workDate, reportJson)
      ]);
      if (!result[0]?.meta?.changes) return response({ ok: true, alreadyClosed: true, workDate }, 200, headers);
      return response({ ok: true, workDate, report }, 200, headers);
    }
    if (!current) return error("NOT_FOUND", "Рабочий день ещё не закрыт", 404, headers);
    if (current.status === "reopened") return response({ ok: true, alreadyReopened: true, workDate, version: current.version }, 200, headers);
    if (!Number.isInteger(body.expectedVersion) || body.expectedVersion !== current.version ||
        typeof body.reason !== "string" || !body.reason.trim() || body.reason.trim().length > 500) {
      return error("VALIDATION_ERROR", "Укажите актуальную версию и причину повторного открытия", 400, headers);
    }
    const result = await env.DB.batch([
      env.DB.prepare("UPDATE workday_closures SET status='reopened',reopened_by=?,reopened_at=strftime('%Y-%m-%dT%H:%M:%fZ','now'),reopen_reason=?,version=version+1 WHERE work_date=? AND status='closed' AND version=?")
        .bind(auth.user.id, body.reason.trim(), workDate, body.expectedVersion),
      env.DB.prepare("INSERT INTO workday_closure_events(id,work_date,event_type,actor_user_id,reason,report_json) SELECT ?,?,'reopened',?,?,report_json FROM workday_closures WHERE work_date=? AND status='reopened' AND version=? AND changes()=1")
        .bind(id(), workDate, auth.user.id, body.reason.trim(), workDate, body.expectedVersion + 1),
      env.DB.prepare("INSERT INTO audit_log(id,actor_user_id,action,entity_type,entity_id,details_json) SELECT ?,?,'workday.reopened','workday',?,? WHERE changes()=1")
        .bind(id(), auth.user.id, workDate, JSON.stringify({ reason: body.reason.trim() }))
    ]);
    if (!result[0]?.meta?.changes) return error("VERSION_CONFLICT", "Рабочий день уже изменён. Обновите данные.", 409, headers);
    return response({ ok: true, workDate, status: "reopened", version: body.expectedVersion + 1 }, 200, headers);
  }

  if (path.startsWith("/api/v1/statistics") && method === "GET") {
    const auth = await requirePermission(request, env, "statistics.view", headers);
    if (auth.response) return auth.response;
    const month = url.searchParams.get("month") || "";
    if (!/^\d{4}-\d{2}$/.test(month) || Number(month.slice(5,7)) < 1 || Number(month.slice(5,7)) > 12) {
      return error("VALIDATION_ERROR", "Укажите месяц в формате YYYY-MM", 400, headers);
    }
    const from = month + "-01";
    const to = new Date(Date.UTC(Number(month.slice(0,4)), Number(month.slice(5,7)), 0)).toISOString().slice(0,10);
    const projects = await env.DB.prepare(
      "SELECT p.id AS projectId,p.name AS project,s.status,COUNT(*) AS count FROM schedule_items s JOIN projects p ON p.id=s.project_id WHERE s.scheduled_date BETWEEN ? AND ? GROUP BY p.id,p.name,s.status ORDER BY p.name,s.status"
    ).bind(from,to).all();
    const users = await env.DB.prepare(
      "SELECT u.id AS userId,u.display_name AS user,s.status,COUNT(*) AS count FROM schedule_items s JOIN users u ON u.id=s.assignee_id WHERE s.scheduled_date BETWEEN ? AND ? GROUP BY u.id,u.display_name,s.status ORDER BY u.display_name,s.status"
    ).bind(from,to).all();
    return response({ ok: true, month, from, to, byProject: projects.results || [], byUser: users.results || [] }, 200, headers);
  }



  if (path === "/api/v1/archive" && method === "GET") {
    const auth = await requirePermission(request, env, "archive.manage", headers);
    if (auth.response) return auth.response;
    const from = url.searchParams.get("from") || "";
    const to = url.searchParams.get("to") || "";
    const status = url.searchParams.get("status") || "all";
    if (!validDate(from) || !validDate(to) || from > to || !["all","published","cancelled"].includes(status)) {
      return error("VALIDATION_ERROR", "Проверьте диапазон дат и фильтр архива", 400, headers);
    }
    const rows = await env.DB.prepare(
      "SELECT s.id,s.scheduled_date AS date,s.placement,p.name AS project,s.material_type AS materialType,s.status,u.display_name AS assignee,m.ad_text AS adText,f.original_name AS fileName,s.manually_confirmed AS manuallyConfirmed,s.updated_at AS updatedAt FROM schedule_items s JOIN projects p ON p.id=s.project_id LEFT JOIN users u ON u.id=s.assignee_id LEFT JOIN materials m ON m.id=s.material_id LEFT JOIN files f ON f.id=m.file_id WHERE s.scheduled_date BETWEEN ? AND ? AND s.status IN ('published','cancelled') AND (?='all' OR s.status=?) ORDER BY s.scheduled_date DESC,s.placement,s.slot_order LIMIT 1000"
    ).bind(from,to,status,status).all();
    return response({ ok: true, from, to, status, items: rows.results || [] }, 200, headers);
  }

  if (path === "/api/v1/backup/export" && method === "GET") {
    const auth = await requirePermission(request, env, "archive.manage", headers);
    if (auth.response) return auth.response;
    const queries = {
      projects: "SELECT id,name,short_code AS shortCode,is_active AS isActive,settings_json AS settingsJson FROM projects ORDER BY id",
      users: "SELECT id,username,display_name AS displayName,is_active AS isActive,created_at AS createdAt,updated_at AS updatedAt FROM users ORDER BY username",
      roles: "SELECT id,name,is_system AS isSystem,created_at AS createdAt FROM roles ORDER BY id",
      permissions: "SELECT id,description FROM permissions ORDER BY id",
      userRoles: "SELECT user_id AS userId,role_id AS roleId FROM user_roles ORDER BY user_id,role_id",
      rolePermissions: "SELECT role_id AS roleId,permission_id AS permissionId FROM role_permissions ORDER BY role_id,permission_id",
      userPermissions: "SELECT user_id AS userId,permission_id AS permissionId,allowed FROM user_permissions ORDER BY user_id,permission_id",
      calendars: "SELECT id,month_key AS monthKey,status,created_by AS createdBy,created_at AS createdAt FROM calendars ORDER BY month_key",
      scheduleItems: "SELECT id,calendar_id AS calendarId,scheduled_date AS date,placement,slot_order AS slotOrder,project_id AS projectId,material_type AS materialType,status,assignee_id AS assigneeId,original_assignee_id AS originalAssigneeId,assignment_locked AS assignmentLocked,manually_confirmed AS manuallyConfirmed,version,material_id AS materialId,created_at AS createdAt,updated_at AS updatedAt FROM schedule_items ORDER BY scheduled_date,placement,slot_order",
      materials: "SELECT id,scheduled_date AS date,project_id AS projectId,placement,material_type AS materialType,ad_text AS adText,file_id AS fileId,created_by AS createdBy,created_at AS createdAt,updated_at AS updatedAt FROM materials ORDER BY scheduled_date",
      files: "SELECT id,original_name AS fileName,content_type AS contentType,size_bytes AS size,uploaded_by AS uploadedBy,created_at AS createdAt FROM files ORDER BY created_at",
      reminderPreferences: "SELECT user_id AS userId,reminder_time AS reminderTime,timezone,enabled,updated_at AS updatedAt FROM user_reminder_preferences ORDER BY user_id",
      reminders: "SELECT id,user_id AS userId,schedule_item_id AS scheduleItemId,reminder_type AS reminderType,scheduled_at AS scheduledAt,bundle_date AS bundleDate,status FROM reminders ORDER BY scheduled_at",
      reminderItems: "SELECT reminder_id AS reminderId,schedule_item_id AS scheduleItemId FROM reminder_items ORDER BY reminder_id,schedule_item_id",
      workdayClosures: "SELECT work_date AS date,status,closed_by AS closedBy,closed_at AS closedAt,reopened_by AS reopenedBy,reopened_at AS reopenedAt,reopen_reason AS reopenReason,report_json AS reportJson,version FROM workday_closures ORDER BY work_date",
      workdayMailingMarks: "SELECT work_date AS date,marked_by AS markedBy,marked_at AS markedAt FROM workday_mailing_marks ORDER BY work_date",
      dailyReports: "SELECT id,work_date AS date,report_json AS reportJson,created_by AS createdBy,created_at AS createdAt FROM daily_reports ORDER BY work_date",
      transfers: "SELECT id,schedule_item_id AS scheduleItemId,from_user_id AS fromUserId,to_user_id AS toUserId,reason,transferred_by AS transferredBy,created_at AS createdAt FROM transfers ORDER BY created_at",
      scheduleHistory: "SELECT id,schedule_item_id AS scheduleItemId,actor_user_id AS actorUserId,change_type AS changeType,old_values_json AS oldValues,new_values_json AS newValues,reason,created_at AS createdAt FROM schedule_item_history ORDER BY created_at",
      taskStatusHistory: "SELECT id,schedule_item_id AS scheduleItemId,old_status AS oldStatus,new_status AS newStatus,changed_by AS changedBy,note,created_at AS createdAt FROM task_status_history ORDER BY created_at",
      workdayEvents: "SELECT id,work_date AS date,event_type AS eventType,actor_user_id AS actorUserId,reason,report_json AS reportJson,created_at AS createdAt FROM workday_closure_events ORDER BY created_at",
      auditLog: "SELECT id,actor_user_id AS actorUserId,action,entity_type AS entityType,entity_id AS entityId,CASE WHEN action LIKE 'telegram.%' THEN '{}' ELSE details_json END AS detailsJson,created_at AS createdAt FROM audit_log ORDER BY created_at"
    };
    const tables = {}, truncated = [];
    for (const [name, sql] of Object.entries(queries)) {
      const result = await env.DB.prepare(sql + " LIMIT 5001").all();
      const rows = result.results || [];
      tables[name] = rows.slice(0, 5000);
      if (rows.length > 5000) truncated.push(name);
    }
    return response({
      ok: true, format: "matsuo-add-planner-backup-v1", exportedAt: new Date().toISOString(),
      timezone: "Europe/Moscow", tables, truncated,
      warnings: ["Экспорт содержит данные D1 и метаданные файлов, но не бинарное содержимое файлов из отдельной базы MEDIA.", "Пароли, сессии, Telegram ID, Bot API токены и секреты в экспорт не включаются."]
    }, 200, { ...headers, "content-disposition": "attachment; filename=matsuo-add-planner-backup.json", "cache-control": "private, no-store" });
  }

  if (path === "/api/v1/audit" && method === "GET") {
    const auth = await requirePermission(request, env, "audit.view", headers);
    if (auth.response) return auth.response;
    const from = url.searchParams.get("from") || "";
    const to = url.searchParams.get("to") || "";
    if (!validDate(from) || !validDate(to) || from > to) return error("VALIDATION_ERROR", "Укажите диапазон дат", 400, headers);
    const rows = await env.DB.prepare(
      "SELECT a.id,a.action,a.entity_type AS entityType,a.entity_id AS entityId,a.details_json AS detailsJson,a.created_at AS createdAt,u.display_name AS actor FROM audit_log a LEFT JOIN users u ON u.id=a.actor_user_id WHERE date(a.created_at,'+3 hours') BETWEEN ? AND ? ORDER BY a.created_at DESC LIMIT 500"
    ).bind(from,to).all();
    return response({ ok: true, events: (rows.results || []).map(row => ({ ...row, details: JSON.parse(row.detailsJson || "{}") })) }, 200, headers);
  }

  if (path === "/api/v1/users" && method === "GET") {
    const auth = await requirePermission(request, env, "users.manage", headers);
    if (auth.response) return auth.response;
    const rows = await env.DB.prepare(
      "SELECT u.id,u.username,u.display_name AS displayName,u.is_active AS isActive,ur.role_id AS roleId FROM users u LEFT JOIN user_roles ur ON ur.user_id=u.id ORDER BY u.display_name COLLATE NOCASE"
    ).all();
    const grouped = new Map();
    for (const row of rows.results || []) {
      if (!grouped.has(row.id)) grouped.set(row.id, {
        id: row.id, username: row.username, displayName: row.displayName,
        isActive: !!row.isActive, roles: []
      });
      if (row.roleId) grouped.get(row.id).roles.push(row.roleId);
    }
    return response({ ok: true, users: [...grouped.values()] }, 200, headers);
  }

  if (path === "/api/v1/users" && method === "POST") {
    const auth = await requirePermission(request, env, "users.manage", headers);
    if (auth.response) return auth.response;
    const csrfError = requireCsrf(request, auth.user, headers);
    if (csrfError) return csrfError;
    const body = await readJson(request);
    const roleId = body?.roleId || "member";
    if (!body || !/^[a-zA-Z0-9._-]{3,32}$/.test(body.username || "") ||
        typeof body.displayName !== "string" || body.displayName.trim().length < 2 || body.displayName.trim().length > 80 ||
        typeof body.password !== "string" || body.password.length < 12 || body.password.length > 200 ||
        !["admin","moderator","member"].includes(roleId)) {
      return error("VALIDATION_ERROR", "Проверьте логин, имя, пароль и роль участника", 400, headers);
    }
    if (roleId === "admin" && !can(auth.user, "roles.manage")) return error("FORBIDDEN", "Недостаточно прав для назначения администратора", 403, headers);
    const exists = await env.DB.prepare("SELECT id FROM users WHERE username=? COLLATE NOCASE").bind(body.username.trim()).first();
    if (exists) return error("USERNAME_TAKEN", "Такой логин уже существует", 409, headers);
    const password = await createPassword(body.password);
    const userId = id();
    await env.DB.batch([
      env.DB.prepare("INSERT INTO users(id,username,display_name,password_hash,password_salt,password_iterations) VALUES(?,?,?,?,?,?)")
        .bind(userId, body.username.trim(), body.displayName.trim(), password.hash, password.salt, PASSWORD_ITERATIONS),
      env.DB.prepare("INSERT INTO user_roles(user_id,role_id) VALUES(?,?)").bind(userId, roleId),
      env.DB.prepare("INSERT INTO audit_log(id,actor_user_id,action,entity_type,entity_id,details_json) VALUES(?,?,'user.created','user',?,?)")
        .bind(id(), auth.user.id, userId, JSON.stringify({ username: body.username.trim(), roleId }))
    ]);
    return response({ ok: true, user: { id: userId, username: body.username.trim(), displayName: body.displayName.trim(), roles: [roleId], isActive: true } }, 201, headers);
  }

  if (path === "/api/v1/permissions" && method === "GET") {
    const auth = await requirePermission(request, env, "roles.manage", headers);
    if (auth.response) return auth.response;
    const permissions = await env.DB.prepare("SELECT id,description FROM permissions ORDER BY id").all();
    return response({ ok: true, permissions: permissions.results || [] }, 200, headers);
  }

  const userPermissionsMatch = path.match(/^\/api\/v1\/users\/([^/]+)\/permissions$/);
  if (userPermissionsMatch && method === "GET") {
    const auth = await requirePermission(request, env, "roles.manage", headers);
    if (auth.response) return auth.response;
    const userId = decodeURIComponent(userPermissionsMatch[1]);
    const user = await env.DB.prepare("SELECT id FROM users WHERE id=?").bind(userId).first();
    if (!user) return error("NOT_FOUND", "Участник не найден", 404, headers);
    const rows = await env.DB.prepare("SELECT permission_id AS id,allowed FROM user_permissions WHERE user_id=? ORDER BY permission_id").bind(userId).all();
    return response({ ok: true, userId, permissions: rows.results || [] }, 200, headers);
  }
  if (userPermissionsMatch && method === "PATCH") {
    const auth = await requirePermission(request, env, "roles.manage", headers);
    if (auth.response) return auth.response;
    const csrfError = requireCsrf(request, auth.user, headers);
    if (csrfError) return csrfError;
    const userId = decodeURIComponent(userPermissionsMatch[1]);
    const body = await readJson(request);
    if (!body || !Array.isArray(body.permissions) || body.permissions.length > 100 ||
        body.permissions.some(item => !item || typeof item.id !== "string" || typeof item.allowed !== "boolean")) {
      return error("VALIDATION_ERROR", "Передайте список разрешений с булевым allowed", 400, headers);
    }
    const user = await env.DB.prepare("SELECT id FROM users WHERE id=?").bind(userId).first();
    if (!user) return error("NOT_FOUND", "Участник не найден", 404, headers);
    const ids = [...new Set(body.permissions.map(item => item.id))];
    if (ids.length !== body.permissions.length) return error("DUPLICATE_PERMISSION", "Разрешение указано несколько раз", 400, headers);
    if (ids.length) {
      const known = await env.DB.prepare("SELECT COUNT(*) AS count FROM permissions WHERE id IN (" + ids.map(() => "?").join(",") + ")").bind(...ids).first();
      if (known?.count !== ids.length) return error("INVALID_PERMISSION", "Неизвестное разрешение", 400, headers);
    }
    await env.DB.batch([
      env.DB.prepare("DELETE FROM user_permissions WHERE user_id=?").bind(userId),
      ...body.permissions.map(item => env.DB.prepare("INSERT INTO user_permissions(user_id,permission_id,allowed) VALUES(?,?,?)")
        .bind(userId, item.id, item.allowed ? 1 : 0)),
      env.DB.prepare("INSERT INTO audit_log(id,actor_user_id,action,entity_type,entity_id,details_json) VALUES(?,?,'user.permissions_updated','user',?,?)")
        .bind(id(), auth.user.id, userId, JSON.stringify({ permissions: body.permissions }))
    ]);
    return response({ ok: true, userId, permissions: body.permissions }, 200, headers);
  }

  const userRoleMatch = path.match(/^\/api\/v1\/users\/([^/]+)\/role$/);
  if (userRoleMatch && method === "PATCH") {
    const auth = await requirePermission(request, env, "roles.manage", headers);
    if (auth.response) return auth.response;
    const csrfError = requireCsrf(request, auth.user, headers);
    if (csrfError) return csrfError;
    const userId = decodeURIComponent(userRoleMatch[1]);
    const body = await readJson(request);
    if (!body || !["admin","moderator","member"].includes(body.roleId)) return error("INVALID_ROLE", "Недопустимая роль", 400, headers);
    const target = await env.DB.prepare("SELECT u.id,ur.role_id AS roleId FROM users u LEFT JOIN user_roles ur ON ur.user_id=u.id WHERE u.id=?").bind(userId).first();
    if (!target) return error("NOT_FOUND", "Участник не найден", 404, headers);
    if (target.roleId === "owner") return error("OWNER_ROLE_PROTECTED", "Роль владельца нельзя изменить этим действием", 403, headers);
    await env.DB.batch([
      env.DB.prepare("DELETE FROM user_roles WHERE user_id=?").bind(userId),
      env.DB.prepare("INSERT INTO user_roles(user_id,role_id) VALUES(?,?)").bind(userId, body.roleId),
      env.DB.prepare("INSERT INTO audit_log(id,actor_user_id,action,entity_type,entity_id,details_json) VALUES(?,?,'user.role_updated','user',?,?)")
        .bind(id(), auth.user.id, userId, JSON.stringify({ oldRole: target.roleId, newRole: body.roleId }))
    ]);
    return response({ ok: true, userId, roleId: body.roleId }, 200, headers);
  }

  const userMatch = path.match(/^\/api\/v1\/users\/([^/]+)$/);
  if (userMatch && method === "PATCH") {
    const auth = await requirePermission(request, env, "users.manage", headers);
    if (auth.response) return auth.response;
    const csrfError = requireCsrf(request, auth.user, headers);
    if (csrfError) return csrfError;
    const userId = decodeURIComponent(userMatch[1]);
    const current = await env.DB.prepare("SELECT id,display_name AS displayName,is_active AS isActive FROM users WHERE id=?").bind(userId).first();
    if (!current) return error("NOT_FOUND", "Участник не найден", 404, headers);
    const body = await readJson(request);
    if (!body || Object.keys(body).some(key => !["displayName","isActive","password"].includes(key))) return error("VALIDATION_ERROR", "Недопустимые поля участника", 400, headers);
    const displayName = body.displayName === undefined ? current.displayName : String(body.displayName).trim();
    if (displayName.length < 2 || displayName.length > 80) return error("VALIDATION_ERROR", "Имя должно содержать от 2 до 80 символов", 400, headers);
    if (body.isActive !== undefined && typeof body.isActive !== "boolean") return error("VALIDATION_ERROR", "isActive должен быть true или false", 400, headers);
    if (body.isActive === false && userId === auth.user.id) return error("SELF_DEACTIVATION", "Нельзя отключить собственную учётную запись", 409, headers);
    if (body.password !== undefined && (typeof body.password !== "string" || body.password.length < 12 || body.password.length > 200)) return error("INVALID_PASSWORD", "Пароль должен содержать от 12 до 200 символов", 400, headers);
    if (body.isActive === false) {
      const owner = await env.DB.prepare("SELECT COUNT(*) AS count FROM user_roles ur JOIN users u ON u.id=ur.user_id WHERE ur.role_id='owner' AND u.is_active=1").first();
      const targetOwner = await env.DB.prepare("SELECT 1 AS yes FROM user_roles WHERE user_id=? AND role_id='owner'").bind(userId).first();
      if (targetOwner && owner?.count <= 1) return error("LAST_OWNER", "Нельзя отключить последнего владельца", 409, headers);
    }
    const statements = [
      env.DB.prepare("UPDATE users SET display_name=?,is_active=?,updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id=?")
        .bind(displayName, body.isActive === undefined ? current.isActive : (body.isActive ? 1 : 0), userId)
    ];
    if (body.password !== undefined) {
      const password = await createPassword(body.password);
      statements.push(env.DB.prepare("UPDATE users SET password_hash=?,password_salt=?,password_iterations=? WHERE id=?")
        .bind(password.hash, password.salt, PASSWORD_ITERATIONS, userId));
      statements.push(env.DB.prepare("DELETE FROM sessions WHERE user_id=?").bind(userId));
    }
    if (body.isActive === false) statements.push(env.DB.prepare("DELETE FROM sessions WHERE user_id=?").bind(userId));
    statements.push(env.DB.prepare("INSERT INTO audit_log(id,actor_user_id,action,entity_type,entity_id,details_json) VALUES(?,?,'user.updated','user',?,?)")
      .bind(id(), auth.user.id, userId, JSON.stringify({ displayName, isActive: body.isActive, passwordReset: body.password !== undefined })));
    await env.DB.batch(statements);
    return response({ ok: true, user: { id: userId, displayName, isActive: body.isActive === undefined ? !!current.isActive : body.isActive } }, 200, headers);
  }

  if (path === "/api/v1/users/assignees" && method === "GET") {
    const auth = await requireUser(request, env, headers);
    if (auth.response) return auth.response;
    if (!can(auth.user, "calendar.manage") && !can(auth.user, "tasks.transfer")) {
      return error("FORBIDDEN", "Недостаточно прав", 403, headers);
    }
    const users = await env.DB.prepare(
      "SELECT id,display_name AS displayName FROM users WHERE is_active=1 ORDER BY display_name COLLATE NOCASE"
    ).all();
    return response({ ok: true, users: users.results || [] }, 200, headers);
  }

  if (path === "/api/v1/calendar/generate" && method === "POST") {
    const auth = await requirePermission(request, env, "calendar.manage", headers);
    if (auth.response) return auth.response;
    const csrfError = requireCsrf(request, auth.user, headers);
    if (csrfError) return csrfError;
    const body = await readJson(request);
    if (!body || !validDate(body.from) || !validDate(body.to) || body.from > body.to) {
      return error("VALIDATION_ERROR", "Укажите корректные даты from и to в формате YYYY-MM-DD", 400, headers);
    }
    const span = (Date.parse(body.to + "T00:00:00Z") - Date.parse(body.from + "T00:00:00Z")) / 86400000;
    if (span > 92) return error("RANGE_TOO_LARGE", "За один запуск можно обработать не более 93 календарных дней", 400, headers);
    const projectRows = await env.DB.prepare("SELECT id FROM projects WHERE is_active=1 AND id IN (?,?,?,?)")
      .bind(...Object.values(ROTATION_PROJECTS)).all();
    if ((projectRows.results || []).length !== 4) {
      return error("ROTATION_CONFIG_ERROR", "Для ротации должны быть активны все четыре системных проекта", 503, headers);
    }
    const protectedResult = await env.DB.prepare(
      "SELECT COUNT(DISTINCT scheduled_date) AS count FROM schedule_items WHERE scheduled_date BETWEEN ? AND ? AND (assignment_locked=1 OR manually_confirmed=1)"
    ).bind(body.from, body.to).first();
    const protectedDays = protectedResult?.count || 0;
    const monthKeys = new Set();
    for (let cursor = Date.parse(body.from + "T00:00:00Z"); cursor <= Date.parse(body.to + "T00:00:00Z"); cursor += 86400000) {
      monthKeys.add(new Date(cursor).toISOString().slice(0, 7));
    }
    await env.DB.batch([...monthKeys].map(monthKey =>
      env.DB.prepare("INSERT OR IGNORE INTO calendars(id,month_key,status,created_by) VALUES(?,?,'active',?)")
        .bind(id(), monthKey, auth.user.id)
    ));
    const statements = [];
    for (let cursor = Date.parse(body.from + "T00:00:00Z"); cursor <= Date.parse(body.to + "T00:00:00Z"); cursor += 86400000) {
      const date = new Date(cursor).toISOString().slice(0, 10);
      const monthKey = date.slice(0, 7);
      const plan = ROTATION_TEMPLATE[rotationDayIndex(date)];
      for (let slotOrder = 0; slotOrder < plan.length; slotOrder++) {
        const [placement, projectId, materialType] = plan[slotOrder];
        statements.push(env.DB.prepare(
          "INSERT OR IGNORE INTO schedule_items(id,calendar_id,scheduled_date,placement,slot_order,project_id,material_type,status,created_by) " +
          "SELECT ?,c.id,?,?,?,?,?, 'planned',? FROM calendars c WHERE c.month_key=? AND NOT EXISTS (SELECT 1 FROM schedule_items locked WHERE locked.scheduled_date=? AND locked.slot_order=? AND (locked.assignment_locked=1 OR locked.manually_confirmed=1))"
        ).bind(id(), date, placement, slotOrder, projectId, materialType, auth.user.id, monthKey, date, slotOrder));
      }
    }
    statements.push(env.DB.prepare(
      "INSERT INTO audit_log(id,actor_user_id,action,entity_type,entity_id,details_json) VALUES(?,?,'calendar.generate','calendar',NULL,?)"
    ).bind(id(), auth.user.id, JSON.stringify({ from: body.from, to: body.to, cycleAnchor: ROTATION_ANCHOR })));
    const results = await env.DB.batch(statements);
    const created = results.slice(0, -1).reduce((sum, result) => sum + (result.meta?.changes || 0), 0);
    return response({ ok: true, from: body.from, to: body.to, created, protectedDays, slotsPerDay: 4, cycleAnchor: ROTATION_ANCHOR }, 200, headers);
  }

  if (path === "/api/v1/calendar" && method === "GET") {
    const auth = await requirePermission(request, env, "calendar.view", headers);
    if (auth.response) return auth.response;
    const from = url.searchParams.get("from") || "";
    const to = url.searchParams.get("to") || "";
    if (!validDate(from) || !validDate(to) || from > to) return error("VALIDATION_ERROR", "Укажите корректные даты from и to в формате YYYY-MM-DD", 400, headers);
    const span = (Date.parse(to + "T00:00:00Z") - Date.parse(from + "T00:00:00Z")) / 86400000;
    if (span > 92) return error("RANGE_TOO_LARGE", "За один запрос можно получить не более 93 календарных дней", 400, headers);
    const rows = await env.DB.prepare("SELECT s.id,s.scheduled_date AS date,s.placement,s.slot_order AS slotOrder,s.material_type AS materialType,s.status,s.assignee_id AS assigneeId,s.original_assignee_id AS originalAssigneeId,s.assignment_locked AS assignmentLocked,s.manually_confirmed AS manuallyConfirmed,s.version,p.id AS projectId,p.name AS project,u.display_name AS assigneeName,m.id AS materialId,m.ad_text AS adText,f.original_name AS fileName FROM schedule_items s JOIN projects p ON p.id=s.project_id LEFT JOIN users u ON u.id=s.assignee_id LEFT JOIN materials m ON m.id=s.material_id LEFT JOIN files f ON f.id=m.file_id WHERE s.scheduled_date BETWEEN ? AND ? ORDER BY s.scheduled_date,s.placement,s.slot_order,p.name,s.material_type")
      .bind(from, to).all();
    return response({ ok: true, from, to, items: rows.results || [] }, 200, headers);
  }
  return error("NOT_FOUND", "Маршрут не найден", 404, headers);
}
export default {
  async fetch(request, env) {
    try { return await handle(request, env); }
    catch (cause) { return error("INTERNAL_ERROR", "Внутренняя ошибка сервера", 500, cors(request, env)); }
  },
  async scheduled(controller, env, ctx) {
    if (!env.DB) return;
    ctx.waitUntil((async () => {
      const jobs = await Promise.allSettled([
        env.DB.prepare("DELETE FROM login_rate_limits WHERE updated_at < strftime('%Y-%m-%dT%H:%M:%fZ','now','-30 days')").run(),
        generateDailyReminderBundles(env, controller.scheduledTime || Date.now()),
        deliverWebPushReminders(env),
        cleanupExpiredUploads(env),
        closeWorkdayAutomatically(env, controller.scheduledTime || Date.now())
      ]);
      const names = ["login-rate-limit-cleanup", "daily-reminder-generation", "web-push-delivery", "expired-upload-cleanup", "automatic-workday-close"];
      const failures = jobs.flatMap((job, index) => job.status === "rejected"
        ? [{ job: names[index], error: String(job.reason).slice(0, 300) }]
        : []);
      await env.DB.prepare("INSERT INTO backup_log(id,backup_type,status,details_json) VALUES(?, 'cron-heartbeat',?,?)")
        .bind(id(), failures.length ? "error" : "ok", JSON.stringify({
          cron: controller.cron, scheduledTime: controller.scheduledTime,
          failures
        })).run();
    })());
  }
};