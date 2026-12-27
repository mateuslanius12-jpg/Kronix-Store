'use strict';
const { Pool } = require('pg');

function criarStore(url, ssl) {
  const pool = new Pool({ connectionString: url, ssl: ssl ? { rejectUnauthorized: true } : false });
  pool.on('error', (e) => console.error('Banco:', e.message));
  const um = async (c, sql, p) => (await c.query(sql, p)).rows[0];
  const inserirEvento = (c, pedido, tipo, detalhe, avisar = true) =>
    c.query('INSERT INTO eventos (pedido_id, tipo, detalhe, avisado) VALUES ($1,$2,$3,$4)', [pedido, tipo, detalhe, !avisar]);

  return {
    async iniciar() {
      await pool.query(`
        CREATE TABLE IF NOT EXISTS config (guild_id TEXT PRIMARY KEY, dados JSONB NOT NULL);
        CREATE TABLE IF NOT EXISTS pedidos (
          id TEXT PRIMARY KEY, guild_id TEXT NOT NULL, canal_id TEXT, cliente_id TEXT NOT NULL,
          produto TEXT NOT NULL, detalhes TEXT, valor_centavos INTEGER, status TEXT NOT NULL DEFAULT 'ABERTO',
          responsavel_id TEXT, link TEXT, pagamento_id TEXT, fechado BOOLEAN NOT NULL DEFAULT FALSE,
          criado_em TIMESTAMPTZ NOT NULL DEFAULT now());
        CREATE TABLE IF NOT EXISTS pagamentos (
          id TEXT PRIMARY KEY, pedido_id TEXT NOT NULL REFERENCES pedidos(id), status TEXT NOT NULL,
          valor_centavos INTEGER NOT NULL, aprovado_em TIMESTAMPTZ, atualizado_em TIMESTAMPTZ NOT NULL DEFAULT now());
        CREATE TABLE IF NOT EXISTS eventos (
          id SERIAL PRIMARY KEY, pedido_id TEXT NOT NULL, tipo TEXT NOT NULL, detalhe TEXT,
          avisado BOOLEAN NOT NULL DEFAULT FALSE, criado_em TIMESTAMPTZ NOT NULL DEFAULT now());`);
    },
    async config(guild) {
      const r = await um(pool, 'SELECT dados FROM config WHERE guild_id=$1', [guild]);
      return { atender: [], assumir: [], fechar: [], categoria: null, logs: null, ...r?.dados };
    },
    salvarConfig: (guild, dados) => pool.query(
      'INSERT INTO config VALUES ($1,$2) ON CONFLICT (guild_id) DO UPDATE SET dados=$2', [guild, dados]),
    criarPedido: (p) => pool.query(
      'INSERT INTO pedidos (id, guild_id, cliente_id, produto, detalhes) VALUES ($1,$2,$3,$4,$5)',
      [p.id, p.guild_id, p.cliente_id, p.produto, p.detalhes]),
    pedido: (id) => um(pool, 'SELECT * FROM pedidos WHERE id=$1', [id]),
    aberto: (guild, cliente) => um(pool,
      'SELECT * FROM pedidos WHERE guild_id=$1 AND cliente_id=$2 AND NOT fechado', [guild, cliente]),
    porCanal: (canal) => um(pool, 'SELECT * FROM pedidos WHERE canal_id=$1 AND NOT fechado', [canal]),
    pendentes: async () => (await pool.query(
      `SELECT * FROM pedidos WHERE status='AGUARDANDO' AND criado_em > now() - interval '30 days'`)).rows,
    // nomes de coluna vêm só do código, nunca de usuários
    atualizar(id, campos) {
      const k = Object.keys(campos);
      return pool.query(`UPDATE pedidos SET ${k.map((c, i) => `${c}=$${i + 2}`)} WHERE id=$1`, [id, ...Object.values(campos)]);
    },
    evento: (pedido, tipo, detalhe, avisar) => inserirEvento(pool, pedido, tipo, detalhe, avisar),
    avisosPendentes: async () => (await pool.query(
      'SELECT e.*, p.canal_id, p.guild_id FROM eventos e JOIN pedidos p ON p.id=e.pedido_id WHERE NOT avisado ORDER BY e.id LIMIT 20')).rows,
    marcarAvisado: (id) => pool.query('UPDATE eventos SET avisado=TRUE WHERE id=$1', [id]),
    async tx(fn) {
      const c = await pool.connect();
      try {
        await c.query('BEGIN');
        const r = await fn({
          travarPedido: (id) => um(c, 'SELECT * FROM pedidos WHERE id=$1 FOR UPDATE', [id]),
          pagamento: (id) => um(c, 'SELECT * FROM pagamentos WHERE id=$1', [id]),
          salvarPagamento: (p) => c.query(
            `INSERT INTO pagamentos (id,pedido_id,status,valor_centavos,aprovado_em) VALUES ($1,$2,$3,$4,$5)
             ON CONFLICT (id) DO UPDATE SET status=$3, atualizado_em=now()`,
            [p.id, p.pedido_id, p.status, p.valor_centavos, p.aprovado_em]),
          status: (id, s, pagamento) => c.query(
            'UPDATE pedidos SET status=$2, pagamento_id=COALESCE($3,pagamento_id) WHERE id=$1', [id, s, pagamento || null]),
          evento: (...a) => inserirEvento(c, ...a),
        });
        await c.query('COMMIT');
        return r;
      } catch (e) {
        await c.query('ROLLBACK').catch(() => {});
        throw e;
      } finally {
        c.release();
      }
    },
  };
}
module.exports = { criarStore };
