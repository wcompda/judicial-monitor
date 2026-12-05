// Situação da conta (plano, prazo, uso) e ligação do Telegram de cada usuário.
const crypto = require('crypto');
const telegram = require('./services/telegram');
const asaas = require('./services/asaas');

// Planos do Juds Brasil: definidos em services/assinaturas.js (fonte única).
const { PLANOS, conferirConta, automaticoLiberado } = require('./services/assinaturas');
const planoDe = (u) => PLANOS[u.conta_plano] || PLANOS.advogado;
// A conta 1 (dono da plataforma) não tem limite.
const limiteDePessoas = (u) => (u.conta_id === 1 ? null : planoDe(u).pessoas);

// 🔐 Escolhe o processo com chave lido há mais tempo e manda o código do tribunal para a pessoa digitar.
async function pedirLeituraComChave(query, chatId) {
  const leituraChave = require('./services/eproc-chave');
  await leituraChave.prepararTabelas(query);
  await require('./services/cofre-chaves').prepararTabela(query);
  const { rows: [u] } = await query(`SELECT COALESCE(conta_id, 1) AS conta_id FROM usuarios WHERE telegram_chat_id = $1 AND ativo = 1 LIMIT 1`, [String(chatId)]);
  if (!u) { await telegram.enviarTelegram(chatId, 'Ligue primeiro o Telegram pelo painel do Juds Brasil (Avisos > Ligar o Telegram).'); return false; }
  const { rows: [p] } = await query(
    `SELECT pc.processo_id, (SELECT MAX(l.created_at) FROM leituras_chave l WHERE l.processo_id = pc.processo_id AND l.status = 'lida') AS ultima
     FROM processo_chaves pc WHERE pc.conta_id = $1 ORDER BY ultima NULLS FIRST LIMIT 1`, [u.conta_id]);
  if (!p) { await telegram.enviarTelegram(chatId, '🔑 Nenhum processo com chave guardada. Grave a chave do processo no painel do Juds.'); return false; }
  try {
    await leituraChave.iniciarLeitura({ query, contaId: u.conta_id, processoId: p.processo_id, chatId });
    return true;
  } catch (e) {
    await telegram.enviarTelegram(chatId, `⚠️ Não consegui abrir o tribunal agora: ${e.message}`);
    return false;
  }
}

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
      const { rows: [auto] } = await query(`SELECT pix_automatico_status AS status FROM contas WHERE id = $1`, [u.conta_id]);
      res.json({ success: true, data: {
        conta: u.conta_nome || '',
        plano: u.conta_id === 1 ? 'Dono da plataforma' : plano.nome,
        preco_mensal: u.conta_id === 1 ? null : plano.preco,
        limite_pessoas: limiteDePessoas(u),
        pessoas: parseInt(uso.pessoas), processos: parseInt(uso.processos),
        planos: Object.values(PLANOS),
        telegram: { disponivel: telegram.configurado(), ligado: !!(eu && eu.telegram_chat_id) },
        // O dono não paga: para ele o cartão de Pix aparece só como demonstração, sem gerar cobrança.
        pagamento: { disponivel: asaas.configurado() && u.conta_id !== 1, demonstracao: u.conta_id === 1,
          automatico: { disponivel: asaas.configurado() && (u.conta_id === 1 || automaticoLiberado(u.conta_id)), status: (auto && auto.status) || null } },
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
      // 🔐 Resposta ao código do tribunal (leitura com a chave) ou pedido de atualização.
      const leituraChave = require('./services/eproc-chave');
      if (/^[A-Za-z0-9]{4}$/.test(texto)) {
        const r = await leituraChave.concluirLeitura({ query, chatId, codigo: texto });
        if (r.tratado) return;
      }
      if (/^\/atualizar\b/i.test(texto)) {
        await pedirLeituraComChave(query, chatId);
        return;
      }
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

  // Pix Automático: o primeiro mês é pago por um QR e o cliente autoriza o banco a pagar os próximos sozinho.
  app.post('/api/assinatura/pix-automatico', autenticar, async (req, res) => {
    try {
      if (!asaas.configurado()) return res.status(503).json({ success: false, message: 'O pagamento ainda não foi ativado nesta plataforma.' });
      const u = req.usuario;
      if (u.conta_id === 1) return res.status(400).json({ success: false, message: 'A conta do dono da plataforma não tem cobrança.' });
      if (!automaticoLiberado(u.conta_id)) return res.status(403).json({ success: false, message: 'O Pix Automático ainda não está disponível para esta conta.' });
      const plano = PLANOS[req.body.plano];
      if (!plano) return res.status(400).json({ success: false, message: 'Escolha o plano Advogado ou Escritório.' });
      if (Date.now() - (ultimoPedidoDePix.get(u.conta_id) || 0) < INTERVALO_PIX) return res.status(429).json({ success: false, message: 'Aguarde alguns segundos e tente de novo.' });
      ultimoPedidoDePix.set(u.conta_id, Date.now());
      const conta = await contaCompleta(u.conta_id);
      if (conta.pix_automatico_status === 'ACTIVE') return res.status(409).json({ success: false, message: 'O Pix Automático já está ligado nesta conta.' });
      // Um pedido anterior que ficou sem pagar é encerrado, para não sobrar autorização solta no Asaas.
      if (conta.pix_automatico_id && conta.pix_automatico_status === 'CREATED') await asaas.cancelarAutomatico(conta.pix_automatico_id).catch(() => {});
      const ms = (d) => (d ? new Date(d).getTime() : 0);
      const ateQuando = Math.max(ms(conta.trial_ate), ms(conta.pago_ate) < Date.now() + 3650 * 864e5 ? ms(conta.pago_ate) : 0);
      const inicio = ateQuando ? new Date(ateQuando - 3 * 3600e3).toISOString().slice(0, 10) : null;
      const a = await asaas.criarPixAutomatico(conta, plano, { nome: req.body.nome, cpf: req.body.cpf }, inicio);
      await query(`UPDATE contas SET asaas_customer_id = $1, pix_automatico_id = $2, pix_automatico_status = $3, pix_automatico_assinatura = $4 WHERE id = $5`,
        [a.clienteId, a.id, a.status, a.assinaturaId, conta.id]);
      res.json({ success: true, data: { valor: a.valor, plano: plano.nome, qr: a.qr, copia: a.copia } });
    } catch (e) {
      if (e.status === 400) {
        const d = e.msg || (e.detalhe && e.detalhe.errors && e.detalhe.errors[0] && e.detalhe.errors[0].description);
        return res.status(400).json({ success: false, message: d || 'O Asaas recusou os dados. Confira o nome e o CPF ou CNPJ.' });
      }
      console.error('[ASSINATURA] pix automático:', e.status || '', e.message, JSON.stringify(e.detalhe || {}).slice(0, 300));
      res.status(502).json({ success: false, message: 'Não deu para preparar o Pix Automático agora. Você pode pagar este mês pelo Pix normal.' });
    }
  });

  app.delete('/api/assinatura/pix-automatico', autenticar, async (req, res) => {
    try {
      const conta = await contaCompleta(req.usuario.conta_id);
      if (!conta.pix_automatico_id || !['CREATED', 'ACTIVE'].includes(conta.pix_automatico_status))
        return res.status(400).json({ success: false, message: 'O Pix Automático não está ligado nesta conta.' });
      await asaas.cancelarAutomatico(conta.pix_automatico_id);
      await query(`UPDATE contas SET pix_automatico_status = 'CANCELLED' WHERE id = $1`, [conta.id]);
      res.json({ success: true });
    } catch (e) {
      console.error('[ASSINATURA] desligar pix automático:', e.status || '', e.message);
      res.status(502).json({ success: false, message: 'Não deu para desligar agora. Tente de novo em instantes, ou cancele pelo aplicativo do seu banco.' });
    }
  });

  app.get('/api/assinatura/situacao', autenticar, async (req, res) => {
    try {
      if (!asaas.configurado()) return res.status(503).json({ success: false, message: 'O pagamento ainda não foi ativado nesta plataforma.' });
      if (req.usuario.conta_id === 1) return res.json({ success: true, data: { pago: true, dona: true } });
      res.json({ success: true, data: await conferirConta(await contaCompleta(req.usuario.conta_id)) });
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
      const { rows: funil } = await query(`SELECT evento, COALESCE(SUM(n), 0) AS n FROM funil_eventos WHERE dia > (NOW() AT TIME ZONE 'America/Sao_Paulo')::date - 7 GROUP BY evento`);
      const doFunil = (e) => parseInt((funil.find(f => f.evento === e) || {}).n) || 0;
      const num = (v) => parseInt(v) || 0;
      res.json({ success: true, data: {
        usuarios: num(n.usuarios), escritorios: num(c.escritorios), pagantes: num(c.pagantes), em_teste: num(c.em_teste),
        cortesias: num(c.cortesias), vencidos: num(c.vencidos), receita_mensal: Number(c.receita_mensal) || 0,
        com_telegram: num(n.com_telegram), pessoas: num(n.pessoas), processos: num(n.processos), andamentos: num(n.andamentos),
        funil_7_dias: { visitas: doFunil('visita'), cliques: doFunil('clique_cadastro'), pedidos: doFunil('pedido_ok') },
        conferido_em: new Date().toISOString(),
      } });
    } catch (e) { res.status(500).json({ success: false, message: e.message }); }
  });

  // ── Funil anônimo da página de entrada (/comecar.html): só conta eventos por dia ──
  // Não guarda nome, e-mail nem endereço de ninguém. Serve para saber se o anúncio vira cadastro.
  const EVENTOS_DO_FUNIL = ['visita', 'clique_cadastro', 'pedido_ok'];
  const batidasDoFunil = new Map(); // freio simples por endereço: 30 eventos por minuto
  app.post('/api/funil', async (req, res) => {
    res.json({ ok: true });
    try {
      const evento = String((req.body && req.body.evento) || '');
      if (!EVENTOS_DO_FUNIL.includes(evento)) return;
      const ip = String(req.headers['x-forwarded-for'] || req.ip || '').split(',')[0].trim();
      const agora = Date.now(), b = batidasDoFunil.get(ip) || { n: 0, desde: agora };
      if (agora - b.desde > 60000) { b.n = 0; b.desde = agora; }
      b.n++; batidasDoFunil.set(ip, b);
      if (b.n > 30) return;
      if (batidasDoFunil.size > 5000) batidasDoFunil.clear();
      await query(
        `INSERT INTO funil_eventos (dia, evento, n) VALUES ((NOW() AT TIME ZONE 'America/Sao_Paulo')::date, $1, 1)
         ON CONFLICT (dia, evento) DO UPDATE SET n = funil_eventos.n + 1`, [evento]);
    } catch (e) { console.error('[FUNIL]', e.message); }
  });
}

module.exports = { registrarRotasDaConta, PLANOS, limiteDePessoas, pedirLeituraComChave };
