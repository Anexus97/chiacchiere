// Memoria del browser: chiave privata (non esportabile) e codici di sicurezza già visti.
const open = new Promise((resolve, reject) => {
  const req = indexedDB.open('chiacchiere', 1);
  req.onupgradeneeded = () => req.result.createObjectStore('dati');
  req.onsuccess = () => resolve(req.result);
  req.onerror = () => reject(new Error('Il browser non permette di salvare le chiavi. Disattiva la navigazione privata.'));
});
open.catch(() => {});
async function run(mode, fn) {
  const db = await open;
  return new Promise((resolve, reject) => {
    const tx = db.transaction('dati', mode);
    const req = fn(tx.objectStore('dati'));
    tx.oncomplete = () => resolve(req.result);
    tx.onerror = tx.onabort = () => reject(tx.error);
  });
}
const get = (key) => run('readonly', (s) => s.get(key));
const set = (key, value) => run('readwrite', (s) => s.put(value, key));

export const loadIdentity = (userId) => get(`chiave:${userId}`);
export const saveIdentity = (userId, publicKey, privateKey) => set(`chiave:${userId}`, { publicKey, privateKey });
export const forgetIdentity = (userId) => run('readwrite', (s) => s.delete(`chiave:${userId}`));
// Toglie dal browser le chiavi degli account diversi da quello indicato, per esempio eliminati.
export const forgetOthers = (userId) => run('readwrite', (s) => {
  const cursor = s.openCursor(IDBKeyRange.bound('chiave:', 'chiave:\uffff'));
  cursor.onsuccess = () => {
    if (!cursor.result) return;
    if (cursor.result.key !== `chiave:${userId}`) cursor.result.delete();
    cursor.result.continue();
  };
  return cursor;
});
// Dopo l'eliminazione dell'account: via tutto ciò che lo riguarda.
export const forgetEverything = (me) => run('readwrite', (s) => {
  s.delete(`chiave:${me}`);
  s.delete(`avvisi:${me}`);
  s.delete(`annunciati:${me}`);
  return s.delete(IDBKeyRange.bound(`noti:${me}:`, `noti:${me}:\uffff`));
});
export const pinsFor = (me) => ({
  get: async (userId) => (await get(`noti:${me}:${userId}`)) || [],
  set: (userId, keys) => set(`noti:${me}:${userId}`, keys),
});
export const loadWarnings = async (me) => (await get(`avvisi:${me}`)) || [];
export const saveWarnings = (me, list) => set(`avvisi:${me}`, list);

// Messaggi e richieste per cui questo dispositivo ha già mostrato una notifica.
export const loadAnnounced = (me) => get(`annunciati:${me}`);
export const saveAnnounced = (me, value) => set(`annunciati:${me}`, value);
