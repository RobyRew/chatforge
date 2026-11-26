/*
 * ChatForge service worker: Web Push only. A push carries no content (the server cannot read messages, and the keys
 * to decrypt them live with the page's MLS worker), so it shows "New message" or "Incoming call"; tapping opens Chat.
 * Nothing is cached here: the app always loads fresh from the server.
 */
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (event) => event.waitUntil(self.clients.claim()));

self.addEventListener('push', (event) => {
  let data = {};
  try {
    data = event.data ? event.data.json() : {};
  } catch {
    data = {};
  }
  event.waitUntil(
    (async () => {
      const windows = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
      // An open, visible ChatForge already shows the message (and rings for a call).
      if (windows.some((w) => w.visibilityState === 'visible')) return;
      const call = data.t === 'call';
      await self.registration.showNotification(call ? 'Incoming call' : 'New message', {
        body: call ? 'Open ChatForge to answer.' : 'Open ChatForge to read it.',
        tag: data.c ? `chatforge-${data.c}` : 'chatforge',
        renotify: true,
        requireInteraction: call,
        silent: !call && data.s === 1,
        icon: '/icon-192.png',
        badge: '/icon-192.png',
        data: { url: '/chat' },
      });
    })(),
  );
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  event.waitUntil(
    (async () => {
      const windows = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
      for (const w of windows) {
        if (new URL(w.url).origin === self.location.origin && 'focus' in w) {
          await w.focus();
          if ('navigate' in w) await w.navigate('/chat').catch(() => undefined);
          return;
        }
      }
      await self.clients.openWindow('/chat');
    })(),
  );
});
