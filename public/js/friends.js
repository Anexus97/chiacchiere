import { $, el, api, start, setStatus } from './common.js';

const { events } = await start();

async function run(action, message) {
  try { await action(); setStatus(message); } catch (err) { setStatus(err.message, true); }
  await load();
}
const remove = (r) => api(`/friends/${r.id}`, { method: 'DELETE' });
const button = (label, onclick, className = '') => el('button', { type: 'button', className, onclick }, label);

function fill(id, rows, empty, actions) {
  $(id).replaceChildren(...rows.map((r) => el('li', {}, el('strong', {}, r.nickname),
    el('span', { className: 'actions' }, ...actions(r)))));
  if (!rows.length) $(id).append(el('li', { className: 'muted' }, empty));
}

async function load() {
  const data = await api('/friends');
  fill('incoming', data.incoming, 'Nessuna richiesta da accettare.', (r) => [
    button('Accetta', () => run(() => api(`/friends/${r.id}/accept`, { method: 'POST' }), `Ora tu e ${r.nickname} potete chattare.`), 'primary'),
    button('Rifiuta', () => run(() => remove(r), 'Richiesta rifiutata.')),
  ]);
  fill('outgoing', data.outgoing, 'Nessuna richiesta in attesa.', (r) => [
    button('Annulla', () => run(() => remove(r), 'Richiesta annullata.')),
  ]);
  fill('friends', data.friends, 'Ancora nessun amico.', (r) => [
    button('Rimuovi', () => {
      if (confirm(`Rimuovere ${r.nickname}? La chat sparirà dall'elenco di entrambi. Tornerà visibile se sarete di nuovo amici.`)) {
        run(() => remove(r), `${r.nickname} rimosso dagli amici.`);
      }
    }),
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
