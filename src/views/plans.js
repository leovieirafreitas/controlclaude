import { api } from '../api.js';
import { $, brl, esc, badge, toast, bindDialogForm } from '../utils.js';

let plans = [];

async function loadSettings() {
  const s = await api.settings();
  const f = $('#form-settings');
  for (const [k, v] of Object.entries(s)) if (f[k]) f[k].value = v;
  // vencimento fixo (pro rata): sem nada salvo, vale ligado no dia 30
  if (!s.prorata_on) f.prorata_on.value = 'on';
  if (!s.prorata_day) f.prorata_day.value = 30;
  // cliente novo que paga do dia 4 ao dia 15: vence no dia em que pagou (sem nada salvo, vale ligado)
  // (a faixa nunca pega os dias 1 a 3: valor salvo fora de 4..28 não vale no servidor, então a tela mostra o padrão)
  const sameDay = (v) => { const n = Number(v); return Number.isInteger(n) && n >= 4 && n <= 28; };
  if (!s.sameday_on) f.sameday_on.value = 'on';
  if (!sameDay(s.sameday_from)) f.sameday_from.value = 4;
  if (!sameDay(s.sameday_to)) f.sameday_to.value = 15;
  // janela de vendas: sem nada salvo, vale ligada do dia 1 ao dia 15
  if (!s.sales_window_on) f.sales_window_on.value = 'on';
  if (!s.sales_open_day) f.sales_open_day.value = 1;
  if (!s.sales_close_day) f.sales_close_day.value = 15;
  renderRules();
}

/**
 * O que acontece com o cliente novo em cada dia do mês, com os valores que estão no formulário agora.
 * Faz a mesma conta do servidor (server/prorata.js: firstTerms, firstCharge e salesWindow), num mês de 30 dias.
 */
function rulesSummary(f) {
  const num = (el, def, max = 28, min = 1) => { const n = Number(el.value); return el.value.trim() !== '' && Number.isInteger(n) && n >= min && n <= max ? n : def; };
  const fixedOn = f.prorata_on.value !== 'off';
  const D = num(f.prorata_day, 30, 30);
  const sameOn = f.sameday_on.value !== 'off';
  const T = num(f.sameday_to, 15, 28, 4); // a faixa nunca pega os dias 1 a 3
  const F = Math.min(num(f.sameday_from, 4, 28, 4), T);
  const winOn = f.sales_window_on.value !== 'off';
  const C = num(f.sales_close_day, 15);
  const O = Math.min(num(f.sales_open_day, 1), C);
  const kind = (d) => {
    if (winOn && (d < O || d > C)) return 'closed';
    if (!fixedOn) return 'legacy';
    if (sameOn && d >= F && d <= T) return 'sameday';
    if (d === D) return 'full';
    const days = d < D ? D - d : (d === 31 ? 31 : 30) - d + D; // dias até o próximo vencimento
    if (d < D && d <= 3 && days > 7) return 'full';
    return days <= 7 ? 'merged' : 'prorata';
  };
  const text = {
    closed: 'inscrições fechadas (cliente novo não consegue assinar).',
    legacy: 'paga a mensalidade cheia e vence todo mês no dia em que assinou.',
    sameday: 'paga a mensalidade cheia e passa a vencer todo mês no dia em que pagou.',
    full: `paga a mensalidade cheia e vence todo dia ${D}.`,
    prorata: `paga só os dias que faltam até o dia ${D} (valor proporcional) e depois vence todo dia ${D}.`,
    merged: `paga os dias que faltam até o dia ${D} junto com a mensalidade seguinte e depois vence todo dia ${D}.`,
  };
  const groups = [];
  for (let d = 1; d <= 31; d++) {
    const k = kind(d);
    const last = groups[groups.length - 1];
    if (last && last.k === k) last.to = d;
    else groups.push({ k, from: d, to: d });
  }
  const label = (g) => (g.from === g.to ? `Dia ${g.from}` : g.to === 31 ? `Do dia ${g.from} ao fim do mês` : `Do dia ${g.from} ao dia ${g.to}`);
  // avisos: dias da regra (1 a 3 no dia fixo; faixa "vence no dia em que pagou") em que a janela deixa o cliente novo de fora
  const span = (a, b) => (a === b ? `no dia ${a}` : `do dia ${a} ao dia ${b}`);
  const warnings = [];
  if (winOn && fixedOn) {
    if (O > 1) warnings.push(`cliente novo não consegue assinar ${span(1, Math.min(O - 1, 3))}${O > 4 && sameOn && F < O ? ` nem ${span(F, Math.min(O - 1, T))}` : ''} (as inscrições só abrem no dia ${O}).`);
    if (C < 3 && O <= C) warnings.push(`cliente novo não consegue assinar ${span(C + 1, 3)} (as inscrições fecham no dia ${C}).`);
    if (sameOn && C < T) warnings.push(`cliente novo não consegue assinar ${span(Math.max(C + 1, F), T)} (as inscrições fecham no dia ${C}).`);
  }
  return { lines: groups.map((g) => `<strong>${label(g)}:</strong> ${text[g.k]}`), warnings };
}

function renderRules() {
  const f = $('#form-settings');
  const box = $('#rules-summary');
  if (!f || !box) return;
  const { lines, warnings } = rulesSummary(f);
  box.innerHTML = `<p class="pacing-example-title">Como fica para o cliente novo, com o que está preenchido agora</p>
    <ul>${lines.map((l) => `<li>${l}</li>`).join('')}</ul>
    ${warnings.map((w) => `<p class="rules-warn"><strong>Atenção:</strong> ${w}</p>`).join('')}
    <p class="muted small rules-foot">Só passa a valer depois de clicar em Salvar. Quem já é assinante não muda.</p>`;
}

function licenses(p) {
  if (p.max_licenses == null) return `${p.licenses_used} <span class="muted">/ sem limite</span>`;
  const full = p.licenses_used >= p.max_licenses;
  return `${p.licenses_used} / ${p.max_licenses}${full ? ' <span class="badge b-cancelado">Esgotado</span>' : ''}`;
}

export async function loadPlans() {
  loadSettings().catch(() => {});
  plans = await api.plans();
  $('#plan-rows').innerHTML = plans.map((p) => `
    <tr>
      <td><strong>${esc(p.name)}</strong>${p.featured ? ' <span class="badge b-aguardando">Recomendado</span>' : ''}</td>
      <td class="num">${brl(p.price_cents)}</td>
      <td class="muted">${esc(p.description)}</td>
      <td>${p.active_subscribers}</td>
      <td>${licenses(p)}</td>
      <td>${badge(p.active ? 'ativo' : 'inativo')}</td>
      <td>
        <button class="btn small" data-edit="${p.id}">Editar</button>
        <button class="btn small danger" data-del="${p.id}">Excluir</button>
      </td>
    </tr>`).join('')
    || '<tr><td colspan="7" class="empty">Nenhum plano.</td></tr>';
}

function openPlan(plan) {
  const f = $('#form-plan');
  f.reset();
  $('#plan-title').textContent = plan ? 'Editar plano' : 'Novo plano';
  f.id.value = plan?.id ?? '';
  f.name.value = plan?.name ?? '';
  f.price.value = plan ? (plan.price_cents / 100).toFixed(2) : '';
  f.description.value = plan?.description ?? '';
  f.active.value = !plan || plan.active ? '1' : '0';
  f.features.value = plan?.features ?? '';
  f.featured.checked = Boolean(plan?.featured);
  f.max_licenses.value = plan?.max_licenses ?? '';
  f.max_seats.value = plan?.max_seats ?? 1;
  $('#dlg-plan').showModal();
}

export function initPlans() {
  $('#new-plan').addEventListener('click', () => openPlan());

  $('#plan-rows').addEventListener('click', async (e) => {
    const { edit, del } = e.target.dataset;
    if (edit) openPlan(plans.find((p) => p.id === Number(edit)));
    if (del && confirm('Excluir este plano?')) {
      await api.deletePlan(del);
      toast('Plano excluído');
      loadPlans();
    }
  });

  // o resumo "Como fica para o cliente novo" acompanha o que está sendo digitado
  for (const ev of ['input', 'change']) $('#form-settings').addEventListener(ev, renderRules);

  $('#form-settings').addEventListener('submit', async (e) => {
    e.preventDefault();
    const f = e.target;
    if (Number(f.sales_open_day.value || 1) > Number(f.sales_close_day.value || 15)) {
      return toast('O dia de abertura das inscrições precisa ser antes (ou igual) ao dia de fechamento.');
    }
    if (Number(f.sameday_from.value || 4) > Number(f.sameday_to.value || 15)) {
      return toast('Em "vence no dia em que pagou", o primeiro dia precisa ser antes (ou igual) ao último.');
    }
    if (Number(f.sameday_from.value || 4) < 4) {
      return toast('"Vence no dia em que pagou" começa no dia 4 ou depois: do dia 1 ao dia 3 o cliente novo vence no dia fixo.');
    }
    const { warnings } = rulesSummary(f);
    if (warnings.length && !confirm(`Atenção: com esses valores, ${warnings.join(' E ')}\n\nSalvar assim mesmo?`)) return;
    try {
      await api.saveSettings(Object.fromEntries(new FormData(e.target)));
      toast('Página de vendas atualizada');
    } catch { /* erro já exibido */ }
  });

  bindDialogForm($('#form-plan'), async ({ id, ...body }) => {
    await api.savePlan(id, { ...body, active: body.active === '1', featured: body.featured === '1' });
    toast('Plano salvo');
    loadPlans();
  });
}
