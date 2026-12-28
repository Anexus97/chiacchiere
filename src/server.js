import path from 'node:path';
import fs from 'node:fs/promises';
import { createWriteStream } from 'node:fs';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import express from 'express';
import { pool, query, transaction, migrate } from './db.js';
import { hashPassword, verifyPassword, newToken, hashToken } from './security.js';
import { rateLimiter, normalizeIp } from './limits.js';
import { openZip, ZipError, MAX_ZIP_BYTES } from './zip.js';
import { exportZip, exportSize, readManifest, importChats } from './archive.js';
import { MEDIA_DIR, detectType, saveMedia, deleteMedia } from './media.js';

const PORT = Number(process.env.PORT || 3000);
const MAX_UPLOAD_MB = Number(process.env.MAX_UPLOAD_MB || 25);
const MAX_STORAGE_MB = Number(process.env.MAX_STORAGE_MB || 1000);
const MAX_IMPORT_MB = MAX_STORAGE_MB + 100;
const MAX_IMPORTS = 3; // importazioni simultanee in totale
const TMP_DIR = path.join(MEDIA_DIR, '.tmp');
const MAX_FAILURES = 3;
const MAX_STREAMS = 10; // connessioni in tempo reale per utente
const MAX_UPLOADS = 10; // caricamenti simultanei in totale
const MAX_USER_UPLOADS = 2; // caricamenti simultanei per utente
const SESSION_DAYS = 30;
const PAGE_SIZE = 50;
const TEXT_SIZES = ['small', 'medium', 'large', 'xlarge'];
const BACKGROUNDS = ['default', 'sand', 'sage', 'sky', 'rose', 'lilac', 'night'];

class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}
const fail = (status, message) => { throw new HttpError(status, message); };

/* ---------- Limiti contro abusi e tentativi automatici ---------- */

function limit(check, keyOf) {
  return (req, res, next) => {
    const wait = check(keyOf(req));
    if (wait) {
      res.set('Retry-After', String(wait));
      fail(429, `Troppe richieste. Riprova tra ${wait < 60 ? `${wait} secondi` : `${Math.ceil(wait / 60)} min`}.`);
    }
    next();
  };
}
const byIp = (req) => clientIp(req);
const byUser = (req) => req.user.id;
const limitRegister = limit(rateLimiter(20, 60), byIp);
const limitLogin = limit(rateLimiter(30, 5), byIp);
const limitRequests = limit(rateLimiter(600, 1), byUser);
const limitMessages = limit(rateLimiter(120, 1), byUser);
const limitFriends = limit(rateLimiter(60, 60), byUser);
const limitExport = limit(rateLimiter(30, 60), byUser);
const limitImport = limit(rateLimiter(20, 60), byUser);
const limitPassword = limit(rateLimiter(10, 15), byUser);

/* ---------- Validazione ---------- */

const text = (value) => (typeof value === 'string' ? value.replaceAll('\0', '').trim() : '');

function validEmail(value) {
  const email = text(value).toLowerCase();
  if (email.length > 254 || !/^[^\s@]+@[^\s@]+$/.test(email)) fail(400, 'Inserisci un indirizzo email valido.');
  return email;
}
function validNickname(value) {
  const nickname = text(value).normalize('NFKC').trim();
  if (nickname.length < 2 || nickname.length > 30) fail(400, 'Il nickname deve avere da 2 a 30 caratteri.');
  if (/[@\p{C}]/u.test(nickname)) fail(400, 'Il nickname contiene caratteri non ammessi.');
  return nickname;
}
function validPassword(value) {
  if (typeof value !== 'string' || value.length < 8 || value.length > 200) {
    fail(400, 'La password deve avere almeno 8 caratteri.');
  }
  return value;
}
function id(value) {
  const n = Number(value);
  if (!Number.isInteger(n) || n < 1 || n > 2147483647) fail(404, 'Elemento non trovato.');
  return n;
}

/* ---------- Eventi in tempo reale (Server-Sent Events) ---------- */

const streams = new Map(); // id utente -> connessioni aperte

function notify(userId, event, data = {}) {
  for (const { res } of streams.get(userId) || []) {
    res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  }
}
function closeStreams(userId, session) {
  for (const stream of streams.get(userId) || []) {
    if (!session || stream.session === session) stream.res.end();
  }
}

// Chiude tutte le sessioni dell'utente, tranne quella eventualmente indicata.
async function endSessions(userId, keep = '') {
  await query('DELETE FROM sessions WHERE user_id = $1 AND token_hash <> $2', [userId, keep]);
  for (const stream of streams.get(userId) || []) {
    if (stream.session !== keep) stream.res.end();
  }
}

/* ---------- Utenti ---------- */

async function createUser({ email, nickname, password, isAdmin = false }) {
  const values = [validEmail(email), validNickname(nickname), validPassword(password)];
  values[2] = await hashPassword(values[2]);
  try {
    const [user] = await query(
      'INSERT INTO users (email, nickname, password_hash, is_admin) VALUES ($1, $2, $3, $4) RETURNING id',
      [...values, isAdmin]);
    return user.id;
  } catch (err) {
    if (err.code !== '23505') throw err;
    fail(409, err.constraint === 'users_nickname_key'
      ? 'Questo nickname è già in uso.' : 'Questa email è già registrata.');
  }
}

// Elimina l'utente con tutte le sue chat e i relativi file.
async function deleteUser(userId) {
  const { keys, contacts } = await transaction(async (q) => {
    await q('SELECT pg_advisory_xact_lock(1)'); // evita che due admin si eliminino insieme
    const [user] = await q('SELECT is_admin FROM users WHERE id = $1 FOR UPDATE', [userId]);
    if (!user) fail(404, 'Utente non trovato.');
    if (user.is_admin) {
      const [{ n }] = await q('SELECT count(*)::int AS n FROM users WHERE is_admin');
      if (n < 2) fail(409, "Non puoi eliminare l'unico amministratore: creane prima un altro.");
    }
    const contacts = await q(
      `SELECT CASE WHEN requester_id = $1 THEN addressee_id ELSE requester_id END AS id
       FROM friendships WHERE $1 IN (requester_id, addressee_id)`, [userId]);
    const media = await q(
      'DELETE FROM messages WHERE $1 IN (sender_id, recipient_id) RETURNING media_key', [userId]);
    await q('DELETE FROM users WHERE id = $1', [userId]);
    return { keys: media.map((m) => m.media_key).filter(Boolean), contacts };
  });
  await deleteMedia(keys);
  closeStreams(userId);
  for (const contact of contacts) notify(contact.id, 'friends');
}

/* ---------- App ---------- */

const app = express();
app.disable('x-powered-by');
app.set('trust proxy', Number(process.env.TRUST_PROXY ?? 1));

app.use((req, res, next) => {
  res.set({
    'Content-Security-Policy':
      "default-src 'self'; img-src 'self' data: blob:; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'same-origin',
    'X-Frame-Options': 'DENY',
    'Cross-Origin-Opener-Policy': 'same-origin',
    'Cross-Origin-Resource-Policy': 'same-origin',
    'Permissions-Policy': 'camera=(), microphone=(), geolocation=()',
  });
  next();
});

app.get('/health', async (req, res) => {
  await query('SELECT 1');
  res.json({ ok: true });
});

const api = express.Router();
app.use('/api', api);

api.use((req, res, next) => {
  res.set('Cache-Control', 'no-store');
  // Un altro sito non può aggiungere questa intestazione: protegge dal CSRF.
  if (req.method !== 'GET' && req.get('X-Requested-With') !== 'chiacchiere') fail(403, 'Richiesta non valida.');
  next();
});
api.use(express.json({ limit: '50kb' }));

const clientIp = (req) => normalizeIp(req.ip);
const cookieOptions = (req) => ({ httpOnly: true, sameSite: 'lax', secure: req.secure, path: '/' });

// Se nel frattempo la password è cambiata (hash diverso) la sessione non viene creata.
async function startSession(req, res, userId, passwordHash = null) {
  const token = newToken();
  await query('DELETE FROM sessions WHERE expires_at < now()');
  const rows = await query(
    `INSERT INTO sessions (token_hash, user_id, expires_at)
     SELECT $1, id, now() + make_interval(days => $3) FROM users
     WHERE id = $2 AND ($4::text IS NULL OR password_hash = $4) FOR SHARE
     RETURNING user_id`,
    [hashToken(token), userId, SESSION_DAYS, passwordHash]);
  if (!rows.length) fail(401, 'Email o password non corretti.');
  res.cookie('session', token, { ...cookieOptions(req), maxAge: SESSION_DAYS * 86400000 });
}

api.post('/register', limitRegister, async (req, res) => {
  const { email, nickname, password } = req.body || {};
  const userId = await createUser({ email, nickname, password });
  await startSession(req, res, userId);
  res.status(201).json({ ok: true });
});

const dummyHash = await hashPassword(newToken());

api.post('/login', limitLogin, async (req, res) => {
  const email = text(req.body?.email).toLowerCase();
  const password = typeof req.body?.password === 'string' ? req.body.password.slice(0, 200) : '';
  const ip = clientIp(req);
  const wrong = 'Email o password non corretti.';

  const [user] = await query('SELECT id, password_hash FROM users WHERE email = $1', [email]);
  const correct = await verifyPassword(password, user?.password_hash || dummyHash);
  if (!user) fail(401, wrong);

  // La riga bloccata (FOR UPDATE) mette in fila i tentativi simultanei:
  // inviarne molti insieme non permette di superare il limite.
  const minutesLocked = await transaction(async (q) => {
    const [row] = await q(
      `SELECT password_hash, ceil(extract(epoch FROM locked_until - now()) / 60)::int AS minutes
       FROM users WHERE id = $1 FOR UPDATE`, [user.id]);
    if (!row) return 0;
    if (row.minutes > 0) return row.minutes;
    if (row.password_hash !== user.password_hash) fail(401, wrong); // cambiata nel frattempo
    if (correct) {
      await q('DELETE FROM login_failures WHERE user_id = $1 AND ip = $2', [user.id, ip]);
      await q('UPDATE users SET locked_until = NULL WHERE id = $1', [user.id]);
      return 0;
    }
    await q(`DELETE FROM login_failures WHERE user_id = $1 AND created_at < now() - interval '1 hour'`, [user.id]);
    await q('INSERT INTO login_failures (user_id, ip) VALUES ($1, $2)', [user.id, ip]);
    const [{ n }] = await q(
      'SELECT count(*)::int AS n FROM login_failures WHERE user_id = $1 AND ip = $2', [user.id, ip]);
    if (n < MAX_FAILURES) return 0;
    await q(`UPDATE users SET locked_until = now() + interval '1 hour' WHERE id = $1`, [user.id]);
    await q('DELETE FROM login_failures WHERE user_id = $1', [user.id]);
    return 60;
  });
  if (minutesLocked) {
    fail(423, `Account bloccato per troppi tentativi falliti. Riprova tra ${minutesLocked} min o contatta l'amministratore.`);
  }
  if (!correct) fail(401, wrong);
  await startSession(req, res, user.id, user.password_hash);
  res.json({ ok: true });
});

/* ---------- Da qui in poi serve il login ---------- */

api.use(async (req, res, next) => {
  const token = /(?:^|;\s*)session=([^;]+)/.exec(req.headers.cookie || '')?.[1];
  const [user] = token ? await query(
    `SELECT u.*, s.token_hash AS session FROM sessions s JOIN users u ON u.id = s.user_id
     WHERE s.token_hash = $1 AND s.expires_at > now()`, [hashToken(token)]) : [];
  if (!user) fail(401, 'Devi effettuare il login.');
  req.user = user;
  next();
});

api.use(limitRequests);

api.post('/logout', async (req, res) => {
  await query('DELETE FROM sessions WHERE token_hash = $1', [req.user.session]);
  closeStreams(req.user.id, req.user.session);
  res.clearCookie('session', cookieOptions(req)).json({ ok: true });
});

api.get('/events', (req, res) => {
  if (streams.get(req.user.id)?.size >= MAX_STREAMS) fail(429, 'Troppe finestre aperte.');
  res.set({ 'Content-Type': 'text/event-stream', 'X-Accel-Buffering': 'no' });
  res.flushHeaders();
  res.write('retry: 3000\n\n');
  const userId = req.user.id;
  const stream = { res, session: req.user.session };
  if (!streams.has(userId)) streams.set(userId, new Set());
  streams.get(userId).add(stream);
  const heartbeat = setInterval(() => res.write(': ping\n\n'), 25000);
  res.on('close', () => {
    clearInterval(heartbeat);
    streams.get(userId)?.delete(stream);
    if (!streams.get(userId)?.size) streams.delete(userId);
  });
});

/* ---------- Profilo ---------- */

api.get('/me', (req, res) => {
  const u = req.user;
  res.json({
    id: u.id, email: u.email, nickname: u.nickname, isAdmin: u.is_admin,
    textSize: u.text_size, chatBackground: u.chat_background, maxUploadMb: MAX_UPLOAD_MB, maxImportMb: MAX_IMPORT_MB,
  });
});

api.patch('/me', async (req, res) => {
  const body = req.body || {};
  const nickname = body.nickname === undefined ? req.user.nickname : validNickname(body.nickname);
  const textSize = body.textSize ?? req.user.text_size;
  const background = body.chatBackground ?? req.user.chat_background;
  if (typeof background !== 'string') fail(400, 'Sfondo non valido.');
  if (!TEXT_SIZES.includes(textSize)) fail(400, 'Dimensione del testo non valida.');
  if (!BACKGROUNDS.includes(background) && !/^#[0-9a-f]{6}$/i.test(background)) fail(400, 'Sfondo non valido.');
  try {
    await query('UPDATE users SET nickname = $2, text_size = $3, chat_background = $4 WHERE id = $1',
      [req.user.id, nickname, textSize, background]);
  } catch (err) {
    if (err.code === '23505') fail(409, 'Questo nickname è già in uso.');
    throw err;
  }
  res.json({ ok: true });
});

api.post('/me/password', limitPassword, async (req, res) => {
  const current = req.body?.currentPassword;
  const password = validPassword(req.body?.newPassword);
  if (typeof current !== 'string' || !(await verifyPassword(current.slice(0, 200), req.user.password_hash))) {
    fail(403, 'La password attuale non è corretta.');
  }
  const rows = await query(
    'UPDATE users SET password_hash = $2 WHERE id = $1 AND password_hash = $3 RETURNING id',
    [req.user.id, await hashPassword(password), req.user.password_hash]);
  if (!rows.length) fail(409, 'La password è appena stata cambiata da un altro dispositivo.');
  await endSessions(req.user.id, req.user.session);
  res.json({ ok: true });
});

// Elimina sempre e solo l'utente della sessione: non accetta un id dal client.
api.delete('/me', limitPassword, async (req, res) => {
  const password = req.body?.password;
  if (typeof password !== 'string' || !(await verifyPassword(password.slice(0, 200), req.user.password_hash))) {
    fail(403, 'Password non corretta.');
  }
  await deleteUser(req.user.id);
  res.clearCookie('session', cookieOptions(req)).json({ ok: true });
});

api.get('/me/storage', async (req, res) => {
  res.json(await query(
    `SELECT u.id, u.nickname,
       coalesce(sum(octet_length(m.body)), 0)::float8 AS text,
       coalesce(sum(m.media_size) FILTER (WHERE m.sender_id = $1), 0)::float8 AS "mediaSent",
       coalesce(sum(m.media_size) FILTER (WHERE m.recipient_id = $1), 0)::float8 AS "mediaReceived"
     FROM messages m
     JOIN users u ON u.id = CASE WHEN m.sender_id = $1 THEN m.recipient_id ELSE m.sender_id END
     WHERE $1 IN (m.sender_id, m.recipient_id) AND (m.owner_id IS NULL OR m.owner_id = $1)
     GROUP BY u.id ORDER BY sum(octet_length(m.body) + m.media_size) DESC`, [req.user.id]));
});

/* ---------- Amicizie ---------- */

const FRIENDS = `least(f.requester_id, f.addressee_id) = least($1::int, $2::int)
  AND greatest(f.requester_id, f.addressee_id) = greatest($1::int, $2::int)`;

async function requireFriend(req, res, next) {
  req.friendId = id(req.params.id);
  const rows = await query(`SELECT 1 FROM friendships f WHERE ${FRIENDS} AND f.accepted`, [req.user.id, req.friendId]);
  if (!rows.length) fail(403, 'Puoi scrivere solo agli utenti che conosci.');
  next();
}

api.get('/friends', async (req, res) => {
  const rows = await query(
    `SELECT f.id, f.accepted, f.requester_id = $1 AS outgoing, u.nickname
     FROM friendships f
     JOIN users u ON u.id = CASE WHEN f.requester_id = $1 THEN f.addressee_id ELSE f.requester_id END
     WHERE $1 IN (f.requester_id, f.addressee_id) ORDER BY lower(u.nickname)`, [req.user.id]);
  const pick = (test) => rows.filter(test).map(({ id, nickname }) => ({ id, nickname }));
  res.json({
    friends: pick((r) => r.accepted),
    incoming: pick((r) => !r.accepted && !r.outgoing),
    outgoing: pick((r) => !r.accepted && r.outgoing),
  });
});

api.post('/friends', limitFriends, async (req, res) => {
  const who = text(req.body?.user).normalize('NFKC').toLowerCase();
  const [target] = await query('SELECT id FROM users WHERE email = $1 OR lower(nickname) = $1', [who]);
  if (!target) fail(404, 'Nessun utente con questa email o nickname.');
  if (target.id === req.user.id) fail(400, 'Non puoi aggiungere te stesso.');
  const [created] = await query(
    'INSERT INTO friendships (requester_id, addressee_id) VALUES ($1, $2) ON CONFLICT DO NOTHING RETURNING id',
    [req.user.id, target.id]);
  let accepted = false;
  if (!created) {
    // Se l'altro utente aveva già inviato una richiesta, la accetta.
    const [updated] = await query(
      `UPDATE friendships SET accepted = true
       WHERE requester_id = $1 AND addressee_id = $2 AND NOT accepted RETURNING id`, [target.id, req.user.id]);
    if (!updated) fail(409, 'Siete già amici oppure hai già inviato una richiesta.');
    accepted = true;
  }
  notify(target.id, 'friends');
  notify(req.user.id, 'friends');
  res.status(201).json({ accepted });
});

api.post('/friends/:id/accept', async (req, res) => {
  const [row] = await query(
    `UPDATE friendships SET accepted = true WHERE id = $1 AND addressee_id = $2 AND NOT accepted
     RETURNING requester_id`, [id(req.params.id), req.user.id]);
  if (!row) fail(404, 'Richiesta non trovata.');
  notify(row.requester_id, 'friends');
  notify(req.user.id, 'friends');
  res.json({ ok: true });
});

// Rifiuta una richiesta, annulla quella inviata o rimuove un amico.
api.delete('/friends/:id', async (req, res) => {
  const [row] = await query(
    `DELETE FROM friendships WHERE id = $1 AND $2 IN (requester_id, addressee_id)
     RETURNING requester_id, addressee_id`, [id(req.params.id), req.user.id]);
  if (!row) fail(404, 'Richiesta non trovata.');
  notify(row.requester_id, 'friends');
  notify(row.addressee_id, 'friends');
  res.json({ ok: true });
});

/* ---------- Chat ---------- */

const MESSAGE = `id, sender_id AS "senderId", recipient_id AS "recipientId", body,
  media_name AS "mediaName", media_type AS "mediaType", created_at AS "createdAt", read_at AS "readAt", owner_id IS NOT NULL AS imported`;
const PAIR = `least(sender_id, recipient_id) = least($1::int, $2::int)
  AND greatest(sender_id, recipient_id) = greatest($1::int, $2::int)
  AND (owner_id IS NULL OR owner_id = $1)`; // $1 deve essere l'utente della sessione

api.get('/chats', async (req, res) => {
  res.json(await query(
    `SELECT u.id, u.nickname, last.body AS "lastBody", last.media_type AS "lastMediaType",
       last.sender_id = $1 AS "lastMine", last.created_at AS "lastAt",
       (SELECT count(*)::int FROM messages m
        WHERE least(m.sender_id, m.recipient_id) = least(u.id, $1)
          AND greatest(m.sender_id, m.recipient_id) = greatest(u.id, $1)
          AND m.recipient_id = $1 AND m.read_at IS NULL AND m.owner_id IS NULL) AS unread
     FROM friendships f
     JOIN users u ON u.id = CASE WHEN f.requester_id = $1 THEN f.addressee_id ELSE f.requester_id END
     LEFT JOIN LATERAL (
       SELECT * FROM messages m
       WHERE least(m.sender_id, m.recipient_id) = least(u.id, $1)
         AND greatest(m.sender_id, m.recipient_id) = greatest(u.id, $1)
         AND (m.owner_id IS NULL OR m.owner_id = $1)
       ORDER BY m.created_at DESC, m.id DESC LIMIT 1) last ON true
     WHERE f.accepted AND $1 IN (f.requester_id, f.addressee_id)
     ORDER BY last.created_at DESC NULLS LAST, lower(u.nickname)`, [req.user.id]));
});

api.get('/chats/:id/messages', requireFriend, async (req, res) => {
  const before = req.query.before ? id(req.query.before) : null;
  const rows = await query(
    `SELECT ${MESSAGE} FROM messages WHERE ${PAIR}
       AND ($3::int IS NULL OR (created_at, id) < (SELECT c.created_at, c.id FROM messages c WHERE c.id = $3))
     ORDER BY created_at DESC, id DESC LIMIT $4`,
    [req.user.id, req.friendId, before, PAGE_SIZE + 1]);
  res.json({ messages: rows.slice(0, PAGE_SIZE).reverse(), more: rows.length > PAGE_SIZE });
});

async function addMessage(req, body, media = {}) {
  // L'amicizia si ricontrolla nella stessa istruzione che salva il messaggio.
  const [message] = await query(
    `INSERT INTO messages (sender_id, recipient_id, body, media_key, media_name, media_type, media_size)
     SELECT $1, $2, $3, $4, $5, $6, $7::bigint
     WHERE EXISTS (SELECT 1 FROM friendships f WHERE ${FRIENDS} AND f.accepted)
     RETURNING ${MESSAGE}`,
    [req.user.id, req.friendId, body, media.key ?? null, media.name ?? null, media.type ?? null, media.size ?? 0]);
  if (!message) fail(403, 'Puoi scrivere solo agli utenti che conosci.');
  notify(req.friendId, 'message', message);
  notify(req.user.id, 'message', message);
  return message;
}

api.post('/chats/:id/messages', limitMessages, requireFriend, async (req, res) => {
  const body = text(req.body?.body);
  if (!body) fail(400, 'Il messaggio è vuoto.');
  if (body.length > 4000) fail(400, 'Il messaggio supera i 4000 caratteri.');
  res.status(201).json(await addMessage(req, body));
});

// Prima di ricevere il file: limita la memoria usata e lo spazio su disco.
const uploads = new Map(); // id utente -> caricamenti in corso
let uploadsTotal = 0;
// File inviati più tutto ciò che si è importato.
async function usedSpace(userId) {
  const [{ used }] = await query(
    `SELECT coalesce(sum(CASE WHEN owner_id IS NULL THEN media_size ELSE media_size + octet_length(body) END), 0)::float8 AS used
     FROM messages WHERE owner_id = $1 OR (sender_id = $1 AND owner_id IS NULL)`, [userId]);
  return used;
}
async function uploadSlot(req, res, next) {
  const used = await usedSpace(req.user.id);
  if (used + Number(req.get('Content-Length') || 0) > MAX_STORAGE_MB * 1024 * 1024) {
    fail(413, `Hai raggiunto il limite di ${MAX_STORAGE_MB} MB di file inviati.`);
  }
  const mine = uploads.get(req.user.id) || 0;
  if (mine >= MAX_USER_UPLOADS || uploadsTotal >= MAX_UPLOADS) {
    fail(429, 'Troppi caricamenti in corso, riprova tra poco.');
  }
  uploads.set(req.user.id, mine + 1);
  uploadsTotal++;
  res.on('close', () => {
    uploadsTotal--;
    const left = uploads.get(req.user.id) - 1;
    if (left) uploads.set(req.user.id, left); else uploads.delete(req.user.id);
  });
  next();
}

api.post('/chats/:id/media', limitMessages, requireFriend, uploadSlot,
  express.raw({ type: 'application/octet-stream', limit: MAX_UPLOAD_MB * 1024 * 1024 }),
  async (req, res) => {
    const type = Buffer.isBuffer(req.body) ? detectType(req.body) : null;
    if (!type) fail(415, 'Formato non supportato. Puoi inviare JPEG, PNG, GIF, WebP, MP4, WebM, MP3, M4A, OGG e WAV.');
    const name = text(req.query.name).slice(0, 200) || 'file';
    const key = await saveMedia(req.body);
    try {
      res.status(201).json(await addMessage(req, '', { key, name, type, size: req.body.length }));
    } catch (err) {
      await deleteMedia([key]);
      throw err;
    }
  });

api.post('/chats/:id/read', requireFriend, async (req, res) => {
  const rows = await query(
    `UPDATE messages SET read_at = now()
     WHERE ${PAIR} AND recipient_id = $1 AND read_at IS NULL RETURNING id`, [req.user.id, req.friendId]);
  if (rows.length) {
    notify(req.friendId, 'read', { by: req.user.id });
    notify(req.user.id, 'chats');
  }
  res.json({ ok: true });
});

api.get('/media/:id', async (req, res) => {
  const [media] = await query(
    `SELECT media_key, media_type FROM messages m
     WHERE m.id = $1 AND $2 IN (m.sender_id, m.recipient_id) AND media_key IS NOT NULL
       AND (m.owner_id IS NULL OR m.owner_id = $2)
       AND EXISTS (SELECT 1 FROM friendships f WHERE f.accepted
         AND least(f.requester_id, f.addressee_id) = least(m.sender_id, m.recipient_id)
         AND greatest(f.requester_id, f.addressee_id) = greatest(m.sender_id, m.recipient_id))`,
    [id(req.params.id), req.user.id]);
  if (!media) fail(404, 'File non trovato.');
  res.set('Content-Type', media.media_type);
  res.sendFile(media.media_key, { root: MEDIA_DIR, cacheControl: false, headers: { 'Cache-Control': 'private, max-age=3600' } });
});

/* ---------- Esportazione e importazione ---------- */

const listFriends = (userId) => query(
  `SELECT u.id, u.nickname FROM friendships f
   JOIN users u ON u.id = CASE WHEN f.requester_id = $1 THEN f.addressee_id ELSE f.requester_id END
   WHERE f.accepted AND $1 IN (f.requester_id, f.addressee_id) ORDER BY lower(u.nickname)`, [userId]);

async function sendExport(req, res, friends, label) {
  const size = await exportSize(req.user.id, friends.map((f) => f.id));
  if (size.tooBig || size.media + size.text * 3 > MAX_ZIP_BYTES) {
    fail(413, 'Le chat sono troppo grandi per un solo file: esportale una alla volta.');
  }
  const day = new Date().toISOString().slice(0, 10);
  res.attachment(`chiacchiere-${label}-${day}.zip`);
  try {
    await pipeline(Readable.from(exportZip(req.user, friends), { objectMode: false }), res);
  } catch (err) {
    // Connessione già iniziata: si interrompe, così il browser segnala il download incompleto.
    if (err.code !== 'ERR_STREAM_PREMATURE_CLOSE') console.error('Esportazione interrotta:', err.message);
    res.destroy();
  }
}

api.get('/export', limitExport, async (req, res) => {
  await sendExport(req, res, await listFriends(req.user.id), 'tutte');
});
api.get('/chats/:id/export', limitExport, requireFriend, async (req, res) => {
  const friends = await listFriends(req.user.id);
  const friend = friends.filter((f) => f.id === req.friendId);
  await sendExport(req, res, friend, friend[0]?.nickname.replace(/[^\p{L}\p{N}_-]/gu, '_') || 'chat');
});

const importing = new Set();

// Riceve lo ZIP su disco (non in memoria), lo passa a fn e lo elimina sempre.
async function withUploadedZip(req, fn) {
  const maxBytes = MAX_IMPORT_MB * 1024 * 1024;
  const tooBig = () => new HttpError(413, `Il file supera il limite di ${MAX_IMPORT_MB} MB.`);
  if (Number(req.get('Content-Length') || 0) > maxBytes) throw tooBig();
  if (importing.has(req.user.id)) fail(429, 'Hai già un\'importazione in corso.');
  if (importing.size >= MAX_IMPORTS) fail(429, 'Troppe importazioni in corso, riprova tra poco.');
  importing.add(req.user.id);
  const file = path.join(TMP_DIR, `${req.user.id}-${newToken()}.zip`);
  let handle;
  try {
    let received = 0;
    await pipeline(req, new Transform({
      transform(chunk, _, done) {
        received += chunk.length;
        done(received > maxBytes ? tooBig() : null, chunk);
      },
    }), createWriteStream(file, { flags: 'wx', mode: 0o600 }));
    handle = await fs.open(file, 'r');
    return await fn(await openZip(handle));
  } catch (err) {
    if (err instanceof ZipError) fail(400, err.message);
    throw err;
  } finally {
    await handle?.close();
    await fs.rm(file, { force: true });
    importing.delete(req.user.id);
  }
}

async function runImport(req, zip, targets) {
  const result = await importChats({
    zip, userId: req.user.id, targets,
    spaceLeft: MAX_STORAGE_MB * 1024 * 1024 - await usedSpace(req.user.id),
    maxFileBytes: MAX_UPLOAD_MB * 1024 * 1024,
  });
  notify(req.user.id, 'imported');
  return result;
}
const sameName = (a, b) => a.toLowerCase() === b.toLowerCase();

// Tutte le chat del file, abbinate agli amici attuali per nickname.
api.post('/import', limitImport, async (req, res) => {
  res.json(await withUploadedZip(req, async (zip) => {
    const friends = await listFriends(req.user.id);
    const targets = [];
    const missing = [];
    for (const { contact, messages } of await readManifest(zip)) {
      const friend = friends.find((f) => sameName(f.nickname, contact));
      if (friend) targets.push({ friendId: friend.id, messages });
      else if (messages.length) missing.push(contact);
    }
    return { ...await runImport(req, zip, targets), missing };
  }));
});

// Una sola chat, dentro quella indicata. Con ?force=1 accetta anche un nickname diverso.
api.post('/chats/:id/import', limitImport, requireFriend, async (req, res) => {
  res.json(await withUploadedZip(req, async (zip) => {
    const friend = (await listFriends(req.user.id)).find((f) => f.id === req.friendId);
    if (!friend) fail(403, 'Puoi importare solo chat con i tuoi amici.');
    const chats = await readManifest(zip);
    let chat = chats.find((c) => sameName(c.contact, friend.nickname));
    if (!chat && chats.length === 1) {
      if (req.query.force !== '1') fail(409, `Il file contiene la chat con ${chats[0].contact}, non con ${friend.nickname}.`);
      [chat] = chats;
    }
    if (!chat) fail(400, `Il file non contiene la chat con ${friend.nickname}.`);
    return runImport(req, zip, [{ friendId: friend.id, messages: chat.messages }]);
  }));
});

/* ---------- Amministrazione ---------- */

const admin = express.Router();
api.use('/admin', admin);
admin.use((req, res, next) => {
  if (!req.user.is_admin) fail(403, 'Area riservata agli amministratori.');
  next();
});

admin.get('/users', async (req, res) => {
  res.json(await query(
    `SELECT id, email, nickname, is_admin AS "isAdmin", created_at AS "createdAt",
       CASE WHEN locked_until > now() THEN locked_until END AS "lockedUntil"
     FROM users ORDER BY lower(nickname)`));
});

admin.post('/users', async (req, res) => {
  const { email, nickname, password, isAdmin } = req.body || {};
  res.status(201).json({ id: await createUser({ email, nickname, password, isAdmin: isAdmin === true }) });
});

admin.post('/users/:id/unlock', async (req, res) => {
  const userId = id(req.params.id);
  await transaction(async (q) => {
    const rows = await q('UPDATE users SET locked_until = NULL WHERE id = $1 RETURNING id', [userId]);
    if (!rows.length) fail(404, 'Utente non trovato.');
    await q('DELETE FROM login_failures WHERE user_id = $1', [userId]);
  });
  res.json({ ok: true });
});

// Imposta una nuova password, sblocca l'utente e lo disconnette da tutti i dispositivi.
admin.post('/users/:id/password', async (req, res) => {
  const userId = id(req.params.id);
  if (userId === req.user.id) fail(400, 'Per cambiare la tua password usa la pagina Impostazioni.');
  const hash = await hashPassword(validPassword(req.body?.password));
  await transaction(async (q) => {
    const rows = await q(
      'UPDATE users SET password_hash = $2, locked_until = NULL WHERE id = $1 RETURNING id', [userId, hash]);
    if (!rows.length) fail(404, 'Utente non trovato.');
    await q('DELETE FROM login_failures WHERE user_id = $1', [userId]);
  });
  await endSessions(userId);
  res.json({ ok: true });
});

admin.delete('/users/:id', async (req, res) => {
  const userId = id(req.params.id);
  if (userId === req.user.id) fail(400, 'Per eliminare il tuo account usa la pagina Impostazioni.');
  await deleteUser(userId);
  res.json({ ok: true });
});

api.use(() => fail(404, 'Risorsa non trovata.'));

/* ---------- Pagine ---------- */

app.use(express.static(path.join(import.meta.dirname, '../public'), { extensions: ['html'], cacheControl: false }));
app.use((req, res) => res.redirect('/'));

app.use((err, req, res, next) => {
  if (res.headersSent) return next(err);
  const status = err.status || 500;
  if (status >= 500) console.error(err);
  const message = err instanceof HttpError ? err.message
    : status === 413 ? `Il file supera il limite di ${MAX_UPLOAD_MB} MB.`
    : status < 500 ? 'Richiesta non valida.' : 'Errore interno, riprova tra poco.';
  res.status(status).json({ error: message });
});

/* ---------- Avvio ---------- */

await fs.rm(TMP_DIR, { recursive: true, force: true }); // importazioni interrotte da un riavvio
await fs.mkdir(TMP_DIR, { recursive: true });
await migrate();
const [{ n: admins }] = await query('SELECT count(*)::int AS n FROM users WHERE is_admin');
if (!admins) {
  await createUser({
    email: process.env.ADMIN_EMAIL, nickname: 'admin', password: process.env.ADMIN_PASSWORD, isAdmin: true,
  }).catch((err) => { throw new Error(`Amministratore iniziale non creato: ${err.message}`); });
  console.log('Amministratore iniziale creato.');
}
const server = app.listen(PORT, () => console.log(`In ascolto sulla porta ${PORT}`));
server.requestTimeout = 30 * 60000; // file grandi su connessioni lente

for (const signal of ['SIGTERM', 'SIGINT']) {
  process.on(signal, () => {
    for (const userId of streams.keys()) closeStreams(userId);
    server.close(async () => { await pool.end(); process.exit(0); });
    setTimeout(() => process.exit(0), 5000).unref();
  });
}
