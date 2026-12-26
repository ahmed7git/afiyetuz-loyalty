'use strict';

const CACHE_NAME = 'afiyetuz-loyalty-v28-__BUILD__';
const PRECACHE_URLS = [
  '/card',
  '/manifest.webmanifest',
  '/css/tokens.css',
  '/css/card.css',
  '/js/card.js',
  '/js/theme.js',
  '/assets/logo.svg',
  '/assets/stamp-dish.webp',
  '/assets/card-ornament-top.svg',
  '/assets/card-ornament-bottom.svg',
  '/assets/card-ornament-top-dark.svg',
  '/assets/card-ornament-bottom-dark.svg',
  '/assets/wordmark.svg',
  '/assets/icon-192.png',
  '/assets/badge-96.png',
  '/assets/apple-touch-icon.png',
  '/fonts/ibm-plex-sans-arabic-arabic-400-normal.woff2',
  '/fonts/ibm-plex-sans-arabic-arabic-500-normal.woff2',
  '/fonts/ibm-plex-sans-arabic-arabic-600-normal.woff2',
  '/fonts/ibm-plex-sans-arabic-arabic-700-normal.woff2',
  '/fonts/ibm-plex-sans-arabic-latin-400-normal.woff2',
  '/fonts/ibm-plex-sans-arabic-latin-600-normal.woff2',
  '/fonts/ibm-plex-sans-arabic-latin-700-normal.woff2',
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) => cache.addAll(PRECACHE_URLS.map((u) => (u.includes('?v=') ? u : new Request(u, { cache: 'reload' }))))).catch(() => {})
  );
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(keys.filter((k) => k !== CACHE_NAME).map((k) => caches.delete(k)))
    )
  );
  self.clients.claim();
});

// iPhone withdraws the permission if a message arrives and nothing is shown, so something always is
self.addEventListener('push', (event) => {
  let message = {};
  try { message = event.data.json(); } catch {}
  event.waitUntil(self.registration.showNotification(message.title || 'عافيتوز', {
    body: message.body || 'افتح بطاقتك لترى آخر تحديث.',
    icon: '/assets/icon-192.png',
    badge: '/assets/badge-96.png',
    vibrate: [180, 90, 180],
    tag: message.id || undefined,
    lang: 'ar',
    dir: 'rtl',
    data: { url: message.url || '/card' },
  }));
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const url = new URL(event.notification.data.url, self.location.origin).href;
  event.waitUntil((async () => {
    const open = (await self.clients.matchAll({ type: 'window', includeUncontrolled: true }))
      .find((c) => new URL(c.url).pathname === new URL(url).pathname);
    if (!open) return self.clients.openWindow(url);
    await open.focus();
    return open.navigate(url).catch(() => {});
  })());
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;

  // Never cache dynamic API/claim/cashier endpoints
  if (url.pathname.startsWith('/api/') || url.pathname.startsWith('/claim') || url.pathname === '/' || url.pathname.startsWith('/cashier')) {
    return;
  }

  // Pictures, fonts, styles and scripts carry the version of their content in the address, so the saved copy is
  // always the right one: no need to ask the network first
  if (url.searchParams.has('v')) {
    event.respondWith(caches.match(req).then((saved) => saved || fetch(req).then((res) => {
      if (res.ok) {
        const clone = res.clone();
        caches.open(CACHE_NAME).then((cache) => cache.put(req, clone)).catch(() => {});
      }
      return res;
    })));
    return;
  }

  // Normalize /card?id=... to /card for offline shell match
  const cacheKey = url.pathname === '/card' ? '/card' : req;

  event.respondWith(
    fetch(req)
      .then((res) => {
        if (res && res.ok) {
          const clone = res.clone();
          caches.open(CACHE_NAME).then((cache) => cache.put(cacheKey, clone)).catch(() => {});
        }
        return res;
      })
      .catch(() => caches.match(cacheKey))
  );
});
