// 🛡️ Sentinela de segurança do Juds.
// Roda todo dia: acha invasor e age. Política do dono (06/12/2026): "só ataque inequívoco".
//  - AUTO-APAGA apenas o que é 100% ataque (payload no número de processo: URL, IP de metadados,
//    SQL, path traversal, markers de XSS) ou conta trial cujo ÚNICO conteúdo são esses ataques.
//  - SUSPEITO (e-mail descartável, sem processo real, sem payload): só BLOQUEIA e avisa o dono.
//  - A conta 1 (dono) nunca é tocada. Conta paga (pago_ate futuro) nunca é apagada.
//  - Sempre guarda evidência (tabela seguranca_log) e avisa o dono no Telegram + e-mail.

// ── Lista única de domínios de e-mail descartável (usada aqui e no cadastro) ──────
const DOMINIOS_DESCARTAVEIS = new Set([
  'mailinator.com', 'guerrillamail.com', 'guerrillamail.info', 'sharklasers.com', 'grr.la',
  '10minutemail.com', '10minutemail.net', 'tempmail.com', 'temp-mail.org', 'yopmail.com',
  'trashmail.com', 'getnada.com', 'dispostable.com', 'fakeinbox.com', 'maildrop.cc',
  'throwawaymail.com', 'mailnesia.com', 'mohmal.com', 'emailondeck.com', 'mintemail.com',
  'mytemp.email', 'moakt.com', 'tempr.email', 'discard.email', 'spamgourmet.com',
  'mailcatch.com', '1secmail.com', '1secmail.org', '1secmail.net', 'byom.de', 'cock.li',
  'anonbox.net', 'tempinbox.com', 'spam4.me', 'mvrht.net', 'trbvm.com', 'inboxbear.com',
  'example.com', 'example.org', 'test.com', 'teste.com',
  'aahzz.com', 'euploading.com', // observados em ataque (06/12/2026)
]);
const PADRAO_DESCARTAVEL = /(^|[.-])(temp[\w-]*mail|tempmail|trash[\w-]*mail|fake[\w-]*mail|throwaway|disposab|mailinator|guerrilla|yopmail|sharklasers|1secmail|10minute|getnada|maildrop|mohmal|dispostable|fakeinbox|mailcatch|tempr|discard)/i;

function emailDescartavel(email) {
  const e = String(email || '').toLowerCase().trim();
  const dom = e.split('@')[1];
  if (!dom) return false;
  if (DOMINIOS_DESCARTAVEIS.has(dom)) return true;
  if (PADRAO_DESCARTAVEL.test(dom)) return true;
  return false;
}

// ── Detecção de ataque no número de processo (inequívoco) ─────────────────────────
const PAYLOAD = /(https?:\/\/|www\.|:\/\/|\.\.\/|\.\.\\|\/etc\/|passwd|127\.0\.0\.1|169\.254\.169\.254|0\.0\.0\.0|localhost|<\s*script|<\s*img|union\s+select|select\s+.+\s+from|or\s+['"]?1['"]?\s*=|'\s*or\s*'|--\s|;\s*drop|drop\s+table|\$\{|\{\{|%2e%2e|xp_cmdshell)/i;

function ehPayloadMalicioso(numero) {
  const s = String(numero || '');
  if (!s) return false;
  if (PAYLOAD.test(s)) return true;
  if (/[<>'"`;\\=]/.test(s)) return true; // markers de XSS/SQLi/traversal — nunca existem num CNJ
  return false;
}

function ehCnjValido(numero) {
  const s = String(numero || '').trim();
  if (!/^[0-9][0-9.\-\s]*$/.test(s)) return false; // só dígitos, ponto, traço, espaço
  const d = s.replace(/\D/g, '');
  return d.length >= 15 && d.length <= 20;
}

async function prepararTabela(query) {
  await query(`CREATE TABLE IF NOT EXISTS seguranca_log (
    id SERIAL PRIMARY KEY,
    criado_em TIMESTAMPTZ DEFAULT NOW(),
    tipo TEXT,
    detalhe JSONB
  )`);
}

async function registrar(query, tipo, detalhe) {
  try { await query(`INSERT INTO seguranca_log (tipo, detalhe) VALUES ($1, $2)`, [tipo, JSON.stringify(detalhe)]); } catch (e) { console.error('[SENTINELA] log falhou:', e.message); }
}

// opinião curta da IA para o relatório (não apaga nada; só ajuda o dono a decidir)
async function opiniaoIA(resumo) {
  try {
    const chamar = require('./memoria-processo')._chamarIA;
    const r = await chamar(`Você é um analista de segurança. Em 1 frase curta (máx 20 palavras), diga se esta conta parece invasor/robô/fake ou cliente real, e por quê: ${resumo}`, {});
    return (r || '').trim().slice(0, 200);
  } catch (e) { return ''; }
}

// Faz a varredura. apagar=false => dry-run (não altera nada).
async function varrer(opcoes = {}) {
  const apagar = opcoes.apagar !== false;
  const { query } = opcoes.db || require('../database/db');
  await prepararTabela(query);

  const relato = { quando: new Date().toISOString(), modo: apagar ? 'ativo' : 'dry-run', invasoras_apagadas: [], processos_maliciosos_apagados: [], suspeitos_bloqueados: [], erros: [] };

  const contas = (await query(`SELECT id, nome, email, status, plano, pago_ate FROM contas WHERE id <> 1 ORDER BY id`)).rows;

  for (const c of contas) {
    try {
      const procs = (await query(`
        SELECT p.id, p.numero, (SELECT COUNT(*) FROM movimentacoes m WHERE m.processo_id = p.id) AS movs
        FROM processos p JOIN conta_processos cp ON cp.processo_id = p.id AND cp.conta_id = $1`, [c.id])).rows;
      const maliciosos = procs.filter(p => ehPayloadMalicioso(p.numero));
      const reais = procs.filter(p => ehCnjValido(p.numero) && Number(p.movs) > 0);
      const paga = c.pago_ate && new Date(c.pago_ate) > new Date();

      // CASO 1 — conta INVASORA: só ataque, nenhum processo real, não paga => apaga tudo
      if (maliciosos.length > 0 && reais.length === 0 && !paga) {
        const usuarios = (await query(`SELECT id, nome, usuario, email FROM usuarios WHERE conta_id = $1`, [c.id])).rows;
        const evidencia = { conta: c, usuarios, processos: procs };
        await registrar(query, 'invasora_apagada', evidencia);
        if (apagar) {
          const ids = procs.map(p => p.id);
          const exclusivos = ids.length ? (await query(`SELECT processo_id FROM conta_processos WHERE processo_id = ANY($1) GROUP BY processo_id HAVING COUNT(*) = 1`, [ids])).rows.map(r => r.processo_id) : [];
          await query(`DELETE FROM processo_memoria WHERE processo_id = ANY($1)`, [exclusivos]);
          await query(`DELETE FROM movimentacoes WHERE processo_id = ANY($1)`, [exclusivos]);
          await query(`DELETE FROM conta_processos WHERE conta_id = $1`, [c.id]);
          await query(`DELETE FROM processos WHERE id = ANY($1)`, [exclusivos]);
          await query(`DELETE FROM usuarios WHERE conta_id = $1`, [c.id]);
          await query(`DELETE FROM contas WHERE id = $1`, [c.id]);
        }
        relato.invasoras_apagadas.push({ id: c.id, nome: c.nome, email: c.email, payloads: maliciosos.map(m => m.numero) });
        continue;
      }

      // CASO 2 — conta real/mista com algum processo-payload avulso => apaga só o payload, mantém a conta
      if (maliciosos.length > 0) {
        for (const m of maliciosos) {
          await registrar(query, 'processo_malicioso_apagado', { conta_id: c.id, processo: m });
          if (apagar) {
            const soDela = (await query(`SELECT COUNT(*) q FROM conta_processos WHERE processo_id = $1`, [m.id])).rows[0].q;
            await query(`DELETE FROM conta_processos WHERE processo_id = $1 AND conta_id = $2`, [m.id, c.id]);
            if (Number(soDela) <= 1) {
              await query(`DELETE FROM processo_memoria WHERE processo_id = $1`, [m.id]);
              await query(`DELETE FROM movimentacoes WHERE processo_id = $1`, [m.id]);
              await query(`DELETE FROM processos WHERE id = $1`, [m.id]);
            }
          }
          relato.processos_maliciosos_apagados.push({ conta_id: c.id, numero: m.numero });
        }
      }

      // CASO 3 — SUSPEITO (e-mail descartável, sem processo real, sem payload) => só BLOQUEIA e avisa
      if (maliciosos.length === 0 && reais.length === 0 && !paga && c.status !== 'bloqueada' && emailDescartavel(c.email)) {
        const ia = await opiniaoIA(`nome="${c.nome}" email="${c.email}" status="${c.status}" processos=${procs.length} reais=0`);
        await registrar(query, 'suspeito_bloqueado', { conta: c, opiniao_ia: ia });
        if (apagar) await query(`UPDATE contas SET status = 'bloqueada' WHERE id = $1`, [c.id]);
        relato.suspeitos_bloqueados.push({ id: c.id, nome: c.nome, email: c.email, opiniao_ia: ia });
      }
    } catch (e) {
      relato.erros.push(`conta ${c.id}: ${e.message}`);
    }
  }

  // avisa o dono se houve qualquer ação
  const agiu = relato.invasoras_apagadas.length + relato.processos_maliciosos_apagados.length + relato.suspeitos_bloqueados.length;
  if (agiu > 0) {
    const linhas = [];
    relato.invasoras_apagadas.forEach(x => linhas.push(`🔴 Invasor APAGADO: ${x.nome} (${x.email}) — payloads: ${x.payloads.join(' | ').slice(0, 120)}`));
    relato.processos_maliciosos_apagados.forEach(x => linhas.push(`🧨 Processo-ataque apagado na conta ${x.conta_id}: ${x.numero}`));
    relato.suspeitos_bloqueados.forEach(x => linhas.push(`🟡 Suspeito BLOQUEADO (não apagado): ${x.nome} (${x.email})${x.opiniao_ia ? ' — IA: ' + x.opiniao_ia : ''}`));
    if (relato.erros.length) linhas.push(`⚠️ Erros: ${relato.erros.join(' ; ').slice(0, 150)}`);
    try { await require('./assinaturas').avisarDono('🛡️ Sentinela do Juds agiu hoje', linhas); } catch (e) { console.error('[SENTINELA] aviso falhou:', e.message); }
  }

  return relato;
}

module.exports = { varrer, emailDescartavel, ehPayloadMalicioso, ehCnjValido, DOMINIOS_DESCARTAVEIS };
