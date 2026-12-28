import { $, el, api, start, setStatus } from './common.js';
import './pwa.js';

const { events } = await start();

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
  const text = $('search').value.trim().toLowerCase();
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

async function load() {
  const data = await api('/friends');
  ({ friends } = data);
  showFriends();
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
  const form = e.target;
  try {
    const { accepted } = await api('/friends', { method: 'POST', body: { user: form.user.value } });
    form.reset();
    setStatus(accepted ? 'Avevi già una sua richiesta: ora siete amici.' : 'Richiesta inviata.');
  } catch (err) { setStatus(err.message, true); }
  await load();
};
events.addEventListener('friends', load);
await load();
