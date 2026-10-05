// Situação da conta (plano, prazo, uso) e ligação do Telegram de cada usuário.
const crypto = require('crypto');
const telegram = require('./services/telegram');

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
      const bot = process.env.TELEGRAM_BOT_USER || '';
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
      const esperado = process.env.TELEGRAM_WEBHOOK_SECRET || '';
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
}

module.exports = { registrarRotasDaConta, PLANOS, limiteDePessoas };
