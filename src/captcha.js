// Captcha do Cloudflare (Turnstile) nos formulários públicos: entrar, criar conta, esqueci a senha,
// lista de espera e login do painel. Só aparece se o servidor tiver as chaves configuradas
// (GET /api/public/captcha devolve a chave pública; sem ela, nada é carregado e tudo funciona como antes).
//
// Como usar numa tela:
//   showCaptcha(caixa)                         monta a verificação dentro da caixa (uma por vez na página)
//   showCaptcha(caixa, { appearance: 'interaction-only' })   idem, mas ela só aparece se a pessoa precisar clicar
//   withCaptcha((captcha) => enviar(captcha))  espera a verificação, envia o formulário e já pede uma nova
//   hideCaptcha()                              tira a verificação da tela
// O servidor confere o campo "captcha" de cada envio (server/captcha.js). Cada verificação vale para um envio só.

const SCRIPT_URL = 'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit&onload=';
const WAIT_MS = 45_000;   // tempo máximo esperando a verificação ficar pronta
const HINT_MS = 2_500;    // depois disso, avisa que está esperando a verificação

const MSG = {
  wait: 'Aguardando a verificação de segurança…',
  load: 'Não foi possível carregar a verificação de segurança. Desative o bloqueador de anúncios, recarregue a página ou tente em outro navegador.',
  timeout: 'A verificação de segurança não foi concluída. Recarregue a página e tente de novo.',
  unsupported: 'Este navegador não é compatível com a verificação de segurança. Atualize o navegador ou tente em outro.',
  clock: 'A verificação de segurança falhou. Confira a data e a hora do seu aparelho e recarregue a página.',
  config: 'A verificação de segurança está indisponível no momento. Fale com o suporte.',
  gone: 'A verificação de segurança foi interrompida. Tente de novo.',
};
// Erros do Turnstile que não adianta repetir: chave ou domínio errados no cadastro do captcha, relógio do aparelho errado.
const CONFIG_ERRORS = ['110100', '110110', '110200', '400020', '400021', '400070'];
const CLOCK_ERRORS = ['200100'];

let keyPromise = null;    // chave pública do site ('' = captcha desligado)
let scriptPromise = null; // script do Cloudflare (só é carregado com o captcha ligado)
let active = null;        // a verificação que está na tela
let seq = 0;

/** Pergunta ao servidor a chave pública. '' = captcha desligado. Se a pergunta falhar, tenta de novo na próxima vez. */
function siteKey(fresh = false) {
  if (fresh) keyPromise = null;
  keyPromise ||= fetch('/api/public/captcha', { cache: 'no-store' })
    .then((r) => (r.ok ? r.json() : Promise.reject(new Error(`HTTP ${r.status}`))))
    .then((d) => String(d.site_key || ''))
    .catch(() => { keyPromise = null; return ''; });
  return keyPromise;
}

function loadScript() {
  scriptPromise ||= new Promise((resolve, reject) => {
    if (window.turnstile?.render) return resolve(window.turnstile);
    const ready = '__captchaPronto';
    const s = document.createElement('script');
    const timer = setTimeout(() => reject(new Error('tempo esgotado')), 20_000);
    window[ready] = () => { clearTimeout(timer); resolve(window.turnstile); };
    s.src = SCRIPT_URL + ready;
    s.async = false;
    s.onerror = () => { clearTimeout(timer); s.remove(); reject(new Error('bloqueado')); };
    document.head.append(s);
  }).catch((err) => { scriptPromise = null; throw err; }); // não carregou: tenta de novo na próxima vez
  return scriptPromise;
}

const wake = (w) => w.waiters.splice(0).forEach((fn) => fn());

async function mount(w) {
  const key = await siteKey();
  if (active !== w) return;
  if (!key) { w.off = true; return; }
  let api;
  try {
    api = await loadScript();
  } catch {
    w.fatal = MSG.load;
    return;
  }
  if (active !== w) return;
  const { slot } = w;
  slot.id ||= `captcha-${++seq}`;
  slot.classList.remove('hidden');
  const compact = slot.clientWidth > 0 && slot.clientWidth < 300; // a caixa normal precisa de 300 px de largura
  if (w.appearance === 'always') slot.style.minHeight = compact ? '140px' : '65px'; // guarda o lugar: a tela não pula
  // 'interaction-only': enquanto a pessoa não precisar clicar, a caixa não ocupa lugar (o formulário não se mexe)
  else slot.classList.add('captcha-quiet');
  const theme = document.documentElement.dataset.theme;
  try {
    w.id = api.render(`#${slot.id}`, {
      sitekey: key,
      language: 'pt-br',
      theme: theme === 'light' || theme === 'dark' ? theme : 'auto',
      size: compact ? 'compact' : 'flexible',
      appearance: w.appearance,
      'response-field': false, // o resultado vai no corpo do pedido (campo "captcha"), não num campo escondido do formulário
      callback: (token) => { w.token = token; w.fatal = ''; wake(w); },
      'before-interactive-callback': () => { slot.classList.remove('captcha-quiet'); }, // a pessoa vai precisar clicar: mostra
      'expired-callback': () => { w.token = ''; },
      'timeout-callback': () => { w.token = ''; },
      'unsupported-callback': () => { w.fatal = MSG.unsupported; wake(w); },
      'error-callback': (code) => {
        w.token = '';
        const c = String(code || '');
        if (CONFIG_ERRORS.includes(c)) w.fatal = MSG.config;
        else if (CLOCK_ERRORS.includes(c)) w.fatal = MSG.clock;
        if (w.fatal) console.error(`Captcha (Cloudflare Turnstile): erro ${c}`);
        wake(w); // os outros erros o próprio Turnstile tenta de novo sozinho
        return true;
      },
    });
  } catch (err) {
    console.error('Captcha (Cloudflare Turnstile):', err);
    w.fatal = MSG.load;
  }
}

/**
 * Monta a verificação dentro de `slot` (tira a anterior: só existe uma por vez na página).
 * appearance: 'always' mostra a caixa do Cloudflare; 'interaction-only' só aparece se a pessoa precisar clicar.
 */
export function showCaptcha(slot, { appearance = 'always' } = {}) {
  if (slot && active?.slot === slot && !active.fatal) return active.ready; // já está neste lugar
  hideCaptcha();
  if (!slot) return Promise.resolve();
  const w = { slot, appearance, id: null, token: '', fatal: '', off: false, waiters: [], ready: null };
  active = w;
  w.ready = mount(w).finally(() => wake(w));
  return w.ready;
}

/** Tira a verificação da tela (ex.: a pessoa entrou, ou mudou de formulário). */
export function hideCaptcha() {
  const w = active;
  active = null;
  if (!w) return;
  if (w.id != null) {
    try { window.turnstile.remove(w.id); } catch { /* já saiu da tela */ }
  }
  w.slot.classList.add('hidden');
  w.slot.classList.remove('captcha-quiet');
  w.slot.style.minHeight = '';
  wake(w);
}

/** Pede uma verificação nova (a anterior já foi usada num envio, ou falhou). */
function resetCaptcha() {
  const w = active;
  if (!w || w.id == null) return; // desligado, ou nem chegou a aparecer
  w.token = '';
  w.fatal = '';
  try { window.turnstile.reset(w.id); } catch { /* já saiu da tela */ }
}

/** Monta de novo no mesmo lugar (a anterior não chegou a aparecer, ou o servidor passou a exigir a verificação). */
function remount(w) {
  hideCaptcha();
  return showCaptcha(w.slot, { appearance: w.appearance });
}

/**
 * Espera a verificação ficar pronta e devolve o código para mandar ao servidor.
 * undefined = captcha desligado (ou esta tela não tem verificação): o formulário segue sem ele.
 */
async function captchaToken(notify) {
  // da última vez a verificação nem chegou a aparecer (ex.: o script do Cloudflare não carregou): tenta de novo agora
  if (active && active.id == null && active.fatal) remount(active);
  const w = active;
  if (!w) return undefined;
  let hinted = false;
  const hint = setTimeout(() => {
    hinted = true;
    w.slot.classList.remove('captcha-quiet'); // está demorando: se for preciso um clique, a caixa tem que estar à vista
    notify?.(MSG.wait);
  }, HINT_MS);
  const deadline = Date.now() + WAIT_MS;
  try {
    for (;;) {
      if (active !== w) throw new Error(MSG.gone);
      if (w.off) return undefined;
      if (w.token) {
        const token = w.token;
        w.token = ''; // vale para um envio só
        return token;
      }
      if (w.fatal) throw new Error(w.fatal);
      const left = deadline - Date.now();
      if (left <= 0) throw new Error(MSG.timeout);
      await new Promise((resolve) => {
        const fn = () => { clearTimeout(timer); resolve(); };
        const timer = setTimeout(() => { w.waiters = w.waiters.filter((x) => x !== fn); resolve(); }, Math.min(left, 1000));
        w.waiters.push(fn);
      });
    }
  } finally {
    clearTimeout(hint);
    if (hinted) notify?.('');
  }
}

/** O servidor recusou a verificação: pede outra (e, se a página achava que o captcha estava desligado, pergunta de novo). */
async function renewCaptcha() {
  const w = active;
  if (!w) return;
  if (w.id != null) return resetCaptcha();
  await w.ready;
  if (active !== w || w.id != null) return;
  await siteKey(true);
  if (active === w) await remount(w);
}

/**
 * Envia um formulário protegido pelo captcha.
 *   send(captcha)  faz o pedido ao servidor, mandando `captcha` no corpo (undefined com o captcha desligado).
 *                  Se o servidor recusar a verificação, o erro precisa vir com `err.captcha = true`.
 *   notify(msg)    mostra um aviso enquanto espera a verificação ('' apaga o aviso). Opcional.
 * Se o servidor recusar a verificação (ex.: venceu com a página aberta), pede outra e tenta mais uma vez.
 */
export async function withCaptcha(send, notify) {
  try {
    return await send(await captchaToken(notify));
  } catch (err) {
    if (!err?.captcha) throw err;
    await renewCaptcha();
    return await send(await captchaToken(notify));
  } finally {
    resetCaptcha();
  }
}
