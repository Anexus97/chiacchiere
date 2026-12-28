// Crittografia end-to-end, solo con WebCrypto. Nessuna di queste chiavi raggiunge il server in chiaro.
const subtle = globalThis.crypto?.subtle;
const utf8 = new TextEncoder();
const EC = { name: 'ECDH', namedCurve: 'P-256' };
const PBKDF2_ITERATIONS = 600000;

export const available = Boolean(subtle);
export const randomBytes = (n) => crypto.getRandomValues(new Uint8Array(n));

export function toBase64(bytes) {
  let s = '';
  for (let i = 0; i < bytes.length; i += 8192) s += String.fromCharCode(...bytes.subarray(i, i + 8192));
  return btoa(s).replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', '');
}
export const fromBase64 = (text) =>
  Uint8Array.from(atob(text.replaceAll('-', '+').replaceAll('_', '/')), (c) => c.charCodeAt(0));

/* ---------- Cifratura simmetrica: AES-256-GCM, [iv | dati cifrati] ---------- */

// "context" non è segreto, ma lega i dati al loro posto: spostati altrove non si decifrano.
export async function sealBytes(key, bytes, context) {
  const iv = randomBytes(12);
  const data = await subtle.encrypt({ name: 'AES-GCM', iv, additionalData: utf8.encode(context) }, key, bytes);
  const out = new Uint8Array(12 + data.byteLength);
  out.set(iv);
  out.set(new Uint8Array(data), 12);
  return out;
}
export async function openBytes(key, sealed, context) {
  return new Uint8Array(await subtle.decrypt(
    { name: 'AES-GCM', iv: sealed.subarray(0, 12), additionalData: utf8.encode(context) }, key, sealed.subarray(12)));
}
export const sealJson = async (key, value, context) =>
  toBase64(await sealBytes(key, utf8.encode(JSON.stringify(value)), context));
export const openJson = async (key, sealed, context) =>
  JSON.parse(new TextDecoder().decode(await openBytes(key, fromBase64(sealed), context)));
export const importAes = (raw) => subtle.importKey('raw', raw, 'AES-GCM', false, ['encrypt', 'decrypt']);

const hkdf = async (secret, info) => ({
  base: await subtle.importKey('raw', secret, 'HKDF', false, ['deriveBits', 'deriveKey']),
  params: { name: 'HKDF', hash: 'SHA-256', salt: new Uint8Array(), info: utf8.encode(`chiacchiere v1|${info}`) },
});
async function deriveAes(secret, info) {
  const { base, params } = await hkdf(secret, info);
  return subtle.deriveKey(params, base, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
}

/* ---------- Password e codice di recupero ---------- */

export const newSalt = () => toBase64(randomBytes(16));

// Dalla password nascono due valori indipendenti: "auth" va al server per il login,
// "key" protegge la chiave privata e resta nel browser.
export async function derivePassword(password, salt) {
  const base = await subtle.importKey('raw', utf8.encode(password.normalize('NFKC')), 'PBKDF2', false, ['deriveBits']);
  const master = new Uint8Array(await subtle.deriveBits(
    { name: 'PBKDF2', hash: 'SHA-256', salt: fromBase64(salt), iterations: PBKDF2_ITERATIONS }, base, 256));
  const auth = await hkdf(master, 'accesso');
  return {
    auth: toBase64(new Uint8Array(await subtle.deriveBits(auth.params, auth.base, 256))),
    key: await deriveAes(master, 'chiave privata'),
  };
}

const ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // 32 simboli, senza I, O, 0, 1
export const newRecoveryCode = () =>
  [...randomBytes(32)].map((b) => ALPHABET[b & 31]).join('').match(/.{4}/g).join('-');
export function recoveryKey(code) {
  const clean = code.toUpperCase().replace(/[^A-Z0-9]/g, '');
  return deriveAes(utf8.encode(clean), 'codice di recupero');
}

/* ---------- Identità: una coppia di chiavi per utente ---------- */

export async function createIdentity() {
  const pair = await subtle.generateKey(EC, true, ['deriveBits']);
  return {
    publicKey: toBase64(new Uint8Array(await subtle.exportKey('raw', pair.publicKey))),
    secret: new Uint8Array(await subtle.exportKey('pkcs8', pair.privateKey)),
  };
}
export const lockSecret = async (secret, key, publicKey) =>
  toBase64(await sealBytes(key, secret, `identità|${publicKey}`));
export const unlockSecret = (locked, key, publicKey) => openBytes(key, fromBase64(locked), `identità|${publicKey}`);
// Non esportabile: nemmeno il codice della pagina può più leggerla, solo usarla.
export const importSecret = (secret) => subtle.importKey('pkcs8', secret, EC, false, ['deriveBits']);

async function sharedKey(privateKey, publicKey, info) {
  const imported = await subtle.importKey('raw', fromBase64(publicKey), EC, false, []);
  const secret = await subtle.deriveBits({ name: 'ECDH', public: imported }, privateKey, 256);
  return deriveAes(new Uint8Array(secret), info);
}
export const personalKey = (privateKey, publicKey) => sharedKey(privateKey, publicKey, 'archivio personale');

/* ---------- Chiavi delle chat ---------- */

const wrapInfo = (chat, epoch, from, to) => `chiave chat|${chat}|${epoch}|${from}|${to}`;
export async function wrapChatKey(raw, { privateKey, from, to, chat, epoch }) {
  return toBase64(await sealBytes(await sharedKey(privateKey, to, wrapInfo(chat, epoch, from, to)), raw, 'chiave'));
}
export async function unwrapChatKey(wrapped, { privateKey, from, to, chat, epoch }) {
  return openBytes(await sharedKey(privateKey, from, wrapInfo(chat, epoch, from, to)), fromBase64(wrapped), 'chiave');
}

// Uguale per entrambi solo se il server non ha sostituito le chiavi.
export async function securityCode(a, b) {
  const hash = new Uint8Array(await subtle.digest('SHA-512', utf8.encode([a, b].sort().join('|'))));
  return Array.from({ length: 12 }, (_, i) =>
    String([...hash.subarray(i * 5, i * 5 + 5)].reduce((n, x) => n * 256 + x, 0) % 100000).padStart(5, '0')).join(' ');
}
