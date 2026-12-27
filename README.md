# Kronix Store — bot do Discord

## 1. Discord (Developer Portal)
1. Crie a aplicação e o bot; copie o token.
2. Em Bot, ative **Message Content Intent** (usado na transcrição).
3. Convide com os escopos `bot` e `applications.commands` e as permissões: Gerenciar Canais, Ver Canais, Enviar Mensagens, Ler Histórico, Anexar Arquivos, Inserir Links.
4. O bot precisa dessas permissões também na categoria dos tickets e no canal de registros.

## 2. Banco e Render
1. Crie um PostgreSQL. O gratuito do Render **expira em 30 dias**; para vender, use plano pago.
2. Envie o projeto ao GitHub (sem `.env`).
3. No Render, crie um Web Service (ou Blueprint com `render.yaml`): build `npm install`, start `npm start`.
4. Variáveis: `DISCORD_TOKEN`, `GUILD_ID` (ID do servidor), `DATABASE_URL`, `DATABASE_SSL` (`false` na URL interna do Render; `true` em conexão externa), `MP_ENABLED=false`.

## 3. No Discord
1. `/config canais` (categoria e canal privado de registros).
2. `/config permissao` para cada ação (atender, assumir, fechar).
3. `/painel` no canal de pedidos. `/embed` para anúncios.

Mudanças de cargo valem para o acesso de tickets novos; os botões respeitam na hora. Administradores (Gerenciar Servidor) podem tudo, menos fechar o próprio pedido pelo botão.

## 4. Mercado Pago (só após autorização)
1. No painel de desenvolvedores, crie uma aplicação Checkout Pro e uma conta de teste **comprador**.
2. Teste primeiro com as credenciais da conta de teste **vendedor**.
3. Em Webhooks, URL `https://SEU-SERVICO.onrender.com/webhooks/mercadopago`, evento **Pagamentos**; copie a assinatura secreta.
4. No Render: `MP_ACCESS_TOKEN`, `MP_WEBHOOK_SECRET`, `MP_ENABLED=true`.
5. Abra um pedido, use `/pedido`, "Gerar pagamento" e pague em janela anônima, logado como comprador de teste, com cartão de teste (titular `APRO` aprova).
6. Só depois troque pelas credenciais de produção da sua conta, na aplicação real.

## Auto-ping
O bot acessa a própria URL a cada 10 minutos. Se o serviço já tiver parado, ele não se acorda sozinho; um monitor externo serve de reserva. O plano gratuito tem 750 horas por mês por workspace.
