const axios = require('axios');
require('dotenv').config();

const BASE_URL = 'https://api-publica.datajud.cnj.jus.br';
const API_KEY = process.env.DATAJUD_API_KEY || 'APIKey cDZHYzlZa0JadVREZDJCendQbXY6SkJlTzNjLV9TRENyQk1RdnFKZGRQdw==';

// Corrige mojibake clássico: UTF-8 bytes reinterpretados como Latin-1
// Ex: "Ã©" (U+00C3 U+00A9) → bytes [C3 A9] → "é" em UTF-8
function fixMojibake(s) {
  if (!s || typeof s !== 'string') return s || '';
  if (!/[À-ÿ]/.test(s)) return s; // sem Latin Extended, sem necessidade
  try {
    const bytes = Buffer.from(s, 'latin1');
    const fixed = bytes.toString('utf8');
    if (!fixed.includes('�') && fixed !== s) return fixed;
  } catch {}
  return s;
}

// POST com fallback de encoding: tenta UTF-8, cai em latin1 se necessário
async function safePost(url, body, viaPonte = false) {
  // Ponte no Brasil (HostGator): o CNJ não responde a chamadas vindas do servidor no exterior.
  const ponte = viaPonte && process.env.CNJ_RELAY_URL && process.env.CNJ_RELAY_TOKEN;
  const m = ponte && url.match(/\/(api_publica_[a-z0-9-]+)\/_search$/);
  const res = m
    ? await axios.post(`${process.env.CNJ_RELAY_URL}?alvo=datajud&indice=${m[1]}`, body, { headers: { 'Content-Type': 'application/json', 'X-Relay-Token': process.env.CNJ_RELAY_TOKEN, 'X-DataJud-Auth': headers.Authorization }, timeout: 45000, responseType: 'arraybuffer' })
    : await axios.post(url, body, { headers, timeout: 10000, responseType: 'arraybuffer' });
  const buf = Buffer.from(res.data);
  const asUtf8 = buf.toString('utf8');
  // Se UTF-8 produziu replacement chars, tenta latin1
  if (asUtf8.includes('�')) {
    try {
      return JSON.parse(buf.toString('latin1'));
    } catch {}
  }
  return JSON.parse(asUtf8);
}

// Índices dos principais tribunais
const TRIBUNAIS = [
  { codigo: 'tjsp', nome: 'TJSP - São Paulo' },
  { codigo: 'tjrj', nome: 'TJRJ - Rio de Janeiro' },
  { codigo: 'tjmg', nome: 'TJMG - Minas Gerais' },
  { codigo: 'tjrs', nome: 'TJRS - Rio Grande do Sul' },
  { codigo: 'tjpr', nome: 'TJPR - Paraná' },
  { codigo: 'tjsc', nome: 'TJSC - Santa Catarina' },
  { codigo: 'tjba', nome: 'TJBA - Bahia' },
  { codigo: 'tjgo', nome: 'TJGO - Goiás' },
  { codigo: 'tjpe', nome: 'TJPE - Pernambuco' },
  { codigo: 'tjce', nome: 'TJCE - Ceará' },
  { codigo: 'tjma', nome: 'TJMA - Maranhão' },
  { codigo: 'tjmt', nome: 'TJMT - Mato Grosso' },
  { codigo: 'tjms', nome: 'TJMS - Mato Grosso do Sul' },
  { codigo: 'tjpa', nome: 'TJPA - Pará' },
  { codigo: 'trf1', nome: 'TRF1 - 1ª Região' },
  { codigo: 'trf2', nome: 'TRF2 - 2ª Região' },
  { codigo: 'trf3', nome: 'TRF3 - 3ª Região' },
  { codigo: 'trf4', nome: 'TRF4 - 4ª Região' },
  { codigo: 'trf5', nome: 'TRF5 - 5ª Região' },
  { codigo: 'tst', nome: 'TST - Tribunal Superior do Trabalho' },
  { codigo: 'stj', nome: 'STJ - Superior Tribunal de Justiça' },
];

const headers = {
  'Authorization': API_KEY.startsWith('APIKey') ? API_KEY : `APIKey ${API_KEY}`,
  'Content-Type': 'application/json'
};

async function buscarPorNome(nome, tribunal) {
  try {
    const body = {
      query: {
        bool: {
          should: [
            { match: { 'partes.nome': { query: nome, operator: 'and' } } },
            { match: { 'partes.nome': nome } }
          ],
          minimum_should_match: 1
        }
      },
      size: 20,
      sort: [{ 'dataAjuizamento': { order: 'desc' } }]
    };

    const url = `${BASE_URL}/api_publica_${tribunal}/_search`;
    const data = await safePost(url, body);

    return (data.hits?.hits || []).map(hit => normalizeProcesso(hit._source, tribunal));
  } catch (err) {
    console.error(`Erro ao buscar em ${tribunal}:`, err.message);
    return [];
  }
}

async function buscarPorCpf(cpf, tribunal) {
  const cpfLimpo = cpf.replace(/\D/g, '');
  try {
    const body = {
      query: {
        nested: {
          path: 'partes',
          query: {
            bool: {
              should: [
                { match: { 'partes.documento.valor': cpfLimpo } },
                { match: { 'partes.cpf': cpfLimpo } }
              ],
              minimum_should_match: 1
            }
          }
        }
      },
      size: 20,
      sort: [{ 'dataAjuizamento': { order: 'desc' } }]
    };

    const url = `${BASE_URL}/api_publica_${tribunal}/_search`;
    const data = await safePost(url, body);
    return (data.hits?.hits || []).map(hit => normalizeProcesso(hit._source, tribunal));
  } catch {
    return [];
  }
}

async function buscarPorNumero(numero) {
  const numeroLimpo = numero.replace(/\D/g, '');
  const resultados = [];

  for (const t of TRIBUNAIS) {
    try {
      const body = {
        query: { match: { 'numeroProcesso': numero } },
        size: 5
      };
      const url = `${BASE_URL}/api_publica_${t.codigo}/_search`;
      const data = await safePost(url, body);
      const hits = (data.hits?.hits || []).map(h => normalizeProcesso(h._source, t.codigo));
      resultados.push(...hits);
      if (resultados.length > 0) break;
    } catch {}
  }

  return resultados;
}

async function buscarMovimentacoes(numero, tribunal) {
  try {
    const body = {
      query: { match: { 'numeroProcesso': numero } },
      size: 1
    };
    const url = `${BASE_URL}/api_publica_${tribunal}/_search`;
    const data = await safePost(url, body, true);
    const hit = data.hits?.hits?.[0]?._source;
    if (!hit) return [];
    return (hit.movimentos || []).map(m => ({
      data: m.dataHora || m.data,
      descricao: fixMojibake(m.nome || m.complementosTabelados?.map(c => c.descricao).join(', ') || 'Movimentação registrada'),
      codigo: m.codigo
    }));
  } catch (err) {
    console.error(`Erro ao buscar movimentações:`, err.message);
    return [];
  }
}

async function buscarTodosProcessos(nome, cpf) {
  console.log(`Buscando processos para: ${nome}${cpf ? ` (CPF: ${cpf})` : ''}`);
  const todos = [];
  const idsVistos = new Set();

  for (const t of TRIBUNAIS) {
    console.log(`  -> Consultando ${t.nome}...`);
    const porNome = await buscarPorNome(nome, t.codigo);
    const porCpf = cpf ? await buscarPorCpf(cpf, t.codigo) : [];

    for (const p of [...porNome, ...porCpf]) {
      if (!idsVistos.has(p.id)) {
        idsVistos.add(p.id);
        todos.push(p);
      }
    }
    await new Promise(r => setTimeout(r, 200));
  }

  console.log(`Total encontrado: ${todos.length} processos`);
  return todos;
}

function normalizeProcesso(source, tribunal) {
  return {
    id: `${tribunal}_${source.numeroProcesso}`,
    numero: source.numeroProcesso || '',
    tribunal: tribunal.toUpperCase(),
    classe: fixMojibake(source.classe?.nome || ''),
    assunto: fixMojibake(source.assuntos?.map(a => a.nome).join(', ') || ''),
    situacao: fixMojibake(source.movimentos?.[0]?.nome || 'Em andamento'),
    partes: JSON.stringify((source.partes || []).map(p => ({ ...p, nome: fixMojibake(p.nome || '') }))),
    valor_causa: source.valorCausa || 0,
    data_distribuicao: source.dataAjuizamento || '',
    ultima_movimentacao: source.movimentos?.[0]?.dataHora || '',
    movimentos: source.movimentos || []
  };
}

module.exports = { buscarTodosProcessos, buscarPorNumero, buscarMovimentacoes, TRIBUNAIS };
