// Esportazione e importazione: avvengono nel browser, l'unico posto in cui i messaggi sono leggibili.
import { createZip, openZip } from './zip.js';
import { detectType, shortName, EXTENSIONS } from './media.js';

const MANIFEST = 'chiacchiere.json';
const MAX_MANIFEST = 50_000_000;
const MAX_MESSAGES = 50_000;
const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

async function* exportEntries(session, chats, progress) {
  const exported = [];
  let files = 0;
  let total = 0;
  for (const [index, chat] of chats.entries()) {
    let all = [];
    for (let more = true; more;) {
      const page = await session.messages(chat.id, { limit: 500, before: all[0]?.id });
      all = [...page.messages, ...all];
      more = page.more;
    }
    const messages = [];
    const lines = [];
    for (const m of all) {
      if (m.error) continue; // non decifrabile
      progress?.(++total);
      const message = { uid: m.uid, mine: m.mine, from: m.from, body: m.text, createdAt: m.createdAt, edited: m.edited || undefined, reply: m.reply };
      let content = m.text;
      if (m.media) {
        message.media = { name: m.media.name };
        const data = await session.download(m).catch((err) => { if (err.status === 404) return null; throw err; });
        if (data) {
          message.media.file = `media/${String(++files).padStart(5, '0')}.${EXTENSIONS[detectType(data, m.media.name)] || 'bin'}`;
          yield { name: message.media.file, data };
        }
        content = `[${message.media.file || 'file non disponibile'}] ${m.media.name}${m.text ? ` - ${m.text}` : ''}`;
      }
      const quoted = m.reply && all.find((x) => x.uid === m.reply && !x.error);
      if (m.reply) content = `(risponde a ${quoted ? `${quoted.from}: "${(quoted.text || quoted.media?.name || '').slice(0, 60)}"` : 'un messaggio non disponibile'}) ${content}`;
      messages.push(message);
      lines.push(`[${m.createdAt.slice(0, 16).replace('T', ' ')} UTC] ${m.from}: ${content}`);
    }
    exported.push({ kind: chat.isGroup ? 'group' : 'direct', name: chat.title, messages });
    const safeName = chat.title.replace(/[^\p{L}\p{N} _-]/gu, '_');
    yield { name: `leggibili/${index + 1} - ${safeName}.txt`, data: new TextEncoder().encode(lines.join('\r\n') + '\r\n') };
  }
  const manifest = new TextEncoder().encode(JSON.stringify({
    format: 'chiacchiere', version: 2, exportedAt: new Date(), user: session.me.nickname, chats: exported,
  }));
  if (manifest.length > MAX_MANIFEST) throw new Error('Troppi dati per un solo file: esporta le chat una alla volta.');
  yield { name: MANIFEST, data: manifest };
}
export const exportChats = (session, chats, progress) => createZip(exportEntries(session, chats, progress));

/* ---------- Importazione ---------- */

const invalid = () => new Error("Il file non è un'esportazione valida di Chiacchiere.");
const clean = (value) => (typeof value === 'string' ? value.replaceAll('\0', '').trim() : '');

function readMessage(raw, contact, user) {
  const created = new Date(typeof raw?.createdAt === 'string' ? raw.createdAt : NaN).getTime();
  const body = clean(raw?.body);
  if (!UUID.test(raw?.uid) || typeof raw.mine !== 'boolean' || !(created > 0) || body.length > 4000) throw invalid();
  return {
    uid: raw.uid, mine: raw.mine, edited: raw.edited === true, body, createdAt: new Date(created).toISOString(),
    reply: UUID.test(raw.reply) ? raw.reply : undefined,
    from: clean(raw.from).slice(0, 60) || (raw.mine ? user : contact),
    media: raw.media && typeof raw.media === 'object'
      ? { name: shortName(clean(raw.media.name)) || 'file', file: clean(raw.media.file) } : null,
  };
}
async function readManifest(zip) {
  const data = await zip.read(MANIFEST, MAX_MANIFEST);
  let manifest;
  try { manifest = JSON.parse(new TextDecoder().decode(data)); } catch { throw invalid(); }
  if (manifest?.format !== 'chiacchiere' || ![1, 2].includes(manifest.version) || !Array.isArray(manifest.chats)) throw invalid();
  const user = clean(manifest.user) || 'Io';
  const chats = manifest.chats.map((chat) => {
    const name = clean(chat?.name ?? chat?.contact); // "contact" nella versione 1, senza gruppi
    if (!name || !Array.isArray(chat.messages)) throw invalid();
    return { isGroup: chat.kind === 'group', name, messages: chat.messages.map((m) => readMessage(m, name, user)) };
  });
  if (chats.reduce((n, c) => n + c.messages.length, 0) > MAX_MESSAGES) throw new Error(`Il file contiene più di ${MAX_MESSAGES} messaggi.`);
  return chats;
}
const matches = (chat, source) => chat.isGroup === source.isGroup && chat.title.toLowerCase() === source.name.toLowerCase();

async function importInto(session, zip, chat, messages, progress) {
  const unique = [...new Map(messages.map((m) => [m.uid, m])).values()];
  const known = new Set();
  for (let i = 0; i < unique.length; i += 1000) {
    const uids = unique.slice(i, i + 1000).map((m) => m.uid);
    for (const uid of await session.api(`/conversations/${chat.id}/known`, { method: 'POST', body: { uids } })) known.add(uid);
  }
  const fresh = unique.filter((m) => !known.has(m.uid) && (m.body || m.media));
  let imported = 0;
  let batch = [];
  const flush = async () => {
    if (!batch.length) return;
    await session.api(`/conversations/${chat.id}/imported`, { method: 'POST', body: { messages: batch } });
    imported += batch.length;
    progress?.(imported);
    batch = [];
  };
  for (const m of fresh) {
    const payload = { text: m.body, mine: m.mine, from: m.from, edited: m.edited, reply: m.reply };
    let file;
    if (m.media && zip.has(m.media.file)) {
      const data = await zip.read(m.media.file, session.me.maxUploadMb * 1024 * 1024);
      const type = detectType(data, m.media.name);
      if (!type) throw new Error('Il file contiene un allegato di formato non supportato.');
      const upload = await session.upload(chat.id, data);
      file = upload.file;
      payload.media = { name: m.media.name, type, key: upload.key };
    } else if (m.media) payload.text ||= `[File non disponibile: ${m.media.name}]`;
    batch.push({ uid: m.uid, createdAt: m.createdAt, file, ciphertext: await session.sealImported(chat.id, m.uid, payload) });
    if (batch.length >= 100) await flush();
  }
  await flush();
  return { imported, skipped: unique.length - fresh.length };
}

// target: una sola chat. Senza target abbina tutte le chat del file per nome.
export async function importChats(session, blob, { target, confirmName, progress } = {}) {
  const zip = await openZip(blob);
  const sources = await readManifest(zip);
  const jobs = [];
  const missing = [];
  if (target) {
    let source = sources.find((s) => matches(target, s));
    if (!source && sources.length === 1) {
      if (!await confirmName?.(sources[0].name)) return null;
      [source] = sources;
    }
    if (!source) throw new Error(`Il file non contiene la chat "${target.title}".`);
    jobs.push([target, source.messages]);
  } else {
    for (const source of sources) {
      const chat = session.chats.find((c) => matches(c, source));
      if (chat) jobs.push([chat, source.messages]);
      else if (source.messages.length) missing.push(source.name);
    }
  }
  const result = { imported: 0, skipped: 0, missing };
  for (const [chat, messages] of jobs) {
    const base = result.imported;
    const { imported, skipped } = await importInto(session, zip, chat, messages, (n) => progress?.(base + n));
    result.imported += imported;
    result.skipped += skipped;
  }
  return result;
}
export function importSummary({ imported, skipped, missing }) {
  const parts = [`Messaggi importati: ${imported}.`];
  if (skipped) parts.push(`Già presenti: ${skipped}.`);
  if (missing.length) parts.push(`Chat non trovate tra le tue: ${missing.join(', ')}.`);
  return parts.join(' ');
}
