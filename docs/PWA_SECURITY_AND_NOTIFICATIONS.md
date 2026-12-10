# MATSUO PWA: installation, security and push notifications

Updated: 2026-12-10

## Implemented in the PWA foundation
- Web app manifest with standalone display, Russian metadata and graphite, dark-wine and antique-gold Japanese heritage brand colors.
- Application icons in SVG format.
- Service worker registration and an install button shown only when the browser exposes the install prompt.
- Service worker caches only the public application shell. Requests under /api/ are never cached; authenticated API responses and user data must remain network-only.
- Push event and notification-click handlers are present in the service worker. They display notifications received by the browser; this alone does not subscribe a user or send push messages.
- Baseline Cloudflare Pages security headers: MIME sniffing protection, frame denial, strict referrer policy, restrictive unused-device permissions, HSTS, and no-cache for the service worker/manifest.

## Important: push delivery is not complete yet
A working notification channel requires all of the following before the Telegram delivery path can be retired:
1. Add a D1 table for browser push subscriptions, with user ownership, endpoint uniqueness, timestamps, and revocation.
2. Implement authenticated subscribe/unsubscribe endpoints with CSRF and same-origin checks.
3. Generate and store VAPID keys only as Cloudflare Worker secrets. Never commit private keys or put them in the browser bundle.
4. Implement Web Push encryption and VAPID authorization in the Worker, with expired/invalid endpoint cleanup and safe retry behavior.
5. Add an explicit user-gesture permission flow in the app, subscription lifecycle handling, and a visible status for denied/unsupported permissions.
6. Change the reminder Cron delivery from Telegram to push, while preserving the in-app reminder center and Moscow-time schedule.
7. Test on a real Android device with the app installed, including locked screen, app closed, snooze, logout, revoked permission, and offline/reconnect scenarios.

## Security requirements
- Publish only over HTTPS on the official Cloudflare Pages/custom domain.
- Install only from the official site using the browser's own “Install app / Add to Home screen” flow. Do not distribute APKs from file-sharing sites or unknown links.
- Never ask users to paste passwords, Cloudflare secrets, VAPID private keys, or tokens into chat or frontend code.
- Do not cache /api/ responses, account-specific HTML, or uploaded private media in the service worker.
- Keep the Worker secrets and D1 data server-side; enforce authentication, CSRF, same-origin validation, permissions, rate limits, and audit logging.
- Do not claim that any software is absolutely virus-proof. Reduce risk through trusted HTTPS delivery, controlled dependencies, updates, and security testing.

## Deployment status
The PWA foundation is committed to the repository but is not yet deployed or verified on a real device. Push sending and subscription endpoints are not implemented yet. Do not tell users that phone push notifications are already operational.
