// Teste do aprendizado por usuário: perfil, feedback que autocorrige, anonimização e privacidade.
// Sem internet (IA de mentira). Rodar: node tests/perfil-aprendizado.test.js
const assert = require('assert');
const a = require('../src/services/perfil-aprendizado');

let ok = 0;
const t = (nome, fn) => Promise.resolve(fn()).then(() => { ok++; console.log('✅', nome); });

// Banco de mentira: guarda perfil, feedback e teses; separa por conta_id.
function bancoFalso(fichasPorConta = {}) {
  const perfis = new Map(); const fb = []; const teses = [];
  return {
    perfis, fb, teses,
    query: async (sql, args = []) => {
      if (/CREATE TABLE/.test(sql)) return { rows: [] };
      if (/INSERT INTO feedback_dica/.test(sql)) { fb.push({ conta_id: args[0], processo_id: args[1], voto: args[2], nota: args[3] }); return { rowCount: 1 }; }
      if (/INSERT INTO teses_area/.test(sql)) { teses.push({ area: args[0], texto: args[1], conta_origem: args[2] }); return { rowCount: 1 }; }
      if (/FROM teses_area/.test(sql)) return { rows: teses.filter(x => x.area === args[0]).map(x => ({ texto: x.texto })) };
      if (/FROM processo_memoria WHERE conta_id/.test(sql)) return { rows: (fichasPorConta[args[0]] || []).map(texto => ({ texto })) };
      if (/FROM feedback_dica WHERE conta_id/.test(sql)) return { rows: fb.filter(x => x.conta_id === args[0]).map(x => ({ voto: x.voto, nota: x.nota })) };
      if (/SELECT versao FROM perfil_aprendizado/.test(sql)) { const p = perfis.get(args[0]); return { rows: p ? [{ versao: p.versao }] : [] }; }
      if (/INSERT INTO perfil_aprendizado/.test(sql)) { perfis.set(args[0], { texto: args[1], versao: args[2] }); return { rowCount: 1 }; }
      if (/SELECT texto, versao.*FROM perfil_aprendizado/.test(sql)) { const p = perfis.get(args[0]); return { rows: p ? [{ texto: p.texto, versao: p.versao }] : [] }; }
      if (/FROM conta_processos/.test(sql)) return { rows: Object.keys(fichasPorConta).map(id => ({ conta_id: +id })) };
      return { rows: [], rowCount: 0 };
    },
  };
}

const PERFIL_BOM = [
  '📋 Perfil do(a) advogado(a): atua muito em consumidor e bancário.',
  '💪 Argumentos que funcionam: devolução em dobro, venda casada.',
  '🤝 Em acordo: aceita parcelar, começa pela devolução simples.',
].join('\n');

(async () => {
  await t('anonimiza número de processo, nome, CPF/CNPJ, valor e data', () => {
    const sujo = 'FULANO DE TAL ganhou no 1062203-64.2026.8.13.0702, CPF 123.456.789-00, R$ 1.200,00 em 03/12/2026';
    const limpo = a.anonimizar(sujo);
    assert.ok(!/1062203-64/.test(limpo) && limpo.includes('[processo]'));
    assert.ok(!/123\.456\.789/.test(limpo) && limpo.includes('[cpf]'));
    assert.ok(!/1\.200,00/.test(limpo) && limpo.includes('[valor]'));
    assert.ok(!/03\/12\/2026/.test(limpo) && limpo.includes('[data]'));
    assert.ok(!/FULANO DE TAL/.test(limpo) && limpo.includes('[nome]'));
  });

  await t('trava do perfil recusa sem cabeçalho e com data inventada', () => {
    assert.strictEqual(a.perfilAceitavel(PERFIL_BOM, 'consumidor bancário'), true);
    assert.strictEqual(a.perfilAceitavel('sem cabeçalho e sem emoji', 'x'), false);
    assert.strictEqual(a.perfilAceitavel(PERFIL_BOM + '\n📅 25/12/2030 inventada', 'consumidor'), false);
  });

  await t('monta o perfil só com os dados da conta (IA de mentira)', async () => {
    const db = bancoFalso({ 7: ['⚖️ Processo (TJMG)\n📂 cartão RCC consignado'] });
    const r = await a.atualizarPerfil(db.query, 7, { ia: async () => PERFIL_BOM });
    assert.strictEqual(r.mudou, true);
    assert.strictEqual(db.perfis.get(7).texto.includes('📋'), true);
    assert.strictEqual(r.versao, 1);
  });

  await t('feedback 👍 com compartilhar guarda a tese ANONIMIZADA; 👎 não', async () => {
    const db = bancoFalso();
    await a.registrarFeedback(db.query, 7, { processoId: 'p1', voto: 'bom', compartilhar: true, area: 'Consumidor/Bancário', nota: 'devolução em dobro funcionou',
      textoDica: 'Usei venda casada no 1062203-64.2026.8.13.0702 de FULANO DE TAL, ganhei R$ 1.200,00' });
    assert.strictEqual(db.teses.length, 1);
    assert.ok(!/1062203-64|FULANO|1\.200/.test(db.teses[0].texto), 'tese não pode ter dado de cliente');
    await a.registrarFeedback(db.query, 7, { voto: 'ruim', nota: 'não serviu', compartilhar: true, area: 'X', textoDica: 'algo' });
    assert.strictEqual(db.teses.length, 1, '👎 não vira tese');
    await assert.rejects(() => a.registrarFeedback(db.query, 7, { voto: 'talvez' }), /boa.*ruim|👍/);
  });

  await t('PRIVACIDADE: o perfil de uma conta não usa processo de outra', async () => {
    const db = bancoFalso({ 7: ['⚖️ só da conta 7'], 9: ['⚖️ só da conta 9 SEGREDO'] });
    let viu = '';
    await a.atualizarPerfil(db.query, 7, { ia: async (pedido) => { viu = pedido; return PERFIL_BOM; } });
    assert.ok(viu.includes('só da conta 7'));
    assert.ok(!viu.includes('SEGREDO'), 'vazou processo de outra conta no perfil!');
  });

  await t('teses da área voltam para qualquer conta (aprende de todos, já anônimo)', async () => {
    const db = bancoFalso();
    await a.registrarFeedback(db.query, 7, { voto: 'bom', compartilhar: true, area: 'Consumidor/Bancário', textoDica: 'tese util' });
    const lista = await a.tesesDaArea(db.query, 'Consumidor/Bancário');
    assert.ok(lista.length === 1 && lista[0].includes('tese util'));
    const vazia = await a.tesesDaArea(db.query, 'Criminal');
    assert.strictEqual(vazia.length, 0);
  });

  console.log(`\n${ok} de 6 verificações passaram`);
})().catch(e => { console.error('❌', e.message); process.exit(1); });
