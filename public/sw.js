// Service worker: rende l'app installabile e mostra una pagina di cortesia senza connessione.
// Conserva solo i file elencati qui: mai messaggi, risposte delle API o codice dell'app,
// che arriva sempre aggiornato dal server.
// Il server ci mette davanti crypto.js, keystore.js, media.js e session.js (vedi src/server.js).
const CACHE = 'chiacchiere-1';
const FILES = ['/offline', '/style.css', '/favicon.svg'];

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(CACHE).then((cache) => cache.addAll(FILES.map((f) => new Request(f, { cache: 'reload' }))))
    .catch(() => {})); // senza pagina di cortesia le notifiche funzionano lo stesso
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

/* ---------- Notifiche ---------- */

// L'avviso arriva vuoto: i messaggi nuovi si chiedono al server, ancora cifrati, e si decifrano qui
// con la chiave conservata su questo dispositivo. Google, Apple e gli altri non vedono nulla.
const MAX_SHOWN = 5; // oltre, un'unica notifica riassume i più vecchi
const KINDS = {
  image: ['📷 Foto', '/icons/tipo-foto.png'], video: ['🎬 Video', '/icons/tipo-video.png'],
  audio: ['🎵 Audio', '/icons/tipo-audio.png'], other: ['📄 Documento', '/icons/tipo-documento.png'],
};

const ask = async (path) => {
  const res = await fetch(`/api${path}`, { signal: AbortSignal.timeout(8000) });
  if (!res.ok) throw new Error(String(res.status));
  return res.json();
};
const show = (title, options) => self.registration.showNotification(title, { icon: '/icons/icon-192.png', lang: 'it', ...options });
const showGeneric = () => show('Nuovo messaggio', { body: 'Apri Chiacchiere per leggerlo.', tag: 'generico', data: { url: '/' } });
const tell = async (message) => {
  for (const client of await self.clients.matchAll({ type: 'window', includeUncontrolled: true })) client.postMessage(message);
};

// Sola lettura: se la chiave di un contatto è cambiata, a segnalarlo e a ricordarlo è la pagina.
async function openChats(me) {
  const identity = await loadIdentity(me.id);
  if (!identity || identity.publicKey !== me.publicKey) throw new Error('Chiave assente');
  const session = new ChatSession({ api: ask, me, privateKey: identity.privateKey, pins: { get: pinsFor(me.id).get, set: async () => {} } });
  await session.load();
  return session;
}
async function showMessage(session, m, options) {
  const chat = session.find(m.conversationId);
  const view = await session.decrypt(m, chat);
  const [label, icon] = view.media ? KINDS[view.media.type.split('/')[0]] || KINDS.other : [];
  const full = view.media ? mediaCaption(view.media, view.text) : view.text;
  const text = full.length > 200 ? `${full.slice(0, 200)}…` : full;
  const body = view.error ? 'Nuovo messaggio' : [label, text].filter(Boolean).join(': ');
  await show(chat.isGroup ? chat.title : view.from, {
    body: chat.isGroup ? `${view.from}: ${body}` : body, ...(icon && { icon }),
    tag: `m${m.id}`, timestamp: Date.parse(m.createdAt), data: { url: `/#${chat.id}`, chatId: chat.id }, ...options,
  });
}

// pushed: chiamata da un avviso del servizio push. In quel caso il browser pretende che si mostri sempre qualcosa.
async function announce(pushed) {
  let news;
  try { news = await ask('/push/unread'); } catch { if (pushed) await showGeneric(); return; }
  if (news.test) {
    await showTest();
    return;
  }
  const { me } = news;
  const known = await loadAnnounced(me.id).catch(() => null);
  const seen = new Set(known);
  const newest = Math.max(0, ...[...seen].filter((k) => k[0] === 'm').map((k) => Number(k.slice(1))));
  const messages = news.messages.filter((m) => !seen.has(`m${m.id}`) && (m.fresh || (known && m.id > newest)));
  const requests = news.from.filter((r) => !seen.has(`r${r.id}`) && (r.fresh || known));

  for (const r of requests) {
    await show(r.nickname, { body: '👋 Ti ha inviato una richiesta di amicizia', tag: `r${r.id}`, data: { url: '/rubrica', requests: true } });
  }
  const latest = messages.slice(0, MAX_SHOWN).reverse(); // dal server arrivano dal più recente
  const repeat = pushed && !requests.length && !latest.length ? news.messages[0] : null;
  try {
    const session = (latest.length || repeat) && await openChats(me);
    if (messages.length > latest.length) {
      await show('Chiacchiere', { body: `${news.count} messaggi non letti`, tag: 'riassunto', data: { url: '/' } });
    }
    for (const m of latest) await showMessage(session, m);
    if (repeat) await showMessage(session, repeat, { silent: true }); // già annunciato: resta com'è, senza suonare di nuovo
  } catch { await showGeneric(); }
  await saveAnnounced(me.id, [...seen, ...news.messages.map((m) => `m${m.id}`).reverse(), ...news.from.map((r) => `r${r.id}`)]
    .filter((k, i, all) => all.indexOf(k) === i).slice(-300)).catch(() => {});

  if (pushed && !requests.length && !news.messages.length) { // letto nel frattempo: compare e sparisce
    await show('Chiacchiere', { body: 'Nessun messaggio da leggere', tag: 'letto', silent: true, data: { url: '/' } });
    for (const n of await self.registration.getNotifications({ tag: 'letto' })) n.close();
  }
}
async function showTest() {
  await show('Chiacchiere', { body: 'Le notifiche funzionano su questo dispositivo', tag: 'prova', data: { url: '/settings' } });
  await tell('prova-mostrata');
}

// Un controllo alla volta, così lo stesso messaggio non viene annunciato due volte.
let queue = Promise.resolve();
function inOrder(task) {
  const done = queue.then(task);
  queue = done.catch(() => {});
  return done;
}
self.addEventListener('push', (e) => e.waitUntil(inOrder(() => announce(true))));
// Richieste delle pagine aperte (vedi push.js).
self.addEventListener('message', (e) => {
  if (e.data === 'controlla') e.waitUntil(inOrder(() => announce(false)));
  if (e.data === 'prova') e.waitUntil(inOrder(showTest));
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
