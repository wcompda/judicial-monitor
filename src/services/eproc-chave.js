// 🅰️ Leitura do processo INTEIRO com a chave (para quem NÃO é advogado: a própria parte).
// A consulta pública do eproc TJMG pede número + chave + CAPTCHA de 4 letras, sempre.
// O Juds NUNCA resolve o CAPTCHA: ele manda a imagem pelo Telegram, a PESSOA digita as letras,
// e só então o Juds abre o processo, guarda os eventos novos e o Nemotron atualiza a memória.
// A sessão do tribunal (cookies) fica cifrada no banco por no máximo 10 minutos.
const cofre = require('./cofre-chaves');

const BASE = 'https://eproc-consulta-publica-1g.tjmg.jus.br/eproc/';
const URL_FORM = BASE + 'externo_controlador.php?acao=processo_consulta_publica';
const UA = 'Mozilla/5.0 (Juds Brasil; consulta publica com chave)';
const VALIDADE_MIN = 10;
const MAX_TENTATIVAS = 3;

const ENT = { nbsp: ' ', amp: '&', lt: '<', gt: '>', quot: '"', ordf: 'ª', ordm: 'º', ccedil: 'ç', aacute: 'á', eacute: 'é', iacute: 'í', oacute: 'ó', uacute: 'ú', atilde: 'ã', otilde: 'õ', acirc: 'â', ecirc: 'ê', ocirc: 'ô', agrave: 'à' };
const texto = (h) => String(h || '').replace(/<br\s*\/?>/gi, ' ').replace(/<[^>]+>/g, ' ')
  .replace(/&([a-zA-Z]+);/g, (m, n) => ENT[n] ?? ENT[n.toLowerCase()] ?? m).replace(/&#(\d+);/g, (_, n) => String.fromCharCode(+n))
  .replace(/\s+/g, ' ').trim();

function decodificar(buf, tipo) {
  return new TextDecoder(/8859-1|latin1|1252/i.test(tipo || '') ? 'latin1' : 'utf-8').decode(buf);
}

function juntarCookies(antigos, resposta) {
  const mapa = new Map(String(antigos || '').split('; ').filter(Boolean).map(c => [c.split('=')[0], c]));
  const novos = resposta.headers.getSetCookie ? resposta.headers.getSetCookie() : [resposta.headers.get('set-cookie') || ''];
  for (const c of novos) { const par = c.split(';')[0]; if (par.includes('=')) mapa.set(par.split('=')[0], par); }
  return [...mapa.values()].join('; ');
}

// Tira da página do formulário: a imagem do CAPTCHA, os campos escondidos e o endereço de envio.
function lerFormulario(pagina) {
  const img = pagina.match(/<img[^>]*src="data:image\/(png|jpe?g|gif);base64,([A-Za-z0-9+/=]+)"[^>]*>/i);
  const escondidos = {};
  for (const [, tag] of pagina.matchAll(/<input([^>]*type="hidden"[^>]*)>/gi)) {
    const nome = (tag.match(/name="([^"]+)"/) || [])[1];
    if (nome && !(nome in escondidos)) escondidos[nome] = ((tag.match(/value="([^"]*)"/) || [])[1] || '').replace(/&amp;/g, '&');
  }
  const acao = ((pagina.match(/<form[^>]*id="frmProcessoLista"[^>]*action="([^"]+)"/i) || [])[1] || '').replace(/&amp;/g, '&');
  return {
    imagem: img ? Buffer.from(img[2], 'base64') : null,
    tipoImagem: img ? `image/${img[1]}` : null,
    escondidos, acao: acao ? BASE + acao.replace(/^\.?\//, '') : URL_FORM,
  };
}

// Eventos do processo na página de resultado: nº do evento, data/hora e descrição.
function lerEventos(pagina) {
  const out = []; const vistos = new Set();
  for (const [, tr] of pagina.matchAll(/<tr[^>]*>([\s\S]*?)<\/tr>/gi)) {
    const celulas = [...tr.matchAll(/<td[^>]*>([\s\S]*?)<\/td>/gi)].map(c => texto(c[1]));
    if (celulas.length < 3) continue;
    const n = celulas[0].match(/^(\d{1,4})$/);
    const dh = (celulas[1].match(/(\d{2}\/\d{2}\/\d{4})(?: (\d{2}:\d{2}))?/) || []);
    if (!n || !dh[1] || vistos.has(n[1])) continue;
    vistos.add(n[1]);
    out.push({ evento: +n[1], data: dh[1], hora: dh[2] || '', descricao: celulas[2].slice(0, 700) });
  }
  return out.sort((a, b) => a.evento - b.evento);
}

function situacaoDaResposta(pagina) {
  if (/c[oó]digo de confirma[cç][aã]o (inv[aá]lido|incorreto)|captcha (inv[aá]lido|incorreto)|caracteres.*n[aã]o conferem/i.test(texto(pagina))) return 'captcha_errado';
  if (/chave.{0,40}(inv[aá]lida|incorreta|n[aã]o confere)/i.test(texto(pagina))) return 'chave_errada';
  if (lerEventos(pagina).length) return 'ok';
  if (/txtInfraCaptcha/.test(pagina)) return 'captcha_errado';
  // Visto no tribunal em 05/12/2026: código aceito (página sem CAPTCHA) mas número + chave não batem.
  if (/Nenhum registro encontrado/i.test(texto(pagina))) return 'chave_errada';
  return 'desconhecida';
}

async function prepararTabelas(query) {
  await query(`CREATE TABLE IF NOT EXISTS leituras_chave (
    id SERIAL PRIMARY KEY,
    conta_id INTEGER NOT NULL,
    processo_id TEXT NOT NULL,
    chat_id TEXT NOT NULL,
    sessao_cifrada TEXT,
    tentativas INTEGER DEFAULT 0,
    status TEXT DEFAULT 'esperando',
    created_at TIMESTAMPTZ DEFAULT NOW()
  )`);
  await query(`CREATE TABLE IF NOT EXISTS eventos_eproc_vistos (
    conta_id INTEGER NOT NULL,
    processo_id TEXT NOT NULL,
    evento INTEGER NOT NULL,
    created_at TIMESTAMPTZ DEFAULT NOW(),
    PRIMARY KEY (conta_id, processo_id, evento)
  )`);
}

// Abre o formulário no tribunal e devolve a sessão + a imagem do CAPTCHA.
async function abrirFormulario(rede = fetch) {
  const r = await rede(URL_FORM, { headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(60000) });
  const pagina = decodificar(await r.arrayBuffer(), r.headers.get('content-type'));
  const form = lerFormulario(pagina);
  if (!form.imagem) throw new Error('o tribunal não mostrou o código de confirmação; tente de novo mais tarde');
  return { ...form, cookies: juntarCookies('', r) };
}

// 1º passo: pede ao Telegram que a pessoa digite o CAPTCHA.
async function iniciarLeitura({ query, contaId, processoId, chatId, rede, telegram }) {
  await prepararTabelas(query);
  const chave = await cofre.lerChave(query, contaId, processoId);
  if (!chave) throw new Error('Este processo ainda não tem chave guardada no Juds');
  const { rows: [p] } = await query(`SELECT numero FROM processos WHERE id = $1`, [processoId]);
  const form = await abrirFormulario(rede);
  await query(`UPDATE leituras_chave SET status = 'trocada' WHERE chat_id = $1 AND status = 'esperando'`, [String(chatId)]);
  await query(
    `INSERT INTO leituras_chave (conta_id, processo_id, chat_id, sessao_cifrada) VALUES ($1,$2,$3,$4)`,
    [contaId, processoId, String(chatId), cofre.cifrar(JSON.stringify({ cookies: form.cookies, escondidos: form.escondidos, acao: form.acao }))]);
  const tg = telegram || require('./telegram');
  await tg.enviarFoto(chatId, form.imagem, form.tipoImagem,
    `🔐 Para o Juds abrir o processo ${p ? p.numero : ''} com a sua chave, o tribunal pede este código.\n✍️ Responda aqui só com as 4 letras/números da imagem (vale ${VALIDADE_MIN} minutos).\n🤖 O Juds não lê o código sozinho: quem digita é você.`);
  return true;
}

// 2º passo: a pessoa respondeu o código. Abre o processo, grava eventos novos e atualiza a memória.
async function concluirLeitura({ query, chatId, codigo, rede = fetch, telegram, reescrever }) {
  await prepararTabelas(query);
  const { rows: [l] } = await query(
    `SELECT * FROM leituras_chave WHERE chat_id = $1 AND status = 'esperando' AND created_at > NOW() - INTERVAL '${VALIDADE_MIN} minutes' ORDER BY id DESC LIMIT 1`,
    [String(chatId)]);
  if (!l) return { tratado: false };
  const tg = telegram || require('./telegram');
  const sessao = JSON.parse(cofre.decifrar(l.sessao_cifrada));
  const chave = await cofre.lerChave(query, l.conta_id, l.processo_id);
  const { rows: [p] } = await query(`SELECT * FROM processos WHERE id = $1`, [l.processo_id]);
  const corpo = new URLSearchParams({
    ...sessao.escondidos, txtNumProcesso: p.numero, txtNumChave: chave, txtNumChaveDocumento: '', txtStrParte: '',
    txtInfraCaptcha: String(codigo).trim(), sbmNovo: 'Consultar',
  });
  const r = await rede(sessao.acao, {
    method: 'POST', body: corpo, redirect: 'follow', signal: AbortSignal.timeout(90000),
    headers: { 'User-Agent': UA, 'Content-Type': 'application/x-www-form-urlencoded', Cookie: sessao.cookies, Referer: URL_FORM },
  });
  const pagina = decodificar(await r.arrayBuffer(), r.headers.get('content-type'));
  const situacao = situacaoDaResposta(pagina);
  if (situacao !== 'ok') {
    const tentativas = l.tentativas + 1;
    await query(`UPDATE leituras_chave SET status = 'falhou', tentativas = $2 WHERE id = $1`, [l.id, tentativas]);
    if (situacao === 'desconhecida') {
      // Página que o Juds não reconhece: não gasta as tentativas da pessoa à toa.
      console.error('[CHAVE] resposta do tribunal em formato desconhecido para', p.numero);
      await tg.enviarTelegram(chatId, '⚠️ O tribunal respondeu numa página que o Juds ainda não sabe ler. A equipe foi avisada. 🔗 Você pode abrir o processo direto no eproc pelo painel.');
    } else if (situacao === 'chave_errada') {
      await tg.enviarTelegram(chatId, '🔑❌ O tribunal não aceitou a chave deste processo. Confira a chave no papel do fórum e grave de novo no Juds.');
    } else if (tentativas < MAX_TENTATIVAS) {
      await tg.enviarTelegram(chatId, '❌ O código não conferiu. 🔁 Mando outra imagem agora.');
      await iniciarLeitura({ query, contaId: l.conta_id, processoId: l.processo_id, chatId, rede, telegram: tg });
      await query(`UPDATE leituras_chave SET tentativas = $2 WHERE chat_id = $1 AND status = 'esperando'`, [String(chatId), tentativas]);
    } else {
      await tg.enviarTelegram(chatId, '⏸️ Três tentativas sem sucesso. Peça de novo com /atualizar quando puder.');
    }
    return { tratado: true, situacao };
  }
  await query(`UPDATE leituras_chave SET status = 'lida', sessao_cifrada = NULL WHERE id = $1`, [l.id]);
  const eventos = lerEventos(pagina);
  let novos = 0;
  for (const e of eventos) {
    const { rowCount } = await query(`INSERT INTO eventos_eproc_vistos (conta_id, processo_id, evento) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING`, [l.conta_id, p.id, e.evento]);
    if (!rowCount) continue;
    novos++;
    // conta_id: lido com a chave desta conta, só ela vê.
    await query(`INSERT INTO movimentacoes (processo_id, data, descricao, tipo, risco, notificado, conta_id) VALUES ($1,$2,$3,'eproc_chave','azul',1,$4)`,
      [p.id, e.data, `📄 Evento ${e.evento} (${e.data}${e.hora ? ' ' + e.hora : ''}): ${e.descricao}`, l.conta_id]);
  }
  const memoria = require('./memoria-processo');
  await memoria.atualizarProcesso(query, p, reescrever ? { reescrever, contaId: l.conta_id } : { contaId: l.conta_id });
  const { rows: [m] } = await query(`SELECT texto FROM processo_memoria WHERE processo_id = $1 AND conta_id = $2`, [p.id, l.conta_id]);
  await tg.enviarTelegram(chatId, [
    `✅ Processo ${p.numero} aberto com a sua chave.`,
    `📄 ${eventos.length} evento(s) lidos, ${novos} novo(s).`,
    '', m ? m.texto : '',
  ].join('\n'));
  return { tratado: true, situacao, eventos: eventos.length, novos };
}

module.exports = { iniciarLeitura, concluirLeitura, lerFormulario, lerEventos, situacaoDaResposta, prepararTabelas, abrirFormulario };
