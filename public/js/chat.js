import { $, el, api, start, applyBackground, setStatus, formatBytes, saveFile } from './common.js';
import './pwa.js';
import { syncPush, offerPush, watchNews } from './push.js';
import { securityCode } from './crypto.js';
import { pinsFor, loadWarnings, saveWarnings } from './keystore.js';
import { ChatSession } from './session.js';
import { detectType, downloadName, mediaLabel, mediaCaption, isDocument, UNSUPPORTED } from './media.js';
import { exportChats, importChats, importSummary } from './archive.js';

const { me, events, privateKey } = await start();
syncPush().catch(() => {});
offerPush().catch(() => {});
watchNews(events, me);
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

function summary(m) {
  if (m.error) return 'Messaggio non leggibile';
  return m.media ? [mediaLabel(m.media.type), mediaCaption(m.media, m.text)].filter(Boolean).join(': ') : m.text;
}
function preview(chat) {
  const m = chat.last;
  if (!m) return chat.isGroup ? 'Nuovo gruppo' : 'Nessun messaggio';
  const who = m.mine ? 'Tu: ' : chat.isGroup ? `${m.from}: ` : '';
  return who + (summary(m));
}
// Gli amici senza messaggi stanno solo in rubrica; un gruppo invece si vede sempre.
function renderChats() {
  const visible = session.chats.filter((c) => c.last || c.isGroup || c.id === current);
  $('chats').replaceChildren(...visible.map((chat) => {
    const link = el('a', { href: `#${chat.id}` },
      el('span', { className: `avatar${chat.isGroup ? ' group' : ''}`, ariaHidden: 'true' }, [...chat.title][0].toUpperCase()),
      el('span', { className: 'chat-text' },
        el('strong', {}, chat.title), el('span', { className: 'muted' }, preview(chat))),
      chat.unread ? el('span', { className: 'badge', title: 'Messaggi non letti' }, String(chat.unread)) : null);
    if (chat.id === current) link.setAttribute('aria-current', 'true');
    link.addEventListener('contextmenu', (e) => {
      e.preventDefault();
      openMenu([[chat.isGroup ? 'Elimina o svuota' : 'Elimina chat', () => askDelete(chat), 'danger']], e.clientX, e.clientY);
    });
    return el('li', {}, link);
  }));
  if (!visible.length) {
    $('chats').append(el('li', { className: 'empty' }, 'Nessuna chat. Scegli un amico dalla ',
      el('a', { href: '/rubrica' }, 'rubrica'), ' per iniziare.'));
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
      const type = detectType(bytes, m.media.name); // mai fidarsi del tipo dichiarato
      if (!type) throw new Error('formato non riconosciuto');
      if (isDocument(type)) { box.replaceChildren(documentNode(m)); return; } // dichiarato come foto, ma non lo è
      if (m.chatId !== current) return;
      m.blob = new Blob([bytes], { type });
      const url = URL.createObjectURL(m.blob);
      urls.push(url);
      const node = type.startsWith('image/')
        ? el('a', { href: url, target: '_blank', rel: 'noopener' }, el('img', { src: url, alt: m.media.name }))
        : el(type.split('/')[0], { src: url, controls: true, title: m.media.name });
      box.replaceChildren(node);
    } catch (err) {
      box.replaceChildren(el('button', { onclick: load }, `File non disponibile (${err.message || 'errore'}). Riprova`));
    }
  };
  // I documenti si scaricano soltanto: aperti qui, potrebbero contenere codice che agisce sulla chat.
  if (isDocument(m.media.type)) box.append(documentNode(m));
  else if (m.media.type?.startsWith('image/')) load();
  else box.append(el('button', { onclick: load }, `Apri ${mediaLabel(m.media.type).toLowerCase()} · ${formatBytes(m.media.size)}`));
  return box;
}
function documentNode(m) {
  const name = downloadName(m.media.name, m.media.type);
  const detail = `${name.split('.').pop().toUpperCase()} · ${formatBytes(m.media.size)}`;
  const info = el('small', {}, detail);
  const button = el('button', { className: 'document', title: 'Scarica documento', onclick: async () => {
    button.disabled = true;
    info.textContent = 'Scarico…';
    try { await downloadMedia(m); info.textContent = detail; } catch (err) { info.textContent = `Non disponibile (${err.message}). Riprova`; }
    button.disabled = false;
  } }, el('img', { src: '/icons/tipo-documento.png', alt: '' }), el('span', {}, el('span', {}, name), info));
  return button;
}
function footer(m) {
  let state = '';
  if (m.imported) state = ' · Importato';
  else if (m.mine) {
    const others = chatOf(current)?.members.filter((x) => x.id !== me.id) || [];
    const readers = others.filter((x) => x.lastRead >= m.id).length;
    state = !readers ? ' · ✓ Inviato' : readers === others.length ? ' · ✓✓ Letto' : ` · ✓✓ Letto da ${readers} su ${others.length}`;
  }
  return [m.edited ? el('span', { className: 'edited' }, 'modificato') : '',
    time.format(new Date(m.createdAt)) + state + (m.legacy ? ' · Non cifrato' : '')];
}
function bubble(m) {
  const showName = !m.mine && (chatOf(current)?.isGroup || m.imported);
  const node = el('div', { className: `bubble${m.mine ? ' mine' : ''}` },
    showName ? el('strong', { className: 'author' }, m.from) : null,
    m.reply ? quoteNode(m) : null,
    m.error ? el('p', { className: 'unreadable' }, 'Messaggio non leggibile su questo account.') : null,
    m.media ? mediaNode(m) : null,
    m.text ? el('p', {}, m.text) : null,
    actionsFor(m).length ? el('button', { className: 'more', title: 'Azioni', ariaLabel: 'Azioni sul messaggio',
      onclick: (e) => { const box = e.currentTarget.getBoundingClientRect(); openMenu(actionsFor(m), box.left, box.bottom + 4); } }, '⋯') : null,
    el('small', {}, ...footer(m)));
  node.addEventListener('contextmenu', (e) => {
    // Con del testo selezionato resta il menu del browser, per poterlo copiare.
    if (!actionsFor(m).length || !getSelection().isCollapsed) return;
    e.preventDefault();
    openMenu(actionsFor(m), e.clientX, e.clientY);
  });
  return node;
}

/* ---------- Risposte ---------- */

let quotes = new Map(); // messaggi citati ma non caricati: uid -> messaggio, null se non disponibile
function quoteNode(m) {
  m.quote = el('button', { className: 'quote', title: 'Vai al messaggio', onclick: () => jumpTo(m.reply).catch(showError) });
  fillQuote(m);
  return m.quote;
}
function fillQuote(m) {
  const original = messages.find((x) => x.uid === m.reply) || quotes.get(m.reply);
  if (original === undefined) {
    const chat = current;
    quotes.set(m.reply, 'attesa');
    session.quoted(chat, m.reply).catch(() => null).then((found) => {
      if (chat !== current) return;
      quotes.set(m.reply, found);
      render(!atBottom);
    });
  }
  const ready = original && original !== 'attesa';
  m.quote.disabled = !ready;
  m.quote.replaceChildren(...(ready
    ? [el('strong', {}, original.mine ? 'Tu' : original.from), el('span', {}, summary(original))]
    : [el('span', {}, original === null ? 'Messaggio non disponibile' : '…')]));
}
async function jumpTo(uid) {
  for (let i = 0; i < 40 && more && !messages.some((m) => m.uid === uid); i++) {
    const oldest = messages[0]?.id;
    await loadOlder();
    if (messages[0]?.id === oldest) return; // errore già mostrato, oppure si è cambiata chat
  }
  const node = messages.find((m) => m.uid === uid)?.node;
  if (!node) throw new Error('Il messaggio è troppo lontano: scorri la chat per trovarlo.');
  node.scrollIntoView({ block: 'center' });
  node.classList.add('found');
  setTimeout(() => node.classList.remove('found'), 1500);
}

let replying = null; // messaggio a cui si sta rispondendo
function startReply(m) {
  stopEdit();
  replying = m;
  $('reply-name').textContent = m.mine ? 'Rispondi a te' : `Rispondi a ${m.from}`;
  $('reply-text').textContent = summary(m);
  $('replying').hidden = false;
  $('text').focus();
}
function stopReply() {
  replying = null;
  $('replying').hidden = true;
}
$('reply-cancel').onclick = stopReply;

/* ---------- Azioni su un messaggio ---------- */

function actionsFor(m) {
  if (m.error) return m.mine ? [['Elimina', () => removeMessage(m), 'danger']] : [];
  const list = [];
  if (!m.imported) list.push(['Rispondi', () => startReply(m)]); // gli importati li vede solo chi li ha importati
  if (m.media) list.push([`Scarica ${mediaLabel(m.media.type).toLowerCase()}`, () => downloadMedia(m)]);
  if (m.text) list.push(['Copia testo', () => navigator.clipboard.writeText(m.text)]);
  if (m.mine && m.text && !m.media && !m.imported && !m.legacy) list.push(['Modifica', () => startEdit(m)]);
  if (m.imported) list.push(['Elimina per me', () => removeMessage(m), 'danger']);
  else if (m.mine) list.push(['Elimina per tutti', () => removeMessage(m), 'danger']);
  return list;
}
function openMenu(actions, x, y) {
  const menu = $('menu');
  menu.replaceChildren(...actions.map(([label, action, className = '']) => {
    const item = el('button', { className, onclick: async () => {
      menu.hidePopover();
      showError();
      try { await action(); } catch (err) { showError(err); }
    } }, label);
    item.setAttribute('role', 'menuitem');
    return item;
  }));
  menu.showPopover();
  menu.style.left = `${Math.max(8, Math.min(x, innerWidth - menu.offsetWidth - 8))}px`;
  menu.style.top = `${Math.max(8, Math.min(y, innerHeight - menu.offsetHeight - 8))}px`;
  menu.firstChild.focus();
}
$('menu').addEventListener('keydown', (e) => {
  const step = { ArrowDown: 1, ArrowUp: -1 }[e.key];
  if (!step) return;
  e.preventDefault();
  const items = [...$('menu').children];
  items[(items.indexOf(document.activeElement) + step + items.length) % items.length].focus();
});
$('messages').addEventListener('scroll', () => $('menu').hidePopover());

async function downloadMedia(m) {
  if (!m.blob) {
    const bytes = await session.download(m);
    const type = detectType(bytes, m.media.name);
    if (!type) throw new Error('Formato del file non riconosciuto.');
    m.blob = new Blob([bytes], { type });
  }
  saveFile(m.blob, downloadName(m.media.name, m.blob.type));
}
async function removeMessage(m) {
  if (!confirm(m.imported ? 'Eliminare questo messaggio importato?' : 'Eliminare il messaggio per tutti? Non si può annullare.')) return;
  await session.remove(m);
  dropMessage(m.id);
}
function dropMessage(id) {
  if (editing?.id === id) stopEdit();
  if (replying?.id === id) stopReply();
  for (const m of [...messages, ...quotes.values()]) if (m?.id === id) quotes.set(m.uid, null);
  messages = messages.filter((m) => m.id !== id);
  render(true);
}

let editing = null; // messaggio in modifica
let draft = ''; // testo che si stava scrivendo prima
function startEdit(m) {
  stopReply();
  if (!editing) draft = $('text').value;
  editing = m;
  $('editing').hidden = false;
  $('attach').hidden = true;
  $('send').textContent = 'Salva';
  $('text').value = m.text;
  resize();
  $('text').focus();
}
function stopEdit() {
  if (!editing) return;
  editing = null;
  $('editing').hidden = true;
  $('attach').hidden = false;
  $('send').textContent = 'Invia';
  $('text').value = draft;
  draft = '';
  resize();
}
$('edit-cancel').onclick = stopEdit;
async function saveEdit(text) {
  const target = editing;
  if (text !== target.text) replaceMessage(await session.edit(target, text));
  if (editing?.id === target.id) stopEdit(); // l'oggetto può essere già stato sostituito dall'evento in tempo reale
}
function replaceMessage(m) {
  if (quotes.get(m.uid)?.id === m.id) quotes.set(m.uid, m);
  const index = messages.findIndex((x) => x.id === m.id);
  if (index < 0) render(true);
  if (index < 0 || messages[index].revision > m.revision) return;
  messages[index] = m;
  if (editing?.id === m.id) editing = m;
  render(true);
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
    m.node.lastChild.replaceChildren(...footer(m));
    if (m.reply) fillQuote(m);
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
// Su un computer la finestra può restare visibile senza nessuno davanti: conta come lettura solo se è in primo piano.
const watching = () => document.visibilityState === 'visible' && (!matchMedia('(hover: hover)').matches || document.hasFocus());
function markRead() {
  const chat = chatOf(current);
  if (!chat || !watching()) return;
  const mine = chat.members.find((m) => m.id === me.id);
  const last = Math.max(0, ...messages.filter((m) => !m.imported && !m.mine).map((m) => m.id));
  if (last <= mine.lastRead) return;
  mine.lastRead = last;
  api(`/conversations/${chat.id}/read`, { method: 'POST' }).catch(() => {});
}
document.addEventListener('visibilitychange', markRead);
addEventListener('focus', markRead);

async function openFromHash() {
  const chat = chatOf(Number(location.hash.slice(1)));
  current = chat?.id ?? null;
  $('layout').classList.toggle('open', !!chat);
  $('conversation').hidden = !chat;
  $('placeholder').hidden = !!chat;
  renderChats();
  showError();
  clearMessages();
  quotes = new Map();
  stopEdit();
  stopReply();
  $('media').close();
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
  if (editing) {
    showError();
    $('send').disabled = true;
    await saveEdit(body).catch(showError);
    $('send').disabled = false;
    return;
  }
  const chat = current;
  const target = replying;
  $('text').value = '';
  resize();
  stopReply();
  showError();
  try {
    addMessage(await session.send(chat, body, { reply: target?.uid }));
  } catch (err) {
    showError(err);
    if (chat === current && target && !replying) startReply(target);
    if (chat === current && !$('text').value) $('text').value = body; // il testo non va perso
  }
};
$('text').addEventListener('keydown', (e) => {
  if (e.key === 'Escape') { stopEdit(); stopReply(); }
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
  await chooseFiles(files).catch(showError);
};
// Anteprima dei file scelti, con una didascalia per ciascuno, prima dell'invio.
let outgoing = []; // { file, node, caption, url }
let sending = false;
async function chooseFiles(files) {
  if (!files.length || !current || sending || editing || $('media').open) return;
  showError();
  const chat = current;
  const chosen = [];
  for (const file of files) {
    if (file.size > me.maxUploadMb * 1024 * 1024) throw new Error(`${file.name} supera il limite di ${me.maxUploadMb} MB.`);
    const type = detectType(new Uint8Array(await file.slice(0, 4096).arrayBuffer()), file.name);
    if (!type) throw new Error(`${file.name}: ${UNSUPPORTED}`);
    chosen.push({ file, type });
  }
  if (chat !== current || $('media').open) return;
  outgoing = chosen.map(({ file, type }, i) => {
    const url = type.startsWith('image/') ? URL.createObjectURL(file) : null;
    const caption = el('input', { maxLength: 4000, autocomplete: 'off', placeholder: 'Aggiungi una didascalia', ariaLabel: `Didascalia di ${file.name}` });
    if (!i) caption.value = $('text').value.trim(); // ciò che si stava scrivendo diventa la didascalia
    return { file, url, caption, node: el('li', { className: 'stack' },
      url ? el('img', { src: url, alt: file.name }) : el('p', {}, `${mediaLabel(type)} · ${file.name} · ${formatBytes(file.size)}`), caption) };
  });
  $('media-title').textContent = outgoing.length > 1 ? `Invia ${outgoing.length} file` : `Invia ${mediaLabel(chosen[0].type).toLowerCase()}`;
  $('media-error').textContent = '';
  $('media-list').replaceChildren(...outgoing.map((x) => x.node));
  $('media').showModal();
  outgoing[0].caption.focus();
}
$('media-cancel').onclick = () => $('media').close();
$('media').addEventListener('cancel', (e) => { if (sending) e.preventDefault(); });
$('media').addEventListener('close', () => {
  if (sending) return; // si è cambiata chat durante l'invio: i file si liberano alla fine
  for (const { url } of outgoing) if (url) URL.revokeObjectURL(url);
  outgoing = [];
  $('media-list').replaceChildren();
});
$('media-form').onsubmit = async (e) => {
  e.preventDefault();
  if (sending || !outgoing.length) return;
  sending = true;
  const chat = current;
  const total = outgoing.length;
  let reply = replying?.uid; // la risposta riguarda il primo file
  $('media-send').disabled = $('media-cancel').disabled = true;
  $('media-error').textContent = '';
  let failure = null;
  try {
    while (outgoing.length) {
      const { file, caption, node, url } = outgoing[0];
      $('media-send').textContent = total > 1 ? `Invio ${total - outgoing.length + 1}/${total}…` : 'Invio…';
      addMessage(await session.send(chat, caption.value.trim(), { name: file.name, bytes: new Uint8Array(await file.arrayBuffer()), reply }));
      if (chat === current && outgoing.length === total) { $('text').value = ''; resize(); stopReply(); }
      reply = undefined;
      outgoing.shift();
      node.remove(); // in caso di errore restano solo quelli da inviare
      if (url) URL.revokeObjectURL(url);
    }
  } catch (err) { failure = err; }
  sending = false;
  $('media-send').disabled = $('media-cancel').disabled = false;
  $('media-send').textContent = 'Invia';
  if (failure && $('media').open) $('media-error').textContent = failure.message;
  else {
    if (failure) showError(failure);
    if ($('media').open) $('media').close(); else $('media').dispatchEvent(new Event('close'));
  }
};
// Incolla un'immagine copiata o trascinala nella conversazione.
$('text').addEventListener('paste', (e) => {
  const files = [...e.clipboardData.files];
  if (files.length) { e.preventDefault(); chooseFiles(files).catch(showError); }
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
  chooseFiles([...e.dataTransfer.files]).catch(showError);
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
/* ---------- Eliminazione della chat ---------- */

let deleting = null;
function askDelete(chat) {
  deleting = chat.id;
  $('delete-title').textContent = chat.isGroup ? `Eliminare i messaggi di ${chat.title}?` : `Eliminare la chat con ${chat.title}?`;
  const describe = (id, title, text) => {
    $(id).querySelector('strong').textContent = title;
    $(id).querySelector('span').textContent = text;
  };
  if (chat.isGroup) {
    describe('delete-me', 'Svuota solo per me', 'Per te i messaggi spariscono, gli altri li conservano. Resti nel gruppo e vedrai i messaggi nuovi.');
    describe('delete-all', 'Elimina il gruppo per tutti', 'Il gruppo, i messaggi e i file vengono cancellati per ogni membro.');
  } else {
    describe('delete-me', 'Elimina solo per me', `${chat.title} conserva i messaggi. Se riprendete a scrivervi, per te la chat riparte da zero.`);
    describe('delete-all', 'Elimina per tutti', `Messaggi e file vengono cancellati anche per ${chat.title}. Resterete amici.`);
  }
  $('delete-all').hidden = chat.isGroup && !chat.isAdmin;
  $('delete-error').textContent = '';
  $('delete').showModal();
}
async function deleteChat(scope) {
  const buttons = $('delete').querySelectorAll('button');
  for (const b of buttons) b.disabled = true;
  try {
    await session.clear(deleting, scope);
    $('delete').close();
    closeChat(deleting);
    await refresh();
  } catch (err) { $('delete-error').textContent = err.message; }
  for (const b of buttons) b.disabled = false;
}
function closeChat(id) {
  if (current !== id) return;
  $('info').close();
  clearMessages();
  location.hash = '';
}
$('delete-me').onclick = () => deleteChat('me');
$('delete-all').onclick = () => deleteChat('all');
$('delete-cancel').onclick = () => $('delete').close();
$('delete-chat').onclick = () => { $('info').close(); askDelete(chatOf(current)); };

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
// Se la chat si sta caricando, l'elenco in arrivo potrebbe essere già vecchio: lo richiede di nuovo.
const reloadIfLoading = () => { if (arrived) loadMessages().catch(() => {}); };
events.addEventListener('edited', (e) => {
  const raw = JSON.parse(e.data);
  refresh().then(async () => {
    if (raw.conversationId !== current) return;
    replaceMessage(await session.decrypt(raw));
    reloadIfLoading();
  }).catch(() => {});
});
events.addEventListener('deleted', (e) => {
  const { conversationId, id } = JSON.parse(e.data);
  if (conversationId === current) { dropMessage(id); reloadIfLoading(); }
  refresh();
});
events.addEventListener('cleared', (e) => {
  closeChat(JSON.parse(e.data).conversationId);
  refresh();
});
events.addEventListener('conversations', () => refresh().then(() => session.repairNames()).catch(() => {}));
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
session.repairNames().then(renderChats).catch(() => {});
// Cifra i messaggi inviati prima di questa versione. Quelli rimasti si riprovano alla prossima apertura.
session.convertLegacy().then(async (done) => {
  if (!done) return;
  await refresh();
  if (current) await loadMessages();
}).catch((err) => console.warn('Cifratura dei vecchi messaggi rimandata:', err.message));
