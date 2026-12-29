// Prova l'applicazione in esecuzione dall'esterno, con la stessa crittografia usata dal browser.
// Variabili: BASE_URL, ADMIN_EMAIL, ADMIN_PASSWORD. Usare solo su un'istanza di prova.
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import vm from 'node:vm';
import * as c from '../public/js/crypto.js';
import { ChatSession } from '../public/js/session.js';
import { detectType, downloadName, shortName, mediaCaption } from '../public/js/media.js';
import { exportChats, importChats } from '../public/js/archive.js';
import { validEndpoint, newPushKeys, pushRequest } from '../src/webpush.js';
import { createZip, openZip } from '../public/js/zip.js';

const BASE = process.env.BASE_URL || 'http://localhost:8080';
const run = Date.now().toString(36);
const PASSWORD = 'password-di-prova';
const SECRET = 'MESSAGGIO-SEGRETO'; // la CI verifica che non compaia mai nel database né nei file
const PNG = new Uint8Array(Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64'));

// Un IP diverso per ogni client, così i limiti per IP non si sommano tra i test.
const randomIp = () => `10.${[0, 0, 0].map(() => Math.floor(Math.random() * 256)).join('.')}`;
const email = (name) => `${name}-${run}@example.com`;
const nick = (name) => `${name}-${run}`;
const denied = (status) => (err) => { assert.equal(err.status, status, err.message); return true; };

class Client {
  constructor(ip = randomIp()) { this.ip = ip; this.cookie = ''; this.sent = []; }
  async call(method, path, body, headers = {}) {
    const raw = body instanceof Uint8Array;
    const data = raw ? body : body && JSON.stringify(body);
    if (data) this.sent.push(Buffer.from(data).toString('latin1'));
    const res = await fetch(BASE + path, {
      method, redirect: 'manual', body: data,
      headers: {
        'X-Requested-With': 'chiacchiere', 'X-Forwarded-For': this.ip, Cookie: this.cookie,
        ...(body && { 'Content-Type': raw ? 'application/octet-stream' : 'application/json' }), ...headers,
      },
    });
    const cookie = res.headers.getSetCookie()[0];
    if (cookie) { this.cookie = cookie.split(';')[0]; this.setCookie = cookie; }
    const bytes = Buffer.from(await res.arrayBuffer());
    let json; try { json = JSON.parse(bytes); } catch { /* non JSON */ }
    return { status: res.status, json, data: bytes, headers: res.headers };
  }
  async ok(...args) {
    const res = await this.call(...args);
    assert.ok(res.status < 300, `${args[0]} ${args[1]} -> ${res.status} ${res.data}`);
    return res.json;
  }
  // Stessa interfaccia della funzione api() del browser.
  api = async (path, { method = 'GET', body, raw, bytes } = {}) => {
    const res = await this.call(method, `/api${path}`, raw || body);
    if (res.status >= 300) throw Object.assign(new Error(res.json?.error), { status: res.status });
    return bytes ? new Uint8Array(res.data) : res.json;
  };
  async open(secret) {
    this.me = await this.ok('GET', '/api/me');
    this.id = this.me.id;
    this.known = new Map();
    this.changed = [];
    this.session = new ChatSession({
      api: this.api, me: this.me, privateKey: await c.importSecret(secret),
      pins: { get: async (u) => this.known.get(u) || [], set: async (u, k) => { this.known.set(u, k); } },
      onKeyChange: (u) => { this.changed.push(u); },
    });
    return this;
  }
}
async function identityFor(password) {
  const salt = c.newSalt();
  const { auth, key } = await c.derivePassword(password, salt);
  const { publicKey, secret } = await c.createIdentity();
  const code = c.newRecoveryCode();
  return { secret, code, body: { auth, salt, publicKey, privateKey: await c.lockSecret(secret, key, publicKey),
    recoveryKey: await c.lockSecret(secret, await c.recoveryKey(code), publicKey) } };
}
async function register(name) {
  const client = new Client();
  const identity = await identityFor(PASSWORD);
  await client.ok('POST', '/api/register', { email: email(name), nickname: nick(name), ...identity.body });
  await client.open(identity.secret);
  return Object.assign(client, { name, identity });
}
const registerAll = (...names) => Promise.all(names.map(register));
async function login(client, name, password = PASSWORD) {
  const { salt } = (await client.call('POST', '/api/prelogin', { email: email(name) })).json;
  return client.call('POST', '/api/login', { email: email(name), auth: (await c.derivePassword(password, salt)).auth });
}
async function befriend(a, b) {
  await a.ok('POST', '/api/friends', { user: nick(b.name) });
  const { incoming } = await b.ok('GET', '/api/friends');
  await b.ok('POST', `/api/friends/${incoming.find((r) => r.nickname === nick(a.name)).id}/accept`);
  await Promise.all([a.session.load(), b.session.load()]);
}
const direct = (a, b) => a.session.chats.find((chat) => chat.other?.id === b.id)?.id;
const read = async (client, chat) => {
  await client.session.load();
  return (await client.session.messages(chat)).messages;
};
const texts = async (client, chat) => (await read(client, chat)).map((m) => (m.error ? '<illeggibile>' : m.text));
async function adminClient() {
  const client = new Client();
  const { salt } = await client.ok('POST', '/api/prelogin', { email: process.env.ADMIN_EMAIL });
  const fresh = c.newSalt();
  const auth = async (s) => (await c.derivePassword(process.env.ADMIN_PASSWORD, s)).auth;
  await client.ok('POST', '/api/login', salt
    ? { email: process.env.ADMIN_EMAIL, auth: await auth(salt) }
    : { email: process.env.ADMIN_EMAIL, auth: process.env.ADMIN_PASSWORD, upgrade: { salt: fresh, auth: await auth(fresh) } });
  client.auth = await auth(salt || fresh);
  return client;
}
const admin = await adminClient();
const temporary = async (password) => {
  const salt = c.newSalt();
  return { salt, auth: (await c.derivePassword(password, salt)).auth };
};

/* ---------- Account ---------- */

test('le pagine si aprono e le API richiedono il login', async () => {
  const guest = new Client();
  for (const page of ['/', '/login', '/rubrica', '/settings', '/admin']) {
    const res = await guest.call('GET', page);
    assert.equal(res.status, 200, page);
    assert.match(res.data.toString(), /Chiacchiere/);
  }
});

test('registrazione: dati validi, email e nickname unici, cookie protetto', async () => {
  const u = await register('reg');
  assert.match(u.setCookie, /HttpOnly/i);
  assert.doesNotMatch(u.setCookie, /Secure/i);
  const { body } = await identityFor(PASSWORD);
  const post = (extra) => new Client().call('POST', '/api/register', { email: email('x'), nickname: nick('x'), ...body, ...extra });
  assert.equal((await post({ email: email('REG').toUpperCase() })).status, 409);
  assert.equal((await post({ nickname: nick('REG') })).status, 409);
  assert.equal((await post({ email: 'non-valida' })).status, 400);
  assert.equal((await post({ auth: 'password-in-chiaro' })).status, 400);
  assert.equal((await post({ publicKey: "'; DROP TABLE users" })).status, 400);
  const sneaky = new Client();
  await sneaky.ok('POST', '/api/register', { email: email('sneaky'), nickname: nick('sneaky'), ...body, isAdmin: true });
  assert.equal((await sneaky.ok('GET', '/api/me')).isAdmin, false);
  const https = new Client();
  await https.call('POST', '/api/login', { email: email('reg'), auth: u.identity.body.auth }, { 'X-Forwarded-Proto': 'https' });
  assert.match(https.setCookie, /Secure/i, 'dietro HTTPS il cookie deve essere Secure');
});

test('prelogin: per le email inesistenti un sale stabile, senza rivelarlo', async () => {
  const guest = new Client();
  const ask = () => guest.ok('POST', '/api/prelogin', { email: 'nessuno@example.com' });
  const [a, b] = [await ask(), await ask()];
  assert.deepEqual(a, b);
  assert.match(a.salt, /^[\w-]{22}$/);
});

test('le richieste da altri siti sono rifiutate', async () => {
  const u = await register('csrf');
  assert.equal((await u.call('POST', '/api/logout', undefined, { 'X-Requested-With': '' })).status, 403);
});

test("3 errori dallo stesso IP bloccano l'utente per 1 ora, l'admin sblocca", async () => {
  await register('nora');
  const [ip1, ip2] = [new Client('198.51.100.1'), new Client('198.51.100.2')];
  assert.equal((await login(ip1, 'nora', 'errata')).status, 401);
  assert.equal((await login(ip1, 'nora', 'errata')).status, 401);
  assert.equal((await login(ip2, 'nora', 'errata')).status, 401, 'altro IP: conteggio separato');
  assert.equal((await login(ip1, 'nora')).status, 200, 'il login corretto azzera il conteggio');
  for (const expected of [401, 401, 423]) assert.equal((await login(ip1, 'nora', 'errata')).status, expected);
  assert.equal((await login(ip2, 'nora')).status, 423, 'bloccato da ogni IP, anche con la password giusta');
  const user = (await admin.ok('GET', '/api/admin/users')).find((u) => u.email === email('nora'));
  const minutes = (new Date(user.lockedUntil) - Date.now()) / 60000;
  assert.ok(minutes > 58 && minutes < 61, `blocco di ${minutes} minuti`);
  await admin.ok('POST', `/api/admin/users/${user.id}/unlock`);
  assert.equal((await login(ip2, 'nora')).status, 200);
});

test('i tentativi simultanei e IPv6 diversi non aggirano il blocco', async () => {
  await registerAll('otto', 'zeno');
  const bot = new Client('198.51.100.9');
  const results = await Promise.all(Array.from({ length: 12 }, () => bot.call('POST', '/api/login', { email: email('otto'), auth: 'errata' })));
  assert.equal(results.filter((r) => r.status === 401).length, 2);
  assert.equal(results.filter((r) => r.status === 423).length, 10);
  const statuses = [];
  for (const ip of ['2001:db8:1:2::1', '2001:db8:1:2:aaaa::2', '2001:db8:1:2:ffff:1:2:3']) {
    statuses.push((await login(new Client(ip), 'zeno', 'errata')).status);
  }
  assert.deepEqual(statuses, [401, 401, 423]);
});

test('i limiti fermano registrazioni e password tentate a raffica', async () => {
  const bot = new Client();
  const spam = await Promise.all(Array.from({ length: 25 }, () => bot.call('POST', '/api/register', { email: 'x' })));
  assert.equal(spam.filter((r) => r.status === 429).length, 5);
  const spray = await Promise.all(Array.from({ length: 35 }, (_, i) =>
    bot.call('POST', '/api/login', { email: `nessuno${i}-${run}@example.com`, auth: 'x' })));
  assert.equal(spray.filter((r) => r.status === 429).length, 5);
  assert.ok(Number(spray.find((r) => r.status === 429).headers.get('retry-after')) > 0);
  const u = await register('yuri');
  const guesses = await Promise.all(Array.from({ length: 12 }, () => u.call('DELETE', '/api/me', { currentAuth: 'errata' })));
  assert.equal(guesses.filter((r) => r.status === 429).length, 2);
});

test('impostazioni: nickname, testo e sfondo', async () => {
  const u = await register('mara');
  await u.ok('PATCH', '/api/me', { nickname: nick('mara2'), textSize: 'large', chatBackground: '#a1b2c3' });
  const me = await u.ok('GET', '/api/me');
  assert.deepEqual([me.nickname, me.textSize, me.chatBackground], [nick('mara2'), 'large', '#a1b2c3']);
  for (const bad of [{ textSize: 'enorme' }, { chatBackground: 'url(x)' }, { chatBackground: ['#ffffff'] }, { nickname: 'ad\u200bmin' }]) {
    assert.equal((await u.call('PATCH', '/api/me', bad)).status, 400);
  }
  assert.equal((await u.call('PATCH', '/api/me', { nickname: 'ａｄｍｉｎ' })).status, 409, 'imitazione di admin');
});

test('nickname: unico anche con maiuscole, larghezze, spazi e registrazioni simultanee', async () => {
  const { body } = await identityFor(PASSWORD);
  const post = (mail, nickname) => new Client().call('POST', '/api/register', { email: email(mail), nickname, ...body });
  assert.equal((await post('unico', `Tè Verde ${run}`)).status, 201);
  for (const [i, same] of [`tè verde ${run}`, `TÈ VERDE ${run}`, `Te\u0300 Verde ${run}`, `Tè   Verde ${run}`, `Ｔè\u00a0Verde ${run} `].entries()) {
    assert.equal((await post(`unico-${i}`, same)).status, 409, same);
  }
  const race = await Promise.all(Array.from({ length: 6 }, (_, i) => post(`gara-${i}`, i % 2 ? nick('gara') : nick('GARA'))));
  assert.deepEqual(race.map((r) => r.status).sort(), [201, 409, 409, 409, 409, 409]);
  const u = await register('unico-altro');
  assert.equal((await u.call('PATCH', '/api/me', { nickname: `TÈ verde ${run}` })).status, 409);
  assert.equal((await admin.call('POST', '/api/admin/users', { email: email('unico-admin'), nickname: `tè verde ${run}`, ...await temporary(PASSWORD) })).status, 409);
});

test('ricerca: per inizio del nickname, rispettando chi non vuole comparire', async () => {
  const [me, a, b, hidden] = await registerAll('cercatore', 'tex1', 'tex2', 'tex3');
  const rename = (u, n) => u.ok('PATCH', '/api/me', { nickname: `${n}_${run}` });
  await Promise.all([rename(a, 'Tex%uno'), rename(b, 'tex%due'), rename(hidden, 'tex%tre')]);
  await hidden.ok('PATCH', '/api/me', { searchable: false });
  assert.equal((await hidden.ok('GET', '/api/me')).searchable, false);
  const find = async (q, who = me) => (await who.ok('GET', `/api/users/search?q=${encodeURIComponent(q)}`)).users;
  const names = async (...args) => (await find(...args)).map((u) => u.nickname);
  assert.deepEqual(await names('@TEX%'), [`tex%due_${run}`, `Tex%uno_${run}`]);
  assert.deepEqual(await names('tex%t'), [], 'nascosto: niente ricerca parziale');
  assert.deepEqual(await names(`@tex%tre_${run}`), [`tex%tre_${run}`], 'nascosto: solo nickname completo');
  assert.deepEqual(await names('tex%', a), [`tex%due_${run}`], 'non trova sé stessi');
  assert.deepEqual(await names('%%'), [], 'nessun carattere jolly');
  assert.deepEqual(await names(email('tex1')), [], "l'email non è cercabile");
  assert.deepEqual(Object.keys((await find('tex%'))[0]).sort(), ['friendshipId', 'nickname', 'state']);
  for (const bad of ['', '@', '@t']) assert.equal((await me.call('GET', `/api/users/search?q=${bad}`)).status, 400);
  assert.equal((await me.call('PATCH', '/api/me', { searchable: 'no' })).status, 400);

  await me.ok('POST', '/api/friends', { user: `@tex%tre_${run}` });
  assert.equal((await find(`tex%tre_${run}`))[0].state, 'outgoing');
  const [incoming] = await find(nick('cercatore'), hidden);
  assert.equal(incoming.state, 'incoming');
  await hidden.ok('POST', `/api/friends/${incoming.friendshipId}/accept`);
  assert.equal((await find(`tex%tre_${run}`))[0].state, 'friend');
});

test('amministrazione: crea ed elimina utenti, sempre almeno un admin', async () => {
  const me = await admin.ok('GET', '/api/me');
  const { id } = await admin.ok('POST', '/api/admin/users', { email: email('sara'), nickname: nick('sara'), ...await temporary(PASSWORD) });
  const sara = new Client();
  assert.equal((await login(sara, 'sara')).status, 200);
  assert.equal((await sara.ok('GET', '/api/me')).temporaryPassword, true);
  assert.equal((await sara.call('GET', '/api/admin/users')).status, 403);
  const { body } = await identityFor(PASSWORD);
  assert.equal((await sara.call('PUT', '/api/me/keys', body)).status, 409, 'prima va cambiata la password temporanea');
  await admin.ok('DELETE', `/api/admin/users/${id}`);
  assert.equal((await sara.call('GET', '/api/me')).status, 401, 'la sessione cade subito');
  assert.equal((await admin.call('DELETE', `/api/admin/users/${me.id}`)).status, 400);
  assert.equal((await admin.call('DELETE', '/api/me', { currentAuth: admin.auth })).status, 409);
});

test('amministrazione: riepilogo, ruoli e disconnessione', async () => {
  const [u, other] = await registerAll('ruolo', 'ruolo2');
  const find = async (who) => (await admin.ok('GET', '/api/admin/users')).find((x) => x.id === who.id);
  const row = await find(u);
  assert.deepEqual([row.isAdmin, row.online, row.mediaBytes, row.temporaryPassword], [false, false, 0, false]);
  assert.ok(Date.now() - new Date(row.lastLoginAt) < 60000);
  const overview = await admin.ok('GET', '/api/admin/overview');
  assert.ok(overview.users >= 3 && overview.admins >= 1 && overview.diskTotal >= overview.diskFree && overview.databaseBytes > 0);

  const me = await admin.ok('GET', '/api/me');
  assert.equal((await admin.call('PATCH', `/api/admin/users/${me.id}`, { isAdmin: false })).status, 400);
  assert.equal((await admin.call('PATCH', `/api/admin/users/${u.id}`, { isAdmin: 'true' })).status, 400);
  assert.equal((await admin.call('PATCH', '/api/admin/users/2147483647', { isAdmin: true })).status, 404);
  for (const x of [u, other]) await admin.ok('PATCH', `/api/admin/users/${x.id}`, { isAdmin: true });
  // Due admin che si tolgono il ruolo a vicenda: ne resta sempre uno.
  const results = await Promise.all([[u, other], [other, u]].map(([a, b]) => a.call('PATCH', `/api/admin/users/${b.id}`, { isAdmin: false })));
  assert.deepEqual(results.map((r) => r.status).sort(), [200, 403]);
  for (const x of [u, other]) await admin.ok('PATCH', `/api/admin/users/${x.id}`, { isAdmin: false });
  assert.equal((await u.call('GET', '/api/admin/users')).status, 403, 'il ruolo cade subito');

  await admin.ok('POST', `/api/admin/users/${u.id}/logout`);
  assert.equal((await u.call('GET', '/api/me')).status, 401);
  assert.equal((await login(u, 'ruolo')).status, 200, 'può rientrare');
});

test("registrazioni chiuse: solo l'admin crea account", async () => {
  const { body } = await identityFor(PASSWORD);
  const post = () => new Client().call('POST', '/api/register', { email: email('chiuso'), nickname: nick('chiuso'), ...body });
  assert.equal((await admin.call('PATCH', '/api/admin/settings', { registrationOpen: 'no' })).status, 400);
  await admin.ok('PATCH', '/api/admin/settings', { registrationOpen: false });
  try {
    assert.deepEqual(await new Client().ok('GET', '/api/registration'), { open: false });
    assert.equal((await post()).status, 403);
    const { id } = await admin.ok('POST', '/api/admin/users', { email: email('invitato'), nickname: nick('invitato'), ...await temporary(PASSWORD) });
    assert.ok(id);
  } finally { await admin.ok('PATCH', '/api/admin/settings', { registrationOpen: true }); }
  assert.equal((await post()).status, 201);
});

test('PWA: manifesto, icone e service worker', async () => {
  const guest = new Client();
  const res = await guest.call('GET', '/manifest.webmanifest');
  assert.match(res.headers.get('content-type'), /application\/manifest\+json/);
  assert.equal(res.json.display, 'standalone');
  for (const icon of [...res.json.icons, { src: '/icons/apple-touch-icon.png', sizes: '180x180', type: 'image/png' }]) {
    const { status, data } = await guest.call('GET', icon.src);
    assert.equal(status, 200, icon.src);
    if (icon.type === 'image/png') assert.equal(`${data.readUInt32BE(16)}x${data.readUInt32BE(20)}`, icon.sizes, icon.src);
  }
  const worker = await guest.call('GET', '/sw.js');
  assert.match(worker.headers.get('content-type'), /javascript/);
  for (const [, path] of worker.data.toString().match(/FILES = \[(.*?)\]/)[1].matchAll(/'(.*?)'/g)) {
    assert.equal((await guest.call('GET', path)).status, 200, path);
  }
  // È un file unico, senza moduli: deve avviarsi così com'è e reagire a tutti gli eventi.
  const events = [];
  const self = { addEventListener: (name) => events.push(name) };
  vm.runInNewContext(worker.data.toString(), { self, crypto: globalThis.crypto, TextEncoder, indexedDB: { open: () => ({}) } });
  assert.deepEqual(events.sort(), ['activate', 'fetch', 'install', 'message', 'notificationclick', 'push']);
  for (const [, path] of worker.data.toString().matchAll(/'(\/icons\/[^']+)'/g)) {
    assert.equal((await guest.call('GET', path)).status, 200, path);
  }
});

test('il logout chiude la sessione', async () => {
  const u = await register('tina');
  const old = u.cookie;
  await u.ok('POST', '/api/logout');
  u.cookie = old;
  assert.equal((await u.call('GET', '/api/me')).status, 401);
});

/* ---------- Cifratura ---------- */

test('chat a due: solo tra amici, cifrata, il server non vede mai testo, file o password', async () => {
  const [a, b, x] = await registerAll('anna', 'bruno', 'xavier');
  assert.deepEqual(await a.session.load(), []);
  await befriend(a, b);
  const chat = direct(a, b);
  const text = `${SECRET} per <b>Bruno</b>`;
  await a.session.send(chat, text);
  await b.session.send(chat, '', { name: `${SECRET}.png`, bytes: PNG });
  const [first, photo] = await read(b, chat);
  assert.deepEqual([first.text, first.from, first.mine], [text, nick('anna'), false]);
  assert.equal(photo.media.type, 'image/png');
  const [, seen] = await read(a, chat);
  assert.deepEqual(await a.session.download(seen), PNG);

  const traffic = [...a.sent, ...b.sent].join('\n');
  for (const secret of [SECRET, PASSWORD, Buffer.from(PNG).toString('latin1'), a.identity.code]) assert.ok(!traffic.includes(secret));
  const raw = (await a.call('GET', `/api/conversations/${chat}/messages`)).data.toString();
  assert.ok(!raw.includes(SECRET) && !raw.includes('image/png'));

  // Un estraneo non ottiene nemmeno i dati cifrati.
  for (const path of [`conversations/${chat}/messages`, `files/${photo.id}`]) {
    assert.ok([403, 404].includes((await x.call('GET', `/api/${path}`)).status));
  }
  assert.equal((await x.call('POST', `/api/conversations/${chat}/rekey`, { epoch: 2, keys: [] })).status, 403);

  // Finita l'amicizia la chat sparisce, ma torna leggibile se riprende.
  const { friends } = await a.ok('GET', '/api/friends');
  await a.ok('DELETE', `/api/friends/${friends[0].id}`);
  assert.deepEqual(await b.session.load(), []);
  assert.equal((await b.call('GET', `/api/conversations/${chat}/messages`)).status, 403);
  await befriend(b, a);
  assert.deepEqual(await texts(a, chat), [text, '']);
});

test('dati spostati, alterati o firmati con un altro mittente non si decifrano', async () => {
  const [a, b] = await registerAll('ada', 'ben');
  await befriend(a, b);
  const chat = direct(a, b);
  await a.session.send(chat, 'autentico');
  await b.session.load();
  const { messages: [m] } = await b.ok('GET', `/api/conversations/${chat}/messages`);
  const opened = async (changes) => (await b.session.decrypt({ ...m, ...changes })).error === true;
  assert.equal(await opened({}), false);
  assert.ok(await opened({ senderId: b.id }), 'mittente falsificato');
  assert.ok(await opened({ uid: crypto.randomUUID() }), 'messaggio riproposto come nuovo');
  assert.ok(await opened({ ciphertext: `A${m.ciphertext.slice(1)}` === m.ciphertext ? `B${m.ciphertext.slice(1)}` : `A${m.ciphertext.slice(1)}` }));
  assert.ok(await opened({ imported: true }));
});

test('se il server sostituisce una chiave pubblica, il cambio viene segnalato', async () => {
  const [a, b] = await registerAll('mitma', 'mitmb');
  await befriend(a, b);
  assert.deepEqual(a.changed, []);
  const fake = await c.createIdentity();
  const real = a.session.api;
  a.session.api = async (path, options) => {
    const data = await real(path, options);
    if (path === '/conversations' && !options) for (const m of data[0].members) if (m.id === b.id) m.publicKey = fake.publicKey;
    return data;
  };
  await a.session.load();
  assert.deepEqual(a.changed, [b.id]);
  const codes = await Promise.all([c.securityCode(a.me.publicKey, fake.publicKey), c.securityCode(b.me.publicKey, a.me.publicKey),
    c.securityCode(a.me.publicKey, b.me.publicKey)]);
  assert.notEqual(codes[0], codes[1]);
  assert.equal(codes[1], codes[2]);
  assert.match(codes[1], /^(\d{5} ){11}\d{5}$/);
});

test('gruppi: chi entra non legge il passato, chi esce non legge il futuro', async () => {
  const [a, b, d, e] = await registerAll('ga', 'gb', 'gd', 'ge');
  await befriend(a, b);
  await befriend(a, d);
  await befriend(a, e);
  const group = await a.session.createGroup(`${SECRET} vacanze`, [b.id, d.id]);
  assert.equal((await b.session.load()).find((g) => g.id === group).title, `${SECRET} vacanze`);
  assert.ok(!(await b.call('GET', '/api/conversations')).data.toString().includes(SECRET));
  await a.session.send(group, 'uno');
  await d.session.load();
  await d.session.send(group, 'due');
  assert.deepEqual(await texts(b, group), ['uno', 'due']);
  assert.deepEqual((await read(b, group)).map((m) => m.from), [nick('ga'), nick('gd')]);

  // Entra Ge.
  await assert.rejects(b.session.addMembers(group, [e.id]), denied(403));
  await a.session.addMembers(group, [e.id]);
  await a.session.send(group, 'tre');
  assert.deepEqual(await texts(e, group), ['tre']);
  assert.equal((await e.session.load()).find((g) => g.id === group).title, `${SECRET} vacanze`);

  // Esce Gd, che conserva le vecchie chiavi.
  const oldKey = await d.session.chatKey((await d.session.load()).find((g) => g.id === group), 2);
  await assert.rejects(b.session.removeMember(group, d.id), denied(403));
  await a.session.removeMember(group, d.id);
  await b.session.load();
  await b.session.send(group, 'quattro');
  assert.deepEqual(await texts(e, group), ['tre', 'quattro']);
  assert.deepEqual(await texts(a, group), ['uno', 'due', 'tre', 'quattro']);
  assert.equal((await d.call('GET', `/api/conversations/${group}/messages`)).status, 403);
  await assert.rejects(d.session.send(group, 'intruso'), denied(403));
  const { messages } = await b.ok('GET', `/api/conversations/${group}/messages`);
  const last = messages.at(-1);
  await assert.rejects(c.openJson(oldKey, last.ciphertext, `messaggio|${group}|${last.epoch}|${last.senderId}|${last.uid}`));

  // Nome, uscita spontanea e passaggio dell'amministrazione.
  await assert.rejects(b.session.rename(group, 'x'), denied(403));
  await a.session.rename(group, 'Mare');
  assert.equal((await b.session.load()).find((g) => g.id === group).title, 'Mare');
  await a.session.removeMember(group, a.id);
  const left = (await b.session.load()).find((g) => g.id === group);
  assert.deepEqual(left.members.map((m) => [m.id, m.isAdmin]).sort((x, y) => x[0] - y[0]), [[b.id, true], [e.id, false]].sort((x, y) => x[0] - y[0]));
  await e.session.load();
  await e.session.send(group, 'cinque');
  assert.equal((await texts(b, group)).at(-1), 'cinque');
  assert.equal((await b.session.load()).find((g) => g.id === group).title, 'Mare');
});

test('gruppi: solo amici, e la nuova chiave deve coprire esattamente i membri', async () => {
  const [a, b, x] = await registerAll('ka', 'kb', 'kx');
  await befriend(a, b);
  await assert.rejects(a.session.createGroup('no', [x.id]), denied(403));
  const { id: group } = await a.ok('POST', '/api/conversations', { members: [b.id] });
  const wrapped = 'A'.repeat(80);
  const key = (u) => ({ userId: u.id, publicKey: u.me.publicKey, wrapped });
  const rekey = (keys, epoch = 1) => a.call('POST', `/api/conversations/${group}/rekey`, { epoch, keys }).then((r) => r.status);
  assert.equal(await rekey([key(a)]), 409, 'manca un membro');
  assert.equal(await rekey([key(a), key(b), key(x)]), 409, 'membro in più');
  assert.equal(await rekey([key(a), { ...key(b), publicKey: x.me.publicKey }]), 409, 'chiave pubblica di un altro');
  assert.equal(await rekey([key(a), key(b)], 5), 409);
  await a.session.load();
  await a.session.rekey(group, 'ok');
  assert.equal(await rekey([key(a), key(b)], 2), 409, 'nessun cambio necessario');
  const old = { uid: crypto.randomUUID(), epoch: 9, ciphertext: 'A'.repeat(60) };
  assert.equal((await a.call('POST', `/api/conversations/${group}/messages`, old)).status, 409);
});

test('invii simultanei durante il primo scambio di chiavi', async () => {
  const [a, b] = await registerAll('sima', 'simb');
  await befriend(a, b);
  const chat = direct(a, b);
  await Promise.all([a, b, a, b].map((u, i) => u.session.send(chat, `s${i}`)));
  assert.deepEqual((await texts(a, chat)).sort(), ['s0', 's1', 's2', 's3']);
  assert.deepEqual((await texts(b, chat)).sort(), ['s0', 's1', 's2', 's3']);
});

test('non letti, lettura e messaggi in tempo reale', async () => {
  const [a, b] = await registerAll('ida', 'luca');
  await befriend(a, b);
  const chat = direct(a, b);
  const abort = new AbortController();
  const res = await fetch(`${BASE}/api/events`, { headers: { Cookie: b.cookie }, signal: abort.signal });
  const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
  await reader.read();
  const sent = await a.session.send(chat, 'subito');
  let received = '';
  const timer = setTimeout(() => abort.abort(), 5000);
  while (!received.includes('event: message')) received += (await reader.read()).value;
  clearTimeout(timer);
  abort.abort();
  assert.equal((await b.session.load())[0].unread, 1);
  await b.ok('POST', `/api/conversations/${chat}/read`);
  assert.equal((await b.session.load())[0].unread, 0);
  assert.ok((await a.session.load())[0].members.find((m) => m.id === b.id).lastRead >= sent.id);
});

test('notifiche push: firma valida, nessun contenuto e solo verso i servizi noti', () => {
  const keys = newPushKeys();
  const endpoint = 'https://fcm.googleapis.com/fcm/send/abc';
  const request = pushRequest(endpoint, 'https://chat.example.com', keys);
  assert.equal(request.body, undefined);
  assert.equal(request.headers.Topic, undefined, 'con un argomento fisso Google trattiene gli avvisi ravvicinati');
  const [, jwt, k] = /^vapid t=(.+), k=(.+)$/.exec(request.headers.Authorization);
  assert.equal(k, keys.publicKey);
  const point = Buffer.from(k, 'base64url');
  assert.deepEqual([point.length, point[0]], [65, 4]);
  const key = crypto.createPublicKey({ format: 'jwk', key: { kty: 'EC', crv: 'P-256',
    x: point.subarray(1, 33).toString('base64url'), y: point.subarray(33).toString('base64url') } });
  const [head, claims, signature] = jwt.split('.');
  assert.ok(crypto.verify('sha256', Buffer.from(`${head}.${claims}`), { key, dsaEncoding: 'ieee-p1363' }, Buffer.from(signature, 'base64url')));
  const { aud, exp, sub } = JSON.parse(Buffer.from(claims, 'base64url'));
  assert.deepEqual([aud, sub], ['https://fcm.googleapis.com', 'https://chat.example.com']);
  assert.ok(exp > Date.now() / 1000 && exp < Date.now() / 1000 + 86400);
  for (const good of [endpoint, 'https://web.push.apple.com/x', 'https://updates.push.services.mozilla.com/wpush/v2/x', 'https://db5p.notify.windows.com/w/?token=x']) {
    assert.ok(validEndpoint(good), good);
  }
  for (const bad of ['http://fcm.googleapis.com/x', 'https://fcm.googleapis.com:8443/x', 'https://localhost/x', 'https://db:5432/', 'https://169.254.169.254/',
    'https://fcm.googleapis.com.evil.com/x', 'https://evilpush.apple.com/x', 'https://a@fcm.googleapis.com/x', 'x', null, ['https://fcm.googleapis.com/x']]) {
    assert.ok(!validEndpoint(bad), String(bad));
  }
});

test('notifiche push: iscrizione e riassunto dei messaggi non letti', async () => {
  const [a, b, d] = await registerAll('push1', 'push2', 'push3');
  await befriend(a, b);
  const chat = direct(a, b);
  assert.equal((await b.ok('GET', '/api/push')).publicKey.length, 87);
  const put = (endpoint, contact = 'https://chat.example.com') => b.call('PUT', '/api/push', { endpoint, contact });
  assert.equal((await put('https://169.254.169.254/x')).status, 400);
  assert.equal((await put(`https://fcm.googleapis.com/fcm/send/${run}`, 'non valido')).status, 400);
  // Iscrizione tolta prima di scrivere: il test non deve contattare servizi esterni.
  assert.equal((await put(`https://fcm.googleapis.com/fcm/send/${run}`)).status, 200);
  assert.equal((await put(`https://fcm.googleapis.com/fcm/send/${run}`)).status, 200, 'ripetibile');
  await b.ok('DELETE', '/api/push');
  assert.equal((await b.call('POST', '/api/push/test')).status, 409, 'prova senza iscrizione');
  const unread = async (u) => {
    const { count, chats, requests, messages } = await u.ok('GET', '/api/push/unread');
    assert.ok(messages.every((m) => m.ciphertext && !m.legacy), 'solo dati cifrati');
    return { count, chats, requests, ids: messages.map((m) => m.id) };
  };
  assert.deepEqual(await unread(b), { count: 0, chats: [], requests: 0, ids: [] });
  const one = await a.session.send(chat, 'uno');
  const two = await a.session.send(chat, 'due');
  assert.deepEqual(await unread(b), { count: 2, chats: [chat], requests: 0, ids: [two.id, one.id] });
  await b.session.load();
  const news = await b.ok('GET', '/api/push/unread');
  assert.deepEqual([news.me.id, news.messages[0].fresh, (await b.session.decrypt(news.messages[0])).text], [b.id, true, 'due']);
  assert.deepEqual((await d.ok('GET', '/api/push/unread')).messages, []);
  assert.equal((await a.ok('GET', '/api/push/unread')).count, 0, 'i propri messaggi non contano');
  assert.equal((await d.ok('GET', '/api/push/unread')).count, 0, 'gli altri non vedono nulla');
  await b.ok('POST', `/api/conversations/${chat}/read`);
  assert.equal((await b.ok('GET', '/api/push/unread')).count, 0);
});

test('notifiche push: le richieste di amicizia contano finché non si guardano', async () => {
  const [a, b, d] = await registerAll('rich1', 'rich2', 'rich3');
  const requests = async (u) => (await u.ok('GET', '/api/push/unread')).requests;
  await a.ok('POST', '/api/friends', { user: nick('rich2') });
  assert.deepEqual([await requests(a), await requests(b), await requests(d)], [0, 1, 0], 'solo per chi la riceve');
  assert.deepEqual((await b.ok('GET', '/api/push/unread')).from.map((r) => r.nickname), [nick('rich1')]);
  await a.ok('POST', '/api/friends/seen');
  assert.equal(await requests(b), 1, 'chi la invia non può segnarla come vista');
  await b.ok('POST', '/api/friends/seen');
  assert.equal(await requests(b), 0);
  await d.ok('POST', '/api/friends', { user: nick('rich2') });
  assert.equal(await requests(b), 1, 'solo la nuova');
  const { outgoing } = await d.ok('GET', '/api/friends');
  await d.ok('DELETE', `/api/friends/${outgoing[0].id}`);
  assert.equal(await requests(b), 0, 'annullata');
  await d.ok('POST', '/api/friends', { user: nick('rich2') });
  assert.equal((await b.ok('POST', '/api/friends', { user: nick('rich3') })).accepted, true);
  assert.equal(await requests(b), 0, 'accettata');
});

test('conferme di lettura: chi le disattiva non rivela nulla, ma i suoi non letti funzionano', async () => {
  const [a, b, d] = await registerAll('lett1', 'lett2', 'lett3');
  await befriend(a, b);
  await befriend(a, d);
  const chat = await a.session.createGroup('Letture', [b.id, d.id]);
  await Promise.all([b.session.load(), d.session.load()]);
  const seen = async (viewer, who) => (await viewer.session.load()).find((x) => x.id === chat).members.find((m) => m.id === who.id).lastRead;
  const readAll = (u) => u.ok('POST', `/api/conversations/${chat}/read`);
  const first = await a.session.send(chat, 'primo');
  await readAll(b);
  assert.equal(await seen(a, b), first.id);

  await b.ok('PATCH', '/api/me', { readReceipts: false });
  const second = await a.session.send(chat, 'secondo');
  const abort = new AbortController();
  const listen = async (u) => {
    const res = await fetch(`${BASE}/api/events`, { headers: { Cookie: u.cookie }, signal: abort.signal });
    const log = { text: '' };
    (async () => { for await (const part of res.body.pipeThrough(new TextDecoderStream())) log.text += part; })().catch(() => {});
    return log;
  };
  const [logA, logB] = await Promise.all([listen(a), listen(b)]);
  await readAll(b);
  await readAll(d);
  for (let i = 0; i < 50 && !logA.text.includes(`"userId":${d.id}`); i++) await new Promise((r) => setTimeout(r, 100));
  abort.abort();
  assert.ok(logA.text.includes(`"userId":${d.id}`), 'la lettura di chi le tiene attive arriva');
  assert.ok(!logA.text.includes(`"userId":${b.id}`), 'nessun evento per chi le ha disattivate');
  assert.ok(logB.text.includes(`"userId":${b.id}`), 'i propri dispositivi restano allineati');
  assert.equal(await seen(a, b), first.id, 'gli altri vedono solo la lettura precedente');
  assert.equal(await seen(a, d), second.id);
  assert.equal(await seen(b, b), second.id);
  assert.equal((await b.session.load()).find((x) => x.id === chat).unread, 0);

  await b.ok('PATCH', '/api/me', { readReceipts: true });
  assert.equal(await seen(a, b), first.id, 'riattivarle non rivela le letture passate');
  const third = await a.session.send(chat, 'terzo');
  await readAll(b);
  assert.equal(await seen(a, b), third.id);
  assert.equal((await a.call('PATCH', '/api/me', { readReceipts: 1 })).status, 400);
});

/* ---------- Password e recupero ---------- */

test('cambio password: i messaggi restano leggibili e le altre sessioni si chiudono', async () => {
  const [a, b] = await registerAll('ugo', 'ugob');
  await befriend(a, b);
  const chat = direct(a, b);
  await a.session.send(chat, 'prima');
  const other = new Client();
  assert.equal((await login(other, 'ugo')).status, 200);
  const salt = c.newSalt();
  const next = await c.derivePassword('nuova-password', salt);
  const body = { auth: next.auth, salt, privateKey: await c.lockSecret(a.identity.secret, next.key, a.me.publicKey) };
  assert.equal((await a.call('POST', '/api/me/password', { ...body, currentAuth: 'errata' })).status, 403);
  await a.ok('POST', '/api/me/password', { ...body, currentAuth: a.identity.body.auth });
  assert.equal((await a.call('GET', '/api/me')).status, 200, 'la sessione in uso resta attiva');
  assert.equal((await other.call('GET', '/api/me')).status, 401);
  assert.equal((await login(new Client(), 'ugo')).status, 401);
  const again = new Client();
  assert.equal((await login(again, 'ugo', 'nuova-password')).status, 200);
  const me = await again.ok('GET', '/api/me');
  await again.open(await c.unlockSecret(me.privateKey, (await c.derivePassword('nuova-password', me.salt)).key, me.publicKey));
  assert.deepEqual(await texts(again, chat), ['prima']);
});

test('reimpostazione admin: col codice si recupera tutto, senza si riparte da zero', async () => {
  const [a, b] = await registerAll('vera', 'verab');
  await befriend(a, b);
  const chat = direct(a, b);
  const group = await b.session.createGroup('Trio', [a.id]);
  await b.session.send(chat, 'vecchio');
  await b.session.send(group, 'vecchio gruppo');
  const reset = async () => {
    await admin.ok('POST', `/api/admin/users/${a.id}/password`, await temporary('temporanea-1'));
    assert.equal((await a.call('GET', '/api/me')).status, 401);
    const client = new Client();
    assert.equal((await login(client, 'vera', 'temporanea-1')).status, 200);
    const me = await client.ok('GET', '/api/me');
    assert.equal(me.temporaryPassword, true);
    const temp = await c.derivePassword('temporanea-1', me.salt);
    await assert.rejects(c.unlockSecret(me.privateKey, temp.key, me.publicKey), "l'admin non può leggere i messaggi");
    return { client, me, currentAuth: temp.auth };
  };
  assert.equal((await b.call('POST', `/api/admin/users/${a.id}/password`, await temporary('x'))).status, 403);

  // Con il codice di recupero.
  let { client, me, currentAuth } = await reset();
  await assert.rejects(c.recoveryKey('AAAA-BBBB').then((k) => c.unlockSecret(me.recoveryKey, k, me.publicKey)));
  const secret = await c.unlockSecret(me.recoveryKey, await c.recoveryKey(a.identity.code.toLowerCase()), me.publicKey);
  const salt = c.newSalt();
  const next = await c.derivePassword('definitiva-1', salt);
  await client.ok('POST', '/api/me/password', { currentAuth, auth: next.auth, salt, privateKey: await c.lockSecret(secret, next.key, me.publicKey) });
  await client.open(secret);
  assert.deepEqual([await texts(client, chat), await texts(client, group)], [['vecchio'], ['vecchio gruppo']]);

  // Senza codice: nuove chiavi, il passato non è più leggibile ma si può continuare.
  Object.assign(a, { cookie: client.cookie });
  ({ client, me, currentAuth } = await reset());
  const fresh = await identityFor('definitiva-2');
  await client.ok('POST', '/api/me/password', { currentAuth, ...fresh.body });
  await client.open(fresh.secret);
  assert.deepEqual([await texts(client, chat), await texts(client, group)], [[], []]);
  await b.session.load();
  assert.deepEqual(b.changed, [a.id]);
  await b.session.send(chat, 'nuovo');
  await client.session.load();
  await client.session.send(group, 'rieccomi');
  assert.deepEqual([await texts(client, chat), await texts(b, chat)], [['nuovo'], ['vecchio', 'nuovo']]);
  assert.deepEqual(await texts(b, group), ['vecchio gruppo', 'rieccomi']);
});

test('eliminazione: solo il proprio account, chat a due comprese, gruppi salvi', async () => {
  const [a, b, d] = await registerAll('piero', 'rita', 'dino');
  await befriend(a, b);
  await befriend(b, d);
  const chat = direct(a, b);
  const group = await a.session.createGroup('Resta', [b.id]);
  await b.session.load();
  await a.session.send(chat, '', { name: 'f.png', bytes: PNG });
  await a.session.send(group, 'di Piero');
  await b.session.send(group, 'di Rita');
  const { currentAuth, wrong } = { currentAuth: a.identity.body.auth, wrong: b.identity.body.auth };
  assert.equal((await a.call('DELETE', '/api/me', { currentAuth: wrong })).status, 403);
  assert.equal((await a.call('DELETE', `/api/admin/users/${b.id}`)).status, 403);
  await a.ok('DELETE', '/api/me', { currentAuth, id: b.id });
  assert.equal((await login(new Client(), 'piero')).status, 401);
  assert.deepEqual((await b.session.load()).map((x) => x.id).sort(), [direct(b, d), group].sort());
  await b.open(b.identity.secret); // nuovo dispositivo: la chiave creata da Piero serve ancora
  assert.deepEqual(await texts(b, group), ['di Rita']);
  const keys = b.session.find(group).keys;
  assert.deepEqual(keys.map((k) => k.senderId), [null]);
  // Un server malevolo che spaccia una chiave anonima per quella attuale non ottiene messaggi.
  b.session.find(group).rekeyNeeded = false;
  await assert.rejects(b.session.withKey(group, () => assert.fail()), /account eliminato/);
  await b.session.load();

  // La stessa email e lo stesso nickname tornano liberi, senza nulla del vecchio account.
  const again = await register('piero');
  assert.notEqual(again.id, a.id);
  assert.deepEqual([await again.session.load(), (await again.ok('GET', '/api/friends')).friends], [[], []]);
  await b.session.addMembers(group, [d.id]);
  await b.session.send(group, 'ancora');
  assert.deepEqual(await texts(d, group), ['ancora']);
});

/* ---------- File, limiti e permessi ---------- */

test('file: formati, dimensioni, proprietà e spazio occupato', async () => {
  const [a, b] = await registerAll('fabio', 'gaia');
  await befriend(a, b);
  const chat = direct(a, b);
  const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>');
  await assert.rejects(a.session.send(chat, '', { name: 'foto.png', bytes: new Uint8Array(svg) }), denied(415));
  assert.equal((await a.call('POST', `/api/conversations/${chat}/files`, new Uint8Array(26 * 1024 * 1024))).status, 413);
  await a.session.send(chat, '', { name: 'f.png', bytes: PNG });
  const size = PNG.length + 28;
  const [mine] = await a.ok('GET', '/api/me/storage');
  assert.deepEqual([mine.mediaSent, mine.mediaReceived, mine.text > 0], [size, 0, true]);
  const [theirs] = await b.ok('GET', '/api/me/storage');
  assert.deepEqual([theirs.mediaSent, theirs.mediaReceived], [0, size]);
  // Un file caricato da un altro non si può agganciare al proprio messaggio.
  const { file } = await a.session.upload(chat, PNG);
  await b.session.load();
  const steal = { uid: crypto.randomUUID(), epoch: b.session.find(chat).epoch, ciphertext: 'A'.repeat(60), file };
  assert.equal((await b.call('POST', `/api/conversations/${chat}/messages`, steal)).status, 400);
});

test('caricamenti e connessioni simultanee sono limitati e poi si liberano', async () => {
  const [a, b] = await registerAll('ciro', 'dora');
  await befriend(a, b);
  const path = `/api/conversations/${direct(a, b)}/files`;
  const send = (bytes) => a.call('POST', path, bytes).then((r) => r.status, () => 'chiusa');
  const results = await Promise.all(Array.from({ length: 6 }, () => send(new Uint8Array(5 * 1024 * 1024))));
  assert.ok(results.includes(201) && results.every((s) => [201, 429, 'chiusa'].includes(s)), String(results));
  assert.equal(await send(PNG), 201, 'gli slot si liberano');
  const abort = new AbortController();
  const open = () => fetch(`${BASE}/api/events`, { headers: { Cookie: a.cookie }, signal: abort.signal });
  for (let i = 0; i < 10; i++) assert.equal((await open()).status, 200);
  assert.equal((await open()).status, 429);
  abort.abort();
});

test('i tentativi di injection vengono rifiutati', async () => {
  const [a, b] = await registerAll('igor', 'lea');
  await befriend(a, b);
  const chat = direct(a, b);
  const nasty = "'; DROP TABLE users; -- <script>alert(1)</script>";
  await a.session.send(chat, nasty);
  assert.deepEqual(await texts(b, chat), [nasty]);
  assert.equal((await a.call('POST', '/api/friends', { user: "' OR '1'='1" })).status, 404);
  for (const id of ['1 OR 1=1', "1'--", '-1', '1e99', '..%2f..%2fetc%2fpasswd']) {
    assert.equal((await a.call('GET', `/api/conversations/${encodeURIComponent(id)}/messages`)).status, 404, id);
    assert.equal((await a.call('GET', `/api/files/${id}`)).status, 404, id);
  }
  assert.equal((await a.call('GET', `/api/conversations/${chat}/messages?before=1;DROP`)).status, 404);
  const good = { uid: crypto.randomUUID(), epoch: 1, ciphertext: 'A'.repeat(60) };
  for (const bad of [{ uid: nasty }, { ciphertext: nasty.repeat(3) }, { ciphertext: { a: 1 } }, { ciphertext: 'A'.repeat(50000) }, { file: '../../etc/passwd' }]) {
    assert.equal((await a.call('POST', `/api/conversations/${chat}/messages`, { ...good, ...bad })).status, 400);
  }
  for (const body of [{ email: { $ne: 1 }, auth: { $ne: 1 } }, { email: ['a'], auth: ['b'] }, {}]) {
    assert.equal((await new Client().call('POST', '/api/login', body)).status, 401);
  }
  for (const path of ['/..%2f..%2fetc%2fpasswd', '/%2e%2e/src/server.js', '/.env', '/package.json']) {
    assert.doesNotMatch((await a.call('GET', path)).data.toString(), /root:|express|DB_PASSWORD/, path);
  }
});

test('ogni API riservata rifiuta chi non ha i permessi', async () => {
  const guest = new Client();
  const user = await register('ospite');
  const reserved = [['GET', '/me'], ['PATCH', '/me'], ['DELETE', '/me'], ['POST', '/me/password'], ['PUT', '/me/keys'], ['PUT', '/me/recovery'],
    ['GET', '/me/storage'], ['GET', '/events'], ['GET', '/friends'], ['POST', '/friends'], ['POST', '/friends/seen'], ['POST', '/friends/1/accept'], ['DELETE', '/friends/1'],
    ['GET', '/legacy'], ['PATCH', '/messages/1'], ['DELETE', '/messages/1'], ['POST', '/legacy/1'], ['GET', '/files/1'], ['GET', '/conversations'], ['POST', '/conversations'], ['POST', '/logout'],
    ['GET', '/push'], ['PUT', '/push'], ['DELETE', '/push'], ['GET', '/push/unread'], ['POST', '/push/test'], ['GET', '/users/search?q=te']];
  const members = [['GET', 'messages'], ['POST', 'messages'], ['POST', 'read'], ['POST', 'files'], ['POST', 'rekey'], ['POST', 'known'],
    ['POST', 'imported'], ['POST', 'members'], ['GET', 'quoted/00000000-0000-4000-8000-000000000000'], ['DELETE', 'members/1']].map(([m, p]) => [m, `/conversations/1/${p}`]).concat([['PATCH', '/conversations/1'], ['DELETE', '/conversations/1?scope=all']]);
  const adminOnly = [['GET', '/admin/overview'], ['PATCH', '/admin/settings'], ['PATCH', '/admin/users/1'], ['POST', '/admin/users/1/logout'], ['GET', '/admin/users'], ['POST', '/admin/users'], ['POST', '/admin/users/1/unlock'],
    ['POST', '/admin/users/1/password'], ['DELETE', '/admin/users/1'], ['GET', '/ADMIN/users'], ['GET', '/admin//users']];
  for (const [method, path] of [...reserved, ...members, ...adminOnly]) {
    assert.equal((await guest.call(method, `/api${path}`)).status, 401, `${method} ${path}`);
  }
  for (const [method, path] of [...members, ...adminOnly]) {
    assert.ok([403, 404].includes((await user.call(method, `/api${path}`)).status), `${method} ${path}`);
  }
});

/* ---------- Esportazione e importazione ---------- */

const uid = () => crypto.randomUUID();
const manifest = (contact, messages) => ({
  name: 'chiacchiere.json',
  data: new TextEncoder().encode(JSON.stringify({ format: 'chiacchiere', version: 1, chats: [{ contact, messages }] })),
});

test('esporta e importa: nessun duplicato, ripristino completo, visibile solo a chi importa', async () => {
  const a = await register('exp');
  let b = await register('amico');
  await befriend(a, b);
  let chat = direct(a, b);
  const group = await a.session.createGroup('Gruppo exp', [b.id]);
  await a.session.send(chat, 'primo è');
  await b.session.send(chat, '', { name: 'foto.png', bytes: PNG });
  await b.session.load();
  await b.session.send(group, 'nel gruppo');
  const all = await exportChats(a.session, await a.session.load());
  const zip = await openZip(all);
  assert.deepEqual(new Uint8Array(await zip.read('media/00001.png', 1000)), PNG);
  assert.deepEqual(await importChats(a.session, all), { imported: 0, skipped: 3, missing: [] });

  await b.ok('DELETE', '/api/me', { currentAuth: b.identity.body.auth });
  b = await register('amico');
  await befriend(a, b);
  chat = direct(a, b);
  a.sent.length = 0;
  assert.deepEqual(await importChats(a.session, all), { imported: 3, skipped: 0, missing: [] });
  assert.ok(!a.sent.join('').includes('primo') && !a.sent.join('').includes('nel gruppo'), 'anche ciò che si importa parte cifrato');
  assert.equal((await importChats(a.session, all)).skipped, 3);
  await a.session.send(chat, 'nuovo');
  const mine = await read(a, chat);
  assert.deepEqual(mine.map((m) => [m.text, m.mine, m.imported]), [['primo è', true, true], ['', false, true], ['nuovo', true, false]]);
  assert.deepEqual(await a.session.download(mine[1]), PNG);
  assert.equal((await read(a, group))[0].from, nick('amico'));
  assert.equal((await b.call('GET', `/api/files/${mine[1].id}`)).status, 404);
  assert.deepEqual(await texts(b, chat), ['nuovo']);
});

test('import: file della versione precedente, ordine e pagine per data', async () => {
  const [a, b] = await registerAll('pag', 'pagb');
  await befriend(a, b);
  const chat = direct(a, b);
  await a.session.send(chat, 'oggi');
  const old = Array.from({ length: 120 }, (_, i) => ({
    uid: uid(), mine: i % 2 === 0, body: `m${i}`, createdAt: new Date(Date.UTC(2020, 0, 1, 0, Math.floor(i / 2))).toISOString(),
  }));
  await importChats(a.session, await createZip([manifest(nick('pagb'), old)]));
  let all = [];
  for (let more = true; more;) {
    const page = await a.session.messages(chat, { before: all[0]?.id });
    all = [...page.messages, ...all];
    more = page.more;
  }
  assert.deepEqual(all.map((m) => m.text), [...old.map((m) => m.body), 'oggi']);
});

test('import: file ostili o rovinati rifiutati', async () => {
  const [a, b] = await registerAll('ost', 'ostb');
  await befriend(a, b);
  const target = a.session.find(direct(a, b));
  const send = (blob, confirmName) => importChats(a.session, blob, { target, confirmName });
  const good = { uid: uid(), mine: true, body: 'ok', createdAt: '2024-01-01T10:00:00.000Z' };
  const name = nick('ostb');
  const valid = Buffer.from(await (await createZip([manifest(name, [good])])).arrayBuffer());
  const compressed = Buffer.from(valid);
  compressed.writeUInt16LE(8, valid.lastIndexOf('PK\x01\x02') + 10);
  const corrupt = Buffer.from(valid);
  corrupt[60] ^= 1;
  const html = { name: 'media/x', data: new TextEncoder().encode('<script>alert(1)</script>') };
  const json = (text) => createZip([{ name: 'chiacchiere.json', data: new TextEncoder().encode(text) }]);
  const cases = {
    vuoto: new Blob([]), 'non zip': new Blob([Buffer.alloc(5000, 65)]), troncato: new Blob([valid.subarray(0, valid.length - 30)]),
    compressed: new Blob([compressed]), corrupt: new Blob([corrupt]), 'senza indice': await createZip([html]),
    'json errato': await json('{'), 'json null': await json('null'), 'messaggio null': await createZip([manifest(name, [good, null])]),
    'uid sql': await createZip([manifest(name, [good, { ...good, uid: "'; DROP TABLE users" }])]),
    'data errata': await createZip([manifest(name, [good, { ...good, uid: uid(), createdAt: 'ieri' }])]),
    'testo enorme': await createZip([manifest(name, [good, { ...good, uid: uid(), body: 'x'.repeat(4001) }])]),
    'html come foto': await createZip([html, manifest(name, [good, { ...good, uid: uid(), media: { name: 'x', file: 'media/x' } }])]),
  };
  for (const [label, blob] of Object.entries(cases)) await assert.rejects(send(blob), Error, label);
  assert.deepEqual(await texts(a, target.id), []);
  const other = await createZip([manifest('Qualcun altro', [good])]);
  assert.equal(await send(other, () => false), null);
  assert.equal((await send(other, () => true)).imported, 1);
});

test('un account eliminato non lascia tracce (la CI cerca "cancellami" nel database)', async () => {
  const [a, b] = await registerAll('cancellami', 'resto');
  await befriend(a, b);
  await a.session.send(direct(a, b), 'x', undefined);
  const group = await a.session.createGroup('g', [b.id]);
  await a.session.send(group, '', { name: 'f.png', bytes: PNG });
  const { file } = await a.session.upload(group, PNG); // caricato ma mai inviato
  assert.ok(file);
  await admin.ok('DELETE', `/api/admin/users/${a.id}`);
  assert.deepEqual(await texts(b, group), []);
  assert.ok(!JSON.stringify(await b.session.load()).includes('cancellami'));
});

test('modifica: solo chi ha scritto, sempre cifrata e con un segno che il server non può togliere', async () => {
  const [a, b, d] = await registerAll('moda', 'modb', 'modd');
  await befriend(a, b);
  await befriend(a, d);
  const group = await a.session.createGroup('g', [b.id]);
  const sent = await a.session.send(group, 'errore');
  a.sent.length = 0;
  const edited = await a.session.edit(sent, `${SECRET} corretto`);
  assert.deepEqual([edited.text, edited.edited, edited.revision], [`${SECRET} corretto`, true, 1]);
  assert.ok(!a.sent.join('').includes(SECRET));
  assert.equal((await a.session.edit(edited, `${SECRET} bis`)).revision, 2);
  const [seen] = await read(b, group);
  assert.deepEqual([seen.id, seen.text, seen.edited, seen.mine], [sent.id, `${SECRET} bis`, true, false]);
  const { messages: [raw] } = await b.ok('GET', `/api/conversations/${group}/messages`);
  assert.equal((await b.session.decrypt({ ...raw, editedAt: null })).edited, true);
  await assert.rejects(b.session.edit({ ...seen }, 'falso'), denied(404));
  const body = { epoch: raw.epoch, ciphertext: raw.ciphertext };
  assert.equal((await d.call('PATCH', `/api/messages/${sent.id}`, body)).status, 404);
  assert.equal((await a.call('PATCH', `/api/messages/${sent.id}`, { ...body, epoch: 9 })).status, 400);
  // Chi entra dopo non vede il vecchio messaggio nemmeno se viene modificato.
  await a.session.addMembers(group, [d.id]);
  await a.session.edit((await read(a, group))[0], 'ancora');
  assert.deepEqual(await texts(d, group), []);
  const photo = await a.session.send(group, '', { name: 'f.png', bytes: PNG });
  await assert.rejects(a.session.edit(photo, 'x'), denied(400));
  // Uscito dal gruppo, non può più toccare nulla.
  await a.session.removeMember(group, a.id);
  assert.equal((await a.call('PATCH', `/api/messages/${sent.id}`, body)).status, 403);
  assert.equal((await a.call('DELETE', `/api/messages/${sent.id}`)).status, 403);
});

test('risposte e didascalie: cifrate, seguono modifiche ed eliminazioni, non svelano il passato', async () => {
  const [a, b, d] = await registerAll('risa', 'risb', 'risd');
  await befriend(a, b);
  await befriend(a, d);
  const group = await a.session.createGroup('g', [b.id]);
  const first = await a.session.send(group, `${SECRET} originale`);
  await b.session.load();
  b.sent.length = 0;
  const answer = await b.session.send(group, 'risposta', { reply: first.uid });
  assert.ok(!b.sent.join('').includes(first.uid), 'il server non sa a che cosa si risponde');
  const photo = await b.session.send(group, `${SECRET} didascalia`, { name: 'f.png', bytes: PNG, reply: first.uid });
  assert.ok(!b.sent.join('').includes(SECRET));
  const seen = await read(a, group);
  assert.deepEqual(seen.map((m) => [m.text, m.reply, m.media?.type]), [[`${SECRET} originale`, undefined, undefined],
    ['risposta', first.uid, undefined], [`${SECRET} didascalia`, first.uid, 'image/png']]);
  assert.equal((await a.session.quoted(group, first.uid)).text, `${SECRET} originale`);

  assert.equal((await b.session.edit(answer, 'risposta bis')).reply, first.uid, 'la modifica conserva la citazione');
  await a.session.edit(first, 'cambiato');
  assert.equal((await b.session.quoted(group, first.uid)).text, 'cambiato');

  // Chi entra dopo vede la nuova risposta, ma non il messaggio citato.
  await a.session.addMembers(group, [d.id]);
  await a.session.send(group, 'per tutti', { reply: first.uid });
  const [late] = await read(d, group);
  assert.deepEqual([late.text, late.reply], ['per tutti', first.uid]);
  assert.equal(await d.session.quoted(group, first.uid), null);
  assert.equal((await a.call('GET', `/api/conversations/${group}/quoted/non-valido`)).status, 400);

  const zip = await exportChats(b.session, [b.session.find(group)]);
  await a.session.remove(first);
  assert.equal(await b.session.quoted(group, first.uid), null);
  for (const m of [answer, photo]) await b.session.remove(m);
  await importChats(b.session, zip, { target: b.session.find(group) });
  const imported = (await read(b, group)).filter((m) => m.imported);
  assert.deepEqual(imported.map((m) => [m.text, m.reply]), [['cambiato', undefined], ['risposta bis', first.uid], [`${SECRET} didascalia`, first.uid]]);
  assert.equal((await b.session.quoted(group, first.uid)).text, 'cambiato', 'la citazione vale anche tra i messaggi importati');
});

test('eliminazione di un messaggio: per tutti, file compreso, solo da chi ha scritto', async () => {
  const [a, b] = await registerAll('dela', 'delb');
  await befriend(a, b);
  const chat = direct(a, b);
  await a.session.send(chat, 'resta');
  const photo = await a.session.send(chat, '', { name: 'f.png', bytes: PNG });
  const zip = await exportChats(a.session, [a.session.find(chat)]);
  await b.session.load();
  assert.equal((await b.call('DELETE', `/api/messages/${photo.id}`)).status, 404);
  await a.session.remove(photo);
  assert.deepEqual(await texts(b, chat), ['resta']);
  assert.equal((await b.call('GET', `/api/files/${photo.id}`)).status, 404);
  assert.equal((await a.ok('GET', '/api/me/storage'))[0].mediaSent, 0);
  assert.equal((await a.call('DELETE', `/api/messages/${photo.id}`)).status, 404);
  assert.equal((await a.call('GET', `/api/conversations/${chat}/messages?before=${photo.id}`)).status, 409);
  // Un messaggio importato si elimina solo per sé.
  assert.equal((await importChats(a.session, zip)).imported, 1);
  const imported = (await read(a, chat)).find((m) => m.imported);
  assert.equal((await b.call('DELETE', `/api/messages/${imported.id}`)).status, 404);
  await a.session.remove(imported);
  assert.deepEqual(await texts(a, chat), ['resta']);
});

test('elimina chat solo per me: si riparte da zero, gli altri conservano, poi il server cancella', async () => {
  const [a, b] = await registerAll('clra', 'clrb');
  await befriend(a, b);
  const chat = direct(a, b);
  await a.session.send(chat, 'vecchio');
  const photo = await b.session.send(chat, '', { name: 'f.png', bytes: PNG });
  await importChats(a.session, await createZip([manifest(nick('clrb'), [{ uid: uid(), mine: true, body: 'importato', createdAt: '2020-01-01T00:00:00Z' }])]));
  assert.equal((await a.call('DELETE', `/api/conversations/${chat}?scope=x`)).status, 400);
  await a.session.clear(chat, 'me');
  assert.deepEqual([await texts(a, chat), a.session.find(chat).last, a.session.find(chat).keys], [[], null, []]);
  assert.equal((await a.call('GET', `/api/files/${photo.id}`)).status, 404);
  assert.deepEqual(await texts(b, chat), ['vecchio', '']);
  assert.deepEqual((await a.ok('GET', '/api/friends')).friends.map((f) => f.chatId), [chat], 'restano amici');
  // Una modifica a un vecchio messaggio non lo fa ricomparire.
  await b.session.send(chat, 'da capo');
  assert.equal((await a.session.load())[0].unread, 1);
  assert.deepEqual([await texts(a, chat), await texts(b, chat)], [['da capo'], ['vecchio', '', 'da capo']]);
  await a.open(a.identity.secret); // anche su un nuovo dispositivo
  assert.deepEqual(await texts(a, chat), ['da capo']);
  // Quando anche l'altro la elimina, il messaggio che nessuno vede non esiste più: nemmeno chi l'ha scritto lo trova.
  await b.session.clear(chat, 'me');
  assert.equal((await b.call('DELETE', `/api/messages/${photo.id}`)).status, 404);
  assert.deepEqual(await texts(a, chat), ['da capo']);
});

test('elimina chat per tutti: sparisce a entrambi, restano amici e possono riprendere', async () => {
  const [a, b, x] = await registerAll('alla', 'allb', 'allx');
  await befriend(a, b);
  const chat = direct(a, b);
  await a.session.send(chat, 'uno');
  const photo = await a.session.send(chat, '', { name: 'f.png', bytes: PNG });
  await b.session.load();
  assert.equal((await x.call('DELETE', `/api/conversations/${chat}?scope=all`)).status, 403);
  await b.session.clear(chat, 'all');
  assert.deepEqual([await texts(a, chat), await texts(b, chat)], [[], []]);
  assert.equal((await a.call('GET', `/api/files/${photo.id}`)).status, 404);
  assert.deepEqual([a.session.find(chat).keys, await a.ok('GET', '/api/me/storage')], [[], []]);
  assert.equal((await a.ok('GET', '/api/friends')).friends.length, 1);
  await a.session.send(chat, 'nuovo inizio');
  assert.deepEqual(await texts(b, chat), ['nuovo inizio']);
});

test('gruppi: svuotare solo per me, eliminare per tutti solo da amministratore', async () => {
  const [a, b, d] = await registerAll('grda', 'grdb', 'grdd');
  await befriend(a, b);
  await befriend(a, d);
  const group = await a.session.createGroup('Nome', [b.id, d.id]);
  await a.session.send(group, 'prima');
  await b.session.load();
  await b.session.clear(group, 'me');
  assert.equal(b.session.find(group).title, 'Nome', 'il nome resta leggibile');
  await d.session.load();
  await d.session.send(group, 'dopo');
  assert.deepEqual([await texts(b, group), await texts(a, group)], [['dopo'], ['prima', 'dopo']]);
  assert.equal(b.session.find(group).members.length, 3);
  await assert.rejects(b.session.clear(group, 'all'), denied(403));
  await a.session.clear(group, 'all');
  for (const u of [a, b, d]) {
    assert.ok(!(await u.session.load()).some((c) => c.id === group));
    assert.equal((await u.call('GET', `/api/conversations/${group}/messages`)).status, 403);
  }
});

test('eliminazione e invii simultanei non lasciano la chat bloccata', async () => {
  const [a, b] = await registerAll('raca', 'racb');
  await befriend(a, b);
  const chat = direct(a, b);
  await a.session.send(chat, 'x');
  await b.session.load();
  await Promise.all([a.session.send(chat, 'y'), b.session.clear(chat, 'me'), a.session.send(chat, 'z')]);
  await b.session.send(chat, 'fine');
  assert.equal((await texts(a, chat)).at(-1), 'fine');
  assert.ok(!(await texts(b, chat)).includes('<illeggibile>'));
});

test('documenti: riconosciuti dal contenuto, rifiutati gli altri', () => {
  const bytes = (s) => new Uint8Array(Buffer.from(s, 'latin1'));
  const zip = bytes('PK\x03\x04aaaaaaaaaa');
  const ole = bytes('\xd0\xcf\x11\xe0\xa1\xb1\x1a\xe1aaaaaaaa');
  const kind = (data, name) => { const type = detectType(data, name); return type && downloadName(name, type); };
  for (const [data, name, expected = name] of [
    [bytes('%PDF-1.7 aaaa'), 'a.pdf'], [bytes('%PDF-1.7 aaaa'), 'fattura.exe', 'fattura.pdf'], [zip, 'A.DOCX', 'A.docx'], [zip, 'b.xlsx'], [zip, 'c.pptx'],
    [zip, 'd.odt'], [ole, 'e.doc'], [ole, 'f.xls'], [bytes('{\\rtf1 aaaaaa'), 'g.rtf'], [bytes('ciao'), 'h.txt'], [bytes('a;b'), 'i.csv'],
    [bytes('\xff\xfec\x00i\x00'), 'utf16.txt'], [PNG, 'finto.pdf', 'finto.png']]) assert.equal(kind(data, name), expected, name);
  for (const [data, name] of [[zip, 'a.zip'], [zip, 'a.docm'], [zip, 'a.jar'], [ole, 'a.msi'], [bytes('MZ\x90\x00aaaaaaaaa'), 'a.txt'], [bytes('MZ\x90\x00aaaaaaaaa'), 'a.pdf'],
    [bytes('<script>1</script>'), 'a.html'], [bytes('<svg></svg>aaaa'), 'a.svg'], [bytes('ciao'), 'senza'], [bytes(''), 'vuoto.txt']]) assert.equal(detectType(data, name), null, name);
  const long = shortName(`${'x'.repeat(300)}.docx`);
  assert.ok(long.length <= 200 && long.endsWith('.docx'));
  assert.equal(mediaCaption({ type: 'application/pdf', name: 'conto\u202Efdp.exe' }, ''), 'conto_fdp.pdf', 'il nome mostrato non può ingannare');
});

test('documenti: inviati cifrati, esportati e importati intatti', async () => {
  const [a, b] = await registerAll('doca', 'docb');
  await befriend(a, b);
  const chat = direct(a, b);
  const pdf = new Uint8Array(Buffer.from(`%PDF-1.7 ${SECRET}`));
  const note = new Uint8Array(Buffer.from(`${SECRET} perché`));
  await a.session.send(chat, 'ecco', { name: 'conto.pdf', bytes: pdf });
  await a.session.send(chat, '', { name: 'nota.txt', bytes: note });
  await assert.rejects(a.session.send(chat, '', { name: 'x.zip', bytes: new Uint8Array(Buffer.from('PK\x03\x04aaaaaaaaaa')) }), denied(415));
  const check = async (list) => {
    assert.deepEqual(list.map((m) => [m.media.name, m.media.type]), [['conto.pdf', 'application/pdf'], ['nota.txt', 'text/plain']]);
    assert.deepEqual([await b.session.download(list[0]), await b.session.download(list[1])], [pdf, note]);
  };
  await check(await read(b, chat));
  assert.ok(!a.sent.join('\n').includes(SECRET));
  const saved = await exportChats(b.session, b.session.chats);
  await a.session.clear(chat, 'all');
  await b.session.load();
  assert.equal((await importChats(b.session, saved)).imported, 2);
  await check(await read(b, chat));
});
