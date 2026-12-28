import { $, el, api, start, setStatus, applyBackground, formatBytes, importSummary } from './common.js';

const { me } = await start();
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

$('import').onclick = () => $('import-file').click();
$('import-file').onchange = async () => {
  const [file] = $('import-file').files;
  $('import-file').value = '';
  if (!file) return;
  const show = (message, isError) => setStatus(message, isError, 'archive-status');
  $('import').disabled = true;
  show('Importazione in corso…');
  try {
    if (file.size > me.maxImportMb * 1024 * 1024) throw new Error(`Il file supera il limite di ${me.maxImportMb} MB.`);
    show(importSummary(await api('/import', { method: 'POST', raw: file })));
    await loadStorage();
  } catch (err) { show(err.message, true); }
  $('import').disabled = false;
};

$('password').onsubmit = async (e) => {
  e.preventDefault();
  const { currentPassword, newPassword, repeat } = Object.fromEntries(new FormData(e.target));
  const show = (message, isError) => setStatus(message, isError, 'password-status');
  if (newPassword !== repeat) { show('Le due nuove password non coincidono.', true); return; }
  try {
    await api('/me/password', { method: 'POST', body: { currentPassword, newPassword } });
    $('password').reset();
    show('Password cambiata. Gli altri dispositivi sono stati disconnessi.');
  } catch (err) { show(err.message, true); }
};

$('delete').onsubmit = async (e) => {
  e.preventDefault();
  $('delete-error').textContent = '';
  if (!confirm('Eliminare definitivamente il tuo account e tutte le tue chat?')) return;
  try {
    await api('/me', { method: 'DELETE', body: { password: e.target.password.value } });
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
      el('tbody', {}, ...rows.map((r) => el('tr', {}, el('td', {}, r.nickname),
        ...[r.text, r.mediaSent, r.mediaReceived].map((n) => el('td', { className: 'number' }, formatBytes(n)))))));
  }
}
await loadStorage();
