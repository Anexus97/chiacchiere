export const $ = (id) => document.getElementById(id);

// Crea elementi usando solo testo: il contenuto degli utenti non diventa mai HTML.
export function el(tag, props = {}, ...children) {
  const node = Object.assign(document.createElement(tag), props);
  node.append(...children.filter((c) => c !== null && c !== undefined));
  return node;
}

export async function api(path, { method = 'GET', body, raw } = {}) {
  const headers = { 'X-Requested-With': 'chiacchiere' };
  if (raw) headers['Content-Type'] = 'application/octet-stream';
  else if (body) headers['Content-Type'] = 'application/json';
  let res;
  try {
    res = await fetch(`/api${path}`, { method, headers, body: raw || (body && JSON.stringify(body)) });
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

export function importSummary({ imported, skipped, missing = [] }) {
  const parts = [`Messaggi importati: ${imported}.`];
  if (skipped) parts.push(`Già presenti: ${skipped}.`);
  if (missing.length) parts.push(`Chat non importate perché non siete amici: ${missing.join(', ')}.`);
  return parts.join(' ');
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

export async function start() {
  const me = await api('/me');
  document.documentElement.dataset.textSize = me.textSize;
  const here = location.pathname.replace(/\.html$/, '').replace('/index', '/');
  const link = (href, label) => {
    const a = el('a', { href }, label);
    if (here === href) a.setAttribute('aria-current', 'page');
    return a;
  };
  const badge = el('span', { className: 'badge', hidden: true });
  const friends = link('/friends', 'Amici');
  friends.append(badge);
  const logout = el('button', { className: 'quiet', onclick: async () => {
    await api('/logout', { method: 'POST' }).catch(() => {});
    location.replace('/login');
  } }, 'Esci');
  $('nav').replaceWith(el('nav', { className: 'nav' },
    link('/', 'Chat'), friends, link('/settings', 'Impostazioni'),
    me.isAdmin ? link('/admin', 'Admin') : null, logout));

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
  addEventListener('pageshow', (e) => { if (e.persisted) location.reload(); });
  return { me, events };
}
