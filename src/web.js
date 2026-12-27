'use strict';
const http = require('node:http');
const { assinaturaValida, processarPagamento } = require('./payments');

function criarServidor({ store, mp, segredo }) {
  return http.createServer(async (req, res) => {
    const responder = (codigo, texto) => { res.writeHead(codigo).end(texto); };
    try {
      const url = new URL(req.url, 'http://localhost');
      if (url.pathname === '/' && ['GET', 'HEAD'].includes(req.method)) return responder(200, 'ok');
      if (url.pathname !== '/webhooks/mercadopago' || req.method !== 'POST') return responder(404, 'nao encontrado');
      if (!mp) return responder(503, 'pagamentos desativados');
      req.resume(); // o corpo não é usado: o status real vem da API
      const dataId = url.searchParams.get('data.id');
      const ok = assinaturaValida({
        assinatura: req.headers['x-signature'], requestId: req.headers['x-request-id'], dataId, segredo,
      });
      if (!ok) return responder(401, 'assinatura invalida');
      if (url.searchParams.get('type') !== 'payment' || !/^\d+$/.test(dataId || '')) return responder(200, 'ignorado');
      let pagamento;
      try {
        pagamento = await mp.buscarPagamento(dataId);
      } catch (e) {
        if (e.status === 404) return responder(200, 'inexistente');
        throw e;
      }
      await processarPagamento(store, pagamento);
      responder(200, 'ok');
    } catch (e) {
      console.error('Webhook:', e.message);
      responder(500, 'erro'); // o Mercado Pago tenta de novo
    }
  });
}

// Auto-ping: gera tráfego de entrada para o Render não suspender o serviço.
function autoPing(base) {
  if (!base) return;
  setInterval(() => {
    fetch(base, { signal: AbortSignal.timeout(10_000) }).catch((e) => console.error('Auto-ping:', e.message));
  }, 10 * 60_000);
}
module.exports = { criarServidor, autoPing };
