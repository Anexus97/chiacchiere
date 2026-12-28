import { $, el, api, start, setStatus, applyBackground, formatBytes, saveFile } from './common.js';
import { derivePassword, newSalt, newRecoveryCode, recoveryKey, lockSecret, unlockSecret } from './crypto.js';
import { pinsFor, forgetEverything } from './keystore.js';
import { ChatSession } from './session.js';
import { exportChats, importChats, importSummary } from './archive.js';

const { me, events, privateKey } = await start();
const session = new ChatSession({ api, me, privateKey, pins: pinsFor(me.id) });
await session.load();
events.addEventListener('conversations', () => session.load().catch(() => {}));

// Verifica la password e apre la chiave privata, senza inviare al server né l'una né l'altra.
async function unlock(password) {
  const current = await derivePassword(password, me.salt);
  try {
    return { currentAuth: current.auth, secret: await unlockSecret(me.privateKey, current.key, me.publicKey) };
  } catch { throw new Error('La password attuale non è corretta.'); }
}
const form = $('profile');
const names = { default: 'Predefinito', sand: 'Sabbia', sage: 'Salvia', sky: 'Cielo', rose: 'Rosa', lilac: 'Lilla', night: 'Notte' };

$('email').textContent = me.email;
form.nickname.value = me.nickname;
form.textSize.value = me.textSize;
$('backgrounds').append(...Object.entries(names).map(([value, label]) => {
  const swatch = el('span', { className: 'swatch' });
  swatch.dataset.background = value;
  return el('label', {}, el('input', { type: 'radio', name: 'chatBackground', value }), swatch, label);
}));
const isCustom = me.chatBackground.startsWith('#');
if (isCustom) $('custom').value = me.chatBackground;
form.chatBackground.value = isCustom ? 'custom' : me.chatBackground;

const background = () => (form.chatBackground.value === 'custom' ? $('custom').value : form.chatBackground.value);
function preview() {
  applyBackground($('preview'), background());
  document.documentElement.dataset.textSize = form.textSize.value;
}
$('custom').oninput = () => { form.chatBackground.value = 'custom'; preview(); };
form.onchange = preview;
preview();

form.onsubmit = async (e) => {
  e.preventDefault();
  try {
    await api('/me', { method: 'PATCH', body: {
      nickname: form.nickname.value, textSize: form.textSize.value, chatBackground: background(),
    } });
    setStatus('Impostazioni salvate.');
  } catch (err) { setStatus(err.message, true); }
};

const showArchive = (message, isError) => {
  setStatus(message, isError, 'archive-status');
  setStatus(message, isError, 'export-status');
};
const exportButtons = [$('import'), $('export'), $('export-before')];
async function archiveTask(task) {
  for (const b of exportButtons) b.disabled = true;
  try { showArchive(await task()); } catch (err) { showArchive(err.message, true); }
  for (const b of exportButtons) b.disabled = false;
}
$('export').onclick = $('export-before').onclick = () => archiveTask(async () => {
  const zip = await exportChats(session, (await session.load()).filter((c) => c.last), (n) => showArchive(`Messaggi elaborati: ${n}…`));
  saveFile(zip, `chiacchiere-tutte-${new Date().toISOString().slice(0, 10)}.zip`);
  return 'Esportazione completata.';
});
$('import').onclick = () => $('import-file').click();
$('import-file').onchange = () => {
  const [file] = $('import-file').files;
  $('import-file').value = '';
  if (file) archiveTask(async () => {
    showArchive('Importazione in corso…');
    const result = await importChats(session, file, { progress: (n) => showArchive(`Messaggi importati: ${n}…`) });
    await loadStorage();
    return importSummary(result);
  });
};

$('password').onsubmit = async (e) => {
  e.preventDefault();
  const { currentPassword, newPassword, repeat } = Object.fromEntries(new FormData(e.target));
  const show = (message, isError) => setStatus(message, isError, 'password-status');
  if (newPassword !== repeat) { show('Le due nuove password non coincidono.', true); return; }
  try {
    const { currentAuth, secret } = await unlock(currentPassword);
    const salt = newSalt();
    const next = await derivePassword(newPassword, salt);
    const locked = await lockSecret(secret, next.key, me.publicKey);
    await api('/me/password', { method: 'POST', body: { currentAuth, auth: next.auth, salt, privateKey: locked } });
    Object.assign(me, { salt, privateKey: locked });
    $('password').reset();
    show('Password cambiata. Gli altri dispositivi sono stati disconnessi.');
  } catch (err) { show(err.message, true); }
};

$('recovery').onsubmit = async (e) => {
  e.preventDefault();
  try {
    const { currentAuth, secret } = await unlock(e.target.password.value);
    const code = newRecoveryCode();
    await api('/me/recovery', { method: 'PUT', body: { currentAuth, recoveryKey: await lockSecret(secret, await recoveryKey(code), me.publicKey) } });
    e.target.reset();
    $('code').textContent = code;
    $('code').hidden = false;
    setStatus('Nuovo codice attivo. Salvalo ora: non verrà più mostrato.', false, 'recovery-status');
  } catch (err) { setStatus(err.message, true, 'recovery-status'); }
};

$('delete').onsubmit = async (e) => {
  e.preventDefault();
  $('delete-error').textContent = '';
  if (!confirm('Eliminare definitivamente il tuo account e tutte le tue chat? Se vuoi conservarle, annulla ed esportale prima.')) return;
  try {
    const { auth } = await derivePassword(e.target.password.value, me.salt);
    await api('/me', { method: 'DELETE', body: { currentAuth: auth } });
    await forgetEverything(me.id).catch(() => {});
    location.replace('/login');
  } catch (err) { $('delete-error').textContent = err.message; }
};

async function loadStorage() {
  const rows = await api('/me/storage');
  const sum = (key) => rows.reduce((total, r) => total + r[key], 0);
  const [text, sent, received] = [sum('text'), sum('mediaSent'), sum('mediaReceived')];
  $('totals').replaceChildren(...[
    ['Totale', text + sent + received], ['Messaggi di testo', text],
    ['Multimediali inviati', sent], ['Multimediali ricevuti', received],
  ].map(([label, value]) => el('div', {}, el('dt', {}, label), el('dd', {}, formatBytes(value)))));
  if (rows.length) {
    $('storage').replaceChildren(
      el('thead', {}, el('tr', {}, ...['Chat', 'Testo', 'Media inviati', 'Media ricevuti'].map((h) => el('th', { scope: 'col' }, h)))),
      el('tbody', {}, ...rows.map((r) => el('tr', {}, el('td', {}, session.chats.find((c) => c.id === r.id)?.title || 'Chat non più visibile'),
        ...[r.text, r.mediaSent, r.mediaReceived].map((n) => el('td', { className: 'number' }, formatBytes(n)))))));
  }
}
await loadStorage();
