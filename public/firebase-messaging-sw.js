// DataAbeg Firebase Cloud Messaging (FCM) Background Service Worker
// Handles native background push notifications even when the browser/PWA is closed.

self.addEventListener('install', () => {
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(self.clients.claim());
});

self.addEventListener('push', (event) => {
  let title = 'DataAbeg Deal Alert';
  let body = 'New cheap mobile data bundles are live!';
  let url = '/dashboard/data';
  let tag = 'dataabeg-fcm';

  try {
    if (event.data) {
      const payload = event.data.json();
      const n = payload.notification || {};
      const d = payload.data || {};
      title = n.title || d.title || title;
      body = n.body || d.body || body;
      url = (payload.fcmOptions && payload.fcmOptions.link) || d.url || url;
      tag = d.tag || tag;
    }
  } catch {
    if (event.data) {
      body = event.data.text() || body;
    }
  }

  event.waitUntil(
    self.registration.showNotification(title, {
      body,
      icon: '/playstore-icon-512.png',
      badge: '/playstore-icon-512.png',
      vibrate: [180, 90, 180],
      tag,
      renotify: true,
      data: { url }
    })
  );
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const targetUrl = (event.notification.data && event.notification.data.url) || '/dashboard/data';
  const fullUrl = new URL(targetUrl, self.location.origin).href;

  event.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((clients) => {
      for (const client of clients) {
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
