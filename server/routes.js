import { Router } from 'express';
import { all, get, run } from './db.js';
import { notifyAdmin, pacingStatus, savePacing, whatsappLogout, whatsappQr, whatsappStatus } from './whatsapp.js';
import { mpConfigured, payWithPix, setAutopayStatus, setAutopayAmount, syncOrderId } from './mp.js';
import { currentAdmin } from './auth.js';
import { pushDevices, pushPublicKey, removePushSubscription, savePushSubscription, sendPush } from './push.js';
import { fill, listTemplates, resetTemplate, sampleVars, saveTemplate, templateInfo } from './templates.js';

export const api = Router();

const MONTH_RE = /^\d{4}-(0[1-9]|1[0-2])$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
export const STATUSES = ['aguardando', 'ativo', 'pausado', 'cancelado'];
export const SETTING_KEYS = ['brand_name', 'headline', 'subheadline', 'pix_key', 'whatsapp', 'prorata_on', 'prorata_day', 'sameday_on', 'sameday_from', 'sameday_to', 'sales_window_on', 'sales_open_day', 'sales_close_day'];

export class ApiError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
    this.expose = true; // mensagem pode ir para o usuário
  }
}

// ---------------------------------------------------------------- helpers

export { todayISO } from './time.js'; // AAAA-MM-DD no fuso do negócio (Manaus), não no do servidor
import { todayISO } from './time.js';
import { EMAIL_RE, normEmail } from './otp.js';
import { currentCycle, dueDate as cycleDueDate } from './prorata.js';

function toCents(value) {
  const n = Number(String(value ?? '').replace(',', '.'));
  if (!Number.isFinite(n) || String(value ?? '').trim() === '') throw new ApiError(400, 'Valor inválido');
  if (n < 0) throw new ApiError(400, 'Valor não pode ser negativo');
  return Math.round(n * 100);
}

function required(body, ...fields) {
  for (const f of fields) {
    if (body[f] === undefined || body[f] === null || body[f] === '') throw new ApiError(400, `Campo obrigatório: ${f}`);
  }
}

function checkMonth(m) {
  if (!MONTH_RE.test(m || '')) throw new ApiError(400, 'Mês inválido (use AAAA-MM)');
  return m;
}

function checkDate(d) {
  if (!DATE_RE.test(d || '') || Number.isNaN(Date.parse(d))) throw new ApiError(400, 'Data inválida (use AAAA-MM-DD)');
  return d;
}

function checkDueDay(v) {
  const d = Number(v);
  if (!Number.isInteger(d) || d < 1 || d > 30) throw new ApiError(400, 'Dia de vencimento deve ser entre 1 e 30');
  return d;
}

export const str = (v) => (v == null ? '' : String(v).trim());

// Encapsula handlers (podem ser async): converte ApiError em resposta JSON
export const h = (fn) => async (req, res) => {
  try {
    res.json(await fn(req, res));
  } catch (err) {
    // captcha: true = a verificação de segurança foi recusada (a tela pede outra e tenta de novo), ver captcha.js
    if (err.expose) return res.status(err.status).json({ error: err.message, ...(err.captcha ? { captcha: true } : {}) });
    console.error(err);
    res.status(500).json({ error: 'Erro interno' });
  }
};

// ---------------------------------------------------------------- planos

// Licenças usadas = assinaturas "ativo" ou "pausado" (o pausado guarda a vaga até regularizar).
// Use em consultas com a tabela plans apelidada de "p".
// Licenças em uso = soma das vagas de quem está ativo/pausado (uma assinatura pode ter várias vagas)
export const LICENSES_USED_SQL = `(SELECT COALESCE(SUM(s.seats), 0) FROM subscribers s WHERE s.plan_id = p.id AND s.status IN ('ativo', 'pausado'))`;
export const SOLD_OUT_SQL = `(p.max_licenses IS NOT NULL AND ${LICENSES_USED_SQL} >= p.max_licenses)`;
// Vagas que sobram (null = sem limite)
export const LICENSES_LEFT_SQL = `(CASE WHEN p.max_licenses IS NULL THEN NULL ELSE GREATEST(p.max_licenses - ${LICENSES_USED_SQL}, 0) END)`;

/** O plano não tem `seats` licenças livres? (padrão: 1) */
export async function planSoldOut(planId, seats = 1) {
  const r = await get(`SELECT (p.max_licenses IS NOT NULL AND ${LICENSES_USED_SQL} + ? > p.max_licenses) AS sold_out FROM plans p WHERE p.id = ?`,
    [Math.max(1, Number(seats) || 1), planId]);
  return Boolean(r?.sold_out);
}

/** Quantidade de vagas válida para o plano (1 até plans.max_seats). */
export function checkSeats(v, maxSeats = 1) {
  const n = v === undefined || v === null || v === '' ? 1 : Number(v);
  const max = Math.max(1, Number(maxSeats) || 1);
  if (!Number.isInteger(n) || n < 1) throw new ApiError(400, 'Quantidade de vagas inválida.');
  if (n > max) throw new ApiError(400, max === 1 ? 'Este plano é de uma vaga só.' : `Máximo de ${max} vagas neste plano.`);
  return n;
}

// E-mails das outras vagas (a 1ª vaga é o e-mail do titular): cada um recebe o próprio convite do Claude.
// A coluna é criada sozinha ao iniciar (o mesmo SQL está em supabase/schema.sql, v19).
let seatColumn = null;
export function seatEmailsReady() {
  seatColumn ||= run('alter table public.subscribers add column if not exists seat_emails text').catch((e) => { seatColumn = null; throw e; });
  return seatColumn;
}
seatEmailsReady().catch((e) => console.error('Vagas (criar coluna seat_emails):', e.message));

/**
 * Confere os e-mails das outras vagas (lista ou texto separado por vírgula/linha).
 * `required`: precisa de um e-mail para cada vaga além da 1ª (cliente assinando).
 * Devolve "a@x.com, b@y.com" ou null.
 */
export function checkSeatEmails(value, seats, holderEmail, { required = false } = {}) {
  const list = (Array.isArray(value) ? value : String(value ?? '').split(/[\s,;]+/)).map(normEmail).filter(Boolean);
  const need = Math.max(0, (Number(seats) || 1) - 1);
  if (list.length > need) {
    throw new ApiError(400, need ? `São ${need} vaga(s) além da 1ª, mas foram informados ${list.length} e-mails.` : 'Com uma vaga só não há outros e-mails: apague os e-mails das outras vagas.');
  }
  if (required && list.length < need) throw new ApiError(400, `Informe o e-mail de cada uma das outras ${need} vaga(s).`);
  const holder = normEmail(holderEmail);
  const seen = new Set();
  for (const e of list) {
    if (!EMAIL_RE.test(e) || e.length > 160) throw new ApiError(400, `E-mail inválido: ${e}`);
    if (e === holder) throw new ApiError(400, `${e} já é o e-mail da 1ª vaga (do titular). Use um e-mail diferente para cada vaga.`);
    if (seen.has(e)) throw new ApiError(400, `O e-mail ${e} aparece duas vezes. Cada vaga precisa de um e-mail diferente.`);
    seen.add(e);
  }
  return list.length ? list.join(', ') : null;
}

api.get('/plans', h(() => all(`
  SELECT p.*, (SELECT COUNT(*) FROM subscribers s WHERE s.plan_id = p.id AND s.status = 'ativo') AS active_subscribers,
         ${LICENSES_USED_SQL} AS licenses_used
  FROM plans p ORDER BY p.price_cents DESC`)));

function checkMaxLicenses(v) {
  if (v === undefined || v === null || String(v).trim() === '') return null; // sem limite
  const n = Number(v);
  if (!Number.isInteger(n) || n < 1) throw new ApiError(400, 'Limite de licenças deve ser um número inteiro maior que zero (ou vazio para sem limite)');
  return n;
}

function planValues(body) {
  required(body, 'name', 'price');
  return [
    str(body.name), toCents(body.price), str(body.description), body.active !== false,
    str(body.features), body.featured === true, checkMaxLicenses(body.max_licenses), checkSeats(body.max_seats || 1, 50),
  ];
}

api.post('/plans', h(async ({ body }) => {
  const r = await run('INSERT INTO plans (name, price_cents, description, active, features, featured, max_licenses, max_seats) VALUES (?, ?, ?, ?, ?, ?, ?, ?) RETURNING id', planValues(body));
  return { id: r.rows[0].id };
}));

api.put('/plans/:id', h(async ({ body, params }) => {
  const values = planValues(body);
  await run('UPDATE plans SET name = ?, price_cents = ?, description = ?, active = ?, features = ?, featured = ?, max_licenses = ?, max_seats = ? WHERE id = ?', [...values, Number(params.id)]);
  // Preço novo vale para quem assinar daqui em diante. Quem já pagou continua com o valor que assinou.
  // Só quem escolheu este plano e ainda não pagou nada passa para o preço novo (valor da vaga × vagas).
  await run(`UPDATE subscribers s SET monthly_cents = ? * s.seats WHERE s.plan_id = ? AND s.status = 'aguardando'
             AND NOT EXISTS (SELECT 1 FROM payments WHERE subscriber_id = s.id)`, [values[1], Number(params.id)]);
  return { ok: true };
}));

api.delete('/plans/:id', h(async ({ params }) => {
  if (await get('SELECT 1 FROM subscribers WHERE plan_id = ? LIMIT 1', [Number(params.id)])) {
    throw new ApiError(409, 'Há assinantes neste plano. Desative o plano ou mova os assinantes antes.');
  }
  await run('DELETE FROM plans WHERE id = ?', [Number(params.id)]);
  return { ok: true };
}));

// ---------------------------------------------------------------- configurações da página de vendas

export async function getSettings() {
  const rows = await all('SELECT key, value FROM settings');
  const out = Object.fromEntries(SETTING_KEYS.map((k) => [k, '']));
  for (const r of rows) if (SETTING_KEYS.includes(r.key)) out[r.key] = r.value;
  return out;
}

api.get('/settings', h(() => getSettings()));

api.put('/settings', h(async ({ body }) => {
  for (const k of SETTING_KEYS) {
    if (body[k] !== undefined) {
      await run('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value', [k, str(body[k])]);
    }
  }
  return getSettings();
}));

// ---------------------------------------------------------------- assinantes

async function subscriberValues(body) {
  required(body, 'name', 'plan_id', 'start_date');
  const planId = Number(body.plan_id);
  if (!(await get('SELECT 1 FROM plans WHERE id = ?', [planId]))) throw new ApiError(400, 'Plano não encontrado');
  const status = body.status || 'ativo';
  if (!STATUSES.includes(status)) throw new ApiError(400, 'Status inválido');
  return [
    str(body.name), str(body.email).toLowerCase(), str(body.phone), planId,
    checkDate(body.start_date), checkDueDay(body.due_day ?? 10), status, str(body.notes),
    body.birth_date ? checkDate(body.birth_date) : null,
  ];
}

/**
 * Valor da mensalidade do assinante (travado). O admin pode digitar; se não digitar:
 * mantém o valor que ele já tinha, ou usa o preço atual do plano quando o plano mudou ou é cadastro novo.
 */
async function monthlyFor(body, before = null) {
  if (body.monthly_cents !== undefined && body.monthly_cents !== null && body.monthly_cents !== '') {
    const v = Math.round(Number(body.monthly_cents));
    if (!Number.isFinite(v) || v < 0 || v > 10_000_000) throw new ApiError(400, 'Valor da mensalidade inválido.');
    return v;
  }
  const planId = Number(body.plan_id);
  const seats = Math.max(1, Number(body.seats) || 1);
  if (before && Number(before.plan_id) === planId && before.monthly_cents != null && Number(before.seats || 1) === seats) return before.monthly_cents;
  const plan = await get('SELECT price_cents FROM plans WHERE id = ?', [planId]);
  return plan ? plan.price_cents * seats : null;
}

/** Vagas pelo painel: o admin pode pôr qualquer quantidade até 50 (o limite do plano vale só para o cliente). */
const adminSeats = (body) => checkSeats(body.seats || 1, 50);

api.get('/subscribers', h(async () => {
  const [rows, open] = await Promise.all([all(`
    SELECT s.*, p.name AS plan_name, COALESCE(s.monthly_cents, p.price_cents) AS price_cents, p.price_cents AS plan_price_cents,
           (SELECT MAX(paid_at) FROM payments WHERE subscriber_id = s.id) AS last_paid_at
    FROM subscribers s JOIN plans p ON p.id = s.plan_id
    ORDER BY s.status = 'aguardando' DESC, lower(s.name)`), upcomingCharges(todayISO())]);
  // desativado por falta de pagamento: qual mensalidade ficou em aberto e desde quando
  const byId = new Map(open.map((u) => [u.id, u]));
  for (const s of rows) {
    const u = s.status === 'pausado' && byId.get(s.id);
    if (u) Object.assign(s, { unpaid_month: u.month, unpaid_due: u.due, unpaid_days: u.days, unpaid_cents: Math.max(u.amount_cents - u.paid_cents, 0) });
  }
  return rows;
}));

// Contas criadas na área do assinante (/conta): cadastro, e-mail confirmado e situação do plano
api.get('/customers', h(() => all(`
  SELECT c.id, c.name, c.email, c.phone, c.birth_date, c.created_at, c.email_verified_at,
         s.id AS subscriber_id, s.status, s.cancel_at, s.autopay_status, s.card_last4, s.next_charge_date, p.name AS plan_name, COALESCE(s.monthly_cents, p.price_cents) AS price_cents,
         (SELECT MAX(paid_at) FROM payments pay WHERE pay.subscriber_id = s.id) AS last_paid_at
  FROM customers c
  LEFT JOIN LATERAL (SELECT * FROM subscribers WHERE customer_id = c.id ORDER BY id DESC LIMIT 1) s ON true
  LEFT JOIN plans p ON p.id = s.plan_id
  ORDER BY c.created_at DESC`)));

// ---------------------------------------------------------------- Pix gerado pelo admin (cliente que não conseguiu pagar no cartão)

const MP_ORDER_RE = /^ORD[A-Z0-9]+$/;

// Gera um Pix da mensalidade em aberto do assinante, para o admin copiar e mandar. O pagamento é
// reconhecido sozinho (webhook do Mercado Pago, conferência a cada 5 min ou pela tela do Pix aberta).
api.post('/subscribers/:id/pix', h(async ({ params }) => {
  if (!mpConfigured) throw new ApiError(503, 'Mercado Pago não configurado no servidor.');
  const sub = await get('SELECT * FROM subscribers WHERE id = ?', [Number(params.id)]);
  if (!sub) throw new ApiError(404, 'Assinante não encontrado.');
  const planRow = await get('SELECT * FROM plans WHERE id = ?', [sub.plan_id]);
  const plan = planRow && { ...planRow, price_cents: sub.monthly_cents ?? planRow.price_cents }; // valor travado do assinante
  if (!plan || plan.price_cents <= 0) throw new ApiError(400, 'Este assinante não tem valor de mensalidade para cobrar.');
  if (!sub.email) throw new ApiError(400, 'Cadastre o e-mail deste assinante (Editar) para gerar o Pix: o Mercado Pago exige.');
  const { chargeFor } = await import('./member.js');
  const charge = await chargeFor(sub, plan.price_cents); // 1º pagamento de cliente novo: proporcional
  const month = charge.month;
  plan.price_cents = charge.cents;
  let pix;
  try {
    pix = await payWithPix(sub, plan, month);
  } catch (err) {
    console.error('Pix pelo painel:', err.message);
    throw new ApiError(502, 'Não foi possível gerar o Pix no Mercado Pago. Tente de novo.');
  }
  if (!pix.qr_code) throw new ApiError(502, 'O Mercado Pago não devolveu o código Pix. Tente de novo.');
  return { ...pix, month, amount_cents: plan.price_cents, plan_name: plan.name, name: sub.name, phone: sub.phone };
}));

// A tela do Pix aberta no painel pergunta de tempos em tempos se já foi pago
api.get('/subscribers/:id/pix/:order', h(async ({ params }) => {
  const id = Number(params.id);
  const orderId = String(params.order || '');
  if (!MP_ORDER_RE.test(orderId)) throw new ApiError(400, 'Pedido inválido.');
  const order = await syncOrderId(orderId, id).catch((e) => { console.error('Conferir Pix:', e.message); return null; });
  const paid = Boolean(await get('SELECT 1 AS x FROM payments WHERE subscriber_id = ? AND notes = ?', [id, `Mercado Pago ${orderId}`]));
  const sub = await get('SELECT status FROM subscribers WHERE id = ?', [id]);
  return { paid, status: sub?.status || null, order_status: order?.status || null };
}));

api.post('/subscribers', h(async ({ body }) => {
  await seatEmailsReady();
  const seats = adminSeats(body);
  const r = await run(`
    INSERT INTO subscribers (name, email, phone, plan_id, start_date, due_day, status, notes, birth_date, monthly_cents, seats, seat_emails)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING id`,
  [...(await subscriberValues(body)), await monthlyFor(body), seats, checkSeatEmails(body.seat_emails, seats, body.email)]);
  return { id: r.rows[0].id };
}));

api.put('/subscribers/:id', h(async ({ body, params }) => {
  const before = await get(`SELECT s.*, COALESCE(s.monthly_cents, p.price_cents) AS price_cents FROM subscribers s JOIN plans p ON p.id = s.plan_id WHERE s.id = ?`, [Number(params.id)]);
  if (!before) throw new ApiError(404, 'Assinante não encontrado');
  await seatEmailsReady();
  const seats = adminSeats(body);
  await run(`
    UPDATE subscribers SET name = ?, email = ?, phone = ?, plan_id = ?, start_date = ?, due_day = ?, status = ?, notes = ?, birth_date = ?, monthly_cents = ?, seats = ?, seat_emails = ?
    WHERE id = ?`, [...(await subscriberValues(body)), await monthlyFor(body, before), seats,
    checkSeatEmails(body.seat_emails === undefined ? before.seat_emails : body.seat_emails, seats, body.email), Number(params.id)]);
  // Admin mudou o status na mão: um cancelamento agendado antigo deixa de valer
  await run(`UPDATE subscribers SET cancel_at = NULL, cancel_requested_at = NULL, retention_answer = NULL
             WHERE id = ? AND cancel_at IS NOT NULL AND (status <> 'ativo' OR cancel_at <= current_date)`, [Number(params.id)]);
  await syncAutopayWithStatus(before, Number(params.id));
  return { ok: true };
}));

/**
 * O admin mudou o assinante na mão: a cobrança automática no cartão acompanha.
 * Cancelado → cancela a cobrança · Pausado → pausa · Ativo (sem cancelamento agendado) → volta a cobrar.
 * Trocou o plano → a cobrança passa a ter o valor do plano novo.
 */
async function syncAutopayWithStatus(before, id) {
  if (!before?.mp_preapproval_id || before.autopay_status === 'cancelled') return;
  const sub = await get(`SELECT s.*, COALESCE(s.monthly_cents, p.price_cents) AS price_cents FROM subscribers s JOIN plans p ON p.id = s.plan_id WHERE s.id = ?`, [id]);
  const want = sub.status === 'cancelado' ? 'cancelled'
    : sub.status === 'pausado' ? 'paused'
    : sub.status === 'ativo' && !sub.cancel_at ? 'authorized' : null;
  try {
    if (want) await setAutopayStatus(sub, want);
    if (sub.price_cents !== before.price_cents && want !== 'cancelled') await setAutopayAmount(sub, sub.price_cents);
  } catch (err) {
    console.error('Mercado Pago (renovação automática):', err.message);
    throw new ApiError(502, 'Assinante salvo, mas não foi possível atualizar a cobrança automática no Mercado Pago. Tente salvar de novo.');
  }
}

api.delete('/subscribers/:id', h(async ({ params }) => {
  // excluir também desliga a cobrança automática no cartão (senão o Mercado Pago continuaria cobrando)
  const sub = await get('SELECT * FROM subscribers WHERE id = ?', [Number(params.id)]);
  if (sub?.mp_preapproval_id && sub.autopay_status !== 'cancelled') {
    await setAutopayStatus(sub, 'cancelled').catch((err) => {
      console.error('Mercado Pago (renovação automática):', err.message);
      throw new ApiError(502, 'Não foi possível cancelar a cobrança automática no Mercado Pago. Tente de novo.');
    });
  }
  await run('DELETE FROM subscribers WHERE id = ?', [Number(params.id)]);
  return { ok: true };
}));

// ---------------------------------------------------------------- pagamentos

api.get('/payments', h(({ query }) => {
  const where = [];
  const args = [];
  if (query.month) { where.push(`${CASH_MONTH_SQL} = ?`); args.push(checkMonth(query.month)); }
  if (query.subscriber_id) { where.push('pay.subscriber_id = ?'); args.push(Number(query.subscriber_id)); }
  if (query.method) { where.push('pay.method = ?'); args.push(str(query.method)); }
  return all(`
    SELECT pay.*, s.name AS subscriber_name, p.name AS plan_name, ${FIRST_PAY_SQL} AS is_first
    FROM payments pay
    JOIN subscribers s ON s.id = pay.subscriber_id
    JOIN plans p ON p.id = s.plan_id
    ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
    ORDER BY pay.paid_at DESC, pay.id DESC`, args);
}));

api.post('/payments', h(async ({ body }) => {
  required(body, 'subscriber_id', 'ref_month');
  const sub = await get(`
    SELECT s.id, s.status, COALESCE(s.monthly_cents, p.price_cents) AS price_cents FROM subscribers s JOIN plans p ON p.id = s.plan_id WHERE s.id = ?`, [Number(body.subscriber_id)]);
  if (!sub) throw new ApiError(400, 'Assinante não encontrado');
  const amount = body.amount === undefined || body.amount === '' ? sub.price_cents : toCents(body.amount);
  const r = await run(`
    INSERT INTO payments (subscriber_id, ref_month, amount_cents, paid_at, method, notes)
    VALUES (?, ?, ?, ?, ?, ?) RETURNING id`, [
    sub.id, checkMonth(body.ref_month), amount, checkDate(body.paid_at || todayISO()), str(body.method) || 'pix', str(body.notes)]);
  // plano desativado por falta de pagamento: o pagamento lançado à mão reativa (se cobrir a mensalidade)
  if (sub.status === 'pausado') {
    const { activateIfPaid } = await import('./mp.js');
    await activateIfPaid(sub.id, checkMonth(body.ref_month), amount).catch((e) => console.error('Reativar pelo pagamento manual:', e.message));
  }
  return { id: r.rows[0].id };
}));

api.delete('/payments/:id', h(async ({ params }) => {
  await run('DELETE FROM payments WHERE id = ?', [Number(params.id)]);
  return { ok: true };
}));

// ---------------------------------------------------------------- dashboard

function shiftMonth(month, delta) {
  const [y, m] = month.split('-').map(Number);
  const d = new Date(y, m - 1 + delta, 1);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
}

// 1º pagamento proporcional (pro rata) de cliente novo: na contabilidade ele quita o ciclo anterior (ref_month = mês passado),
// mas o dinheiro entrou no mês em que foi pago. Nos relatórios, conta no mês do pagamento.
const FIRST_PAY_SQL = `(pay.ref_month = s.first_month AND pay.ref_month < to_char(pay.paid_at, 'YYYY-MM'))`;
const CASH_MONTH_SQL = `(CASE WHEN ${FIRST_PAY_SQL} THEN to_char(pay.paid_at, 'YYYY-MM') ELSE pay.ref_month END)`;

/**
 * Próximos vencimentos, contados a partir de HOJE (não dependem do mês escolhido no painel):
 *  - assinante ativo: a próxima mensalidade ainda em aberto (pode cair no mês que vem);
 *  - desativado por falta de pagamento: a mensalidade que ficou sem pagar.
 * days = dias até o vencimento (negativo = já venceu).
 */
export async function upcomingCharges(today) {
  const now = today.slice(0, 7);
  const [subs, sums] = await Promise.all([
    all(`
      SELECT s.id, s.name, s.phone, s.email, s.status, s.due_day, s.start_date, s.first_month, s.first_cents, s.cancel_at,
             s.autopay_status, s.card_last4, s.next_charge_date, s.plan_id, p.name AS plan_name,
             COALESCE(s.monthly_cents, p.price_cents) AS price_cents,
             (SELECT MAX(ref_month) FROM payments WHERE subscriber_id = s.id) AS last_paid_month,
             (SELECT MAX(paid_at) FROM payments WHERE subscriber_id = s.id) AS last_paid_at,
             (SELECT MIN(paid_at) FROM payments WHERE subscriber_id = s.id) AS first_paid_at
      FROM subscribers s JOIN plans p ON p.id = s.plan_id
      WHERE s.status IN ('ativo', 'pausado') AND COALESCE(s.monthly_cents, p.price_cents) > 0`),
    all('SELECT subscriber_id, ref_month, SUM(amount_cents) AS total FROM payments GROUP BY subscriber_id, ref_month'),
  ]);
  const paid = new Map(sums.map((r) => [`${r.subscriber_id}|${r.ref_month}`, r.total]));
  const sumOf = (id, m) => paid.get(`${id}|${m}`) || 0;
  const amountFor = (s, m) => (m === s.first_month && s.first_cents != null ? Number(s.first_cents) : s.price_cents);

  return subs.map((s) => {
    let month;
    if (s.status === 'ativo') {
      month = currentCycle(today, s, s.price_cents, {
        this: sumOf(s.id, now), prev: sumOf(s.id, shiftMonth(now, -1)), first: s.first_month ? sumOf(s.id, s.first_month) : 0,
      }).month;
    } else {
      // desativado: a mensalidade seguinte à última paga
      month = s.last_paid_month ? shiftMonth(s.last_paid_month, 1) : (s.first_month || String(s.start_date).slice(0, 7));
    }
    // meses já quitados (inclusive pagos adiantado) ficam para trás
    for (let i = 0; i < 24 && sumOf(s.id, month) >= amountFor(s, month); i++) month = shiftMonth(month, 1);
    const due = cycleDueDate(month, s.due_day);
    return {
      id: s.id, name: s.name, phone: s.phone, email: s.email, plan_id: s.plan_id, plan_name: s.plan_name, status: s.status,
      price_cents: s.price_cents, start_date: s.start_date, last_paid_at: s.last_paid_at,
      first_paid_on: s.first_paid_at ? todayISO(new Date(s.first_paid_at)) : null, // dia do 1º pagamento (fuso do negócio)
      month, due, days: Math.round((Date.parse(due) - Date.parse(today)) / 86_400_000),
      amount_cents: amountFor(s, month), paid_cents: sumOf(s.id, month),
      autopay_status: s.autopay_status, card_last4: s.card_last4, next_charge_date: s.next_charge_date,
      cancel_at: s.cancel_at,
      ends_before: Boolean(s.cancel_at && String(s.cancel_at) < due), // cancela antes do vencimento: não será cobrado
    };
  }).sort((a, b) => a.days - b.days || a.name.localeCompare(b.name, 'pt-BR'));
}

/**
 * Quadro (kanban): cada pessoa em uma coluna, conforme a situação de HOJE. Os cartões mudam de coluna sozinhos
 * quando a situação muda (pagou, venceu, foi desativado...). Nada é arrastado à mão.
 *   espera     na lista de espera, ainda sem conta
 *   processo   criou conta ou escolheu o plano, mas ainda não pagou
 *   novos      fez o 1º pagamento neste mês (quem entrou do dia 1 ao 3), até faltar 7 dias para o vencimento
 *   emdia     assinante ativo, próximo vencimento a mais de 7 dias
 *   vence      vence nos próximos 7 dias
 *   atraso     vence hoje ou já venceu (ainda ativo)
 *   desativado plano desativado por falta de pagamento
 *   cancelado  não é mais assinante
 */
const BOARD_SOON_DAYS = 7;
api.get('/board', h(async () => {
  const today = todayISO();
  const [open, others, leads, waiting, plans] = await Promise.all([
    upcomingCharges(today),
    all(`
      SELECT s.id, s.name, s.phone, s.email, s.status, s.start_date, s.plan_id, p.name AS plan_name,
             COALESCE(s.monthly_cents, p.price_cents) AS price_cents,
             (SELECT MAX(paid_at) FROM payments WHERE subscriber_id = s.id) AS last_paid_at
      FROM subscribers s JOIN plans p ON p.id = s.plan_id
      WHERE s.status IN ('aguardando', 'cancelado')`),
    all(`SELECT c.id, c.name, c.phone, c.email, c.created_at FROM customers c
         WHERE NOT EXISTS (SELECT 1 FROM subscribers s WHERE s.customer_id = c.id)`),
    // lista de espera: só quem ainda não criou conta (quem criou já aparece em "Em processo")
    all(`SELECT w.id, w.name, w.phone, w.email, w.created_at FROM waitlist w
         WHERE NOT EXISTS (SELECT 1 FROM customers c WHERE lower(c.email) = w.email)`).catch(() => []),
    all('SELECT id, name FROM plans ORDER BY price_cents DESC'),
  ]);

  const cards = [
    ...waiting.map((w) => ({ kind: 'espera', col: 'espera', key: `w${w.id}`, name: w.name, phone: w.phone, email: w.email, since: w.created_at })),
    ...leads.map((c) => ({ kind: 'conta', col: 'processo', key: `c${c.id}`, name: c.name, phone: c.phone, email: c.email, since: c.created_at })),
    ...others.map((s) => ({
      kind: 'assinante', col: s.status === 'aguardando' ? 'processo' : 'cancelado', key: `s${s.id}`, id: s.id, status: s.status,
      name: s.name, phone: s.phone, email: s.email, plan_id: s.plan_id, plan_name: s.plan_name,
      price_cents: s.price_cents, amount_cents: s.price_cents, since: s.start_date, last_paid_at: s.last_paid_at,
    })),
    ...open.map((u) => ({
      kind: 'assinante', key: `s${u.id}`, ...u,
      col: u.status === 'pausado' ? 'desativado' : u.days <= 0 ? 'atraso' : u.days <= BOARD_SOON_DAYS ? 'vence'
        : String(u.first_paid_on || '').slice(0, 7) === today.slice(0, 7) ? 'novos' : 'emdia',
    })),
  ];
  return { today, plans, cards };
}));

api.get('/dashboard', h(async ({ query }) => {
  const today = todayISO();
  const currentMonth = today.slice(0, 7);
  const todayDay = Number(today.slice(8, 10));
  const month = checkMonth(query.month || currentMonth);
  const isPast = month < currentMonth;
  const isCurrent = month === currentMonth;

  const months = Array.from({ length: 6 }, (_, i) => shiftMonth(month, i - 5));

  // Todas as consultas do painel em paralelo (cada ida ao banco custa ~180 ms)
  const [subs, totals, byMethod, byPlan] = await Promise.all([all(`
    SELECT s.id, s.name, s.email, s.phone, s.due_day, s.status, s.start_date, s.cancel_at, s.retention_answer,
           s.first_month, to_char(s.start_date, 'YYYY-MM') AS start_month, s.seats,
           p.name AS plan_name,
           CASE WHEN s.first_month = ? AND s.first_cents IS NOT NULL THEN s.first_cents ELSE COALESCE(s.monthly_cents, p.price_cents) END AS price_cents,
           COALESCE((SELECT SUM(amount_cents) FROM payments WHERE subscriber_id = s.id AND ref_month = ?), 0) AS paid_cents,
           (SELECT MAX(paid_at) FROM payments WHERE subscriber_id = s.id AND ref_month = ?) AS last_paid_at,
           (SELECT string_agg(DISTINCT method, ',') FROM payments WHERE subscriber_id = s.id AND ref_month = ?) AS paid_methods,
           -- 1º pagamento proporcional pago neste mês (cliente novo com vencimento fixo)
           COALESCE((SELECT SUM(amount_cents) FROM payments WHERE subscriber_id = s.id AND ref_month = s.first_month AND s.first_month < ? AND to_char(paid_at, 'YYYY-MM') = ?), 0) AS prorata_cents,
           (SELECT MAX(paid_at) FROM payments WHERE subscriber_id = s.id AND ref_month = s.first_month AND s.first_month < ? AND to_char(paid_at, 'YYYY-MM') = ?) AS prorata_paid_at,
           (SELECT string_agg(DISTINCT method, ',') FROM payments WHERE subscriber_id = s.id AND ref_month = s.first_month AND s.first_month < ? AND to_char(paid_at, 'YYYY-MM') = ?) AS prorata_methods
    FROM subscribers s JOIN plans p ON p.id = s.plan_id
    WHERE s.status = 'ativo' AND to_char(s.start_date, 'YYYY-MM') <= ? AND (s.first_month IS NULL OR s.first_month <= ?)
    ORDER BY lower(s.name)`, [month, month, month, month, month, month, month, month, month, month, month, month]),
    all(`
      SELECT m AS ref_month, COALESCE(SUM(amount_cents), 0) AS total FROM (
        SELECT pay.amount_cents, ${CASH_MONTH_SQL} AS m FROM payments pay LEFT JOIN subscribers s ON s.id = pay.subscriber_id) t
      WHERE m = ANY(?) GROUP BY m`, [[...new Set([...months, month])]]),
    all(`
      SELECT pay.method, COUNT(*) AS count, SUM(pay.amount_cents) AS total_cents,
             COUNT(*) FILTER (WHERE pay.mp_payment_id IS NOT NULL) AS online
      FROM payments pay LEFT JOIN subscribers s ON s.id = pay.subscriber_id
      WHERE ${CASH_MONTH_SQL} = ? GROUP BY pay.method ORDER BY SUM(pay.amount_cents) DESC`, [month]),
    all(`
      SELECT p.name, p.price_cents, COUNT(s.id) AS subscribers, COALESCE(SUM(s.seats), 0) AS people
      FROM plans p LEFT JOIN subscribers s ON s.plan_id = p.id AND s.status = 'ativo'
      GROUP BY p.id ORDER BY p.price_cents DESC`),
  ]);

  const lastDayOfMonth = new Date(Date.UTC(Number(month.slice(0, 4)), Number(month.slice(5, 7)), 0)).getUTCDate();
  let expected = 0, coveredReceived = 0, paidCount = 0, overdueCount = 0, pendingNew = 0, pendingNewCount = 0;
  for (const s of subs) {
    const duePassed = isPast || (isCurrent && todayDay > Math.min(s.due_day, lastDayOfMonth)); // dia 30 em fevereiro: último dia
    // o proporcional pago neste mês entra no previsto e no recebido (é dinheiro deste mês, além da mensalidade)
    expected += s.price_cents + s.prorata_cents;
    coveredReceived += Math.min(s.paid_cents, s.price_cents) + s.prorata_cents;
    if (s.paid_cents >= s.price_cents) { s.pay_status = 'pago'; paidCount++; }
    else if (s.paid_cents > 0) s.pay_status = 'parcial';
    else s.pay_status = duePassed ? 'atrasado' : 'pendente';
    if (s.pay_status !== 'pago' && duePassed) overdueCount++;
    // 1ª mensalidade cheia de quem entrou com o 1º pagamento proporcional (ele quitou o ciclo anterior ao da adesão)
    s.first_full = Boolean(s.first_month && s.first_month < s.start_month && shiftMonth(s.first_month, 1) === month);
    if (s.first_full && s.pay_status !== 'pago') { pendingNew += s.price_cents - Math.min(s.paid_cents, s.price_cents); pendingNewCount++; }
  }

  const totalOf = (m) => totals.find((t) => t.ref_month === m)?.total ?? 0;

  return {
    month,
    kpis: {
      active_subscribers: subs.length, // assinaturas (quem paga)
      // pessoas = vagas: uma assinatura com 2 vagas são 2 pessoas usando o Claude
      active_people: subs.reduce((n, s) => n + (Number(s.seats) || 1), 0),
      multi_seat_count: subs.filter((s) => Number(s.seats) > 1).length,
      expected_cents: expected,
      received_cents: totalOf(month),
      pending_cents: Math.max(expected - coveredReceived, 0),
      pending_new_cents: pendingNew, // parte do "a receber" que é 1ª mensalidade de assinante novo
      pending_new_count: pendingNewCount,
      paid_count: paidCount,
      overdue_count: overdueCount,
    },
    subscribers: subs,
    by_method: byMethod,
    by_plan: byPlan,
    history: months.map((m) => ({ month: m, received_cents: totalOf(m) })),
  };
}));

// ---------------------------------------------------------------- WhatsApp (Evolution API)

const evoSafe = (fn) => async (...args) => {
  try {
    return await fn(...args);
  } catch (err) {
    if (err.expose) throw err;
    console.error('WhatsApp:', err.message);
    throw new ApiError(502, String(err.message).startsWith('Evolution') || String(err.message).startsWith('WhatsApp')
      ? err.message : 'Não foi possível falar com a Evolution API. Tente de novo.');
  }
};

api.get('/whatsapp', h(evoSafe(() => whatsappStatus())));
api.post('/whatsapp/qr', h(evoSafe(() => whatsappQr())));
api.post('/whatsapp/logout', h(evoSafe(async () => {
  await whatsappLogout();
  return whatsappStatus();
})));
// ---------------------------------------------------------------- notificações push (app do painel no celular)

api.get('/push', h(async (req) => ({ public_key: await pushPublicKey(), devices: (await pushDevices(currentAdmin(req))).map((d) => ({ ...d, endpoint: undefined, current: d.endpoint === req.query.endpoint })) })));
api.post('/push/subscribe', h(async (req) => {
  await savePushSubscription(req.body?.subscription, currentAdmin(req), req.get('user-agent'));
  return { ok: true };
}));
api.post('/push/unsubscribe', h(async (req) => {
  await removePushSubscription(req.body?.endpoint);
  return { ok: true };
}));
api.post('/push/test', h(async (req) => {
  const r = await sendPush({ title: 'Notificações ativadas', body: 'Você vai ser avisado aqui de novos clientes e pagamentos.', tag: 'teste' }, { adminEmail: currentAdmin(req) });
  if (!r.sent) throw new ApiError(400, 'Nenhum aparelho recebeu. Ative as notificações neste aparelho primeiro.');
  return r;
}));

// ---------------------------------------------------------------- modelos das mensagens (push e WhatsApp)

api.get('/templates', h(async ({ query }) => ({ templates: await listTemplates(query.channel === 'push' || query.channel === 'whatsapp' ? query.channel : undefined) })));
api.put('/templates/:key', h(({ params, body }) => saveTemplate(params.key, body || {})));
api.post('/templates/:key/reset', h(({ params }) => resetTemplate(params.key)));
// Envia um exemplo (com dados fictícios) do texto que está na tela, mesmo antes de salvar
api.post('/templates/:key/test', h(evoSafe(async (req) => {
  const info = templateInfo(req.params.key);
  if (!info) throw new ApiError(404, 'Modelo não encontrado.');
  const all = sampleVars();
  const vars = Object.fromEntries(info.vars.map((k) => [k, all[k]]));
  const body = fill(str(req.body?.body) || info.body, vars).slice(0, 2500);
  if (!body) throw new ApiError(400, 'A mensagem está vazia.');
  if (info.channel === 'push') {
    const title = fill(str(req.body?.title) || info.title, vars).slice(0, 120);
    const r = await sendPush({ title, body, url: info.url, tag: `teste-${info.key}` }, { adminEmail: currentAdmin(req) });
    if (!r.sent) throw new ApiError(400, 'Nenhum aparelho seu recebeu. Ative as notificações neste aparelho primeiro.');
    return { ok: true, sent: r.sent };
  }
  const st = await whatsappStatus();
  if (st.state !== 'open') throw new ApiError(400, 'O WhatsApp está desconectado. Conecte pelo QR Code primeiro.');
  if (!st.admin_numbers?.length) throw new ApiError(400, 'Nenhum número de admin configurado para receber o teste.');
  await notifyAdmin(body);
  return { ok: true, sent_to: st.admin_numbers };
})));

// Intervalo entre os avisos programados para clientes (anti-bloqueio do WhatsApp)
api.get('/whatsapp/pacing', h(() => pacingStatus()));
api.put('/whatsapp/pacing', h(async ({ body }) => {
  await savePacing(body || {});
  return pacingStatus();
}));

api.post('/whatsapp/test', h(evoSafe(async () => {
  const st = await whatsappStatus();
  if (st.state !== 'open') throw new ApiError(400, 'O WhatsApp está desconectado. Conecte pelo QR Code primeiro.');
  await notifyAdmin(`✅ *Teste do Control Claude*\n\nOs avisos no WhatsApp estão funcionando.\n🕒 ${new Date().toLocaleString('pt-BR', { timeZone: process.env.NOTIFY_TIMEZONE || 'America/Sao_Paulo' })}`);
  return { ok: true, sent_to: st.admin_numbers };
})));
