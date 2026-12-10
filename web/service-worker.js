'use strict';
/* Cache only the public application shell. Never cache API responses,
   account pages, user data, uploaded media, or authentication cookies. */
const CACHE_NAME = 'matsuo-shell-v1';
const APP_SHELL = ['./', './index.html', './manifest.webmanifest', './icons/app-192.svg', './icons/app-512.svg'];
self.addEventListener('install', event => {
  event.waitUntil(caches.open(CACHE_NAME).then(cache => cache.addAll(APP_SHELL)).then(() => self.skipWaiting()));
});
self.addEventListener('activate', event => {
  event.waitUntil(caches.keys().then(keys => Promise.all(keys.filter(key => key !== CACHE_NAME).map(key => caches.delete(key)))).then(() => self.clients.claim()));
});
self.addEventListener('fetch', event => {
  const request = event.request;
  const url = new URL(request.url);
  if (request.method !== 'GET' || url.origin !== self.location.origin || url.pathname.includes('/api/')) return;
  if (request.mode === 'navigate') {
    event.respondWith(fetch(request).then(response => {
      if (response.ok) { const copy = response.clone(); caches.open(CACHE_NAME).then(cache => cache.put('./index.html', copy)); }
      return response;
    }).catch(() => caches.match('./index.html')));
    return;
  }
  if (url.pathname.endsWith('.webmanifest') || url.pathname.endsWith('.svg') || url.pathname.endsWith('.css') || url.pathname.endsWith('.js')) {
    event.respondWith(caches.match(request).then(cached => cached || fetch(request)));
  }
});
self.addEventListener('push', event => {
  let payload = {};
  try { payload = event.data ? event.data.json() : {}; } catch (_) { payload = { body: event.data ? event.data.text() : '' }; }
  const title = typeof payload.title === 'string' ? payload.title : 'MATSUO ADD PLANNER';
  const options = {
    body: typeof payload.body === 'string' ? payload.body : 'У вас есть новое напоминание.',
    icon: './icons/app-192.svg',
    badge: './icons/app-192.svg',
    tag: typeof payload.tag === 'string' ? payload.tag : 'matsuo-reminder',
    data: { url: typeof payload.url === 'string' && payload.url.startsWith('/') ? payload.url : './' },
    renotify: false
  };
  event.waitUntil(self.registration.showNotification(title, options));
});
self.addEventListener('notificationclick', event => {
  event.notification.close();
  const target = new URL(event.notification.data && event.notification.data.url || './', self.location.origin).href;
  event.waitUntil(self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then(clients => {
    const existing = clients.find(client => new URL(client.url).origin === self.location.origin);
    if (existing) return existing.navigate(target).then(() => existing.focus());
    return self.clients.openWindow(target);
  }));
});
