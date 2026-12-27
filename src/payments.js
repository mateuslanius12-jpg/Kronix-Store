'use strict';
const crypto = require('node:crypto');
const API = 'https://api.mercadopago.com';

// "25", "25,5", "1.234,56" -> centavos; inválido -> null
function parseValor(texto) {
  const t = String(texto).trim().replace(/^R\$\s*/, '');
  if (!/^(\d{1,3}(\.\d{3})+|\d+)(,\d{1,2})?$/.test(t)) return null;
  const c = Math.round(Number(t.replace(/\./g, '').replace(',', '.')) * 100);
  return c > 0 && c <= 10_000_000 ? c : null;
}
const reais = (c) => (c / 100).toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' });

function assinaturaValida({ assinatura, requestId, dataId, segredo }) {
  if (!assinatura || !segredo) return false;
  const p = Object.fromEntries(assinatura.split(',').map((x) => x.trim().split('=')));
  if (!p.ts || !/^[0-9a-f]{64}$/i.test(p.v1 || '')) return false;
  let manifesto = '';
  if (dataId) manifesto += `id:${String(dataId).toLowerCase()};`;
  if (requestId) manifesto += `request-id:${requestId};`;
  manifesto += `ts:${p.ts};`;
  const esperado = crypto.createHmac('sha256', segredo).update(manifesto).digest();
  return crypto.timingSafeEqual(esperado, Buffer.from(p.v1, 'hex'));
}

function criarCliente({ token, fetchImpl = fetch }) {
  async function chamar(caminho, opcoes = {}) {
    const r = await fetchImpl(API + caminho, {
      ...opcoes,
      signal: AbortSignal.timeout(10_000),
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', ...opcoes.headers },
    });
    if (!r.ok) throw Object.assign(new Error(`Mercado Pago HTTP ${r.status}`), { status: r.status });
    return r.json();
  }
  return {
    criarPreferencia: (pedido) => chamar('/checkout/preferences', {
      method: 'POST',
      body: JSON.stringify({
        items: [{ title: pedido.produto.slice(0, 250), quantity: 1, currency_id: 'BRL', unit_price: pedido.valor_centavos / 100 }],
        external_reference: pedido.id,
      }),
    }),
    buscarPagamento: (id) => chamar(`/v1/payments/${encodeURIComponent(id)}`),
    buscarPorPedido: async (ref) =>
      (await chamar(`/v1/payments/search?external_reference=${encodeURIComponent(ref)}`)).results || [],
  };
}

// Recebe SOMENTE dados consultados na API do Mercado Pago (nunca o corpo do webhook).
async function processarPagamento(store, pg) {
  const ref = pg.external_reference;
  if (!ref) return 'ignorado';
  return store.tx(async (t) => {
    const pedido = await t.travarPedido(ref);
    if (!pedido) return 'ignorado';
    const id = String(pg.id);
    const centavos = Math.round(Number(pg.transaction_amount) * 100);
    const anterior = await t.pagamento(id);
    if (anterior && anterior.status === pg.status) return 'repetido';
    await t.salvarPagamento({ id, pedido_id: pedido.id, status: pg.status, valor_centavos: centavos, aprovado_em: pg.date_approved || null });
    const evento = async (tipo) => { await t.evento(pedido.id, tipo, `Transação ${id} · ${reais(centavos)} · ${pg.status}`); return tipo; };

    if (pg.status === 'approved') {
      if (pg.currency_id !== 'BRL' || centavos !== pedido.valor_centavos) {
        if (pedido.status !== 'PAGO') await t.status(pedido.id, 'REVISAO');
        return evento('VALOR_DIVERGENTE');
      }
      if (pedido.status === 'PAGO') {
        return pedido.pagamento_id === id ? 'repetido' : evento('PAGAMENTO_DUPLICADO');
      }
      if (pedido.status === 'CANCELADO') {
        await t.status(pedido.id, 'REVISAO');
        return evento('PAGO_APOS_CANCELAMENTO');
      }
      await t.status(pedido.id, 'PAGO', id);
      return evento('PAGO');
    }
    if (['refunded', 'charged_back', 'in_mediation'].includes(pg.status) && pedido.pagamento_id === id) {
      await t.status(pedido.id, 'REVISAO');
      return evento('ESTORNO_OU_CONTESTACAO');
    }
    await t.evento(pedido.id, 'STATUS', `Transação ${id}: ${pg.status}`, false);
    return 'registrado';
  });
}

module.exports = { parseValor, reais, assinaturaValida, criarCliente, processarPagamento };
