// Avisos pelo Telegram (grátis). O bot é da plataforma: TELEGRAM_BOT_TOKEN e TELEGRAM_BOT_USER no ambiente.
// Cada usuário liga a própria conversa com um código; sem token configurado, nada é enviado.
const https = require('https');

function configurado() {
  return !!process.env.TELEGRAM_BOT_TOKEN;
}

function chamar(metodo, corpo) {
  const dados = JSON.stringify(corpo);
  return new Promise((resolve, reject) => {
    const r = https.request({
      hostname: 'api.telegram.org', path: `/bot${process.env.TELEGRAM_BOT_TOKEN}/${metodo}`, method: 'POST', timeout: 15000,
      headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(dados) },
    }, (resp) => {
      let d = ''; resp.on('data', c => d += c);
      resp.on('end', () => resp.statusCode < 300 ? resolve(d) : reject(new Error('Telegram ' + resp.statusCode)));
    });
    r.on('timeout', () => r.destroy(new Error('Telegram sem resposta')));
    r.on('error', reject); r.write(dados); r.end();
  });
}

// Texto simples (sem formatação), cortado no limite do Telegram. Devolve true se saiu.
async function enviarTelegram(chatId, texto) {
  if (!configurado() || !chatId) return false;
  try {
    await chamar('sendMessage', { chat_id: chatId, text: String(texto).slice(0, 3900), disable_web_page_preview: true });
    return true;
  } catch (e) {
    console.error('[TELEGRAM] envio falhou:', e.message);
    return false;
  }
}

// Envia para todos os usuários da conta que ligaram o Telegram.
async function enviarParaConta(query, contaId, texto) {
  if (!configurado()) return 0;
  const { rows } = await query(
    `SELECT telegram_chat_id FROM usuarios WHERE COALESCE(conta_id, 1) = $1 AND ativo = 1 AND telegram_chat_id IS NOT NULL`, [parseInt(contaId) || 1]);
  let enviados = 0;
  for (const u of rows) if (await enviarTelegram(u.telegram_chat_id, texto)) enviados++;
  return enviados;
}

module.exports = { configurado, enviarTelegram, enviarParaConta };
