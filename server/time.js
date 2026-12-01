// Data de "hoje" do sistema. O servidor roda em UTC (4 horas à frente de Manaus): sem isto, o dia virava às 20h
// de Manaus, e vencimento, janela de vendas e valor proporcional eram calculados como se já fosse o dia seguinte.
// Usa o mesmo fuso dos avisos do WhatsApp (NOTIFY_TIMEZONE).
//
// Nas páginas do cliente (vendas e Minha conta), "hoje" é o dia no fuso de onde o CLIENTE está: o navegador
// manda o fuso no cabeçalho X-Time-Zone. Assim as inscrições abrem à meia-noite de São Paulo para quem está
// em São Paulo e à meia-noite de Manaus para quem está em Manaus. Só vale fuso do Brasil (senão bastaria
// mudar o relógio do computador para outro país para comprar fora da janela). Painel e avisos: fuso do negócio.
import { AsyncLocalStorage } from 'node:async_hooks';

export const APP_TZ = process.env.NOTIFY_TIMEZONE || 'America/Manaus';

const BRAZIL_ZONES = new Set([
  'America/Noronha', 'Brazil/DeNoronha',
  'America/Sao_Paulo', 'Brazil/East', 'America/Bahia', 'America/Fortaleza', 'America/Recife', 'America/Maceio',
  'America/Belem', 'America/Araguaina', 'America/Santarem',
  'America/Manaus', 'Brazil/West', 'America/Cuiaba', 'America/Campo_Grande', 'America/Porto_Velho', 'America/Boa_Vista',
  'America/Rio_Branco', 'Brazil/Acre', 'America/Eirunepe',
]);

const clock = new AsyncLocalStorage();

/** Middleware das rotas do cliente: durante o pedido, todayISO() usa o fuso informado pelo navegador. */
export function customerClock(req, res, next) {
  const tz = String(req.get('x-time-zone') || '');
  if (!BRAZIL_ZONES.has(tz)) return next(); // sem fuso, fora do Brasil ou aviso do Mercado Pago: fuso do negócio
  clock.run({ tz }, next);
}

/** Hoje em AAAA-MM-DD no fuso do cliente (rotas do cliente) ou no fuso do negócio (painel e rotinas). */
export const todayISO = (now = new Date()) => now.toLocaleDateString('sv-SE', { timeZone: clock.getStore()?.tz || APP_TZ });
