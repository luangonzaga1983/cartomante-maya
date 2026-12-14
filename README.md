# Oráculo | Consultas de Tarot e Baralho Cigano

Site de agendamento de consultas espirituais (Tarot e Baralho Cigano) com pagamento via Pix (VyxPay).

## Rodar localmente

```bash
npm install
cp .env.example .env   # preencha os valores
npm start              # http://localhost:3000
```

## Publicar na Vercel

1. Suba esta pasta para um repositório no GitHub.
2. Na Vercel: **Add New > Project**, importe o repositório e clique em **Deploy**.
3. Em **Settings > Environment Variables**, cadastre as variáveis do `.env.example`.
4. Em **Storage**, conecte o **Upstash Redis** ao projeto (ele preenche `UPSTASH_REDIS_REST_URL` e `UPSTASH_REDIS_REST_TOKEN` sozinho). Sem isso os pedidos não são guardados.
5. Faça um **Redeploy** para aplicar as variáveis.

### Configurar a VyxPay

1. Em **Integrações > API** (painel VyxPay), crie uma chave. Use `sk_test_...` na sandbox e `sk_live_...` em produção; cadastre em `VYXPAY_API_KEY`.
2. Ainda em **Integrações > API**, cadastre a URL de notificações: `https://SEU-SITE.vercel.app/api/webhook` e marque os eventos `payment.approved`, `payment.expired`, `payment.failed`, `payment.refunded` e `payment.chargeback`.
3. Copie o segredo do webhook para `VYXPAY_WEBHOOK_SECRET`. O servidor valida a assinatura `VyxPay-Signature` (HMAC-SHA256) e recusa o que não bater.
4. Os dados do pagador (e-mail, telefone e CPF) já vêm predefinidos no `app.js`. Só defina `CLIENT_EMAIL`, `CLIENT_PHONE` e `CLIENT_DOCUMENT` na Vercel se quiser trocá-los.

Se `VYXPAY_WEBHOOK_SECRET` ficar vazio, o site confirma o pagamento consultando `GET /payments/:id` a cada checagem de status (funciona, mas o webhook é o recomendado).
Painel de pedidos: `https://SEU-SITE.vercel.app/admin?key=SUA_ADMIN_KEY`

## Preços (ficam em `app.js`, constante `BARALHOS`)

| Consulta | Tarot | Baralho Cigano |
|---|---|---|
| 1 consulta | R$ 5 | R$ 9 |
| 3 consultas | R$ 12 | R$ 22 |
| 5 consultas | R$ 20 | R$ 36 |

Para mudar valores, edite `BARALHOS` em `app.js` **e** `DECKS` no script de `public/index.html` (o servidor é quem cobra de verdade; o site só exibe).
