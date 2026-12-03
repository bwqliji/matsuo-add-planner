const JSON_HEADERS = { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' };
const ITERATIONS = 310000;
const SESSION_DAYS = 7;

function json(data, status = 200, extra = {}) {
  return new Response(JSON.stringify(data), { status, headers: { ...JSON_HEADERS, ...extra } });
}
function b64(bytes) { return btoa(String.fromCharCode(...new Uint8Array(bytes))); }
function unb64(value) { return Uint8Array.from(atob(value), c => c.charCodeAt(0)); }
function randomId() { return crypto.randomUUID(); }
function cookieValue(request, name) {
  const raw = request.headers.get('Cookie') || '';
  const item = raw.split(';').map(x => x.trim()).find(x => x.startsWith(name + '='));
  return item ? decodeURIComponent(item.slice(name.length + 1)) : null;
}
async function sha256(value) {
  return b64(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value)));
}
async function passwordHash(password, salt, iterations = ITERATIONS) {
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(password), 'PBKDF2', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt: unb64(salt), iterations }, key, 256);
  return b64(bits);
}
async function newPassword(password) {
  const salt = b64(crypto.getRandomValues(new Uint8Array(16)));
  return { salt, hash: await passwordHash(password, salt) };
}
function corsHeaders(request, env) {
  const origin = request.headers.get('Origin');
  const allowed = env.APP_ORIGIN;
  if (!origin || !allowed || origin !== allowed) return {};
  return { 'access-control-allow-origin': allowed, 'access-control-allow-credentials': 'true', 'vary': 'Origin' };
}
function cookieOptions(env) {
  // Use SameSite=None only when Pages and Worker are on different sites; for same-site custom domains use Lax.
  const sameSite = env.COOKIE_SAMESITE === 'None' ? 'None' : 'Lax';
  return `; Path=/; HttpOnly; Secure; SameSite=${sameSite}`;
}
function fail(message, status = 400, extra = {}) { return json({ ok: false, error: message }, status, extra); }
async function audit(db, actor, action, entityType, entityId, details = {}) {
  await db.prepare('INSERT INTO audit_log(id,actor_user_id,action,entity_type,entity_id,details_json) VALUES(?,?,?,?,?,?)')
    .bind(randomId(), actor || null, action, entityType, entityId || null, JSON.stringify(details)).run();
}
async function currentUser(request, env) {
  const token = cookieValue(request, 'matsuo_session');
  if (!token) return null;
  const tokenHash = await sha256(token);
  const row = await env.DB.prepare(`SELECT u.id,u.username,u.display_name,u.is_active,s.id AS session_id
    FROM sessions s JOIN users u ON u.id=s.user_id
    WHERE s.token_hash=? AND s.expires_at > strftime('%Y-%m-%dT%H:%M:%fZ','now') AND u.is_active=1`).bind(tokenHash).first();
  if (!row) return null;
  const roles = await env.DB.prepare('SELECT r.id,r.name FROM user_roles ur JOIN roles r ON r.id=ur.role_id WHERE ur.user_id=?').bind(row.id).all();
  const perms = await env.DB.prepare(`SELECT DISTINCT p.id FROM permissions p
    JOIN role_permissions rp ON rp.permission_id=p.id JOIN user_roles ur ON ur.role_id=rp.role_id WHERE ur.user_id=?
    UNION SELECT permission_id AS id FROM user_permissions WHERE user_id=? AND allowed=1`).bind(row.id, row.id).all();
  const denied = await env.DB.prepare('SELECT permission_id FROM user_permissions WHERE user_id=? AND allowed=0').bind(row.id).all();
  const deniedSet = new Set((denied.results || []).map(x => x.permission_id));
  const permissions = (perms.results || []).map(x => x.id).filter(x => !deniedSet.has(x));
  return { id: row.id, username: row.username, displayName: row.display_name, roles: roles.results || [], permissions, sessionId: row.session_id };
}
function has(user, permission) { return !!user && (user.roles.some(r => r.id === 'owner') || user.permissions.includes(permission)); }
async function requireUser(request, env) {
  const user = await currentUser(request, env);
  return user ? { user } : { response: fail('Требуется авторизация', 401) };
}
async function requirePermission(request, env, permission) {
  const result = await requireUser(request, env);
  if (result.response) return result;
  if (!has(result.user, permission)) return { response: fail('Недостаточно прав', 403) };
  return result;
}
async function handle(request, env) {
  if (!env.DB) return fail('Не настроена привязка D1 с именем DB', 500);
  const url = new URL(request.url);
  const path = url.pathname.replace(/\/$/, '') || '/';
  const method = request.method.toUpperCase();
  const cors = corsHeaders(request, env);
  if (method === 'OPTIONS') return new Response(null, { status: 204, headers: { ...cors, 'access-control-allow-methods': 'GET,POST,OPTIONS', 'access-control-allow-headers': 'Content-Type, X-Setup-Secret', 'access-control-max-age': '86400' } });
  if (path.startsWith('/api/') && request.headers.get('Origin') && !cors['access-control-allow-origin']) return fail('Origin не разрешён', 403);

  if (path === '/api/health' && method === 'GET') {
    const row = await env.DB.prepare('SELECT COUNT(*) AS count FROM users').first();
    return json({ ok: true, service: 'MATSUO ADD PLANNER API', database: 'connected', initialized: row.count > 0 }, 200, cors);
  }
  if (path === '/api/setup' && method === 'POST') {
    if (!env.BOOTSTRAP_SECRET) return fail('Не задан Worker Secret BOOTSTRAP_SECRET', 503);
    const supplied = request.headers.get('X-Setup-Secret') || '';
    if (supplied.length !== env.BOOTSTRAP_SECRET.length || !timingSafeEqual(supplied, env.BOOTSTRAP_SECRET)) return fail('Неверный код первоначальной настройки', 403);
    const count = await env.DB.prepare('SELECT COUNT(*) AS count FROM users').first();
    if (count.count !== 0) return fail('Первоначальная настройка уже выполнена', 409);
    const body = await request.json().catch(() => null);
    if (!body || !/^[a-zA-Z0-9._-]{3,32}$/.test(body.username || '') || typeof body.displayName !== 'string' || body.displayName.trim().length < 2 || typeof body.password !== 'string' || body.password.length < 12) return fail('Укажите логин (3–32 символа), имя и пароль не короче 12 символов');
    const { salt, hash } = await newPassword(body.password);
    const userId = randomId();
    await env.DB.batch([
      env.DB.prepare('INSERT INTO users(id,username,display_name,password_hash,password_salt,password_iterations) VALUES(?,?,?,?,?,?)').bind(userId, body.username, body.displayName.trim(), hash, salt, ITERATIONS),
      env.DB.prepare("INSERT INTO user_roles(user_id,role_id) VALUES(?, 'owner')").bind(userId),
      env.DB.prepare("INSERT INTO audit_log(id,actor_user_id,action,entity_type,entity_id,details_json) VALUES(?,?,'owner.bootstrap','user',?,'{}')").bind(randomId(), userId, userId)
    ]);
    return json({ ok: true, message: 'Владелец создан. Теперь войдите через /api/login.' }, 201, cors);
  }
  if (path === '/api/login' && method === 'POST') {
    const body = await request.json().catch(() => null);
    if (!body || typeof body.username !== 'string' || typeof body.password !== 'string') return fail('Введите логин и пароль');
    const row = await env.DB.prepare('SELECT id,password_hash,password_salt,password_iterations,is_active FROM users WHERE username=? COLLATE NOCASE').bind(body.username.trim()).first();
    if (!row || !row.is_active) return fail('Неверный логин или пароль', 401);
    const candidate = await passwordHash(body.password, row.password_salt, row.password_iterations);
    if (!timingSafeEqual(candidate, row.password_hash)) return fail('Неверный логин или пароль', 401);
    const token = b64(crypto.getRandomValues(new Uint8Array(32)));
    const expires = new Date(Date.now() + SESSION_DAYS * 86400000).toISOString();
    await env.DB.prepare('INSERT INTO sessions(id,user_id,token_hash,expires_at) VALUES(?,?,?,?)').bind(randomId(), row.id, await sha256(token), expires).run();
    await audit(env.DB, row.id, 'auth.login', 'user', row.id);
    return json({ ok: true }, 200, { ...cors, 'set-cookie': `matsuo_session=${encodeURIComponent(token)}${cookieOptions(env)}; Expires=${new Date(expires).toUTCString()}` });
  }
  if (path === '/api/logout' && method === 'POST') {
    const token = cookieValue(request, 'matsuo_session');
    if (token) await env.DB.prepare('DELETE FROM sessions WHERE token_hash=?').bind(await sha256(token)).run();
    return json({ ok: true }, 200, { ...cors, 'set-cookie': `matsuo_session=; Max-Age=0${cookieOptions(env)}` });
  }
  if (path === '/api/me' && method === 'GET') {
    const user = await currentUser(request, env);
    if (!user) return fail('Требуется авторизация', 401, cors);
    return json({ ok: true, user: { id: user.id, username: user.username, displayName: user.displayName, roles: user.roles, permissions: user.permissions } }, 200, cors);
  }
  if (path === '/api/projects' && method === 'GET') {
    const auth = await requirePermission(request, env, 'calendar.view'); if (auth.response) return auth.response;
    const rows = await env.DB.prepare('SELECT id,name,short_code AS shortCode FROM projects WHERE is_active=1 ORDER BY name').all();
    return json({ ok: true, projects: rows.results || [] }, 200, cors);
  }
  if (path === '/api/calendar' && method === 'GET') {
    const auth = await requirePermission(request, env, 'calendar.view'); if (auth.response) return auth.response;
    const month = url.searchParams.get('month') || '';
    if (!/^\d{4}-\d{2}$/.test(month)) return fail('Параметр month должен иметь формат YYYY-MM', 400, cors);
    const rows = await env.DB.prepare(`SELECT s.id,s.scheduled_date AS date,s.placement,s.material_type AS materialType,s.status,s.assignee_id AS assigneeId,s.manually_confirmed AS manuallyConfirmed,p.name AS project,m.ad_text AS adText,f.original_name AS fileName
      FROM schedule_items s JOIN projects p ON p.id=s.project_id LEFT JOIN materials m ON m.id=s.material_id LEFT JOIN files f ON f.id=m.file_id
      WHERE substr(s.scheduled_date,1,7)=? ORDER BY s.scheduled_date,s.placement,p.name`).bind(month).all();
    return json({ ok: true, items: rows.results || [] }, 200, cors);
  }
  return fail('Маршрут не найден', 404, cors);
}
function timingSafeEqual(a, b) {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}
export default {
  async fetch(request, env) {
    try { return await handle(request, env); }
    catch (error) {
      // Do not return stack traces or secrets to clients.
      return json({ ok: false, error: 'Внутренняя ошибка сервера' }, 500, corsHeaders(request, env));
    }
  },
  async scheduled(controller, env, ctx) {
    // Daily closing and reminders will be added in the next implementation milestone.
    ctx.waitUntil(env.DB.prepare("INSERT INTO backup_log(id,backup_type,status,details_json) VALUES(?, 'cron-heartbeat','ok',?)")
      .bind(randomId(), JSON.stringify({ cron: controller.cron, scheduledTime: controller.scheduledTime })).run());
  }
};