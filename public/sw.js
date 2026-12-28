// Service worker: rende l'app installabile e mostra una pagina di cortesia senza connessione.
// Conserva solo i file elencati qui: mai messaggi, risposte delle API o codice dell'app,
// che arriva sempre aggiornato dal server.
const CACHE = 'chiacchiere-1';
const FILES = ['/offline', '/style.css', '/favicon.svg'];

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(CACHE).then((cache) => cache.addAll(FILES.map((f) => new Request(f, { cache: 'reload' })))));
  self.skipWaiting();
});
self.addEventListener('activate', (e) => {
  e.waitUntil(caches.keys()
    .then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
    .then(() => self.clients.claim()));
});
self.addEventListener('fetch', (e) => {
  const { request } = e;
  const { origin, pathname } = new URL(request.url);
  if (request.method !== 'GET' || origin !== self.location.origin) return;
  if (request.mode === 'navigate') {
    e.respondWith(fetch(request).catch(() => caches.match('/offline')));
  } else if (FILES.includes(pathname)) {
    e.respondWith(fetch(request).catch(() => caches.match(pathname)));
  }
});

/* ---------- Notifiche push ---------- */

// L'avviso arriva vuoto: che cosa c'è di nuovo lo si chiede al server. Testo e nomi non compaiono mai.
self.addEventListener('push', (e) => {
  e.waitUntil((async () => {
    const { count = 0, chats = [], requests = 0, test = false } = await fetch('/api/push/unread', { signal: AbortSignal.timeout(8000) })
      .then((res) => (res.ok ? res.json() : {})).catch(() => ({}));
    const parts = [];
    if (test) parts.push('Le notifiche funzionano su questo dispositivo');
    else if (count) parts.push(count > 1 ? `${count} messaggi non letti` : 'Nuovo messaggio');
    if (requests && !test) parts.push(requests > 1 ? `${requests} richieste di amicizia` : 'Nuova richiesta di amicizia');
    // Il browser pretende che a ogni avviso corrisponda una notifica, anche se nel frattempo si è letto tutto.
    await self.registration.showNotification('Chiacchiere', {
      body: parts.join(' · ') || 'Ci sono novità',
      icon: '/icons/icon-192.png', lang: 'it', tag: 'messaggi', renotify: true,
      data: { url: requests && !count ? '/rubrica' : chats.length === 1 ? `/#${chats[0]}` : '/' },
    });
  })());
});
self.addEventListener('notificationclick', (e) => {
  e.notification.close();
  e.waitUntil((async () => {
    const { url } = e.notification.data;
    const [open] = await self.clients.matchAll({ type: 'window' });
    if (!open) return self.clients.openWindow(url);
    await open.focus().catch(() => {});
    return open.navigate(url);
  })().catch(() => self.clients.openWindow(e.notification.data.url)));
});
