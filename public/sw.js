// DataAbeg High-Performance Service Worker (Offline Cache + Native Push Notifications)
const CACHE_NAME = 'dataabeg-pwa-v2';
const PRECACHE_ASSETS = [
  '/',
  '/dashboard',
  '/manifest.json',
  '/logo.svg',
  '/playstore-icon-512.png'
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) => {
      return cache.addAll(PRECACHE_ASSETS).catch(() => {});
    })
  );
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((keys) => {
      return Promise.all(
        keys.filter((key) => key !== CACHE_NAME).map((key) => caches.delete(key))
      );
    })
  );
  self.clients.claim();
});

// Handle incoming Web Push / FCM messages (even when browser tab is closed)
self.addEventListener('push', (event) => {
  let payload = {
    title: 'DataAbeg Deal Alert',
    body: 'New cheap mobile data bundles are live on DataAbeg!',
    url: '/dashboard/data',
    tag: 'dataabeg-broadcast'
  };

  try {
    if (event.data) {
      const parsed = event.data.json();
      const notif = parsed.notification || parsed.data || parsed;
      payload = {
        title: notif.title || payload.title,
        body: notif.body || payload.body,
        url: (parsed.fcmOptions && parsed.fcmOptions.link) || (parsed.data && parsed.data.url) || notif.url || '/dashboard/data',
        tag: (parsed.data && parsed.data.tag) || notif.tag || 'dataabeg-broadcast'
      };
    }
  } catch {
    if (event.data) {
      payload.body = event.data.text() || payload.body;
    }
  }

  event.waitUntil(
    self.registration.showNotification(payload.title, {
      body: payload.body,
      icon: '/playstore-icon-512.png',
      badge: '/playstore-icon-512.png',
      vibrate: [180, 90, 180],
      tag: payload.tag,
      renotify: true,
      data: { url: payload.url }
    })
  );
});

// Deep-link user directly to target page when tapping the native notification
self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const targetUrl = (event.notification.data && event.notification.data.url) || '/dashboard/data';
  const fullUrl = new URL(targetUrl, self.location.origin).href;

  event.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((clientList) => {
      for (const client of clientList) {
        if (client.url.startsWith(self.location.origin) && 'focus' in client) {
          if ('navigate' in client) {
            client.navigate(fullUrl).catch(() => {});
          }
          return client.focus();
        }
      }
      if (self.clients.openWindow) {
        return self.clients.openWindow(fullUrl);
      }
    })
  );
});

self.addEventListener('fetch', (event) => {
  // Only handle GET requests and skip API / Firestore / auth calls
  if (
    event.request.method !== 'GET' ||
    event.request.url.includes('/api/') ||
    event.request.url.includes('firestore.googleapis.com') ||
    event.request.url.includes('identitytoolkit.googleapis.com') ||
    event.request.url.includes('gladtidingsdata.com') ||
    event.request.url.includes('smeplug.ng')
  ) {
    return;
  }

  // Network first with cache fallback for HTML pages; Stale-while-revalidate for static assets
  event.respondWith(
    fetch(event.request)
      .then((networkResponse) => {
        if (networkResponse && networkResponse.status === 200) {
          const responseToCache = networkResponse.clone();
          caches.open(CACHE_NAME).then((cache) => {
            cache.put(event.request, responseToCache);
          });
        }
        return networkResponse;
      })
      .catch(async () => {
        const cached = await caches.match(event.request);
        if (cached) return cached;
        if (event.request.headers.get('accept')?.includes('text/html')) {
          return caches.match('/dashboard') || caches.match('/');
        }
        return new Response('Network error occurred. You appear to be offline.', {
          status: 503,
          headers: { 'Content-Type': 'text/plain' }
        });
      })
  );
});
