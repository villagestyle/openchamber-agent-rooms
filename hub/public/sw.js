/* Agent Rooms Hub service worker: approval notifications only. */
'use strict';

self.addEventListener('install', () => {
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(self.clients.claim());
});

function notificationFrom(payload) {
  if (!payload || payload.type === 'push.test') {
    return {
      title: '推送已开启',
      body: '有新审批时，Agent Rooms 会在这里提醒你。',
      url: '/#tab=approvals',
      tag: 'push-test',
    };
  }
  const count = Number(payload.count) > 0 ? Math.floor(Number(payload.count)) : 1;
  const roomId = typeof payload.roomId === 'string' ? payload.roomId : '';
  const nodeId = typeof payload.nodeId === 'string' ? payload.nodeId : '';
  const roomName = typeof payload.roomName === 'string' ? payload.roomName : '';
  const url = roomId && nodeId
    ? '/#room=' + encodeURIComponent(nodeId + '/' + roomId) + '&tab=approvals'
    : '/#tab=approvals';
  return {
    title: '待批 ' + count,
    body: roomName ? '房间 ' + roomName + ' 有新的审批请求' : '有新的审批请求',
    url,
    tag: 'approval:' + nodeId + '/' + roomId,
  };
}

self.addEventListener('push', (event) => {
  let payload = null;
  try {
    payload = event.data ? event.data.json() : null;
  } catch {
    payload = null;
  }
  const notice = notificationFrom(payload);
  event.waitUntil((async () => {
    if (payload && payload.type === 'approval.pending' && typeof payload.count === 'number') {
      try {
        if (self.navigator && typeof self.navigator.setAppBadge === 'function') {
          await self.navigator.setAppBadge(payload.count);
        }
      } catch {
        /* Badging is optional. */
      }
    }
    await self.registration.showNotification(notice.title, {
      body: notice.body,
      icon: '/icon-192.png',
      badge: '/icon-192.png',
      tag: notice.tag,
      renotify: true,
      data: { url: notice.url },
    });
  })());
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const target = event.notification.data && typeof event.notification.data.url === 'string'
    ? event.notification.data.url
    : '/#tab=approvals';
  event.waitUntil((async () => {
    const windows = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    for (const client of windows) {
      try {
        if (typeof client.navigate === 'function') await client.navigate(target);
        if (typeof client.focus === 'function') return await client.focus();
      } catch {
        /* Try the next window. */
      }
    }
    if (self.clients.openWindow) return self.clients.openWindow(target);
  })());
});
