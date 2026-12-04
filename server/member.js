// Área do assinante: /api/member/*
//
// 1. O cliente cria a conta (nome, e-mail, nascimento, WhatsApp, senha) e confirma o e-mail com um código.
// 2. Logado, escolhe um plano → cria/atualiza a assinatura e vai para o checkout.
// 3. Na área dele: vê e edita dados, troca senha, vê pagamentos, paga e cancela.
// Login em duas etapas: e-mail + senha, depois código de 6 dígitos enviado ao e-mail.
// Esqueci a senha: código por e-mail (Resend) + nova senha.
import { Router } from 'express';
import { all, get, run } from './db.js';
import { firstTerms, prorataConfig, dueDate, currentCycle, shiftMonth, salesWindowToday, salesClosedMessage, MAX_DUE_DAY } from './prorata.js';
import { ApiError, h, str, todayISO, getSettings, SOLD_OUT_SQL, LICENSES_LEFT_SQL, planSoldOut, checkSeats, checkSeatEmails, seatEmailsReady } from './routes.js';
import { EMAIL_RE, OtpSilentError, checkCode, issueCode, makeSession, normEmail } from './otp.js';
import { checkPasswordRules, hashPassword, verifyPassword } from './password.js';
import { checkCaptcha } from './captcha.js';
import { notifyCancel, notifyKeep, notifySignup, notifyCardRejected, notifyAdmin } from './whatsapp.js';
import { mpConfigured, MP_PUBLIC_KEY, payWithCard, payWithPix, syncOrderId, syncSubscriber, startAutopay, changeAutopayCard, setAutopayStatus, setAutopayAmount, syncAutopay, createAutopayLink, checkPendingAutopay, cancelPreapproval, cardOrderResult, isRiskReject, createSwitch } from './mp.js';

// Assinaturas nesses status já ocupam uma licença do plano: podem pagar mesmo com o plano esgotado.
const HOLDS_LICENSE = ['ativo', 'pausado'];
const SOLD_OUT_MSG = 'Este plano está esgotado no momento. Escolha outro plano ou fale com o suporte.';

export const memberApi = Router();
// Versão dos Termos de uso / Política de privacidade (mude junto com a data nas páginas termos.html e privacidade.html)
const TERMS_VERSION = '2026-12-04';
// O cliente paga só com cartão de crédito, em assinatura (renovação automática).
// Pix pelo próprio cliente fica desligado; quem não conseguir pagar recebe um Pix gerado pelo admin no painel.
// Pix na área do assinante: ligado por padrão (o cartão às vezes é recusado pelo antifraude). PIX_ENABLED=off desliga.
export const PIX_ENABLED = /^(on|1|true|sim)$/i.test(process.env.PIX_ENABLED || 'on');
// O cliente escolhe na área do assinante: Pix, cartão avulso (só aquele mês) ou cartão com renovação automática (assinatura).
//   CARD_ENABLED=off       tira o cartão (só Pix; quem já tem renovação automática continua nela)
//   CARD_SUBSCRIPTION=off  tira a opção de renovação automática (cartão só avulso)
export const CARD_ENABLED = /^(on|1|true|sim)$/i.test(process.env.CARD_ENABLED || 'on');
export const CARD_SUBSCRIPTION = CARD_ENABLED && /^(on|1|true|sim)$/i.test(process.env.CARD_SUBSCRIPTION || 'on');
const CARD_ONCE_ENABLED = CARD_ENABLED;
// Cartão recusado pelo antifraude (avulso ou assinatura): espera antes de deixar tentar de novo no cartão (o Pix continua liberado)
const CARD_COOLDOWN_MS = 30 * 60_000;
const cooldownMessage = (ms) => `O Mercado Pago recusou este cartão na análise de segurança. Tentar de novo agora piora a análise: aguarde ${Math.max(1, Math.ceil(ms / 60_000))} minutos para tentar no cartão${PIX_ENABLED ? ' ou pague agora por Pix (aba Pix, acima)' : ''}.`;
export const memberSession = makeSession({ cookie: 'msid', maxAgeMs: 30 * 24 * 3600_000, sameSite: 'lax' });

// ------------------------------------------------------------------ helpers

export function checkBirthDate(v) {
  const s = str(v);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s) || Number.isNaN(Date.parse(s))) throw new ApiError(400, 'Informe sua data de nascimento.');
  const age = (Date.now() - Date.parse(s)) / (365.25 * 86400_000);
  if (age < 0 || age > 120) throw new ApiError(400, 'Data de nascimento inválida.');
  return s;
}

/** Texto de uma linha só: sem quebras, caracteres de controle nem marcações do WhatsApp (* _ ~ `). */
const oneLine = (v) => str(v).replace(/[\u0000-\u001F\u007F\u2028\u2029]+/g, ' ').replace(/[*_~`]/g, '').replace(/\s+/g, ' ').trim();

export function checkName(v) {
  const s = oneLine(v);
  if (s.length < 2 || s.length > 120) throw new ApiError(400, 'Informe seu nome completo.');
  return s;
}

export function checkPhone(v) {
  const s = str(v);
  if (!s) throw new ApiError(400, 'Informe seu WhatsApp com DDD. É por ele que avisamos o vencimento.');
  if (s.replace(/\D/g, '').length < 10 || s.length > 30 || !/^[\d +().-]+$/.test(s)) throw new ApiError(400, 'WhatsApp inválido. Use DDD + número.');
  return s;
}

function validCpf(d) {
  if (!/^\d{11}$/.test(d) || /^(\d)\1{10}$/.test(d)) return false;
  const dv = (n) => {
    let sum = 0;
    for (let i = 0; i < n; i++) sum += Number(d[i]) * (n + 1 - i);
    const r = (sum * 10) % 11;
    return r === 10 ? 0 : r;
  };
  return dv(9) === Number(d[9]) && dv(10) === Number(d[10]);
}

/**
 * Dados do TITULAR do cartão (passo antes do cartão no checkout). O e-mail e o CPF vão para o
 * Mercado Pago no lugar dos dados do cadastro: dados iguais aos do cartão = menos recusa no antifraude.
 * Não guardamos o CPF.
 */
function checkHolder(v) {
  if (!v || typeof v !== 'object') return null;
  const name = oneLine(v.name).slice(0, 120);
  const cpf = str(v.cpf).replace(/\D/g, '');
  const email = str(v.email).trim().toLowerCase();
  if (name.split(' ').length < 2) throw new ApiError(400, 'Digite o nome completo do titular do cartão.');
  if (!validCpf(cpf)) throw new ApiError(400, 'CPF do titular inválido.');
  if (email.length > 160 || !/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email)) throw new ApiError(400, 'E-mail do titular inválido.');
  return { name, cpf, email, phone: oneLine(v.phone).slice(0, 30), address: checkAddress(v.address) };
}

/** Endereço de cobrança do titular (opcional no servidor: telas antigas em cache não mandam). Não guardamos. */
function checkAddress(a) {
  if (!a || typeof a !== 'object') return null;
  const zip = str(a.zip).replace(/\D/g, '');
  const out = { zip, street: oneLine(a.street).slice(0, 120), number: oneLine(a.number).slice(0, 10), district: oneLine(a.district).slice(0, 80), city: oneLine(a.city).slice(0, 80), state: str(a.state).trim().toUpperCase() };
  if (zip.length !== 8 || !out.street || !out.number || !out.city || !/^[A-Z]{2}$/.test(out.state)) throw new ApiError(400, 'Endereço do titular incompleto. Confira CEP, rua, número, cidade e estado.');
  return out;
}

function checkNewPassword(pw) {
  const problem = checkPasswordRules(pw);
  if (problem) throw new ApiError(400, problem);
  return String(pw);
}

/** Plano com o valor travado do assinante (mudar o preço do plano não muda quem já assina). */
const pricedPlan = (plan, sub) => plan && { ...plan, price_cents: sub?.monthly_cents ?? plan.price_cents };

const customerByEmail = (email) => get('SELECT * FROM customers WHERE email = ?', [email]);
const subscriptionOf = (customerId) => get('SELECT * FROM subscribers WHERE customer_id = ? ORDER BY id DESC LIMIT 1', [customerId]);

/** Mês que o assinante deve pagar agora: o atual, ou o próximo se o atual já está quitado. */
export async function billingMonth(sub, priceCents, today = todayISO()) {
  const now = today.slice(0, 7);
  const r = await get(`SELECT
      COALESCE(SUM(amount_cents) FILTER (WHERE ref_month = ?), 0) AS this,
      COALESCE(SUM(amount_cents) FILTER (WHERE ref_month = ?), 0) AS prev,
      COALESCE(SUM(amount_cents) FILTER (WHERE ref_month = ?), 0) AS first
    FROM payments WHERE subscriber_id = ?`, [now, shiftMonth(now, -1), sub.first_month || '', sub.id]);
  // o mês atual; o do 1º pagamento, se for à frente; ou o mês passado, se venceu há poucos dias e não foi pago
  return currentCycle(today, sub, priceCents, r).next;
}

/**
 * Cobrança de agora: { month, cents }. Cliente novo com vencimento fixo e ainda sem pagamento:
 * recalcula o 1º pagamento para HOJE e guarda (é com esse valor que o plano ativa). O dia do vencimento também é
 * o de hoje: do dia 4 ao dia 15, o próprio dia (mensalidade cheia); nos outros, o dia fixo (cheia ou proporcional).
 */
export async function chargeFor(sub, monthlyCents) {
  if (sub.first_month && !(await get('SELECT 1 AS x FROM payments WHERE subscriber_id = ? LIMIT 1', [sub.id]))) {
    const t = firstTerms(todayISO(), await prorataConfig(), monthlyCents, sub.due_day);
    if (t.due_day !== Number(sub.due_day) || t.month !== sub.first_month || t.cents !== Number(sub.first_cents)) {
      await run('UPDATE subscribers SET due_day = ?, first_month = ?, first_cents = ? WHERE id = ?', [t.due_day, t.month, t.cents, sub.id]);
    }
    return { month: t.month, cents: t.cents, first: true };
  }
  return { month: await billingMonth(sub, monthlyCents), cents: monthlyCents, first: false };
}

/** Janela de vendas: cliente que nunca pagou só assina/paga do dia 1 ao dia de fechamento. Quem já pagou passa sempre. */
async function assertSalesOpen(subId) {
  const w = await salesWindowToday(todayISO());
  if (w.open) return;
  if (subId && await get('SELECT 1 AS x FROM payments WHERE subscriber_id = ? LIMIT 1', [subId])) return;
  throw new ApiError(409, salesClosedMessage(w));
}

async function currentCustomer(req) {
  const email = memberSession.get(req);
  const c = email && (await customerByEmail(email));
  if (!c) throw new ApiError(401, 'Não autenticado');
  return c;
}

async function requireSubscription(customer) {
  const sub = await subscriptionOf(customer.id);
  if (!sub) throw new ApiError(400, 'Você ainda não tem um plano. Escolha um plano para assinar.');
  return sub;
}

// Limite de tentativas de login: 5 erros por e-mail e 20 por IP a cada 15 min
const failures = new Map();
function tooManyFailures(key, max) {
  const now = Date.now();
  const list = (failures.get(key) || []).filter((t) => now - t < 15 * 60_000);
  failures.set(key, list);
  return list.length >= max;
}
const addFailure = (key) => failures.set(key, [...(failures.get(key) || []), Date.now()]);
const removeLastFailure = (key) => { const l = failures.get(key); if (l?.length) l.pop(); };

// Limite de criação de contas: 5 por IP a cada 10 min
const signups = new Map();
function signupLimited(ip) {
  const now = Date.now();
  const list = (signups.get(ip) || []).filter((t) => now - t < 10 * 60_000);
  if (list.length >= 5) return true;
  list.push(now);
  signups.set(ip, list);
  return false;
}

// Erros do Mercado Pago viram uma mensagem amigável
const mpSafe = (fn) => async (...args) => {
  try {
    return await fn(...args);
  } catch (err) {
    if (String(err.message).startsWith('Mercado Pago')) {
      console.error(err.message);
      // Erro do Mercado Pago que NÃO é recusa de cartão: avisa o admin com o motivo (o servidor não guarda registros)
      const req = args[0];
      const who = (() => { try { return memberSession.get(req) || 'não identificado'; } catch { return 'não identificado'; } })();
      notifyAdmin([
        '*Erro do Mercado Pago em um pagamento* (não é recusa do cartão)',
        '',
        `*Cliente:* ${who}`,
        `*Onde:* ${req?.path || '-'}${req?.body?.method === 'pix' ? ' (Pix)' : req?.body?.card ? ' (cartão)' : ''}`,
        `*Erro:* ${String(err.message).slice(0, 500)}`,
      ].join('\n')).catch((e) => console.error('Aviso de erro do Mercado Pago:', e.message));
      throw new ApiError(502, 'Não foi possível falar com o Mercado Pago. Tente de novo.');
    }
    throw err;
  }
};

// ------------------------------------------------------------------ conta e login

memberApi.post('/register', h(async (req, res) => {
  const b = req.body || {};
  if (str(b.website)) return { ok: true }; // campo-isca contra robôs
  await checkCaptcha(req);
  const name = checkName(b.name);
  const email = normEmail(b.email);
  if (!EMAIL_RE.test(email) || email.length > 160) throw new ApiError(400, 'Informe um e-mail válido.');
  const birth = checkBirthDate(b.birth_date);
  const phone = checkPhone(b.phone);
  const password = checkNewPassword(b.password);
  if (b.accept_terms !== true) throw new ApiError(400, 'Para criar a conta, aceite os Termos de uso e a Política de privacidade.');
  if (signupLimited(req.ip)) throw new ApiError(429, 'Muitas tentativas. Tente de novo em alguns minutos.');

  // A conta nasce "não confirmada" e só vale depois do código enviado ao e-mail.
  // Se o e-mail já tem cadastro NÃO confirmado (ex.: alguém digitou o e-mail errado ou desistiu),
  // os dados são substituídos — assim ninguém "segura" o e-mail de outra pessoa.
  const r = await run(`
    INSERT INTO customers (name, email, phone, birth_date, password_hash, terms_accepted_at, terms_version)
    VALUES (?, ?, ?, ?, ?, now(), ?)
    ON CONFLICT (email) DO UPDATE SET name = EXCLUDED.name, phone = EXCLUDED.phone, birth_date = EXCLUDED.birth_date,
      password_hash = EXCLUDED.password_hash, terms_accepted_at = now(), terms_version = EXCLUDED.terms_version
      WHERE customers.email_verified_at IS NULL
    RETURNING id`,
  [name, email, phone, birth, await hashPassword(password), TERMS_VERSION]);
  if (!r.rowCount) throw new ApiError(409, 'Este e-mail já tem conta. Entre com sua senha ou use "Esqueci minha senha".');
  // Se os dados de um cadastro pendente foram substituídos, os códigos enviados antes não confirmam mais nada
  await run("UPDATE login_codes SET used = true WHERE scope = 'login' AND email = ? AND used = false", [email]);
  return sendAccessCode(req, res, email, 'Para confirmar seu e-mail, enviamos um código de 6 dígitos para');
}));

/** Envia o código de acesso (scope login) e devolve a resposta para a tela pedir o código. */
async function sendAccessCode(req, res, email, intro = 'Enviamos um código de 6 dígitos para') {
  try {
    await issueCode({ scope: 'login', email, ip: req.ip, allowed: true, req, res });
  } catch (err) {
    // Pediu de novo antes de 1 minuto: o código enviado há pouco continua valendo
    if (err.status === 429 && /^Aguarde/.test(err.message)) {
      return { need_code: true, message: `Já enviamos um código para ${email} há pouco. Use esse código ou ${err.message.toLowerCase()}` };
    }
    throw err;
  }
  return { need_code: true, message: `${intro} ${email}. Confira também a caixa de spam.` };
}

/** O código chegou ao e-mail: marca o e-mail como confirmado (e avisa o admin do cadastro novo). */
async function confirmEmail(c) {
  if (c.email_verified_at) return;
  const r = await run('UPDATE customers SET email_verified_at = now() WHERE id = ? AND email_verified_at IS NULL', [c.id]);
  if (r.rowCount) notifySignup({ name: c.name, email: c.email, phone: c.phone, birth_date: c.birth_date });
}

memberApi.post('/login', h(async (req, res) => {
  const email = normEmail(req.body?.email);
  const ipKey = `ip:${req.ip}`;
  const emailKey = `email:${email}`;
  const blocked = () => {
    if (tooManyFailures(ipKey, 20) || tooManyFailures(emailKey, 5)) {
      throw new ApiError(429, 'Muitas tentativas erradas. Aguarde 15 minutos ou use "Esqueci minha senha".');
    }
  };
  blocked();
  await checkCaptcha(req);
  blocked(); // de novo: enquanto o captcha era conferido, outras tentativas podem ter entrado
  // Conta a tentativa ANTES de conferir: requisições simultâneas já enxergam umas às outras
  addFailure(ipKey);
  addFailure(emailKey);
  const c = await customerByEmail(email);
  const ok = await verifyPassword(req.body?.password, c?.password_hash);
  if (!c || !ok) throw new ApiError(401, 'E-mail ou senha incorretos.');
  failures.delete(emailKey);
  removeLastFailure(ipKey); // senha certa não conta como erro do IP
  // Verificação em duas etapas: senha certa → código de 6 dígitos no e-mail. Só entra com o código.
  // (Se o e-mail ainda não foi confirmado no cadastro, este mesmo código confirma.)
  return sendAccessCode(req, res, email, c.email_verified_at ? undefined : 'Para confirmar seu e-mail, enviamos um código de 6 dígitos para');
}));

// 2ª etapa do login: o código só existe se a senha foi conferida na 1ª etapa
memberApi.post('/login/verify', h(async (req, res) => {
  const email = normEmail(req.body?.email);
  const c = await customerByEmail(email);
  await checkCode({ scope: 'login', email, code: req.body?.code, allowed: Boolean(c), req, res });
  await confirmEmail(c);
  memberSession.set(req, res, email);
  return { ok: true };
}));

memberApi.post('/logout', (req, res) => {
  memberSession.clear(res);
  res.json({ ok: true });
});

// Esqueci a senha: 1) pede código  2) código + nova senha
memberApi.post('/password/forgot', h(async (req, res) => {
  await checkCaptcha(req);
  const email = normEmail(req.body?.email);
  const c = await customerByEmail(email);
  const message = 'Se este e-mail tiver conta, enviamos um código de 6 dígitos para o seu e-mail. Confira também a caixa de spam.';
  try {
    await issueCode({ scope: 'reset', email, ip: req.ip, allowed: Boolean(c), req, res }); // só por e-mail
  } catch (err) {
    if (err instanceof OtpSilentError) return { ok: true, message }; // não revela se o e-mail tem conta
    throw err;
  }
  return { ok: true, message };
}));

memberApi.post('/password/reset', h(async (req, res) => {
  const email = normEmail(req.body?.email);
  const password = checkNewPassword(req.body?.password);
  const c = await customerByEmail(email);
  await checkCode({ scope: 'reset', email, code: req.body?.code, allowed: Boolean(c), req, res });
  await run('UPDATE customers SET password_hash = ? WHERE id = ?', [await hashPassword(password), c.id]);
  await confirmEmail(c); // o código chegou ao e-mail: ele existe e é da pessoa
  failures.delete(`email:${email}`);
  memberSession.set(req, res, email);
  return { ok: true };
}));

memberApi.put('/password', h(async (req) => {
  const c = await currentCustomer(req);
  if (!(await verifyPassword(req.body?.current_password, c.password_hash))) throw new ApiError(400, 'Senha atual incorreta.');
  const password = checkNewPassword(req.body?.new_password);
  await run('UPDATE customers SET password_hash = ? WHERE id = ?', [await hashPassword(password), c.id]);
  return { ok: true };
}));

// ------------------------------------------------------------------ dados

/**
 * Monta a tela do assinante com UMA rodada ao banco (4 consultas em paralelo, todas pelo e-mail).
 * Cada ida ao banco custa ~180 ms, então evitar consultas em fila é o que deixa a tela rápida.
 */
async function memberViewByEmail(email) {
  const month = todayISO().slice(0, 7);
  const [customer, sub, plans, payments, sales, cfg] = await Promise.all([
    customerByEmail(email),
    get(`
      SELECT s.*, p.name AS plan_name, COALESCE(s.monthly_cents, p.price_cents) AS price_cents, p.description AS plan_description, ${SOLD_OUT_SQL} AS plan_sold_out,
             (SELECT COALESCE(SUM(amount_cents), 0) FROM payments WHERE subscriber_id = s.id AND ref_month = ?) AS paid_this_month,
             (SELECT COALESCE(SUM(amount_cents), 0) FROM payments WHERE subscriber_id = s.id AND ref_month = s.first_month) AS paid_first,
             (SELECT COALESCE(SUM(amount_cents), 0) FROM payments WHERE subscriber_id = s.id AND ref_month = ?) AS paid_prev
      FROM subscribers s
      JOIN plans p ON p.id = s.plan_id
      JOIN customers c ON c.id = s.customer_id
      WHERE c.email = ? ORDER BY s.id DESC LIMIT 1`, [month, shiftMonth(month, -1), email]),
    all(`SELECT p.id, p.name, p.price_cents, p.description, p.features, p.featured, p.max_seats, ${SOLD_OUT_SQL} AS sold_out,
                ${LICENSES_LEFT_SQL} AS licenses_left
         FROM plans p WHERE p.active ORDER BY p.price_cents`),
    all(`
      SELECT pay.ref_month, pay.amount_cents, pay.paid_at, pay.method FROM payments pay
      WHERE pay.subscriber_id = (
        SELECT s.id FROM subscribers s JOIN customers c ON c.id = s.customer_id
        WHERE c.email = ? ORDER BY s.id DESC LIMIT 1)
      ORDER BY pay.paid_at DESC, pay.id DESC LIMIT 24`, [email]),
    salesWindowToday(todayISO()),
    prorataConfig(),
  ]);
  if (!customer) throw new ApiError(401, 'Não autenticado');

  let subscription = null;
  if (sub) {
    // mês em cobrança: o atual, ou o do 1º pagamento se ele for de um mês à frente (pro rata no fim do mês)
    // (ou o mês passado, se venceu há poucos dias e não foi pago: vencimento no fim do mês)
    const cycle = currentCycle(todayISO(), sub, sub.price_cents, { this: sub.paid_this_month, prev: sub.paid_prev, first: sub.paid_first });
    const cur = cycle.month;
    let next = cycle.next;
    // cliente novo com vencimento fixo e ainda sem pagamento: 1º pagamento (e dia do vencimento) calculados para hoje
    let first = null;
    let dueDay = sub.due_day;
    if (sub.first_month && !payments.length) {
      const t = firstTerms(todayISO(), cfg, sub.price_cents, sub.due_day);
      const f = t.charge;
      dueDay = t.due_day;
      next = t.month;
      if (f) first = { cents: f.cents, part_cents: f.part_cents, days: f.days, merged: f.merged, full: Boolean(f.full), next_due: f.next_due };
      // do dia 4 ao dia 15: mensalidade cheia, e o dia do pagamento vira o vencimento
      else if (t.same_day) first = { cents: t.cents, part_cents: t.cents, days: 0, merged: false, full: false, same_day: true, next_due: t.next_due };
    }
    subscription = {
      status: sub.status, start_date: sub.start_date, due_day: dueDay, cancel_at: sub.cancel_at || null, seats: Number(sub.seats) || 1,
      seat_emails: sub.seat_emails ? sub.seat_emails.split(/,\s*/).filter(Boolean) : [],
      plan: { id: sub.plan_id, name: sub.plan_name, price_cents: sub.price_cents, description: sub.plan_description,
        sold_out: sub.plan_sold_out && !HOLDS_LICENSE.includes(sub.status) },
      next_charge: { month: next, current_paid: !first && next !== cur, amount_cents: first ? first.cents : sub.price_cents },
      first_charge: first,
      // renovação automática no cartão (assinatura do Mercado Pago)
      // renovação automática recusada há menos de 7 dias: a tela vai direto para o pagamento avulso do mês
      // segundos que faltam para poder tentar de novo no cartão depois de uma recusa do antifraude
      card_wait_s: sub.autopay_failed_at ? Math.max(0, Math.ceil((CARD_COOLDOWN_MS - (Date.now() - new Date(sub.autopay_failed_at).getTime())) / 1000)) : 0,
      autopay: sub.mp_preapproval_id && sub.autopay_status !== 'cancelled'
        ? { status: sub.autopay_status, card_last4: sub.card_last4, card_brand: sub.card_brand, next_charge_date: sub.next_charge_date }
        : null,
    };
  }
  return {
    customer: { name: customer.name, email: customer.email, phone: customer.phone, birth_date: customer.birth_date, created_at: customer.created_at },
    subscription,
    payments: sub ? payments : [],
    plans,
    can_pay: mpConfigured,
    pix_enabled: mpConfigured && PIX_ENABLED,
    card_enabled: CARD_ENABLED,
    card_once: CARD_ONCE_ENABLED,
    card_subscription: CARD_SUBSCRIPTION,
    mp_public_key: mpConfigured ? MP_PUBLIC_KEY : null,
    // janela de vendas: fechada só barra quem nunca pagou
    sales: { open: sales.open || (sub ? payments.length > 0 : false), close_day: sales.close_day, opens_label: sales.opens_label, message: sales.open ? '' : salesClosedMessage(sales) },
  };
}

const memberView = (customer) => memberViewByEmail(customer.email);

memberApi.get('/me', h(async (req) => {
  const email = memberSession.get(req);
  if (!email) throw new ApiError(401, 'Não autenticado');
  return memberViewByEmail(email);
}));

memberApi.put('/me', h(async (req) => {
  const c = await currentCustomer(req);
  const name = checkName(req.body?.name);
  const phone = checkPhone(req.body?.phone);
  const birth = checkBirthDate(req.body?.birth_date);
  await Promise.all([
    run('UPDATE customers SET name = ?, phone = ?, birth_date = ? WHERE id = ?', [name, phone, birth, c.id]),
    run('UPDATE subscribers SET name = ?, phone = ?, birth_date = ? WHERE customer_id = ?', [name, phone, birth, c.id]),
  ]);
  return memberView(c);
}));

// ------------------------------------------------------------------ assinatura

/**
 * Troca de plano de quem está com o plano ATIVO (com ou sem cancelamento agendado). Regra:
 *  - o cliente paga o valor CHEIO do plano novo, sem desconto pelos dias que faltavam do plano atual;
 *  - o plano só muda quando esse pagamento é aprovado (recordOrder, em mp.js);
 *  - o pagamento vale 1 mês a partir do dia em que entra, e esse dia passa a ser o vencimento.
 * Aqui só se confere o pedido (vagas, e-mails, disponibilidade) e se calcula a cobrança; nada é gravado.
 * Devolve { plan_id, plan_name, seats, seat_emails, cents, month, due_day, next_due }.
 */
async function switchQuote(plan, body, c) {
  const seats = checkSeats(body?.seats, plan.max_seats);
  if (await planSoldOut(plan.id, seats)) {
    throw new ApiError(409, seats > 1 ? `Não há ${seats} vagas livres no ${plan.name} agora. Escolha menos vagas ou fale com o suporte.` : SOLD_OUT_MSG);
  }
  await seatEmailsReady();
  const seatEmails = checkSeatEmails(body?.seat_emails, seats, c.email, { required: true });
  const today = todayISO();
  const month = today.slice(0, 7);
  const dueDay = Math.min(Number(today.slice(8, 10)), MAX_DUE_DAY); // dia 31: vale o dia 30 (em fevereiro, o último dia)
  return {
    plan_id: plan.id, plan_name: plan.name, seats, seat_emails: seatEmails, cents: plan.price_cents * seats,
    month, due_day: dueDay, next_due: dueDate(shiftMonth(month, 1), dueDay),
  };
}

/** O cliente está com o plano ativo e escolheu OUTRO plano? (é uma troca de plano paga) */
const isSwitch = (sub, plan) => Boolean(sub && sub.status === 'ativo' && sub.plan_id !== plan.id);

/** Escolhe um plano: cria a assinatura (ou troca o plano se ainda não estiver ativa). O pagamento vem depois, em /pay. */
memberApi.post('/subscribe', h(async (req) => {
  const c = await currentCustomer(req);
  const plan = await get('SELECT * FROM plans WHERE id = ? AND active', [Number(req.body?.plan_id) || 0]);
  if (!plan) throw new ApiError(400, 'Plano indisponível. Escolha outro plano.');

  const sub = await subscriptionOf(c.id);
  // Plano ativo → outro plano: é uma troca paga. Nada muda agora: a tela recebe o resumo da troca e abre o pagamento
  // do valor cheio do plano novo; o plano só troca quando o pagamento é aprovado.
  // (A janela de vendas é para quem está entrando: quem já está com o plano ativo troca em qualquer dia do mês.)
  if (isSwitch(sub, plan)) {
    if (!mpConfigured) throw new ApiError(409, 'Para trocar de plano, fale com o suporte.');
    const [q, lostUntil, current] = await Promise.all([
      switchQuote(plan, req.body, c),
      sub.cancel_at ? String(sub.cancel_at).slice(0, 10) : paidAccessUntil(sub),
      get('SELECT name FROM plans WHERE id = ?', [sub.plan_id]),
    ]);
    return {
      ...(await memberView(c)),
      switch: {
        plan: { id: plan.id, name: plan.name, price_cents: plan.price_cents },
        seats: q.seats, seat_emails: q.seat_emails ? q.seat_emails.split(/,\s*/).filter(Boolean) : [],
        amount_cents: q.cents, due_day: q.due_day, next_due: q.next_due,
        // plano atual: os dias que faltam dele (até lost_until) não viram desconto
        from: { name: current?.name || '', lost_until: lostUntil, autopay: Boolean(sub.mp_preapproval_id && sub.autopay_status === 'authorized'), cancel_scheduled: Boolean(sub.cancel_at) },
      },
    };
  }
  await assertSalesOpen(sub?.id);
  // quantas vagas (só planos com max_seats > 1, ex.: Max até 5). Depois de pago, só o admin muda.
  let seats = checkSeats(req.body?.seats, plan.max_seats);
  const holdsLicense = sub && sub.plan_id === plan.id && HOLDS_LICENSE.includes(sub.status);
  if (holdsLicense) seats = Number(sub.seats) || 1;
  if (!holdsLicense && await planSoldOut(plan.id, seats)) {
    throw new ApiError(409, seats > 1 ? `Não há ${seats} vagas livres no ${plan.name} agora. Escolha menos vagas ou fale com o suporte.` : SOLD_OUT_MSG);
  }
  const total = plan.price_cents * seats;
  // e-mail de cada vaga além da 1ª (a 1ª é o e-mail do cadastro): cada um recebe o próprio convite do Claude
  await seatEmailsReady();
  const seatEmails = holdsLicense ? sub.seat_emails : checkSeatEmails(req.body?.seat_emails, seats, c.email, { required: true });

  const today = todayISO();
  let subId = sub?.id;
  if (!sub) {
    const ins = await run(`
      INSERT INTO subscribers (customer_id, name, email, phone, birth_date, plan_id, start_date, due_day, status, notes, monthly_cents, seats, seat_emails)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'aguardando', 'Cadastro pela área do assinante', ?, ?, ?) RETURNING id`,
    [c.id, c.name, c.email, c.phone, c.birth_date, plan.id, today, Math.min(Number(today.slice(8, 10)), 28), total, seats, seatEmails]);
    subId = ins.rows[0].id;
  } else if (sub.plan_id !== plan.id) {
    // (plano ativo não chega aqui: a troca dele é paga, ver isSwitch acima)
    await run("UPDATE subscribers SET plan_id = ?, monthly_cents = ?, seats = ?, seat_emails = ?, status = CASE WHEN status = 'cancelado' THEN 'aguardando' ELSE status END, mp_preapproval_pending = NULL WHERE id = ?", [plan.id, total, seats, seatEmails, sub.id]);
    // Link de assinatura gerado para o plano anterior deixa de valer (o valor era outro)
    if (sub.mp_preapproval_pending) {
      cancelPreapproval(sub.mp_preapproval_pending).catch((e) => console.error('Mercado Pago (cancelar link antigo):', e.message));
    }
    await setAutopayAmount(sub, total).catch((e) => console.error('Mercado Pago (valor da renovação):', e.message));
  } else if (sub.status === 'cancelado' || (sub.status === 'aguardando' && !(await get('SELECT 1 AS x FROM payments WHERE subscriber_id = ?', [sub.id])))) {
    // voltou depois de cancelar, ou ainda não tinha pago nada: assina pelo preço atual do plano (e pode mudar as vagas)
    await run('UPDATE subscribers SET monthly_cents = ?, seats = ?, seat_emails = ? WHERE id = ?', [total, seats, seatEmails, sub.id]);
  }

  // Cliente NOVO (nunca pagou): do dia 4 ao dia 15, mensalidade cheia e vencimento no dia em que pagar;
  // nos outros dias, vencimento no dia fixo (dia 1 a 3: mensalidade cheia; depois, 1º pagamento proporcional).
  // (o que fica gravado aqui é a condição de HOJE; se ele pagar outro dia, chargeFor recalcula para o dia do pagamento)
  const neverPaid = !(await get('SELECT 1 AS x FROM payments WHERE subscriber_id = ? LIMIT 1', [subId]));
  const now = await get('SELECT status, monthly_cents FROM subscribers WHERE id = ?', [subId]);
  if (neverPaid && now.status === 'aguardando') {
    const cfg = await prorataConfig();
    if (cfg.on) {
      const t = firstTerms(today, cfg, now.monthly_cents);
      await run('UPDATE subscribers SET due_day = ?, start_date = ?, first_month = ?, first_cents = ? WHERE id = ?',
        [t.due_day, today, t.month, t.cents, subId]);
    } else {
      await run('UPDATE subscribers SET first_month = NULL, first_cents = NULL WHERE id = ?', [subId]);
    }
  }

  const view = await memberView(c);
  if (!mpConfigured) {
    const { pix_key, whatsapp } = await getSettings();
    return { ...view, manual: { pix_key, whatsapp } };
  }
  return view;
}));

/**
 * Assina com renovação automática no cartão de crédito (obrigatória): autoriza o cartão no Mercado Pago,
 * que cobra a 1ª mensalidade na hora e as próximas sozinho, todo mês.
 *   { card: { token, payment_method_id, payer } } → { status, message, view }
 */
memberApi.post('/pay', h(mpSafe(async (req) => {
  if (!mpConfigured) throw new ApiError(503, 'Pagamento online indisponível no momento.');
  if (req.body?.method === 'pix' && !PIX_ENABLED) throw new ApiError(400, 'O pagamento é só por cartão de crédito, com renovação automática.');
  const c = await currentCustomer(req);
  const sub = await requireSubscription(c);
  // (troca de plano de quem está ativo não depende da janela de vendas; se o pedido de troca não valer, é recusado logo abaixo)
  if (req.body?.switch == null) await assertSalesOpen(sub.id);
  // Limite de tentativas de pagamento por cliente (cada uma cria um pedido no Mercado Pago)
  const tries = await get(`SELECT COUNT(*) FILTER (WHERE created_at > now() - interval '1 hour') AS h, COUNT(*) AS d
    FROM checkouts WHERE subscriber_id = ? AND created_at > now() - interval '1 day'`, [sub.id]);
  if (Number(tries.h) >= 8 || Number(tries.d) >= 25) throw new ApiError(429, 'Muitas tentativas de pagamento. Aguarde um pouco ou fale com a gente no WhatsApp.');
  // Troca de plano (plano ativo → outro plano, escolhido em /subscribe): cobra o valor CHEIO do plano novo.
  // O plano só muda quando este pagamento for aprovado; até lá nada é alterado na assinatura.
  let sw = null;
  if (req.body?.switch != null) {
    const target = await get('SELECT * FROM plans WHERE id = ? AND active', [Number(req.body.switch?.plan_id) || 0]);
    if (!target) throw new ApiError(400, 'Plano indisponível. Escolha outro plano.');
    if (!isSwitch(sub, target)) throw new ApiError(409, 'Não foi possível continuar com a troca de plano. Atualize a página e escolha o plano de novo.');
    sw = { ...(await switchQuote(target, req.body.switch, c)), plan: target };
  }
  const plan = sw ? sw.plan : pricedPlan(await get('SELECT * FROM plans WHERE id = ?', [sub.plan_id]), sub);
  if (!sw) {
    if (!plan.active && sub.status !== 'ativo') throw new ApiError(400, 'Este plano não está mais disponível. Escolha outro plano.');
    if (!HOLDS_LICENSE.includes(sub.status) && await planSoldOut(plan.id, sub.seats)) throw new ApiError(409, SOLD_OUT_MSG);
  }
  // Pix: paga a mensalidade em aberto (sem renovação automática; o cliente paga mês a mês)
  // mês e valor desta cobrança (1º pagamento de cliente novo: proporcional; troca de plano: valor cheio do plano novo)
  const charge = sw ? { month: sw.month, cents: sw.cents, first: false } : await chargeFor(sub, plan.price_cents);
  const chargePlan = { ...plan, price_cents: charge.cents };
  // troca: guarda o plano escolhido logo antes de criar o pedido (o número vai na referência do pedido no Mercado Pago)
  const switchId = () => (sw ? createSwitch(sub, charge.month, sw) : null);
  if (req.body?.method === 'pix') {
    return { pix: await payWithPix({ ...sub, email: c.email }, chargePlan, charge.month, await switchId()), amount_cents: charge.cents };
  }
  if (!CARD_ENABLED) throw new ApiError(400, 'O pagamento é por Pix. Abra o pagamento de novo e gere o código Pix.');
  const card = req.body?.card || {};
  if (!card.token || !card.payment_method_id) throw new ApiError(400, 'Dados do cartão incompletos.');
  if (card.payment_type_id && card.payment_type_id !== 'credit_card') {
    throw new ApiError(400, 'A renovação automática funciona só com cartão de crédito.');
  }
  // o identificador do Mercado Pago tem mais de 200 caracteres: cortar estraga e o antifraude fica sem o aparelho
  const rawDevice = str(req.body?.device_id);
  const deviceId = rawDevice && rawDevice.length <= 2000 && /^[\x21-\x7E]+$/.test(rawDevice) ? rawDevice : undefined;
  const holder = checkHolder(req.body?.holder);
  if (holder) {
    // o e-mail do titular vira o e-mail do pagador; o CPF digitado no cartão (token) prevalece se vier
    card.payer = {
      ...(card.payer || {}),
      email: holder.email,
      identification: card.payer?.identification?.number ? card.payer.identification : { type: 'CPF', number: holder.cpf },
    };
  }

  // O cliente escolhe: avulso (mode 'once') ou renovação automática. O 1º pagamento proporcional é sempre avulso
  // (a assinatura do Mercado Pago cobraria o mês cheio). A troca de plano também: é o pedido avulso que carrega a troca;
  // a renovação automática do plano antigo é encerrada quando a troca vale, e o cliente liga outra na mensalidade seguinte.
  const once = req.body?.mode === 'once' || !CARD_SUBSCRIPTION || charge.first || Boolean(sw);
  // Antifraude recusou há pouco: tentar de novo em seguida piora (o Mercado Pago bloqueia as próximas tentativas)
  if (sub.autopay_failed_at) {
    const left = CARD_COOLDOWN_MS - (Date.now() - new Date(sub.autopay_failed_at).getTime());
    if (left > 0) throw new ApiError(429, cooldownMessage(left));
  }
  const who = holder ? ` (titular: ${holder.name})` : '';
  let result;
  if (once) {
    if (!sw && sub.mp_preapproval_id && sub.autopay_status === 'authorized') throw new ApiError(400, 'Você já tem renovação automática ativa.');
    // histórico do comprador no site (recomendação do Mercado Pago para plataformas online)
    const hist = await get('SELECT COUNT(*) AS n, MAX(paid_at) AS last FROM payments WHERE subscriber_id = ?', [sub.id]);
    const history = { registered_at: c.created_at, first: Number(hist?.n || 0) === 0, last_purchase: hist?.last || null };
    result = await payWithCard({ ...sub, email: c.email }, chargePlan, charge.month, card, deviceId, holder, history, await switchId());
    if (result.status === 'rejected') notifyCardRejected(sub.id, { once: true, message: result.message + who + (sw ? ` · tentava trocar para o ${sw.plan_name}` : '') });
  } else {
    result = await startAutopay({ ...sub, email: c.email }, plan, card, deviceId);
    if (result.status === 'rejected') notifyCardRejected(sub.id, { once: false, message: (result.reason || result.message) + who });
  }
  // recusa do antifraude (no avulso) ou da validação do cartão (na assinatura): trava novas tentativas no cartão por um tempo
  if (result.status === 'rejected' && (!once || isRiskReject(result.detail))) {
    await run('UPDATE subscribers SET autopay_failed_at = now() WHERE id = ?', [sub.id]);
    result.message = cooldownMessage(CARD_COOLDOWN_MS);
    result.cooldown = true;
  } else if (result.status === 'approved' && sub.autopay_failed_at) {
    await run('UPDATE subscribers SET autopay_failed_at = NULL WHERE id = ?', [sub.id]);
  }
  return { ...result, allow_once: false, view: await memberView(c) };
})));

/** Depois da confirmação do banco (3DS): diz se o pagamento do cartão foi aprovado. */
memberApi.post('/pay/challenge', h(mpSafe(async (req) => {
  const c = await currentCustomer(req);
  const sub = await requireSubscription(c);
  const orderId = str(req.body?.order_id);
  if (!/^ORD[A-Z0-9]+$/.test(orderId)) throw new ApiError(400, 'Pedido inválido.');
  const result = await cardOrderResult(orderId, sub.id);
  if (!result) throw new ApiError(404, 'Pedido não encontrado.');
  if (result.status === 'rejected' && isRiskReject(result.detail)) {
    await run('UPDATE subscribers SET autopay_failed_at = now() WHERE id = ?', [sub.id]);
  }
  return { ...result, view: await memberView(c) };
})));

/**
 * Assinar com renovação automática pelo Mercado Pago: devolve o link da página do Mercado Pago,
 * onde o cliente entra na conta dele (ou paga sem conta), autoriza o cartão e paga o 1º mês.
 */
memberApi.post('/autopay-link', h(mpSafe(async (req) => {
  if (!mpConfigured) throw new ApiError(503, 'Pagamento online indisponível no momento.');
  if (!CARD_ENABLED) throw new ApiError(400, 'O pagamento é por Pix.');
  const c = await currentCustomer(req);
  const sub = await requireSubscription(c);
  await assertSalesOpen(sub.id);
  const plan = pricedPlan(await get('SELECT * FROM plans WHERE id = ?', [sub.plan_id]), sub);
  if (!plan.active && sub.status !== 'ativo') throw new ApiError(400, 'Este plano não está mais disponível. Escolha outro plano.');
  if (!HOLDS_LICENSE.includes(sub.status) && await planSoldOut(plan.id, sub.seats)) throw new ApiError(409, SOLD_OUT_MSG);
  if (sub.mp_preapproval_id && sub.autopay_status === 'authorized' && !sub.cancel_at) {
    throw new ApiError(400, 'Sua renovação automática já está ativa.');
  }
  return { url: await createAutopayLink({ ...sub, email: c.email }, plan) };
})));

/** Troca o cartão da renovação automática (sem cobrar agora). */
memberApi.post('/card', h(mpSafe(async (req) => {
  const c = await currentCustomer(req);
  const sub = await requireSubscription(c);
  if (!sub.mp_preapproval_id || !['authorized', 'paused'].includes(sub.autopay_status)) {
    throw new ApiError(400, 'Você ainda não tem renovação automática. Use "Pagar" para cadastrar o cartão.');
  }
  const card = req.body?.card || {};
  if (!card.token) throw new ApiError(400, 'Dados do cartão incompletos.');
  if (card.payment_type_id && card.payment_type_id !== 'credit_card') throw new ApiError(400, 'Use um cartão de crédito.');
  const result = await changeAutopayCard(sub, card);
  return { ...result, view: await memberView(c) };
})));

memberApi.post('/sync', h(async (req) => {
  const c = await currentCustomer(req);
  const sub = await subscriptionOf(c.id);
  if (sub && mpConfigured) {
    const orderId = str(req.body?.order_id);
    if (/^ORD[A-Z0-9]+$/.test(orderId)) await syncOrderId(orderId, sub.id).catch((e) => console.error(e.message));
    await syncSubscriber(sub.id).catch((e) => console.error(e.message));
    await syncAutopay(sub).catch((e) => console.error(e.message));
    await checkPendingAutopay(sub).catch((e) => console.error(e.message));
  }
  return memberView(c);
}));

/**
 * Último dia de acesso já pago: o próximo vencimento depois do último mês quitado.
 * Ex.: pagou 11/2026 com vencimento dia 8 → acesso até 08/12/2026. Retorna null se não há período pago à frente.
 */
async function paidAccessUntil(sub) {
  const row = await get(`
    SELECT MAX(ref_month) AS m FROM (
      SELECT pay.ref_month FROM payments pay JOIN subscribers s ON s.id = pay.subscriber_id JOIN plans p ON p.id = s.plan_id
      WHERE pay.subscriber_id = ? GROUP BY pay.ref_month, s.monthly_cents, p.price_cents, s.first_month, s.first_cents
      HAVING SUM(pay.amount_cents) >= CASE WHEN pay.ref_month = s.first_month AND s.first_cents IS NOT NULL THEN s.first_cents ELSE COALESCE(s.monthly_cents, p.price_cents) END
    ) t`, [sub.id]);
  if (!row?.m) return null;
  const [y, m] = row.m.split('-').map(Number);
  const next = new Date(Date.UTC(y, m, 1)).toISOString().slice(0, 7);
  const until = dueDate(next, sub.due_day);
  return until > todayISO() ? until : null;
}

/** Cancelar: se há período pago, o cliente continua usando até o fim dele (cancelamento agendado). */
memberApi.post('/cancel', h(async (req) => {
  const c = await currentCustomer(req);
  const sub = await requireSubscription(c);
  if (sub.status === 'cancelado') throw new ApiError(400, 'Seu plano já está cancelado.');
  if (sub.cancel_at) throw new ApiError(400, 'O cancelamento do seu plano já está agendado.');
  const today = todayISO().split('-').reverse().join('/');
  const until = sub.status === 'ativo' ? await paidAccessUntil(sub) : null;
  if (until) {
    await run(`UPDATE subscribers SET cancel_at = ?, cancel_requested_at = now(), retention_answer = NULL,
               notes = trim(notes || ' · Pediu cancelamento em ' || ?::text || ' (acesso até ' || ?::text || ')') WHERE id = ?`,
    [until, today, until.split('-').reverse().join('/'), sub.id]);
  } else {
    await run("UPDATE subscribers SET status = 'cancelado', notes = trim(notes || ' · Cancelado pelo assinante em ' || ?::text) WHERE id = ?",
      [today, sub.id]);
  }
  // a cobrança automática para agora (sem estorno): pausada enquanto há acesso pago, cancelada se acabou
  await setAutopayStatus(sub, until ? 'paused' : 'cancelled').catch((e) => console.error('Mercado Pago (cancelar renovação):', e.message));
  notifyCancel(sub.id, until).catch((e) => console.error('WhatsApp:', e.message));
  return memberView(c);
}));

/** Desistir do cancelamento agendado (antes do fim do acesso): o plano continua, sem pagar nada agora. */
memberApi.post('/keep', h(async (req) => {
  const c = await currentCustomer(req);
  const sub = await requireSubscription(c);
  if (!sub.cancel_at || sub.status !== 'ativo') throw new ApiError(400, 'Não há cancelamento agendado.');
  await run(`UPDATE subscribers SET cancel_at = NULL, cancel_requested_at = NULL, retention_answer = NULL,
             notes = trim(notes || ' · Desistiu do cancelamento em ' || ?::text) WHERE id = ?`,
  [todayISO().split('-').reverse().join('/'), sub.id]);
  await setAutopayStatus(sub, 'authorized').catch((e) => console.error('Mercado Pago (retomar renovação):', e.message));
  notifyKeep(sub.id).catch((e) => console.error('WhatsApp:', e.message));
  return memberView(c);
}));
