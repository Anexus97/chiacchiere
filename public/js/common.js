import { available } from './crypto.js';
import { loadIdentity, forgetIdentity } from './keystore.js';

export const $ = (id) => document.getElementById(id);

// Crea elementi usando solo testo: il contenuto degli utenti non diventa mai HTML.
export function el(tag, props = {}, ...children) {
  const node = Object.assign(document.createElement(tag), props);
  node.append(...children.filter((c) => c !== null && c !== undefined));
  return node;
}

export async function api(path, { method = 'GET', body, raw, bytes } = {}) {
  const headers = { 'X-Requested-With': 'chiacchiere' };
  if (raw) headers['Content-Type'] = 'application/octet-stream';
  else if (body) headers['Content-Type'] = 'application/json';
  let res;
  try {
    res = await fetch(`/api${path}`, { method, headers, body: raw || (body && JSON.stringify(body)) });
    if (res.ok && bytes) return new Uint8Array(await res.arrayBuffer());
  } catch {
    throw new Error('Connessione assente, riprova.');
  }
  const data = await res.json().catch(() => ({}));
  if (res.status === 401 && location.pathname !== '/login') location.replace('/login');
  if (!res.ok) {
    throw Object.assign(new Error(data.error || (res.status === 413
      ? 'Il file è troppo grande per il server o per il reverse proxy.'
      : `Il server non risponde correttamente (${res.status}).`)), { status: res.status });
  }
  return data;
}

export function saveFile(blob, name) {
  const url = URL.createObjectURL(blob);
  el('a', { href: url, download: name }).click();
  setTimeout(() => URL.revokeObjectURL(url), 60000);
}

export function applyBackground(node, background) {
  const custom = background.startsWith('#');
  node.dataset.background = custom ? 'custom' : background;
  node.style.backgroundColor = custom ? background : '';
}

export function formatBytes(n) {
  const units = ['B', 'KB', 'MB', 'GB'];
  let i = 0;
  while (n >= 1000 && i < 3) { n /= 1000; i++; }
  return `${n.toLocaleString('it-IT', { maximumFractionDigits: i ? 1 : 0 })} ${units[i]}`;
}

export function setStatus(message, isError = false, target = 'status') {
  $(target).textContent = message;
  $(target).className = isError ? 'error' : 'success';
}

// Il browser concede la crittografia solo alle pagine sicure.
export function requireEncryption() {
  if (available) return true;
  document.body.replaceChildren(el('main', { className: 'auth' }, el('div', { className: 'card' },
    el('h1', {}, 'Serve una connessione sicura'),
    el('p', {}, 'I messaggi sono cifrati nel tuo browser, che lo permette solo in HTTPS. Apri l\'app con un indirizzo che inizia per https://.'))));
  return false;
}
export async function logout(me) {
  await api('/logout', { method: 'POST' }).catch(() => {});
  if (me) await forgetIdentity(me.id).catch(() => {});
  location.replace('/login');
}

// Sessione valida e chiave privata presente su questo dispositivo, altrimenti si torna al login.
export async function openSession() {
  if (!requireEncryption()) await new Promise(() => {});
  const me = await api('/me');
  const identity = await loadIdentity(me.id);
  // Senza la chiave privata su questo dispositivo serve di nuovo la password.
  if (!identity || identity.publicKey !== me.publicKey || me.temporaryPassword) {
    await logout(me);
    await new Promise(() => {});
  }
  document.documentElement.dataset.textSize = me.textSize;
  addEventListener('pageshow', (e) => { if (e.persisted) location.reload(); });
  return { me, privateKey: identity.privateKey };
}

// Pagine delle chat: menu e aggiornamenti in tempo reale. Il pannello di amministrazione è a parte.
export async function start() {
  const { me, privateKey } = await openSession();
  const here = location.pathname.replace(/\.html$/, '').replace('/index', '/');
  const link = (href, label) => {
    const a = el('a', { href }, label);
    if (here === href) a.setAttribute('aria-current', 'page');
    return a;
  };
  const badge = el('span', { className: 'badge', hidden: true });
  const friends = link('/rubrica', 'Rubrica');
  friends.append(badge);
  const exit = el('button', { className: 'quiet', onclick: () => logout(me) }, 'Esci');
  $('nav').replaceWith(el('nav', { className: 'nav' },
    link('/', 'Chat'), friends, link('/settings', 'Impostazioni'), exit));

  const events = new EventSource('/api/events');
  const refreshBadge = async () => {
    const { incoming } = await api('/friends');
    badge.textContent = incoming.length;
    badge.hidden = !incoming.length;
  };
  // "open" scatta anche dopo una riconnessione: recupera ciò che si è perso.
  events.addEventListener('open', () => refreshBadge().catch(() => {}));
  events.addEventListener('friends', () => refreshBadge().catch(() => {}));
  events.addEventListener('error', () => {
    // Connessione rifiutata del tutto: se la sessione è finita, api() porta al login.
    if (events.readyState === EventSource.CLOSED) api('/me').catch(() => {});
  });
  addEventListener('pagehide', () => events.close());
  return { me, events, privateKey };
}
