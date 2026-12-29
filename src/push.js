// Notifiche push: un'iscrizione per ogni sessione, quindi per ogni dispositivo collegato.
// Quando la sessione finisce (uscita, cambio password, disconnessione) sparisce anche l'iscrizione.
import dns from 'node:dns';
import net from 'node:net';
import { setTimeout as sleep } from 'node:timers/promises';
import express from 'express';
import { query } from './db.js';
import { fail, limitByUser } from './http.js';
import { validEndpoint, newPushKeys, pushRequest } from './webpush.js';

const DELAY = 700; // raggruppa i messaggi ravvicinati e dà il tempo di leggerli a chi ha la chat aperta
let keys;
// Se il server ha un IPv6 che non funziona, Node passa a IPv4 solo dopo questo tempo: il quarto di secondo
// predefinito non basta sulle reti lente e la connessione fallirebbe del tutto.
net.setDefaultAutoSelectFamilyAttemptTimeout(2000);
// E provando prima IPv4 non si perde quel tempo a ogni avviso.
dns.setDefaultResultOrder('ipv4first');

export async function setupPush() {
  const fresh = newPushKeys();
  await query('UPDATE server_settings SET push_public_key = $1, push_private_key = $2 WHERE push_public_key IS NULL',
    [fresh.publicKey, fresh.privateKey]);
  [keys] = await query('SELECT push_public_key AS "publicKey", push_private_key AS "privateKey" FROM server_settings');
}

export const router = express.Router();
router.get('/push', (req, res) => res.json({ publicKey: keys.publicKey }));

router.put('/push', limitByUser(60, 60), async (req, res) => {
  const { endpoint, contact } = req.body || {};
  if (!validEndpoint(endpoint)) fail(400, 'Il servizio di notifiche di questo browser non è supportato.');
  if (typeof contact !== 'string' || contact.length > 300 || !/^https?:\/\/[^\s/]+$/.test(contact)) fail(400, 'Richiesta non valida.');
  // Lo stesso browser può essere passato a un'altra sessione.
  await query('DELETE FROM push_subscriptions WHERE endpoint = $1 AND session <> $2', [endpoint, req.user.session]);
  await query(
    `INSERT INTO push_subscriptions (session, endpoint, contact) VALUES ($1, $2, $3)
     ON CONFLICT (session) DO UPDATE SET endpoint = $2, contact = $3`,
    [req.user.session, endpoint, contact.replace(/^http:/, 'https:')]);
  res.json({ ok: true });
});

router.delete('/push', async (req, res) => {
  await query('DELETE FROM push_subscriptions WHERE session = $1', [req.user.session]);
  res.json({ ok: true });
});

// Notifica di prova: il prossimo avviso al dispositivo che l'ha chiesta, entro un minuto, ha un testo dedicato.
const tests = new Map(); // sessione -> scadenza
export function takeTest(session) {
  const active = tests.get(session) > Date.now();
  tests.delete(session);
  return active;
}

router.post('/push/test', limitByUser(20, 10), async (req, res) => {
  const [target] = await query('SELECT endpoint, contact FROM push_subscriptions WHERE session = $1', [req.user.session]);
  if (!target) fail(409, 'Le notifiche non sono attive su questo dispositivo.');
  for (const [session, end] of tests) if (end <= Date.now()) tests.delete(session);
  tests.set(req.user.session, Date.now() + 60000);
  let accepted;
  try { accepted = await deliver(target, [0]); } catch (err) {
    console.error('Notifica di prova non inviata:', err.message);
    fail(424, `Il server non riesce a inviare notifiche. ${err.message}`);
  }
  if (!accepted) fail(409, 'Questo dispositivo non accetta più notifiche: disattivale e attivale di nuovo.');
  res.json({ ok: true });
});

// Restituisce false se l'iscrizione non vale più. Gli errori passeggeri si ritentano dopo le attese indicate.
async function deliver(target, delays = [0, 3000, 15000]) {
  let error;
  for (const delay of delays) {
    if (delay) await sleep(delay, null, { ref: false });
    try { return await attempt(target); } catch (err) {
      error = err;
      if (err.permanent) break;
    }
  }
  throw error;
}
async function attempt({ endpoint, contact }) {
  const { hostname } = new URL(endpoint);
  const res = await fetch(endpoint, { ...pushRequest(endpoint, contact, keys), redirect: 'error', signal: AbortSignal.timeout(10000) })
    .catch((err) => { throw new Error(`${hostname} non raggiungibile: ${err.cause?.code || err.cause?.message || err.message}`); });
  if (res.status === 404 || res.status === 410) { // app disinstallata o permesso revocato
    await query('DELETE FROM push_subscriptions WHERE endpoint = $1', [endpoint]);
  } else if (!res.ok) {
    throw Object.assign(new Error(`${hostname} ha risposto ${res.status}: ${(await res.text()).slice(0, 200)}`),
      { permanent: res.status < 500 && res.status !== 429 });
  }
  await res.body?.cancel().catch(() => {});
  return res.ok;
}

const waiting = new Map(); // utente -> motivi dell'avviso in partenza: 'count' (messaggi) o 'requests' (amicizia)
// Avvisa tra poco, ma solo se a quel punto il riassunto dice che per quel motivo c'è ancora qualcosa di nuovo.
export function pushSoon(userIds, reason, summary) {
  for (const userId of userIds) {
    if (waiting.has(userId)) { waiting.get(userId).add(reason); continue; }
    const reasons = new Set([reason]);
    waiting.set(userId, reasons);
    setTimeout(async () => {
      waiting.delete(userId);
      try {
        const targets = await query(
          `SELECT p.endpoint, p.contact FROM push_subscriptions p JOIN sessions s ON s.token_hash = p.session
           WHERE s.user_id = $1 AND s.expires_at > now()`, [userId]);
        if (!targets.length) return;
        const news = await summary(userId);
        if (![...reasons].some((r) => news[r] > 0)) return;
        await Promise.all(targets.map((t) => deliver(t).catch((err) => console.error('Notifica non inviata:', err.message))));
      } catch (err) { console.error('Notifiche:', err.message); }
    }, DELAY).unref();
  }
}
