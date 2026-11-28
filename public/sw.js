const CACHE = 'tgc-v1';
const ASSETS = ['/', '/index.html', '/manifest.json', '/socket.io/socket.io.js'];

self.addEventListener('install', e => {
  e.waitUntil(caches.open(CACHE).then(c => c.addAll(ASSETS).catch(() => {})));
  self.skipWaiting();
});

self.addEventListener('activate', e => {
  e.waitUntil(
    caches.keys().then(keys => Promise.all(keys.filter(k => k !== CACHE).map(k => caches.delete(k))))
  );
  self.clients.claim();
});

self.addEventListener('fetch', e => {
  if (e.request.method !== 'GET') return;
  const url = new URL(e.request.url);
  if (url.pathname.startsWith('/socket.io/') || url.pathname.startsWith('/vapid')) return;

  e.respondWith(
    fetch(e.request).then(resp => {
      const clone = resp.clone();
      caches.open(CACHE).then(c => c.put(e.request, clone)).catch(() => {});
      return resp;
    }).catch(() => caches.match(e.request).then(r => r || caches.match('/index.html')))
  );
});

self.addEventListener('push', e => {
  let data = { title: 'Новое сообщение', body: '' };
  try { data = e.data.json(); } catch { data.body = e.data?.text() || ''; }
  e.waitUntil(
    self.registration.showNotification(data.title, {
      body: data.body,
      tag: 'tgc-msg',
      renotify: true,
      vibrate: [80, 40, 80],
      data: { url: self.registration.scope },
    })
  );
});

self.addEventListener('notificationclick', e => {
  e.notification.close();
  e.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then(list => {
      for (const c of list) { if ('focus' in c) return c.focus(); }
      if (self.clients.openWindow) return self.clients.openWindow(e.notification.data?.url || '/');
    })
  );
});
