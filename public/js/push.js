// Notifiche su questo dispositivo: attivazione, disattivazione e allineamento con il server.
// Normalmente passano dal servizio push del browser e arrivano anche ad app chiusa. Se quello non è
// disponibile, avvisa comunque la pagina finché resta aperta.
import { $, api, setStatus } from './common.js';
import { toBase64, fromBase64 } from './crypto.js';

const supported = 'serviceWorker' in navigator && 'Notification' in window;
const ios = /iPhone|iPad|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
const sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });

// Alcuni browser restano in attesa senza fine.
const inTime = (promise, ms, message) => Promise.race([promise, sleep(ms).then(() => { throw new Error(message); })]);

async function worker() {
  try { await navigator.serviceWorker.register('/sw.js'); } catch (err) {
    throw new Error(`Il browser non riesce ad avviare le notifiche. ${err.message}`);
  }
  return inTime(navigator.serviceWorker.ready, 15000, 'Il browser non riesce ad avviare le notifiche: chiudi tutte le schede di Chiacchiere e riprova.');
}
const existing = async () => (await navigator.serviceWorker.getRegistration('/'))?.pushManager?.getSubscription();

async function register(pushManager) {
  const { publicKey } = await api('/push');
  let subscription = await pushManager.getSubscription();
  // Iscrizione fatta con una chiave diversa, per esempio prima di ripartire con un database nuovo.
  const used = subscription?.options.applicationServerKey;
  if (used && toBase64(new Uint8Array(used)) !== publicKey) {
    await subscription.unsubscribe();
    subscription = null;
  }
  try {
    subscription ||= await pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: fromBase64(publicKey) });
  } catch (err) {
    if (err.name !== 'AbortError') throw err;
    throw new Error(navigator.brave ? 'In Brave va attivato "Usa i servizi Google per la messaggistica push", in Impostazioni → Privacy e sicurezza.'
      : 'Il servizio di notifiche del browser non è raggiungibile: può bloccarlo la rete, una VPN o un\'estensione.');
  }
  if (choice.get() !== 'on') { await subscription.unsubscribe(); return; } // disattivate durante l'attesa
  await api('/push', { method: 'PUT', body: { endpoint: subscription.endpoint, contact: location.origin } });
}
// La prima iscrizione di un browser può richiedere anche mezzo minuto. Scaduta l'attesa prosegue da sola.
let registering = null;
async function subscribe() {
  const { pushManager } = await worker();
  if (!pushManager) throw new Error('Questo browser non ha un servizio di notifiche.');
  registering ||= register(pushManager).finally(() => { registering = null; });
  await inTime(registering, 60000, 'Il servizio di notifiche del browser non ha ancora risposto: l\'attivazione prosegue finché questa pagina è aperta e si ripete alla prossima apertura.');
}

// Scelta fatta su questo dispositivo: 'on', 'off' o assente.
const choice = {
  get: () => { try { return localStorage.getItem('notifiche'); } catch { return null; } },
  set: (value) => { try { localStorage.setItem('notifiche', value); } catch { /* memoria del browser disattivata */ } },
};
const isActive = () => supported && Notification.permission === 'granted' && choice.get() === 'on';

// Va chiamata direttamente da un tocco, altrimenti Safari ignora la richiesta di permesso.
// waiting: chiamata se la risposta tarda, perché alcuni browser nascondono la richiesta dietro un'icona.
async function askPermission(waiting) {
  const timer = setTimeout(waiting, 2500);
  const answer = await Notification.requestPermission();
  clearTimeout(timer);
  if (answer === 'denied') {
    throw new Error('Le notifiche sono bloccate per questo sito. Clicca l\'icona a sinistra dell\'indirizzo, consenti le notifiche e ricarica la pagina (sul telefono: impostazioni di notifica dell\'app o del browser). In navigazione in incognito non sono disponibili.');
  }
  if (answer !== 'granted') throw new Error('La richiesta è stata chiusa senza risposta: riprova e scegli "Consenti".');
}
const STARTING = 'Attivazione in corso: la prima volta può volerci fino a un minuto…';
const WAITING = 'Rispondi "Consenti" alla richiesta del browser. Se non la vedi, clicca la campanella o l\'icona accanto all\'indirizzo.';

// Notifica di prova: restituisce che cosa è successo davvero.
const HIDDEN = 'Se non la vedi la nasconde il dispositivo: controlla che nelle impostazioni di sistema le notifiche del browser siano consentite e che "Non disturbare" sia spento.';
async function test() {
  const shown = new Promise((resolve) => {
    navigator.serviceWorker.addEventListener('message', (e) => { if (e.data === 'prova-mostrata') resolve(true); });
  });
  let problem;
  try {
    await subscribe();
    await api('/push/test', { method: 'POST' });
    if (await Promise.race([shown, sleep(15000)])) return `Funziona: la notifica di prova è arrivata. ${HIDDEN}`;
    problem = 'La notifica di prova è partita ma non è arrivata entro 15 secondi.';
  } catch (err) { problem = err.message; }
  (await worker()).active.postMessage('prova');
  throw new Error(`Le notifiche arrivano solo mentre Chiacchiere è aperta, anche in un'altra scheda. ${problem}`);
}
async function enable(waiting) {
  await askPermission(waiting);
  await worker();
  choice.set('on');
}

// A ogni avvio: dopo un nuovo accesso il server non conosce più l'iscrizione, e a volte il telefono la perde.
export async function syncPush() {
  if (!supported || Notification.permission !== 'granted') return;
  if (choice.get() === null && await existing()) choice.set('on');
  if (choice.get() === 'on') await subscribe();
}

// Pagina aperta: se dopo qualche secondo l'avviso push non è arrivato, i messaggi nuovi li annuncia lei.
// Toglie anche le notifiche di ciò che è stato letto, qui o su un altro dispositivo.
export function watchNews(events, me) {
  if (!supported) return;
  const check = async () => {
    if (!isActive()) return;
    await sleep(await existing().catch(() => null) ? 4000 : 700);
    (await navigator.serviceWorker.ready).active.postMessage('controlla');
  };
  const dismiss = async (test) => {
    const registration = await navigator.serviceWorker.getRegistration('/');
    for (const n of await registration?.getNotifications() || []) if (test(n)) n.close();
  };
  events.addEventListener('message', (e) => { if (JSON.parse(e.data).senderId !== me.id) check().catch(() => {}); });
  events.addEventListener('friends', () => check().catch(() => {}));
  events.addEventListener('read', (e) => {
    const { conversationId, userId, lastRead } = JSON.parse(e.data);
    if (userId === me.id) dismiss((n) => n.data?.chatId === conversationId && Number(n.tag.slice(1)) <= lastRead).catch(() => {});
  });
  events.addEventListener('deleted', (e) => {
    const { id } = JSON.parse(e.data);
    dismiss((n) => n.tag === `m${id}`).catch(() => {});
  });
  if (location.pathname.startsWith('/rubrica')) dismiss((n) => n.data?.requests).catch(() => {});
}

// Invito mostrato nell'elenco delle chat finché le notifiche non sono attive o si rinuncia.
export async function offerPush() {
  const box = $('push-offer');
  const close = () => { box.hidden = true; };
  if (choice.get() !== null || isActive()) return;
  if (supported ? Notification.permission === 'denied' : !ios) return;
  const say = (message) => { $('push-offer-text').textContent = message; };
  say(supported ? 'Vuoi un avviso quando arriva un messaggio?'
    : 'Per ricevere le notifiche su iPhone e iPad: tocca Condividi, "Aggiungi alla schermata Home" e apri l\'app da lì.');
  $('push-offer-yes').hidden = !supported;
  $('push-offer-no').onclick = () => { if (!isActive()) choice.set('off'); close(); };
  $('push-offer-yes').onclick = async () => {
    $('push-offer-yes').disabled = true;
    say(STARTING);
    try {
      await enable(() => say(WAITING));
      say(STARTING);
      await test();
      close();
    } catch (err) {
      say(err.message);
      $('push-offer-yes').hidden = isActive(); // attive, ma con un limite da leggere
    }
    $('push-offer-yes').disabled = false;
  };
  box.hidden = false;
}

// Riquadro "Notifiche" delle impostazioni.
export async function setupPush() {
  const show = (message, isError) => setStatus(message, isError, 'push-status');
  const render = () => {
    const active = isActive();
    $('push-text').textContent = active ? 'Attive su questo dispositivo.'
      : supported ? 'Ricevi un avviso quando arriva un messaggio o una richiesta di amicizia, anche ad app chiusa. Va attivato su ogni dispositivo.'
      : ios ? 'Su iPhone e iPad le notifiche funzionano solo dopo aver aggiunto l\'app alla schermata Home: aprila da lì e torna in questa pagina.'
      : 'Questo browser non permette le notifiche.';
    $('push').hidden = !supported;
    $('push-test').hidden = !active;
    $('push').textContent = active ? 'Disattiva le notifiche' : 'Attiva le notifiche';
  };
  const run = (task) => async () => {
    $('push').disabled = $('push-test').disabled = true;
    show('Un momento…');
    let message;
    let failed = false;
    try { message = await task(); } catch (err) { message = err.message; failed = true; }
    render();
    show(message, failed);
    $('push').disabled = $('push-test').disabled = false;
  };
  $('push').onclick = run(async () => {
    if (!isActive()) {
      await enable(() => show(WAITING));
      render();
      show(STARTING);
      return test();
    }
    choice.set('off');
    await api('/push', { method: 'DELETE' });
    await (await existing())?.unsubscribe();
    return 'Notifiche disattivate.';
  });
  $('push-test').onclick = run(test);
  render();
  await syncPush().finally(render);
}
