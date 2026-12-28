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
