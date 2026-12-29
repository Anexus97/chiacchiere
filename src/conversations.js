// Chat a due e gruppi. Il server smista messaggi, file e chiavi già cifrati, senza poterli leggere.
import express from 'express';
import { query, transaction } from './db.js';
import { MEDIA_DIR, saveMedia, deleteMedia } from './media.js';
import { fail, text, id, base64, uuid, limitByUser, notify } from './http.js';
import { pushSoon, takeTest } from './push.js';

export const MAX_UPLOAD_MB = Number(process.env.MAX_UPLOAD_MB || 25);
export const MAX_STORAGE_MB = Number(process.env.MAX_STORAGE_MB || 1000);
const MAX_MEMBERS = 50;
const MAX_UPLOADS = 10; // caricamenti simultanei in totale
const MAX_USER_UPLOADS = 2; // caricamenti simultanei per utente
const CIPHERTEXT = [40, 40000];
const ENCRYPTION_OVERHEAD = 28; // byte aggiunti dalla cifratura a ogni file

export const router = express.Router();
const limitMessages = limitByUser(120, 1);
const limitFiles = limitByUser(1200, 60);
const limitGroups = limitByUser(120, 60);
const limitArchive = limitByUser(600, 60);

/* ---------- Accesso ---------- */

const ARE_FRIENDS = (a, b) => `EXISTS (SELECT 1 FROM friendships f WHERE f.accepted
  AND least(f.requester_id, f.addressee_id) = least(${a}, ${b})
  AND greatest(f.requester_id, f.addressee_id) = greatest(${a}, ${b}))`;
// Una chat a due è accessibile solo finché dura l'amicizia.
const ACCESS = `(c.user_a IS NULL OR ${ARE_FRIENDS('c.user_a', 'c.user_b')})`;
// Messaggi che un membro (alias "me") può vedere: da quando ha la chiave, più quelli importati da lui.
const VISIBLE = `m.conversation_id = me.conversation_id
  AND (m.owner_id = me.user_id OR (m.owner_id IS NULL AND m.epoch >= me.joined_epoch AND m.id > me.cleared_id))`;
const MESSAGE = `m.id, m.uid, m.conversation_id AS "conversationId", m.sender_id AS "senderId", m.epoch, m.ciphertext,
  m.media_key IS NOT NULL AS "hasFile", m.media_size::float8 AS "fileSize", m.created_at AS "createdAt",
  m.edited_at AS "editedAt", m.owner_id IS NOT NULL AS imported,
  CASE WHEN m.ciphertext IS NULL THEN json_build_object('body', m.body, 'mediaName', m.media_name, 'mediaType', m.media_type) END AS legacy`;

async function membership(q, conversationId, userId, lock = '') {
  const [row] = await q(
    `SELECT c.id, c.user_a IS NULL AS "isGroup", c.epoch, c.rekey_needed AS "rekeyNeeded", me.is_admin AS "isAdmin"
     FROM conversations c JOIN conversation_members me ON me.conversation_id = c.id
     WHERE c.id = $1 AND me.user_id = $2 AND ${ACCESS} ${lock}`, [conversationId, userId]);
  if (!row) fail(403, 'Non fai parte di questa chat.');
  return row;
}
router.param('id', async (req, res, next, value) => {
  req.chat = await membership(query, id(value), req.user.id);
  next();
});
function groupOnly(req, res, next) {
  if (!req.chat.isGroup) fail(400, 'Operazione possibile solo nei gruppi.');
  next();
}
function groupAdmin(req, res, next) {
  if (!req.chat.isGroup || !req.chat.isAdmin) fail(403, "Solo un amministratore del gruppo può farlo.");
  next();
}
const memberIds = async (q, conversationId) =>
  (await q('SELECT user_id FROM conversation_members WHERE conversation_id = $1', [conversationId])).map((r) => r.user_id);

/* ---------- Operazioni usate anche dal resto del server ---------- */

export async function ensureDirect(q, a, b) {
  const [row] = await q(
    `INSERT INTO conversations (user_a, user_b) VALUES (least($1::int, $2::int), greatest($1::int, $2::int))
     ON CONFLICT DO NOTHING RETURNING id`, [a, b]);
  if (row) await q('INSERT INTO conversation_members (conversation_id, user_id) VALUES ($1, $2), ($1, $3)', [row.id, a, b]);
}

// Toglie un membro. Restituisce i file da eliminare e chi avvisare.
async function removeMember(q, conversationId, userId) {
  await q('SELECT 1 FROM conversations WHERE id = $1 FOR UPDATE', [conversationId]);
  const removed = await q('DELETE FROM conversation_members WHERE conversation_id = $1 AND user_id = $2 RETURNING user_id',
    [conversationId, userId]);
  if (!removed.length) fail(404, 'Utente non presente nel gruppo.');
  await q('DELETE FROM conversation_keys WHERE conversation_id = $1 AND user_id = $2', [conversationId, userId]);
  const files = await q('DELETE FROM messages WHERE conversation_id = $1 AND owner_id = $2 RETURNING media_key', [conversationId, userId]);
  const left = await memberIds(q, conversationId);
  if (!left.length) {
    files.push(...await q('SELECT media_key FROM messages WHERE conversation_id = $1', [conversationId]));
    await q('DELETE FROM conversations WHERE id = $1', [conversationId]);
  } else {
    // Chi esce conosce la chiave attuale: i prossimi messaggi ne useranno una nuova.
    await q('UPDATE conversations SET rekey_needed = true WHERE id = $1', [conversationId]);
    await q(
      `UPDATE conversation_members SET is_admin = true WHERE conversation_id = $1
         AND NOT EXISTS (SELECT 1 FROM conversation_members WHERE conversation_id = $1 AND is_admin)
         AND user_id = (SELECT user_id FROM conversation_members WHERE conversation_id = $1 ORDER BY joined_at, user_id LIMIT 1)`,
      [conversationId]);
  }
  return { files: files.map((f) => f.media_key).filter(Boolean), left };
}

// Prima di eliminare un utente: esce dai gruppi e cancella le sue chat a due e i suoi messaggi.
export async function removeUserData(q, userId) {
  const files = [];
  const contacts = new Set();
  const groups = await q(
    `SELECT c.id FROM conversations c JOIN conversation_members m ON m.conversation_id = c.id
     WHERE m.user_id = $1 AND c.user_a IS NULL ORDER BY c.id`, [userId]);
  for (const { id: conversationId } of groups) {
    const result = await removeMember(q, conversationId, userId);
    files.push(...result.files);
    for (const other of result.left) contacts.add(other);
  }
  const rows = await q(
    `DELETE FROM messages WHERE sender_id = $1 OR owner_id = $1
       OR conversation_id IN (SELECT id FROM conversations WHERE $1 IN (user_a, user_b)) RETURNING media_key`, [userId]);
  const uploads = await q('DELETE FROM uploads WHERE user_id = $1 RETURNING key', [userId]);
  files.push(...rows.map((r) => r.media_key).filter(Boolean), ...uploads.map((u) => u.key));
  return { files, contacts: [...contacts] };
}

// Nuova identità senza la vecchia chiave privata: ciò che era cifrato per quella precedente è perso.
export async function resetUserKeys(q, userId) {
  await q('DELETE FROM conversation_keys WHERE user_id = $1', [userId]);
  await q(
    `UPDATE conversation_members m SET joined_epoch = c.epoch + 1 FROM conversations c
     WHERE c.id = m.conversation_id AND m.user_id = $1`, [userId]);
  await q(
    `UPDATE conversations SET rekey_needed = true
     WHERE id IN (SELECT conversation_id FROM conversation_members WHERE user_id = $1)`, [userId]);
  const rows = await q('DELETE FROM messages WHERE owner_id = $1 AND ciphertext IS NOT NULL RETURNING media_key', [userId]);
  return rows.map((r) => r.media_key).filter(Boolean);
}
export const contactsOf = async (userId) => (await query(
  `SELECT DISTINCT o.user_id FROM conversation_members me JOIN conversation_members o USING (conversation_id)
   WHERE me.user_id = $1`, [userId])).map((r) => r.user_id);

export async function deleteStaleUploads() {
  const rows = await query("DELETE FROM uploads WHERE created_at < now() - interval '1 day' RETURNING key");
  await deleteMedia(rows.map((r) => r.key));
}

/* ---------- Elenco ---------- */

router.get('/conversations', async (req, res) => {
  const me = req.user.id;
  const chats = await query(
    `SELECT c.id, c.user_a IS NULL AS "isGroup", c.epoch, c.rekey_needed AS "rekeyNeeded", c.name, c.name_epoch AS "nameEpoch",
       me.is_admin AS "isAdmin", me.joined_epoch AS "joinedEpoch", c.created_at AS "createdAt",
       (SELECT row_to_json(x) FROM (SELECT ${MESSAGE} FROM messages m WHERE ${VISIBLE}
          ORDER BY m.created_at DESC, m.id DESC LIMIT 1) x) AS last,
       (SELECT count(*)::int FROM messages m WHERE ${VISIBLE} AND m.owner_id IS NULL
          AND m.id > me.last_read_id AND m.sender_id <> me.user_id) AS unread
     FROM conversations c JOIN conversation_members me ON me.conversation_id = c.id
     WHERE me.user_id = $1 AND ${ACCESS}`, [me]);
  const ids = chats.map((c) => c.id);
  const members = await query(
    `SELECT m.conversation_id, u.id, u.nickname, u.public_key AS "publicKey", m.is_admin AS "isAdmin",
       CASE WHEN m.user_id = $2 THEN m.last_read_id ELSE m.shared_read_id END AS "lastRead"
     FROM conversation_members m JOIN users u ON u.id = m.user_id
     WHERE m.conversation_id = ANY($1::int[]) ORDER BY lower(u.nickname)`, [ids, me]);
  const keys = await query(
    `SELECT conversation_id, epoch, wrapped, sender_id AS "senderId", sender_key AS "senderKey"
     FROM conversation_keys WHERE user_id = $1 AND conversation_id = ANY($2::int[])`, [me, ids]);
  const byChat = new Map(chats.map((c) => [c.id, Object.assign(c, { members: [], keys: [] })]));
  for (const { conversation_id: chat, ...member } of members) byChat.get(chat).members.push(member);
  for (const { conversation_id: chat, ...key } of keys) byChat.get(chat).keys.push(key);
  res.json(chats);
});

// Riassunto per le notifiche push: messaggi da leggere, in quali chat, e richieste di amicizia non ancora viste.
export async function unread(userId) {
  const rows = await query(
    `SELECT c.id, count(*)::int AS n FROM conversation_members me
     JOIN conversations c ON c.id = me.conversation_id JOIN messages m ON ${VISIBLE}
     WHERE me.user_id = $1 AND ${ACCESS} AND m.owner_id IS NULL AND m.id > me.last_read_id AND m.sender_id <> $1
     GROUP BY c.id`, [userId]);
  const [{ requests }] = await query(
    'SELECT count(*)::int AS requests FROM friendships WHERE addressee_id = $1 AND NOT accepted AND NOT seen', [userId]);
  return { count: rows.reduce((sum, r) => sum + r.n, 0), chats: rows.map((r) => r.id), requests };
}
// Che cosa mostrare nelle notifiche. I messaggi sono cifrati: li decifra il dispositivo.
// fresh: appena arrivato, da annunciare anche se il dispositivo non ricorda che cosa ha già mostrato.
router.get('/push/unread', async (req, res) => {
  const [summary, messages, from] = await Promise.all([
    unread(req.user.id),
    query(
      `SELECT ${MESSAGE}, m.created_at > now() - interval '2 minutes' AS fresh FROM conversation_members me
       JOIN conversations c ON c.id = me.conversation_id JOIN messages m ON ${VISIBLE}
       WHERE me.user_id = $1 AND ${ACCESS} AND m.owner_id IS NULL AND m.id > me.last_read_id AND m.sender_id <> $1
       ORDER BY m.id DESC LIMIT 20`, [req.user.id]),
    query(
      `SELECT f.id, u.nickname, f.created_at > now() - interval '2 minutes' AS fresh
       FROM friendships f JOIN users u ON u.id = f.requester_id
       WHERE f.addressee_id = $1 AND NOT f.accepted AND NOT f.seen ORDER BY f.id DESC LIMIT 20`, [req.user.id]),
  ]);
  res.json({
    ...summary, messages, from, me: { id: req.user.id, publicKey: req.user.public_key },
    ...(takeTest(req.user.session) && { test: true }),
  });
});

/* ---------- Gruppi ---------- */

async function addMembers(q, conversationId, adderId, userIds) {
  if (!userIds.length) return;
  const allowed = await q(
    `SELECT u.id, u.public_key IS NOT NULL AS ready, u.nickname FROM users u
     WHERE u.id = ANY($2::int[]) AND ${ARE_FRIENDS('u.id', '$1::int')}`, [adderId, userIds]);
  if (allowed.length !== userIds.length) fail(403, 'Puoi aggiungere solo i tuoi amici.');
  const notReady = allowed.filter((u) => !u.ready).map((u) => u.nickname);
  if (notReady.length) fail(409, `Deve prima accedere alla nuova versione dell'app: ${notReady.join(', ')}.`);
  await q(
    `INSERT INTO conversation_members (conversation_id, user_id, joined_epoch, last_read_id, shared_read_id)
     SELECT c.id, u, c.epoch + 1, x.id, x.id
     FROM conversations c, unnest($2::int[]) u, (SELECT coalesce(max(id), 0) AS id FROM messages WHERE conversation_id = $1) x WHERE c.id = $1 ON CONFLICT DO NOTHING`, [conversationId, userIds]);
  if ((await memberIds(q, conversationId)).length > MAX_MEMBERS) fail(400, `Un gruppo può avere al massimo ${MAX_MEMBERS} membri.`);
  await q('UPDATE conversations SET rekey_needed = true WHERE id = $1', [conversationId]);
}
function userList(value) {
  if (!Array.isArray(value) || value.length > MAX_MEMBERS) fail(400, 'Elenco dei membri non valido.');
  return [...new Set(value.map(id))];
}

router.post('/conversations', limitGroups, async (req, res) => {
  const users = userList(req.body?.members).filter((u) => u !== req.user.id);
  if (!users.length) fail(400, 'Scegli almeno un amico.');
  if (!req.user.public_key) fail(409, 'Accedi di nuovo per attivare la cifratura.');
  const conversationId = await transaction(async (q) => {
    const [chat] = await q('INSERT INTO conversations DEFAULT VALUES RETURNING id');
    await q('INSERT INTO conversation_members (conversation_id, user_id, is_admin) VALUES ($1, $2, true)', [chat.id, req.user.id]);
    await addMembers(q, chat.id, req.user.id, users);
    return chat.id;
  });
  res.status(201).json({ id: conversationId }); // gli altri vengono avvisati quando arriva la chiave
});

router.post('/conversations/:id/members', limitGroups, groupAdmin, async (req, res) => {
  const users = userList(req.body?.members);
  await transaction(async (q) => {
    await membership(q, req.chat.id, req.user.id, 'FOR UPDATE OF c');
    await addMembers(q, req.chat.id, req.user.id, users);
  });
  notify(await memberIds(query, req.chat.id), 'conversations');
  res.json({ ok: true });
});

router.delete('/conversations/:id/members/:user', limitGroups, groupOnly, async (req, res) => {
  const userId = id(req.params.user);
  if (userId !== req.user.id && !req.chat.isAdmin) fail(403, 'Solo un amministratore del gruppo può farlo.');
  const { files, left } = await transaction((q) => removeMember(q, req.chat.id, userId));
  await deleteMedia(files);
  notify([...left, userId], 'conversations');
  res.json({ ok: true });
});

router.patch('/conversations/:id', limitGroups, groupAdmin, async (req, res) => {
  const rows = await query(
    `UPDATE conversations SET name = $2, name_epoch = epoch WHERE id = $1 AND epoch = $3 AND NOT rekey_needed RETURNING id`,
    [req.chat.id, base64(req.body?.name, 40, 1000), id(req.body?.epoch)]);
  if (!rows.length) fail(409, 'La chiave del gruppo è cambiata, riprova.');
  notify(await memberIds(query, req.chat.id), 'conversations');
  res.json({ ok: true });
});

/* ---------- Eliminazione di una chat ---------- */

// Solo per me: via i miei messaggi importati e le mie chiavi. I messaggi condivisi si cancellano
// davvero appena non resta nessuno che possa vederli.
async function clearForUser(q, conversationId, userId) {
  const files = await q('DELETE FROM messages WHERE conversation_id = $1 AND owner_id = $2 RETURNING media_key', [conversationId, userId]);
  await q('DELETE FROM conversation_keys WHERE conversation_id = $1 AND user_id = $2', [conversationId, userId]);
  await q(
    `UPDATE conversation_members m SET joined_epoch = c.epoch + 1,
       cleared_id = coalesce((SELECT max(id) FROM messages WHERE conversation_id = c.id), m.cleared_id)
     FROM conversations c WHERE c.id = m.conversation_id AND c.id = $1 AND m.user_id = $2`, [conversationId, userId]);
  await q('UPDATE conversations SET rekey_needed = true WHERE id = $1', [conversationId]);
  files.push(...await q(
    `DELETE FROM messages m WHERE m.conversation_id = $1 AND m.owner_id IS NULL AND NOT EXISTS (
       SELECT 1 FROM conversation_members me WHERE ${VISIBLE}) RETURNING media_key`, [conversationId]));
  return files;
}
// Per tutti: un gruppo sparisce; una chat a due resta vuota, pronta se gli amici riprendono a scriversi.
async function deleteForAll(q, chat) {
  const files = await q('DELETE FROM messages WHERE conversation_id = $1 RETURNING media_key', [chat.id]);
  if (chat.isGroup) await q('DELETE FROM conversations WHERE id = $1', [chat.id]);
  else {
    await q('DELETE FROM conversation_keys WHERE conversation_id = $1', [chat.id]);
    await q('UPDATE conversations SET rekey_needed = true WHERE id = $1', [chat.id]);
  }
  return files;
}
router.delete('/conversations/:id', limitGroups, async (req, res) => {
  const { scope } = req.query;
  if (scope !== 'me' && scope !== 'all') fail(400, 'Richiesta non valida.');
  const { files, users } = await transaction(async (q) => {
    const chat = await membership(q, req.chat.id, req.user.id, 'FOR UPDATE OF c');
    if (scope === 'me') return { files: await clearForUser(q, chat.id, req.user.id), users: [req.user.id] };
    if (chat.isGroup && !chat.isAdmin) fail(403, 'Solo un amministratore del gruppo può eliminarlo per tutti.');
    const users = await memberIds(q, chat.id);
    return { files: await deleteForAll(q, chat), users };
  });
  await deleteMedia(files.map((f) => f.media_key).filter(Boolean));
  notify(users, 'cleared', { conversationId: req.chat.id });
  res.json({ ok: true });
});

// Nuova chiave della chat, generata nel browser di un membro e cifrata per ognuno degli altri.
router.post('/conversations/:id/rekey', limitArchive, async (req, res) => {
  const epoch = id(req.body?.epoch);
  const name = req.body?.name == null ? null : base64(req.body.name, 40, 1000);
  if (!Array.isArray(req.body.keys) || req.body.keys.length > MAX_MEMBERS) fail(400, 'Richiesta non valida.');
  const keys = req.body.keys.map((k) => ({ userId: id(k?.userId), publicKey: base64(k?.publicKey, 87), wrapped: base64(k?.wrapped, 80) }));
  const members = await transaction(async (q) => {
    const chat = await membership(q, req.chat.id, req.user.id, 'FOR UPDATE OF c');
    const current = await q(
      `SELECT u.id, u.public_key FROM conversation_members m JOIN users u ON u.id = m.user_id
       WHERE m.conversation_id = $1 FOR SHARE OF u`, [chat.id]);
    const given = new Map(keys.map((k) => [k.userId, k.publicKey]));
    if (!chat.rekeyNeeded || epoch !== chat.epoch + 1 || given.size !== keys.length || given.size !== current.length
      || current.some((u) => !u.public_key || given.get(u.id) !== u.public_key)) {
      fail(409, 'I membri della chat sono cambiati, riprova.');
    }
    for (const key of keys) {
      await q(
        `INSERT INTO conversation_keys (conversation_id, epoch, user_id, wrapped, sender_id, sender_key)
         VALUES ($1, $2, $3, $4, $5, (SELECT public_key FROM users WHERE id = $5))`,
        [chat.id, epoch, key.userId, key.wrapped, req.user.id]);
    }
    await q(
      `UPDATE conversations SET epoch = $2, rekey_needed = false, name = coalesce($3, name),
         name_epoch = CASE WHEN $3::text IS NULL THEN name_epoch ELSE $2 END WHERE id = $1`,
      [chat.id, epoch, chat.isGroup ? name : null]);
    return current.map((u) => u.id);
  });
  notify(members, 'conversations');
  res.json({ ok: true });
});

/* ---------- Messaggi ---------- */

router.get('/conversations/:id/messages', async (req, res) => {
  const before = req.query.before ? id(req.query.before) : null;
  // Se il messaggio di riferimento è stato eliminato, meglio un errore che un elenco incompleto.
  if (before && !(await query('SELECT 1 FROM messages WHERE id = $1 AND conversation_id = $2', [before, req.chat.id])).length) {
    fail(409, 'La chat è cambiata nel frattempo, riprova.');
  }
  const size = req.query.limit ? Math.min(id(req.query.limit), 500) : 50;
  const rows = await query(
    `SELECT ${MESSAGE} FROM conversation_members me JOIN messages m ON ${VISIBLE}
     WHERE me.conversation_id = $1 AND me.user_id = $2
       AND ($3::int IS NULL OR (m.created_at, m.id) < (SELECT b.created_at, b.id FROM messages b WHERE b.id = $3))
     ORDER BY m.created_at DESC, m.id DESC LIMIT $4`, [req.chat.id, req.user.id, before, size + 1]);
  res.json({ messages: rows.slice(0, size).reverse(), more: rows.length > size });
});

// Il messaggio a cui un altro risponde, se chi chiede può vederlo.
router.get('/conversations/:id/quoted/:uid', async (req, res) => {
  const [row] = await query(
    `SELECT ${MESSAGE} FROM conversation_members me JOIN messages m ON ${VISIBLE}
     WHERE me.conversation_id = $1 AND me.user_id = $2 AND m.uid = $3 ORDER BY m.owner_id NULLS FIRST LIMIT 1`,
    [req.chat.id, req.user.id, uuid(req.params.uid)]);
  res.json({ message: row ?? null });
});

// Collega un file caricato in precedenza dallo stesso utente. Restituisce chiave e dimensione.
async function takeUpload(q, userId, key) {
  if (key == null) return {};
  const [upload] = await q('DELETE FROM uploads WHERE key = $1 AND user_id = $2 RETURNING key, size', [uuid(key), userId]);
  if (!upload) fail(400, 'File non trovato, invialo di nuovo.');
  return upload;
}

router.post('/conversations/:id/messages', limitMessages, async (req, res) => {
  const { uid, epoch, ciphertext, file } = req.body || {};
  const values = [uuid(uid), id(epoch), base64(ciphertext, ...CIPHERTEXT)];
  const message = await transaction(async (q) => {
    const chat = await membership(q, req.chat.id, req.user.id, 'FOR SHARE OF c');
    if (chat.rekeyNeeded || chat.epoch !== values[1]) fail(409, 'La chiave della chat è cambiata, riprova.');
    const upload = await takeUpload(q, req.user.id, file);
    const [row] = await q(
      `INSERT INTO messages AS m (conversation_id, sender_id, uid, epoch, ciphertext, media_key, media_size)
       VALUES ($1, $2, $3, $4, $5, $6, $7) ON CONFLICT DO NOTHING RETURNING ${MESSAGE}`,
      [chat.id, req.user.id, ...values, upload.key ?? null, upload.size ?? 0]);
    if (!row) fail(400, 'Messaggio già inviato.');
    return row;
  });
  const members = await memberIds(query, req.chat.id);
  notify(members, 'message', message);
  pushSoon(members.filter((userId) => userId !== req.user.id), 'count', unread);
  res.status(201).json(message);
});

// Chi può vedere un messaggio condiviso: i membri che ne hanno la chiave.
const audience = async (q, conversationId, epoch, messageId) => (await q(
  'SELECT user_id FROM conversation_members WHERE conversation_id = $1 AND joined_epoch <= $2 AND cleared_id < $3',
  [conversationId, epoch, messageId])).map((r) => r.user_id);

// Modifica del testo di un proprio messaggio. Resta la chiave originale: lo leggono le stesse persone di prima.
router.patch('/messages/:message', limitMessages, async (req, res) => {
  const messageId = id(req.params.message);
  const values = [base64(req.body?.ciphertext, ...CIPHERTEXT), id(req.body.epoch)];
  const { message, users } = await transaction(async (q) => {
    const [old] = await q(
      `SELECT * FROM messages WHERE id = $1 AND sender_id = $2 AND owner_id IS NULL AND ciphertext IS NOT NULL FOR UPDATE`,
      [messageId, req.user.id]);
    if (!old) fail(404, 'Messaggio non trovato o non modificabile.');
    await membership(q, old.conversation_id, req.user.id);
    if (old.media_key) fail(400, 'Si possono modificare solo i messaggi di testo.');
    if (old.epoch !== values[1]) fail(400, 'Richiesta non valida.');
    const [row] = await q(
      `UPDATE messages AS m SET ciphertext = $2, edited_at = now() WHERE id = $1 RETURNING ${MESSAGE}`, [messageId, values[0]]);
    return { message: row, users: await audience(q, old.conversation_id, old.epoch, messageId) };
  });
  notify(users, 'edited', message);
  res.json(message);
});

// Elimina per tutti un proprio messaggio, oppure uno importato (visibile solo a chi lo elimina).
router.delete('/messages/:message', limitMessages, async (req, res) => {
  const messageId = id(req.params.message);
  const { row, users } = await transaction(async (q) => {
    const [old] = await q(
      `SELECT conversation_id FROM messages WHERE id = $1 AND (owner_id = $2 OR (owner_id IS NULL AND sender_id = $2))`,
      [messageId, req.user.id]);
    if (!old) fail(404, 'Messaggio non trovato.');
    await membership(q, old.conversation_id, req.user.id);
    const [row] = await q('DELETE FROM messages WHERE id = $1 RETURNING conversation_id, media_key, owner_id, epoch', [messageId]);
    if (!row) fail(404, 'Messaggio non trovato.');
    return { row, users: row.owner_id ? [row.owner_id] : await audience(q, row.conversation_id, row.epoch, messageId) };
  });
  if (row.media_key) await deleteMedia([row.media_key]);
  notify(users, 'deleted', { conversationId: row.conversation_id, id: messageId });
  res.json({ ok: true });
});

router.post('/conversations/:id/read', async (req, res) => {
  const rows = await query(
    `UPDATE conversation_members SET last_read_id = x.id, shared_read_id = CASE WHEN $3 THEN x.id ELSE shared_read_id END
     FROM (SELECT coalesce(max(id), 0) AS id FROM messages WHERE conversation_id = $1 AND owner_id IS NULL) x
     WHERE conversation_id = $1 AND user_id = $2 AND last_read_id < x.id RETURNING last_read_id AS id`,
    [req.chat.id, req.user.id, req.user.read_receipts]);
  if (rows.length) {
    // Senza conferme di lettura lo sanno solo gli altri dispositivi di chi ha letto.
    notify(req.user.read_receipts ? await memberIds(query, req.chat.id) : req.user.id, 'read', { conversationId: req.chat.id, userId: req.user.id, lastRead: rows[0].id });
  }
  res.json({ ok: true });
});

/* ---------- File cifrati ---------- */

const uploading = new Map(); // id utente -> caricamenti in corso
let uploadingTotal = 0;

// File inviati, file in attesa e tutto ciò che si è importato.
async function usedSpace(userId) {
  const [{ used }] = await query(
    `SELECT ((SELECT coalesce(sum(media_size + CASE WHEN owner_id IS NULL THEN 0 ELSE octet_length(coalesce(ciphertext, body)) END), 0)
              FROM messages WHERE owner_id = $1 OR (sender_id = $1 AND owner_id IS NULL))
           + (SELECT coalesce(sum(size), 0) FROM uploads WHERE user_id = $1))::float8 AS used`, [userId]);
  return used;
}
async function checkSpace(userId, bytes) {
  if (await usedSpace(userId) + bytes > MAX_STORAGE_MB * 1024 * 1024) {
    fail(413, `Hai raggiunto il limite di ${MAX_STORAGE_MB} MB.`);
  }
}
async function uploadSlot(req, res, next) {
  await checkSpace(req.user.id, Number(req.get('Content-Length') || 0));
  const mine = uploading.get(req.user.id) || 0;
  if (mine >= MAX_USER_UPLOADS || uploadingTotal >= MAX_UPLOADS) fail(429, 'Troppi caricamenti in corso, riprova tra poco.');
  uploading.set(req.user.id, mine + 1);
  uploadingTotal++;
  res.on('close', () => {
    uploadingTotal--;
    const left = uploading.get(req.user.id) - 1;
    if (left) uploading.set(req.user.id, left); else uploading.delete(req.user.id);
  });
  next();
}
router.post('/conversations/:id/files', limitFiles, uploadSlot,
  express.raw({ type: 'application/octet-stream', limit: MAX_UPLOAD_MB * 1024 * 1024 + ENCRYPTION_OVERHEAD }),
  async (req, res) => {
    if (!Buffer.isBuffer(req.body) || req.body.length <= ENCRYPTION_OVERHEAD) fail(400, 'File non valido.');
    const key = await saveMedia(req.body);
    try {
      await query('INSERT INTO uploads (key, user_id, size) VALUES ($1, $2, $3)', [key, req.user.id, req.body.length]);
    } catch (err) {
      await deleteMedia([key]);
      throw err;
    }
    res.status(201).json({ file: key });
  });

router.get('/files/:message', async (req, res) => {
  const [file] = await query(
    `SELECT m.media_key FROM conversation_members me JOIN messages m ON ${VISIBLE} JOIN conversations c ON c.id = me.conversation_id
     WHERE m.id = $1 AND me.user_id = $2 AND m.media_key IS NOT NULL AND ${ACCESS}`, [id(req.params.message), req.user.id]);
  if (!file) fail(404, 'File non trovato.');
  res.set({ 'Content-Type': 'application/octet-stream', 'Content-Disposition': 'attachment' });
  res.sendFile(file.media_key, { root: MEDIA_DIR, cacheControl: false, headers: { 'Cache-Control': 'private, no-cache' } });
});

/* ---------- Importazione: messaggi cifrati per il solo proprietario ---------- */

const bigJson = express.json({ limit: '5mb' });

router.post('/conversations/:id/known', limitArchive, bigJson, async (req, res) => {
  if (!Array.isArray(req.body?.uids) || req.body.uids.length > 1000) fail(400, 'Richiesta non valida.');
  const rows = await query(
    `SELECT DISTINCT m.uid FROM conversation_members me JOIN messages m ON ${VISIBLE}
     WHERE me.conversation_id = $1 AND me.user_id = $2 AND m.uid = ANY($3::uuid[])`,
    [req.chat.id, req.user.id, req.body.uids.map(uuid)]);
  res.json(rows.map((r) => r.uid));
});

router.post('/conversations/:id/imported', limitArchive, bigJson, async (req, res) => {
  const list = req.body?.messages;
  if (!Array.isArray(list) || !list.length || list.length > 100) fail(400, 'Richiesta non valida.');
  const rows = list.map((m) => {
    const created = new Date(typeof m?.createdAt === 'string' ? m.createdAt : NaN).getTime();
    if (!(created > 0)) fail(400, 'Data non valida.');
    return { uid: uuid(m.uid), ciphertext: base64(m.ciphertext, ...CIPHERTEXT), file: m.file, created: new Date(Math.min(created, Date.now())) };
  });
  await checkSpace(req.user.id, rows.reduce((n, r) => n + r.ciphertext.length, 0));
  await transaction(async (q) => {
    for (const row of rows) {
      const upload = await takeUpload(q, req.user.id, row.file);
      const saved = await q(
        `INSERT INTO messages (conversation_id, sender_id, owner_id, uid, ciphertext, created_at, media_key, media_size)
         VALUES ($1, $2, $2, $3, $4, $5, $6, $7) ON CONFLICT DO NOTHING RETURNING id`,
        [req.chat.id, req.user.id, row.uid, row.ciphertext, row.created, upload.key ?? null, upload.size ?? 0]);
      if (!saved.length) fail(409, 'Messaggi già importati, riprova.');
    }
  });
  res.status(201).json({ ok: true });
});

/* ---------- Messaggi precedenti alla cifratura ---------- */

// Ognuno cifra solo i propri: così nessuno può alterare quelli scritti da altri.
const OWN_LEGACY = `m.ciphertext IS NULL AND (m.owner_id = $1 OR (m.owner_id IS NULL AND m.sender_id = $1))`;

router.get('/legacy', async (req, res) => {
  const after = req.query.after ? id(req.query.after) : 0;
  res.json(await query(
    `SELECT ${MESSAGE} FROM messages m JOIN conversations c ON c.id = m.conversation_id
     WHERE ${OWN_LEGACY} AND m.id > $2 AND ${ACCESS} ORDER BY m.id LIMIT 100`, [req.user.id, after]));
});
router.post('/legacy/:message', async (req, res) => {
  const messageId = id(req.params.message);
  const ciphertext = base64(req.body?.ciphertext, ...CIPHERTEXT);
  const oldFile = await transaction(async (q) => {
    const [old] = await q(`SELECT m.* FROM messages m WHERE m.id = $2 AND ${OWN_LEGACY} FOR UPDATE`, [req.user.id, messageId]);
    if (!old) fail(404, 'Messaggio non trovato.');
    const chat = await membership(q, old.conversation_id, req.user.id, 'FOR SHARE OF c');
    const epoch = old.owner_id ? 0 : id(req.body.epoch);
    if (!old.owner_id && (chat.rekeyNeeded || chat.epoch !== epoch)) fail(409, 'La chiave della chat è cambiata, riprova.');
    const upload = await takeUpload(q, req.user.id, req.body.file);
    if (old.media_key && !upload.key && req.body.fileMissing !== true) fail(400, 'Manca il file cifrato.');
    await q(
      `UPDATE messages SET ciphertext = $2, epoch = $3, body = '', media_name = NULL, media_type = NULL,
         media_key = $4, media_size = $5, sender_id = $6 WHERE id = $1`,
      [messageId, ciphertext, epoch, upload.key ?? null, upload.size ?? 0, req.user.id]);
    return old.media_key;
  });
  if (oldFile) await deleteMedia([oldFile]);
  res.json({ ok: true });
});

/* ---------- Spazio occupato ---------- */

router.get('/me/storage', async (req, res) => {
  res.json(await query(
    `SELECT me.conversation_id AS id,
       coalesce(sum(octet_length(coalesce(m.ciphertext, m.body))), 0)::float8 AS text,
       coalesce(sum(m.media_size) FILTER (WHERE m.sender_id = $1), 0)::float8 AS "mediaSent",
       coalesce(sum(m.media_size) FILTER (WHERE m.sender_id <> $1), 0)::float8 AS "mediaReceived"
     FROM conversation_members me JOIN messages m ON ${VISIBLE}
     WHERE me.user_id = $1 GROUP BY me.conversation_id
     ORDER BY sum(octet_length(coalesce(m.ciphertext, m.body)) + m.media_size) DESC`, [req.user.id]));
});
