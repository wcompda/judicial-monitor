// Situação da conta (plano, prazo, uso) e ligação do Telegram de cada usuário.
const crypto = require('crypto');
const telegram = require('./services/telegram');
const asaas = require('./services/asaas');

// Planos do Juds Brasil (decisão do dono em 05/10/2026). "pessoas" = clientes monitorados; null = sem limite.
const PLANOS = {
  advogado: { nome: 'Advogado', preco: 28.90, pessoas: 10 },
  escritorio: { nome: 'Escritório', preco: 58.90, pessoas: null },
};
const planoDe = (u) => PLANOS[u.conta_plano] || PLANOS.advogado;
// A conta 1 (dono da plataforma) não tem limite.
const limiteDePessoas = (u) => (u.conta_id === 1 ? null : planoDe(u).pessoas);

function registrarRotasDaConta(app, { query, autenticar }) {
  app.get('/api/conta', autenticar, async (req, res) => {
    try {
      const u = req.usuario;
      const { rows: [uso] } = await query(
        `SELECT (SELECT COUNT(*) FROM pessoas WHERE COALESCE(conta_id, 1) = $1 AND ativo = 1) AS pessoas,
                (SELECT COUNT(*) FROM conta_processos WHERE conta_id = $1) AS processos`, [u.conta_id]);
      const { rows: [eu] } = u.usuario_id
        ? await query(`SELECT telegram_chat_id FROM usuarios WHERE id = $1`, [u.usuario_id]) : { rows: [{}] };
      const plano = planoDe(u);
      res.json({ success: true, data: {
        conta: u.conta_nome || '',
        plano: u.conta_id === 1 ? 'Dono da plataforma' : plano.nome,
        preco_mensal: u.conta_id === 1 ? null : plano.preco,
        limite_pessoas: limiteDePessoas(u),
        pessoas: parseInt(uso.pessoas), processos: parseInt(uso.processos),
        planos: Object.values(PLANOS),
        telegram: { disponivel: telegram.configurado(), ligado: !!(eu && eu.telegram_chat_id) },
        // O dono não paga: para ele o cartão de Pix aparece só como demonstração, sem gerar cobrança.
        pagamento: { disponivel: asaas.configurado() && u.conta_id !== 1, demonstracao: u.conta_id === 1 },
        dono_da_plataforma: u.conta_id === 1 && u.role === 'admin',
      } });
    } catch (e) { res.status(500).json({ success: false, message: e.message }); }
  });

  // Gera o código que o usuário manda ao bot para ligar a conversa dele.
  app.post('/api/telegram/codigo', autenticar, async (req, res) => {
    try {
      if (!telegram.configurado()) return res.status(503).json({ success: false, message: 'O Telegram ainda não foi ativado nesta plataforma.' });
      if (!req.usuario.usuario_id) return res.status(400).json({ success: false, message: 'Entre com usuário e senha para ligar o Telegram.' });
      const codigo = crypto.randomBytes(9).toString('base64url');
      await query(`UPDATE usuarios SET telegram_codigo = $1 WHERE id = $2`, [codigo, req.usuario.usuario_id]);
      const bot = telegram.usuarioDoBot();
      res.json({ success: true, data: { codigo, bot, link: bot ? `https://t.me/${bot}?start=${codigo}` : null } });
    } catch (e) { res.status(500).json({ success: false, message: e.message }); }
  });

  app.delete('/api/telegram', autenticar, async (req, res) => {
    try {
      if (req.usuario.usuario_id) await query(`UPDATE usuarios SET telegram_chat_id = NULL, telegram_codigo = NULL WHERE id = $1`, [req.usuario.usuario_id]);
      res.json({ success: true });
    } catch (e) { res.status(500).json({ success: false, message: e.message }); }
  });

  // Chamado pelo Telegram quando alguém escreve ao bot. O segredo no endereço impede chamada de terceiros.
  app.post('/api/telegram/webhook/:segredo', async (req, res) => {
    res.json({ ok: true }); // o Telegram só precisa do 200
    try {
      const esperado = telegram.segredoDoWebhook();
      if (!esperado || req.params.segredo.length !== esperado.length
        || !crypto.timingSafeEqual(Buffer.from(req.params.segredo), Buffer.from(esperado))) return;
      const msg = req.body && req.body.message;
      const chatId = msg && msg.chat && msg.chat.id;
      const texto = String((msg && msg.text) || '').trim();
      if (!chatId) return;
      const codigo = (texto.match(/^\/start\s+([A-Za-z0-9_-]{8,40})$/) || [])[1];
      if (!codigo) {
        await telegram.enviarTelegram(chatId, 'Olá! Para receber os avisos do Juds Brasil aqui, abra o painel, entre em "Avisos" e toque em "Ligar o Telegram".');
        return;
      }
      const { rows } = await query(
        `UPDATE usuarios SET telegram_chat_id = $1, telegram_codigo = NULL WHERE telegram_codigo = $2 AND ativo = 1 RETURNING nome`, [String(chatId), codigo]);
      await telegram.enviarTelegram(chatId, rows.length
        ? `Pronto, ${rows[0].nome}! Você vai receber aqui os avisos dos seus processos e o recado das 8h e das 18h.`
        : 'Este código não vale mais. Abra o painel do Juds Brasil e toque de novo em "Ligar o Telegram".');
    } catch (e) { console.error('[TELEGRAM] webhook:', e.message); }
  });

  // ── Assinatura por Pix (Asaas) ─────────────────────────────────────────────
  const ultimoPedidoDePix = new Map(); // um pedido por conta a cada 15 s
  const INTERVALO_PIX = parseInt(process.env.PIX_INTERVALO_MS || '15000');

  async function contaCompleta(id) {
    const { rows } = await query(`SELECT * FROM contas WHERE id = $1`, [id]);
    return rows[0];
  }

  // Confere no Asaas o que já foi pago e atualiza a validade e o plano da conta.
  async function atualizarPelaAssinatura(conta) {
    const fimDoTeste = conta.trial_ate ? new Date(new Date(conta.trial_ate).getTime() - 3 * 3600e3).toISOString().slice(0, 10) : null;
    const s = await asaas.situacaoDaConta(conta.id, fimDoTeste);
    if (!s.pagoAte) return { pago: false, pagamentos: 0 };
    const plano = s.ultimoValor >= PLANOS.escritorio.preco - 0.01 ? 'escritorio' : 'advogado';
    // Vale até o fim do dia (horário de Brasília) da data calculada.
    await query(`UPDATE contas SET pago_ate = ($1::date + INTERVAL '1 day' + INTERVAL '3 hours'), plano = $2,
                 status = CASE WHEN status = 'bloqueada' THEN status ELSE 'ativa' END WHERE id = $3`, [s.pagoAte, plano, conta.id]);
    return { pago: s.pagoAte >= asaas.hoje(), pagamentos: s.pagamentos, valida_ate: s.pagoAte, plano: PLANOS[plano].nome };
  }

  app.post('/api/assinatura/pix', autenticar, async (req, res) => {
    try {
      if (!asaas.configurado()) return res.status(503).json({ success: false, message: 'O pagamento ainda não foi ativado nesta plataforma.' });
      const u = req.usuario;
      if (u.conta_id === 1) return res.status(400).json({ success: false, message: 'A conta do dono da plataforma não tem cobrança.' });
      const plano = PLANOS[req.body.plano];
      if (!plano) return res.status(400).json({ success: false, message: 'Escolha o plano Advogado ou Escritório.' });
      if (Date.now() - (ultimoPedidoDePix.get(u.conta_id) || 0) < INTERVALO_PIX) return res.status(429).json({ success: false, message: 'Aguarde alguns segundos e tente de novo.' });
      ultimoPedidoDePix.set(u.conta_id, Date.now());
      const conta = await contaCompleta(u.conta_id);
      const pix = await asaas.gerarPix(conta, plano, { nome: req.body.nome, cpf: req.body.cpf });
      if (pix.clienteId && pix.clienteId !== conta.asaas_customer_id)
        await query(`UPDATE contas SET asaas_customer_id = $1 WHERE id = $2`, [pix.clienteId, conta.id]);
      res.json({ success: true, data: { id: pix.id, valor: pix.valor, plano: plano.nome, qr: pix.qr || null, copia: pix.copia || null, url: pix.url || null } });
    } catch (e) {
      if (e.status === 400) {
        const d = e.msg || (e.detalhe && e.detalhe.errors && e.detalhe.errors[0] && e.detalhe.errors[0].description);
        return res.status(400).json({ success: false, message: d || 'O Asaas recusou os dados. Confira o nome e o CPF ou CNPJ.' });
      }
      console.error('[ASSINATURA] pix:', e.status || '', e.message);
      res.status(502).json({ success: false, message: 'Não deu para gerar o Pix agora. Tente de novo em instantes.' });
    }
  });

  app.get('/api/assinatura/situacao', autenticar, async (req, res) => {
    try {
      if (!asaas.configurado()) return res.status(503).json({ success: false, message: 'O pagamento ainda não foi ativado nesta plataforma.' });
      if (req.usuario.conta_id === 1) return res.json({ success: true, data: { pago: true, dona: true } });
      res.json({ success: true, data: await atualizarPelaAssinatura(await contaCompleta(req.usuario.conta_id)) });
    } catch (e) {
      console.error('[ASSINATURA] situacao:', e.status || '', e.message);
      res.status(502).json({ success: false, message: 'Não deu para conferir o pagamento agora. Tente de novo em instantes.' });
    }
  });

  // ── Números da plataforma (só o dono vê): o "contador" da tela de Avisos ───
  app.get('/api/plataforma/numeros', autenticar, async (req, res) => {
    try {
      const u = req.usuario;
      if (u.conta_id !== 1 || u.role !== 'admin') return res.status(403).json({ success: false, message: 'Acesso negado' });
      // Conta 1 é a do dono e não entra na contagem de clientes. "Cortesia" = liberada sem prazo, sem pagar.
      const { rows: [c] } = await query(`
        SELECT
          COUNT(*) FILTER (WHERE id <> 1) AS escritorios,
          COUNT(*) FILTER (WHERE id <> 1 AND status <> 'bloqueada' AND pago_ate > NOW() AND pago_ate < NOW() + INTERVAL '10 years') AS pagantes,
          COUNT(*) FILTER (WHERE id <> 1 AND status <> 'bloqueada' AND pago_ate >= NOW() + INTERVAL '10 years') AS cortesias,
          COUNT(*) FILTER (WHERE id <> 1 AND status <> 'bloqueada' AND (pago_ate IS NULL OR pago_ate <= NOW()) AND trial_ate > NOW()) AS em_teste,
          COUNT(*) FILTER (WHERE id <> 1 AND (status = 'bloqueada' OR GREATEST(COALESCE(trial_ate, 'epoch'), COALESCE(pago_ate, 'epoch')) <= NOW())) AS vencidos,
          COALESCE(SUM(CASE WHEN id <> 1 AND status <> 'bloqueada' AND pago_ate > NOW() AND pago_ate < NOW() + INTERVAL '10 years'
                            THEN CASE WHEN plano = 'escritorio' THEN ${PLANOS.escritorio.preco} ELSE ${PLANOS.advogado.preco} END ELSE 0 END), 0) AS receita_mensal
        FROM contas`);
      const { rows: [n] } = await query(`
        SELECT (SELECT COUNT(*) FROM usuarios WHERE ativo = 1) AS usuarios,
               (SELECT COUNT(*) FROM usuarios WHERE ativo = 1 AND telegram_chat_id IS NOT NULL) AS com_telegram,
               (SELECT COUNT(*) FROM pessoas WHERE ativo = 1) AS pessoas,
               (SELECT COUNT(*) FROM processos) AS processos,
               (SELECT COUNT(*) FROM movimentacoes) AS andamentos`);
      const num = (v) => parseInt(v) || 0;
      res.json({ success: true, data: {
        usuarios: num(n.usuarios), escritorios: num(c.escritorios), pagantes: num(c.pagantes), em_teste: num(c.em_teste),
        cortesias: num(c.cortesias), vencidos: num(c.vencidos), receita_mensal: Number(c.receita_mensal) || 0,
        com_telegram: num(n.com_telegram), pessoas: num(n.pessoas), processos: num(n.processos), andamentos: num(n.andamentos),
        conferido_em: new Date().toISOString(),
      } });
    } catch (e) { res.status(500).json({ success: false, message: e.message }); }
  });
}

module.exports = { registrarRotasDaConta, PLANOS, limiteDePessoas };
