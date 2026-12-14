require('dotenv').config();
const express = require('express');
const path = require('path');
const crypto = require('crypto');
const store = require('./store');

const {
  VYXPAY_API_KEY,
  VYXPAY_WEBHOOK_SECRET = '',
  VYXPAY_API_URL = 'https://app.vyxpay.com.br/api/public/v1',
  ADMIN_KEY = '',
  // dados fixos do pagador (a VyxPay exige); podem ser sobrescritos por variáveis de ambiente
  CLIENT_EMAIL = 'cartomantemayattk@gmail.com',
  CLIENT_PHONE = '+5511953455162',
  CLIENT_DOCUMENT = '80324950888',
} = process.env;

const API = VYXPAY_API_URL.replace(/\/+$/, '');
// tolerância de relógio para validar a assinatura do webhook (segundos)
const TOLERANCIA_ASSINATURA = 300;

// Os preços ficam SÓ aqui no servidor: o cliente nunca decide o valor.
// O baralho cigano é mais caro: leitura mais direta e assertiva.
const BARALHOS = {
  tarot: { nome: 'Tarot', precos: { 1: 5, 3: 12, 5: 20 } },
  cigano: { nome: 'Baralho Cigano', precos: { 1: 9, 3: 22, 5: 36 } },
};
const QTD = { 1: '1 Consulta', 3: '3 Consultas', 5: '5 Consultas' };

// Dados do cliente enviados à VyxPay: sempre fixos (vêm das variáveis de ambiente).
const CLIENTE_FIXO = { email: CLIENT_EMAIL, phone: CLIENT_PHONE, document: CLIENT_DOCUMENT };

const app = express();
app.set('trust proxy', 1);
app.disable('x-powered-by');
// guarda o corpo original (bytes) para validar a assinatura HMAC do webhook
app.use(express.json({ limit: '50kb', verify: (req, _res, buf) => { req.rawBody = buf; } }));
app.use(express.static(path.join(__dirname, 'public')));

// limite simples: 8 Pix por IP a cada 10 minutos (evita abuso)
const hits = new Map();
const limite = (req, res, next) => {
  const agora = Date.now();
  if (hits.size > 5000) hits.clear();
  const lista = (hits.get(req.ip) || []).filter((t) => agora - t < 600000);
  if (lista.length >= 8) return res.status(429).json({ erro: 'Muitas tentativas. Aguarde alguns minutos.' });
  lista.push(agora);
  hits.set(req.ip, lista);
  next();
};

const txt = (v, max) => String(v || '').trim().slice(0, max);
const ID_OK = /^ped_[a-f0-9]{16}$/;

// chamada autenticada à API pública da VyxPay
async function vyx(metodo, caminho, corpo, idempotencyKey) {
  const headers = { Authorization: 'Bearer ' + VYXPAY_API_KEY, Accept: 'application/json' };
  if (corpo) headers['Content-Type'] = 'application/json';
  if (idempotencyKey) headers['Idempotency-Key'] = idempotencyKey;
  const r = await fetch(API + caminho, {
    method: metodo,
    headers,
    body: corpo ? JSON.stringify(corpo) : undefined,
    signal: AbortSignal.timeout(15000),
  });
  const j = await r.json().catch(() => ({}));
  // a API real devolve os dados dentro de { data: {...} }; a documentação mostra sem o envelope
  const d = j && j.data && typeof j.data === 'object' && !Array.isArray(j.data) ? j.data : j;
  return { ok: r.ok, status: r.status, d };
}

// status da VyxPay -> status interno do pedido
function statusInterno(st) {
  switch (String(st || '').toLowerCase()) {
    case 'approved': return 'pago';
    case 'expired': return 'expired';
    case 'failed': return 'failed';
    case 'refunded': return 'refunded';
    case 'chargeback': return 'chargeback';
    default: return null; // pending e desconhecidos não mudam o pedido
  }
}

// aplica uma mudança de status ao pedido (sem repetir operações)
async function aplicarStatus(ped, novoStatus) {
  if (!novoStatus || ped.status === novoStatus) return ped;
  // pedido já pago só pode virar reembolso/chargeback, nunca "expirado/falhou"
  if (ped.status === 'pago' && !['refunded', 'chargeback'].includes(novoStatus)) return ped;
  ped.status = novoStatus;
  if (novoStatus === 'pago') {
    ped.pagoEm = new Date().toISOString();
    console.log('PAGO:', ped.id, ped.nome, ped.pacote);
  }
  await store.salvar(ped);
  return ped;
}

app.post('/api/pix', limite, async (req, res) => {
  try {
    if (!VYXPAY_API_KEY || !CLIENTE_FIXO.email || !CLIENTE_FIXO.phone || !CLIENTE_FIXO.document) {
      console.error('Variáveis de ambiente faltando (VYXPAY_API_KEY, CLIENT_EMAIL, CLIENT_PHONE, CLIENT_DOCUMENT).');
      return res.status(500).json({ erro: 'Pagamento indisponível no momento. Pague pelo WhatsApp.' });
    }

    const b = req.body || {};
    const bar = BARALHOS[b.baralho];
    const preco = bar && bar.precos[b.pacote];
    const p = preco ? { nome: bar.nome + ' - ' + QTD[b.pacote], preco } : null;
    const nome = txt(b.nome, 120);
    const tel = txt(b.tel, 25).replace(/[^\d+()\-\s]/g, '');
    if (!p) return res.status(400).json({ erro: 'Consulta inválida.' });
    if (nome.split(/\s+/).length < 2) return res.status(400).json({ erro: 'Informe seu nome completo.' });
    if (tel.replace(/\D/g, '').length < 10) return res.status(400).json({ erro: 'WhatsApp inválido.' });

    const id = 'ped_' + crypto.randomBytes(8).toString('hex');
    const body = {
      external_id: id,
      amount: p.preco,
      payment_method: 'pix',
      description: p.nome,
      customer: { name: nome, ...CLIENTE_FIXO },
      items: [{ title: p.nome, quantity: 1, unit_price: p.preco }],
      metadata: { origem: 'site-consultas', pedido: id },
    };

    const r = await vyx('POST', '/payments', body, id);
    const d = r.d;
    const pix = d.pix || {};
    const code = pix.copy_paste || pix.copia_e_cola || pix.code || pix.qr_code || pix.emv || pix.payload || '';
    const imagem = pix.qr_code_base64 || pix.image || pix.qr_code_image || '';
    if (!r.ok || !code || ['failed', 'expired'].includes(String(d.status).toLowerCase())) {
      console.error('Erro VyxPay:', r.status, JSON.stringify(d), 'campos do pix:', Object.keys(pix).join(','));
      return res.status(502).json({ erro: 'Não consegui gerar o Pix agora. Tente novamente ou pague pelo WhatsApp.' });
    }

    await store.salvar({
      id, criadoEm: new Date().toISOString(), status: 'pendente',
      transactionId: d.id,
      baralho: bar.nome, pacote: p.nome, valor: p.preco, nome, tel, modo: b.modo === 'zap' ? 'zap' : 'aqui',
      perguntas: (Array.isArray(b.perguntas) ? b.perguntas : []).slice(0, 5).map((q) => txt(q, 1500)),
      formato: txt(b.formato, 40), obs: txt(b.obs, 1500),
    });
    res.json({ id, code, image: imagem && !/^(data:|https?:)/.test(imagem) ? 'data:image/png;base64,' + imagem : imagem, expiresAt: d.expires_at || pix.expires_at || '' });
  } catch (e) {
    console.error(e);
    res.status(500).json({ erro: 'Erro interno ao gerar o Pix.' });
  }
});

// o site consulta aqui para saber se já foi pago
app.get('/api/status/:id', async (req, res) => {
  try {
    res.set('Cache-Control', 'no-store');
    const p = ID_OK.test(req.params.id) ? await store.obter(req.params.id) : null;
    if (!p) return res.json({ status: 'desconhecido' });
    // Sem webhook configurado, confirma o pagamento direto na API (GET /payments/:id).
    if (p.status === 'pendente' && !VYXPAY_WEBHOOK_SECRET && VYXPAY_API_KEY && p.transactionId) {
      try {
        const r = await vyx('GET', '/payments/' + encodeURIComponent(p.transactionId));
        if (r.ok) await aplicarStatus(p, statusInterno(r.d.status));
      } catch (e) {
        console.error('Falha ao consultar VyxPay:', e.message);
      }
    }
    res.json({ status: p.status });
  } catch (e) {
    console.error(e);
    res.status(500).json({ status: 'erro' });
  }
});

// valida VyxPay-Signature: t=<unix>,v1=<hmac_sha256(secret, "t.corpo_original")>
function assinaturaValida(req) {
  if (!VYXPAY_WEBHOOK_SECRET || !req.rawBody) return false;
  const partes = {};
  String(req.get('VyxPay-Signature') || '').split(',').forEach((kv) => {
    const i = kv.indexOf('=');
    if (i > 0) partes[kv.slice(0, i).trim()] = kv.slice(i + 1).trim();
  });
  const t = Number(partes.t);
  if (!t || !partes.v1) return false;
  if (Math.abs(Date.now() / 1000 - t) > TOLERANCIA_ASSINATURA) return false;
  const esperado = crypto.createHmac('sha256', VYXPAY_WEBHOOK_SECRET)
    .update(t + '.').update(req.rawBody).digest('hex');
  const a = Buffer.from(esperado, 'hex');
  const c = Buffer.from(partes.v1, 'hex');
  return a.length === c.length && crypto.timingSafeEqual(a, c);
}

// a VyxPay avisa aqui quando o status muda (URL cadastrada em Integrações > API)
app.post('/api/webhook', async (req, res) => {
  try {
    if (!VYXPAY_WEBHOOK_SECRET) {
      console.error('Webhook recebido, mas VYXPAY_WEBHOOK_SECRET não está configurado.');
      return res.sendStatus(503);
    }
    if (!assinaturaValida(req)) return res.sendStatus(401);

    const ev = req.body || {};
    const dado = ev.data || {};
    const tipo = String(ev.type || '');
    if (!tipo.startsWith('payment.')) return res.sendStatus(200);

    const ped = (ID_OK.test(String(dado.external_id)) && (await store.obter(dado.external_id))) ||
      (await store.obterPorTransacao(dado.id));
    if (!ped) return res.sendStatus(200);

    const novo = statusInterno(tipo.slice('payment.'.length)) || statusInterno(dado.status);
    // só libera o pedido se o valor pago bate com o valor cobrado
    if (novo === 'pago' && dado.amount != null && Math.abs(Number(dado.amount) - Number(ped.valor)) > 0.009) {
      console.error('Valor divergente no webhook:', ped.id, dado.amount, ped.valor);
      return res.sendStatus(200);
    }
    await aplicarStatus(ped, novo);
    res.sendStatus(200);
  } catch (e) {
    console.error(e);
    res.sendStatus(500);
  }
});

// painel simples com seus pedidos: /admin?key=SUA_SENHA
const esc = (s) => String(s || '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
app.get('/admin', async (req, res) => {
  try {
    res.set('Cache-Control', 'no-store');
    if (!ADMIN_KEY || req.query.key !== ADMIN_KEY) return res.status(401).send('Acesso negado');
    const lista = (await store.listar()).sort((a, b) => b.criadoEm.localeCompare(a.criadoEm));
    const html = lista.map((p) => `<div style="border:1px solid #888;border-radius:8px;padding:12px;margin:12px 0">
    <b>${esc(p.nome)}</b> | ${esc(p.pacote)} | R$ ${esc(p.valor)} | <b style="color:${p.status === 'pago' ? 'green' : 'orange'}">${esc(p.status)}</b><br>
    WhatsApp: <a href="https://wa.me/55${esc(String(p.tel || '').replace(/\D/g, '').replace(/^55/, ''))}">${esc(p.tel)}</a> | Resposta em: ${esc(p.formato)}<br>
    ${p.modo === 'zap' ? '<i>Vai enviar as perguntas pelo WhatsApp</i>' : (p.perguntas || []).map((q, i) => `<p><b>Pergunta ${i + 1}:</b> ${esc(q)}</p>`).join('')}
    ${p.obs ? `<p><b>Obs:</b> ${esc(p.obs)}</p>` : ''}<small>${esc(p.criadoEm)}</small></div>`).join('');
    res.send(`<meta name="viewport" content="width=device-width,initial-scale=1"><body style="font-family:sans-serif;max-width:800px;margin:auto;padding:16px"><h2>Pedidos</h2>${html || 'Nenhum pedido ainda.'}</body>`);
  } catch (e) {
    console.error(e);
    res.status(500).send('Erro ao carregar pedidos');
  }
});

module.exports = app;
