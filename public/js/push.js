// Notifiche push su questo dispositivo: attivazione, disattivazione e allineamento con il server.
import { $, api, setStatus } from './common.js';
import { toBase64, fromBase64 } from './crypto.js';

const supported = 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window;
const ios = /iPhone|iPad|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
const existing = async () => (await navigator.serviceWorker.getRegistration('/'))?.pushManager.getSubscription();

// Alcuni browser restano in attesa senza fine se il loro servizio non è raggiungibile.
const inTime = (promise) => Promise.race([promise, new Promise((_, reject) => {
  setTimeout(() => reject(new Error('Il servizio di notifiche del browser non risponde, riprova più tardi.')), 60000);
})]);

async function subscribe() {
  const { publicKey } = await api('/push');
  const { pushManager } = await navigator.serviceWorker.ready;
  let subscription = await pushManager.getSubscription();
  // Iscrizione fatta con una chiave diversa, per esempio prima di ripartire con un database nuovo.
  const used = subscription?.options.applicationServerKey;
  if (used && toBase64(new Uint8Array(used)) !== publicKey) {
    await subscription.unsubscribe();
    subscription = null;
  }
  subscription ||= await inTime(pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: fromBase64(publicKey) }));
  await api('/push', { method: 'PUT', body: { endpoint: subscription.endpoint, contact: location.origin } });
}

// Scelta fatta su questo dispositivo: 'on', 'off' o assente.
const choice = {
  get: () => { try { return localStorage.getItem('notifiche'); } catch { return null; } },
  set: (value) => { try { localStorage.setItem('notifiche', value); } catch { /* memoria del browser disattivata */ } },
};
const isActive = async () => supported && Notification.permission === 'granted' && Boolean(await existing());
const test = () => api('/push/test', { method: 'POST' });

// Va chiamata direttamente da un tocco, altrimenti Safari ignora la richiesta di permesso.
async function enable() {
  if (await Notification.requestPermission() !== 'granted') {
    throw new Error('Permesso negato: consenti le notifiche per Chiacchiere nelle impostazioni del telefono o del browser.');
  }
  try { await subscribe(); } catch (err) {
    throw err.name === 'AbortError' ? new Error('Il servizio di notifiche del browser non risponde, riprova più tardi.') : err;
  }
  choice.set('on');
  await test();
}

// A ogni avvio: dopo un nuovo accesso il server non conosce più l'iscrizione, e a volte il telefono la perde.
export async function syncPush() {
  if (!supported || Notification.permission !== 'granted') return;
  if (choice.get() === null && await existing()) choice.set('on');
  if (choice.get() === 'on') await subscribe();
}

// Invito mostrato nell'elenco delle chat finché le notifiche non sono attive o si rinuncia.
export async function offerPush() {
  const box = $('push-offer');
  const close = () => { box.hidden = true; };
  if (choice.get() !== null || await isActive()) return;
  if (supported ? Notification.permission === 'denied' : !ios) return;
  $('push-offer-text').textContent = supported ? 'Vuoi un avviso quando arriva un messaggio?'
    : 'Per ricevere le notifiche su iPhone e iPad: tocca Condividi, "Aggiungi alla schermata Home" e apri l\'app da lì.';
  $('push-offer-yes').hidden = !supported;
  $('push-offer-no').onclick = () => { choice.set('off'); close(); };
  $('push-offer-yes').onclick = async () => {
    $('push-offer-yes').disabled = true;
    $('push-offer-text').textContent = 'Attivazione in corso…';
    try { await enable(); close(); } catch (err) { $('push-offer-text').textContent = err.message; }
    $('push-offer-yes').disabled = false;
  };
  box.hidden = false;
}

// Riquadro "Notifiche" delle impostazioni.
export async function setupPush() {
  const show = (message, isError) => setStatus(message, isError, 'push-status');
  const TESTED = 'Notifica di prova inviata. Se non compare entro qualche secondo, controlla che il telefono o il computer consenta le notifiche di Chiacchiere e che non sia attivo "Non disturbare".';
  const render = async () => {
    const active = await isActive();
    $('push-text').textContent = active ? 'Attive su questo dispositivo.'
      : supported ? 'Ricevi un avviso quando arriva un messaggio o una richiesta di amicizia, anche ad app chiusa. Va attivato su ogni dispositivo.'
      : ios ? 'Su iPhone e iPad le notifiche funzionano solo dopo aver aggiunto l\'app alla schermata Home: aprila da lì e torna in questa pagina.'
      : 'Questo browser non permette le notifiche.';
    $('push').hidden = !supported;
    $('push-test').hidden = !active;
    $('push').textContent = active ? 'Disattiva le notifiche' : 'Attiva le notifiche';
    return active;
  };
  let active = await render();
  const run = (task) => async () => {
    $('push').disabled = $('push-test').disabled = true;
    show('Un momento…');
    let message;
    let failed = false;
    try { message = await task(); } catch (err) { message = err.message; failed = true; }
    active = await render();
    show(message, failed);
    $('push').disabled = $('push-test').disabled = false;
  };
  $('push').onclick = run(async () => {
    if (!active) { await enable(); return `Notifiche attivate. ${TESTED}`; }
    choice.set('off');
    await api('/push', { method: 'DELETE' });
    await (await existing())?.unsubscribe();
    return 'Notifiche disattivate.';
  });
  $('push-test').onclick = run(async () => { await subscribe(); await test(); return TESTED; });
  await syncPush();
  active = await render();
}
