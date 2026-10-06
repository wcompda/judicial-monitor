// Assinaturas do Juds: confere no Asaas o que cada escritório pagou, atualiza validade e plano,
// e avisa o dono da plataforma (email + Telegram) a cada pagamento novo e a cada cadastro novo.
const { query } = require('../database/db');
const asaas = require('./asaas');
const { enviarEmail } = require('./email');
const { enviarParaConta } = require('./telegram');

const PLANOS = {
  advogado: { nome: 'Advogado', preco: 28.90, pessoas: 10 },
  escritorio: { nome: 'Escritório', preco: 58.90, pessoas: null },
};
const reais = (v) => 'R$ ' + Number(v).toFixed(2).replace('.', ',');
const dataBr = (iso) => String(iso || '').slice(0, 10).split('-').reverse().join('/');
const esc = (s) => String(s || '').replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

// Assunto do email ao dono: sem emoji de dinheiro e sem "+1 ... pagou". Em 05/10/2026 o Gmail não entregou
// "💰 +1 cliente pagou no Juds Brasil" (o Resend aceitou e a mensagem sumiu), e entregou na hora o assunto simples.
function assuntoDoEmail(titulo) {
  const limpo = String(titulo).replace(/^[^A-Za-zÀ-ÿ0-9+]+/, '').replace(/ no Juds Brasil$/, '')
    .replace(/^\+1 cliente pagou/, 'pagamento recebido').replace(/^\+1 escritório novo/, 'escritório novo cadastrado');
  return 'Juds Brasil: ' + limpo;
}

// Recado para o dono da plataforma (conta 1). Nunca derruba quem chamou.
async function avisarDono(titulo, linhas) {
  try {
    const texto = [titulo, ...linhas, '', 'Painel: https://juds.wcom.udi.br/conta.html'].join('\n');
    const { rows: [dono] } = await query(`SELECT email FROM contas WHERE id = 1`);
    if (dono && dono.email) {
      const html = `<div style="font-family:Arial,sans-serif;max-width:520px;margin:0 auto;color:#0f172a">`
        + `<div style="background:#166534;color:#fff;padding:18px 20px;border-radius:12px 12px 0 0;font-size:18px"><b>${esc(titulo)}</b></div>`
        + `<div style="border:1px solid #e2e8f0;border-top:0;padding:18px 20px;border-radius:0 0 12px 12px">`
        + linhas.map(l => `<p style="margin:0 0 8px">${esc(l)}</p>`).join('')
        + `<a href="https://juds.wcom.udi.br/conta.html" style="display:block;background:#1e40af;color:#fff;text-align:center;padding:12px;border-radius:8px;text-decoration:none;font-weight:bold;margin-top:12px">Abrir o painel</a></div></div>`;
      await enviarEmail({ para: dono.email, assunto: assuntoDoEmail(titulo), html }).catch(e => console.error('[ASSINATURAS] email ao dono falhou:', e.message));
    }
    await enviarParaConta(query, 1, texto);
  } catch (e) { console.error('[ASSINATURAS] aviso ao dono falhou:', e.message); }
}

async function totais() {
  const { rows: [t] } = await query(`
    SELECT COUNT(*) FILTER (WHERE id <> 1 AND status <> 'bloqueada' AND pago_ate > NOW() AND pago_ate < NOW() + INTERVAL '10 years') AS pagantes,
           COUNT(*) FILTER (WHERE id <> 1) AS escritorios FROM contas`);
  return { pagantes: parseInt(t.pagantes) || 0, escritorios: parseInt(t.escritorios) || 0 };
}

// Confere UMA conta no Asaas. Atualiza validade/plano e avisa o dono se entrou pagamento novo.
async function conferirConta(conta) {
  const fimDoTeste = conta.trial_ate ? new Date(new Date(conta.trial_ate).getTime() - 3 * 3600e3).toISOString().slice(0, 10) : null;
  const automatico = await conferirAutomatico(conta);
  const auto = conta.pix_automatico_id ? { clienteId: conta.asaas_customer_id, autorizacaoId: conta.pix_automatico_id, assinaturaId: automatico.assinaturaId } : null;
  const s = await asaas.situacaoDaConta(conta.id, fimDoTeste, auto);
  if (!s.pagoAte) return { pago: false, pagamentos: 0, automatico: automatico.status };
  const plano = s.ultimoValor >= PLANOS.escritorio.preco - 0.01 ? 'escritorio' : 'advogado';
  // Vale até o fim do dia (horário de Brasília) da data calculada.
  await query(`UPDATE contas SET pago_ate = ($1::date + INTERVAL '1 day' + INTERVAL '3 hours'), plano = $2,
               status = CASE WHEN status = 'bloqueada' THEN status ELSE 'ativa' END WHERE id = $3`, [s.pagoAte, plano, conta.id]);
  // Marca primeiro, avisa depois: se duas conferências chegarem juntas, só uma avisa.
  const { rows: marcou } = await query(
    `UPDATE contas SET pagamentos_avisados = $1 WHERE id = $2 AND COALESCE(pagamentos_avisados, 0) < $1 RETURNING nome, email`, [s.pagamentos, conta.id]);
  if (marcou.length) {
    const t = await totais();
    await avisarDono(`💰 +1 cliente pagou no Juds Brasil`, [
      `Escritório: ${marcou[0].nome}` + (marcou[0].email ? ` (${marcou[0].email})` : ''),
      `Plano ${PLANOS[plano].nome} · ${reais(s.ultimoValor)} · pagamento nº ${s.pagamentos} desta conta`,
      `Acesso liberado até ${dataBr(s.pagoAte)}`,
      `Agora são ${t.pagantes} escritório(s) pagando, de ${t.escritorios} cadastrado(s).`,
    ]);
  }
  return { pago: s.pagoAte >= asaas.hoje(), pagamentos: s.pagamentos, valida_ate: s.pagoAte, plano: PLANOS[plano].nome, automatico: automatico.status };
}

// Pix Automático: lê no Asaas se a autorização do cliente está ligada e avisa o dono quando muda.
const AUTOMATICO_ENCERRADO = ['CANCELLED', 'REFUSED', 'EXPIRED'];
async function conferirAutomatico(conta) {
  const atual = { status: conta.pix_automatico_status || null, assinaturaId: conta.pix_automatico_assinatura || null };
  if (!conta.pix_automatico_id || AUTOMATICO_ENCERRADO.includes(atual.status)) return atual;
  try {
    const a = await asaas.lerAutomatico(conta.pix_automatico_id);
    if (!a.status) return atual;
    const { rows: mudou } = await query(
      `UPDATE contas SET pix_automatico_status = $1, pix_automatico_assinatura = COALESCE($2, pix_automatico_assinatura)
       WHERE id = $3 AND COALESCE(pix_automatico_status, '') <> $1 RETURNING nome, email`, [a.status, a.subscriptionId || null, conta.id]);
    if (mudou.length && a.status === 'ACTIVE')
      await avisarDono('🔁 Pix Automático ligado no Juds Brasil', [
        `Escritório: ${mudou[0].nome}` + (mudou[0].email ? ` (${mudou[0].email})` : ''),
        'A mensalidade passa a ser paga sozinha, todo mês, pelo banco do cliente.']);
    // Nunca chegou a ligar (o QR venceu sem pagamento ou o banco não confirmou): é só um recado, nada foi desligado.
    if (mudou.length && AUTOMATICO_ENCERRADO.includes(a.status) && atual.status !== 'ACTIVE')
      await avisarDono('ℹ️ Pix Automático não foi concluído no Juds Brasil', [
        `Escritório: ${mudou[0].nome}` + (mudou[0].email ? ` (${mudou[0].email})` : ''),
        'O cliente gerou o QR Code do Pix Automático, mas não pagou por ele ou não autorizou no banco dentro de 1 hora.',
        'Nada foi cobrado por esse QR e nada foi desligado. Ele pode tentar de novo quando quiser.']);
    else if (mudou.length && AUTOMATICO_ENCERRADO.includes(a.status))
      await avisarDono('⚠️ Pix Automático desligado no Juds Brasil', [
        `Escritório: ${mudou[0].nome}` + (mudou[0].email ? ` (${mudou[0].email})` : ''),
        a.status === 'REFUSED' ? 'O banco do cliente não confirmou a autorização.' : 'A autorização foi encerrada. As próximas mensalidades voltam a depender do Pix normal.']);
    return { status: a.status, assinaturaId: a.subscriptionId || atual.assinaturaId };
  } catch (e) { console.error(`[ASSINATURAS] pix automático da conta ${conta.id}:`, e.status || '', e.message); return atual; }
}

// Para quais contas o Pix Automático aparece: PIX_AUTOMATICO=todos, ou uma lista de contas ("3,7") em fase de teste.
function automaticoLiberado(contaId) {
  const v = String(process.env.PIX_AUTOMATICO || '').trim().toLowerCase();
  return v === 'todos' || v.split(',').map(s => s.trim()).includes(String(contaId));
}

// Confere todas as contas que já geraram cobrança (quem paga e fecha a tela também é liberado e avisado).
async function conferirTodas() {
  if (!asaas.configurado()) return 0;
  await query(`ALTER TABLE contas ADD COLUMN IF NOT EXISTS pagamentos_avisados INTEGER DEFAULT 0`).catch(() => {});
  const { rows } = await query(`SELECT * FROM contas WHERE id <> 1 AND asaas_customer_id IS NOT NULL ORDER BY id`);
  let conferidas = 0;
  for (const conta of rows) {
    try { await conferirConta(conta); conferidas++; }
    catch (e) { console.error(`[ASSINATURAS] conta ${conta.id}:`, e.status || '', e.message); }
  }
  return conferidas;
}

async function avisarCadastroNovo(conta) {
  const t = await totais();
  await avisarDono(`🧑‍⚖️ +1 escritório novo no Juds Brasil`, [
    `Escritório: ${conta.nome}` + (conta.email ? ` (${conta.email})` : ''),
    `Entrou em teste grátis até ${dataBr(new Date(new Date(conta.trial_ate).getTime() - 3 * 3600e3).toISOString())}.`,
    `Agora são ${t.escritorios} escritório(s) cadastrado(s), ${t.pagantes} pagando.`,
  ]);
}

module.exports = { PLANOS, conferirConta, conferirTodas, avisarCadastroNovo, avisarDono, automaticoLiberado };
