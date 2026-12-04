// Cloudflare Pages Function: same-origin API bridge to the dedicated Worker.
// Configure a Pages Service Binding named API pointing to the MATSUO API Worker.
export async function onRequest({ request, env }) {
  if (!env.API || typeof env.API.fetch !== "function") {
    return new Response(JSON.stringify({
      ok: false,
      error: {
        code: "API_BINDING_MISSING",
        message: "Сервер API ещё не подключён к сайту"
      }
    }), {
      status: 503,
      headers: {
        "content-type": "application/json; charset=utf-8",
        "cache-control": "no-store"
      }
    });
  }
  return env.API.fetch(request);
}
