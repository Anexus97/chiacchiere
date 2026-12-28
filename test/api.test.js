// Prova l'applicazione in esecuzione dall'esterno, come farebbe un browser.
// Variabili: BASE_URL, ADMIN_EMAIL, ADMIN_PASSWORD. Usare solo su un'istanza di prova.
import test from 'node:test';
import assert from 'node:assert/strict';

const BASE = process.env.BASE_URL || 'http://localhost:8080';
const run = Date.now().toString(36);
const PASSWORD = 'password-di-prova';
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');

class Client {
  constructor(ip = '203.0.113.1') { this.ip = ip; this.cookie = ''; }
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
