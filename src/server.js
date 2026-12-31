import path from 'node:path';
import fs from 'node:fs/promises';
import crypto from 'node:crypto';
import express from 'express';
import { pool, query, transaction, migrate } from './db.js';
import { hashPassword, verifyPassword, newToken, hashToken } from './security.js';
import { MEDIA_DIR, deleteMedia } from './media.js';
import {
  HttpError, fail, text, id, base64, clientIp, limitByIp, limitByUser, notify, openStream, closeStreams, closeAllStreams, onlineUsers,
} from './http.js';
import {
  router as conversations, MAX_UPLOAD_MB, MAX_STORAGE_MB, ensureDirect, removeUserData, resetUserKeys, contactsOf, deleteStaleUploads, unread,
} from './conversations.js';
import { router as push, setupPush, pushSoon } from './push.js';

const PORT = Number(process.env.PORT || 3000);
const MAX_FAILURES = 3;
const SESSION_DAYS = 30;
const TEXT_SIZES = ['small', 'medium', 'large', 'xlarge'];
const BACKGROUNDS = ['default', 'sand', 'sage', 'sky', 'rose', 'lilac', 'night'];

/* ---------- Validazione ---------- */

function validEmail(value) {
  const email = text(value).toLowerCase();
  if (email.length > 254 || !/^[^\s@]+@[^\s@]+$/.test(email)) fail(400, 'Inserisci un indirizzo email valido.');
  return email;
}
function validNickname(value) {
  const nickname = text(value).normalize('NFKC').replace(/\s+/g, ' ').trim();
  if (nickname.length < 2 || nickname.length > 30) fail(400, 'Il nickname deve avere da 2 a 30 caratteri.');
  if (/[@\p{C}]/u.test(nickname)) fail(400, 'Il nickname contiene caratteri non ammessi.');
  return nickname;
}
// "auth" è derivato dalla password nel browser: il server non riceve mai la password.
const validAuth = (body) => ({ auth: base64(body?.auth, 43), salt: base64(body?.salt, 22) });
const validIdentity = (body) => ({
  publicKey: base64(body?.publicKey, 87), privateKey: base64(body?.privateKey, 100, 400), recoveryKey: base64(body?.recoveryKey, 100, 400),
});

/* ---------- Utenti ---------- */

async function createUser({ email, nickname, secret, salt = null, isAdmin = false, temporary = false, identity = {} }) {
  const values = [validEmail(email), validNickname(nickname), await hashPassword(secret), salt, isAdmin, temporary,
    identity.publicKey ?? null, identity.privateKey ?? null, identity.recoveryKey ?? null];
  try {
    const [user] = await query(
      `INSERT INTO users (email, nickname, password_hash, auth_salt, is_admin, temporary_password, public_key, private_key, recovery_key)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) RETURNING id`, values);
    return user.id;
  } catch (err) {
    if (err.code !== '23505') throw err;
    fail(409, err.constraint === 'users_nickname_key'
      ? 'Questo nickname è già in uso.' : 'Questa email è già registrata.');
  }
}

// Elimina l'utente con le sue chat a due, i messaggi nei gruppi e i relativi file.
async function deleteUser(userId) {
  const { files, contacts } = await transaction(async (q) => {
    await q('SELECT pg_advisory_xact_lock(1)'); // evita che due admin si eliminino insieme
    const [user] = await q('SELECT is_admin FROM users WHERE id = $1 FOR UPDATE', [userId]);
    if (!user) fail(404, 'Utente non trovato.');
    if (user.is_admin) {
      const [{ n }] = await q('SELECT count(*)::int AS n FROM users WHERE is_admin');
      if (n < 2) fail(409, "Non puoi eliminare l'unico amministratore: creane prima un altro.");
    }
    const friends = await q(
      `SELECT CASE WHEN requester_id = $1 THEN addressee_id ELSE requester_id END AS id
       FROM friendships WHERE $1 IN (requester_id, addressee_id)`, [userId]);
    const data = await removeUserData(q, userId);
    await q('DELETE FROM users WHERE id = $1', [userId]);
    return { files: data.files, contacts: [...new Set([...data.contacts, ...friends.map((f) => f.id)])] };
  });
  await deleteMedia(files);
  closeStreams(userId);
  notify(contacts, 'friends');
  notify(contacts, 'conversations');
}

// Chiude tutte le sessioni dell'utente, tranne quella eventualmente indicata.
async function endSessions(userId, keep = '') {
  await query('DELETE FROM sessions WHERE user_id = $1 AND token_hash <> $2', [userId, keep]);
  closeStreams(userId, (session) => session !== keep);
}

/* ---------- App ---------- */

const app = express();
app.disable('x-powered-by');
app.set('trust proxy', Number(process.env.TRUST_PROXY ?? 1));

app.use((req, res, next) => {
  res.set({
    'Content-Security-Policy':
      "default-src 'self'; img-src 'self' data: blob:; media-src 'self' blob:; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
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
const smallJson = express.json({ limit: '60kb' });
// Le importazioni hanno un limite proprio, applicato solo dopo il controllo del login.
api.use((req, res, next) => (/\/(imported|known)$/.test(req.path) ? next() : smallJson(req, res, next)));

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
  await query('UPDATE users SET last_login_at = now() WHERE id = $1', [userId]);
  res.cookie('session', token, { ...cookieOptions(req), maxAge: SESSION_DAYS * 86400000 });
}

const registrationOpen = async () => (await query('SELECT registration_open AS open FROM server_settings'))[0].open;
api.get('/registration', async (req, res) => res.json({ open: await registrationOpen() }));

api.post('/register', limitByIp(20, 60), async (req, res) => {
  if (!(await registrationOpen())) fail(403, "Le registrazioni sono chiuse: chiedi un account all'amministratore.");
  const { auth, salt } = validAuth(req.body);
  const { email, nickname } = req.body;
  const userId = await createUser({ email, nickname, secret: auth, salt, identity: validIdentity(req.body) });
  await startSession(req, res, userId);
  res.status(201).json({ ok: true });
});

// Dati pubblici per derivare la password nel browser. Per le email inesistenti il sale è finto ma stabile.
api.post('/prelogin', limitByIp(60, 5), async (req, res) => {
  const email = text(req.body?.email).toLowerCase();
  const [user] = await query('SELECT auth_salt FROM users WHERE email = $1', [email]);
  const fake = crypto.createHmac('sha256', serverSecret).update(email).digest().subarray(0, 16).toString('base64url');
  res.json({ salt: user ? user.auth_salt : fake });
});

const dummyHash = await hashPassword(newToken());

api.post('/login', limitByIp(30, 5), async (req, res) => {
  const email = text(req.body?.email).toLowerCase();
  const secret = typeof req.body?.auth === 'string' ? req.body.auth.slice(0, 200) : '';
  const ip = clientIp(req);
  const wrong = 'Email o password non corretti.';

  const [user] = await query('SELECT id, password_hash, auth_salt FROM users WHERE email = $1', [email]);
  const correct = await verifyPassword(secret, user?.password_hash || dummyHash);
  if (!user) fail(401, wrong);
  // Account precedente alla cifratura: dopo questo login il server non vedrà più la password.
  const upgrade = correct && !user.auth_salt ? validAuth(req.body?.upgrade) : null;
  const newHash = upgrade && await hashPassword(upgrade.auth);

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
      if (upgrade) await q('UPDATE users SET password_hash = $2, auth_salt = $3 WHERE id = $1', [user.id, newHash, upgrade.salt]);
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
  await startSession(req, res, user.id, newHash || user.password_hash);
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
api.use(limitByUser(1200, 1));

api.post('/logout', async (req, res) => {
  await query('DELETE FROM sessions WHERE token_hash = $1', [req.user.session]);
  closeStreams(req.user.id, (session) => session === req.user.session);
  res.clearCookie('session', cookieOptions(req)).json({ ok: true });
});
api.get('/events', openStream);

/* ---------- Profilo e chiavi ---------- */

api.get('/me', (req, res) => {
  const u = req.user;
  res.json({
    id: u.id, email: u.email, nickname: u.nickname, isAdmin: u.is_admin,
    textSize: u.text_size, chatBackground: u.chat_background,
    searchable: u.searchable, readReceipts: u.read_receipts, maxUploadMb: MAX_UPLOAD_MB,
    salt: u.auth_salt, temporaryPassword: u.temporary_password,
    publicKey: u.public_key, privateKey: u.private_key, recoveryKey: u.recovery_key,
  });
});

api.patch('/me', async (req, res) => {
  const body = req.body || {};
  const nickname = body.nickname === undefined ? req.user.nickname : validNickname(body.nickname);
  const textSize = body.textSize ?? req.user.text_size;
  const background = body.chatBackground ?? req.user.chat_background;
  const searchable = body.searchable ?? req.user.searchable;
  const readReceipts = body.readReceipts ?? req.user.read_receipts;
  if (typeof searchable !== 'boolean' || typeof readReceipts !== 'boolean') fail(400, 'Impostazione non valida.');
  if (typeof background !== 'string') fail(400, 'Sfondo non valido.');
  if (!TEXT_SIZES.includes(textSize)) fail(400, 'Dimensione del testo non valida.');
  if (!BACKGROUNDS.includes(background) && !/^#[0-9a-f]{6}$/i.test(background)) fail(400, 'Sfondo non valido.');
  try {
    await query('UPDATE users SET nickname = $2, text_size = $3, chat_background = $4, searchable = $5, read_receipts = $6 WHERE id = $1',
      [req.user.id, nickname, textSize, background, searchable, readReceipts]);
  } catch (err) {
    if (err.code === '23505') fail(409, 'Questo nickname è già in uso.');
    throw err;
  }
  res.json({ ok: true });
});

const limitPassword = limitByUser(10, 15);
async function checkPassword(req, message) {
  const auth = req.body?.currentAuth;
  if (typeof auth !== 'string' || !(await verifyPassword(auth.slice(0, 200), req.user.password_hash))) fail(403, message);
}

// Prima attivazione della cifratura per un account già esistente.
api.put('/me/keys', async (req, res) => {
  const { publicKey, privateKey, recoveryKey } = validIdentity(req.body);
  const rows = await query(
    `UPDATE users SET public_key = $2, private_key = $3, recovery_key = $4
     WHERE id = $1 AND public_key IS NULL AND auth_salt IS NOT NULL AND NOT temporary_password RETURNING id`,
    [req.user.id, publicKey, privateKey, recoveryKey]);
  if (!rows.length) fail(409, 'La cifratura è già attiva: accedi di nuovo.');
  notify(await contactsOf(req.user.id), 'conversations');
  res.json({ ok: true });
});

// Cambio password. La chiave privata arriva già cifrata con quella nuova.
// Se arriva anche una nuova identità, i messaggi cifrati per la precedente non saranno più leggibili.
api.post('/me/password', limitPassword, async (req, res) => {
  const { auth, salt } = validAuth(req.body);
  const privateKey = base64(req.body.privateKey, 100, 400);
  const fresh = req.body.publicKey === undefined ? null : validIdentity(req.body);
  if (!fresh && !req.user.public_key) fail(400, 'Mancano le chiavi di cifratura.');
  await checkPassword(req, 'La password attuale non è corretta.');
  const hash = await hashPassword(auth);
  const files = await transaction(async (q) => {
    const rows = await q(
      `UPDATE users SET password_hash = $2, auth_salt = $3, private_key = $4, temporary_password = false,
         public_key = coalesce($5, public_key), recovery_key = coalesce($6, recovery_key)
       WHERE id = $1 AND password_hash = $7 RETURNING id`,
      [req.user.id, hash, salt, privateKey, fresh?.publicKey ?? null, fresh?.recoveryKey ?? null, req.user.password_hash]);
    if (!rows.length) fail(409, 'La password è appena stata cambiata da un altro dispositivo.');
    return fresh && req.user.public_key ? resetUserKeys(q, req.user.id) : [];
  });
  await deleteMedia(files);
  await endSessions(req.user.id, req.user.session);
  if (fresh) notify(await contactsOf(req.user.id), 'conversations');
  res.json({ ok: true });
});

api.put('/me/recovery', limitPassword, async (req, res) => {
  const recoveryKey = base64(req.body?.recoveryKey, 100, 400);
  await checkPassword(req, 'Password non corretta.');
  await query('UPDATE users SET recovery_key = $2 WHERE id = $1 AND public_key = $3',
    [req.user.id, recoveryKey, req.user.public_key]);
  res.json({ ok: true });
});

// Elimina sempre e solo l'utente della sessione: non accetta un id dal client.
api.delete('/me', limitPassword, async (req, res) => {
  await checkPassword(req, 'Password non corretta.');
  await deleteUser(req.user.id);
  res.clearCookie('session', cookieOptions(req)).json({ ok: true });
});

/* ---------- Amicizie ---------- */

api.get('/friends', async (req, res) => {
  const rows = await query(
    `SELECT f.id, f.accepted, f.requester_id = $1 AS outgoing, u.nickname, u.id AS "userId", u.public_key IS NOT NULL AS ready,
       c.id AS "chatId"
     FROM friendships f
     JOIN users u ON u.id = CASE WHEN f.requester_id = $1 THEN f.addressee_id ELSE f.requester_id END
     LEFT JOIN conversations c ON c.user_a = least(f.requester_id, f.addressee_id) AND c.user_b = greatest(f.requester_id, f.addressee_id)
     WHERE $1 IN (f.requester_id, f.addressee_id) ORDER BY lower(u.nickname)`, [req.user.id]);
  const pick = (test) => rows.filter(test).map(({ id, nickname }) => ({ id, nickname }));
  res.json({
    friends: rows.filter((r) => r.accepted).map(({ id, nickname, userId, ready, chatId }) => ({ id, nickname, userId, ready, chatId })),
    incoming: pick((r) => !r.accepted && !r.outgoing),
    outgoing: pick((r) => !r.accepted && r.outgoing),
  });
});
// Cerca per inizio del nickname. Chi non vuole comparire si trova solo scrivendo il nickname completo.
// L'email non viene mai restituita.
const MAX_FOUND = 20;
api.get('/users/search', limitByUser(60, 1), async (req, res) => {
  const start = text(req.query.q).normalize('NFKC').replace(/^@/, '').replace(/\s+/g, ' ').trim();
  if (start.length < 2) fail(400, 'Scrivi almeno 2 caratteri del nickname.');
  const rows = await query(
    `SELECT u.nickname, f.id AS "friendshipId",
       CASE WHEN f.id IS NULL THEN 'none' WHEN f.accepted THEN 'friend' WHEN f.requester_id = $1 THEN 'outgoing' ELSE 'incoming' END AS state
     FROM users u LEFT JOIN friendships f ON least(f.requester_id, f.addressee_id) = least(u.id, $1)
       AND greatest(f.requester_id, f.addressee_id) = greatest(u.id, $1)
     WHERE u.id <> $1 AND (lower(u.nickname) = lower($2) OR (u.searchable AND starts_with(lower(u.nickname), lower($2))))
     ORDER BY lower(u.nickname) = lower($2) DESC, lower(u.nickname) LIMIT $3`, [req.user.id, start, MAX_FOUND + 1]);
  res.json({ users: rows.slice(0, MAX_FOUND), more: rows.length > MAX_FOUND });
});
const friendsChanged = (...users) => { notify(users, 'friends'); notify(users, 'conversations'); };

api.post('/friends', limitByUser(60, 60), async (req, res) => {
  const who = text(req.body?.user).normalize('NFKC').replace(/^@/, '').toLowerCase();
  const [target] = await query('SELECT id FROM users WHERE email = $1 OR lower(nickname) = $1', [who]);
  if (!target) fail(404, 'Nessun utente con questa email o nickname.');
  if (target.id === req.user.id) fail(400, 'Non puoi aggiungere te stesso.');
  const accepted = await transaction(async (q) => {
    const [created] = await q(
      'INSERT INTO friendships (requester_id, addressee_id) VALUES ($1, $2) ON CONFLICT DO NOTHING RETURNING id',
      [req.user.id, target.id]);
    if (created) return false;
    // Se l'altro utente aveva già inviato una richiesta, la accetta.
    const [updated] = await q(
      `UPDATE friendships SET accepted = true
       WHERE requester_id = $1 AND addressee_id = $2 AND NOT accepted RETURNING id`, [target.id, req.user.id]);
    if (!updated) fail(409, 'Siete già amici oppure hai già inviato una richiesta.');
    await ensureDirect(q, req.user.id, target.id);
    return true;
  });
  friendsChanged(target.id, req.user.id);
  if (!accepted) pushSoon([target.id], 'requests', unread);
  res.status(201).json({ accepted });
});

// Le richieste ricevute sono state mostrate nella rubrica.
api.post('/friends/seen', async (req, res) => {
  await query('UPDATE friendships SET seen = true WHERE addressee_id = $1 AND NOT seen', [req.user.id]);
  res.json({ ok: true });
});

api.post('/friends/:id/accept', async (req, res) => {
  const requester = await transaction(async (q) => {
    const [row] = await q(
      `UPDATE friendships SET accepted = true WHERE id = $1 AND addressee_id = $2 AND NOT accepted
       RETURNING requester_id`, [id(req.params.id), req.user.id]);
    if (!row) fail(404, 'Richiesta non trovata.');
    await ensureDirect(q, row.requester_id, req.user.id);
    return row.requester_id;
  });
  friendsChanged(requester, req.user.id);
  res.json({ ok: true });
});

// Rifiuta una richiesta, annulla quella inviata o rimuove un amico.
api.delete('/friends/:id', async (req, res) => {
  const [row] = await query(
    `DELETE FROM friendships WHERE id = $1 AND $2 IN (requester_id, addressee_id)
     RETURNING requester_id, addressee_id`, [id(req.params.id), req.user.id]);
  if (!row) fail(404, 'Richiesta non trovata.');
  friendsChanged(row.requester_id, row.addressee_id);
  res.json({ ok: true });
});

api.use(conversations);
api.use(push);

/* ---------- Amministrazione ---------- */

const admin = express.Router();
api.use('/admin', admin);
admin.use((req, res, next) => {
  if (!req.user.is_admin) fail(403, 'Area riservata agli amministratori.');
  next();
});

// Solo conteggi e dimensioni: il contenuto delle chat è cifrato e resta illeggibile anche da qui.
admin.get('/overview', async (req, res) => {
  const [counts] = await query(
    `SELECT (SELECT count(*)::int FROM users) AS users,
       (SELECT count(*)::int FROM users WHERE is_admin) AS admins,
       (SELECT count(*)::int FROM users WHERE locked_until > now()) AS locked,
       (SELECT count(*)::int FROM conversations WHERE user_a IS NULL) AS groups,
       (SELECT count(*)::int FROM messages) AS messages,
       (SELECT coalesce(sum(media_size), 0)::float8 FROM messages) AS "mediaBytes",
       pg_database_size(current_database())::float8 AS "databaseBytes"`);
  const disk = await fs.statfs(MEDIA_DIR);
  res.json({
    ...counts, online: onlineUsers().length, registrationOpen: await registrationOpen(),
    diskFree: disk.bavail * disk.bsize, diskTotal: disk.blocks * disk.bsize,
    maxUploadMb: MAX_UPLOAD_MB, maxStorageMb: MAX_STORAGE_MB,
  });
});

admin.patch('/settings', async (req, res) => {
  const open = req.body?.registrationOpen;
  if (typeof open !== 'boolean') fail(400, 'Impostazione non valida.');
  await query('UPDATE server_settings SET registration_open = $1', [open]);
  res.json({ ok: true });
});

admin.get('/users', async (req, res) => {
  const online = new Set(onlineUsers());
  const users = await query(
    `SELECT u.id, u.email, u.nickname, u.is_admin AS "isAdmin", u.created_at AS "createdAt", u.last_login_at AS "lastLoginAt",
       CASE WHEN u.locked_until > now() THEN u.locked_until END AS "lockedUntil",
       u.temporary_password AS "temporaryPassword", coalesce(f.bytes, 0)::float8 AS "mediaBytes"
     FROM users u LEFT JOIN (
       SELECT coalesce(owner_id, sender_id) AS user_id, sum(media_size) AS bytes FROM messages GROUP BY 1
     ) f ON f.user_id = u.id ORDER BY lower(u.nickname)`);
  res.json(users.map((u) => ({ ...u, online: online.has(u.id) })));
});

admin.post('/users', async (req, res) => {
  const { auth, salt } = validAuth(req.body);
  const { email, nickname, isAdmin } = req.body;
  res.status(201).json({
    id: await createUser({ email, nickname, secret: auth, salt, isAdmin: isAdmin === true, temporary: true }),
  });
});

admin.patch('/users/:id', async (req, res) => {
  const userId = id(req.params.id);
  const isAdmin = req.body?.isAdmin;
  if (typeof isAdmin !== 'boolean') fail(400, 'Richiesta non valida.');
  if (userId === req.user.id) fail(400, 'Non puoi cambiare il tuo ruolo: chiedi a un altro amministratore.');
  await transaction(async (q) => {
    await q('SELECT pg_advisory_xact_lock(1)'); // due admin che si tolgono il ruolo a vicenda: vale solo il primo
    const [me] = await q('SELECT is_admin FROM users WHERE id = $1', [req.user.id]);
    if (!me?.is_admin) fail(403, 'Area riservata agli amministratori.');
    const rows = await q('UPDATE users SET is_admin = $2 WHERE id = $1 RETURNING id', [userId, isAdmin]);
    if (!rows.length) fail(404, 'Utente non trovato.');
  });
  res.json({ ok: true });
});

admin.post('/users/:id/logout', async (req, res) => {
  const userId = id(req.params.id);
  if (userId === req.user.id) fail(400, 'Per uscire usa il pulsante Esci.');
  const [user] = await query('SELECT id FROM users WHERE id = $1', [userId]);
  if (!user) fail(404, 'Utente non trovato.');
  await endSessions(userId);
  res.json({ ok: true });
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

// Password temporanea: dà accesso all'account, ma non ai messaggi, per cui serve il codice di recupero.
admin.post('/users/:id/password', async (req, res) => {
  const userId = id(req.params.id);
  if (userId === req.user.id) fail(400, 'Per cambiare la tua password usa la pagina Impostazioni.');
  const { auth, salt } = validAuth(req.body);
  const hash = await hashPassword(auth);
  await transaction(async (q) => {
    const rows = await q(
      `UPDATE users SET password_hash = $2, auth_salt = $3, temporary_password = true, locked_until = NULL
       WHERE id = $1 RETURNING id`, [userId, hash, salt]);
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

app.get('/friends', (req, res) => res.redirect('/rubrica')); // vecchio indirizzo
// Il service worker decifra i messaggi da mostrare nelle notifiche con lo stesso codice delle pagine. Non tutti
// i browser gli permettono di importare moduli, quindi lo riceve in un file unico.
const PUBLIC = path.join(import.meta.dirname, '../public');
const parts = await Promise.all(['js/crypto.js', 'js/keystore.js', 'js/media.js', 'js/session.js', 'sw.js']
  .map((file) => fs.readFile(path.join(PUBLIC, file), 'utf8')));
const worker = `'use strict';\n(() => {\n${parts.join('\n').replace(/^import [^;]*;$/gm, '').replace(/^export /gm, '')}\n})();\n`;
app.get('/sw.js', (req, res) => res.set('Cache-Control', 'no-cache').type('text/javascript').send(worker));
app.use(express.static(PUBLIC, { extensions: ['html'], cacheControl: false }));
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

await fs.mkdir(MEDIA_DIR, { recursive: true });
await fs.rm(path.join(MEDIA_DIR, '.tmp'), { recursive: true, force: true }); // cartella usata da una versione precedente
await migrate();
await setupPush();
const [{ value: serverSecret }] = await query('SELECT value FROM server_secret');
const [{ n: admins }] = await query('SELECT count(*)::int AS n FROM users WHERE is_admin');
if (!admins) {
  try {
    const secret = process.env.ADMIN_PASSWORD || '';
    if (secret.length < 8) fail(400, 'ADMIN_PASSWORD deve avere almeno 8 caratteri (attenzione al simbolo $ nel file .env).');
    await createUser({ email: process.env.ADMIN_EMAIL, nickname: 'admin', secret, isAdmin: true });
  } catch (err) { throw new Error(`Amministratore iniziale non creato: ${err.message}`); }
  console.log('Amministratore iniziale creato.');
}
// Emergenza: un amministratore bloccato rientra senza aspettare. Vale solo all'avvio, così il blocco
// continua a proteggere l'account anche se ci si dimentica la variabile attiva.
const unlock = (process.env.ADMIN_UNLOCK || 'off').trim().toLowerCase();
if (unlock === 'on') {
  const unlocked = await transaction(async (q) => {
    await q('DELETE FROM login_failures WHERE user_id IN (SELECT id FROM users WHERE is_admin)');
    return q('UPDATE users SET locked_until = NULL WHERE is_admin AND locked_until > now() RETURNING id');
  });
  console.log(`ADMIN_UNLOCK=on: amministratori sbloccati: ${unlocked.length}. Ora rimetti ADMIN_UNLOCK=off.`);
} else if (unlock !== 'off') console.warn('ADMIN_UNLOCK accetta solo "on" oppure "off": valore ignorato.');
await deleteStaleUploads();
setInterval(() => deleteStaleUploads().catch((err) => console.error(err)), 3600000).unref();
const server = app.listen(PORT, () => console.log(`In ascolto sulla porta ${PORT}`));

for (const signal of ['SIGTERM', 'SIGINT']) {
  process.on(signal, () => {
    closeAllStreams();
    server.close(async () => { await pool.end(); process.exit(0); });
    setTimeout(() => process.exit(0), 5000).unref();
  });
}
