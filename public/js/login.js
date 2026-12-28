import { $, api, requireEncryption } from './common.js';
import './pwa.js';
import {
  derivePassword, newSalt, createIdentity, lockSecret, unlockSecret, importSecret, newRecoveryCode, recoveryKey,
} from './crypto.js';
import { saveIdentity, forgetOthers } from './keystore.js';

const form = $('form');
let registering = false;
let home = '/'; // gli amministratori entrano nel loro pannello, gli altri nelle chat
let pending = null; // dati del login in attesa di una nuova password

const show = (id) => { for (const x of ['form', 'change', 'recovery']) $(x).hidden = x !== id; };
if (requireEncryption()) {
  show('form');
  api('/registration').then(({ open }) => { $('switch').hidden = !open; }).catch(() => {});
}

function setMode(register) {
  registering = register;
  $('tab-login').setAttribute('aria-pressed', !register);
  $('tab-register').setAttribute('aria-pressed', register);
  $('nickname-field').hidden = !register;
  form.nickname.disabled = !register;
  form.nickname.required = register;
  form.password.minLength = register ? 10 : 0;
  form.password.autocomplete = register ? 'new-password' : 'current-password';
  $('hint').hidden = !register;
  $('submit').textContent = register ? 'Crea account' : 'Accedi';
  $('error').textContent = '';
}
$('tab-login').onclick = () => setMode(false);
$('tab-register').onclick = () => setMode(true);

// Nuova coppia di chiavi: al server arrivano solo la parte pubblica e quella privata già cifrata.
async function newIdentity(passwordKey) {
  const { publicKey, secret } = await createIdentity();
  const code = newRecoveryCode();
  return {
    code, secret,
    body: {
      publicKey, privateKey: await lockSecret(secret, passwordKey, publicKey),
      recoveryKey: await lockSecret(secret, await recoveryKey(code), publicKey),
    },
  };
}
async function finish(publicKey, secret, code) {
  const { id, isAdmin } = await api('/me');
  if (isAdmin) home = '/admin';
  await saveIdentity(id, publicKey, await importSecret(secret));
  await forgetOthers(id);
  if (!code) { location.replace(home); return; }
  $('code').textContent = code;
  show('recovery');
}

async function register({ email, nickname, password }) {
  const salt = newSalt();
  const { auth, key } = await derivePassword(password, salt);
  const identity = await newIdentity(key);
  await api('/register', { method: 'POST', body: { email, nickname, auth, salt, ...identity.body } });
  await finish(identity.body.publicKey, identity.secret, identity.code);
}

async function login({ email, password }) {
  const known = (await api('/prelogin', { method: 'POST', body: { email } })).salt;
  const salt = known || newSalt();
  const { auth, key } = await derivePassword(password, salt);
  // Senza sale l'account precede la cifratura: questo login lo aggiorna.
  await api('/login', { method: 'POST', body: known ? { email, auth } : { email, auth: password, upgrade: { auth, salt } } });
  const me = await api('/me');
  if (!me.temporaryPassword && !me.publicKey) {
    const identity = await newIdentity(key);
    await api('/me/keys', { method: 'PUT', body: identity.body });
    return finish(identity.body.publicKey, identity.secret, identity.code);
  }
  const secret = me.temporaryPassword ? null : await unlockSecret(me.privateKey, key, me.publicKey).catch(() => null);
  if (secret) return finish(me.publicKey, secret);
  pending = { me, currentAuth: auth };
  $('code-fields').hidden = !me.publicKey;
  $('change-intro').textContent = me.publicKey
    ? 'La password è stata reimpostata. Per rileggere i tuoi messaggi serve anche il codice di recupero.'
    : 'Hai effettuato l\'accesso con una password temporanea.';
  show('change');
}

async function guarded(formElement, errorId, action) {
  const button = formElement.querySelector('button.primary');
  button.disabled = true;
  $(errorId).textContent = '';
  try { await action(Object.fromEntries(new FormData(formElement))); } catch (err) { $(errorId).textContent = err.message; }
  button.disabled = false;
}
form.onsubmit = (e) => {
  e.preventDefault();
  guarded(form, 'error', registering ? register : login);
};
$('change').onsubmit = (e) => {
  e.preventDefault();
  guarded($('change'), 'change-error', async ({ password, repeat, code, fresh }) => {
    if (password !== repeat) throw new Error('Le due password non coincidono.');
    const { me, currentAuth } = pending;
    const salt = newSalt();
    const { auth, key } = await derivePassword(password, salt);
    const body = { currentAuth, auth, salt };
    if (me.publicKey && !fresh) {
      const secret = await unlockSecret(me.recoveryKey, await recoveryKey(code), me.publicKey)
        .catch(() => { throw new Error('Il codice di recupero non è corretto.'); });
      await api('/me/password', { method: 'POST', body: { ...body, privateKey: await lockSecret(secret, key, me.publicKey) } });
      return finish(me.publicKey, secret);
    }
    const identity = await newIdentity(key);
    await api('/me/password', { method: 'POST', body: { ...body, ...identity.body } });
    return finish(identity.body.publicKey, identity.secret, identity.code);
  });
};
$('copy').onclick = async () => {
  await navigator.clipboard.writeText($('code').textContent);
  $('copy').textContent = 'Copiato';
};
$('saved').onchange = () => { $('enter').disabled = !$('saved').checked; };
$('enter').onclick = () => location.replace(home);
