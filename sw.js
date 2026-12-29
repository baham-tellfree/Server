'use strict';
/* Service worker: web-push ringing + tap-to-open. iOS 16.4+ requires the
   PWA to be added to the Home Screen before push works. */

self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (e) => e.waitUntil(self.clients.claim()));

self.addEventListener('push', (event) => {
  let data = {};
  try { data = event.data.json(); } catch (_) { data = { title: 'Baham Tell', body: event.data && event.data.text() }; }
  const options = {
    body: data.body || '',
    icon: '/icon.svg',
    badge: '/icon.svg',
    tag: data.kind === 'call' ? 'incoming-call' : 'sms',
    renotify: true,
    requireInteraction: data.kind === 'call',
    data: { room: data.room || '', kind: data.kind || '' },
    actions: data.kind === 'call' ? [{ action: 'answer', title: 'رد' }, { action: 'reject', title: 'رفض' }] : []
  };
  event.waitUntil(self.registration.showNotification(data.title || 'Baham Tell', options));
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const room = (event.notification.data && event.notification.data.room) || '';
  const action = event.action || '';
  const target = '/?room=' + encodeURIComponent(room) + (action ? '&action=' + action : '');
  event.waitUntil((async () => {
    const clients = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    for (const client of clients) {
      if ('focus' in client) {
        client.postMessage({ type: 'notification-action', action, room });
        return client.focus();
      }
    }
    return self.clients.openWindow(target);
  })());
});
