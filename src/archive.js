// Esportazione e importazione delle chat.
import fs from 'node:fs/promises';
import path from 'node:path';
import { createZip, ZipError } from './zip.js';
import { query, transaction } from './db.js';
import { MEDIA_DIR, detectType, saveMedia, deleteMedia } from './media.js';

const MANIFEST = 'chiacchiere.json';
const MAX_MANIFEST = 50_000_000;
const MAX_MESSAGES = 200_000;
const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const EXTENSIONS = {
  'image/jpeg': 'jpg', 'image/png': 'png', 'image/gif': 'gif', 'image/webp': 'webp', 'video/mp4': 'mp4',
  'video/webm': 'webm', 'audio/mpeg': 'mp3', 'audio/mp4': 'm4a', 'audio/ogg': 'ogg', 'audio/wav': 'wav',
};

// $1 = utente, $2 = amico. owner_id è valorizzato solo nei messaggi importati, visibili al solo proprietario.
const VISIBLE = `least(sender_id, recipient_id) = least($1::int, $2::int)
  AND greatest(sender_id, recipient_id) = greatest($1::int, $2::int)
  AND (owner_id IS NULL OR owner_id = $1)`;

export async function exportSize(userId, friendIds) {
  const [row] = await query(
    `SELECT coalesce(sum(media_size), 0)::float8 AS media, coalesce(sum(octet_length(body) + 200), 0)::float8 AS text
     FROM messages WHERE $1 IN (sender_id, recipient_id) AND (owner_id IS NULL OR owner_id = $1)
       AND CASE WHEN sender_id = $1 THEN recipient_id ELSE sender_id END = ANY($2::int[])`, [userId, friendIds]);
  return { ...row, tooBig: row.text > MAX_MANIFEST };
}

async function* exportEntries(user, friends) {
  const chats = [];
  let files = 0;
  for (const [index, friend] of friends.entries()) {
    const rows = await query(
      `SELECT uid, sender_id, body, media_key, media_name, media_type, created_at, read_at
       FROM messages WHERE ${VISIBLE} ORDER BY created_at, id`, [user.id, friend.id]);
    const messages = [];
    const lines = [];
    for (const row of rows) {
      const message = { uid: row.uid, mine: row.sender_id === user.id, body: row.body, createdAt: row.created_at, readAt: row.read_at };
      if (row.media_key) {
        message.media = { name: row.media_name };
        const data = await fs.readFile(path.join(MEDIA_DIR, row.media_key)).catch(() => null);
        if (data) {
          message.media.file = `media/${String(++files).padStart(5, '0')}.${EXTENSIONS[row.media_type] || 'bin'}`;
          yield { name: message.media.file, data };
        }
      }
      messages.push(message);
      const content = message.media ? `[${message.media.file || 'file non disponibile'}] ${row.media_name}` : row.body;
      lines.push(`[${row.created_at.toISOString().slice(0, 16).replace('T', ' ')} UTC] ${message.mine ? user.nickname : friend.nickname}: ${content}`);
    }
    chats.push({ contact: friend.nickname, messages });
    const safeName = friend.nickname.replace(/[^\p{L}\p{N} _-]/gu, '_');
    yield { name: `leggibili/${index + 1} - ${safeName}.txt`, data: Buffer.from(lines.join('\r\n') + '\r\n') };
  }
  const manifest = Buffer.from(JSON.stringify({
    format: 'chiacchiere', version: 1, exportedAt: new Date(), user: user.nickname, chats,
  }));
  if (manifest.length > MAX_MANIFEST) throw new ZipError('Esportazione troppo grande.');
  yield { name: MANIFEST, data: manifest };
}
export const exportZip = (user, friends) => createZip(exportEntries(user, friends));

/* ---------- Importazione ---------- */

const invalid = () => new ZipError("Il file non è un'esportazione valida di Chiacchiere.");
const clean = (value) => (typeof value === 'string' ? value.replaceAll('\0', '').trim() : '');

export async function readManifest(zip) {
  const data = await zip.read(MANIFEST, MAX_MANIFEST);
  let manifest;
  try { manifest = JSON.parse(data); } catch { throw invalid(); }
  if (manifest?.format !== 'chiacchiere' || manifest.version !== 1 || !Array.isArray(manifest.chats)) throw invalid();
  let total = 0;
  return manifest.chats.map((chat) => {
    if (typeof chat?.contact !== 'string' || !Array.isArray(chat.messages)) throw invalid();
    total += chat.messages.length;
    if (total > MAX_MESSAGES) throw new ZipError('Il file contiene troppi messaggi.');
    return { contact: chat.contact.slice(0, 100), messages: chat.messages };
  });
}

function readMessage(raw) {
  const created = new Date(typeof raw?.createdAt === 'string' ? raw.createdAt : NaN).getTime();
  if (!UUID.test(raw?.uid) || typeof raw.mine !== 'boolean' || !(created > 0)) throw invalid();
  const body = clean(raw.body);
  if (body.length > 4000) throw invalid();
  const media = raw.media && typeof raw.media === 'object'
    ? { name: clean(raw.media.name).slice(0, 200) || 'file', file: clean(raw.media.file) } : null;
  return { uid: raw.uid, mine: raw.mine, body, media, created_at: new Date(Math.min(created, Date.now())).toISOString() };
}

// targets: [{ friendId, messages }]. Tutto o niente: se qualcosa fallisce non resta nulla.
export async function importChats({ zip, userId, targets, spaceLeft, maxFileBytes }) {
  const saved = [];
  let imported = 0;
  let skipped = 0;
  const use = (bytes) => {
    spaceLeft -= bytes;
    if (spaceLeft < 0) throw new ZipError('Spazio insufficiente: hai raggiunto il limite del tuo account.');
  };
  try {
    await transaction(async (q) => {
      for (const { friendId, messages } of targets) {
        const seen = new Set((await q(`SELECT uid FROM messages WHERE ${VISIBLE}`, [userId, friendId])).map((r) => r.uid));
        let batch = [];
        const flush = async () => {
          if (batch.length) {
            await q(
              `INSERT INTO messages (uid, owner_id, sender_id, recipient_id, body, media_key, media_name, media_type, media_size, created_at, read_at)
               SELECT uid, $1::int, CASE WHEN mine THEN $1::int ELSE $2::int END, CASE WHEN mine THEN $2::int ELSE $1::int END,
                 body, media_key, media_name, media_type, coalesce(media_size, 0), created_at, now()
               FROM jsonb_to_recordset($3::jsonb) AS x(uid uuid, mine boolean, body text, media_key text,
                 media_name text, media_type text, media_size bigint, created_at timestamptz)`,
              [userId, friendId, JSON.stringify(batch)]);
          }
          batch = [];
        };
        for (const raw of messages) {
          const { media, ...row } = readMessage(raw);
          if (seen.has(row.uid)) { skipped++; continue; }
          seen.add(row.uid);
          if (media) {
            const size = media.file ? zip.sizeOf(media.file) : undefined;
            if (size === undefined) {
              row.body ||= `[File non disponibile: ${media.name}]`;
            } else {
              use(size); // prima di leggere e scrivere il file
              const data = await zip.read(media.file, maxFileBytes);
              const type = detectType(data);
              if (!type) throw new ZipError('Il file contiene un allegato di formato non supportato.');
              const key = await saveMedia(data);
              saved.push(key);
              Object.assign(row, { media_key: key, media_name: media.name, media_type: type, media_size: size });
            }
          }
          if (!row.body && !row.media_key) continue;
          use(Buffer.byteLength(row.body));
          batch.push(row);
          imported++;
          if (batch.length >= 500) await flush();
        }
        await flush();
      }
    });
  } catch (err) {
    await deleteMedia(saved);
    throw err;
  }
  return { imported, skipped };
}
