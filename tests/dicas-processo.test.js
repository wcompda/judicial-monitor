// Teste da inteligência de dicas de acordo + jurisprudência oficial. Sem internet (IA de mentira).
// Rodar: node tests/dicas-processo.test.js
const assert = require('assert');
const d = require('../src/services/dicas-processo');

let ok = 0;
const t = (nome, fn) => Promise.resolve(fn()).then(() => { ok++; console.log('✅', nome); });

const FICHA = [
  '⚖️ Processo 1062203-64.2026.8.13.0702 (TJMG)',
  '📂 Classe: Juizado Especial Cível - cartão consignado RCC do Bradesco',
  '📌 Situação agora: tutela negada em 03/12/2026, banco mandado citar.',
  '🗓️ Próximas datas: nenhuma conhecida.',
].join('\n');

const DICA_BOA = [
  '🤝 Dica de acordo: vale propor acordo para devolver os descontos do cartão RCC; comece pela devolução simples e aceite parcelamento.',
  '🔎 Buscar jurisprudência sobre: cartão RCC venda casada consignado devolução em dobro',
  '⚠️ Aviso: rascunho da IA, não é parecer; o advogado decide.',
].join('\n');

(async () => {
  await t('acha a área pelo texto', () => {
    assert.strictEqual(d.areaDe('cartão consignado RCC Bradesco'), 'Consumidor/Bancário');
    assert.strictEqual(d.areaDe('inventário e espólio'), 'Família/Sucessões');
    assert.strictEqual(d.areaDe('pregão dispensa 14.133'), 'Licitações');
    assert.strictEqual(d.areaDe('assunto qualquer'), 'Cível geral');
  });

  await t('monta links de busca em fonte oficial (STJ e TJMG)', () => {
    const l = d.linksJurisprudencia('cartão RCC devolução');
    assert.ok(l.some(x => /scon\.stj\.jus\.br/.test(x.url)));
    assert.ok(l.some(x => /tjmg\.jus\.br/.test(x.url)));
    assert.ok(l[0].url.includes(encodeURIComponent('cartão RCC devolução')));
  });

  await t('trava aceita a dica boa e recusa súmula/precedente inventado', () => {
    assert.strictEqual(d.dicaAceitavel(DICA_BOA, FICHA), true);
    assert.strictEqual(d.dicaAceitavel(DICA_BOA.replace('venda casada', 'Súmula 297'), FICHA), false);
    assert.strictEqual(d.dicaAceitavel(DICA_BOA + '\n📌 REsp 1.234.567 diz que...', FICHA), false);
    assert.strictEqual(d.dicaAceitavel(DICA_BOA + '\n📅 25/12/2030 prazo', FICHA), false); // data nova
    assert.strictEqual(d.dicaAceitavel('sem cabeçalho', FICHA), false);
    // Linhas com emoji, mas SEM o cabeçalho 🤝 ou SEM o aviso ⚠️: tem de recusar mesmo assim.
    assert.strictEqual(d.dicaAceitavel('🔎 Buscar: cartão RCC\n⚠️ Aviso: rascunho.', FICHA), false, 'faltou o 🤝');
    assert.strictEqual(d.dicaAceitavel('🤝 Dica de acordo: proponha devolução.\n🔎 Buscar: cartão RCC', FICHA), false, 'faltou o ⚠️');
  });

  await t('sugerirDica devolve texto + termos + links quando a IA responde certo', async () => {
    const r = await d.sugerirDica({}, FICHA, { ia: async () => DICA_BOA });
    assert.ok(r && r.texto.includes('🤝'));
    assert.strictEqual(r.area, 'Consumidor/Bancário');
    assert.ok(r.termos.includes('RCC'));
    assert.ok(r.links.length === 3);
  });

  await t('sugerirDica devolve null se a IA inventar precedente (trava segura)', async () => {
    const r = await d.sugerirDica({}, FICHA, { ia: async () => DICA_BOA + '\n📌 Súmula 297 do STJ' });
    assert.strictEqual(r, null);
  });

  console.log(`\n${ok} de 5 verificações passaram`);
})().catch(e => { console.error('❌', e.message); process.exit(1); });
