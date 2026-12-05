// 🧠 Memória viva do processo: uma ficha por processo que o Nemotron (NVIDIA, grátis) reescreve
// sozinho todo dia com tudo o que o Juds leu de novo (DJEN, DataJud, pauta de audiências, chave).
// "Aprender" aqui é isto: a ficha guarda o que já se sabe e cada novidade é juntada a ela,
// sem esquecer o que veio antes. Não é treino de modelo.
// Travas: a IA só pode usar fatos que estão na ficha ou nas novidades; datas citadas têm de existir
// nas fontes; se a IA falhar ou inventar data, a ficha antiga continua e a novidade entra no fim, crua.
// Toda versão anterior fica guardada (processo_memoria_hist) para conferir e desfazer.
const MAX_FICHA = 3500;
const MAX_NOVIDADES = 25;

async function prepararTabelas(query) {
  await query(`CREATE TABLE IF NOT EXISTS processo_memoria (
    processo_id TEXT PRIMARY KEY,
    texto TEXT NOT NULL,
    versao INTEGER NOT NULL DEFAULT 1,
    atualizado_em TIMESTAMPTZ DEFAULT NOW(),
    ultima_mov_id INTEGER DEFAULT 0
  )`);
  await query(`CREATE TABLE IF NOT EXISTS processo_memoria_hist (
    id SERIAL PRIMARY KEY,
    processo_id TEXT NOT NULL,
    versao INTEGER NOT NULL,
    texto TEXT NOT NULL,
    por TEXT,
    created_at TIMESTAMPTZ DEFAULT NOW()
  )`);
}

const datasDe = (t) => new Set(String(t || '').match(/\b\d{2}\/\d{2}\/\d{4}\b/g) || []);

function fichaInicial(p) {
  return [
    `⚖️ Processo ${p.numero} (${p.tribunal || 'tribunal não informado'})`,
    p.classe ? `📂 Classe: ${p.classe}` : null,
    p.assunto ? `🏷️ Assunto: ${p.assunto}` : null,
    p.partes ? `👥 Partes: ${String(p.partes).slice(0, 200)}` : null,
    '📌 Situação agora: ainda sem novidades lidas.',
    '🗓️ Próximas datas: nenhuma conhecida.',
    '🧭 O que fazer agora: aguardar; o Juds confere sozinho todo dia.',
  ].filter(Boolean).join('\n');
}

// Pede ao Nemotron a ficha nova. Devolve null se não houver chave, se falhar ou se a trava reprovar.
async function reescreverComNemotron(fichaAntiga, novidades) {
  const chave = process.env.NVIDIA_API_KEY;
  if (!chave) return null;
  const modelos = (process.env.NVIDIA_MODELOS || 'nvidia/nemotron-3.5-lightning-30b-a3b,nvidia/nemotron-3-ultra-550b-a55b').split(',').map(s => s.trim()).filter(Boolean);
  const textoNovidades = novidades.map(n => `- ${n.data || ''} ${String(n.descricao || '').replace(/\s+/g, ' ').slice(0, 600)}`).join('\n');
  const pedido = [
    'Você mantém a ficha de um processo judicial para um escritório de advocacia. Atualize a FICHA juntando as NOVIDADES.',
    'Regras obrigatórias:',
    '1) Português do Brasil simples. Um emoji no início de cada linha. No máximo 18 linhas.',
    '2) Use SÓ fatos da ficha e das novidades. Não invente data, prazo, valor, nome nem resultado. Não dê opinião jurídica.',
    '3) Mantenha estas linhas: "⚖️ Processo ...", "📌 Situação agora:", "🗓️ Próximas datas:", "🧭 O que fazer agora:", e uma "🕓 Linha do tempo:" com os fatos mais importantes (mais novo primeiro, no máximo 6).',
    '4) Data que já passou sai de "Próximas datas" e vai para a linha do tempo.',
    '5) Responda só com a ficha.',
    '', 'FICHA ATUAL:', fichaAntiga, '', 'NOVIDADES:', textoNovidades,
  ].join('\n');
  const permitidas = new Set([...datasDe(fichaAntiga), ...datasDe(textoNovidades)]);
  for (const modelo of modelos) {
    try {
      const r = await fetch('https://integrate.api.nvidia.com/v1/chat/completions', {
        method: 'POST',
        headers: { Authorization: `Bearer ${chave}`, 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify({
          model: modelo, temperature: 0.1, max_tokens: 1500,
          messages: [{ role: 'system', content: '/no_think' }, { role: 'user', content: pedido }],
          chat_template_kwargs: { enable_thinking: false },
        }),
        signal: AbortSignal.timeout(60000),
      });
      if (!r.ok) continue;
      const j = await r.json();
      const t = String(j?.choices?.[0]?.message?.content || '').replace(/<think>[\s\S]*?<\/think>/gi, '').trim();
      if (!t || !t.includes('📌') || !t.includes('🧭')) continue;
      // Trava: nenhuma data pode aparecer do nada.
      const inventadas = [...datasDe(t)].filter(d => !permitidas.has(d));
      if (inventadas.length) continue;
      return t.slice(0, MAX_FICHA);
    } catch (_) { /* tenta o próximo modelo */ }
  }
  return null;
}

function juntarSemIA(fichaAntiga, novidades) {
  const linhas = novidades.map(n => `🆕 ${n.data || ''} ${String(n.descricao || '').split('\n')[0].slice(0, 200)}`);
  return `${fichaAntiga}\n${linhas.join('\n')}`.slice(-MAX_FICHA);
}

// Atualiza a ficha de UM processo com as movimentações novas desde a última vez.
async function atualizarProcesso(query, processo, opcoes = {}) {
  await prepararTabelas(query);
  const { rows: [atual] } = await query(`SELECT * FROM processo_memoria WHERE processo_id = $1`, [processo.id]);
  const desde = atual ? atual.ultima_mov_id : 0;
  const { rows: novas } = await query(
    `SELECT id, data, descricao FROM movimentacoes WHERE processo_id = $1 AND id > $2 ORDER BY id LIMIT ${MAX_NOVIDADES}`,
    [processo.id, desde]);
  if (atual && !novas.length) return { processo_id: processo.id, mudou: false };
  const antiga = atual ? atual.texto : fichaInicial(processo);
  if (!novas.length) {
    await query(`INSERT INTO processo_memoria (processo_id, texto) VALUES ($1,$2) ON CONFLICT (processo_id) DO NOTHING`, [processo.id, antiga]);
    return { processo_id: processo.id, mudou: true, por: 'inicial' };
  }
  const reescrever = opcoes.reescrever || reescreverComNemotron;
  const daIA = await reescrever(antiga, novas);
  const nova = daIA || juntarSemIA(antiga, novas);
  const por = daIA ? 'nemotron' : 'sem-ia';
  const ultima = novas[novas.length - 1].id;
  const versao = atual ? atual.versao + 1 : 1;
  if (atual) await query(`INSERT INTO processo_memoria_hist (processo_id, versao, texto, por) VALUES ($1,$2,$3,'anterior')`, [processo.id, atual.versao, atual.texto]);
  await query(
    `INSERT INTO processo_memoria (processo_id, texto, versao, ultima_mov_id, atualizado_em) VALUES ($1,$2,$3,$4,NOW())
     ON CONFLICT (processo_id) DO UPDATE SET texto = $2, versao = $3, ultima_mov_id = $4, atualizado_em = NOW()`,
    [processo.id, nova, versao, ultima]);
  return { processo_id: processo.id, mudou: true, por, versao, novidades: novas.length };
}

// Rotina diária: passa em todos os processos acompanhados por alguma conta.
async function atualizarTodas(opcoes = {}) {
  const { query } = opcoes.db || require('../database/db');
  await prepararTabelas(query);
  const { rows } = await query(
    `SELECT DISTINCT p.id, p.numero, p.tribunal, p.classe, p.assunto, p.partes
     FROM processos p JOIN conta_processos cp ON cp.processo_id = p.id ORDER BY p.numero`);
  const relato = { processos: rows.length, atualizados: 0, com_ia: 0, sem_ia: 0, erros: [] };
  for (const p of rows) {
    try {
      const r = await atualizarProcesso(query, p, opcoes);
      if (r.mudou) { relato.atualizados++; if (r.por === 'nemotron') relato.com_ia++; if (r.por === 'sem-ia') relato.sem_ia++; }
    } catch (e) { relato.erros.push(`${p.numero}: ${e.message}`); }
  }
  return relato;
}

module.exports = { atualizarTodas, atualizarProcesso, reescreverComNemotron, fichaInicial, juntarSemIA, prepararTabelas };
