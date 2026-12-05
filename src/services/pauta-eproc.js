// 📅 Audiência marcada — lê a PAUTA PÚBLICA de audiências do eproc 1º grau do TJMG.
// A pauta pública não pede chave do processo, login nem CAPTCHA: é a mesma página aberta a qualquer pessoa.
// Busca pelo número do processo (uma consulta por processo, com intervalo entre elas para não pesar no tribunal).
// Quando aparece audiência nova (ou mudança de data, sala ou situação), grava uma movimentação 🟡
// (entra no recado das 8h/18h) e manda o aviso pelo Telegram na hora, escrito pelo Nemotron (NVIDIA, grátis);
// sem a chave da NVIDIA ou se ela falhar, usa um texto pronto. Nada aqui grava nada no tribunal.
const URL_PAUTA = 'https://eproc-consulta-publica-1g.tjmg.jus.br/eproc/externo_controlador.php?acao=pauta_audiencias';
const UA = 'Mozilla/5.0 (Juds Brasil; consulta publica de pauta)';
const DIAS_A_FRENTE = 180;
const INTERVALO_MS = 2500;
const RE_NUM = /\d{7}-\d{2}\.\d{4}\.\d\.\d{2}\.\d{4}/;

const dormir = (ms) => new Promise(r => setTimeout(r, ms));
const dataBR = (d) => d.toLocaleDateString('pt-BR', { timeZone: 'America/Sao_Paulo', day: '2-digit', month: '2-digit', year: 'numeric' });

// Só processos do TJMG (segmento 8, tribunal 13) no formato CNJ.
function formatarNumeroTJMG(numero) {
  const d = String(numero || '').replace(/\D/g, '');
  if (d.length !== 20 || d.slice(13, 16) !== '813') return null;
  return `${d.slice(0, 7)}-${d.slice(7, 9)}.${d.slice(9, 13)}.${d.slice(13, 14)}.${d.slice(14, 16)}.${d.slice(16)}`;
}

const ENTIDADES = {
  nbsp: ' ', amp: '&', lt: '<', gt: '>', quot: '"', ordf: 'ª', ordm: 'º', ccedil: 'ç', Ccedil: 'Ç',
  aacute: 'á', eacute: 'é', iacute: 'í', oacute: 'ó', uacute: 'ú', Aacute: 'Á', Eacute: 'É', Iacute: 'Í', Oacute: 'Ó', Uacute: 'Ú',
  atilde: 'ã', otilde: 'õ', Atilde: 'Ã', Otilde: 'Õ', acirc: 'â', ecirc: 'ê', ocirc: 'ô', Acirc: 'Â', Ecirc: 'Ê', Ocirc: 'Ô', agrave: 'à', Agrave: 'À',
};

function textoDaLinha(tr) {
  return tr.replace(/<[^>]+>/g, ' ')
    .replace(/&([a-zA-Z]+);/g, (m, n) => ENTIDADES[n] ?? m)
    .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(+n))
    .replace(/\s+/g, ' ').trim();
}

// Lê a tabela da pauta e devolve uma audiência por linha.
function lerPauta(pagina) {
  const out = [];
  for (const [, tr] of pagina.matchAll(/<tr[^>]*>([\s\S]*?)<\/tr>/gi)) {
    const t = textoDaLinha(tr);
    const m = t.match(/(\d{2}\/\d{2}\/\d{4}) (\d{2}:\d{2}).*?(\d{7}-\d{2}\.\d{4}\.\d\.\d{2}\.\d{4})/);
    if (!m) continue;
    const pegar = (re) => ((t.match(re) || [])[1] || '').trim();
    out.push({
      data: m[1], hora: m[2], numero: m[3],
      juizo: pegar(/(Ju[ií]zo d[aoe] .+?)(?: Sala:| Evento:|$)/).slice(0, 160),
      sala: pegar(/Sala: (.+?)(?: Evento:|$)/).slice(0, 60),
      evento: pegar(/Evento: (.+?)(?: Observa[cç][aã]o:|$)/).slice(0, 160),
      situacao: pegar(/\b(REDESIGNADA|DESIGNADA|CANCELADA|N[AÃ]O REALIZADA|REALIZADA)\b/),
    });
  }
  return out;
}

function decodificar(buf, tipo) {
  const latin = /8859-1|latin1|windows-1252/i.test(tipo || '');
  return new TextDecoder(latin ? 'latin1' : 'utf-8').decode(buf);
}

async function abrirSessao() {
  const r = await fetch(URL_PAUTA, { headers: { 'User-Agent': UA } });
  const cookies = (r.headers.getSetCookie ? r.headers.getSetCookie() : [r.headers.get('set-cookie') || ''])
    .map(c => c.split(';')[0]).filter(Boolean).join('; ');
  await r.arrayBuffer();
  return cookies;
}

async function consultarPorNumero(numeroFormatado, { cookies, hoje = new Date() } = {}) {
  const fim = new Date(hoje.getTime() + DIAS_A_FRENTE * 86400000);
  const corpo = new URLSearchParams({
    hdnInfraTipoPagina: '1', selConsultarPor: '2', txtProcesso: numeroFormatado,
    txtProcDataInicio: dataBR(hoje), txtProcDataTermino: dataBR(fim),
  });
  const r = await fetch(URL_PAUTA, {
    method: 'POST', body: corpo,
    headers: { 'User-Agent': UA, 'Content-Type': 'application/x-www-form-urlencoded', ...(cookies ? { Cookie: cookies } : {}) },
    signal: AbortSignal.timeout(90000),
  });
  if (!r.ok) throw new Error(`pauta respondeu ${r.status}`);
  const pagina = decodificar(await r.arrayBuffer(), r.headers.get('content-type'));
  return lerPauta(pagina).filter(a => a.numero === numeroFormatado);
}

// Chave da audiência: muda se mudar data, hora, sala ou situação (aí vira aviso novo).
const chaveDe = (a) => [a.numero, a.data, a.hora, a.sala, a.situacao].join('|');

function textoPronto(a, processo) {
  const cancelada = /CANCELADA|N[AÃ]O REALIZADA/.test(a.situacao);
  const linhas = [
    cancelada ? '📅⚠️ Audiência CANCELADA no seu processo' : '📅 Audiência marcada no seu processo',
    `⚖️ Processo: ${a.numero}`,
    `🗓️ Dia: ${a.data} às ${a.hora}`,
    a.sala ? `📍 Sala: ${a.sala}` : null,
    a.juizo ? `🏛️ ${a.juizo}` : null,
    a.evento ? `📝 ${a.evento}` : null,
    a.situacao ? `🔖 Situação: ${a.situacao}` : null,
    '',
    cancelada
      ? '🧭 O que fazer agora: confira no processo se foi marcada outra data. O Juds avisa assim que a nova aparecer na pauta.'
      : '🧭 O que fazer agora: anote na agenda, chegue 15 minutos antes com documento com foto e leve as provas do processo. Se não puder ir, avise o juízo antes da data.',
    '',
    '🔎 Fonte: pauta pública de audiências do eproc TJMG.',
  ];
  return linhas.filter(l => l !== null).join('\n');
}

// Trava do aviso: o texto da IA só vale se trouxer exatamente número, data, hora e sala lidos da pauta.
const avisoAceitavel = (t, a) => !!t && t.includes(a.numero) && t.includes(a.data) && t.includes(a.hora) && (!a.sala || t.includes(a.sala));

// Nemotron (NVIDIA, grátis) reescreve o aviso em português simples, com emojis em cada linha.
// Nunca inventa dado: recebe só os campos lidos da pauta e o texto pronto como base.
async function textoComNemotron(a, base) {
  const chave = process.env.NVIDIA_API_KEY;
  if (!chave) return null;
  const modelos = (process.env.NVIDIA_MODELOS || 'nvidia/nemotron-3.5-lightning-30b-a3b,nvidia/nemotron-3-ultra-550b-a55b').split(',').map(s => s.trim()).filter(Boolean);
  const pedido = [
    'Reescreva o aviso abaixo para um cliente de escritório de advocacia, em português do Brasil simples, curto (no máximo 10 linhas).',
    'Regras: um emoji no início de cada linha; NÃO invente nem mude nenhum dado (número, data, hora, sala, juízo, situação);',
    'mantenha a linha "O que fazer agora" e a linha da fonte; não dê opinião jurídica; responda só com o texto do aviso.',
    '', base,
  ].join('\n');
  for (const modelo of modelos) {
    try {
      const r = await fetch('https://integrate.api.nvidia.com/v1/chat/completions', {
        method: 'POST',
        headers: { Authorization: `Bearer ${chave}`, 'Content-Type': 'application/json', Accept: 'application/json' },
        // Sem "pensar em voz alta": o Nemotron 3.5 gasta os tokens raciocinando e devolve o texto vazio.
        body: JSON.stringify({
          model: modelo, temperature: 0.2, max_tokens: 1200,
          messages: [{ role: 'system', content: '/no_think' }, { role: 'user', content: pedido }],
          chat_template_kwargs: { enable_thinking: false },
        }),
        signal: AbortSignal.timeout(45000),
      });
      if (!r.ok) continue;
      const j = await r.json();
      let t = String(j?.choices?.[0]?.message?.content || '').replace(/<think>[\s\S]*?<\/think>/gi, '').trim();
      // Trava de segurança: o texto da IA só vale se trouxer exatamente o número, a data e a hora lidos.
      if (avisoAceitavel(t, a)) return t.slice(0, 1500);
    } catch (_) { /* tenta o próximo modelo */ }
  }
  return null;
}

async function prepararTabela(query) {
  await query(`CREATE TABLE IF NOT EXISTS audiencias_vistas (
    chave TEXT PRIMARY KEY,
    processo_id TEXT NOT NULL,
    data TEXT, hora TEXT, sala TEXT, situacao TEXT,
    created_at TIMESTAMPTZ DEFAULT NOW()
  )`);
}

// Rotina: confere a pauta de todos os processos do TJMG acompanhados.
// opcoes.enviar=false só lê (teste); opcoes.consultar troca a consulta (teste sem internet).
async function conferirPautas(opcoes = {}) {
  const { query } = opcoes.db || require('../database/db');
  const consultar = opcoes.consultar || consultarPorNumero;
  const enviar = opcoes.enviar !== false;
  const espera = opcoes.intervaloMs ?? INTERVALO_MS;
  await prepararTabela(query);
  const { rows: processos } = await query(`SELECT id, numero, tribunal FROM processos ORDER BY numero`);
  const tjmg = processos.map(p => ({ ...p, fmt: formatarNumeroTJMG(p.numero) })).filter(p => p.fmt);
  const relato = { processos_tjmg: tjmg.length, audiencias_lidas: 0, novas: [], erros: [] };
  if (!tjmg.length) return relato;
  let cookies = '';
  if (!opcoes.consultar) {
    try { cookies = await abrirSessao(); } catch (e) { relato.erros.push(`sessao: ${e.message}`); }
  }
  for (const [i, p] of tjmg.entries()) {
    if (i && espera) await dormir(espera);
    let achadas;
    try { achadas = await consultar(p.fmt, { cookies }); } catch (e) { relato.erros.push(`${p.fmt}: ${e.message}`); continue; }
    relato.audiencias_lidas += achadas.length;
    for (const a of achadas) {
      const chave = chaveDe(a);
      const { rowCount } = await query(
        `INSERT INTO audiencias_vistas (chave, processo_id, data, hora, sala, situacao) VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT (chave) DO NOTHING`,
        [chave, p.id, a.data, a.hora, a.sala, a.situacao]);
      if (!rowCount) continue; // já avisada
      const base = textoPronto(a, p);
      const texto = (opcoes.semIA ? null : await textoComNemotron(a, base)) || base;
      const resumoLinha = `📅 Audiência ${a.situacao || 'marcada'}: ${a.data} às ${a.hora}${a.sala ? ` · 📍 ${a.sala}` : ''}`;
      await query(
        `INSERT INTO movimentacoes (processo_id, data, descricao, tipo, risco, notificado) VALUES ($1,$2,$3,'audiencia','amarelo',$4)`,
        [p.id, a.data, `${resumoLinha}\n${texto}`, enviar ? 1 : 0]);
      let enviados = 0;
      if (enviar) {
        const { enviarParaConta } = require('./telegram');
        const { rows: contas } = await query(`SELECT conta_id FROM conta_processos WHERE processo_id = $1`, [p.id]);
        for (const c of contas) enviados += await enviarParaConta(query, c.conta_id, texto);
      }
      relato.novas.push({ numero: a.numero, data: a.data, hora: a.hora, sala: a.sala, situacao: a.situacao, telegram_enviados: enviados, texto });
    }
  }
  await query(`INSERT INTO config (chave, valor) VALUES ('ultima_pauta_eproc', $1) ON CONFLICT (chave) DO UPDATE SET valor = $1`, [new Date().toISOString()]).catch(() => {});
  return relato;
}

module.exports = { avisoAceitavel, conferirPautas, consultarPorNumero, lerPauta, formatarNumeroTJMG, textoPronto, textoComNemotron, chaveDe };
