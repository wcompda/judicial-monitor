// Avisos pelo Telegram (grátis). O bot é da plataforma: TELEGRAM_BOT_TOKEN e TELEGRAM_BOT_USER no ambiente.
// Cada usuário liga a própria conversa com um código; sem token configurado, nada é enviado.
// Basta o TELEGRAM_BOT_TOKEN: o nome do robô é lido do próprio Telegram e o endereço de retorno
// (webhook) é registrado sozinho quando o servidor sobe.
const https = require('https');
const crypto = require('crypto');

let usuarioBot = process.env.TELEGRAM_BOT_USER || '';

// Segredo do endereço de retorno: o do ambiente ou, se não houver, um derivado do token (nunca o token).
function segredoDoWebhook() {
  if (process.env.TELEGRAM_WEBHOOK_SECRET) return process.env.TELEGRAM_WEBHOOK_SECRET;
  if (!configurado()) return '';
  return crypto.createHash('sha256').update('juds-webhook:' + process.env.TELEGRAM_BOT_TOKEN).digest('hex').slice(0, 40);
}

function usuarioDoBot() {
  return usuarioBot;
}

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

// Ao subir: descobre o nome do robô e aponta o Telegram para este servidor. Não envia mensagem a ninguém.
async function iniciar() {
  if (!configurado()) { console.log('[TELEGRAM] não configurado (falta TELEGRAM_BOT_TOKEN)'); return false; }
  try {
    const eu = JSON.parse(await chamar('getMe', {}));
    usuarioBot = (eu.result && eu.result.username) || usuarioBot;
    const base = (process.env.BASE_URL || 'https://juds.wcom.udi.br').replace(/[/]+$/, '');
    await chamar('setWebhook', { url: base + '/api/telegram/webhook/' + segredoDoWebhook(), allowed_updates: ['message'] });
    console.log('[TELEGRAM] robô @' + usuarioBot + ' ligado a este servidor');
    return true;
  } catch (e) {
    console.error('[TELEGRAM] não foi possível ligar o robô:', e.message);
    return false;
  }
}

// Foto com legenda (usada para mostrar o código do tribunal que a PESSOA digita). Devolve true se saiu.
async function enviarFoto(chatId, imagem, tipo = 'image/png', legenda = '') {
  if (!configurado() || !chatId || !imagem) return false;
  try {
    const form = new FormData();
    form.append('chat_id', String(chatId));
    form.append('caption', String(legenda).slice(0, 1000));
    form.append('photo', new Blob([imagem], { type: tipo }), 'codigo.' + (tipo.split('/')[1] || 'png'));
    const r = await fetch(`https://api.telegram.org/bot${process.env.TELEGRAM_BOT_TOKEN}/sendPhoto`, { method: 'POST', body: form, signal: AbortSignal.timeout(20000) });
    if (!r.ok) throw new Error('Telegram ' + r.status);
    return true;
  } catch (e) {
    console.error('[TELEGRAM] foto falhou:', e.message);
    return false;
  }
}

module.exports = { configurado, enviarTelegram, enviarParaConta, enviarFoto, iniciar, usuarioDoBot, segredoDoWebhook };
