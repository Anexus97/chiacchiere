// Cambio della propria password, usato dalle impostazioni e dal pannello di amministrazione.
import { $, api, setStatus } from './common.js';
import { derivePassword, newSalt, lockSecret, unlockSecret } from './crypto.js';

// Verifica la password e apre la chiave privata, senza inviare al server né l'una né l'altra.
export async function unlock(me, password) {
  const current = await derivePassword(password, me.salt);
  try {
    return { currentAuth: current.auth, secret: await unlockSecret(me.privateKey, current.key, me.publicKey) };
  } catch { throw new Error('La password attuale non è corretta.'); }
}

export function setupPasswordForm(me) {
  $('password').onsubmit = async (e) => {
    e.preventDefault();
    const { currentPassword, newPassword, repeat } = Object.fromEntries(new FormData(e.target));
    const show = (message, isError) => setStatus(message, isError, 'password-status');
    if (newPassword !== repeat) { show('Le due nuove password non coincidono.', true); return; }
    try {
      const { currentAuth, secret } = await unlock(me, currentPassword);
      const salt = newSalt();
      const next = await derivePassword(newPassword, salt);
      const locked = await lockSecret(secret, next.key, me.publicKey);
      await api('/me/password', { method: 'POST', body: { currentAuth, auth: next.auth, salt, privateKey: locked } });
      Object.assign(me, { salt, privateKey: locked });
      $('password').reset();
      show('Password cambiata. Gli altri dispositivi sono stati disconnessi.');
    } catch (err) { show(err.message, true); }
  };
}
