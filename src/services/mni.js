// 🅱️ Leitura automática para ADVOGADO: serviço oficial MNI 2.2 do eproc TJMG (padrão do CNJ).
// Funciona sem CAPTCHA, então pode rodar sozinho todo dia, de dois jeitos:
//   1) login e senha do eproc; ou
//   2) certificado A1 (.pfx) — o mesmo e-CNPJ/e-CPF, que é um ARQUIVO com senha e serve
//      para autenticar sozinho (ao contrário do A3/SafeID, que pede aprovação no celular a cada uso).
// O próprio advogado grava o login OU o certificado no Juds; senha e .pfx ficam CIFRADOS
// (mesmo cofre das chaves) e nunca voltam para a tela. O A1 também pode ser enviado pelo app do celular.
// Endereço e operações conferidos no WSDL oficial em 05/12/2026. AINDA NÃO TESTADO com credencial real.
const cofre = require('./cofre-chaves');
const https = require('https');
const tls = require('tls');

const ENDERECO = process.env.MNI_TJMG_URL || 'https://eproc1g-ws.tjmg.jus.br/eproc/ws/controlador_ws.php?srv=intercomunicacao2.2';
const NS_SER = 'http://www.cnj.jus.br/servico-intercomunicacao-2.2.2/';
const NS_TIP = 'http://www.cnj.jus.br/tipos-servico-intercomunicacao-2.2.2';

const xmlEsc = (s) => String(s ?? '').replace(/[<>&"']/g, c => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;', "'": '&apos;' }[c]));
const so20 = (n) => String(n || '').replace(/\D/g, '');

function envelopeConsultarProcesso(usuario, senha, numero) {
  // Com certificado A1, a identificação vai pelo próprio certificado (TLS), então
  // idConsultante/senhaConsultante só entram quando existirem.
  const idTag = usuario ? `<tip:idConsultante>${xmlEsc(usuario)}</tip:idConsultante>` : '';
  const senhaTag = senha ? `<tip:senhaConsultante>${xmlEsc(senha)}</tip:senhaConsultante>` : '';
  return `<?xml version="1.0" encoding="UTF-8"?>
<soapenv:Envelope xmlns:soapenv="http://schemas.xmlsoap.org/soap/envelope/" xmlns:ser="${NS_SER}" xmlns:tip="${NS_TIP}">
<soapenv:Header/><soapenv:Body><ser:consultarProcesso>
${idTag}${senhaTag}
<tip:numeroProcesso>${so20(numero)}</tip:numeroProcesso>
<tip:movimentos>true</tip:movimentos><tip:incluirCabecalho>true</tip:incluirCabecalho><tip:incluirDocumentos>false</tip:incluirDocumentos>
</ser:consultarProcesso></soapenv:Body></soapenv:Envelope>`;
}

// Confere se o .pfx abre com a senha dada (sem ligar na internet). Se a senha estiver errada,
// o próprio Node recusa ("mac verify failure"). Nunca imprime a senha nem o conteúdo.
function validarCertificado(pfx, passphrase) {
  if (!pfx || !pfx.length) throw new Error('Envie o arquivo do certificado A1 (.pfx)');
  try {
    tls.createSecureContext({ pfx, passphrase: passphrase || '' });
  } catch (e) {
    throw new Error('O certificado A1 não abriu: confira se é o arquivo .pfx certo e a senha dele');
  }
  return true;
}

// Envia o SOAP usando o certificado A1 como identidade (TLS mútuo), pelo https nativo do Node.
function postComCertificado(endereco, corpo, cabecalho, pfx, passphrase) {
  const u = new URL(endereco);
  return new Promise((resolve, reject) => {
    const req = https.request({
      method: 'POST', hostname: u.hostname, port: u.port || 443, path: u.pathname + u.search,
      pfx, passphrase: passphrase || '', headers: { ...cabecalho, 'Content-Length': Buffer.byteLength(corpo) },
      timeout: 90000,
    }, (resp) => {
      const partes = [];
      resp.on('data', (d) => partes.push(d));
      resp.on('end', () => resolve({ ok: resp.statusCode >= 200 && resp.statusCode < 300, status: resp.statusCode, text: async () => Buffer.concat(partes).toString('utf8') }));
    });
    req.on('timeout', () => { req.destroy(new Error('o serviço do tribunal demorou demais')); });
    req.on('error', reject);
    req.end(corpo);
  });
}

// Lê a resposta sem depender do prefixo de namespace que o tribunal usar.
const tag = (nome) => new RegExp(`<(?:[\\w-]+:)?${nome}\\b([^>]*)>([\\s\\S]*?)</(?:[\\w-]+:)?${nome}>`, 'g');
const attr = (atributos, nome) => ((atributos.match(new RegExp(`\\b${nome}="([^"]*)"`)) || [])[1] || '');
const semTags = (s) => String(s || '').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();

function dataMNI(v) { // AAAAMMDDhhmmss -> dd/mm/aaaa hh:mm
  const m = String(v || '').match(/^(\d{4})(\d{2})(\d{2})(\d{2})?(\d{2})?/);
  return m ? { data: `${m[3]}/${m[2]}/${m[1]}`, hora: m[4] ? `${m[4]}:${m[5] || '00'}` : '' } : { data: '', hora: '' };
}

function lerResposta(xml) {
  const sucesso = (xml.match(/<(?:[\w-]+:)?sucesso>\s*(true|false)\s*</) || [])[1] === 'true';
  const mensagem = semTags((xml.match(/<(?:[\w-]+:)?mensagem>([\s\S]*?)<\/(?:[\w-]+:)?mensagem>/) || [])[1]);
  const movimentos = [];
  for (const [, atributos, corpo] of xml.matchAll(tag('movimento'))) {
    const { data, hora } = dataMNI(attr(atributos, 'dataHora'));
    const local = (corpo.match(/<(?:[\w-]+:)?movimentoLocal\b([^>]*)/) || [])[1] || '';
    const nacional = (corpo.match(/<(?:[\w-]+:)?movimentoNacional\b([^>]*)/) || [])[1] || '';
    const complementos = [...corpo.matchAll(tag('complemento'))].map(c => semTags(c[2])).filter(Boolean);
    const descricao = [attr(local, 'descricao'), ...complementos].filter(Boolean).join(' · ')
      || `Movimento nacional ${attr(nacional, 'codigoNacional')}`;
    movimentos.push({ id: attr(atributos, 'identificadorMovimento') || `${attr(atributos, 'dataHora')}-${descricao.slice(0, 40)}`, data, hora, descricao: descricao.slice(0, 700) });
  }
  return { sucesso, mensagem, movimentos };
}

async function consultarProcesso({ usuario, senha, numero, rede = fetch, pfx, passphrase, transporte = postComCertificado }) {
  const corpo = envelopeConsultarProcesso(usuario, senha, numero);
  const cabecalho = { 'Content-Type': 'text/xml; charset=utf-8', SOAPAction: `"${NS_SER}consultarProcesso"` };
  // Caminho do certificado A1: identidade pelo .pfx (TLS). Caminho do login: usuário/senha por fetch.
  const r = pfx
    ? await transporte(ENDERECO, corpo, cabecalho, pfx, passphrase)
    : await rede(ENDERECO, { method: 'POST', body: corpo, headers: cabecalho, signal: AbortSignal.timeout(90000) });
  const xml = await r.text();
  const res = lerResposta(xml);
  if (!r.ok && !res.mensagem) res.mensagem = `serviço respondeu ${r.status}`;
  return res;
}

async function prepararTabelas(query) {
  await query(`CREATE TABLE IF NOT EXISTS credenciais_mni (
    conta_id INTEGER PRIMARY KEY,
    usuario TEXT NOT NULL,
    senha_cifrada TEXT NOT NULL,
    ultimo_teste TEXT,
    updated_at TIMESTAMPTZ DEFAULT NOW()
  )`);
  await query(`CREATE TABLE IF NOT EXISTS movimentos_mni_vistos (
    conta_id INTEGER NOT NULL, processo_id TEXT NOT NULL, mov_id TEXT NOT NULL, created_at TIMESTAMPTZ DEFAULT NOW(),
    PRIMARY KEY (conta_id, processo_id, mov_id)
  )`);
  // Certificado A1 (.pfx) do advogado: arquivo e senha ficam CIFRADOS; só o administrador grava.
  await query(`CREATE TABLE IF NOT EXISTS certificados_mni (
    conta_id INTEGER PRIMARY KEY,
    usuario TEXT,
    pfx_cifrado TEXT NOT NULL,
    senha_cifrada TEXT NOT NULL,
    ultimo_teste TEXT,
    updated_at TIMESTAMPTZ DEFAULT NOW()
  )`);
}

// Grava o certificado A1. O .pfx é conferido com a senha antes de guardar; os dois ficam cifrados.
async function gravarCertificado(query, contaId, pfxBuffer, senha, usuario) {
  const pfx = Buffer.isBuffer(pfxBuffer) ? pfxBuffer : Buffer.from(String(pfxBuffer || ''), 'base64');
  validarCertificado(pfx, senha);
  await prepararTabelas(query);
  await query(
    `INSERT INTO certificados_mni (conta_id, usuario, pfx_cifrado, senha_cifrada) VALUES ($1,$2,$3,$4)
     ON CONFLICT (conta_id) DO UPDATE SET usuario = $2, pfx_cifrado = $3, senha_cifrada = $4, ultimo_teste = NULL, updated_at = NOW()`,
    [contaId, usuario ? String(usuario).trim() : null, cofre.cifrar(pfx.toString('base64')), cofre.cifrar(String(senha))]);
}

async function gravarCredencial(query, contaId, usuario, senha) {
  if (!usuario || !senha) throw new Error('Informe o usuário e a senha do eproc');
  await prepararTabelas(query);
  await query(
    `INSERT INTO credenciais_mni (conta_id, usuario, senha_cifrada) VALUES ($1,$2,$3)
     ON CONFLICT (conta_id) DO UPDATE SET usuario = $2, senha_cifrada = $3, ultimo_teste = NULL, updated_at = NOW()`,
    [contaId, String(usuario).trim(), cofre.cifrar(String(senha))]);
}

// Rotina diária: para cada conta com login de advogado, lê todos os processos TJMG dela.
async function conferirTodas(opcoes = {}) {
  const { query } = opcoes.db || require('../database/db');
  const consultar = opcoes.consultar || consultarProcesso;
  await prepararTabelas(query);
  // Junta as contas com login e as contas com certificado A1 (o certificado tem preferência).
  const { rows: porLogin } = await query(`SELECT conta_id, usuario, senha_cifrada FROM credenciais_mni`);
  const { rows: porCert } = await query(`SELECT conta_id, usuario, pfx_cifrado, senha_cifrada FROM certificados_mni`);
  const porConta = new Map();
  for (const c of porLogin) porConta.set(c.conta_id, { conta_id: c.conta_id, usuario: c.usuario, senha_cifrada: c.senha_cifrada });
  for (const c of porCert) porConta.set(c.conta_id, { conta_id: c.conta_id, usuario: c.usuario, pfx_cifrado: c.pfx_cifrado, senha_cifrada: c.senha_cifrada, cert: true });
  const contas = [...porConta.values()];
  const relato = { contas: contas.length, processos: 0, novos: 0, erros: [] };
  for (const c of contas) {
    let senha, pfx;
    try {
      senha = cofre.decifrar(c.senha_cifrada);
      if (c.cert) { pfx = Buffer.from(cofre.decifrar(c.pfx_cifrado), 'base64'); }
    } catch (e) { relato.erros.push(`conta ${c.conta_id}: ${c.cert ? 'certificado A1' : 'senha'} não abre (${e.message}); grave de novo`); continue; }
    const tabela = c.cert ? 'certificados_mni' : 'credenciais_mni';
    const { rows: processos } = await query(
      `SELECT p.* FROM processos p JOIN conta_processos cp ON cp.processo_id = p.id WHERE cp.conta_id = $1`, [c.conta_id]);
    for (const p of processos.filter(x => so20(x.numero).slice(13, 16) === '813')) {
      relato.processos++;
      let r;
      try { r = await consultar(c.cert ? { usuario: c.usuario, numero: p.numero, pfx, passphrase: senha } : { usuario: c.usuario, senha, numero: p.numero }); } catch (e) { relato.erros.push(`${p.numero}: ${e.message}`); continue; }
      await query(`UPDATE ${tabela} SET ultimo_teste = $2 WHERE conta_id = $1`, [c.conta_id, r.sucesso ? 'ok' : `falhou: ${r.mensagem}`.slice(0, 200)]);
      if (!r.sucesso) { relato.erros.push(`${p.numero}: ${r.mensagem}`); if (/senha|autentic|usu[aá]rio/i.test(r.mensagem)) break; continue; }
      for (const m of r.movimentos) {
        const { rowCount } = await query(`INSERT INTO movimentos_mni_vistos (conta_id, processo_id, mov_id) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING`, [c.conta_id, p.id, m.id]);
        if (!rowCount) continue;
        relato.novos++;
        // conta_id: lido com o login do advogado desta conta, só ela vê.
        await query(`INSERT INTO movimentacoes (processo_id, data, descricao, tipo, risco, notificado, conta_id) VALUES ($1,$2,$3,'mni','azul',0,$4)`,
          [p.id, m.data, `📄 ${m.data}${m.hora ? ' ' + m.hora : ''}: ${m.descricao}`, c.conta_id]);
      }
      await new Promise(res => setTimeout(res, opcoes.intervaloMs ?? 1500));
    }
  }
  return relato;
}

module.exports = { consultarProcesso, lerResposta, envelopeConsultarProcesso, gravarCredencial, gravarCertificado, validarCertificado, conferirTodas, prepararTabelas, dataMNI };
