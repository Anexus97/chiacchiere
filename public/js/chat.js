import { $, el, api, start, applyBackground, setStatus, formatBytes, saveFile } from './common.js';
import { securityCode } from './crypto.js';
import { pinsFor, loadWarnings, saveWarnings } from './keystore.js';
import { ChatSession } from './session.js';
import { detectType, mediaLabel } from './media.js';
import { exportChats, importChats, importSummary } from './archive.js';

const { me, events, privateKey } = await start();
applyBackground($('messages'), me.chatBackground);

const time = new Intl.DateTimeFormat('it-IT', { hour: '2-digit', minute: '2-digit' });
const day = new Intl.DateTimeFormat('it-IT', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' });
let warnings = await loadWarnings(me.id); // utenti il cui codice di sicurezza è cambiato
const session = new ChatSession({
  api, me, privateKey, pins: pinsFor(me.id),
  onKeyChange: async (userId) => {
    warnings = [...new Set([...warnings, userId])];
    await saveWarnings(me.id, warnings);
  },
});
let current = null; // id della chat aperta
let messages = [];
let more = false;
let urls = [];
let arrived = null; // messaggi giunti mentre la chat si sta caricando

const showError = (err) => { $('error').textContent = err?.message || ''; };
const chatOf = (id) => session.chats.find((c) => c.id === id);

/* ---------- Elenco ---------- */

function preview(chat) {
  const m = chat.last;
  if (!m) return chat.isGroup ? 'Nuovo gruppo' : 'Nessun messaggio';
  const who = m.mine ? 'Tu: ' : chat.isGroup ? `${m.from}: ` : '';
  return who + (m.error ? 'Messaggio non leggibile' : m.media ? mediaLabel(m.media.type) : m.text);
}
function renderChats() {
  $('chats').replaceChildren(...session.chats.map((chat) => {
    const link = el('a', { href: `#${chat.id}` },
      el('span', { className: `avatar${chat.isGroup ? ' group' : ''}`, ariaHidden: 'true' }, [...chat.title][0].toUpperCase()),
      el('span', { className: 'chat-text' },
        el('strong', {}, chat.title), el('span', { className: 'muted' }, preview(chat))),
      chat.unread ? el('span', { className: 'badge', title: 'Messaggi non letti' }, String(chat.unread)) : null);
    if (chat.id === current) link.setAttribute('aria-current', 'true');
    return el('li', {}, link);
  }));
  if (!session.chats.length) {
    $('chats').append(el('li', { className: 'empty' }, 'Non hai ancora chat. ',
      el('a', { href: '/friends' }, 'Aggiungi un amico'), ' per iniziare.'));
  }
}
function renderHeader() {
  const chat = chatOf(current);
  if (!chat) return;
  $('title').textContent = chat.title;
  $('subtitle').textContent = chat.isGroup ? `${chat.members.length} membri · Cifrato end-to-end` : 'Cifrata end-to-end';
  const changed = chat.members.filter((m) => warnings.includes(m.id));
  $('warning').hidden = !changed.length;
  $('warning').replaceChildren(
    `Il codice di sicurezza di ${changed.map((m) => m.nickname).join(', ')} è cambiato. Succede quando si reimposta l'account: se non te lo aspettavi, verificalo in Info. `,
    el('button', { onclick: async () => {
      warnings = warnings.filter((id) => !changed.some((m) => m.id === id));
      await saveWarnings(me.id, warnings);
      renderHeader();
    } }, 'Ho capito'));
}

// Un solo aggiornamento alla volta: gli eventi arrivano anche a raffica.
let queue = Promise.resolve();
function refresh() {
  queue = queue.then(async () => {
    await session.load();
    renderChats();
    renderHeader();
    if (current && !chatOf(current)) { $('info').close(); location.hash = ''; }
  }).catch(() => {});
  return queue;
}

/* ---------- Conversazione ---------- */

function mediaNode(m) {
  const box = el('div', { className: 'media' });
  const load = async () => {
    box.replaceChildren(el('span', {}, 'Decifro…'));
    try {
      const bytes = await session.download(m);
      const type = detectType(bytes); // mai fidarsi del tipo dichiarato
      if (!type) throw new Error('formato non riconosciuto');
      const url = URL.createObjectURL(new Blob([bytes], { type }));
      if (m.chatId !== current) { URL.revokeObjectURL(url); return; }
      urls.push(url);
      const node = type.startsWith('image/')
        ? el('a', { href: url, target: '_blank', rel: 'noopener' }, el('img', { src: url, alt: m.media.name }))
        : el(type.split('/')[0], { src: url, controls: true, title: m.media.name });
      box.replaceChildren(node);
    } catch (err) {
      box.replaceChildren(el('button', { onclick: load }, `File non disponibile (${err.message || 'errore'}). Riprova`));
    }
  };
  if (m.media.type?.startsWith('image/')) load();
  else box.append(el('button', { onclick: load }, `Apri ${mediaLabel(m.media.type).toLowerCase()} · ${formatBytes(m.media.size)}`));
  return box;
}
function footer(m) {
  let state = '';
  if (m.imported) state = ' · Importato';
  else if (m.mine) {
    const others = chatOf(current)?.members.filter((x) => x.id !== me.id) || [];
    state = others.length && others.every((x) => x.lastRead >= m.id) ? ' · Letto' : ' · Inviato';
  }
  return time.format(new Date(m.createdAt)) + state + (m.legacy ? ' · Non cifrato' : '');
}
function bubble(m) {
  const showName = !m.mine && (chatOf(current)?.isGroup || m.imported);
  return el('div', { className: `bubble${m.mine ? ' mine' : ''}` },
    showName ? el('strong', { className: 'author' }, m.from) : null,
    m.error ? el('p', { className: 'unreadable' }, 'Messaggio non leggibile su questo account.') : null,
    m.media ? mediaNode(m) : null,
    m.text ? el('p', {}, m.text) : null,
    el('small', {}, footer(m)));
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
    m.node ||= bubble(m);
    m.node.lastChild.textContent = footer(m);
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

function clearMessages() {
  messages = [];
  $('messages').replaceChildren();
  for (const url of urls) URL.revokeObjectURL(url);
  urls = [];
}
async function loadMessages() {
  const chat = current;
  const during = arrived = [];
  const data = await session.messages(chat);
  if (chat !== current) return;
  clearMessages();
  more = data.more;
  messages = [...data.messages, ...during.filter((m) => !data.messages.some((x) => x.uid === m.uid))];
  if (arrived === during) arrived = null;
  render();
  markRead();
}
async function loadOlder() {
  const chat = current;
  try {
    const data = await session.messages(chat, { before: messages[0].id });
    if (chat !== current) return;
    messages = [...data.messages, ...messages];
    more = data.more;
    render(true);
  } catch (err) { showError(err); }
}
function markRead() {
  const chat = chatOf(current);
  if (!chat || document.visibilityState !== 'visible') return;
  const mine = chat.members.find((m) => m.id === me.id);
  const last = Math.max(0, ...messages.filter((m) => !m.imported && !m.mine).map((m) => m.id));
  if (last <= mine.lastRead) return;
  mine.lastRead = last;
  api(`/conversations/${chat.id}/read`, { method: 'POST' }).catch(() => {});
}
document.addEventListener('visibilitychange', markRead);

async function openFromHash() {
  const chat = chatOf(Number(location.hash.slice(1)));
  current = chat?.id ?? null;
  $('layout').classList.toggle('open', !!chat);
  $('conversation').hidden = !chat;
  $('placeholder').hidden = !!chat;
  renderChats();
  showError();
  clearMessages();
  if (!chat) return;
  renderHeader();
  $('text').value = '';
  try { await loadMessages(); } catch (err) { showError(err); }
  if (matchMedia('(hover: hover)').matches) $('text').focus();
}
addEventListener('hashchange', openFromHash);
$('back').onclick = () => { location.hash = ''; };

function addMessage(m) {
  if (m.chatId !== current) return;
  arrived?.push(m);
  if (messages.some((x) => x.uid === m.uid)) return;
  const stay = !atBottom && !m.mine;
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
    addMessage(await session.send(chat, body));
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
      addMessage(await session.send(chat, '', { name: file.name, bytes: new Uint8Array(await file.arrayBuffer()) }));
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

/* ---------- Creazione dei gruppi e aggiunta di membri ---------- */

let addingTo = null; // null: nuovo gruppo
async function openGroupDialog(chat = null) {
  addingTo = chat?.id ?? null;
  const { friends } = await api('/friends');
  const available = friends.filter((f) => !chat?.members.some((m) => m.id === f.userId));
  $('group-title').textContent = chat ? `Aggiungi a ${chat.title}` : 'Nuovo gruppo';
  $('group-submit').textContent = chat ? 'Aggiungi' : 'Crea gruppo';
  $('group-form').reset();
  $('group-name').hidden = !!chat;
  $('group-form').name.required = !chat;
  $('group-error').textContent = '';
  $('group-friends').replaceChildren(...available.map((f) => el('label', { className: 'inline' },
    el('input', { type: 'checkbox', name: 'friend', value: f.userId, disabled: !f.ready }), f.nickname,
    f.ready ? null : el('span', { className: 'muted' }, '(deve prima accedere alla nuova versione)'))));
  if (!available.length) $('group-friends').append(el('p', { className: 'muted' }, 'Nessun amico da aggiungere.'));
  $('group').showModal();
}
$('new-group').onclick = () => openGroupDialog().catch(showError);
$('group-cancel').onclick = () => $('group').close();
$('group-form').onsubmit = async (e) => {
  e.preventDefault();
  const data = new FormData(e.target);
  const members = data.getAll('friend').map(Number);
  const name = String(data.get('name')).trim();
  $('group-error').textContent = '';
  if (!members.length) { $('group-error').textContent = 'Scegli almeno un amico.'; return; }
  if (addingTo === null && !name) { $('group-error').textContent = 'Scegli un nome.'; return; }
  $('group-submit').disabled = true;
  try {
    const id = addingTo ?? await session.createGroup(name, members);
    if (addingTo !== null) await session.addMembers(addingTo, members);
    $('group').close();
    await refresh();
    location.hash = id;
  } catch (err) { $('group-error').textContent = err.message; }
  $('group-submit').disabled = false;
};

/* ---------- Informazioni sulla chat ---------- */

const infoStatus = (message, isError) => setStatus(message, isError, 'info-status');
async function infoTask(task) {
  const buttons = [...$('info').querySelectorAll('button')].filter((b) => !b.disabled);
  for (const b of buttons) b.disabled = true;
  try {
    const message = await task();
    await refresh();
    if (chatOf(current)) await renderInfo();
    infoStatus(message || '');
  } catch (err) { infoStatus(err.message, true); }
  for (const b of buttons) b.disabled = false;
}
async function renderInfo() {
  const chat = chatOf(current);
  const admin = chat.isGroup && chat.isAdmin;
  $('info-title').textContent = chat.title;
  $('rename').hidden = $('add-members').hidden = !admin;
  $('rename').name.value = chat.named ? chat.title : '';
  $('leave').hidden = !chat.isGroup;
  const others = chat.members.filter((m) => m.id !== me.id);
  $('members-title').textContent = chat.isGroup ? `${chat.members.length} membri, te compreso` : 'Codice di sicurezza';
  $('members').replaceChildren(...await Promise.all(others.map(async (m) => el('li', {},
    el('span', { className: 'member' }, el('strong', {}, m.nickname), m.isAdmin ? el('span', { className: 'tag' }, 'Admin') : null,
      el('code', {}, m.publicKey ? await securityCode(me.publicKey, m.publicKey) : 'Cifratura non ancora attiva')),
    admin ? el('button', { className: 'danger', onclick: () => {
      if (confirm(`Rimuovere ${m.nickname} dal gruppo? Non potrà leggere i messaggi successivi.`)) {
        infoTask(async () => { await session.removeMember(chat.id, m.id); return `${m.nickname} rimosso dal gruppo.`; });
      }
    } }, 'Rimuovi') : null))));
}
$('info-open').onclick = async () => {
  infoStatus('');
  await renderInfo();
  $('info').showModal();
};
$('info-close').onclick = () => $('info').close();
$('rename').onsubmit = (e) => {
  e.preventDefault();
  const name = e.target.name.value.trim();
  if (name) infoTask(async () => { await session.rename(current, name); return 'Nome aggiornato.'; });
};
$('add-members').onclick = () => { $('info').close(); openGroupDialog(chatOf(current)).catch(showError); };
$('leave').onclick = () => {
  if (!confirm('Uscire dal gruppo? Non potrai più leggerne i messaggi.')) return;
  infoTask(async () => { await session.removeMember(current, me.id); $('info').close(); });
};
$('export').onclick = () => infoTask(async () => {
  const chat = chatOf(current);
  const zip = await exportChats(session, [chat], (n) => infoStatus(`Messaggi elaborati: ${n}…`));
  saveFile(zip, `chiacchiere-${chat.title.replace(/[^\p{L}\p{N}_-]/gu, '_')}-${new Date().toISOString().slice(0, 10)}.zip`);
  return 'Esportata. Il file è leggibile da chiunque lo apra: conservalo con cura.';
});
$('import').onclick = () => $('import-file').click();
$('import-file').onchange = () => {
  const [file] = $('import-file').files;
  $('import-file').value = '';
  const chat = chatOf(current);
  if (file) infoTask(async () => {
    const result = await importChats(session, file, {
      target: chat, progress: (n) => infoStatus(`Messaggi importati: ${n}…`),
      confirmName: (name) => confirm(`Il file contiene la chat "${name}", non "${chat.title}". Importarla comunque qui?`),
    });
    if (result?.imported) await loadMessages();
    return result ? importSummary(result) : 'Importazione annullata.';
  });
};

/* ---------- Tempo reale ---------- */

events.addEventListener('message', (e) => {
  const raw = JSON.parse(e.data);
  refresh().then(async () => {
    if (chatOf(raw.conversationId)) addMessage(await session.decrypt(raw));
  }).catch(() => {});
});
events.addEventListener('conversations', refresh);
events.addEventListener('friends', refresh);
events.addEventListener('read', (e) => {
  const { conversationId, userId, lastRead } = JSON.parse(e.data);
  const chat = chatOf(conversationId);
  const member = chat?.members.find((m) => m.id === userId);
  if (!member) return;
  member.lastRead = lastRead;
  if (userId === me.id) { chat.unread = 0; renderChats(); }
  if (conversationId === current) render(true);
});
let dropped = false;
events.addEventListener('error', () => { dropped = true; });
events.addEventListener('open', () => {
  if (!dropped) return;
  dropped = false;
  refresh().then(() => current && loadMessages()).catch(() => {});
});

await refresh();
await openFromHash();
// Cifra i messaggi inviati prima di questa versione. Quelli rimasti si riprovano alla prossima apertura.
session.convertLegacy().then(async (done) => {
  if (!done) return;
  await refresh();
  if (current) await loadMessages();
}).catch((err) => console.warn('Cifratura dei vecchi messaggi rimandata:', err.message));
