// 💡 Inteligência do Juds: a partir da ficha do processo, a IA grátis (Nemotron/DeepSeek) dá uma
// DICA DE ACORDO em português simples e sugere TERMOS para buscar jurisprudência.
// Trava dura: a IA NÃO cita súmula nem precedente (número de REsp, HC etc.) — isso seria invenção.
// Jurisprudência de verdade vem só de FONTE OFICIAL (STJ e TJMG), por links de busca que o Juds monta.
// Nada aqui é parecer jurídico: é rascunho para o advogado conferir. Serve para todas as áreas.
const MAX = 2200;

const datasDe = (t) => new Set(String(t || '').match(/\b\d{2}\/\d{2}\/\d{4}\b/g) || []);

// Descobre a área pelo texto da ficha, para a dica e os termos ficarem no assunto certo.
const AREAS = [
  { area: 'Consumidor/Bancário', re: /consumidor|banc[aá]ri|cart[aã]o|consignad|empr[eé]stimo|seguro|telefon|vivo|tim|claro|financ|RMC|RCC/i },
  { area: 'Família/Sucessões', re: /invent[aá]rio|fam[ií]lia|heran[çc]a|esp[oó]lio|divórcio|alimento|guarda|uni[aã]o est[aá]vel/i },
  { area: 'Execução/Leilão', re: /execu[çc][aã]o|penhora|leil[aã]o|arremat|aliena[çc][aã]o fiduci|busca e apreens/i },
  { area: 'Criminal', re: /criminal|den[uú]ncia|inqu[eé]rito|habeas|peculato|furto|estelionato/i },
  { area: 'Licitações', re: /licita[çc][aã]o|preg[aã]o|dispensa|14\.133|contrato administrativo/i },
  { area: 'Tributário/Fiscal', re: /tribut|fiscal|execu[çc][aã]o fiscal|d[ií]vida ativa|PGFN|ICMS|ISS|Simples/i },
];
function areaDe(texto) { return (AREAS.find(a => a.re.test(String(texto || ''))) || { area: 'Cível geral' }).area; }

// Links de BUSCA em fonte oficial (não são precedentes prontos: abrem a pesquisa com os termos).
function linksJurisprudencia(termos) {
  const q = encodeURIComponent(String(termos || '').trim().slice(0, 160));
  return [
    { fonte: 'STJ (acórdãos)', url: `https://scon.stj.jus.br/SCON/pesquisar.jsp?b=ACOR&livre=${q}` },
    { fonte: 'STJ (Jurisprudência em Teses)', url: `https://scon.stj.jus.br/SCON/jt/?pesquisa=${q}` },
    { fonte: 'TJMG (jurisprudência)', url: `https://www5.tjmg.jus.br/jurisprudencia/formEspelhoAcordao.do` },
  ];
}

// Trava: a dica tem de ter cabeçalho e aviso, um emoji por linha, nenhuma data nova e NENHUM
// precedente/súmula citado pela IA (esses só valem vindos da busca oficial).
function dicaAceitavel(texto, fontes) {
  const t = String(texto || '');
  if (!t || !t.includes('🤝') || !t.includes('⚠️')) return false;
  for (const l of t.split('\n').filter(s => s.trim())) if (!/^\p{Extended_Pictographic}/u.test(l.trim())) return false;
  const permitidas = datasDe(fontes);
  if (![...datasDe(t)].every(d => permitidas.has(d))) return false;
  if (/s[úu]mula\s*n?[ºo.]?\s*\d+/i.test(t)) return false;            // súmula inventada
  if (/\b(REsp|AgRg|AgInt|AREsp|EDcl|HC|RE|ARE|RHC)\b\s*\.?\s*\d/i.test(t)) return false; // precedente inventado
  return true;
}

function pedidoDica(area, ficha, perfil, teses) {
  const linhas = [
    `Você é assistente de um escritório de advocacia. Área: ${area}.`,
    'Com base SÓ nos fatos da FICHA abaixo, escreva um rascunho curto para o advogado conferir.',
    'Regras obrigatórias:',
    '1) Português do Brasil simples. Um emoji no início de CADA linha. No máximo 14 linhas.',
    '2) NÃO invente fato, data, valor nem resultado. NÃO cite súmula, número de REsp, HC ou qualquer precedente.',
    '3) Estrutura exata:',
    '   "🤝 Dica de acordo:" 2 a 4 linhas (quando vale propor acordo, faixa de proposta se houver valor na ficha, e um argumento).',
    '   "💡 Ideia para o(a) Dr(a):" 1 a 3 linhas no estilo "e se você usasse este argumento/texto/lei...", no jeito do PERFIL quando houver.',
    '   "🔎 Buscar jurisprudência sobre:" 1 linha com 3 a 6 palavras-chave para pesquisar (sem citar caso).',
    '   "⚠️ Aviso:" 1 linha dizendo que é rascunho da IA, não é parecer, e o advogado decide.',
    '4) Responda só com essas linhas.',
  ];
  if (perfil) linhas.push('', 'PERFIL DO ADVOGADO (use o estilo e o que funciona para ele):', String(perfil).slice(0, 1500));
  if (teses && teses.length) linhas.push('', 'TESES QUE JÁ DERAM CERTO NESTA ÁREA (anônimas, use como inspiração):', teses.slice(0, 5).map(x => `- ${x}`).join('\n').slice(0, 1500));
  linhas.push('', 'FICHA:', String(ficha || '').slice(0, 2500));
  return linhas.join('\n');
}

const termosDaDica = (t) => ((String(t).match(/🔎[^:]*:\s*(.+)/) || [])[1] || '').trim();

// Gera a dica. `ia` é injetável para teste; por padrão usa as IAs grátis da memória.
async function sugerirDica(processo, ficha, opcoes = {}) {
  const area = areaDe(`${ficha}\n${processo && processo.assunto || ''}\n${processo && processo.classe || ''}`);
  const ia = opcoes.ia || (async (pedido) => {
    const mem = require('./memoria-processo');
    // Reaproveita o chamador das IAs grátis pela via da ficha: montamos um "pedido" direto.
    return mem._chamarIA ? mem._chamarIA(pedido) : null;
  });
  const texto = await ia(pedidoDica(area, ficha, opcoes.perfil, opcoes.teses), ficha);
  if (!texto || !dicaAceitavel(texto, ficha)) return null;
  const termos = termosDaDica(texto) || area;
  return { area, texto: texto.slice(0, MAX), termos, links: linksJurisprudencia(termos), usouPerfil: !!opcoes.perfil };
}

module.exports = { areaDe, linksJurisprudencia, dicaAceitavel, sugerirDica, pedidoDica, termosDaDica };
