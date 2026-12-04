const $ = (s) => document.querySelector(s);
const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const digits = (v) => String(v || '').replace(/\D/g, '');

function waLink(number, text) {
  let n = digits(number);
  if (!n) return '';
  if (n.length <= 11) n = `55${n}`; // sem DDI: assume Brasil
  return `https://wa.me/${n}?text=${encodeURIComponent(text)}`;
}

const CHECK = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="m5 12 5 5 9-10"/></svg>';

/** Selo de vagas: só aparece quando o plano tem limite de licenças. */
function spots(p) {
  if (p.sold_out) return '<p class="spots out">Esgotado: todas as vagas foram preenchidas</p>';
  if (p.licenses_left == null) return '';
  const n = p.licenses_left;
  return `<p class="spots">${n === 1 ? 'Resta só 1 vaga' : `Restam ${n} vagas`}</p>`;
}

/** Resposta de "Quando vence a mensalidade?" com o vencimento fixo ligado, conforme as regras salvas no painel. */
function dueAnswer(s) {
  const off = (v) => /^(off|0|false|nao|não)$/i.test(String(v || 'on').trim());
  const num = (v, def, max = 28, min = 1) => { const n = Number(v); return Number.isInteger(n) && n >= min && n <= max ? n : def; };
  const day = num(s.prorata_day, 30, 30);
  const feb = day > 28 ? ' (em fevereiro, no último dia do mês)' : '';
  const tail = ' Avisamos você pelo WhatsApp antes do vencimento.';
  const prorated = `o primeiro pagamento é só dos dias até o próximo dia ${day} (valor proporcional) e, a partir daí, a mensalidade cheia todo dia ${day}${feb}`;
  if (off(s.sameday_on)) {
    return `Todo dia ${day}. Quem assina do dia 1 ao dia 3 paga a mensalidade cheia; nos outros dias, ${prorated}.${tail}`;
  }
  // "vence no dia em que pagou": do dia 4 ao dia 15 (padrão), mensalidade cheia e o dia do pagamento vira o vencimento
  // (a faixa nunca pega os dias 1 a 3: valor salvo fora de 4..28 não vale no servidor, e aqui também não)
  const to = num(s.sameday_to, 15, 28, 4);
  const from = Math.min(num(s.sameday_from, 4, 28, 4), to);
  // dias em que cliente novo consegue assinar (janela de vendas): o texto só fala deles
  const winOff = off(s.sales_window_on);
  const lastOpen = winOff ? 31 : num(s.sales_close_day, 15);
  const firstOpen = winOff ? 1 : Math.min(num(s.sales_open_day, 1), lastOpen);
  const range = (a, b) => (a === b ? `No dia ${a}` : `Do dia ${a} ao dia ${b}`);
  const lastEarly = Math.min(3, lastOpen);
  const early = firstOpen > lastEarly ? '' : ` ${range(firstOpen, lastEarly)}: você paga a mensalidade cheia e ela vence todo dia ${day}${feb}.`;
  const shownFrom = Math.max(from, firstOpen);
  const shownTo = Math.min(to, lastOpen);
  if (shownTo < shownFrom) return `Todo dia ${day}. Quem assina do dia 1 ao dia 3 paga a mensalidade cheia; nos outros dias, ${prorated}.${tail}`;
  const ex = Math.min(shownTo, Math.max(shownFrom, 8));
  const sameDay = ` ${range(shownFrom, shownTo)}: você paga a mensalidade cheia e ela passa a vencer todo mês no dia em que você pagou (pagou dia ${ex}, vence todo dia ${ex}).`;
  // sobram dias de inscrição fora das duas faixas? (janela desligada, fechamento depois da faixa ou faixa começando depois do dia 4)
  const others = (from > 4 && firstOpen < from && lastOpen > 3) || lastOpen > to ? ` Nos outros dias, ${prorated}.` : '';
  return `Depende do dia do seu primeiro pagamento.${early}${sameDay}${others}${tail}`;
}

let lastPlans = '';

function renderPlans(plans, sales = { open: true }) {
  const key = JSON.stringify([plans, sales]);
  if (key === lastPlans) return; // nada mudou: não redesenha
  lastPlans = key;
  const box = $('#plans');
  if (!plans.length) {
    box.innerHTML = '<p class="empty">Nenhum plano disponível no momento. Volte em breve.</p>';
    return;
  }
  box.classList.toggle('single', plans.length === 1);
  const notice = $('#sales-closed');
  notice.innerHTML = sales.open ? '' : `${esc(sales.message)} <a href="/espera">Entre na lista de espera</a> para ser avisado(a) primeiro.`;
  notice.classList.toggle('hidden', sales.open);
  box.innerHTML = plans.map((p) => {
    const [reais, cents] = (p.price_cents / 100).toFixed(2).split('.');
    const features = String(p.features || '').split('\n').map((f) => f.trim()).filter(Boolean);
    return `
      <article class="plan ${p.featured ? 'featured' : ''} ${p.sold_out ? 'sold-out' : ''}">
        ${p.featured ? '<span class="ribbon">Recomendado</span>' : ''}
        <h3>${esc(p.name)}</h3>
        ${p.description ? `<p class="plan-desc">${esc(p.description)}</p>` : ''}
        <div class="price">
          <span class="cur">R$</span><span class="int">${Number(reais).toLocaleString('pt-BR')}</span><span class="dec">,${cents}</span><span class="per">/mês${p.max_seats > 1 ? " por vaga" : ""}</span>
        </div>
        ${spots(p)}
        ${p.max_seats > 1 ? `<p class="plan-desc">Compre de 1 a ${p.max_seats} vagas (um acesso por vaga).</p>` : ""}
        ${features.length ? `<ul class="features">${features.map((f) => `<li>${CHECK}<span>${esc(f)}</span></li>`).join('')}</ul>` : '<div class="spacer"></div>'}
        ${p.sold_out
    ? '<button class="btn btn-outline btn-lg btn-block" disabled>Esgotado</button>'
    : !sales.open ? `<button class="btn btn-outline btn-lg btn-block" disabled>Abre em ${esc(sales.opens_label)}</button>`
    : `<a class="btn ${p.featured ? 'btn-primary' : 'btn-outline'} btn-lg btn-block" href="/conta?plano=${p.id}">Assinar ${esc(p.name)}</a>`}
      </article>`;
  }).join('');
}

function applySettings(settings) {
  const brand = settings.brand_name?.trim();
  if (brand && brand !== 'Control Claude') {
    $('#brand').textContent = brand;
    $('#footer-brand').textContent = brand;
    document.title = `${brand} · Assine agora`;
  }
  if (settings.headline) $('#headline').textContent = settings.headline;
  if (settings.subheadline) $('#subheadline').textContent = settings.subheadline;
  // vencimento no mesmo dia para todos (1º pagamento proporcional)
  if (!/^(off|0|false)$/i.test(settings.prorata_on || 'on') && $('#faq-due')) $('#faq-due').textContent = dueAnswer(settings);
  const wa = waLink(settings.whatsapp, 'Olá! Tenho uma dúvida sobre os planos.');
  if (wa) {
    $('#wa-float').href = wa;
    $('#wa-float').classList.remove('hidden');
  }
}

$('#year').textContent = new Date().getFullYear();

// Fuso de onde o cliente está: as inscrições abrem e fecham na meia-noite DELE (servidor só aceita fusos do Brasil)
let zone = '';
try { zone = Intl.DateTimeFormat().resolvedOptions().timeZone || ''; } catch { /* navegador antigo: horário do negócio */ }
const loadInfo = () => fetch('/api/public/info', { cache: 'no-store', headers: zone ? { 'X-Time-Zone': zone } : undefined })
  .then((r) => (r.ok ? r.json() : Promise.reject()))
  .then((data) => {
    applySettings(data.settings);
    renderPlans(data.plans, data.sales);
  });

loadInfo().catch(() => {
  $('#plans').innerHTML = '<p class="empty">Não foi possível carregar os planos. Atualize a página.</p>';
});

// O que for mudado no painel (preço, limite de licenças, esgotado) aparece aqui sem recarregar a página
setInterval(() => { if (!document.hidden) loadInfo().catch(() => {}); }, 30_000);
document.addEventListener('visibilitychange', () => { if (!document.hidden) loadInfo().catch(() => {}); });

// Se já estiver logado, troca "Entrar" por "Minha conta"
fetch('/api/member/me', { credentials: 'same-origin' })
  .then((r) => {
    if (!r.ok) return;
    document.querySelectorAll('a[href="/conta"]').forEach((a) => { if (a.textContent.trim() === 'Entrar') a.textContent = 'Minha conta'; });
  })
  .catch(() => {});
