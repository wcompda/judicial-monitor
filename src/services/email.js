// Envio de email do Juds: avisos de publicação e senha temporária.
// 1) Conta dos avisos por SMTP (entrega para qualquer destinatário). No Railway a porta de SMTP é
//    bloqueada: o teste de conexão do início marca isso e o envio pula direto para o Resend.
// 2) Resend por HTTPS. No plano grátis, sem domínio verificado, só entrega ao email do dono da conta.
const nodemailer = require('nodemailer');
const https = require('https');

let smtpFunciona = null; // null = ainda não testado

function transporteSmtp() {
  return nodemailer.createTransport({
    service: 'gmail',
    auth: { user: process.env.EMAIL_USER, pass: process.env.EMAIL_PASSWORD },
    connectionTimeout: 15000, greetingTimeout: 15000, socketTimeout: 20000,
  });
}

function smtpConfigurado() {
  return !!(process.env.EMAIL_USER && process.env.EMAIL_PASSWORD);
}

// Diagnóstico do início: só abre a conexão, não envia nada.
async function testarSmtp() {
  if (!smtpConfigurado()) { smtpFunciona = false; console.log('[EMAIL] conta de avisos: não configurada'); return; }
  try {
    await transporteSmtp().verify();
    smtpFunciona = true;
    console.log('[EMAIL] conta de avisos: conexão OK');
  } catch (e) {
    smtpFunciona = false;
    console.error('[EMAIL] conta de avisos: conexão FALHOU —', e.code || e.message, '(envios vão pelo Resend)');
  }
}

const REMETENTE_PADRAO_RESEND = 'onboarding@resend.dev';

function enviarPeloResend({ para, assunto, html }, remetente) {
  const corpo = JSON.stringify({ from: 'JudicialMonitor <' + remetente + '>', to: [para], subject: assunto, html });
  return new Promise((resolve, reject) => {
    const r = https.request({
      hostname: 'api.resend.com', path: '/emails', method: 'POST', timeout: 20000,
      headers: { 'Authorization': `Bearer ${process.env.RESEND_API_KEY}`, 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(corpo) },
    }, (resp) => {
      let d = ''; resp.on('data', c => d += c);
      resp.on('end', () => resp.statusCode < 300 ? resolve(d) : reject(new Error('Resend ' + resp.statusCode)));
    });
    r.on('timeout', () => r.destroy(new Error('Resend sem resposta')));
    r.on('error', reject); r.write(corpo); r.end();
  });
}

// Envia para UM destinatário. Devolve por onde saiu; lança erro se nenhum caminho entregou.
async function enviarEmail({ para, assunto, html }) {
  const erros = [];
  if (smtpConfigurado() && smtpFunciona !== false) {
    try {
      await transporteSmtp().sendMail({ from: '"JudicialMonitor" <' + process.env.EMAIL_USER + '>', to: para, subject: assunto, html });
      return 'conta de avisos';
    } catch (e) { erros.push('conta de avisos: ' + (e.code || e.message)); }
  }
  if (process.env.RESEND_API_KEY) {
    // Com domínio verificado (RESEND_FROM) entrega a qualquer destinatário. Se esse remetente for
    // recusado, tenta o remetente padrão, que pelo menos entrega ao dono da conta.
    const proprio = process.env.RESEND_FROM;
    if (proprio) {
      try { await enviarPeloResend({ para, assunto, html }, proprio); return 'Resend, ' + proprio; }
      catch (e) { erros.push(proprio + ': ' + e.message); }
    }
    try { await enviarPeloResend({ para, assunto, html }, REMETENTE_PADRAO_RESEND); return 'Resend, remetente padrão'; }
    catch (e) { erros.push(e.message); }
  }
  throw new Error(erros.length ? erros.join(' | ') : 'nenhum serviço de email configurado');
}

module.exports = { enviarEmail, testarSmtp };
