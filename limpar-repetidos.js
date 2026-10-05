// Limpeza dos processos repetidos criados em 04/10/2026 pelo motor DJEN.
// Sem argumento: só audita (nada é gravado). Com --aplicar: apaga e confirma.
//
// Regras (autorizadas pelo dono em 04/10/2026):
//  - só é candidata a cópia criada em 04/10/2026 (horário de Brasília), com id no
//    formato novo (<tribunal>_<20 dígitos>), que tenha um gêmeo mais antigo (mesmo número);
//  - só apaga andamento tipo 'djen' da cópia que exista IGUAL (data e texto) no original;
//  - só apaga o processo se não sobrar andamento, tarefa nem documento nele;
//  - o original nunca é alterado, salvo em --manter-ultima=<id da cópia>: aí o andamento mais
//    recente que só a cópia tem passa para o original. Qualquer dúvida: pula a cópia e avisa.
require('dotenv').config({ path: require('path').join(__dirname, '.env') });
const { pool } = require('./src/database/db');

const APLICAR = process.argv.includes('--aplicar');
const DIA = '2026-10-04';
const MANTER_ULTIMA = process.argv.filter(a => a.startsWith('--manter-ultima=')).map(a => a.split('=')[1]);

async function main() {
  const client = await pool.connect();
  const backup = { gerado_em: new Date().toISOString(), processos: [], movimentacoes: [] };
  try {
    await client.query('BEGIN');
    const q = (t, p) => client.query(t, p);

    const { rows: [antes] } = await q(`SELECT (SELECT COUNT(*) FROM processos) AS processos, (SELECT COUNT(*) FROM movimentacoes) AS movimentacoes`);
    console.log(`ANTES: ${antes.processos} processos, ${antes.movimentacoes} andamentos`);

    const { rows: todos } = await q(`
      SELECT p.*, regexp_replace(p.numero, '[^0-9]', '', 'g') AS digitos,
             to_char(p.created_at AT TIME ZONE 'America/Sao_Paulo', 'YYYY-MM-DD') AS dia_criacao
      FROM processos p ORDER BY p.created_at ASC`);
    const grupos = {};
    for (const p of todos) (grupos[p.digitos] = grupos[p.digitos] || []).push(p);

    let apagadosProc = 0, apagadosMov = 0, pulados = 0;
    for (const [digitos, lista] of Object.entries(grupos)) {
      if (lista.length < 2) continue;
      const original = lista[0];
      for (const copia of lista.slice(1)) {
        const rotulo = `${copia.id} (gêmeo de ${original.id})`;
        const motivos = [];
        if (copia.dia_criacao !== DIA) motivos.push(`criada em ${copia.dia_criacao}, não em ${DIA}`);
        if (!/^[a-z0-9]+_[0-9]{20}$/.test(copia.id)) motivos.push('id fora do formato do motor novo');
        if (original.dia_criacao >= DIA) motivos.push('o gêmeo não é mais antigo que 04/10');

        const { rows: movs } = await q(`SELECT * FROM movimentacoes WHERE processo_id = $1 ORDER BY id`, [copia.id]);
        const { rows: [dep] } = await q(`SELECT (SELECT COUNT(*) FROM tarefas WHERE processo_id = $1) AS tarefas, (SELECT COUNT(*) FROM documentos WHERE processo_id = $1) AS documentos`, [copia.id]);
        if (Number(dep.tarefas) || Number(dep.documentos)) motivos.push(`tem ${dep.tarefas} tarefa(s) e ${dep.documentos} documento(s)`);
        if ((copia.observacoes || '').trim()) motivos.push('tem observação escrita');

        const apagar = [];
        const so_da_copia = [];
        let proprios = 0;
        for (const m of movs) {
          const { rows: igual } = await q(`SELECT id FROM movimentacoes WHERE processo_id = $1 AND data = $2 AND descricao = $3 LIMIT 1`, [original.id, m.data, m.descricao]);
          if (igual.length) apagar.push(m); else { proprios++; so_da_copia.push(m); }
        }
        // Cópia indicada pelo dono (--manter-ultima=<id>): o andamento mais recente que só ela tem
        // passa para o original; os outros andamentos só dela são apagados (ficam no backup).
        let mover = null;
        if (proprios && MANTER_ULTIMA.includes(copia.id)) {
          so_da_copia.sort((a, b) => String(b.data).localeCompare(String(a.data)) || b.id - a.id);
          mover = so_da_copia[0];
          apagar.push(...so_da_copia.slice(1));
        } else if (proprios) motivos.push(`${proprios} andamento(s) que não existem iguais no original`);

        if (motivos.length) {
          pulados++;
          console.log(`PULADA  ${rotulo}: ${motivos.join('; ')}`);
          continue;
        }

        const resumo = copia;
        backup.processos.push(copia);
        backup.movimentacoes.push(...apagar);
        if (mover) {
          backup.movimentacoes.push(mover);
          await q(`UPDATE movimentacoes SET processo_id = $1 WHERE id = $2`, [original.id, mover.id]);
          console.log(`MOVIDO  andamento ${mover.id} (${String(mover.data).slice(0, 10)} ${String(mover.descricao).slice(0, 50)}) de ${copia.id} para ${original.id}`);
        }
        if (apagar.length) await q(`DELETE FROM movimentacoes WHERE id = ANY($1::int[])`, [apagar.map(m => m.id)]);
        const { rows: [resta] } = await q(`SELECT COUNT(*) AS n FROM movimentacoes WHERE processo_id = $1`, [copia.id]);
        if (Number(resta.n) !== 0) throw new Error(`sobrou andamento em ${copia.id}; nada foi gravado`);
        await q(`DELETE FROM processos WHERE id = $1`, [copia.id]);
        apagadosProc++; apagadosMov += apagar.length;
        console.log(`APAGADA ${rotulo}: ${apagar.length} andamento(s) iguais ao original | número ${resumo.numero} | original fica com [${original.numero}]`);
      }
    }

    const { rows: [depois] } = await q(`SELECT (SELECT COUNT(*) FROM processos) AS processos, (SELECT COUNT(*) FROM movimentacoes) AS movimentacoes`);
    console.log(`DEPOIS: ${depois.processos} processos, ${depois.movimentacoes} andamentos`);
    console.log(`RESUMO: ${apagadosProc} cópia(s) apagada(s), ${apagadosMov} andamento(s) apagado(s), ${pulados} pulada(s)`);
    console.log('BACKUP_JSON_INICIO');
    console.log(JSON.stringify(backup));
    console.log('BACKUP_JSON_FIM');

    if (APLICAR) { await client.query('COMMIT'); console.log('GRAVADO.'); }
    else { await client.query('ROLLBACK'); console.log('SÓ AUDITORIA: nada foi gravado (use --aplicar).'); }
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {});
    console.error('ERRO, nada foi gravado:', e.message);
    process.exitCode = 1;
  } finally {
    client.release();
    await pool.end();
  }
}

main();
