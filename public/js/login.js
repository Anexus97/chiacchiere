import { $, api } from './common.js';

const form = $('form');
let registering = false;

function setMode(register) {
  registering = register;
  $('tab-login').setAttribute('aria-pressed', !register);
  $('tab-register').setAttribute('aria-pressed', register);
  $('nickname-field').hidden = !register;
  form.nickname.disabled = !register;
  form.nickname.required = register;
  form.password.minLength = register ? 8 : 0;
  form.password.autocomplete = register ? 'new-password' : 'current-password';
  $('hint').hidden = !register;
  $('submit').textContent = register ? 'Crea account' : 'Accedi';
  $('error').textContent = '';
}
$('tab-login').onclick = () => setMode(false);
$('tab-register').onclick = () => setMode(true);

form.onsubmit = async (e) => {
  e.preventDefault();
  $('submit').disabled = true;
  $('error').textContent = '';
  try {
    await api(registering ? '/register' : '/login',
      { method: 'POST', body: Object.fromEntries(new FormData(form)) });
    location.replace('/');
  } catch (err) {
    $('error').textContent = err.message;
    $('submit').disabled = false;
  }
};
