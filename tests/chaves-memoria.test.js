// Teste sem internet do cofre de chaves e da memória viva do processo.
// Rodar: node tests/chaves-memoria.test.js
const assert = require('assert');
process.env.JUDS_COFRE_SEGREDO = 'segredo-de-teste-com-mais-de-32-caracteres-ok';
const cofre = require('../src/services/cofre-chaves');
const memoria = require('../src/services/memoria-processo');

let ok = 0; const total = 9;
const t = (nome, fn) => Promise.resolve(fn()).then(() => { ok++; console.log('✅', nome); });

function bancoFalso() {
  const chaves = new Map(); const mem = new Map(); const hist = []; const movs = [];
  return {
    chaves, mem, hist, movs,
    query: async (sql, a = []) => {
      if (/CREATE TABLE/.test(sql)) return { rows: [] };
      if (/INSERT INTO processo_chaves/.test(sql)) { chaves.set(`${a[0]}|${a[1]}`, { chave_cifrada: a[2], mascara: a[3] }); return { rows: [] }; }
      if (/SELECT chave_cifrada FROM processo_chaves/.test(sql)) { const c = chaves.get(`${a[0]}|${a[1]}`); return { rows: c ? [c] : [] }; }
      if (/DELETE FROM processo_chaves/.test(sql)) { chaves.delete(`${a[0]}|${a[1]}`); return { rows: [] }; }
      if (/SELECT \* FROM processo_memoria WHERE/.test(sql)) { const m = mem.get(`${a[0]}|${a[1]}`); return { rows: m ? [m] : [] }; }
      if (/FROM movimentacoes/.test(sql)) { const filtra = /conta_id IS NULL OR conta_id = \$3/.test(sql); return { rows: movs.filter(m => m.processo_id === a[0] && m.id > a[1] && (!filtra || m.conta_id == null || m.conta_id === a[2])) }; }
      if (/INSERT INTO processo_memoria_hist/.test(sql)) { hist.push(a); return { rows: [] }; }
      if (/INSERT INTO processo_memoria /.test(sql)) {
        const k = `${a[0]}|${a[1]}`;
        if (/DO NOTHING/.test(sql)) { if (!mem.has(k)) mem.set(k, { texto: a[2], versao: 1, ultima_mov_id: 0 }); }
        else mem.set(k, { texto: a[2], versao: a[3], ultima_mov_id: a[4] });
        return { rows: [] };
      }
      return { rows: [] };
    },
  };
}

(async () => {
  await t('chave fica cifrada e volta igual', () => {
    const g = cofre.cifrar('ABC123xyz');
    assert.ok(!g.includes('ABC123xyz'));
    assert.strictEqual(cofre.decifrar(g), 'ABC123xyz');
    assert.strictEqual(cofre.mascarar('ABC123xyz'), 'AB••••yz');
  });

  await t('chave adulterada é recusada', () => {
    const g = cofre.cifrar('ABC123xyz').split('.');
    g[3] = Buffer.from('outra coisa').toString('base64');
    assert.throws(() => cofre.decifrar(g.join('.')));
  });

  await t('cada conta só vê a própria chave; chave inválida é recusada', async () => {
    const db = bancoFalso();
    assert.strictEqual(await cofre.gravarChave(db.query, 1, 'p1', ' ab12cd34 '), 'ab••••34');
    assert.strictEqual(await cofre.lerChave(db.query, 1, 'p1'), 'ab12cd34');
    assert.strictEqual(await cofre.lerChave(db.query, 2, 'p1'), null);
    await assert.rejects(() => cofre.gravarChave(db.query, 1, 'p1', 'tem espaço; e símbolo!'));
  });

  await t('sem segredo o cofre não grava', () => {
    const s = process.env.JUDS_COFRE_SEGREDO; delete process.env.JUDS_COFRE_SEGREDO;
    assert.throws(() => cofre.cifrar('ABC123'));
    process.env.JUDS_COFRE_SEGREDO = s;
  });

  const P = { id: 'p1', numero: '1061559-24.2026.8.13.0702', tribunal: 'TJMG', classe: 'JEC' };

  await t('memória nasce, aprende com novidade e guarda a versão anterior', async () => {
    const db = bancoFalso();
    const r0 = await memoria.atualizarProcesso(db.query, P, { contaId: 1, reescrever: async () => null });
    assert.strictEqual(r0.por, 'inicial');
    db.movs.push({ id: 5, processo_id: 'p1', data: '04/12/2026', descricao: 'Decisão: tutela indeferida' });
    const ia = async (antiga, novas) => `${antiga}\n📌 Situação agora: tutela indeferida em ${novas[0].data}\n🧭 O que fazer agora: aguardar audiência`;
    const r1 = await memoria.atualizarProcesso(db.query, P, { contaId: 1, reescrever: ia });
    assert.strictEqual(r1.por, 'nemotron'); assert.strictEqual(r1.versao, 2);
    assert.ok(db.mem.get('p1|1').texto.includes('tutela indeferida'));
    assert.strictEqual(db.hist.length, 1, 'versão anterior não foi guardada');
    const r2 = await memoria.atualizarProcesso(db.query, P, { contaId: 1, reescrever: ia });
    assert.strictEqual(r2.mudou, false, 'releu novidade antiga');
  });

  await t('se a IA falhar, a novidade entra crua e nada se perde', async () => {
    const db = bancoFalso();
    db.movs.push({ id: 9, processo_id: 'p1', data: '05/12/2026', descricao: 'Carta devolvida: mudou-se' });
    const r = await memoria.atualizarProcesso(db.query, P, { contaId: 1, reescrever: async () => null });
    assert.strictEqual(r.por, 'sem-ia');
    assert.ok(db.mem.get('p1|1').texto.includes('Carta devolvida'));
  });

  await t('o que uma conta leu com a própria chave não entra na ficha de outra conta', async () => {
    const db = bancoFalso();
    db.movs.push({ id: 1, processo_id: 'p1', data: '01/12/2026', descricao: 'Publicação no Diário (público)', conta_id: null });
    db.movs.push({ id: 2, processo_id: 'p1', data: '02/12/2026', descricao: 'Evento lido com a chave do escritório A', conta_id: 1 });
    await memoria.atualizarProcesso(db.query, P, { contaId: 1, reescrever: async () => null });
    await memoria.atualizarProcesso(db.query, P, { contaId: 2, reescrever: async () => null });
    assert.ok(db.mem.get('p1|1').texto.includes('escritório A'));
    assert.ok(db.mem.get('p1|2').texto.includes('público'));
    assert.ok(!db.mem.get('p1|2').texto.includes('escritório A'), 'VAZOU para outra conta');
    await assert.rejects(() => memoria.atualizarProcesso(db.query, P, {}), /conta/);
  });

  await t('trava da ficha: recusa data inventada e ficha sem as linhas-guia', () => {
    const fontes = 'decisão em 03/12/2026';
    assert.strictEqual(memoria.fichaAceitavel('📌 Situação: decisão 03/12/2026\n🧭 aguardar', fontes), true);
    assert.strictEqual(memoria.fichaAceitavel('📌 Situação: audiência 20/01/2027\n🧭 ir', fontes), false);
    assert.strictEqual(memoria.fichaAceitavel('só texto 03/12/2026', fontes), false);
  });

  await t('sem chave da NVIDIA a IA não é chamada', async () => {
    const s = process.env.NVIDIA_API_KEY; delete process.env.NVIDIA_API_KEY;
    assert.strictEqual(await memoria.reescreverComNemotron('x', [{ data: '01/01/2027', descricao: 'y' }]), null);
    if (s) process.env.NVIDIA_API_KEY = s;
  });

  console.log(`\n${ok} de ${total} verificações passaram`);
})().catch(e => { console.error('❌', e.message); process.exit(1); });
