const nodemailer = require('nodemailer');
const { enviarEmail } = require('./email');
require('dotenv').config();

const RISK_COLORS = {
  vermelho: { bg: '#dc2626', emoji: '🔴', label: 'ATENCAO URGENTE' },
  amarelo:  { bg: '#d97706', emoji: '🟡', label: 'ATENCAO' },
  verde:    { bg: '#16a34a', emoji: '🟢', label: 'FAVORAVEL' },
  azul:     { bg: '#2563eb', emoji: '🔵', label: 'INFORMATIVO' }
};

// Pessoa de conta de cliente (não é a conta 1, do dono da plataforma)?
function outraConta(pessoa) {
  return !!(pessoa && pessoa.conta_id && parseInt(pessoa.conta_id) !== 1);
}

function createTransporter() {
  return nodemailer.createTransport({
    service: 'gmail',
    auth: { user: process.env.EMAIL_USER, pass: process.env.EMAIL_PASSWORD }
  });
}

function buildHtml(processo, movimentacao, risco, nomePessoa) {
  const cor = RISK_COLORS[risco] || RISK_COLORS.azul;
  const aviso = risco === 'vermelho'
    ? '<div style="margin-top:20px;padding:16px;background:#fef2f2;border-left:4px solid #dc2626;border-radius:6px"><strong style="color:#dc2626">ACAO NECESSARIA:</strong><p style="margin:8px 0 0;color:#7f1d1d">Esta movimentacao pode indicar risco de prejuizo. Consulte seu advogado imediatamente.</p></div>'
    : '';
  const logoUrl = process.env.BASE_URL ? process.env.BASE_URL + '/logo.png' : '';
  const logoHtml = logoUrl
    ? '<img src="' + logoUrl + '" alt="Logo" style="height:48px;margin-bottom:10px;display:block;margin-left:auto;margin-right:auto" />'
    : '';
  return '<div style="font-family:Arial,sans-serif;max-width:600px;margin:0 auto">'
    + '<div style="background:' + cor.bg + ';padding:20px;text-align:center;border-radius:12px 12px 0 0">'
    + logoHtml
    + '<h1 style="color:white;margin:0">' + cor.emoji + ' ' + cor.label + '</h1>'
    + '<p style="color:rgba(255,255,255,.9);margin:8px 0 0">JudicialMonitor - ' + nomePessoa + '</p>'
    + '</div>'
    + '<div style="background:white;padding:24px">'
    + '<table style="width:100%;border-collapse:collapse">'
    + '<tr><td style="padding:10px;background:#f9fafb;font-weight:bold;width:140px">Pessoa</td><td style="padding:10px">' + nomePessoa + '</td></tr>'
    + '<tr><td style="padding:10px;font-weight:bold">Processo</td><td style="padding:10px;font-family:monospace">' + processo.numero + '</td></tr>'
    + '<tr><td style="padding:10px;background:#f9fafb;font-weight:bold">Tribunal</td><td style="padding:10px;background:#f9fafb">' + processo.tribunal + '</td></tr>'
    + '<tr><td style="padding:10px;font-weight:bold">Classe</td><td style="padding:10px">' + (processo.classe || '---') + '</td></tr>'
    + '<tr><td style="padding:10px;background:#f9fafb;font-weight:bold">Data</td><td style="padding:10px;background:#f9fafb">' + new Date(movimentacao.data).toLocaleString('pt-BR') + '</td></tr>'
    + '<tr><td style="padding:10px;font-weight:bold">Movimentacao</td><td style="padding:10px">' + movimentacao.descricao + '</td></tr>'
    + '</table>' + aviso + '</div>'
    + '<div style="background:#f9fafb;padding:16px;text-align:center;border-radius:0 0 12px 12px">'
    + (logoUrl ? '<img src="' + logoUrl + '" alt="Logo" style="height:28px;margin-bottom:8px;display:block;margin-left:auto;margin-right:auto" />' : '')
    + '<p style="margin:0;color:#6b7280;font-size:12px">JudicialMonitor - Verificacao automatica a cada 3 horas</p>'
    + '</div></div>';
}

async function sendEmail({ processo, movimentacao, risco, pessoa }) {
  const cor = RISK_COLORS[risco] || RISK_COLORS.azul;
  const nomePessoa = (pessoa && pessoa.nome) ? pessoa.nome : (process.env.USER_NAME || 'WENRRY JOSE RODRIGUES');
  const emailPessoa = (pessoa && pessoa.email) ? pessoa.email : '';
  // A cópia vai para o email da conta (escritório) da pessoa. O EMAIL_TO do dono só vale para a conta 1.
  const emailAdmin = (pessoa && pessoa.conta_email) || (outraConta(pessoa) ? '' : (process.env.EMAIL_TO || ''));

  const destinatarios = [];
  if (emailPessoa && emailPessoa !== emailAdmin) destinatarios.push(emailPessoa);
  if (emailAdmin) destinatarios.push(emailAdmin);
  if (destinatarios.length === 0) { console.log('[EMAIL] Nenhum destinatario'); return; }

  const assunto = cor.emoji + ' [' + cor.label + '] ' + nomePessoa + ' - Processo ' + processo.numero + ' - ' + processo.tribunal;
  const html = buildHtml(processo, movimentacao, risco, nomePessoa);
  for (const para of destinatarios) {
    try {
      const via = await enviarEmail({ para, assunto, html });
      console.log('[EMAIL] Enviado para: ' + para + ' (' + via + ')');
    } catch (err) {
      console.error('[EMAIL] Erro para ' + para + ':', err.message);
    }
  }
}

async function sendWhatsApp({ processo, movimentacao, risco, pessoa }) {
  if (outraConta(pessoa)) return; // o número configurado é o do dono da plataforma
  const ZAPI_INSTANCE    = process.env.ZAPI_INSTANCE || '';
  const ZAPI_TOKEN       = process.env.ZAPI_TOKEN || '';
  const ZAPI_CLIENT_TOKEN = process.env.ZAPI_CLIENT_TOKEN || ZAPI_TOKEN;
  const ZAPI_URL         = `https://api.z-api.io/instances/${ZAPI_INSTANCE}/token/${ZAPI_TOKEN}`;
  const WA_NUMERO     = process.env.WA_NOTIFY_NUMBER || '+553499520032';

  const cor        = RISK_COLORS[risco] || RISK_COLORS.azul;
  const nomePessoa = (pessoa && pessoa.nome) ? pessoa.nome : 'WENRRY JOSE RODRIGUES';
  const data       = new Date(movimentacao.data).toLocaleString('pt-BR');
  const desc       = movimentacao.descricao.substring(0, 120);
  const appUrl     = process.env.BASE_URL || 'https://juds.wcom.udi.br';

  const aviso = risco === 'vermelho'
    ? '\n\n⚠️ *AÇÃO NECESSÁRIA!* Esta movimentação pode indicar risco. Consulte seu advogado.'
    : '';

  const msg =
    `${cor.emoji} *JudicialMonitor — ${cor.label}*\n\n` +
    `👤 *Pessoa:* ${nomePessoa}\n` +
    `📋 *Processo:* ${processo.numero}\n` +
    `🏛️ *Tribunal:* ${processo.tribunal}\n` +
    `📅 *Data:* ${data}\n\n` +
    `📝 *Movimentação:*\n${desc}` +
    aviso +
    `\n\n🔗 ${appUrl}`;

  try {
    const axios = require('axios');
    await axios.post(`${ZAPI_URL}/send-text`, {
      phone: WA_NUMERO,
      message: msg
    }, {
      headers: { 'Content-Type': 'application/json', 'Client-Token': ZAPI_CLIENT_TOKEN },
      timeout: 10000
    });
    console.log('[WHATSAPP] Notificação enviada para ' + WA_NUMERO);
  } catch (err) {
    console.error('[WHATSAPP] Erro:', err.message);
  }
}

async function sendSMS({ processo, movimentacao, risco, pessoa }) {
  if (outraConta(pessoa)) return; // o número configurado é o do dono da plataforma
  if (!process.env.TWILIO_ACCOUNT_SID || !process.env.TWILIO_AUTH_TOKEN) {
    console.log('[SMS] Credenciais Twilio nao configuradas');
    return;
  }
  const cor = RISK_COLORS[risco] || RISK_COLORS.azul;
  const nomePessoa = (pessoa && pessoa.nome) ? pessoa.nome : (process.env.USER_NAME || 'WENRRY');
  const msg = cor.emoji + ' JUDICIAL MONITOR\n' + cor.label + '\nPessoa: ' + nomePessoa + '\nProcesso: ' + processo.numero + '\nTribunal: ' + processo.tribunal + '\n' + movimentacao.descricao.substring(0, 80);

  try {
    const twilio = require('twilio')(process.env.TWILIO_ACCOUNT_SID, process.env.TWILIO_AUTH_TOKEN);
    const params = { body: msg, to: process.env.SMS_TO };
    if (process.env.TWILIO_MESSAGING_SERVICE_SID) {
      params.messagingServiceSid = process.env.TWILIO_MESSAGING_SERVICE_SID;
    } else {
      params.from = process.env.TWILIO_FROM;
    }
    await twilio.messages.create(params);
    console.log('[SMS] Enviado com sucesso');
  } catch (err) {
    console.error('[SMS] Erro:', err.message);
  }
}

async function dispararWebhooks(evento, payload, contaId = 1) {
  try {
    const { query } = require('../database/db');
    const axios = require('axios');
    const { rows } = await query(`SELECT * FROM webhooks WHERE ativo=1 AND $1 = ANY(eventos) AND COALESCE(conta_id, 1) = $2`, [evento, contaId]);
    for (const wh of rows) {
      axios.post(wh.url, { evento, payload, timestamp: new Date().toISOString() },
        { timeout: 5000, headers: { 'X-WCOM-Event': evento, ...(wh.secret ? { 'X-WCOM-Secret': wh.secret } : {}) } }
      ).catch(() => {});
    }
  } catch {}
}

// Telegram (grátis): vai para os usuários do escritório da pessoa que ligaram a conversa com o bot.
async function sendTelegram({ processo, movimentacao, risco, pessoa }) {
  try {
    const { query } = require('../database/db');
    const cor = RISK_COLORS[risco] || RISK_COLORS.azul;
    const texto = [
      cor.emoji + ' ' + cor.label,
      (pessoa && pessoa.nome) ? 'Pessoa: ' + pessoa.nome : null,
      'Processo: ' + processo.numero + ' (' + processo.tribunal + ')',
      '',
      String((movimentacao && movimentacao.descricao) || '').slice(0, 900),
      '',
      'Abrir o painel: https://juds.wcom.udi.br',
    ].filter(l => l !== null).join('\n');
    await require('./telegram').enviarParaConta(query, parseInt(pessoa && pessoa.conta_id) || 1, texto);
  } catch (e) { console.error('[TELEGRAM] aviso falhou:', e.message); }
}

async function notificar(dados) {
  const evento = dados.risco === 'vermelho' ? 'bloqueio' :
    dados.movimentacao?.ia?.alvara_determinado ? 'alvara' :
    dados.movimentacao?.descricao?.toLowerCase().includes('sentença') ? 'sentenca' : 'movimentacao';
  await Promise.all([
    sendEmail(dados),
    sendTelegram(dados),
    sendSMS(dados),
    sendWhatsApp(dados),
    dispararWebhooks(evento, { processo: dados.processo?.numero, risco: dados.risco, tribunal: dados.processo?.tribunal }, parseInt(dados.pessoa?.conta_id) || 1),
  ]);
}

module.exports = { notificar, sendEmail, sendSMS, sendWhatsApp, dispararWebhooks };
