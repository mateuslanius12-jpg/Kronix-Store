'use strict';
const {
  Client, GatewayIntentBits, Events, MessageFlags, ChannelType, PermissionFlagsBits: P,
  SlashCommandBuilder, EmbedBuilder, ActionRowBuilder, ButtonBuilder, ButtonStyle,
  ModalBuilder, TextInputBuilder, TextInputStyle, AttachmentBuilder,
} = require('discord.js');
const { criarStore } = require('./db');
const pay = require('./payments');
const { criarServidor, autoPing } = require('./web');

const env = process.env;
for (const k of ['DISCORD_TOKEN', 'GUILD_ID', 'DATABASE_URL']) {
  if (!env[k]) throw new Error(`Variável obrigatória ausente: ${k}`);
}
const mpAtivo = env.MP_ENABLED === 'true';
if (mpAtivo && !(env.MP_ACCESS_TOKEN && env.MP_WEBHOOK_SECRET)) {
  throw new Error('MP_ENABLED=true exige MP_ACCESS_TOKEN e MP_WEBHOOK_SECRET');
}
const mp = mpAtivo ? pay.criarCliente({ token: env.MP_ACCESS_TOKEN }) : null;
const store = criarStore(env.DATABASE_URL, env.DATABASE_SSL === 'true');
const client = new Client({
  intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildMessages, GatewayIntentBits.MessageContent],
});

const COR = 0x6c2bd9;
const embed = (titulo, texto) => new EmbedBuilder().setColor(COR).setTitle(titulo).setDescription(texto).setFooter({ text: 'Kronix Store' });
const privado = (content) => ({ content, flags: MessageFlags.Ephemeral });
const botao = (id, rotulo, estilo = ButtonStyle.Secondary) => new ButtonBuilder().setCustomId(id).setLabel(rotulo).setStyle(estilo);
const linha = (...c) => new ActionRowBuilder().addComponents(...c);
const campo = (id, rotulo, max, longo = false, obrigatorio = true) => linha(new TextInputBuilder()
  .setCustomId(id).setLabel(rotulo).setMaxLength(max).setRequired(obrigatorio)
  .setStyle(longo ? TextInputStyle.Paragraph : TextInputStyle.Short));

const ocupados = new Set(); // trava contra cliques simultâneos (uma única instância)
async function comTrava(chave, i, fn) {
  if (ocupados.has(chave)) return i.editReply('Já existe uma ação em andamento. Tente em instantes.');
  ocupados.add(chave);
  try { return await fn(); } finally { ocupados.delete(chave); }
}

const admin = (i) => i.memberPermissions.has(P.ManageGuild);
const pode = (i, cfg, acao) => admin(i) || cfg[acao].some((r) => i.member.roles.cache.has(r));

const comandos = [
  new SlashCommandBuilder().setName('painel').setDescription('Publica o painel de pedidos neste canal'),
  new SlashCommandBuilder().setName('embed').setDescription('Envia um embed como o bot')
    .addChannelOption((o) => o.setName('canal').setDescription('Canal de destino').addChannelTypes(ChannelType.GuildText).setRequired(true)),
  new SlashCommandBuilder().setName('config').setDescription('Configura o bot')
    .addSubcommand((s) => s.setName('permissao').setDescription('Libera ou remove um cargo')
      .addStringOption((o) => o.setName('acao').setDescription('Ação').setRequired(true)
        .addChoices(...['atender', 'assumir', 'fechar'].map((v) => ({ name: v, value: v }))))
      .addRoleOption((o) => o.setName('cargo').setDescription('Cargo').setRequired(true))
      .addBooleanOption((o) => o.setName('permitir').setDescription('True libera, False remove').setRequired(true)))
    .addSubcommand((s) => s.setName('canais').setDescription('Categoria dos tickets e canal de registros')
      .addChannelOption((o) => o.setName('categoria').setDescription('Categoria').addChannelTypes(ChannelType.GuildCategory).setRequired(true))
      .addChannelOption((o) => o.setName('registros').setDescription('Canal privado da equipe').addChannelTypes(ChannelType.GuildText).setRequired(true)))
    .addSubcommand((s) => s.setName('ver').setDescription('Mostra a configuração')),
].map((c) => c.setDefaultMemberPermissions(P.ManageGuild).toJSON())
  .concat(new SlashCommandBuilder().setName('pedido').setDescription('Confirma produto e valor (use no ticket)')
    .addStringOption((o) => o.setName('produto').setDescription('Produto').setMaxLength(200).setRequired(true))
    .addStringOption((o) => o.setName('valor').setDescription('Ex.: 49,90').setRequired(true)).toJSON());

async function comando(i) {
  const cfg = await store.config(i.guildId);
  if (i.commandName === 'pedido') {
    const p = await store.porCanal(i.channelId);
    if (!p) return i.reply(privado('Use este comando dentro de um ticket.'));
    if (i.user.id === p.cliente_id || !pode(i, cfg, 'assumir')) return i.reply(privado('Sem permissão.'));
    const valor = pay.parseValor(i.options.getString('valor'));
    if (!valor) return i.reply(privado('Valor inválido. Exemplo: 49,90'));
    if (p.link || p.status !== 'ABERTO') return i.reply(privado('O link já foi gerado; o valor não pode mais mudar. Para corrigir, feche e abra um novo pedido.'));
    const produto = i.options.getString('produto');
    await store.atualizar(p.id, { produto, valor_centavos: valor });
    await store.evento(p.id, 'VALOR', `${pay.reais(valor)} registrado por ${i.user.id}`, false);
    return i.reply({ embeds: [embed(`Pedido ${p.id}`, `**Produto:** ${produto}\n**Valor:** ${pay.reais(valor)}`)] });
  }
  if (!admin(i)) return i.reply(privado('Sem permissão.'));
  if (i.commandName === 'painel') {
    await i.channel.send({
      embeds: [embed('🛒 Kronix Store', 'Clique no botão para abrir um pedido. Um ticket privado será criado para você.')],
      components: [linha(botao('pedido', 'Fazer pedido', ButtonStyle.Primary))],
    });
    return i.reply(privado('Painel publicado.'));
  }
  if (i.commandName === 'embed') {
    return i.showModal(new ModalBuilder().setCustomId(`embed:${i.options.getChannel('canal').id}`).setTitle('Novo embed')
      .addComponents(campo('titulo', 'Título', 256), campo('texto', 'Texto', 4000, true), campo('imagem', 'URL da imagem (opcional)', 500, false, false)));
  }
  const sub = i.options.getSubcommand();
  if (sub === 'permissao') {
    const acao = i.options.getString('acao');
    const cargo = i.options.getRole('cargo');
    if (cargo.id === i.guildId || cargo.managed) return i.reply(privado('Escolha um cargo da equipe (não @everyone nem cargo de bot).'));
    const lista = new Set(cfg[acao]);
    if (i.options.getBoolean('permitir')) lista.add(cargo.id); else lista.delete(cargo.id);
    cfg[acao] = [...lista];
  } else if (sub === 'canais') {
    cfg.categoria = i.options.getChannel('categoria').id;
    cfg.logs = i.options.getChannel('registros').id;
  }
  if (sub !== 'ver') await store.salvarConfig(i.guildId, cfg);
  const cargos = (a) => cfg[a].map((r) => `<@&${r}>`).join(' ') || 'somente administradores';
  return i.reply({ flags: MessageFlags.Ephemeral, embeds: [embed('Configuração',
    `**Atender:** ${cargos('atender')}\n**Assumir:** ${cargos('assumir')}\n**Fechar:** ${cargos('fechar')}\n**Categoria:** ${cfg.categoria ? `<#${cfg.categoria}>` : '—'}\n**Registros:** ${cfg.logs ? `<#${cfg.logs}>` : '—'}`)] });
}

async function abrirPedido(i) {
  await i.deferReply({ flags: MessageFlags.Ephemeral });
  await comTrava(`abrir:${i.user.id}`, i, async () => {
    const cfg = await store.config(i.guildId);
    if (!cfg.categoria || !cfg.logs) return i.editReply('A loja ainda está sendo configurada.');
    const aberto = await store.aberto(i.guildId, i.user.id);
    if (aberto) {
      const existe = aberto.canal_id && await i.guild.channels.fetch(aberto.canal_id).catch((e) => { if (e.code === 10003) return null; throw e; });
      if (existe) return i.editReply(`Você já tem um ticket aberto: <#${aberto.canal_id}>`);
      await store.atualizar(aberto.id, { fechado: true });
    }
    const p = {
      id: `KX-${Date.now().toString(36).toUpperCase()}${i.id.slice(-3)}`, guild_id: i.guildId, cliente_id: i.user.id,
      produto: i.fields.getTextInputValue('produto'), detalhes: i.fields.getTextInputValue('detalhes'),
    };
    await store.criarPedido(p);
    const ver = [P.ViewChannel, P.SendMessages, P.ReadMessageHistory, P.AttachFiles, P.EmbedLinks];
    const equipe = [...new Set([...cfg.atender, ...cfg.assumir, ...cfg.fechar])].filter((r) => i.guild.roles.cache.has(r));
    let canal;
    try {
      canal = await i.guild.channels.create({
        name: p.id.toLowerCase(), parent: cfg.categoria, type: ChannelType.GuildText,
        permissionOverwrites: [
          { id: i.guildId, deny: [P.ViewChannel] },
          { id: client.user.id, allow: ver },
          { id: i.user.id, allow: ver },
          ...equipe.map((id) => ({ id, allow: ver })),
        ],
      });
      await store.atualizar(p.id, { canal_id: canal.id });
      await canal.send({
        content: `<@${i.user.id}>`, allowedMentions: { users: [i.user.id] },
        embeds: [embed(`Pedido ${p.id}`, `**Produto:** ${p.produto}\n**Detalhes:** ${p.detalhes || '—'}\n\nAguarde a equipe confirmar o valor. Comprovantes e prints **não** confirmam pagamento.`)],
        components: [
          linha(botao('assumir', 'Assumir', ButtonStyle.Success), botao('liberar', 'Liberar'), botao('fechar', 'Fechar', ButtonStyle.Danger)),
          linha(botao('cobrar', 'Gerar pagamento', ButtonStyle.Primary), botao('verificar', 'Verificar pagamento')),
        ],
      });
    } catch (e) {
      await store.atualizar(p.id, { fechado: true, status: 'CANCELADO' });
      if (canal) await canal.delete().catch(() => {});
      throw e;
    }
    await i.editReply(`Ticket criado: <#${canal.id}>`);
  });
}

async function transcricao(canal) {
  const todas = [];
  let before;
  while (todas.length < 2000) {
    const lote = await canal.messages.fetch({ limit: 100, before });
    todas.push(...lote.values());
    if (lote.size < 100) break;
    before = lote.last().id;
  }
  return todas.reverse().map((m) => `[${m.createdAt.toISOString()}] ${m.author.tag}: ${m.content} ${[...m.attachments.values()].map((a) => a.name).join(' ')}`).join('\n');
}

async function botaoTicket(i) {
  await i.deferReply({ flags: MessageFlags.Ephemeral });
  const id = i.customId;
  await comTrava(`canal:${i.channelId}`, i, async () => {
    const p = await store.porCanal(i.channelId);
    if (!p) return i.editReply('Ticket não encontrado.');
    const cfg = await store.config(i.guildId);
    const cliente = i.user.id === p.cliente_id;
    const fechar = id === 'fechar' || id === 'confirmar';
    // o cliente nunca fecha nem assume o próprio ticket, mesmo tendo cargo
    if (id !== 'verificar' && (cliente || !pode(i, cfg, fechar ? 'fechar' : 'assumir'))) return i.editReply('Você não tem permissão para isso.');
    if (id === 'verificar' && !cliente && !pode(i, cfg, 'atender')) return i.editReply('Você não tem permissão para isso.');

    if (id === 'assumir') {
      if (p.responsavel_id) return i.editReply(`Já assumido por <@${p.responsavel_id}>.`);
      await store.atualizar(p.id, { responsavel_id: i.user.id });
      await i.channel.send({ embeds: [embed('Atendimento assumido', `<@${i.user.id}> vai atender este pedido.`)] });
      return i.editReply('Você assumiu o ticket.');
    }
    if (id === 'liberar') {
      if (p.responsavel_id !== i.user.id && !admin(i)) return i.editReply('Somente o responsável ou um administrador pode liberar.');
      await store.atualizar(p.id, { responsavel_id: null });
      return i.editReply('Ticket liberado.');
    }
    if (id === 'fechar') {
      return i.editReply({ content: 'Confirmar o fechamento? O canal será apagado.', components: [linha(botao('confirmar', 'Confirmar fechamento', ButtonStyle.Danger))] });
    }
    if (id === 'confirmar') {
      const logs = await i.guild.channels.fetch(cfg.logs);
      const arquivo = new AttachmentBuilder(Buffer.from(await transcricao(i.channel) || '(vazio)'), { name: `${p.id}.txt` });
      // se o registro falhar, o canal não é apagado
      await logs.send({ embeds: [embed(`Ticket ${p.id} fechado`, `Cliente: <@${p.cliente_id}>\nFechado por: <@${i.user.id}>\nStatus: ${p.status}`)], files: [arquivo] });
      await store.atualizar(p.id, { fechado: true, ...(['ABERTO', 'AGUARDANDO'].includes(p.status) && { status: 'CANCELADO' }) });
      await store.evento(p.id, 'FECHADO', `por ${i.user.id}`, false);
      return i.channel.delete();
    }
    if (!mp) return i.editReply('Os pagamentos ainda não foram ativados.');
    if (id === 'cobrar') {
      if (!p.valor_centavos) return i.editReply('Primeiro registre o valor com /pedido.');
      if (!['ABERTO', 'AGUARDANDO'].includes(p.status)) return i.editReply(`Pedido com status ${p.status}; nenhuma nova cobrança.`);
      let link = p.link;
      if (!link) {
        link = (await mp.criarPreferencia(p)).init_point;
        await store.atualizar(p.id, { link, status: 'AGUARDANDO' });
        await store.evento(p.id, 'LINK_GERADO', `por ${i.user.id}`, false);
      }
      await i.channel.send({
        embeds: [embed('Pagamento', `**Pedido:** ${p.id}\n**Produto:** ${p.produto}\n**Valor:** ${pay.reais(p.valor_centavos)}`)],
        components: [linha(new ButtonBuilder().setStyle(ButtonStyle.Link).setLabel('Pagar no Mercado Pago').setURL(link))],
      });
      return i.editReply('Link enviado.');
    }
    for (const pg of await mp.buscarPorPedido(p.id)) await pay.processarPagamento(store, pg);
    const atual = await store.pedido(p.id);
    return i.editReply(`Status do pedido: **${atual.status}**`);
  });
}

const TITULOS = {
  PAGO: '✅ Pagamento confirmado', VALOR_DIVERGENTE: '⚠️ Valor divergente', PAGAMENTO_DUPLICADO: '⚠️ Pagamento duplicado',
  PAGO_APOS_CANCELAMENTO: '⚠️ Pago após cancelamento', ESTORNO_OU_CONTESTACAO: '⚠️ Estorno ou contestação',
};
let avisando = false;
async function enviarAvisos() {
  if (avisando) return;
  avisando = true;
  try {
    for (const e of await store.avisosPendentes()) {
      const cfg = await store.config(e.guild_id);
      const logs = await client.channels.fetch(cfg.logs);
      const msg = { embeds: [embed(TITULOS[e.tipo] || e.tipo, `Pedido **${e.pedido_id}**\n${e.detalhe}`)] };
      await logs.send(msg);
      const canal = e.canal_id && await client.channels.fetch(e.canal_id).catch(() => null);
      if (canal) await canal.send(msg);
      await store.marcarAvisado(e.id);
    }
  } catch (e) {
    console.error('Avisos:', e.message);
  } finally {
    avisando = false;
  }
}
// reforço caso um webhook se perca
async function reconciliar() {
  for (const p of await store.pendentes()) {
    try {
      for (const pg of await mp.buscarPorPedido(p.id)) await pay.processarPagamento(store, pg);
    } catch (e) {
      console.error('Reconciliação', p.id, e.message);
    }
  }
}

client.on(Events.InteractionCreate, async (i) => {
  try {
    if (i.guildId !== env.GUILD_ID) return;
    if (i.isChatInputCommand()) return await comando(i);
    if (i.isButton()) {
      if (i.customId !== 'pedido') return await botaoTicket(i);
      return await i.showModal(new ModalBuilder().setCustomId('novo').setTitle('Novo pedido')
        .addComponents(campo('produto', 'Produto desejado', 200), campo('detalhes', 'Detalhes', 1000, true, false)));
    }
    if (i.isModalSubmit()) {
      if (i.customId === 'novo') return await abrirPedido(i);
      if (i.customId.startsWith('embed:') && admin(i)) {
        const e = embed(i.fields.getTextInputValue('titulo'), i.fields.getTextInputValue('texto'));
        const img = i.fields.getTextInputValue('imagem').trim();
        if (img) {
          if (!/^https:\/\/\S+$/.test(img)) return await i.reply(privado('A imagem precisa ser um link https.'));
          e.setImage(img);
        }
        const canal = await i.guild.channels.fetch(i.customId.split(':')[1]);
        await canal.send({ embeds: [e] });
        return await i.reply(privado('Embed enviado.'));
      }
    }
  } catch (e) {
    console.error('Interação:', e);
    const msg = privado('Não foi possível concluir. Verifique as permissões do bot e tente novamente.');
    await (i.deferred || i.replied ? i.followUp(msg) : i.reply(msg)).catch(() => {});
  }
});

client.once(Events.ClientReady, async () => {
  try {
    await client.application.commands.set(comandos, env.GUILD_ID);
    console.log(`Online como ${client.user.tag}. Pagamentos: ${mp ? 'ativos' : 'desativados'}`);
    setInterval(enviarAvisos, 15_000);
    if (mp) setInterval(() => reconciliar().catch((e) => console.error(e.message)), 5 * 60_000);
  } catch (e) {
    console.error('Falha ao iniciar:', e);
    process.exit(1);
  }
});

(async () => {
  await store.iniciar();
  criarServidor({ store, mp, segredo: env.MP_WEBHOOK_SECRET }).listen(env.PORT || 3000, '0.0.0.0');
  autoPing(env.PUBLIC_URL || env.RENDER_EXTERNAL_URL);
  await client.login(env.DISCORD_TOKEN);
})().catch((e) => { console.error(e); process.exit(1); });
