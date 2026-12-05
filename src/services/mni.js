// 🅱️ Leitura automática para ADVOGADO: serviço oficial MNI 2.2 do eproc TJMG (padrão do CNJ).
// Funciona com o login e a senha do advogado no eproc, sem CAPTCHA, então pode rodar sozinho todo dia.
// O próprio advogado grava o login no Juds; a senha fica CIFRADA (mesmo cofre das chaves) e nunca volta.
// Endereço e operações conferidos no WSDL oficial em 05/12/2026. AINDA NÃO TESTADO com login real.
const cofre = require('./cofre-chaves');

const ENDERECO = process.env.MNI_TJMG_URL || 'https://eproc1g-ws.tjmg.jus.br/eproc/ws/controlador_ws.php?srv=intercomunicacao2.2';
const NS_SER = 'http://www.cnj.jus.br/servico-intercomunicacao-2.2.2/';
const NS_TIP = 'http://www.cnj.jus.br/tipos-servico-intercomunicacao-2.2.2';

const xmlEsc = (s) => String(s ?? '').replace(/[<>&"']/g, c => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;', "'": '&apos;' }[c]));
const so20 = (n) => String(n || '').replace(/\D/g, '');

function envelopeConsultarProcesso(usuario, senha, numero) {
  return `<?xml version="1.0" encoding="UTF-8"?>
<soapenv:Envelope xmlns:soapenv="http://schemas.xmlsoap.org/soap/envelope/" xmlns:ser="${NS_SER}" xmlns:tip="${NS_TIP}">
<soapenv:Header/><soapenv:Body><ser:consultarProcesso>
<tip:idConsultante>${xmlEsc(usuario)}</tip:idConsultante><tip:senhaConsultante>${xmlEsc(senha)}</tip:senhaConsultante>
<tip:numeroProcesso>${so20(numero)}</tip:numeroProcesso>
<tip:movimentos>true</tip:movimentos><tip:incluirCabecalho>true</tip:incluirCabecalho><tip:incluirDocumentos>false</tip:incluirDocumentos>
</ser:consultarProcesso></soapenv:Body></soapenv:Envelope>`;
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

async function consultarProcesso({ usuario, senha, numero, rede = fetch }) {
  const r = await rede(ENDERECO, {
    method: 'POST', body: envelopeConsultarProcesso(usuario, senha, numero),
    headers: { 'Content-Type': 'text/xml; charset=utf-8', SOAPAction: `"${NS_SER}consultarProcesso"` },
    signal: AbortSignal.timeout(90000),
  });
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
  const { rows: contas } = await query(`SELECT conta_id, usuario, senha_cifrada FROM credenciais_mni`);
  const relato = { contas: contas.length, processos: 0, novos: 0, erros: [] };
  for (const c of contas) {
    let senha;
    try { senha = cofre.decifrar(c.senha_cifrada); } catch (e) { relato.erros.push(`conta ${c.conta_id}: senha não abre (${e.message}); grave o login de novo`); continue; }
    const { rows: processos } = await query(
      `SELECT p.* FROM processos p JOIN conta_processos cp ON cp.processo_id = p.id WHERE cp.conta_id = $1`, [c.conta_id]);
    for (const p of processos.filter(x => so20(x.numero).slice(13, 16) === '813')) {
      relato.processos++;
      let r;
      try { r = await consultar({ usuario: c.usuario, senha, numero: p.numero }); } catch (e) { relato.erros.push(`${p.numero}: ${e.message}`); continue; }
      await query(`UPDATE credenciais_mni SET ultimo_teste = $2 WHERE conta_id = $1`, [c.conta_id, r.sucesso ? 'ok' : `falhou: ${r.mensagem}`.slice(0, 200)]);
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

module.exports = { consultarProcesso, lerResposta, envelopeConsultarProcesso, gravarCredencial, conferirTodas, prepararTabelas, dataMNI };
