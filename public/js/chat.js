import { $, el, api, start, applyBackground, importSummary } from './common.js';

const { me, events } = await start();
applyBackground($('messages'), me.chatBackground);

const time = new Intl.DateTimeFormat('it-IT', { hour: '2-digit', minute: '2-digit' });
const day = new Intl.DateTimeFormat('it-IT', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' });
let chats = [];
let current = null; // id dell'amico della chat aperta
let messages = [];
let more = false;

const showError = (err) => { $('error').textContent = err?.message || ''; };
const mediaLabel = (type) => ({ image: 'Foto', video: 'Video', audio: 'Audio' })[type.split('/')[0]];

/* ---------- Elenco ---------- */

async function loadChats() {
  chats = await api('/chats');
  $('chats').replaceChildren(...chats.map((chat) => {
    const preview = !chat.lastAt ? 'Nessun messaggio'
      : (chat.lastMine ? 'Tu: ' : '') + (chat.lastMediaType ? mediaLabel(chat.lastMediaType) : chat.lastBody);
    const link = el('a', { href: `#${chat.id}` },
      el('span', { className: 'avatar', ariaHidden: 'true' }, [...chat.nickname][0].toUpperCase()),
      el('span', { className: 'chat-text' },
        el('strong', {}, chat.nickname), el('span', { className: 'muted' }, preview)),
      chat.unread ? el('span', { className: 'badge', title: 'Messaggi non letti' }, String(chat.unread)) : null);
    if (chat.id === current) link.setAttribute('aria-current', 'true');
    return el('li', {}, link);
  }));
  if (!chats.length) {
    $('chats').append(el('li', { className: 'empty' }, 'Non hai ancora chat. ',
      el('a', { href: '/friends' }, 'Aggiungi un amico'), ' per iniziare.'));
  }
}

/* ---------- Conversazione ---------- */

function bubble(m) {
  const mine = m.senderId === me.id;
  const src = `/api/media/${m.id}`;
  let media = null;
  if (m.mediaType?.startsWith('image/')) {
    media = el('a', { href: src, target: '_blank', rel: 'noopener' }, el('img', { src, alt: m.mediaName }));
  } else if (m.mediaType) {
    media = el(m.mediaType.split('/')[0], { src, controls: true, preload: 'metadata', title: m.mediaName });
  }
  return el('div', { className: `bubble${mine ? ' mine' : ''}` }, media,
    m.body ? el('p', {}, m.body) : null,
    el('small', {}, time.format(new Date(m.createdAt)) + (m.imported ? ' · Importato' : mine ? (m.readAt ? ' · Letto' : ' · Inviato') : '')));
}

function render(keepPosition) {
  const box = $('messages');
  const fromBottom = box.scrollHeight - box.scrollTop;
  const nodes = [];
  if (more) nodes.push(el('button', { className: 'older', onclick: loadOlder }, 'Mostra messaggi precedenti'));
  let lastDay = '';
  for (const m of messages) {
    const label = day.format(new Date(m.createdAt));
    if (label !== lastDay) nodes.push(el('div', { className: 'day' }, label));
    lastDay = label;
    // Riusa i nodi già presenti: così video e audio in riproduzione non si interrompono.
    const signature = `${m.id}:${m.readAt || ''}`;
    if (m.signature !== signature) {
      if (m.node) m.node.lastChild.replaceWith(bubble(m).lastChild);
      else m.node = bubble(m);
      m.signature = signature;
    }
    nodes.push(m.node);
  }
  for (const child of [...box.children]) if (!nodes.includes(child)) child.remove();
  nodes.forEach((n, i) => { if (box.children[i] !== n) box.insertBefore(n, box.children[i] || null); });
  box.scrollTop = keepPosition ? box.scrollHeight - fromBottom : box.scrollHeight;
}

// Le immagini arrivano dopo: se si era in fondo, si resta in fondo.
let atBottom = true;
$('messages').addEventListener('scroll', (e) => {
  const box = e.currentTarget;
  atBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 80;
});
for (const type of ['load', 'loadedmetadata']) {
  $('messages').addEventListener(type, () => {
    if (atBottom) $('messages').scrollTop = $('messages').scrollHeight;
  }, true);
}

async function loadMessages() {
  const chat = current;
  const data = await api(`/chats/${chat}/messages`);
  if (chat !== current) return;
  ({ messages, more } = data);
  $('messages').replaceChildren();
  render();
  markRead();
}

async function loadOlder() {
  const chat = current;
  try {
    const data = await api(`/chats/${chat}/messages?before=${messages[0].id}`);
    if (chat !== current) return;
    messages = [...data.messages, ...messages];
    more = data.more;
    render(true);
  } catch (err) { showError(err); }
}

function markRead() {
  if (current && document.visibilityState === 'visible' && messages.some((m) => m.recipientId === me.id && !m.readAt)) {
    const now = new Date().toISOString();
    for (const m of messages) if (m.recipientId === me.id) m.readAt ||= now;
    api(`/chats/${current}/read`, { method: 'POST' }).catch(() => {});
  }
}
document.addEventListener('visibilitychange', markRead);

async function openFromHash() {
  const chat = chats.find((c) => c.id === Number(location.hash.slice(1)));
  current = chat?.id ?? null;
  $('layout').classList.toggle('open', !!chat);
  $('conversation').hidden = !chat;
  $('placeholder').hidden = !!chat;
  for (const a of $('chats').querySelectorAll('a[href^="#"]')) {
    if (a.hash === `#${current}`) a.setAttribute('aria-current', 'true');
    else a.removeAttribute('aria-current');
  }
  showError();
  $('notice').textContent = '';
  if (!chat) return;
  $('friend').textContent = chat.nickname;
  $('export').href = `/api/chats/${chat.id}/export`;
  messages = [];
  $('messages').replaceChildren();
  $('text').value = '';
  try { await loadMessages(); } catch (err) { showError(err); }
  if (matchMedia('(hover: hover)').matches) $('text').focus();
}
addEventListener('hashchange', openFromHash);
$('back').onclick = () => { location.hash = ''; };

function addMessage(m) {
  const other = m.senderId === me.id ? m.recipientId : m.senderId;
  if (other !== current || messages.some((x) => x.id === m.id)) return;
  const stay = !atBottom && m.senderId !== me.id;
  messages.push(m);
  messages.sort((a, b) => new Date(a.createdAt) - new Date(b.createdAt) || a.id - b.id);
  if (stay) {
    const top = $('messages').scrollTop;
    render();
    $('messages').scrollTop = top;
  } else render();
  markRead();
}

/* ---------- Invio ---------- */

$('composer').onsubmit = async (e) => {
  e.preventDefault();
  const body = $('text').value.trim();
  if (!body) return;
  const chat = current;
  $('text').value = '';
  resize();
  showError();
  try {
    addMessage(await api(`/chats/${chat}/messages`, { method: 'POST', body: { body } }));
  } catch (err) {
    showError(err);
    if (chat === current && !$('text').value) $('text').value = body; // il testo non va perso
  }
};
$('text').addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); $('composer').requestSubmit(); }
});
function resize() {
  $('text').style.height = 'auto';
  $('text').style.height = `${Math.min($('text').scrollHeight + 2, 140)}px`;
}
$('text').addEventListener('input', resize);

$('attach').onclick = () => $('file').click();
$('file').onchange = async () => {
  const files = [...$('file').files];
  $('file').value = '';
  await sendFiles(files);
};

let sending = false;
async function sendFiles(files) {
  if (!files.length || !current || sending) return;
  sending = true;
  const chat = current;
  showError();
  $('attach').disabled = true;
  try {
    for (const [i, file] of files.entries()) {
      $('attach').textContent = files.length > 1 ? `Invio ${i + 1}/${files.length}…` : 'Invio…';
      if (file.size > me.maxUploadMb * 1024 * 1024) throw new Error(`${file.name} supera il limite di ${me.maxUploadMb} MB.`);
      addMessage(await api(`/chats/${chat}/media?name=${encodeURIComponent(file.name)}`, { method: 'POST', raw: file }));
    }
  } catch (err) { showError(err); }
  sending = false;
  $('attach').disabled = false;
  $('attach').textContent = 'Foto';
}

// Incolla un'immagine copiata o trascinala nella conversazione.
$('text').addEventListener('paste', (e) => {
  const files = [...e.clipboardData.files];
  if (files.length) { e.preventDefault(); sendFiles(files); }
});
addEventListener('dragover', (e) => {
  if (!e.dataTransfer.types.includes('Files')) return;
  e.preventDefault();
  $('conversation').classList.add('dropping');
});
addEventListener('dragleave', (e) => { if (!e.relatedTarget) $('conversation').classList.remove('dropping'); });
addEventListener('drop', (e) => {
  if (!e.dataTransfer.types.includes('Files')) return;
  e.preventDefault();
  $('conversation').classList.remove('dropping');
  sendFiles([...e.dataTransfer.files]);
});

/* ---------- Importazione ---------- */

$('import').onclick = () => $('import-file').click();
$('import-file').onchange = async () => {
  const [file] = $('import-file').files;
  $('import-file').value = '';
  if (!file) return;
  const chat = current;
  const send = (force) => api(`/chats/${chat}/import${force ? '?force=1' : ''}`, { method: 'POST', raw: file });
  showError();
  $('notice').textContent = '';
  $('import').disabled = true;
  try {
    if (file.size > me.maxImportMb * 1024 * 1024) throw new Error(`Il file supera il limite di ${me.maxImportMb} MB.`);
    let result;
    try { result = await send(); } catch (err) {
      if (err.status !== 409) throw err;
      if (confirm(`${err.message} Vuoi importarla comunque in questa chat?`)) result = await send(true);
    }
    if (result && chat === current) $('notice').textContent = importSummary(result);
  } catch (err) { showError(err); }
  $('import').disabled = false;
};

/* ---------- Tempo reale ---------- */

const refresh = () => loadChats().catch(() => {});
events.addEventListener('message', (e) => { addMessage(JSON.parse(e.data)); refresh(); });
events.addEventListener('chats', refresh);
events.addEventListener('imported', () => {
  refresh();
  if (current) loadMessages().catch(() => {});
});
events.addEventListener('read', (e) => {
  if (JSON.parse(e.data).by !== current) return;
  const now = new Date().toISOString();
  for (const m of messages) if (m.senderId === me.id) m.readAt ||= now;
  render(true);
});
events.addEventListener('friends', async () => {
  await refresh();
  if (current && !chats.some((c) => c.id === current)) location.hash = '';
});
let dropped = false;
events.addEventListener('error', () => { dropped = true; });
events.addEventListener('open', () => {
  if (!dropped) return;
  dropped = false;
  refresh();
  if (current) loadMessages().catch(() => {});
});

await loadChats();
await openFromHash();
