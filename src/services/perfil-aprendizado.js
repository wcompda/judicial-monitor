// 🧠📋 Aprendizado por usuário: o Juds monta uma "regra" (perfil) de CADA advogado a partir
// dos processos DELE e do que ele marca como bom/ruim (👍/👎). Com o tempo o perfil se autocorrige
// e as dicas saem no jeito dele. NADA de um usuário vaza para outro (tudo filtrado por conta_id).
//
// "Aprender de todos" sem vazar: quando o advogado marca uma dica como "deu certo" E escolhe
// compartilhar, o texto é ANONIMIZADO (tira número de processo, nome, CPF/CNPJ, valor e data) e vira
// uma "tese por área" que pode ajudar os outros — sem nenhum dado de cliente.
// Nada aqui é parecer jurídico; é rascunho para o advogado decidir.
const MAX_PERFIL = 2500;

const datasDe = (t) => new Set(String(t || '').match(/\b\d{2}\/\d{2}\/\d{4}\b/g) || []);

// Tira tudo que identifica alguém/algum processo. Usado antes de guardar uma tese compartilhada.
function anonimizar(texto) {
  return String(texto || '')
    .replace(/\d{7}-\d{2}\.\d{4}\.\d\.\d{2}\.\d{4}/g, '[processo]')      // número CNJ formatado
    .replace(/\b\d{20}\b/g, '[processo]')                                 // número CNJ só dígitos
    .replace(/\b\d{3}\.\d{3}\.\d{3}-\d{2}\b/g, '[cpf]')                   // CPF
    .replace(/\b\d{2}\.\d{3}\.\d{3}\/\d{4}-\d{2}\b/g, '[cnpj]')           // CNPJ
    .replace(/R\$\s?[\d.]+(?:,\d{2})?/g, '[valor]')                       // dinheiro
    .replace(/\b\d{2}\/\d{2}\/\d{4}\b/g, '[data]')                        // data
    .replace(/\b(?:[A-ZÁÉÍÓÚÂÊÔÃÕÇ]{2,}\s+){1,5}[A-ZÁÉÍÓÚÂÊÔÃÕÇ]{2,}\b/g, '[nome]') // nomes em CAIXA ALTA (partes no eproc)
    .replace(/\s+/g, ' ').trim();
}

async function prepararTabelas(query) {
  await query(`CREATE TABLE IF NOT EXISTS perfil_aprendizado (
    conta_id INTEGER PRIMARY KEY,
    texto TEXT NOT NULL,
    versao INTEGER NOT NULL DEFAULT 1,
    atualizado_em TIMESTAMPTZ DEFAULT NOW()
  )`);
  await query(`CREATE TABLE IF NOT EXISTS feedback_dica (
    id SERIAL PRIMARY KEY,
    conta_id INTEGER NOT NULL,
    processo_id TEXT,
    voto TEXT NOT NULL,
    nota TEXT,
    created_at TIMESTAMPTZ DEFAULT NOW()
  )`);
  // Teses anonimizadas por área (aprende de todos, sem dado de cliente). conta_origem só para auditoria.
  await query(`CREATE TABLE IF NOT EXISTS teses_area (
    id SERIAL PRIMARY KEY,
    area TEXT NOT NULL,
    texto TEXT NOT NULL,
    conta_origem INTEGER,
    created_at TIMESTAMPTZ DEFAULT NOW()
  )`);
}

// O advogado marca a dica: 👍 'bom' / 👎 'ruim'. É isto que autocorrige o perfil dele.
// Se 'bom' e compartilhar=true, guarda a versão ANONIMIZADA como tese da área.
async function registrarFeedback(query, contaId, { processoId, voto, nota, area, compartilhar, textoDica } = {}) {
  if (!['bom', 'ruim'].includes(voto)) throw new Error('Diga se a dica foi boa (👍) ou ruim (👎)');
  await prepararTabelas(query);
  await query(`INSERT INTO feedback_dica (conta_id, processo_id, voto, nota) VALUES ($1,$2,$3,$4)`,
    [contaId, processoId || null, voto, nota ? String(nota).slice(0, 500) : null]);
  if (voto === 'bom' && compartilhar && textoDica && area) {
    const limpo = anonimizar(textoDica).slice(0, 1200);
    await query(`INSERT INTO teses_area (area, texto, conta_origem) VALUES ($1,$2,$3)`, [area, limpo, contaId]);
  }
  return { ok: true };
}

// Teses anonimizadas de uma área (de todos os usuários), para ajudar a dica. Sem dado de cliente.
async function tesesDaArea(query, area, limite = 5) {
  await prepararTabelas(query);
  const { rows } = await query(`SELECT texto FROM teses_area WHERE area = $1 ORDER BY id DESC LIMIT ${+limite || 5}`, [area]);
  return rows.map(r => r.texto);
}

// Trava do perfil: emojis por linha, tem o cabeçalho e nenhuma data inventada (fora das fontes).
function perfilAceitavel(texto, fontes) {
  const t = String(texto || '');
  if (!t || !t.includes('📋')) return false;
  for (const l of t.split('\n').filter(s => s.trim())) if (!/^\p{Extended_Pictographic}/u.test(l.trim())) return false;
  const permitidas = datasDe(fontes);
  return [...datasDe(t)].every(d => permitidas.has(d));
}

function pedidoPerfil(fichas, feedback) {
  return [
    'Você monta o PERFIL de trabalho de um advogado, para personalizar as sugestões do sistema.',
    'Use SÓ os dados abaixo (processos dele e o que ele marcou como bom/ruim). NÃO invente.',
    'Regras: português simples, um emoji no início de CADA linha, no máximo 12 linhas.',
    'Comece com "📋 Perfil do(a) advogado(a):" e inclua: áreas que mais aparecem, tipos de argumento',
    'que funcionaram (marcados como bons), postura em acordo, e o que evitar (marcados como ruins).',
    'Não cite número de processo, nome de parte, CPF/CNPJ nem valor. Responda só com o perfil.',
    '', 'PROCESSOS (resumos):', String(fichas || '').slice(0, 3500),
    '', 'FEEDBACK DO ADVOGADO:', String(feedback || '(ainda sem feedback)').slice(0, 1500),
  ].join('\n');
}

// Monta/atualiza o perfil de UMA conta, só com os dados dela. `ia` injetável para teste.
async function atualizarPerfil(query, contaId, opcoes = {}) {
  await prepararTabelas(query);
  // Só processos e feedback DESTA conta (privacidade).
  const { rows: fichas } = await query(
    `SELECT texto FROM processo_memoria WHERE conta_id = $1 ORDER BY atualizado_em DESC LIMIT 40`, [contaId]);
  const { rows: fbs } = await query(
    `SELECT voto, nota FROM feedback_dica WHERE conta_id = $1 ORDER BY id DESC LIMIT 30`, [contaId]);
  if (!fichas.length && !fbs.length) return { mudou: false, motivo: 'sem dados ainda' };
  const textoFichas = fichas.map(f => f.texto).join('\n---\n');
  const textoFb = fbs.map(f => `- ${f.voto === 'bom' ? '👍' : '👎'} ${f.nota || ''}`).join('\n');
  const ia = opcoes.ia || ((pedido) => require('./memoria-processo')._chamarIA(pedido));
  const novo = await ia(pedidoPerfil(textoFichas, textoFb));
  if (!novo || !perfilAceitavel(novo, `${textoFichas}\n${textoFb}`)) return { mudou: false, motivo: 'IA não passou na trava' };
  const { rows: [atual] } = await query(`SELECT versao FROM perfil_aprendizado WHERE conta_id = $1`, [contaId]);
  const versao = atual ? atual.versao + 1 : 1;
  await query(
    `INSERT INTO perfil_aprendizado (conta_id, texto, versao, atualizado_em) VALUES ($1,$2,$3,NOW())
     ON CONFLICT (conta_id) DO UPDATE SET texto = $2, versao = $3, atualizado_em = NOW()`,
    [contaId, novo.slice(0, MAX_PERFIL), versao]);
  return { mudou: true, versao, texto: novo.slice(0, MAX_PERFIL) };
}

async function lerPerfil(query, contaId) {
  await prepararTabelas(query);
  const { rows: [p] } = await query(`SELECT texto, versao, atualizado_em FROM perfil_aprendizado WHERE conta_id = $1`, [contaId]);
  return p || null;
}

// Rotina: atualiza o perfil de todas as contas que têm processos (cada uma só com o que é dela).
async function atualizarTodos(opcoes = {}) {
  const { query } = opcoes.db || require('../database/db');
  await prepararTabelas(query);
  const { rows } = await query(`SELECT DISTINCT conta_id FROM conta_processos`);
  const relato = { contas: rows.length, atualizados: 0 };
  for (const { conta_id } of rows) {
    try { const r = await atualizarPerfil(query, conta_id, opcoes); if (r.mudou) relato.atualizados++; } catch (_) { /* segue */ }
  }
  return relato;
}

module.exports = { anonimizar, prepararTabelas, registrarFeedback, tesesDaArea, perfilAceitavel, atualizarPerfil, lerPerfil, atualizarTodos, pedidoPerfil };
