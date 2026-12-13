# MATSUO PWA: installation, security and push notifications

Updated: 2026-12-10

## Implemented in the PWA foundation
- Web app manifest with standalone display, Russian metadata and graphite, dark-wine and antique-gold Japanese heritage brand colors.
- Application icons in SVG format.
- Service worker registration and an install button shown only when the browser exposes the install prompt.
- Service worker caches only the public application shell. Requests under /api/ are never cached; authenticated API responses and user data remain network-only.
- Push event and notification-click handlers are present in the service worker.
- A per-device notification settings panel is present in the signed-in app. It checks browser support, requests permission only after a user action, creates a PushSubscription, and supports disabling the subscription on this device. The former Telegram settings panel is removed.
- Worker endpoints expose the configured VAPID public key and manage authenticated per-user subscriptions with CSRF protection.
- Migration 0010 adds a private D1 table for endpoint and encryption-key material. The subscription table is not included in public exports.
- Baseline Cloudflare Pages security headers: MIME sniffing protection, frame denial, strict referrer policy, restrictive unused-device permissions, HSTS, and no-cache for the service worker/manifest.

## Important: push delivery is not complete yet
The current work stores device subscriptions; it does not yet send Web Push messages. A working notification channel still requires:
1. Generate a VAPID key pair. Keep the private key only as a Cloudflare Worker Secret; expose the public key as a Worker variable. Never commit either key to the repository.
2. Implement Web Push payload encryption (ECDH, HKDF and AES-GCM) and VAPID authorization in the Worker.
3. Add delivery from the reminder Cron, including expired/invalid endpoint cleanup, safe retry behavior and idempotent reminder claiming.
4. Test on a real Android device with the PWA installed, including locked screen, app closed, snooze, logout, revoked permission, and offline/reconnect scenarios.
5. The Telegram UI and scheduled delivery have been retired. Legacy Telegram API routes return HTTP 410. Old helper code and tables remain unused temporarily to avoid destructive data removal before the Web Push replacement is verified.

## API
- GET /api/v1/push/public-key — reports whether the public VAPID key is configured and returns it when valid.
- GET /api/v1/push/subscriptions — reports the signed-in user's registered device count.
- POST /api/v1/push/subscriptions — stores a subscription for the signed-in user; requires CSRF and a configured public key.
- DELETE /api/v1/push/subscriptions — removes the specified endpoint for the signed-in user; requires CSRF.
- D1 migration: backend/migrations/0010_web_push_subscriptions.sql.

## Security requirements
- Publish only over HTTPS on the official Cloudflare Pages/custom domain.
- Install only from the official site using the browser's own “Install app / Add to Home screen” flow. Do not distribute APKs from file-sharing sites or unknown links.
- Never ask users to paste passwords, Cloudflare secrets, VAPID private keys, or tokens into chat or frontend code.
- Do not cache /api/ responses, account-specific HTML, or uploaded private media in the service worker.
- Keep the Worker secrets and D1 data server-side; enforce authentication, CSRF, same-origin validation, permissions, rate limits, and audit logging.
- Do not claim that any software is absolutely virus-proof. Reduce risk through trusted HTTPS delivery, controlled dependencies, updates, and security testing.

## Deployment status
The PWA and subscription-management foundation are committed but not deployed or verified on a real device. VAPID keys are not configured, Web Push sending is not implemented, and Android push delivery is not operational. Do not tell users that phone push notifications are already working.
