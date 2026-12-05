// Teste sem internet do aviso de audiência (pauta pública do eproc TJMG).
// Rodar: node tests/pauta-eproc.test.js
const assert = require('assert');
const p = require('../src/services/pauta-eproc');

let ok = 0;
const t = (nome, fn) => Promise.resolve(fn()).then(() => { ok++; console.log('✅', nome); });

const LINHA = `<table><tr><td>11/02/2027 14:00</td><td>1061559-24.2026.8.13.0702</td><td>Classe: PROCEDIMENTO DO JUIZADO ESPECIAL C&Iacute;VEL Autor: FULANO R&eacute;u: BANCO X Ju&iacute;zo da 2&ordf; Unidade Jurisdicional do Juizado Especial - 4&ordm; JD da Comarca de Uberl&acirc;ndia</td><td>Sala: 2UJ - SALA 01</td><td>Evento: Audiência de Conciliação designada conduzida por Juiz(a) Observação: DESIGNADA E-Proc</td></tr><tr><td>cabeçalho</td></tr></table>`;

// Banco de mentira em memória, só com o que a rotina usa.
function bancoFalso(processos, contas = []) {
  const vistas = new Set(); const movs = [];
  return {
    movs,
    query: async (sql, args = []) => {
      if (/CREATE TABLE/.test(sql)) return { rows: [] };
      if (/FROM processos/.test(sql)) return { rows: processos };
      if (/INSERT INTO audiencias_vistas/.test(sql)) { if (vistas.has(args[0])) return { rowCount: 0 }; vistas.add(args[0]); return { rowCount: 1 }; }
      if (/INSERT INTO movimentacoes/.test(sql)) { movs.push(args); return { rowCount: 1 }; }
      if (/FROM conta_processos/.test(sql)) return { rows: contas };
      return { rows: [], rowCount: 0 };
    },
  };
}

(async () => {
  await t('só aceita número do TJMG', () => {
    assert.strictEqual(p.formatarNumeroTJMG('10615592420268130702'), '1061559-24.2026.8.13.0702');
    assert.strictEqual(p.formatarNumeroTJMG('1061559-24.2026.8.13.0702'), '1061559-24.2026.8.13.0702');
    assert.strictEqual(p.formatarNumeroTJMG('0001234-56.2026.8.26.0100'), null); // TJSP fica de fora
    assert.strictEqual(p.formatarNumeroTJMG('123'), null);
  });

  await t('lê data, hora, sala e situação da pauta', () => {
    const [a, ...resto] = p.lerPauta(LINHA);
    assert.strictEqual(resto.length, 0);
    assert.strictEqual(a.data, '11/02/2027');
    assert.strictEqual(a.hora, '14:00');
    assert.strictEqual(a.numero, '1061559-24.2026.8.13.0702');
    assert.strictEqual(a.sala, '2UJ - SALA 01');
    assert.strictEqual(a.situacao, 'DESIGNADA');
    assert.ok(a.juizo.includes('4º JD'));
  });

  await t('texto pronto tem emoji em cada linha e o passo "O que fazer agora"', () => {
    const [a] = p.lerPauta(LINHA);
    const txt = p.textoPronto(a);
    for (const l of txt.split('\n').filter(Boolean)) assert.ok(/^\p{Extended_Pictographic}/u.test(l), `linha sem emoji: ${l}`);
    assert.ok(txt.includes('O que fazer agora'));
    assert.ok(txt.includes('11/02/2027 às 14:00'));
  });

  await t('avisa uma vez só e avisa de novo se mudar a sala', async () => {
    const db = bancoFalso([{ id: 'p1', numero: '10615592420268130702', tribunal: 'TJMG' }, { id: 'p2', numero: '00012345620268260100', tribunal: 'TJSP' }]);
    let pauta = p.lerPauta(LINHA);
    const consultar = async () => pauta;
    const r1 = await p.conferirPautas({ db, consultar, enviar: false, semIA: true, intervaloMs: 0 });
    assert.strictEqual(r1.processos_tjmg, 1);
    assert.strictEqual(r1.novas.length, 1);
    const r2 = await p.conferirPautas({ db, consultar, enviar: false, semIA: true, intervaloMs: 0 });
    assert.strictEqual(r2.novas.length, 0, 'repetiu aviso');
    pauta = pauta.map(a => ({ ...a, sala: '2UJ - SALA 04' }));
    const r3 = await p.conferirPautas({ db, consultar, enviar: false, semIA: true, intervaloMs: 0 });
    assert.strictEqual(r3.novas.length, 1, 'mudança de sala não avisou');
    assert.strictEqual(db.movs.length, 2);
    assert.strictEqual(db.movs[0][3], 0); // sem envio no teste
  });

  await t('trava do aviso: IA que muda data, hora ou sala é recusada', () => {
    const [a] = p.lerPauta(LINHA);
    const certo = p.textoPronto(a);
    assert.strictEqual(p.avisoAceitavel(certo, a), true);
    assert.strictEqual(p.avisoAceitavel(certo.replace('14:00', '15:00'), a), false);
    assert.strictEqual(p.avisoAceitavel(certo.replace('11/02/2027', '12/02/2027'), a), false);
    assert.strictEqual(p.avisoAceitavel(certo.replace('SALA 01', 'SALA 02'), a), false);
  });

  await t('sem chave da NVIDIA usa o texto pronto (não trava)', async () => {
    const antes = process.env.NVIDIA_API_KEY; delete process.env.NVIDIA_API_KEY;
    const [a] = p.lerPauta(LINHA);
    assert.strictEqual(await p.textoComNemotron(a, 'x'), null);
    if (antes) process.env.NVIDIA_API_KEY = antes;
  });

  console.log(`\n${ok} de 6 verificações passaram`);
})().catch(e => { console.error('❌', e.message); process.exit(1); });
