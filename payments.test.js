'use strict';
const test = require('node:test');
const assert = require('node:assert');
const crypto = require('node:crypto');
const pay = require('../src/payments');
const { criarServidor } = require('../src/web');

function memoria(status = 'AGUARDANDO') {
  const pedido = { id: 'KX-1', valor_centavos: 4990, status, pagamento_id: null };
  const pags = new Map(), eventos = [];
  const t = {
    travarPedido: async (id) => (id === pedido.id ? pedido : undefined),
    pagamento: async (id) => pags.get(id),
    salvarPagamento: async (p) => pags.set(p.id, { ...p }),
    status: async (_, s, pg) => { pedido.status = s; if (pg) pedido.pagamento_id = pg; },
    evento: async (_, tipo, __, avisar = true) => { if (avisar) eventos.push(tipo); },
  };
  return { pedido, eventos, tx: (fn) => fn(t) };
}
const pg = (x) => ({ id: 1, status: 'approved', transaction_amount: 49.9, currency_id: 'BRL', external_reference: 'KX-1', ...x });

test('valores', () => {
  assert.equal(pay.parseValor('1.234,56'), 123456);
  assert.equal(pay.parseValor('49,9'), 4990);
  for (const v of ['0', '-1', '49.90', 'abc', '']) assert.equal(pay.parseValor(v), null);
});
test('aprova uma vez só e detecta duplicado', async () => {
  const s = memoria();
  assert.equal(await pay.processarPagamento(s, pg()), 'PAGO');
  assert.equal(await pay.processarPagamento(s, pg()), 'repetido');
  assert.equal(await pay.processarPagamento(s, pg({ id: 2 })), 'PAGAMENTO_DUPLICADO');
  assert.deepEqual(s.eventos, ['PAGO', 'PAGAMENTO_DUPLICADO']);
});
test('pendente, valor errado, cancelado e estorno', async () => {
  let s = memoria();
  await pay.processarPagamento(s, pg({ status: 'pending' }));
  assert.equal(s.pedido.status, 'AGUARDANDO');
  assert.equal(await pay.processarPagamento(s, pg({ transaction_amount: 1 })), 'VALOR_DIVERGENTE');
  assert.equal(s.pedido.status, 'REVISAO');
  s = memoria('CANCELADO');
  assert.equal(await pay.processarPagamento(s, pg()), 'PAGO_APOS_CANCELAMENTO');
  s = memoria();
  await pay.processarPagamento(s, pg());
  assert.equal(await pay.processarPagamento(s, pg({ status: 'refunded' })), 'ESTORNO_OU_CONTESTACAO');
});
test('webhook: assinatura, consulta real e desativado', async () => {
  const s = memoria();
  const mp = { buscarPagamento: async () => pg() };
  const srv = criarServidor({ store: s, mp, segredo: 'segredo' }).listen(0);
  const off = criarServidor({ store: s, mp: null }).listen(0);
  const url = (x) => `http://127.0.0.1:${x.address().port}/webhooks/mercadopago?data.id=1&type=payment`;
  const v1 = crypto.createHmac('sha256', 'segredo').update('id:1;request-id:r;ts:9;').digest('hex');
  const post = (u, sig) => fetch(u, { method: 'POST', headers: { 'x-request-id': 'r', 'x-signature': sig } });
  try {
    assert.equal((await post(url(srv), `ts=9,v1=${'0'.repeat(64)}`)).status, 401);
    assert.equal(s.pedido.status, 'AGUARDANDO');
    assert.equal((await post(url(srv), `ts=9,v1=${v1}`)).status, 200);
    assert.equal(s.pedido.status, 'PAGO');
    assert.equal((await post(url(off), 'x')).status, 503);
  } finally { srv.close(); off.close(); }
});
