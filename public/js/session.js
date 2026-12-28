// Chat cifrate: ottiene le chiavi, cifra ciò che parte e decifra ciò che arriva.
import {
  randomBytes, toBase64, fromBase64, importAes, sealBytes, openBytes, sealJson, openJson,
  personalKey, wrapChatKey, unwrapChatKey,
} from './crypto.js';
import { detectType } from './media.js';

const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const problem = (message, status) => Object.assign(new Error(message), { status });
const messageContext = (chat, epoch, sender, uid) => `messaggio|${chat}|${epoch}|${sender}|${uid}`;
const importedContext = (chat, uid) => `importato|${chat}|${uid}`;
const nameContext = (chat, epoch) => `nome|${chat}|${epoch}`;

export class ChatSession {
  // pins: chiavi pubbliche già viste per ogni utente. onKeyChange: avvisa se una cambia.
  constructor({ api, me, privateKey, pins, onKeyChange = () => {} }) {
    Object.assign(this, { api, me, privateKey, pins, onKeyChange });
    this.chats = [];
    this.keys = new Map();
    this.personal = personalKey(privateKey, me.publicKey);
    this.trusting = Promise.resolve();
  }

  /* ---------- Chiavi ---------- */

  trust(userId, publicKey) {
    const check = this.trusting.then(async () => {
      if (userId === this.me.id) {
        if (publicKey !== this.me.publicKey) throw problem('Chiave personale non riconosciuta.');
        return;
      }
      const known = await this.pins.get(userId);
      if (known.includes(publicKey)) return;
      await this.pins.set(userId, [...known, publicKey]);
      if (known.length) await this.onKeyChange(userId);
    });
    this.trusting = check.catch(() => {});
    return check;
  }

  // Una chiave senza mittente (account eliminato) va bene per leggere, mai per scrivere.
  requireKnownKey(chat, epoch) {
    if (chat.keys.find((k) => k.epoch === epoch)?.senderId === null) {
      throw problem('La chiave di questa chat è stata creata da un account eliminato: operazione non possibile.');
    }
  }

  chatKey(chat, epoch) {
    const id = `${chat.id}|${epoch}`;
    if (!this.keys.has(id)) {
      const load = async () => {
        const entry = chat.keys.find((k) => k.epoch === epoch);
        if (!entry) throw problem('Chiave non disponibile.');
        // Mittente assente: ha eliminato l'account (vedi requireKnownKey).
        if (entry.senderId !== null) await this.trust(entry.senderId, entry.senderKey);
        return importAes(await unwrapChatKey(entry.wrapped, {
          privateKey: this.privateKey, from: entry.senderKey, to: this.me.publicKey, chat: chat.id, epoch,
        }));
      };
      const key = load();
      key.catch(() => this.keys.delete(id));
      this.keys.set(id, key);
    }
    return this.keys.get(id);
  }

  async rekey(chatId, name) {
    for (let attempt = 0; attempt < 5; attempt++) {
      const chat = this.find(chatId);
      if (!chat.rekeyNeeded) return;
      const waiting = chat.members.filter((m) => !m.publicKey).map((m) => m.nickname);
      if (waiting.length) throw problem(`${waiting.join(', ')} deve prima accedere alla nuova versione dell'app: solo allora potrete scambiarvi messaggi cifrati.`, 424);
      const epoch = chat.epoch + 1;
      const raw = randomBytes(32);
      const keys = [];
      for (const { id: userId, publicKey } of chat.members) {
        await this.trust(userId, publicKey);
        keys.push({ userId, publicKey, wrapped: await wrapChatKey(raw, {
          privateKey: this.privateKey, from: this.me.publicKey, to: publicKey, chat: chatId, epoch }) });
      }
      const title = name ?? (chat.named ? chat.title : null);
      const body = { epoch, keys };
      if (chat.isGroup && title) body.name = await sealJson(await importAes(raw), title, nameContext(chatId, epoch));
      try {
        await this.api(`/conversations/${chatId}/rekey`, { method: 'POST', body });
      } catch (err) { if (err.status !== 409) throw err; } // un altro membro è stato più veloce
      await this.load();
    }
    throw problem('La chat sta cambiando troppo in fretta, riprova.');
  }

  // Esegue fn con la chiave attuale; se nel frattempo cambia, aggiorna e riprova.
  async withKey(chatId, fn) {
    for (let attempt = 0; ; attempt++) {
      await this.rekey(chatId);
      const chat = this.find(chatId);
      this.requireKnownKey(chat, chat.epoch);
      try {
        return await fn(await this.chatKey(chat, chat.epoch), chat.epoch);
      } catch (err) {
        if (err.status !== 409 || attempt >= 4) throw err;
        await this.load();
      }
    }
  }

  /* ---------- Elenco ---------- */

  find(chatId) {
    const chat = this.chats.find((c) => c.id === chatId);
    if (!chat) throw problem('Questa chat non è più disponibile.', 403);
    return chat;
  }

  async load() {
    const chats = await this.api('/conversations');
    await Promise.all(chats.map(async (chat) => {
      for (const m of chat.members) if (m.publicKey) await this.trust(m.id, m.publicKey).catch(() => {});
      if (chat.isGroup) {
        const name = chat.name && await this.chatKey(chat, chat.nameEpoch)
          .then((key) => openJson(key, chat.name, nameContext(chat.id, chat.nameEpoch))).catch(() => null);
        chat.named = typeof name === 'string' && name !== '';
        chat.title = chat.named ? name.slice(0, 60) : 'Gruppo senza nome';
      } else {
        chat.other = chat.members.find((m) => m.id !== this.me.id);
        chat.title = chat.other.nickname;
      }
      chat.last &&= await this.decrypt(chat.last, chat);
    }));
    const when = (c) => new Date(c.last?.createdAt || c.createdAt);
    this.chats = chats.sort((a, b) => Boolean(b.last || b.isGroup) - Boolean(a.last || a.isGroup)
      || when(b) - when(a) || a.title.localeCompare(b.title));
    return this.chats;
  }

  /* ---------- Messaggi ---------- */

  async decrypt(m, chat = this.find(m.conversationId)) {
    const view = {
      id: m.id, uid: m.uid, chatId: m.conversationId, senderId: m.senderId, createdAt: m.createdAt, imported: m.imported, epoch: m.epoch,
      mine: m.senderId === this.me.id, from: chat.members.find((x) => x.id === m.senderId)?.nickname || 'Ex membro', text: '',
    };
    if (m.legacy) {
      view.legacy = true;
      view.text = m.legacy.body;
      if (m.hasFile) view.media = { name: m.legacy.mediaName, type: m.legacy.mediaType, size: m.fileSize };
      return view;
    }
    try {
      const data = m.imported
        ? await openJson(await this.personal, m.ciphertext, importedContext(m.conversationId, m.uid))
        : await openJson(await this.chatKey(chat, m.epoch), m.ciphertext, messageContext(m.conversationId, m.epoch, m.senderId, m.uid));
      view.text = String(data.text || '').slice(0, 4000);
      // Risposta: viaggia solo il riferimento, così il testo citato segue modifiche ed eliminazioni
      // e chi non può vedere il messaggio originale non lo scopre dalla citazione.
      if (UUID.test(data.reply)) view.reply = data.reply;
      // Il numero di modifiche è dentro i dati cifrati: il server non può nascondere che il testo è cambiato.
      view.revision = Number.isInteger(data.rev) ? data.rev : 0;
      view.edited = view.revision > 0 || Boolean(m.editedAt);
      if (m.imported) Object.assign(view, { edited: data.edited === true, mine: data.mine === true, from: String(data.from || '').slice(0, 60) });
      if (m.hasFile && data.media) {
        view.media = { name: String(data.media.name).slice(0, 200), type: String(data.media.type), size: m.fileSize, key: data.media.key };
      }
    } catch { view.error = true; }
    return view;
  }

  async messages(chatId, { before, limit = 50 } = {}) {
    const { messages, more } = await this.api(`/conversations/${chatId}/messages?limit=${limit}${before ? `&before=${before}` : ''}`);
    const chat = this.find(chatId);
    const known = (m) => m.imported || m.legacy || chat.keys.some((k) => k.epoch === m.epoch);
    if (!messages.every(known)) await this.load(); // è arrivata una chiave nuova
    return { messages: await Promise.all(messages.map((m) => this.decrypt(m))), more };
  }

  // Il messaggio citato da una risposta, oppure null se è stato eliminato o non lo si può vedere.
  async quoted(chatId, uid) {
    const { message } = await this.api(`/conversations/${chatId}/quoted/${uid}`);
    if (!message) return null;
    const known = () => message.imported || message.legacy || this.find(chatId).keys.some((k) => k.epoch === message.epoch);
    if (!known()) await this.load();
    return this.decrypt(message);
  }

  // Cifra il file con una chiave propria, che viaggia dentro il messaggio cifrato.
  async upload(chatId, bytes) {
    const raw = randomBytes(32);
    const sealed = await sealBytes(await importAes(raw), bytes, 'file');
    const { file } = await this.api(`/conversations/${chatId}/files`, { method: 'POST', raw: sealed });
    return { file, key: toBase64(raw) };
  }
  async download(view) {
    const bytes = await this.api(`/files/${view.id}`, { bytes: true });
    return view.legacy ? bytes : openBytes(await importAes(fromBase64(view.media.key)), bytes, 'file');
  }

  // Con un file, "text" è la didascalia. reply: uid del messaggio a cui si risponde.
  async send(chatId, text, { name, bytes, reply } = {}) {
    const uid = crypto.randomUUID();
    const payload = { text, reply };
    let file;
    if (bytes) {
      const type = detectType(bytes);
      if (!type) throw problem('Formato non supportato. Puoi inviare JPEG, PNG, GIF, WebP, MP4, WebM, MP3, M4A, OGG e WAV.', 415);
      await this.rekey(chatId); // se la chat non può essere cifrata, si ferma prima di caricare
      const upload = await this.upload(chatId, bytes);
      file = upload.file;
      payload.media = { name: name.slice(0, 200), type, key: upload.key };
    }
    return this.withKey(chatId, async (key, epoch) => {
      const ciphertext = await sealJson(key, payload, messageContext(chatId, epoch, this.me.id, uid));
      return this.decrypt(await this.api(`/conversations/${chatId}/messages`, { method: 'POST', body: { uid, epoch, ciphertext, file } }));
    });
  }

  async edit(view, text) {
    const chat = this.find(view.chatId);
    this.requireKnownKey(chat, view.epoch);
    const ciphertext = await sealJson(await this.chatKey(chat, view.epoch), { text, rev: view.revision + 1, reply: view.reply },
      messageContext(chat.id, view.epoch, this.me.id, view.uid));
    return this.decrypt(await this.api(`/messages/${view.id}`, { method: 'PATCH', body: { epoch: view.epoch, ciphertext } }));
  }
  remove(view) {
    return this.api(`/messages/${view.id}`, { method: 'DELETE' });
  }

  // scope: 'me' (riparto da zero, gli altri conservano i messaggi) oppure 'all'.
  async clear(chatId, scope) {
    const { isGroup, named, title } = this.find(chatId);
    await this.api(`/conversations/${chatId}?scope=${scope}`, { method: 'DELETE' });
    await this.load();
    // Nei gruppi si resta membri: serve subito la nuova chiave, con il nome che ora conosciamo.
    if (isGroup && scope === 'me') await this.rekey(chatId, named ? title : undefined);
  }

  // Il nome del gruppo è cifrato: un amministratore lo rende leggibile a chi ha solo la chiave più recente.
  async repairNames() {
    for (const chat of this.chats) {
      if (chat.isAdmin && chat.named && !chat.rekeyNeeded && chat.nameEpoch < chat.epoch) await this.rename(chat.id, chat.title);
    }
  }

  /* ---------- Gruppi ---------- */

  async createGroup(name, members) {
    const { id } = await this.api('/conversations', { method: 'POST', body: { members } });
    await this.load();
    await this.rekey(id, name);
    return id;
  }
  async addMembers(chatId, members) {
    await this.api(`/conversations/${chatId}/members`, { method: 'POST', body: { members } });
    await this.load();
    await this.rekey(chatId);
  }
  async removeMember(chatId, userId) {
    await this.api(`/conversations/${chatId}/members/${userId}`, { method: 'DELETE' });
    await this.load();
    if (userId !== this.me.id) await this.rekey(chatId);
  }
  async rename(chatId, name) {
    await this.withKey(chatId, async (key, epoch) => this.api(`/conversations/${chatId}`, {
      method: 'PATCH', body: { epoch, name: await sealJson(key, name, nameContext(chatId, epoch)) } }));
    await this.load();
  }

  /* ---------- Messaggi importati e vecchi messaggi in chiaro ---------- */

  sealImported(chatId, uid, payload) {
    return this.personal.then((key) => sealJson(key, payload, importedContext(chatId, uid)));
  }

  // Cifra i propri messaggi inviati prima dell'attivazione della cifratura. Restituisce quanti ne ha cifrati.
  async convertLegacy() {
    const blocked = new Set();
    let done = 0;
    for (let after = 0; ;) {
      const list = await this.api(`/legacy${after ? `?after=${after}` : ''}`);
      if (!list.length) return done;
      for (const m of list) {
        after = m.id;
        const chat = this.chats.find((c) => c.id === m.conversationId);
        if (!chat || (blocked.has(chat.id) && !m.imported)) continue;
        const view = await this.decrypt(m, chat);
        try {
          if (!m.imported) await this.rekey(chat.id);
          const payload = { text: view.text };
          const body = {};
          if (view.media) {
            const bytes = await this.download(view).catch((err) => { if (err.status === 404) return null; throw err; });
            if (bytes) {
              const upload = await this.upload(chat.id, bytes);
              body.file = upload.file;
              payload.media = { name: view.media.name, type: view.media.type, key: upload.key };
            } else {
              body.fileMissing = true;
              payload.text ||= `[File non disponibile: ${view.media.name}]`;
            }
          }
          const post = () => this.api(`/legacy/${m.id}`, { method: 'POST', body });
          if (m.imported) {
            body.ciphertext = await this.sealImported(chat.id, m.uid, { ...payload, mine: view.mine, from: view.from });
            await post();
          } else {
            await this.withKey(chat.id, async (key, epoch) => {
              body.epoch = epoch;
              body.ciphertext = await sealJson(key, payload, messageContext(chat.id, epoch, this.me.id, m.uid));
              return post();
            });
          }
          done++;
        } catch (err) {
          if (err.status !== 424) throw err;
          blocked.add(chat.id); // l'altro utente non ha ancora le chiavi: si riproverà
        }
      }
    }
  }
}
