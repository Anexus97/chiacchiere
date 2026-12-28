import net from 'node:net';

// Limita quante volte la stessa chiave (IP o utente) può ripetere un'operazione.
export function rateLimiter(max, minutes) {
  const windowMs = minutes * 60000;
  const hits = new Map();
  setInterval(() => {
    const now = Date.now();
    for (const [key, hit] of hits) if (hit.reset <= now) hits.delete(key);
  }, 60000).unref();
  // Restituisce 0 se è consentito, altrimenti i secondi da attendere.
  return (key) => {
    const now = Date.now();
    let hit = hits.get(key);
    if (!hit || hit.reset <= now) hits.set(key, hit = { count: 0, reset: now + windowMs });
    hit.count++;
    return hit.count > max ? Math.ceil((hit.reset - now) / 1000) : 0;
  };
}

// Una connessione IPv6 dispone di miliardi di indirizzi nella stessa rete /64:
// vanno contati come uno solo, altrimenti basta cambiarli per aggirare i limiti.
export function normalizeIp(ip = '') {
  const v4 = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(ip)?.[1] || ip;
  if (net.isIPv4(v4)) return v4;
  if (!net.isIPv6(ip)) return 'sconosciuto';
  const [head, tail] = ip.split('%')[0].split('::');
  const left = head ? head.split(':') : [];
  const right = tail ? tail.split(':') : [];
  const zeros = tail === undefined ? 0 : Math.max(0, 8 - left.length - right.length);
  const groups = [...left, ...Array(zeros).fill('0'), ...right];
  return `${groups.slice(0, 4).map((g) => parseInt(g, 16).toString(16)).join(':')}::/64`;
}
