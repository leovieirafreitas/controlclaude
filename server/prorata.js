// Vencimento no mesmo dia para todos os clientes NOVOS, com o 1º pagamento proporcional (pro rata).
//
// Exemplo com vencimento no dia 30 (fevereiro: último dia) e plano de R$ 200:
//   assina dia 15 → paga 15 dias (R$ 100,00) e depois R$ 200 todo dia 30
//   assina dia 25 → faltam 5 dias (7 ou menos): paga os 5 dias + o mês seguinte inteiro (R$ 233,33) e só volta a pagar no dia 30 do outro mês
//   assina dia 31 → paga os dias até o dia 30 do mês seguinte (proporcional) e depois R$ 200 todo dia 30
//   assina dia 30 → mês cheio, sem ajuste
//   assina dia 1, 2 ou 3 → paga a mensalidade cheia (R$ 200, sem desconto) e depois R$ 200 todo dia 30
//
// Exceção — "vence no dia em que pagou" (regra de dez/2026): quem faz o 1º pagamento do dia 4 ao dia 15 paga a
// mensalidade CHEIA e passa a vencer no dia em que pagou (pagou dia 8 → R$ 200 agora e R$ 200 todo dia 8).
// Depois do dia 15 as inscrições ficam fechadas pela janela de vendas (mais abaixo).
//
// Configuração (tabela settings): prorata_on = on|off (padrão: on) · prorata_day = 1..30 (padrão: 30; em mês mais curto, vale o último dia)
// · sameday_on = on|off (padrão: on) · sameday_from = 1..28 (padrão: 4) · sameday_to = 1..28 (padrão: 15)
import { all, run } from './db.js';

export const PRORATA_DEFAULT_DAY = 30; // "final do mês": dia 30; em fevereiro, o último dia (28 ou 29)
export const MAX_DUE_DAY = 30;

/** Data do vencimento (AAAA-MM-DD) num mês: o dia combinado, ou o último dia do mês se ele for mais curto (fevereiro). */
export function dueDate(month, dueDay) {
  const [y, m] = String(month).split('-').map(Number);
  const last = new Date(Date.UTC(y, m, 0)).getUTCDate();
  return `${String(month).slice(0, 7)}-${String(Math.min(Number(dueDay) || 1, last)).padStart(2, '0')}`;
}
const MERGE_DAYS = 7; // faltando até 7 dias para o vencimento: cobra junto o mês seguinte
// Quem assina do dia 1 ao dia 3 paga a mensalidade cheia (sem desconto proporcional) e depois vence no dia combinado.
export const FULL_PRICE_DAYS = 3;

// Faixa "vence no dia em que pagou": 1º pagamento do dia 4 ao dia 15 = mensalidade cheia, e esse dia vira o vencimento.
// A faixa nunca pega os dias 1 a 3: neles vale sempre o dia fixo (regra do Leonardo: "do dia 1 ao dia 3, vence dia 30").
// Valor salvo fora de 4..28 (ex.: faixa digitada como "1 a 3") é ignorado e vale o padrão.
export const SAMEDAY_FROM_DEFAULT = 4;
export const SAMEDAY_TO_DEFAULT = 15;
export const SAMEDAY_MIN_DAY = FULL_PRICE_DAYS + 1;

const isOff = (v) => /^(off|0|false|nao|não)$/i.test(String(v || 'on').trim());
const dayBetween = (v, def, min = 1, max = 28) => { const n = Number(v); return Number.isInteger(n) && n >= min && n <= max ? n : def; };
const day28 = (v, def) => dayBetween(v, def);
const CONFIG_KEYS = ['prorata_on', 'prorata_day', 'sameday_on', 'sameday_from', 'sameday_to'];

/** Regras do 1º pagamento a partir dos valores salvos: { on, day, sameday: { on, from, to } } */
export function prorataFrom(settings = {}) {
  const d = Number(settings.prorata_day);
  const to = dayBetween(settings.sameday_to, SAMEDAY_TO_DEFAULT, SAMEDAY_MIN_DAY);
  return {
    on: !isOff(settings.prorata_on),
    day: Number.isInteger(d) && d >= 1 && d <= MAX_DUE_DAY ? d : PRORATA_DEFAULT_DAY,
    // começo depois do fim: a faixa vira só o dia do fim
    sameday: { on: !isOff(settings.sameday_on), from: Math.min(dayBetween(settings.sameday_from, SAMEDAY_FROM_DEFAULT, SAMEDAY_MIN_DAY), to), to },
  };
}

export async function prorataConfig() {
  const rows = await all(`SELECT key, value FROM settings WHERE key IN (${CONFIG_KEYS.map(() => '?').join(', ')})`, CONFIG_KEYS);
  return prorataFrom(Object.fromEntries(rows.map((r) => [r.key, r.value])));
}

/** Hoje cai na faixa "vence no dia em que pagou"? (só existe com o vencimento fixo ligado; desligado, todo dia já é assim) */
export function sameDayToday(todayISO, cfg) {
  const d = Number(String(todayISO).slice(8, 10));
  return Boolean(cfg?.on && cfg.sameday?.on && d >= cfg.sameday.from && d <= cfg.sameday.to);
}

const ym = (y, m) => { // m: 1..12, aceita estouro (13 = janeiro do ano seguinte)
  const d = new Date(Date.UTC(y, m - 1, 1));
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
};

/**
 * Primeiro pagamento de quem assina hoje.
 * Retorna null se hoje é o próprio dia do vencimento (mês cheio, sem ajuste). Senão:
 *   { cents, month, days, part_cents, merged, next_due }
 *   - cents: quanto pagar agora · part_cents: só a parte proporcional
 *   - month: mês (AAAA-MM) que este pagamento quita · merged: inclui o mês seguinte inteiro
 *   - next_due: data (AAAA-MM-DD) da próxima mensalidade cheia
 */
export function firstCharge(todayISO, dueDay, monthlyCents) {
  const [y, m, d] = String(todayISO).slice(0, 10).split('-').map(Number);
  const monthly = Math.max(0, Math.round(Number(monthlyCents) || 0));
  if (!y || !monthly) return null;
  const iso = (yy, mm) => dueDate(ym(yy, mm), dueDay); // em mês curto, cai no último dia
  const dueThis = Number(iso(y, m).slice(8, 10));
  if (d === dueThis) return null; // hoje é o vencimento: mês cheio
  const before = d < dueThis; // o vencimento deste mês ainda não chegou
  const dueISO = before ? iso(y, m) : iso(y, m + 1);
  const days = Math.round((Date.parse(dueISO) - Date.UTC(y, m - 1, d)) / 86_400_000);
  const part = Math.round((monthly * Math.min(days, 30)) / 30);
  if (before) {
    if (d <= FULL_PRICE_DAYS && days > MERGE_DAYS) {
      // começo do mês (dia 1 a 3): mensalidade cheia, cobrindo até o vencimento deste mês (contabilidade igual ao proporcional)
      return { cents: monthly, month: ym(y, m - 1), days, part_cents: monthly, merged: false, full: true, next_due: dueISO };
    }
    if (days <= MERGE_DAYS) {
      // vencimento logo ali: paga os dias que faltam + o mês que começa nele (o pagamento quita o mês atual)
      return { cents: part + monthly, month: ym(y, m), days, part_cents: part, merged: true, next_due: iso(y, m + 1) };
    }
    // paga só os dias até o vencimento deste mês; nele vence a 1ª mensalidade cheia.
    // Na contabilidade, este pagamento quita o ciclo anterior (mês passado), para o mês atual continuar em aberto.
    return { cents: part, month: ym(y, m - 1), days, part_cents: part, merged: false, next_due: dueISO };
  }
  if (days <= MERGE_DAYS) {
    // fim do mês, vencimento logo no começo do próximo: proporcional + o mês seguinte (o pagamento quita o mês seguinte)
    return { cents: part + monthly, month: ym(y, m + 1), days, part_cents: part, merged: true, next_due: iso(y, m + 2) };
  }
  return { cents: part, month: ym(y, m), days, part_cents: part, merged: false, next_due: dueISO };
}

/**
 * Condições do 1º pagamento de quem paga HOJE (cliente novo, ainda sem nenhum pagamento):
 *   { due_day, same_day, charge, month, cents, next_due }
 *   - due_day: dia do vencimento que passa a valer · same_day: hoje está na faixa "vence no dia em que pagou"
 *   - charge: resultado de firstCharge (proporcional, cheio do dia 1 ao 3...) ou null quando é mês cheio sem ajuste
 *   - month: mês (AAAA-MM) que o pagamento quita · cents: quanto pagar agora · next_due: próxima mensalidade cheia
 * currentDueDay: dia que a assinatura já tem; só é usado se o vencimento fixo foi desligado depois do cadastro.
 */
export function firstTerms(todayISO, cfg, monthlyCents, currentDueDay) {
  const today = String(todayISO).slice(0, 10);
  const month = today.slice(0, 7);
  const monthly = Math.max(0, Math.round(Number(monthlyCents) || 0));
  const sameDay = sameDayToday(today, cfg);
  const dueDay = sameDay ? Number(today.slice(8, 10)) : cfg.on ? cfg.day : (Number(currentDueDay) || cfg.day);
  const f = firstCharge(today, dueDay, monthly); // na faixa, hoje É o vencimento: null (mês cheio, sem ajuste)
  return {
    due_day: dueDay, same_day: sameDay, charge: f,
    month: f ? f.month : month, cents: f ? f.cents : monthly,
    next_due: f ? f.next_due : dueDate(shiftMonth(month, 1), dueDay),
  };
}

// ------------------------------------------------------------------ qual mês está em cobrança

/** Soma/subtrai meses de um AAAA-MM. */
export function shiftMonth(month, n) {
  const [y, m] = String(month).split('-').map(Number);
  return ym(y, m + n);
}

// Mensalidade do mês passado vencida há poucos dias e não paga (vencimento no fim do mês: o dia seguinte já é outro mês):
// durante este prazo ela continua sendo "a mensalidade em cobrança". Depois dele, o que se cobra é o mês atual.
export const LATE_GRACE_DAYS = 15;

/**
 * Mês em cobrança hoje para um assinante.
 *   sub: { start_date, due_day, first_month, first_cents } · price: mensalidade cheia (centavos)
 *   paid: { this, prev, first } = total já pago no mês atual, no mês passado e no mês do 1º pagamento
 * Retorna { month, due, paid, settled, next } — next = mês a cobrar agora (o próprio, ou o seguinte se já está quitado).
 */
export function currentCycle(todayISO, sub, price, paid = {}) {
  const today = String(todayISO).slice(0, 10);
  const now = today.slice(0, 7);
  const prev = shiftMonth(now, -1);
  const num = (v) => Number(v) || 0;
  let month = now;
  let got = num(paid.this);
  if (sub.first_month && sub.first_month > now) {
    // pro rata no fim do mês: o 1º pagamento quita o mês seguinte; nada é devido antes dele
    month = sub.first_month;
    got = num(paid.first);
  } else {
    // o mês passado está coberto pelo 1º pagamento? (com pro rata vale o mês que ele quitou; sem, o mês da adesão)
    const covered = sub.first_month ? sub.first_month >= prev : String(sub.start_date).slice(0, 7) >= prev;
    if (!covered && num(paid.prev) < price && num(paid.this) < price) {
      const late = Math.round((Date.parse(today) - Date.parse(dueDate(prev, sub.due_day))) / 86_400_000);
      if (late >= 0 && late <= LATE_GRACE_DAYS) { month = prev; got = num(paid.prev); }
    }
  }
  const due = month === sub.first_month && sub.first_cents != null ? Number(sub.first_cents) : price;
  const settled = got >= due;
  return { month, due, paid: got, settled, next: settled ? shiftMonth(month, 1) : month };
}

// ------------------------------------------------------------------ janela de vendas
//
// Assinaturas NOVAS só abrem do dia de abertura (padrão: 1) até o dia de fechamento (padrão: 15), todo mês.
// Fora desses dias ninguém novo assina nem faz o 1º pagamento, para não entrar cliente pagando poucos dias perto do vencimento.
// Quem já pagou alguma vez (assinante, pausado, cancelado que volta) não é afetado.
// Configuração (tabela settings): sales_window_on = on|off (padrão: on) · sales_open_day = 1..28 (padrão: 1)
// · sales_close_day = 1..28 (padrão: 15)
export const SALES_OPEN_DEFAULT = 1;
export const SALES_CLOSE_DEFAULT = 15;

const MONTHS_PT = ['janeiro', 'fevereiro', 'março', 'abril', 'maio', 'junho', 'julho', 'agosto', 'setembro', 'outubro', 'novembro', 'dezembro'];
const dayNum = day28;

/** Situação da janela hoje, a partir dos valores salvos: { on, open_day, close_day, open, opens_on (AAAA-MM-DD), opens_label } */
export function salesWindow(todayISO, settings = {}) {
  const on = !isOff(settings.sales_window_on);
  const close = dayNum(settings.sales_close_day, SALES_CLOSE_DEFAULT);
  const first = Math.min(dayNum(settings.sales_open_day, SALES_OPEN_DEFAULT), close); // abertura depois do fechamento: abre no próprio dia de fechamento
  const [y, m, d] = String(todayISO).slice(0, 10).split('-').map(Number);
  const open = !on || (d >= first && d <= close);
  const next = ym(y, open || d < first ? m : m + 1); // mês em que (re)abre: este, se a abertura ainda vai chegar
  const opens_on = `${next}-${String(first).padStart(2, '0')}`;
  return { on, open_day: first, close_day: close, open, opens_on,
    opens_label: `${first === 1 ? '1º' : first} de ${MONTHS_PT[Number(next.slice(5, 7)) - 1]}` };
}

export async function salesWindowToday(todayISO) {
  const keys = ['sales_window_on', 'sales_open_day', 'sales_close_day'];
  const rows = await all(`SELECT key, value FROM settings WHERE key IN (${keys.map(() => '?').join(', ')})`, keys);
  return salesWindow(todayISO, Object.fromEntries(rows.map((r) => [r.key, r.value])));
}

export const salesClosedMessage = (w) => `As inscrições estão fechadas no momento (abertas do dia ${w.open_day} ao dia ${w.close_day} de cada mês). Elas abrem em ${w.opens_label}.`;

// ------------------------------------------------------------------ predefinição de dez/2026
//
// Regra ditada pelo Leonardo (04/12/2026): do dia 1 ao dia 3 o cliente novo vence no dia 30; do dia 4 ao dia 15 vence
// no dia em que pagou; depois do dia 15 não entra cliente novo.
// Ao iniciar, o servidor grava essa regra no painel UMA vez por versão (a chave rules_preset guarda a versão já
// aplicada). Depois disso vale o que for salvo no painel.
//   1ª versão: só passava o fechamento das inscrições do dia 10 para o dia 15.
//   2ª versão (esta): grava a regra inteira, porque os campos foram salvos trocados no painel (faixa "1 a 3" e
//   inscrições abrindo no dia 4), o que deixava o dia 1 ao 3 fechado e o dia 4 ao 15 no proporcional.
export const RULES_PRESET = '2026-12-04b-regra-inteira';
export const RULES_PRESET_VALUES = {
  prorata_on: 'on', prorata_day: String(PRORATA_DEFAULT_DAY),
  sameday_on: 'on', sameday_from: String(SAMEDAY_FROM_DEFAULT), sameday_to: String(SAMEDAY_TO_DEFAULT),
  sales_window_on: 'on', sales_open_day: String(SALES_OPEN_DEFAULT), sales_close_day: String(SALES_CLOSE_DEFAULT),
};

/** Devolve { applied, changed }: applied = rodou agora (1ª vez desta versão) · changed = chaves que mudaram de valor. */
export async function presetSameDayRules() {
  const entries = Object.entries(RULES_PRESET_VALUES);
  // um comando só (o marcador e as mudanças entram juntos ou não entram)
  const r = await run(`
    WITH mark AS (
      INSERT INTO settings (key, value) VALUES ('rules_preset', ?::text)
      ON CONFLICT (key) DO UPDATE SET value = excluded.value WHERE settings.value IS DISTINCT FROM excluded.value
      RETURNING key
    ), upd AS (
      INSERT INTO settings (key, value)
      SELECT w.key, w.value FROM (VALUES ${entries.map(() => '(?::text, ?::text)').join(', ')}) AS w(key, value), mark
      ON CONFLICT (key) DO UPDATE SET value = excluded.value WHERE settings.value IS DISTINCT FROM excluded.value
      RETURNING key
    )
    SELECT (SELECT count(*) FROM mark) AS marked, (SELECT string_agg(key, ',' ORDER BY key) FROM upd) AS changed`,
  [RULES_PRESET, ...entries.flat()]);
  const row = r.rows[0] || {};
  return { applied: Number(row.marked) > 0, changed: row.changed ? String(row.changed).split(',') : [] };
}
