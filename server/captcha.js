// Captcha do Cloudflare (Turnstile) nos formulários públicos: criar conta, entrar, "esqueci a senha",
// lista de espera e login do painel. O visitante passa pela verificação na tela, a tela manda o resultado
// (um código de uso único, no campo "captcha") junto com o formulário, e aqui o servidor confere esse código
// com o Cloudflare ANTES de mandar e-mail ou WhatsApp, conferir senha ou gravar qualquer coisa.
//
// Liga sozinho quando as DUAS chaves estão no ambiente (Easypanel → Ambiente):
//   TURNSTILE_SITE_KEY     chave do site (pública: vai para a página)
//   TURNSTILE_SECRET_KEY   chave secreta (só o servidor conhece)
// Sem as duas, o captcha fica desligado e tudo funciona como antes.
// Para desligar numa emergência: apague as duas variáveis e implante de novo.
import crypto from 'node:crypto';
import { notifyAdmin } from './whatsapp.js';

const SITE_KEY = (process.env.TURNSTILE_SITE_KEY || '').trim();
const SECRET_KEY = (process.env.TURNSTILE_SECRET_KEY || '').trim();

export const captchaOn = Boolean(SITE_KEY && SECRET_KEY);
/** Chave pública para a página montar o captcha ('' = captcha desligado). */
export const CAPTCHA_SITE_KEY = captchaOn ? SITE_KEY : '';

if (Boolean(SITE_KEY) !== Boolean(SECRET_KEY)) {
  console.warn('Aviso: captcha DESLIGADO. Só uma das duas chaves foi definida (precisa de TURNSTILE_SITE_KEY e TURNSTILE_SECRET_KEY).');
}

const VERIFY_URL = 'https://challenges.cloudflare.com/turnstile/v0/siteverify';
const VERIFY_TIMEOUT_MS = 6000;
const TOKEN_MAX = 2048;          // tamanho máximo de um código do Turnstile
const TOKEN_TTL_MS = 6 * 60_000; // o código vale 5 min no Cloudflare; guardamos os já vistos um pouco além disso

/**
 * Verificação recusada. Vira { error, captcha: true } na resposta: com essa marca a tela pede uma verificação
 * nova e tenta mais uma vez sozinha (ex.: o código venceu porque a página ficou aberta muito tempo).
 */
export class CaptchaError extends Error {
  constructor(message, { status = 400, retry = true } = {}) {
    super(message);
    this.status = status;
    this.expose = true; // a mensagem pode ir para o usuário
    this.captcha = retry;
  }
}

const MSG = {
  missing: 'Não foi possível confirmar a verificação de segurança. Recarregue a página e tente de novo.',
  invalid: 'A verificação de segurança não foi confirmada. Tente de novo.',
  expired: 'A verificação de segurança venceu. Tente de novo.',
  many: 'Muitas tentativas. Aguarde alguns minutos e tente de novo.',
};

// Limite por IP: 20 verificações recusadas em 10 min → espera (segura enxurrada de consultas ao Cloudflare)
const FAIL_WINDOW_MS = 10 * 60_000;
const MAX_FAILS = 20;
const fails = new Map();
function recentFails(ip) {
  const now = Date.now();
  const list = (fails.get(ip) || []).filter((t) => now - t < FAIL_WINDOW_MS);
  if (list.length) fails.set(ip, list); else fails.delete(ip);
  return list;
}
function addFail(ip) {
  if (fails.size > 5000) for (const k of [...fails.keys()]) recentFails(k); // limpeza
  fails.set(ip, [...recentFails(ip), Date.now()]);
}

// Cada código vale para um envio só. O Cloudflare também recusa o repetido, mas pode levar alguns segundos
// para "enxergar" o primeiro uso; guardando aqui os já vistos, o mesmo código nunca passa duas vezes.
const seen = new Map();
function alreadyUsed(token) {
  const now = Date.now();
  if (seen.size > 5000) for (const [k, t] of seen) if (now - t > TOKEN_TTL_MS) seen.delete(k);
  const key = crypto.createHash('sha256').update(token).digest('base64url');
  const last = seen.get(key);
  seen.set(key, now);
  return Boolean(last && now - last < TOKEN_TTL_MS);
}

async function siteverify(token) {
  const res = await fetch(VERIFY_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ secret: SECRET_KEY, response: token }),
    signal: AbortSignal.timeout(VERIFY_TIMEOUT_MS),
  });
  const data = await res.json().catch(() => null);
  if (!data || typeof data.success !== 'boolean') throw new Error(`resposta inesperada (HTTP ${res.status})`);
  return data;
}

const codesOf = (data) => (Array.isArray(data?.['error-codes']) ? data['error-codes'].map(String) : []);
const secretRejected = (codes) => codes.includes('invalid-input-secret') || codes.includes('missing-input-secret');

// Chave secreta errada no ambiente: o captcha não consegue conferir nada. Em vez de travar o site inteiro
// (ninguém entraria, nem o admin), os formulários seguem funcionando e o admin é avisado para corrigir.
let warnedSecretAt = 0;
function badSecret() {
  console.error('Captcha: o Cloudflare recusou a chave secreta (TURNSTILE_SECRET_KEY). Os formulários estão funcionando SEM captcha até a chave ser corrigida.');
  if (Date.now() - warnedSecretAt < 6 * 3600_000) return;
  warnedSecretAt = Date.now();
  notifyAdmin([
    '*ATENÇÃO: captcha com a chave errada*',
    '',
    'O Cloudflare recusou a chave secreta do captcha (TURNSTILE_SECRET_KEY).',
    'Os formulários do site continuam funcionando, mas *sem a proteção do captcha*.',
    '',
    'Corrija a chave no Easypanel (Ambiente) e implante de novo.',
  ].join('\n')).catch((e) => console.error('Aviso de captcha:', e.message));
}

/**
 * Confere o captcha do pedido (campo "captcha" do corpo). Com o captcha desligado, não faz nada.
 * Lança CaptchaError se a verificação faltar, for inválida, já tiver sido usada ou tiver vencido.
 * Se o Cloudflare estiver fora do ar, o pedido passa: os limites de tentativas de cada formulário continuam valendo.
 */
export async function checkCaptcha(req) {
  if (!captchaOn) return;
  const ip = String(req.ip || '');
  if (recentFails(ip).length >= MAX_FAILS) throw new CaptchaError(MSG.many, { status: 429, retry: false });
  const raw = req.body?.captcha;
  const token = typeof raw === 'string' ? raw.trim() : '';
  if (!token || token.length > TOKEN_MAX) {
    addFail(ip);
    throw new CaptchaError(MSG.missing);
  }
  if (alreadyUsed(token)) {
    addFail(ip);
    throw new CaptchaError(MSG.expired);
  }

  let data;
  try {
    data = await siteverify(token);
  } catch (err) {
    console.error('Captcha: o Cloudflare não respondeu, pedido liberado sem conferir:', err.message);
    return;
  }
  if (data.success) return;
  const codes = codesOf(data);
  if (secretRejected(codes)) return badSecret();
  if (codes.includes('internal-error')) {
    console.error('Captcha: erro interno do Cloudflare, pedido liberado sem conferir.');
    return;
  }
  addFail(ip);
  throw new CaptchaError(codes.includes('timeout-or-duplicate') ? MSG.expired : MSG.invalid);
}

/** Ao iniciar o servidor: confere se o Cloudflare aceita a chave secreta. Devolve o texto para o log. */
export async function captchaStatus() {
  if (!captchaOn) return 'desligado (defina TURNSTILE_SITE_KEY e TURNSTILE_SECRET_KEY para ligar)';
  try {
    const data = await siteverify('teste-ao-iniciar');
    if (!data.success && secretRejected(codesOf(data))) {
      badSecret();
      return 'COM PROBLEMA: chave secreta recusada pelo Cloudflare';
    }
    return 'ligado';
  } catch (err) {
    return `ligado (não deu para conferir a chave agora: ${err.message})`;
  }
}
