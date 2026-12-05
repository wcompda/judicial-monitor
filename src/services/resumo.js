// Resumo das 8h e das 18h: cada escritório recebe um recado, com novidade ou sem.
// É a prova de que o robô conferiu; silêncio nunca vira dúvida.
const { query } = require('../database/db');
const { enviarEmail } = require('./email');
const { enviarParaConta } = require('./telegram');

const CONTAS_LIBERADAS = `
  SELECT c.* FROM contas c
  WHERE c.id = 1 OR (c.status <> 'bloqueada' AND GREATEST(COALESCE(c.trial_ate, 'epoch'), COALESCE(c.pago_ate, 'epoch')) > NOW())
  ORDER BY c.id`;

const esc = (s) => String(s || '').replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const primeiraLinha = (s) => String(s || '').split('\n')[0].slice(0, 140);

async function montarResumo(conta, agora = new Date()) {
  const desde = conta.ultimo_resumo_em || new Date(agora.getTime() - 12 * 3600 * 1000);
  const { rows: [tot] } = await query(
    `SELECT COUNT(*) AS processos FROM conta_processos WHERE conta_id = $1`, [conta.id]);
  const { rows: [pes] } = await query(
    `SELECT COUNT(*) AS pessoas FROM pessoas WHERE COALESCE(conta_id, 1) = $1 AND ativo = 1`, [conta.id]);
  const { rows: novas } = await query(
    `SELECT p.numero, p.tribunal, m.risco, m.data, m.descricao
     FROM movimentacoes m JOIN conta_processos cp ON cp.processo_id = m.processo_id AND cp.conta_id = $1
     JOIN processos p ON p.id = m.processo_id
     WHERE m.created_at > $2 AND m.created_at > cp.created_at AND (m.conta_id IS NULL OR m.conta_id = cp.conta_id)
     ORDER BY CASE m.risco WHEN 'vermelho' THEN 1 WHEN 'amarelo' THEN 2 WHEN 'verde' THEN 3 ELSE 4 END, m.created_at DESC`,
    [conta.id, desde]);
  const { rows: [ult] } = await query(`SELECT valor FROM config WHERE chave IN ('ultima_leitura_diario', 'ultima_verificacao') ORDER BY (chave = 'ultima_leitura_diario') DESC LIMIT 1`);
  const hora = agora.toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit', timeZone: 'America/Sao_Paulo' });
  const dia = agora.toLocaleDateString('pt-BR', { timeZone: 'America/Sao_Paulo' });
  const conferido = ult && ult.valor && new Date(ult.valor).getTime() > 0
    ? new Date(ult.valor).toLocaleString('pt-BR', { timeZone: 'America/Sao_Paulo', day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' })
    : null;
  const bolinha = { vermelho: '🔴', amarelo: '🟡', verde: '🟢', azul: '🔵' };
  const cabecalho = `Juds Brasil — conferência das ${hora} de ${dia}`;
  const linhaBase = `${tot.processos} processo(s) e ${pes.pessoas} pessoa(s) acompanhados.` + (conferido ? ` Última leitura do Diário: ${conferido}.` : '');
  const assunto = novas.length
    ? `🏛️ Juds ${hora}: ${novas.length} novidade(s) nos seus processos`
    : `🏛️ Juds ${hora}: conferido, nada novo`;

  const itens = novas.slice(0, 8);
  const texto = [cabecalho, linhaBase, '',
    novas.length ? `Novidades desde o último recado: ${novas.length}` : 'Nenhuma publicação nova desde o último recado. Está tudo conferido.',
    ...itens.map(n => `${bolinha[n.risco] || '🔵'} ${n.numero} (${n.tribunal}) — ${primeiraLinha(n.descricao)}`),
    novas.length > itens.length ? `… e mais ${novas.length - itens.length} no painel.` : null,
    '', 'Abrir o painel: https://juds.wcom.udi.br'].filter(l => l !== null).join('\n');

  const html = `<div style="font-family:Arial,sans-serif;max-width:560px;margin:0 auto;color:#0f172a">`
    + `<div style="background:#1e40af;color:#fff;padding:18px 20px;border-radius:12px 12px 0 0"><b>🏛️ ${esc(cabecalho)}</b></div>`
    + `<div style="border:1px solid #e2e8f0;border-top:0;padding:18px 20px;border-radius:0 0 12px 12px">`
    + `<p style="margin:0 0 12px">${esc(linhaBase)}</p>`
    + (novas.length
      ? `<p style="margin:0 0 8px"><b>Novidades desde o último recado: ${novas.length}</b></p><ul style="padding-left:18px;margin:0 0 12px">`
        + itens.map(n => `<li style="margin-bottom:6px">${bolinha[n.risco] || '🔵'} <b>${esc(n.numero)}</b> (${esc(n.tribunal)})<br>${esc(primeiraLinha(n.descricao))}</li>`).join('')
        + `</ul>` + (novas.length > itens.length ? `<p>… e mais ${novas.length - itens.length} no painel.</p>` : '')
      : `<p style="margin:0 0 12px;background:#ecfdf5;border-radius:8px;padding:12px"><b>✅ Nenhuma publicação nova desde o último recado.</b><br>Está tudo conferido.</p>`)
    + `<a href="https://juds.wcom.udi.br" style="display:block;background:#1e40af;color:#fff;text-align:center;padding:12px;border-radius:8px;text-decoration:none;font-weight:bold">Abrir o painel</a>`
    + `<p style="color:#64748b;font-size:12px;margin:12px 0 0">Você recebe este recado às 8h e às 18h, com novidade ou sem.</p></div></div>`;
  return { assunto, texto, html, novidades: novas.length };
}

// Envia o resumo a todas as contas liberadas. Devolve um relato por conta (para log e teste).
async function enviarResumos(agora = new Date()) {
  await query(`ALTER TABLE contas ADD COLUMN IF NOT EXISTS ultimo_resumo_em TIMESTAMPTZ`).catch(() => {});
  // O recado promete que foi conferido: então lê o Diário AGORA, antes de escrever.
  // Se a leitura falhar, o recado sai do mesmo jeito e mostra a hora da última leitura que deu certo.
  try { await require('./checker').lerDiarioDeTodos(); }
  catch (e) { console.error('[RESUMO] leitura do Diário antes do recado falhou:', e.message); }
  const { rows: contas } = await query(CONTAS_LIBERADAS);
  const relato = [];
  for (const conta of contas) {
    try {
      const r = await montarResumo(conta, agora);
      let email = false;
      if (conta.email) { try { await enviarEmail({ para: conta.email, assunto: r.assunto, html: r.html }); email = true; } catch (e) { console.error(`[RESUMO] email da conta ${conta.id} falhou:`, e.message); } }
      const telegram = await enviarParaConta(query, conta.id, r.texto);
      // Só avança o marco se o recado chegou por algum canal; senão as novidades voltam no próximo.
      if (email || telegram) await query(`UPDATE contas SET ultimo_resumo_em = $1 WHERE id = $2`, [agora, conta.id]);
      relato.push({ conta: conta.id, novidades: r.novidades, email, telegram });
    } catch (e) { console.error(`[RESUMO] conta ${conta.id} falhou:`, e.message); relato.push({ conta: conta.id, erro: e.message }); }
  }
  console.log(`[RESUMO] ${relato.length} conta(s): ` + relato.map(r => `#${r.conta} ${r.erro ? 'ERRO' : r.novidades + ' nov., email ' + (r.email ? 'ok' : 'não') + ', telegram ' + r.telegram}`).join(' | '));
  return relato;
}

module.exports = { enviarResumos, montarResumo };
