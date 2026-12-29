// Protocollo Web Push (RFC 8030 e 8292) senza contenuto: ai servizi di Google, Apple, Mozilla e Microsoft
// arriva solo un segnale vuoto. Che cosa mostrare lo chiede poi il dispositivo al nostro server.
import crypto from 'node:crypto';

// Il server contatta l'indirizzo indicato dal browser: accettare solo i servizi noti
// impedisce di usarlo per raggiungere altri computer, per esempio della rete interna.
const SERVICES = /^(fcm\.googleapis\.com|web\.push\.apple\.com|([a-z0-9-]+\.)+(push\.apple\.com|push\.services\.mozilla\.com|notify\.windows\.com))$/;
export function validEndpoint(value) {
  if (typeof value !== 'string' || value.length > 1000 || !URL.canParse(value)) return false;
  const url = new URL(value);
  return url.protocol === 'https:' && !url.port && !url.username && !url.password && SERVICES.test(url.hostname);
}

export function newPushKeys() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const { x, y } = publicKey.export({ format: 'jwk' });
  return {
    publicKey: Buffer.concat([Buffer.from([4]), Buffer.from(x, 'base64url'), Buffer.from(y, 'base64url')]).toString('base64url'),
    privateKey: privateKey.export({ format: 'pem', type: 'pkcs8' }),
  };
}

// "contact" è l'indirizzo pubblico dell'app: il protocollo chiede di dire chi invia.
export function pushRequest(endpoint, contact, keys, now = Date.now()) {
  const encode = (value) => Buffer.from(JSON.stringify(value)).toString('base64url');
  const claims = { aud: new URL(endpoint).origin, exp: Math.floor(now / 1000) + 12 * 3600, sub: contact };
  const content = `${encode({ typ: 'JWT', alg: 'ES256' })}.${encode(claims)}`;
  const signature = crypto.sign('sha256', Buffer.from(content), { key: keys.privateKey, dsaEncoding: 'ieee-p1363' }).toString('base64url');
  return {
    method: 'POST',
    headers: {
      Authorization: `vapid t=${content}.${signature}, k=${keys.publicKey}`,
      // Niente "Topic": Google consegna solo una ventina di avvisi ravvicinati con lo stesso argomento, poi li trattiene.
      TTL: '86400', Urgency: 'high',
    },
  };
}
