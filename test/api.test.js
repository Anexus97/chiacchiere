// Prova l'applicazione in esecuzione dall'esterno, come farebbe un browser.
// Variabili: BASE_URL, ADMIN_EMAIL, ADMIN_PASSWORD. Usare solo su un'istanza di prova.
import test from 'node:test';
import assert from 'node:assert/strict';

const BASE = process.env.BASE_URL || 'http://localhost:8080';
const run = Date.now().toString(36);
const PASSWORD = 'password-di-prova';
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');

// Un IP diverso per ogni client, così i limiti per IP non si sommano tra i test.
const randomIp = () => `10.${[0, 0, 0].map(() => Math.floor(Math.random() * 256)).join('.')}`;

class Client {
  constructor(ip = randomIp()) { this.ip = ip; this.cookie = ''; }
  async call(method, path, body, headers = {}) {
    const raw = Buffer.isBuffer(body);
    const res = await fetch(BASE + path, {
      method, redirect: 'manual',
      headers: {
        'X-Requested-With': 'chiacchiere', 'X-Forwarded-For': this.ip, Cookie: this.cookie,
        ...(body && { 'Content-Type': raw ? 'application/octet-stream' : 'application/json' }), ...headers,
      },
      body: raw ? body : body && JSON.stringify(body),
    });
    const cookie = res.headers.getSetCookie()[0];
    if (cookie) { this.cookie = cookie.split(';')[0]; this.setCookie = cookie; }
    const data = Buffer.from(await res.arrayBuffer());
    let json; try { json = JSON.parse(data); } catch { /* non JSON */ }
    return { status: res.status, json, data, headers: res.headers };
  }
  async ok(...args) {
    const res = await this.call(...args);
    assert.ok(res.status < 300, `${args[0]} ${args[1]} -> ${res.status} ${res.data}`);
    return res.json;
  }
}
const email = (name) => `${name}-${run}@example.com`;
const nick = (name) => `${name}-${run}`;
async function register(name) {
  const c = new Client();
  await c.ok('POST', '/api/register', { email: email(name), nickname: nick(name), password: PASSWORD });
  c.id = (await c.ok('GET', '/api/me')).id;
  return c;
}
const login = (c, name, password = PASSWORD) => c.call('POST', '/api/login', { email: email(name), password });
async function befriend(a, b, bName) {
  await a.ok('POST', '/api/friends', { user: nick(bName) });
  const { incoming } = await b.ok('GET', '/api/friends');
  await b.ok('POST', `/api/friends/${incoming[0].id}/accept`);
}
async function adminClient() {
  const c = new Client();
  await c.ok('POST', '/api/login', { email: process.env.ADMIN_EMAIL, password: process.env.ADMIN_PASSWORD });
  return c;
}

test('le pagine si aprono e le API richiedono il login', async () => {
  const c = new Client();
  for (const page of ['/', '/login', '/friends', '/settings', '/admin']) {
    const res = await c.call('GET', page);
    assert.equal(res.status, 200, page);
    assert.match(res.data.toString(), /Chiacchiere/);
  }
  assert.equal((await c.call('GET', '/api/chats')).status, 401);
  assert.equal((await c.call('GET', '/api/admin/users')).status, 401);
});

test('registrazione: dati validi, email e nickname unici, cookie protetto', async () => {
  const c = await register('reg');
  assert.match(c.setCookie, /HttpOnly/i);
  assert.doesNotMatch(c.setCookie, /Secure/i);
  const post = (body) => new Client().call('POST', '/api/register', { email: email('x'), nickname: nick('x'), password: PASSWORD, ...body });
  assert.equal((await post({ email: email('REG').toUpperCase() })).status, 409);
  assert.equal((await post({ nickname: nick('REG') })).status, 409);
  assert.equal((await post({ email: 'non-valida' })).status, 400);
  assert.equal((await post({ password: 'corta' })).status, 400);
  const sneaky = new Client();
  await sneaky.ok('POST', '/api/register', { email: email('sneaky'), nickname: nick('sneaky'), password: PASSWORD, isAdmin: true });
  assert.equal((await sneaky.ok('GET', '/api/me')).isAdmin, false);
  const https = new Client();
  await https.call('POST', '/api/login', { email: email('reg'), password: PASSWORD }, { 'X-Forwarded-Proto': 'https' });
  assert.match(https.setCookie, /Secure/i, 'dietro HTTPS il cookie deve essere Secure');
});

test('le richieste da altri siti sono rifiutate', async () => {
  const c = await register('csrf');
  assert.equal((await c.call('POST', '/api/logout', undefined, { 'X-Requested-With': '' })).status, 403);
});

test('le chat esistono solo tra utenti che si conoscono', async () => {
  const [a, b, c] = [await register('anna'), await register('bruno'), await register('carla')];
  assert.deepEqual(await a.ok('GET', '/api/chats'), []);
  assert.equal((await a.call('POST', `/api/chats/${b.id}/messages`, { body: 'ciao' })).status, 403);

  await a.ok('POST', '/api/friends', { user: email('bruno') });
  assert.equal((await a.call('POST', `/api/chats/${b.id}/messages`, { body: 'ciao' })).status, 403, 'richiesta non accettata');
  const { outgoing } = await a.ok('GET', '/api/friends');
  assert.equal((await a.call('POST', `/api/friends/${outgoing[0].id}/accept`)).status, 404, 'non ci si accetta da soli');
  assert.equal((await c.call('DELETE', `/api/friends/${outgoing[0].id}`)).status, 404);
  await b.ok('POST', `/api/friends/${outgoing[0].id}/accept`);

  await a.ok('POST', `/api/chats/${b.id}/messages`, { body: 'ciao <b>Bruno</b>' });
  const [chat] = await b.ok('GET', '/api/chats');
  assert.equal(chat.nickname, nick('anna'));
  assert.equal(chat.unread, 1);
  await b.ok('POST', `/api/chats/${a.id}/read`);
  const { messages } = await a.ok('GET', `/api/chats/${b.id}/messages`);
  assert.equal(messages[0].body, 'ciao <b>Bruno</b>');
  assert.ok(messages[0].readAt);
  assert.equal((await c.call('GET', `/api/chats/${a.id}/messages`)).status, 403);
  assert.deepEqual(await c.ok('GET', '/api/chats'), []);

  await b.ok('DELETE', `/api/friends/${outgoing[0].id}`);
  assert.deepEqual(await a.ok('GET', '/api/chats'), []);
  assert.equal((await a.call('GET', `/api/chats/${b.id}/messages`)).status, 403);
});

test('due richieste incrociate diventano amicizia', async () => {
  const [a, b] = [await register('dario'), await register('elena')];
  await a.ok('POST', '/api/friends', { user: nick('elena') });
  assert.equal((await a.call('POST', '/api/friends', { user: nick('elena') })).status, 409);
  assert.equal((await b.ok('POST', '/api/friends', { user: nick('dario') })).accepted, true);
  assert.equal((await a.call('POST', '/api/friends', { user: nick('dario') })).status, 400);
});

test('immagini: invio, accesso riservato e spazio occupato separato', async () => {
  const [a, b, c] = [await register('fabio'), await register('gaia'), await register('hugo')];
  await befriend(a, b, 'gaia');
  await a.ok('POST', `/api/chats/${b.id}/messages`, { body: 'però' }); // 5 byte in UTF-8
  const image = await a.ok('POST', `/api/chats/${b.id}/media?name=foto.png`, PNG);
  assert.equal(image.mediaType, 'image/png');
  const got = await b.call('GET', `/api/media/${image.id}`);
  assert.deepEqual(got.data, PNG);
  assert.equal(got.headers.get('content-type'), 'image/png');
  assert.equal((await c.call('GET', `/api/media/${image.id}`)).status, 404);
  const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>');
  assert.equal((await a.call('POST', `/api/chats/${b.id}/media?name=foto.png`, svg)).status, 415);
  const huge = Buffer.concat([PNG, Buffer.alloc(26 * 1024 * 1024)]);
  assert.equal((await a.call('POST', `/api/chats/${b.id}/media?name=foto.png`, huge)).status, 413);

  const [mine] = await a.ok('GET', '/api/me/storage');
  assert.deepEqual([mine.text, mine.mediaSent, mine.mediaReceived], [5, PNG.length, 0]);
  const [theirs] = await b.ok('GET', '/api/me/storage');
  assert.deepEqual([theirs.text, theirs.mediaSent, theirs.mediaReceived], [5, 0, PNG.length]);
});

test('i messaggi arrivano in tempo reale', async () => {
  const [a, b] = [await register('ida'), await register('luca')];
  await befriend(a, b, 'luca');
  const abort = new AbortController();
  const res = await fetch(`${BASE}/api/events`, { headers: { Cookie: b.cookie }, signal: abort.signal });
  const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
  await reader.read();
  await a.ok('POST', `/api/chats/${b.id}/messages`, { body: 'subito' });
  let received = '';
  const timer = setTimeout(() => abort.abort(), 5000);
  while (!received.includes('subito')) received += (await reader.read()).value;
  clearTimeout(timer);
  abort.abort();
  assert.match(received, /event: message/);
});

test('impostazioni: nickname, testo e sfondo', async () => {
  const c = await register('mara');
  await c.ok('PATCH', '/api/me', { nickname: nick('mara2'), textSize: 'large', chatBackground: '#a1b2c3' });
  const me = await c.ok('GET', '/api/me');
  assert.deepEqual([me.nickname, me.textSize, me.chatBackground], [nick('mara2'), 'large', '#a1b2c3']);
  assert.equal((await c.call('PATCH', '/api/me', { textSize: 'enorme' })).status, 400);
  assert.equal((await c.call('PATCH', '/api/me', { chatBackground: 'url(x)' })).status, 400);
});

test('3 errori dallo stesso IP bloccano l\'utente per 1 ora, l\'admin sblocca', async () => {
  await register('nora');
  const [ip1, ip2] = [new Client('198.51.100.1'), new Client('198.51.100.2')];
  assert.equal((await login(ip1, 'nora', 'errata')).status, 401);
  assert.equal((await login(ip1, 'nora', 'errata')).status, 401);
  assert.equal((await login(ip2, 'nora', 'errata')).status, 401, 'altro IP: conteggio separato');
  assert.equal((await login(ip1, 'nora')).status, 200, 'il login corretto azzera il conteggio');
  for (const expected of [401, 401, 423]) assert.equal((await login(ip1, 'nora', 'errata')).status, expected);
  assert.equal((await login(ip2, 'nora')).status, 423, 'bloccato da ogni IP, anche con la password giusta');

  const admin = await adminClient();
  const user = (await admin.ok('GET', '/api/admin/users')).find((u) => u.email === email('nora'));
  const minutes = (new Date(user.lockedUntil) - Date.now()) / 60000;
  assert.ok(minutes > 58 && minutes < 61, `blocco di ${minutes} minuti`);
  await admin.ok('POST', `/api/admin/users/${user.id}/unlock`);
  assert.equal((await login(ip2, 'nora')).status, 200);
});

test('i tentativi simultanei non aggirano il blocco', async () => {
  await register('otto');
  const results = await Promise.all(Array.from({ length: 12 }, () => login(new Client('198.51.100.9'), 'otto', 'errata')));
  assert.equal(results.filter((r) => r.status === 401).length, 2);
  assert.equal(results.filter((r) => r.status === 423).length, 10);
});

test('la deregistrazione elimina solo il proprio account', async () => {
  const [a, b] = [await register('piero'), await register('rita')];
  await befriend(a, b, 'rita');
  await a.ok('POST', `/api/chats/${b.id}/media?name=foto.png`, PNG);
  assert.equal((await a.call('DELETE', '/api/me', { password: 'errata' })).status, 403);
  assert.equal((await a.call('DELETE', `/api/admin/users/${b.id}`)).status, 403);
  await a.ok('DELETE', '/api/me', { password: PASSWORD, id: b.id });
  assert.equal((await login(new Client(), 'piero')).status, 401);
  assert.equal((await b.ok('GET', '/api/me')).nickname, nick('rita'));
  assert.deepEqual(await b.ok('GET', '/api/chats'), []);
});

test('amministrazione: crea ed elimina utenti, sempre almeno un admin', async () => {
  const admin = await adminClient();
  const me = await admin.ok('GET', '/api/me');
  const { id } = await admin.ok('POST', '/api/admin/users', { email: email('sara'), nickname: nick('sara'), password: PASSWORD });
  const sara = new Client();
  assert.equal((await login(sara, 'sara')).status, 200);
  assert.equal((await sara.call('GET', '/api/admin/users')).status, 403);
  await admin.ok('DELETE', `/api/admin/users/${id}`);
  assert.equal((await sara.call('GET', '/api/me')).status, 401, 'la sessione cade subito');
  assert.equal((await admin.call('DELETE', `/api/admin/users/${me.id}`)).status, 400);
  assert.equal((await admin.call('DELETE', '/api/me', { password: process.env.ADMIN_PASSWORD })).status, 409);
});

test('il logout chiude la sessione', async () => {
  const c = await register('tina');
  const old = c.cookie;
  await c.ok('POST', '/api/logout');
  c.cookie = old;
  assert.equal((await c.call('GET', '/api/me')).status, 401);
});

test('cambio password: serve quella attuale e chiude le altre sessioni', async () => {
  const c = await register('ugo');
  const other = new Client();
  assert.equal((await login(other, 'ugo')).status, 200);
  const change = (currentPassword, newPassword) => c.call('POST', '/api/me/password', { currentPassword, newPassword });
  assert.equal((await change('errata', 'nuova-password')).status, 403);
  assert.equal((await change(PASSWORD, 'corta')).status, 400);
  assert.equal((await change(PASSWORD, 'nuova-password')).status, 200);
  assert.equal((await c.call('GET', '/api/me')).status, 200, 'la sessione in uso resta attiva');
  assert.equal((await other.call('GET', '/api/me')).status, 401);
  assert.equal((await login(new Client(), 'ugo')).status, 401);
  assert.equal((await login(new Client(), 'ugo', 'nuova-password')).status, 200);
});

test('reimpostazione admin: sblocca, disconnette e vale solo per gli admin', async () => {
  const c = await register('vera');
  const other = await register('walter');
  const admin = await adminClient();
  const path = `/api/admin/users/${c.id}/password`;
  for (let i = 0; i < 3; i++) await login(new Client('198.51.100.20'), 'vera', 'errata');
  assert.equal((await login(new Client(), 'vera')).status, 423);
  assert.equal((await other.call('POST', path, { password: 'nuova-password' })).status, 403);
  assert.equal((await admin.call('POST', path, { password: 'corta' })).status, 400);
  await admin.ok('POST', path, { password: 'nuova-password' });
  assert.equal((await c.call('GET', '/api/me')).status, 401);
  assert.equal((await login(new Client(), 'vera')).status, 401);
  assert.equal((await login(new Client(), 'vera', 'nuova-password')).status, 200);
  const me = await admin.ok('GET', '/api/me');
  assert.equal((await admin.call('POST', `/api/admin/users/${me.id}/password`, { password: 'nuova-password' })).status, 400);
});

test('IPv6: cambiare indirizzo nella stessa rete non aggira il blocco', async () => {
  await register('zeno');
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
    bot.call('POST', '/api/login', { email: `nessuno${i}-${run}@example.com`, password: 'x' })));
  assert.equal(spray.filter((r) => r.status === 429).length, 5);
  assert.ok(Number(spray.find((r) => r.status === 429).headers.get('retry-after')) > 0);

  const c = await register('yuri');
  const guesses = await Promise.all(Array.from({ length: 12 }, () => c.call('DELETE', '/api/me', { password: 'errata' })));
  assert.equal(guesses.filter((r) => r.status === 429).length, 2);
});

test('i tentativi di injection restano semplice testo o vengono rifiutati', async () => {
  const [a, b] = [await register('igor'), await register('lea')];
  await befriend(a, b, 'lea');
  const nasty = "'; DROP TABLE users; -- <script>alert(1)</script>";
  assert.equal((await a.ok('POST', `/api/chats/${b.id}/messages`, { body: nasty })).body, nasty);
  assert.equal((await a.call('POST', '/api/friends', { user: "' OR '1'='1" })).status, 404);
  assert.equal((await login(new Client(), 'igor', "' OR '1'='1")).status, 401);
  for (const id of ['1 OR 1=1', "1'--", '-1', '1e99', '..%2f..%2fetc%2fpasswd']) {
    assert.equal((await a.call('GET', `/api/chats/${encodeURIComponent(id)}/messages`)).status, 404, id);
    assert.equal((await a.call('GET', `/api/media/${id}`)).status, 404, id);
  }
  assert.equal((await a.call('GET', `/api/chats/${b.id}/messages?before=1;DROP`)).status, 404);
  for (const body of [{ email: { $ne: 1 }, password: { $ne: 1 } }, { email: ['a'], password: ['b'] }, {}]) {
    assert.equal((await new Client().call('POST', '/api/login', body)).status, 401);
  }
  assert.equal((await a.call('PATCH', '/api/me', { chatBackground: ['#ffffff'] })).status, 400);
  assert.equal((await a.call('PATCH', '/api/me', { nickname: 'ad\u200bmin' })).status, 400);
  assert.equal((await a.call('PATCH', '/api/me', { nickname: 'ａｄｍｉｎ' })).status, 409, 'imitazione di admin');
  for (const path of ['/..%2f..%2fetc%2fpasswd', '/%2e%2e/src/server.js', '/.env', '/package.json']) {
    assert.doesNotMatch((await a.call('GET', path)).data.toString(), /root:|express|DB_PASSWORD/, path);
  }
});

test('ogni API riservata rifiuta chi non ha i permessi', async () => {
  const guest = new Client();
  const user = await register('ospite');
  const reserved = [['GET', '/me'], ['PATCH', '/me'], ['DELETE', '/me'], ['POST', '/me/password'], ['GET', '/me/storage'],
    ['GET', '/events'], ['GET', '/friends'], ['POST', '/friends'], ['POST', '/friends/1/accept'], ['DELETE', '/friends/1'],
    ['GET', '/chats'], ['GET', '/chats/1/messages'], ['POST', '/chats/1/messages'], ['POST', '/chats/1/media'],
    ['POST', '/chats/1/read'], ['GET', '/media/1'], ['POST', '/logout']];
  const adminOnly = [['GET', '/admin/users'], ['POST', '/admin/users'], ['POST', '/admin/users/1/unlock'],
    ['POST', '/admin/users/1/password'], ['DELETE', '/admin/users/1'], ['GET', '/ADMIN/users'], ['GET', '/admin//users']];
  for (const [method, path] of [...reserved, ...adminOnly]) {
    assert.equal((await guest.call(method, `/api${path}`)).status, 401, `${method} ${path}`);
  }
  for (const [method, path] of adminOnly) {
    assert.ok([403, 404].includes((await user.call(method, `/api${path}`)).status), `${method} ${path}`);
  }
});

test('caricamenti e connessioni simultanee sono limitati e poi si liberano', async () => {
  const [a, b] = [await register('ciro'), await register('dora')];
  await befriend(a, b, 'dora');
  const big = Buffer.concat([PNG, Buffer.alloc(5 * 1024 * 1024)]);
  const send = (data) => a.call('POST', `/api/chats/${b.id}/media?name=f.png`, data).then((r) => r.status, () => 'chiusa');
  const results = await Promise.all(Array.from({ length: 6 }, () => send(big)));
  assert.ok(results.includes(201) && results.every((s) => [201, 429, 'chiusa'].includes(s)), String(results));
  assert.equal(await send(PNG), 201, 'gli slot si liberano');

  const abort = new AbortController();
  const open = () => fetch(`${BASE}/api/events`, { headers: { Cookie: a.cookie }, signal: abort.signal });
  for (let i = 0; i < 10; i++) assert.equal((await open()).status, 200);
  assert.equal((await open()).status, 429);
  abort.abort();
});
