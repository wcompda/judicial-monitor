// Teste sem internet: 🅰️ leitura com chave + código digitado pela pessoa e 🅱️ MNI do advogado.
// Rodar: node tests/leitura-a-b.test.js
const assert = require('assert');
process.env.JUDS_COFRE_SEGREDO = 'segredo-de-teste-com-mais-de-32-caracteres-ok';
const cofre = require('../src/services/cofre-chaves');
const A = require('../src/services/eproc-chave');
const B = require('../src/services/mni');

let ok = 0; const total = 8;
const t = (nome, fn) => Promise.resolve(fn()).then(() => { ok++; console.log('✅', nome); });

const PNG = Buffer.from('iVBORw0KGgo=', 'base64').toString('base64');
const FORM = `<form id="frmProcessoLista" method="post" action="externo_controlador.php?acao=processo_consulta_publica&amp;acao_origem=principal">
<input type="hidden" id="hdnInfraTipoPagina" name="hdnInfraTipoPagina" value="1"/><input type="hidden" name="chkFonetica" value="N">
<input type="text" id="txtInfraCaptcha" name="txtInfraCaptcha"/><input type="hidden" id="hdnInfraCaptcha" name="hdnInfraCaptcha" value="0" />
<img id="imgCaptcha" src="data:image/png;base64,${PNG}" /></form>`;
const PROCESSO = `<table id="tblEventos"><tr><th>Evento</th><th>Data/Hora</th><th>Descrição</th></tr>
<tr><td>12</td><td>03/12/2026 17:39:10</td><td>Decis&atilde;o interlocut&oacute;ria - Tutela indeferida</td><td>JUIZ</td></tr>
<tr><td>11</td><td>30/11/2026 10:00:00</td><td>Juntada de peti&ccedil;&atilde;o</td><td>PARTE</td></tr></table>`;
const ERRO = `${FORM}<div class="infraException">Código de confirmação inválido</div>`;

function resposta(html, cookie = 'TJMG_Eproc_sessao=abc') {
  const b = Buffer.from(html, 'latin1');
  return { ok: true, status: 200, headers: { get: (h) => (h === 'content-type' ? 'text/html; charset=ISO-8859-1' : null), getSetCookie: () => [cookie + '; path=/'] }, arrayBuffer: async () => b, text: async () => html };
}

function bancoFalso() {
  const tab = { chaves: new Map(), leituras: [], vistos: new Set(), movs: [], mem: new Map(), cred: new Map(), mniVistos: new Set() };
  const P = { id: 'p1', numero: '1062203-64.2026.8.13.0702', tribunal: 'TJMG' };
  const query = async (sql, a = []) => {
    if (/CREATE TABLE/.test(sql)) return { rows: [] };
    if (/INSERT INTO processo_chaves/.test(sql)) { tab.chaves.set(`${a[0]}|${a[1]}`, { chave_cifrada: a[2], mascara: a[3] }); return { rows: [] }; }
    if (/SELECT chave_cifrada FROM processo_chaves/.test(sql)) { const c = tab.chaves.get(`${a[0]}|${a[1]}`); return { rows: c ? [c] : [] }; }
    if (/SELECT numero FROM processos|SELECT \* FROM processos WHERE id/.test(sql)) return { rows: [P] };
    if (/UPDATE leituras_chave SET status = 'trocada'/.test(sql)) { tab.leituras.filter(l => l.chat_id === a[0] && l.status === 'esperando').forEach(l => { l.status = 'trocada'; }); return { rows: [] }; }
    if (/INSERT INTO leituras_chave/.test(sql)) { tab.leituras.push({ id: tab.leituras.length + 1, conta_id: a[0], processo_id: a[1], chat_id: a[2], sessao_cifrada: a[3], tentativas: 0, status: 'esperando' }); return { rows: [] }; }
    if (/FROM leituras_chave WHERE chat_id/.test(sql)) { const l = [...tab.leituras].reverse().find(x => x.chat_id === a[0] && x.status === 'esperando'); return { rows: l ? [l] : [] }; }
    if (/UPDATE leituras_chave SET status = 'falhou'/.test(sql)) { const l = tab.leituras.find(x => x.id === a[0]); l.status = 'falhou'; l.tentativas = a[1]; return { rows: [] }; }
    if (/UPDATE leituras_chave SET tentativas/.test(sql)) { tab.leituras.filter(l => l.chat_id === a[0] && l.status === 'esperando').forEach(l => { l.tentativas = a[1]; }); return { rows: [] }; }
    if (/UPDATE leituras_chave SET status = 'lida'/.test(sql)) { const l = tab.leituras.find(x => x.id === a[0]); l.status = 'lida'; l.sessao_cifrada = null; return { rows: [] }; }
    if (/INSERT INTO eventos_eproc_vistos/.test(sql)) { const k = `${a[0]}|${a[1]}|${a[2]}`; if (tab.vistos.has(k)) return { rowCount: 0 }; tab.vistos.add(k); return { rowCount: 1 }; }
    if (/INSERT INTO movimentacoes/.test(sql)) { tab.movs.push({ id: tab.movs.length + 1, processo_id: a[0], data: a[1], descricao: a[2], conta_id: a[3] }); return { rowCount: 1 }; }
    if (/SELECT \* FROM processo_memoria WHERE/.test(sql)) { const m = tab.mem.get(`${a[0]}|${a[1]}`); return { rows: m ? [m] : [] }; }
    if (/FROM movimentacoes WHERE processo_id/.test(sql)) { const filtra = /conta_id IS NULL OR conta_id = \$3/.test(sql); return { rows: tab.movs.filter(m => m.processo_id === a[0] && m.id > a[1] && (!filtra || m.conta_id == null || m.conta_id === a[2])) }; }
    if (/INSERT INTO processo_memoria /.test(sql)) { tab.mem.set(`${a[0]}|${a[1]}`, { texto: a[2], versao: a[3] || 1, ultima_mov_id: a[4] || 0 }); return { rows: [] }; }
    if (/SELECT texto FROM processo_memoria/.test(sql)) { const m = tab.mem.get(`${a[0]}|${a[1]}`); return { rows: m ? [m] : [] }; }
    if (/INSERT INTO credenciais_mni/.test(sql)) { tab.cred.set(a[0], { conta_id: a[0], usuario: a[1], senha_cifrada: a[2] }); return { rows: [] }; }
    if (/FROM credenciais_mni/.test(sql)) return { rows: [...tab.cred.values()] };
    if (/JOIN conta_processos cp ON cp.processo_id = p.id WHERE cp.conta_id/.test(sql)) return { rows: [P, { id: 'p2', numero: '0001234-56.2026.8.26.0100' }, { id: 'p3', numero: '1058499-43.2026.8.13.0702' }] };
    if (/INSERT INTO movimentos_mni_vistos/.test(sql)) { const k = `${a[0]}|${a[1]}|${a[2]}`; if (tab.mniVistos.has(k)) return { rowCount: 0 }; tab.mniVistos.add(k); return { rowCount: 1 }; }
    return { rows: [], rowCount: 0 };
  };
  return { query, tab };
}

function telegramFalso() {
  const saidas = [];
  return { saidas, enviarFoto: async (c, img, tipo, leg) => { saidas.push({ foto: true, leg }); return true; }, enviarTelegram: async (c, txt) => { saidas.push({ txt }); return true; } };
}

(async () => {
  await t('A: lê a imagem do código e os campos escondidos do formulário', () => {
    const f = A.lerFormulario(FORM);
    assert.ok(f.imagem && f.imagem.length > 0);
    assert.strictEqual(f.escondidos.hdnInfraCaptcha, '0');
    assert.ok(f.acao.endsWith('acao=processo_consulta_publica&acao_origem=principal'));
  });

  await t('A: lê os eventos do processo e reconhece código errado', () => {
    const ev = A.lerEventos(PROCESSO);
    assert.deepStrictEqual(ev.map(e => e.evento), [11, 12]);
    assert.ok(ev[1].descricao.includes('Decisão interlocutória'));
    assert.strictEqual(A.situacaoDaResposta(PROCESSO), 'ok');
    assert.strictEqual(A.situacaoDaResposta(ERRO), 'captcha_errado');
    assert.strictEqual(A.situacaoDaResposta('<div><label class="infraLabelTabelaNenhumRegistro">Nenhum registro encontrado.</label></div>'), 'chave_errada'); // visto no TJMG 05/12/2026
  });

  await t('A: sem chave guardada não abre o tribunal', async () => {
    const { query } = bancoFalso();
    await assert.rejects(() => A.iniciarLeitura({ query, contaId: 1, processoId: 'p1', chatId: 9, rede: async () => resposta(FORM), telegram: telegramFalso() }), /chave/);
  });

  await t('A: código certo → eventos gravados uma vez só e memória atualizada; a pessoa recebe a ficha', async () => {
    const { query, tab } = bancoFalso(); const tg = telegramFalso();
    await cofre.gravarChave(query, 1, 'p1', '123456789012');
    let enviado = null;
    const rede = async (url, op = {}) => { if (op.method === 'POST') { enviado = op; return resposta(PROCESSO); } return resposta(FORM); };
    await A.iniciarLeitura({ query, contaId: 1, processoId: 'p1', chatId: 9, rede, telegram: tg });
    assert.ok(tg.saidas[0].foto, 'não mandou a imagem');
    assert.ok(!JSON.stringify(tab.leituras).includes('abc'), 'cookie do tribunal ficou sem cifra');
    const r = await A.concluirLeitura({ query, chatId: 9, codigo: 'X7k2', rede, telegram: tg, reescrever: async () => null });
    assert.strictEqual(r.novos, 2);
    const corpo = String(enviado.body);
    assert.ok(corpo.includes('txtNumChave=123456789012') && corpo.includes('txtInfraCaptcha=X7k2'));
    assert.ok(tab.mem.get('p1|1').texto.includes('Evento 12'));
    assert.ok(tab.movs.every(m => m.conta_id === 1), 'evento lido com chave ficou público');
    assert.ok(tg.saidas.at(-1).txt.includes('2 novo(s)'));
    await A.iniciarLeitura({ query, contaId: 1, processoId: 'p1', chatId: 9, rede, telegram: tg });
    const r2 = await A.concluirLeitura({ query, chatId: 9, codigo: 'Y8m3', rede, telegram: tg, reescrever: async () => null });
    assert.strictEqual(r2.novos, 0, 'gravou evento repetido');
  });

  await t('A: código errado → manda outra imagem; mensagem sem leitura pendente não é tratada', async () => {
    const { query } = bancoFalso(); const tg = telegramFalso();
    await cofre.gravarChave(query, 1, 'p1', '123456789012');
    const rede = async (url, op = {}) => resposta(op.method === 'POST' ? ERRO : FORM);
    await A.iniciarLeitura({ query, contaId: 1, processoId: 'p1', chatId: 9, rede, telegram: tg });
    const r = await A.concluirLeitura({ query, chatId: 9, codigo: 'ZZZZ', rede, telegram: tg });
    assert.strictEqual(r.situacao, 'captcha_errado');
    assert.strictEqual(tg.saidas.filter(s => s.foto).length, 2);
    const nada = await A.concluirLeitura({ query, chatId: 777, codigo: 'ABCD', rede, telegram: tg });
    assert.strictEqual(nada.tratado, false);
  });

  const XML = `<soap:Envelope xmlns:soap="x"><soap:Body><ns2:consultarProcessoResposta xmlns:ns2="y" xmlns:ns1="z">
<ns2:sucesso>true</ns2:sucesso><ns2:mensagem>Processo consultado com sucesso</ns2:mensagem><ns2:processo>
<ns1:movimento dataHora="20261203173910" identificadorMovimento="m12"><ns1:movimentoLocal codigoMovimento="1" descricao="Decisão - Tutela indeferida"/><ns1:complemento>citação do réu</ns1:complemento></ns1:movimento>
<ns1:movimento dataHora="20261130100000" identificadorMovimento="m11"><ns1:movimentoNacional codigoNacional="85"/></ns1:movimento>
</ns2:processo></ns2:consultarProcessoResposta></soap:Body></soap:Envelope>`;

  await t('B: monta o pedido oficial com senha escapada e lê os movimentos da resposta', () => {
    const env = B.envelopeConsultarProcesso('adv<1>', 's&nha"', '1062203-64.2026.8.13.0702');
    assert.ok(env.includes('<tip:numeroProcesso>10622036420268130702</tip:numeroProcesso>'));
    assert.ok(env.includes('adv&lt;1&gt;') && env.includes('s&amp;nha&quot;'));
    const r = B.lerResposta(XML);
    assert.strictEqual(r.sucesso, true);
    assert.strictEqual(r.movimentos.length, 2);
    assert.deepStrictEqual([r.movimentos[0].data, r.movimentos[0].hora], ['03/12/2026', '17:39']);
    assert.ok(r.movimentos[0].descricao.includes('citação do réu'));
    assert.ok(r.movimentos[1].descricao.includes('85'));
  });

  await t('B: rotina lê só TJMG, grava movimento novo uma vez e a senha fica cifrada', async () => {
    const { query, tab } = bancoFalso();
    await B.gravarCredencial(query, 1, 'advogado1', 'SenhaSecreta!');
    assert.ok(!JSON.stringify([...tab.cred.values()]).includes('SenhaSecreta'));
    const pedidos = [];
    const consultar = async (o) => { pedidos.push(o); return B.lerResposta(XML); };
    const r1 = await B.conferirTodas({ db: { query }, consultar, intervaloMs: 0 });
    assert.strictEqual(r1.processos, 2, 'leu processo fora do TJMG');
    assert.strictEqual(pedidos[0].senha, 'SenhaSecreta!');
    assert.strictEqual(r1.novos, 4);
    const r2 = await B.conferirTodas({ db: { query }, consultar, intervaloMs: 0 });
    assert.strictEqual(r2.novos, 0, 'repetiu movimento');
    assert.ok(tab.movs.every(m => m.conta_id === 1), 'movimento do MNI ficou público');
  });

  await t('B: login recusado para a conta e não insiste nos outros processos', async () => {
    const { query } = bancoFalso();
    await B.gravarCredencial(query, 1, 'adv', 'errada');
    let chamadas = 0;
    const r = await B.conferirTodas({ db: { query }, consultar: async () => { chamadas++; return { sucesso: false, mensagem: 'Usuário ou senha inválidos', movimentos: [] }; }, intervaloMs: 0 });
    assert.strictEqual(chamadas, 1);
    assert.ok(r.erros[0].includes('senha'));
  });

  console.log(`\n${ok} de ${total} verificações passaram`);
})().catch(e => { console.error('❌', e.stack); process.exit(1); });
