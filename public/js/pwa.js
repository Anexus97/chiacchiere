// Installazione come app sul telefono o sul computer.
import { $ } from './common.js';

if ('serviceWorker' in navigator) navigator.serviceWorker.register('/sw.js').catch(() => {}); // push.js ne spiega gli errori

const installed = () => matchMedia('(display-mode: standalone)').matches || navigator.standalone === true;
let prompt = null; // offerta del browser (Chrome, Edge, Android)
let update = () => {};
addEventListener('beforeinstallprompt', (e) => { e.preventDefault(); prompt = e; update(); });
addEventListener('appinstalled', () => { prompt = null; update(true); });

// Riquadro "Installa l'app" delle impostazioni.
export function setupInstall() {
  const ios = /iPhone|iPad|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  update = (done = installed()) => {
    $('install').hidden = done || !prompt;
    $('install-text').textContent = done ? 'L\'app è installata su questo dispositivo.'
      : prompt ? 'Aggiungi Chiacchiere alle tue app: si apre a tutto schermo, con la sua icona.'
      : ios ? 'Su iPhone e iPad: tocca Condividi e poi "Aggiungi alla schermata Home". Al primo avvio dovrai accedere di nuovo.'
      : 'Apri il menu del browser e scegli "Installa app" o "Aggiungi a schermata Home". Se la voce non c\'è, l\'app è già installata oppure il browser non lo permette.';
  };
  $('install').onclick = async () => {
    const offer = prompt;
    prompt = null; // ogni offerta si può usare una volta sola
    await offer.prompt();
    await offer.userChoice;
    update();
  };
  update();
}
