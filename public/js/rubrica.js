import { $, el, api, start, setStatus } from './common.js';
import './pwa.js';
import { watchNews } from './push.js';

const { me, events } = await start();
watchNews(events, me);

async function run(action, message) {
  try { await action(); setStatus(message); } catch (err) { setStatus(err.message, true); }
  await load();
}
const remove = (r) => api(`/friends/${r.id}`, { method: 'DELETE' });
const button = (label, onclick, className = '') => el('button', { type: 'button', className, onclick }, label);

function fill(id, rows, actions) {
  $(id).replaceChildren(...rows.map((r) => el('li', {}, el('strong', {}, r.nickname),
    el('span', { className: 'actions' }, ...actions(r)))));
}

let friends = [];
function showFriends() {
  const text = $('search').value.trim().replace(/^@/, '').toLowerCase();
  const found = friends.filter((f) => f.nickname.toLowerCase().includes(text));
  $('search-field').hidden = friends.length < 8;
  fill('friends', found, (r) => [
    el('a', { className: 'button', href: `/#${r.chatId}` }, 'Scrivi'),
    button('Rimuovi', () => {
      if (confirm(`Rimuovere ${r.nickname} dalla rubrica? La vostra chat non sarà più visibile a nessuno dei due, ma tornerà se sarete di nuovo amici. Per cancellarla davvero, elimina prima la chat.`)) {
        run(() => remove(r), `${r.nickname} rimosso dalla rubrica.`);
      }
    }),
  ]);
  if (!found.length) $('friends').append(el('li', { className: 'muted' }, friends.length ? 'Nessun amico trovato.' : 'Ancora nessun amico.'));
}
$('search').oninput = showFriends;

/* ---------- Ricerca di nuovi amici ---------- */

const field = $('add').user;
const isEmail = () => field.value.trim().indexOf('@') > 0; // "@te" è un nickname, "te@..." un'email
let searched = ''; // ultima ricerca mostrata
let timer;

function clearFound() {
  clearTimeout(timer);
  searched = '';
  $('found').replaceChildren();
}
async function search() {
  const text = field.value.trim();
  searched = text;
  let nodes;
  try {
    const { users, more } = await api(`/users/search?q=${encodeURIComponent(text)}`);
    nodes = users.map((u) => el('li', {}, el('strong', {}, `@${u.nickname}`), el('span', { className: 'actions' }, {
      none: () => button('Aggiungi', () => run(() => api('/friends', { method: 'POST', body: { user: u.nickname } }), `Richiesta inviata a ${u.nickname}.`), 'primary'),
      incoming: () => button('Accetta', () => run(() => api(`/friends/${u.friendshipId}/accept`, { method: 'POST' }), `${u.nickname} è ora nella tua rubrica.`), 'primary'),
      outgoing: () => el('span', { className: 'muted' }, 'Richiesta inviata'),
      friend: () => el('span', { className: 'muted' }, 'Già tuo amico'),
    }[u.state]())));
    if (!users.length) nodes.push(el('li', { className: 'muted' }, 'Nessun utente trovato. Chi ha scelto di non comparire si trova solo con il nickname completo.'));
    if (more) nodes.push(el('li', { className: 'muted' }, 'Ce ne sono altri: aggiungi qualche lettera.'));
  } catch (err) { nodes = [el('li', { className: 'error' }, err.message)]; }
  if (searched === text) $('found').replaceChildren(...nodes); // nel frattempo si può aver scritto altro
}
field.oninput = () => {
  clearTimeout(timer);
  $('add-submit').textContent = isEmail() ? 'Invia richiesta' : 'Cerca';
  if (isEmail() || field.value.trim().replace(/^@/, '').length < 2) clearFound();
  else timer = setTimeout(search, 300);
};

// Le richieste che si stanno guardando non devono più generare notifiche.
let unseen = false;
function markSeen() {
  if (!unseen || document.visibilityState !== 'visible') return;
  unseen = false;
  api('/friends/seen', { method: 'POST' }).catch(() => { unseen = true; });
}
document.addEventListener('visibilitychange', markSeen);

async function load() {
  const data = await api('/friends');
  ({ friends } = data);
  unseen = data.incoming.length > 0;
  markSeen();
  showFriends();
  if (searched) await search();
  $('incoming-card').hidden = !data.incoming.length;
  fill('incoming', data.incoming, (r) => [
    button('Accetta', () => run(() => api(`/friends/${r.id}/accept`, { method: 'POST' }), `${r.nickname} è ora nella tua rubrica.`), 'primary'),
    button('Rifiuta', () => run(() => remove(r), 'Richiesta rifiutata.')),
  ]);
  $('outgoing-card').hidden = !data.outgoing.length;
  fill('outgoing', data.outgoing, (r) => [
    button('Annulla', () => run(() => remove(r), 'Richiesta annullata.')),
  ]);
}

$('add').onsubmit = async (e) => {
  e.preventDefault();
  if (!isEmail()) { clearTimeout(timer); await search(); return; }
  try {
    const { accepted } = await api('/friends', { method: 'POST', body: { user: field.value } });
    e.target.reset();
    field.oninput();
    setStatus(accepted ? 'Avevi già una sua richiesta: ora siete amici.' : 'Richiesta inviata.');
  } catch (err) { setStatus(err.message, true); }
  await load();
};
events.addEventListener('friends', load);
await load();
