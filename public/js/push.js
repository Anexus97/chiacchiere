// Notifiche push su questo dispositivo: attivazione, disattivazione e allineamento con il server.
import { $, api, setStatus } from './common.js';
import { toBase64, fromBase64 } from './crypto.js';

const supported = 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window;
const existing = async () => (await navigator.serviceWorker.getRegistration('/'))?.pushManager.getSubscription();

// Alcuni browser restano in attesa senza fine se il loro servizio non è raggiungibile.
const inTime = (promise) => Promise.race([promise, new Promise((_, reject) => {
  setTimeout(() => reject(new Error('Il servizio di notifiche del browser non risponde, riprova più tardi.')), 30000);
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

// A ogni avvio: dopo un nuovo accesso il server non conosce più l'iscrizione di questo dispositivo.
export async function syncPush() {
  if (supported && Notification.permission === 'granted' && await existing()) await subscribe();
}

// Riquadro "Notifiche" delle impostazioni.
export async function setupPush() {
  const show = (message, isError) => setStatus(message, isError, 'push-status');
  const render = async () => {
    const active = supported && Notification.permission === 'granted' && Boolean(await existing());
    $('push-text').textContent = active ? 'Attive su questo dispositivo.'
      : supported ? 'Ricevi un avviso quando arriva un messaggio o una richiesta di amicizia, anche ad app chiusa. Va attivato su ogni dispositivo.'
      : /iPhone|iPad|iPod/.test(navigator.userAgent) || navigator.maxTouchPoints > 1
        ? 'Su iPhone e iPad le notifiche funzionano solo dopo aver aggiunto l\'app alla schermata Home: aprila da lì e torna in questa pagina.'
        : 'Questo browser non permette le notifiche.';
    $('push').hidden = !supported;
    $('push').textContent = active ? 'Disattiva le notifiche' : 'Attiva le notifiche';
    return active;
  };
  let active = await render();
  $('push').onclick = async () => {
    $('push').disabled = true;
    try {
      if (active) {
        await api('/push', { method: 'DELETE' });
        await (await existing())?.unsubscribe();
        show('Notifiche disattivate.');
      } else {
        // La richiesta di permesso deve partire subito dal tocco, altrimenti Safari la ignora.
        if (await Notification.requestPermission() !== 'granted') {
          throw new Error('Permesso negato: consenti le notifiche per questo sito nelle impostazioni del browser o del telefono.');
        }
        await subscribe();
        show('Notifiche attivate.');
      }
    } catch (err) {
      show(err.name === 'AbortError' ? 'Il servizio di notifiche del browser non risponde, riprova più tardi.' : err.message, true);
    }
    active = await render();
    $('push').disabled = false;
  };
  await syncPush();
}
