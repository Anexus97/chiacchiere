import { $, el, api, start, setStatus } from './common.js';
import { derivePassword, newSalt } from './crypto.js';

const { me } = await start();
if (!me.isAdmin) location.replace('/');
// Anche le password temporanee vengono trasformate nel browser prima dell'invio.
async function credentials(password) {
  const salt = newSalt();
  return { salt, auth: (await derivePassword(password, salt)).auth };
}
const date = new Intl.DateTimeFormat('it-IT', { dateStyle: 'medium' });
const time = new Intl.DateTimeFormat('it-IT', { timeStyle: 'short' });

async function run(action, message) {
  try { await action(); setStatus(message); } catch (err) { setStatus(err.message, true); }
  await load();
}

async function load() {
  const users = await api('/admin/users');
  $('users').replaceChildren(
    el('thead', {}, el('tr', {}, ...['Nickname', 'Email', 'Registrato', 'Stato', 'Azioni'].map((h) => el('th', { scope: 'col' }, h)))),
    el('tbody', {}, ...users.map((u) => el('tr', {},
      el('td', {}, u.nickname, u.isAdmin ? el('span', { className: 'tag' }, 'Admin') : null),
      el('td', {}, u.email),
      el('td', {}, date.format(new Date(u.createdAt))),
      el('td', {}, u.lockedUntil
        ? el('span', { className: 'error' }, `Bloccato fino alle ${time.format(new Date(u.lockedUntil))}`) : 'Attivo'),
      el('td', { className: 'actions' },
        u.lockedUntil ? el('button', { onclick: () => run(
          () => api(`/admin/users/${u.id}/unlock`, { method: 'POST' }), `${u.nickname} sbloccato.`) }, 'Sblocca') : null,
        u.id === me.id ? el('span', { className: 'muted' }, 'Sei tu')
          : el('button', { onclick: () => openReset(u) }, 'Reimposta password'),
        u.id === me.id ? null : el('button', { className: 'danger', onclick: () => {
          if (confirm(`Eliminare ${u.nickname} (${u.email}) con tutte le sue chat? L'operazione è definitiva.`)) {
            run(() => api(`/admin/users/${u.id}`, { method: 'DELETE' }), `${u.nickname} eliminato.`);
          }
        } }, 'Elimina'))))));
}

let resetUser = null;
function openReset(user) {
  resetUser = user;
  $('reset-title').textContent = `Nuova password per ${user.nickname}`;
  $('reset-form').reset();
  $('reset-error').textContent = '';
  $('reset').showModal();
}
$('reset-cancel').onclick = () => $('reset').close();
$('reset-form').onsubmit = async (e) => {
  e.preventDefault();
  try {
    await api(`/admin/users/${resetUser.id}/password`, { method: 'POST', body: await credentials(e.target.password.value) });
    $('reset').close();
    $('reset-form').reset();
    setStatus(`Password di ${resetUser.nickname} reimpostata.`);
  } catch (err) { $('reset-error').textContent = err.message; return; }
  await load();
};

$('create').onsubmit = (e) => {
  e.preventDefault();
  const form = e.target;
  run(async () => {
    await api('/admin/users', { method: 'POST', body: {
      email: form.email.value, nickname: form.nickname.value,
      isAdmin: form.isAdmin.checked, ...await credentials(form.password.value),
    } });
    form.reset();
  }, 'Utente creato.');
};
await load();
