import { api, setUnauthorizedHandler } from './api.js';
import { $ } from './utils.js';
import { initDashboard, loadDashboard } from './views/dashboard.js';
import { initBoard, loadBoard } from './views/board.js';
import { initSubscribers, loadSubscribers } from './views/subscribers.js';
import { initCustomers, loadCustomers, refreshCustomersDot } from './views/customers.js';
import { initWaitlist, loadWaitlist, refreshWaitlistDot } from './views/waitlist.js';
import { initPayments, loadPayments } from './views/payments.js';
import { initPlans, loadPlans } from './views/plans.js';
import { initWhatsapp, loadWhatsapp, refreshWhatsappDot, resetPacingDraft } from './views/whatsapp.js';
import { enhanceControls } from './controls.js';
import { initPush, loadPushDevice, refreshPush } from './push.js';
import { initAdminPix } from './views/pix.js';
import { initTemplates, loadTemplates } from './views/templates.js';
import { initTheme } from './theme.js';
import { showCaptcha, hideCaptcha, withCaptcha } from './captcha.js';

initTheme();

enhanceControls(); // listas e calendários com o visual do site

const loaders = {
  dashboard: loadDashboard,
  board: loadBoard,
  customers: loadCustomers,
  waitlist: loadWaitlist,
  subscribers: loadSubscribers,
  payments: loadPayments,
  plans: loadPlans,
  whatsapp: loadWhatsapp,
  // Notificações: este aparelho + modelos das notificações push
  notifications: async () => { loadTemplates($('#push-templates'), 'push'); await loadPushDevice(); },
};

// Aba pelo endereço (#payments, #customers...): a notificação no celular abre direto na aba certa
const tabFromHash = () => { const t = location.hash.slice(1); return loaders[t] ? t : null; };
let currentTab = tabFromHash() || 'dashboard';
const refresh = () => loaders[currentTab]().catch(() => {});

function showTab(tab) {
  if (tab !== currentTab || tab === 'whatsapp') resetPacingDraft(); // ao entrar na aba, o ritmo mostra o que está salvo
  currentTab = tab;
  document.querySelectorAll('#tabs button').forEach((b) => b.classList.toggle('active', b.dataset.tab === tab));
  document.querySelectorAll('main > section').forEach((s) => s.classList.toggle('hidden', s.id !== `tab-${tab}`));
  closeMenu();
  window.scrollTo(0, 0);
  refresh();
}

// Menu lateral: no celular vira uma gaveta que abre pelo botão do topo
function setMenu(open) {
  const was = $('#app').classList.contains('menu-open');
  $('#app').classList.toggle('menu-open', open);
  $('#menu-btn').setAttribute('aria-expanded', String(open));
  if (open && !was) $('#sidebar button.active')?.focus();
  else if (!open && was && $('#sidebar').contains(document.activeElement)) $('#menu-btn').focus();
}
const closeMenu = () => setMenu(false);

function showLogin() {
  $('#app').classList.add('hidden');
  $('#login-screen').classList.remove('hidden');
  $('#code-form').classList.add('hidden');
  $('#login-form').classList.remove('hidden');
  document.querySelectorAll('dialog[open]').forEach((d) => d.close());
  showCaptcha($('#login-form .captcha')); // captcha do Cloudflare (só aparece se estiver ligado no servidor)
  $('#login-form').email.focus();
}

function showApp(email) {
  if (email) $('#user-email').textContent = email;
  hideCaptcha();
  $('#login-screen').classList.add('hidden');
  $('#app').classList.remove('hidden');
  showTab(currentTab);
  if (currentTab !== 'whatsapp') refreshWhatsappDot();
  if (currentTab !== 'customers') refreshCustomersDot();
  if (currentTab !== 'waitlist') refreshWaitlistDot();
  refreshPush();
}

// ---------- eventos
setUnauthorizedHandler(showLogin);

initPush();
window.addEventListener('hashchange', () => { const t = tabFromHash(); if (t && t !== currentTab) showTab(t); });
navigator.serviceWorker?.addEventListener('message', (e) => {
  if (e.data?.type !== 'open') return;
  const t = String(e.data.hash || '').slice(1);
  if (loaders[t] && !$('#app').classList.contains('hidden')) showTab(t);
});

initTemplates($('#push-templates'));
$('#menu-btn').addEventListener('click', () => setMenu(!$('#app').classList.contains('menu-open')));
$('#side-overlay').addEventListener('click', closeMenu);
document.addEventListener('keydown', (e) => { if (e.key === 'Escape') closeMenu(); });

$('#tabs').addEventListener('click', (e) => {
  const tab = e.target.closest('button[data-tab]')?.dataset.tab;
  if (tab) showTab(tab);
});

// ---------- login por código
let loginEmail = '';
let resendTimer;

function setError(id, message) {
  const el = $(id);
  el.textContent = message || '';
  el.classList.toggle('hidden', !message);
}

function startResendCooldown(seconds = 60) {
  const btn = $('#code-resend');
  clearInterval(resendTimer);
  let left = seconds;
  btn.disabled = true;
  btn.textContent = `Reenviar em ${left}s`;
  resendTimer = setInterval(() => {
    left -= 1;
    if (left <= 0) {
      clearInterval(resendTimer);
      btn.disabled = false;
      btn.textContent = 'Reenviar código';
    } else btn.textContent = `Reenviar em ${left}s`;
  }, 1000);
}

/** onWait(msg): mostra o aviso enquanto o captcha não fica pronto ('' apaga). */
async function sendCode(email, button, onWait) {
  button.disabled = true;
  try {
    const { message } = await withCaptcha((captcha) => api.requestCode(email, captcha), onWait);
    loginEmail = email;
    $('#code-hint').textContent = message;
    $('#login-form').classList.add('hidden');
    $('#code-form').classList.remove('hidden');
    $('#code-form').reset();
    setError('#code-error', '');
    $('#code-form').code.focus();
    startResendCooldown();
    return true;
  } catch (error) {
    return error.message;
  } finally {
    button.disabled = false;
  }
}

$('#login-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const email = e.target.email.value.trim();
  if (!email) return setError('#login-error', 'Informe seu e-mail.');
  const r = await sendCode(email, $('#login-send'), (m) => setError('#login-error', m));
  setError('#login-error', r === true ? '' : r);
  if (r === true) hideCaptcha(); // a tela agora é a do código
});

$('#code-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const code = e.target.code.value.replace(/\D/g, '');
  if (code.length !== 6) return setError('#code-error', 'Digite os 6 dígitos do código.');
  const btn = $('#code-verify');
  btn.disabled = true;
  try {
    const { email } = await api.verifyCode(loginEmail, code);
    clearInterval(resendTimer);
    setError('#code-error', '');
    showApp(email);
  } catch (error) {
    setError('#code-error', error.message);
    e.target.code.select();
  } finally {
    btn.disabled = false;
  }
});

$('#code-form').code.addEventListener('input', (e) => {
  e.target.value = e.target.value.replace(/\D/g, '').slice(0, 6);
  if (e.target.value.length === 6) $('#code-form').requestSubmit();
});

$('#code-back').addEventListener('click', showLogin);

$('#code-resend').addEventListener('click', async () => {
  // reenviar também passa pelo captcha: ele só aparece aqui se a pessoa precisar clicar
  showCaptcha($('#code-form .captcha'), { appearance: 'interaction-only' });
  const r = await sendCode(loginEmail, $('#code-resend'), (m) => setError('#code-error', m));
  hideCaptcha(); // na tela do código, a verificação só existe durante o reenvio
  if (r !== true) setError('#code-error', r);
});

$('#logout').addEventListener('click', async () => {
  await api.logout().catch(() => {});
  showLogin();
});

initDashboard();
initBoard(refresh);
initCustomers();
initWaitlist();
initSubscribers(refresh);
initAdminPix();
initPayments(refresh);
initPlans();
initWhatsapp();
setInterval(() => { if (!$('#app').classList.contains('hidden')) refreshWhatsappDot(); }, 5 * 60_000);
// Clientes: atualiza a lista (ou a bolinha de "novo cadastro") a cada 30 s, só com a aba do navegador aberta
setInterval(() => {
  if ($('#app').classList.contains('hidden') || document.hidden) return;
  if (currentTab === 'board' && !document.querySelector('dialog[open]')) loadBoard().catch(() => {}); // os cartões mudam de coluna sozinhos
  if (currentTab === 'customers') loadCustomers().catch(() => {});
  else refreshCustomersDot();
  if (currentTab === 'waitlist') loadWaitlist().catch(() => {});
  else refreshWaitlistDot();
}, 30_000);

// ---------- início
// Só mostra o login se o servidor disser que não há sessão. Se o servidor estiver
// reiniciando ou instável (erro 500, sem conexão), tenta de novo em vez de deslogar.
async function boot(attempt = 1) {
  try {
    const { authenticated, email } = await api.me();
    $('#boot-msg')?.remove();
    return authenticated ? showApp(email) : showLogin();
  } catch (err) {
    if (err.status === 401) return showLogin();
    if (attempt >= 10) { $('#boot-msg')?.remove(); return showLogin(); }
    let msg = $('#boot-msg');
    if (!msg) {
      msg = document.createElement('div');
      msg.id = 'boot-msg';
      msg.className = 'boot-msg';
      document.body.append(msg);
    }
    msg.textContent = 'Conectando ao servidor…';
    setTimeout(() => boot(attempt + 1), Math.min(500 * attempt, 3000));
  }
}
boot();
