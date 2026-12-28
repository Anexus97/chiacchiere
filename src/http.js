import { rateLimiter, normalizeIp } from './limits.js';

export class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}
export const fail = (status, message) => { throw new HttpError(status, message); };

/* ---------- Validazione ---------- */

export const text = (value) => (typeof value === 'string' ? value.replaceAll('\0', '').trim() : '');
export function id(value) {
  const n = Number(value);
  if (!Number.isInteger(n) || n < 1 || n > 2147483647) fail(404, 'Elemento non trovato.');
  return n;
}
// Dati cifrati o chiavi prodotti dal browser: il server ne controlla solo la forma.
export function base64(value, min, max = min) {
  if (typeof value !== 'string' || value.length < min || value.length > max || !/^[A-Za-z0-9_-]+$/.test(value)) {
    fail(400, 'Dati cifrati non validi. Ricarica la pagina.');
  }
  return value;
}
export function uuid(value) {
  if (typeof value !== 'string' || !/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(value)) fail(400, 'Richiesta non valida.');
  return value;
}

/* ---------- Limiti contro abusi e tentativi automatici ---------- */

export const clientIp = (req) => normalizeIp(req.ip);
const limit = (max, minutes, keyOf) => {
  const check = rateLimiter(max, minutes);
  return (req, res, next) => {
    const wait = check(keyOf(req));
    if (wait) {
      res.set('Retry-After', String(wait));
      fail(429, `Troppe richieste. Riprova tra ${wait < 60 ? `${wait} secondi` : `${Math.ceil(wait / 60)} min`}.`);
    }
    next();
  };
};
export const limitByIp = (max, minutes) => limit(max, minutes, clientIp);
export const limitByUser = (max, minutes) => limit(max, minutes, (req) => req.user.id);

/* ---------- Eventi in tempo reale (Server-Sent Events) ---------- */

const MAX_STREAMS = 10; // connessioni per utente
const streams = new Map(); // id utente -> connessioni aperte

export function openStream(req, res) {
  const userId = req.user.id;
  if (streams.get(userId)?.size >= MAX_STREAMS) fail(429, 'Troppe finestre aperte.');
  res.set({ 'Content-Type': 'text/event-stream', 'X-Accel-Buffering': 'no' });
  res.flushHeaders();
  res.write('retry: 3000\n\n');
  const stream = { res, session: req.user.session };
  if (!streams.has(userId)) streams.set(userId, new Set());
  streams.get(userId).add(stream);
  const heartbeat = setInterval(() => res.write(': ping\n\n'), 25000);
  res.on('close', () => {
    clearInterval(heartbeat);
    streams.get(userId)?.delete(stream);
    if (!streams.get(userId)?.size) streams.delete(userId);
  });
}
export function notify(userIds, event, data = {}) {
  for (const userId of [userIds].flat()) {
    for (const { res } of streams.get(userId) || []) res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  }
}
export function closeStreams(userId, test = () => true) {
  for (const stream of streams.get(userId) || []) if (test(stream.session)) stream.res.end();
}
export const onlineUsers = () => [...streams.keys()];
export const closeAllStreams = () => { for (const userId of streams.keys()) closeStreams(userId); };
