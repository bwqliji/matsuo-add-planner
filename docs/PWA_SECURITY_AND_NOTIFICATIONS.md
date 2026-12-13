# MATSUO PWA: installation, security and push notifications

Updated: 2026-12-13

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

## Push sender implementation and remaining verification
- Worker code now implements Web Push payload encryption (P-256 ECDH, HKDF-SHA-256 and AES-128-GCM), VAPID ES256 authorization and delivery from the minute Cron.
- Migration 0011 adds a durable delivery ledger per reminder and device. Each device is claimed independently; a device that accepted the push is not sent a duplicate while another device retries.\n- Temporary failures retry after 2, 5, 15, 30 and 60 minutes, up to six attempts. HTTP 404/410 marks that device expired and removes its subscription. Completed devices are not resent.
- A successful provider response means the push service accepted the message; it does not prove that Android displayed it. Runtime delivery, provider compatibility and Android display behavior still need verification.
- Generate a matching VAPID P-256 key pair. Keep the 32-byte private scalar only as a Cloudflare Worker Secret; expose the 65-byte uncompressed public key as a Worker variable. Both values are base64url without padding. Set `VAPID_SUBJECT` to a real `mailto:` contact or HTTPS URL. Never commit keys to the repository.
- Test on a real Android device with the PWA installed, including locked screen, app closed, permission revoked, logout and offline/reconnect scenarios.
- The Telegram UI and scheduled delivery have been retired. Legacy Telegram API routes return HTTP 410. Old helper code and tables remain unused temporarily to avoid destructive data removal before the Web Push replacement is verified.

## API
- GET /api/v1/push/public-key — reports whether the public VAPID key is configured and returns it when valid.
- GET /api/v1/push/subscriptions — reports the signed-in user's registered device count.
- POST /api/v1/push/subscriptions — stores a subscription for the signed-in user; requires CSRF and a configured public key.
- DELETE /api/v1/push/subscriptions — removes the specified endpoint for the signed-in user; requires CSRF.
- D1 migrations: `backend/migrations/0010_web_push_subscriptions.sql` and `backend/migrations/0011_push_delivery_attempts.sql`.

## Security requirements
- Publish only over HTTPS on the official Cloudflare Pages/custom domain.
- Install only from the official site using the browser's own “Install app / Add to Home screen” flow. Do not distribute APKs from file-sharing sites or unknown links.
- Never ask users to paste passwords, Cloudflare secrets, VAPID private keys, or tokens into chat or frontend code.
- Do not cache /api/ responses, account-specific HTML, or uploaded private media in the service worker.
- Keep the Worker secrets and D1 data server-side; enforce authentication, CSRF, same-origin validation, permissions, rate limits, and audit logging.
- Do not claim that any software is absolutely virus-proof. Reduce risk through trusted HTTPS delivery, controlled dependencies, updates, and security testing.

## Deployment status
The installable PWA and its backend are the application itself; a separate public marketing website is not planned. Cloudflare Pages will only host the installable app shell over HTTPS, while the Worker and D1 provide the backend. The PWA, subscription management and Web Push sender code are committed but not deployed or verified on a real device. VAPID keys are not configured and Android push delivery is not operational. Do not tell users that phone push notifications are already working.
