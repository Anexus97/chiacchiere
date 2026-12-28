// Pannello di amministrazione: separato dalle chat, con menu e sezioni proprie.
import { $, el, api, openSession, logout, setStatus, formatBytes } from './common.js';
import { derivePassword, newSalt } from './crypto.js';
import { setupPasswordForm } from './password.js';
import { syncPush } from './push.js';

const { me } = await openSession();
if (!me.isAdmin) { location.replace('/'); await new Promise(() => {}); }
syncPush().catch(() => {});
$('logout').onclick = () => logout(me);
$('email').textContent = me.email;
setupPasswordForm(me);

const dateTime = new Intl.DateTimeFormat('it-IT', { dateStyle: 'medium', timeStyle: 'short' });
const date = new Intl.DateTimeFormat('it-IT', { dateStyle: 'medium' });
const time = new Intl.DateTimeFormat('it-IT', { timeStyle: 'short' });
// Anche le password temporanee vengono trasformate nel browser prima dell'invio.
async function credentials(password) {
  const salt = newSalt();
  return { salt, auth: (await derivePassword(password, salt)).auth };
}

/* ---------- Riepilogo ---------- */

function fill(id, entries) {
  $(id).replaceChildren(...entries.map(([label, value]) => el('div', {}, el('dt', {}, label),
    el('dd', {}, typeof value === 'number' ? value.toLocaleString('it-IT') : value))));
}
async function loadOverview() {
  const o = await api('/admin/overview');
  fill('activity', [['Utenti', o.users], ['Collegati ora', o.online], ['Bloccati', o.locked],
    ['Amministratori', o.admins], ['Gruppi', o.groups], ['Messaggi', o.messages]]);
  fill('space', [['File inviati', formatBytes(o.mediaBytes)], ['Database', formatBytes(o.databaseBytes)],
    ['Disco libero', `${formatBytes(o.diskFree)} su ${formatBytes(o.diskTotal)}`]]);
  fill('limits', [['Per ogni file', `${o.maxUploadMb} MB`], ['Per ogni utente', `${o.maxStorageMb} MB`]]);
  $('registration').checked = o.registrationOpen;
}
$('registration').onchange = async (e) => {
  const open = e.target.checked;
  e.target.disabled = true;
  try {
    await api('/admin/settings', { method: 'PATCH', body: { registrationOpen: open } });
    setStatus(open ? 'Registrazioni aperte.' : 'Registrazioni chiuse.');
  } catch (err) {
    e.target.checked = !open;
    setStatus(err.message, true);
  }
  e.target.disabled = false;
};

/* ---------- Utenti ---------- */

let users = [];
const tag = (label, className = '') => el('span', { className: `tag ${className}` }, label);

function renderUsers() {
  const text = $('search').value.trim().toLowerCase();
  const found = users.filter((u) => u.nickname.toLowerCase().includes(text) || u.email.includes(text));
  $('count').textContent = text ? `${found.length} su ${users.length} utenti` : `${users.length} utenti`;
  $('users').replaceChildren(...found.map((u) => el('li', {},
    el('div', { className: 'member' },
      el('div', {}, el('strong', {}, u.nickname),
        u.isAdmin ? tag('Admin') : null,
        u.online ? tag('Collegato', 'success') : null,
        u.temporaryPassword ? tag('Password temporanea') : null,
        u.lockedUntil ? tag(`Bloccato fino alle ${time.format(new Date(u.lockedUntil))}`, 'error') : null),
      el('p', { className: 'muted' }, u.email),
      el('p', { className: 'muted' }, `Registrato il ${date.format(new Date(u.createdAt))} · `
        + `${u.lastLoginAt ? `Ultimo accesso ${dateTime.format(new Date(u.lastLoginAt))}` : 'Ultimo accesso non registrato'} · `
        + `File ${formatBytes(u.mediaBytes)}`)),
    u.id === me.id ? el('span', { className: 'muted' }, 'Sei tu')
      : el('button', { ariaLabel: `Gestisci ${u.nickname}`, onclick: () => openManage(u) }, 'Gestisci'))));
  if (!found.length) $('users').append(el('li', { className: 'muted' }, 'Nessun utente trovato.'));
}
async function loadUsers() {
  users = await api('/admin/users');
  renderUsers();
}
$('search').oninput = renderUsers;

function openManage(user) {
  const path = `/admin/users/${user.id}`;
  const name = user.nickname;
  // Ogni azione: titolo, spiegazione, richiesta al server, esito, domanda di conferma.
  const action = (title, text, request, done, question = '', className = '') => el('button', {
    className: `choice ${className}`,
    onclick: async () => {
      if (question && !confirm(question)) return;
      $('manage-error').textContent = '';
      try { await request(); } catch (err) { $('manage-error').textContent = err.message; return; }
      $('manage').close();
      setStatus(done);
      await refresh();
    },
  }, el('strong', {}, title), el('span', {}, text));

  $('manage-title').textContent = name;
  $('manage-email').textContent = user.email;
  $('manage-error').textContent = '';
  $('manage-actions').replaceChildren(...[
    user.lockedUntil && action('Sblocca', 'Può riprovare subito ad accedere.',
      () => api(`${path}/unlock`, { method: 'POST' }), `${name} sbloccato.`),
    el('button', { className: 'choice', onclick: () => { $('manage').close(); openReset(user); } },
      el('strong', {}, 'Reimposta password'), el('span', {}, 'Imposta una password temporanea, da cambiare al primo accesso.')),
    action('Disconnetti', 'Chiude le sessioni su tutti i suoi dispositivi. Può rientrare con la sua password.',
      () => api(`${path}/logout`, { method: 'POST' }), `${name} disconnesso.`),
    user.isAdmin
      ? action('Togli il ruolo di amministratore', 'Conserva account e chat, ma non può più aprire questo pannello.',
        () => api(path, { method: 'PATCH', body: { isAdmin: false } }), `${name} non è più amministratore.`,
        `Togliere a ${name} il ruolo di amministratore?`)
      : action('Rendi amministratore', 'Potrà gestire tutti gli utenti, te compreso.',
        () => api(path, { method: 'PATCH', body: { isAdmin: true } }), `${name} è amministratore.`,
        `Rendere ${name} (${user.email}) amministratore? Potrà gestire tutti gli utenti, te compreso.`),
    action('Elimina utente', 'Cancella per sempre account, chat a due, messaggi nei gruppi e file.',
      () => api(path, { method: 'DELETE' }), `${name} eliminato.`,
      `Eliminare ${name} (${user.email}) con tutte le sue chat? L'operazione è definitiva.`, 'danger'),
  ].filter(Boolean));
  $('manage').showModal();
}
$('manage-close').onclick = () => $('manage').close();

let resetUser = null;
function openReset(user) {
  resetUser = user;
  $('reset-title').textContent = `Nuova password per ${user.nickname}`;
  $('reset-form').reset();
  $('reset-error').textContent = '';
  $('reset').showModal();
}
$('reset-cancel').onclick = () => $('reset').close();
$('create-open').onclick = () => {
  $('create-form').reset();
  $('create-error').textContent = '';
  $('create').showModal();
};
$('create-cancel').onclick = () => $('create').close();

// Invia il modulo di una finestra; in caso di errore resta aperta con ciò che si è scritto.
function onSubmit(name, send) {
  $(`${name}-form`).onsubmit = async (e) => {
    e.preventDefault();
    const button = e.target.querySelector('.primary');
    button.disabled = true;
    $(`${name}-error`).textContent = '';
    try {
      const message = await send(e.target);
      $(name).close();
      e.target.reset();
      setStatus(message);
      await refresh();
    } catch (err) { $(`${name}-error`).textContent = err.message; }
    button.disabled = false;
  };
}
onSubmit('reset', async (form) => {
  await api(`/admin/users/${resetUser.id}/password`, { method: 'POST', body: await credentials(form.password.value) });
  return `Password di ${resetUser.nickname} reimpostata.`;
});
onSubmit('create', async (form) => {
  await api('/admin/users', { method: 'POST', body: {
    email: form.email.value, nickname: form.nickname.value,
    isAdmin: form.isAdmin.checked, ...await credentials(form.password.value),
  } });
  return 'Utente creato. Comunicagli la password temporanea.';
});

/* ---------- Sezioni ---------- */

const loaders = { riepilogo: loadOverview, utenti: loadUsers, account: async () => {} };
let section = 'riepilogo';
const refresh = () => loaders[section]().catch((err) => setStatus(err.message, true));
function openSection() {
  const wanted = location.hash.slice(1);
  section = Object.hasOwn(loaders, wanted) ? wanted : 'riepilogo';
  for (const id of Object.keys(loaders)) $(id).hidden = id !== section;
  for (const a of document.querySelectorAll('.admin-nav a[href^="#"]')) {
    if (a.hash === `#${section}`) a.setAttribute('aria-current', 'page'); else a.removeAttribute('aria-current');
  }
  setStatus('');
  scrollTo(0, 0);
  return refresh();
}
addEventListener('hashchange', openSection);
// Tornando sulla pagina i dati potrebbero essere vecchi.
document.addEventListener('visibilitychange', () => { if (!document.hidden) refresh(); });
await openSection();
