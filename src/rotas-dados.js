// Rotas de dados do Juds, sempre dentro da conta (escritório) de quem está logado.
// Regra: nenhuma consulta daqui devolve ou altera dado de outra conta. O processo em si (número,
// andamentos públicos) pode ser compartilhado entre contas; o vínculo, as observações e o "lido" são
// de cada conta (tabela conta_processos).
module.exports = function registrarRotasDeDados(app, { query, autenticar, isAdmin, verificarPessoaAgora }) {
  const { limiteDePessoas } = require('./rotas-conta');
  const contaDe = (req) => req.usuario.conta_id;
  const ehPlataforma = (req) => isAdmin(req) && contaDe(req) === 1;
  const ORDEM_RISCO = `CASE p.risco WHEN 'vermelho' THEN 1 WHEN 'amarelo' THEN 2 WHEN 'verde' THEN 3 ELSE 4 END`;
  // Andamento lido com a chave ou o login de UMA conta (conta_id preenchido) só aparece para ela.
  const VISIVEL = `(m.conta_id IS NULL OR m.conta_id = cp.conta_id)`;
  const NOVAS = `(SELECT COUNT(*) FROM movimentacoes m WHERE m.processo_id = p.id AND m.created_at > cp.lido_em AND ${VISIVEL})`;

  async function vinculado(req, processoId) {
    const { rows } = await query(`SELECT 1 FROM conta_processos WHERE conta_id = $1 AND processo_id = $2`, [contaDe(req), processoId]);
    return rows.length > 0;
  }
  const naoEncontrado = (res) => res.status(404).json({ success: false, message: 'Processo não encontrado' });
  const erro = (res, e) => res.status(500).json({ success: false, message: e.message });

  // ── Pessoas monitoradas ────────────────────────────────────────────────────

  app.get('/api/pessoas', autenticar, async (req, res) => {
    try {
      const { rows } = await query(`SELECT * FROM pessoas WHERE ativo = 1 AND conta_id = $1 ORDER BY id`, [contaDe(req)]);
      res.json({ success: true, data: rows });
    } catch (e) { erro(res, e); }
  });

  app.post('/api/pessoas', autenticar, async (req, res) => {
    try {
      const { nome, cpf, email, oab, uf_oab } = req.body;
      if (!nome || !cpf) return res.status(400).json({ success: false, message: 'Nome e CPF obrigatórios' });
      const cpfLimpo = String(cpf).replace(/\D/g, '');
      const { rows: ja } = await query(`SELECT id FROM pessoas WHERE conta_id = $1 AND cpf = $2 AND ativo = 1`, [contaDe(req), cpfLimpo]);
      if (ja.length) return res.status(400).json({ success: false, message: 'CPF já cadastrado' });
      const limite = limiteDePessoas(req.usuario);
      if (limite !== null) {
        const { rows: [q] } = await query(`SELECT COUNT(*) AS n FROM pessoas WHERE conta_id = $1 AND ativo = 1`, [contaDe(req)]);
        if (parseInt(q.n) >= limite) return res.status(400).json({ success: false, codigo: 'LIMITE_PLANO', message: `Seu plano acompanha até ${limite} clientes. Para acompanhar mais, mude para o plano Escritório.` });
      }
      const oabLimpa = String(oab || '').replace(/\D/g, '') || null;
      const { rows } = await query(
        `INSERT INTO pessoas (nome, cpf, email, oab, uf_oab, conta_id) VALUES ($1, $2, $3, $4, $5, $6) RETURNING *`,
        [String(nome).toUpperCase(), cpfLimpo, email || '', oabLimpa, oabLimpa ? String(uf_oab || '').toUpperCase().slice(0, 2) || null : null, contaDe(req)]
      );
      res.json({ success: true, data: rows[0] });
      // O Diário só aceita nome ou OAB (não aceita CPF); a busca roda em segundo plano, sem esperar a rodada agendada.
      verificarPessoaAgora(rows[0]).catch(e => console.error('[PESSOAS] busca imediata falhou:', e.message));
    } catch (e) { res.status(400).json({ success: false, message: 'Não foi possível cadastrar a pessoa' }); }
  });

  // OAB da pessoa (advogado): grava e já dispara a busca no Diário por OAB.
  app.patch('/api/pessoas/:id', autenticar, async (req, res) => {
    try {
      const oab = String(req.body.oab || '').replace(/\D/g, '') || null;
      const uf = String(req.body.uf_oab || '').toUpperCase().replace(/[^A-Z]/g, '').slice(0, 2);
      if (oab && uf.length !== 2) return res.status(400).json({ success: false, message: 'Informe a UF da OAB (2 letras)' });
      const { rows } = await query(
        `UPDATE pessoas SET oab = $1, uf_oab = $2 WHERE id = $3 AND conta_id = $4 AND ativo = 1 RETURNING *`,
        [oab, oab ? uf : null, req.params.id, contaDe(req)]
      );
      if (!rows.length) return res.status(404).json({ success: false, message: 'Pessoa não encontrada' });
      res.json({ success: true, data: rows[0] });
      if (oab) verificarPessoaAgora(rows[0]).catch(e => console.error('[PESSOAS] busca por OAB falhou:', e.message));
    } catch (e) { erro(res, e); }
  });

  app.delete('/api/pessoas/:id', autenticar, async (req, res) => {
    try {
      await query(`UPDATE pessoas SET ativo = 0 WHERE id = $1 AND conta_id = $2`, [req.params.id, contaDe(req)]);
      res.json({ success: true });
    } catch (e) { erro(res, e); }
  });

  // ── Processos ──────────────────────────────────────────────────────────────

  app.get('/api/processos', autenticar, async (req, res) => {
    try {
      const { rows } = await query(`
        SELECT p.*, cp.observacoes AS observacoes,
          (SELECT COUNT(*) FROM movimentacoes m WHERE m.processo_id = p.id AND ${VISIVEL}) AS total_movs,
          ${NOVAS} AS movs_novas,
          (EXISTS (SELECT 1 FROM movimentacoes m WHERE m.processo_id = p.id AND ${VISIVEL}
             AND m.descricao ~* '(senten[çc]a|julgad[oa]|julgou|homolog|transit[a-z]* em julgad|proced[eê]n)')) AS sentenciado
        FROM processos p JOIN conta_processos cp ON cp.processo_id = p.id AND cp.conta_id = $1
        ORDER BY ${ORDEM_RISCO}, p.updated_at DESC
      `, [contaDe(req)]);
      res.json({ success: true, data: rows });
    } catch (e) { erro(res, e); }
  });

  app.get('/api/processos/:id', autenticar, async (req, res) => {
    try {
      const { rows } = await query(
        `SELECT p.*, cp.observacoes AS observacoes FROM processos p
         JOIN conta_processos cp ON cp.processo_id = p.id AND cp.conta_id = $2 WHERE p.id = $1`,
        [req.params.id, contaDe(req)]
      );
      if (!rows.length) return naoEncontrado(res);
      const processo = rows[0];
      const { rows: movs } = await query(`SELECT * FROM movimentacoes WHERE processo_id = $1 AND (conta_id IS NULL OR conta_id = $2) ORDER BY data DESC LIMIT 50`, [req.params.id, contaDe(req)]);
      try { processo.partes = JSON.parse(processo.partes || '[]'); } catch { processo.partes = []; }
      res.json({ success: true, data: { ...processo, movimentacoes: movs } });
    } catch (e) { erro(res, e); }
  });

  app.get('/api/processos/:id/links', autenticar, async (req, res) => {
    try {
      if (!(await vinculado(req, req.params.id))) return naoEncontrado(res);
      const { rows } = await query(`SELECT numero FROM processos WHERE id = $1`, [req.params.id]);
      if (!rows.length) return naoEncontrado(res);
      const numero = rows[0].numero;
      if (numero.replace(/\D/g, '').length !== 20) return res.json({ success: true, data: [] });
      res.json({ success: true, data: [
        { label: 'TJMG (eproc)', url: `https://eproc-consulta-publica-1g.tjmg.jus.br/eproc/externo_controlador.php?acao=processo_consulta_publica&numero_processo=${numero}` },
        { label: 'TJMG (PJe)', url: `https://pje-consulta-publica.tjmg.jus.br/consultapublica/ConsultaPublica/listView.seam?numeroProcesso=${numero}` },
        { label: 'JusBrasil', url: `https://www.jusbrasil.com.br/processos/${numero}` },
        { label: 'Escavador', url: `https://www.escavador.com.br/processo/${numero}` },
      ] });
    } catch (e) { erro(res, e); }
  });

  // As observações são anotações do escritório: ficam no vínculo, não no processo.
  app.patch('/api/processos/:id/observacoes', autenticar, async (req, res) => {
    try {
      const { rowCount } = await query(
        `UPDATE conta_processos SET observacoes = $1 WHERE conta_id = $2 AND processo_id = $3`,
        [req.body.observacoes || '', contaDe(req), req.params.id]
      );
      if (!rowCount) return naoEncontrado(res);
      res.json({ success: true });
    } catch (e) { erro(res, e); }
  });

  // Os dados do processo são compartilhados: só quem é a única conta ligada a ele pode editar.
  app.patch('/api/processos/:id/detalhes', autenticar, async (req, res) => {
    try {
      if (!(await vinculado(req, req.params.id))) return naoEncontrado(res);
      const { rows: [v] } = await query(`SELECT COUNT(*) AS n FROM conta_processos WHERE processo_id = $1`, [req.params.id]);
      if (parseInt(v.n) > 1) return res.status(403).json({ success: false, message: 'Este processo também é acompanhado por outro escritório; os dados dele não podem ser editados.' });
      const { classe, assunto, situacao, risco, valor_causa, ultima_movimentacao, partes } = req.body;
      await query(`UPDATE processos SET
        classe = COALESCE($1, classe), assunto = COALESCE($2, assunto), situacao = COALESCE($3, situacao),
        risco = COALESCE($4, risco), valor_causa = COALESCE($5, valor_causa),
        ultima_movimentacao = COALESCE($6, ultima_movimentacao), partes = COALESCE($7, partes), updated_at = NOW()
        WHERE id = $8`,
        [classe, assunto, situacao, risco, valor_causa, ultima_movimentacao, partes, req.params.id]);
      res.json({ success: true });
    } catch (e) { erro(res, e); }
  });

  app.post('/api/processos/adicionar', autenticar, async (req, res) => {
    try {
      const { numero } = req.body;
      if (!numero) return res.status(400).json({ success: false, message: 'Número obrigatório' });
      const vincular = (id) => query(`INSERT INTO conta_processos (conta_id, processo_id) VALUES ($1, $2) ON CONFLICT DO NOTHING`, [contaDe(req), id]);

      const { buscarPorNumero } = require('./services/datajud');
      const resultados = await buscarPorNumero(numero.trim());

      if (resultados.length > 0) {
        const p = resultados[0];
        await query(`
          INSERT INTO processos (id, numero, tribunal, classe, assunto, situacao, risco, ultima_movimentacao, data_distribuicao, partes, valor_causa, updated_at)
          VALUES ($1,$2,$3,$4,$5,$6,'azul',$7,$8,$9,$10,NOW())
          ON CONFLICT (id) DO UPDATE SET ultima_movimentacao=$7, situacao=$6, updated_at=NOW()
        `, [p.id, p.numero, p.tribunal, p.classe, p.assunto, p.situacao, p.ultima_movimentacao, p.data_distribuicao, p.partes, p.valor_causa]);
        const { analyzeRisk } = require('./services/riskAnalyzer');
        for (const mov of (p.movimentos || [])) {
          await query(`INSERT INTO movimentacoes (processo_id, data, descricao, risco, notificado) VALUES ($1,$2,$3,$4,1) ON CONFLICT DO NOTHING`,
            [p.id, mov.dataHora || mov.data || new Date().toISOString(), mov.nome || mov.descricao || 'Registro inicial', analyzeRisk(mov.nome || mov.descricao || '')]);
        }
        await vincular(p.id);
        return res.json({ success: true, data: p, origem: 'datajud' });
      }

      // Não encontrado no DataJud: guardar o número para monitorar. Se o processo já existe
      // (mesmo com o número escrito de outro jeito), só liga à conta, sem criar repetido.
      const numeroLimpo = numero.trim();
      const digitos = numeroLimpo.replace(/\D/g, '');
      const tribunal = req.body.tribunal || 'TJMG';
      let id = `manual-${numeroLimpo}`.replace(/[^a-zA-Z0-9-]/g, '-');
      const { rows: existente } = await query(
        `SELECT id FROM processos WHERE id = $1 OR (length($2) > 0 AND regexp_replace(numero, '[^0-9]', '', 'g') = $2) ORDER BY created_at ASC LIMIT 1`,
        [id, digitos]
      );
      if (existente.length) id = existente[0].id;
      else {
        await query(`
          INSERT INTO processos (id, numero, tribunal, classe, assunto, situacao, risco, ultima_movimentacao, data_distribuicao, partes, valor_causa, updated_at)
          VALUES ($1,$2,$3,$4,$5,$6,'azul',$7,$8,$9,$10,NOW()) ON CONFLICT (id) DO NOTHING
        `, [id, numeroLimpo, tribunal, req.body.classe || '', req.body.assunto || 'Adicionado manualmente',
            'Em andamento', new Date().toISOString(), new Date().toISOString(), req.body.partes || '[]', 0]);
      }
      await vincular(id);
      res.json({ success: true, data: { id, numero: numeroLimpo, tribunal }, origem: 'manual' });
    } catch (e) { erro(res, e); }
  });

  app.post('/api/processos/extrair-imagem', autenticar, async (req, res) => {
    try {
      const { imagem, mediaType } = req.body;
      if (!imagem) return res.status(400).json({ success: false, message: 'Imagem obrigatória' });
      const { extrairProcessoDeImagem } = require('./services/extractor');
      const dados = await extrairProcessoDeImagem(imagem, mediaType || 'image/jpeg');
      if (dados.erro) return res.json({ success: false, message: 'Número de processo não encontrado na imagem' });
      res.json({ success: true, data: dados });
    } catch (e) { erro(res, e); }
  });

  // Tira o processo da conta. Os dados só são apagados se nenhum outro escritório o acompanha.
  app.delete('/api/processos/:id', autenticar, async (req, res) => {
    try {
      const { rowCount } = await query(`DELETE FROM conta_processos WHERE conta_id = $1 AND processo_id = $2`, [contaDe(req), req.params.id]);
      if (!rowCount) return naoEncontrado(res);
      await query(`DELETE FROM tarefas WHERE conta_id = $1 AND processo_id = $2`, [contaDe(req), req.params.id]);
      const { rows: [v] } = await query(`SELECT COUNT(*) AS n FROM conta_processos WHERE processo_id = $1`, [req.params.id]);
      if (parseInt(v.n) === 0) {
        await query(`DELETE FROM movimentacoes WHERE processo_id = $1`, [req.params.id]);
        await query(`DELETE FROM processos WHERE id = $1`, [req.params.id]);
      }
      res.json({ success: true });
    } catch (e) { erro(res, e); }
  });

  app.post('/api/processos/:id/lido', autenticar, async (req, res) => {
    try {
      await query(`UPDATE conta_processos SET lido_em = NOW() WHERE conta_id = $1 AND processo_id = $2`, [contaDe(req), req.params.id]);
      res.json({ success: true });
    } catch (e) { erro(res, e); }
  });

  // ── Radar Processual Inteligente ───────────────────────────────────────────

  app.get('/api/radar', autenticar, async (req, res) => {
    try {
      const { rows: processos } = await query(`
        SELECT p.*, ${NOVAS} AS novas,
          (SELECT MAX(m.data) FROM movimentacoes m WHERE m.processo_id = p.id AND ${VISIVEL}) AS ultima_mov,
          (SELECT m.descricao FROM movimentacoes m WHERE m.processo_id = p.id AND ${VISIVEL} ORDER BY m.data DESC LIMIT 1) AS ultima_desc
        FROM processos p JOIN conta_processos cp ON cp.processo_id = p.id AND cp.conta_id = $1
        ORDER BY p.risco DESC, p.updated_at DESC
      `, [contaDe(req)]);

      const agora = new Date();
      const radar = {
        total: processos.length, criticos: [], dinheiro_levantar: [], bloqueios_ativos: [], parados_180: [], novas_decisoes: [],
        financeiro: { bloqueado: 0, liberado: 0, total_causa: 0 },
        por_risco: { vermelho: 0, amarelo: 0, verde: 0, azul: 0 }, iip_media: 0,
      };
      let iipTotal = 0;
      for (const p of processos) {
        radar.por_risco[p.risco] = (radar.por_risco[p.risco] || 0) + 1;
        const iip = calcIIP(p);
        iipTotal += iip;
        const desc = (p.ultima_desc || '').toLowerCase();
        if (p.risco === 'vermelho') radar.criticos.push({ id: p.id, numero: p.numero, tribunal: p.tribunal, iip, ultima: p.ultima_desc });
        if (p.risco === 'verde' && (desc.includes('alvará') || desc.includes('levantamento') || desc.includes('liberação')))
          radar.dinheiro_levantar.push({ id: p.id, numero: p.numero, valor: p.valor_causa, ultima: p.ultima_desc });
        if (desc.includes('bloqueio') || desc.includes('sisbajud') || desc.includes('penhora'))
          radar.bloqueios_ativos.push({ id: p.id, numero: p.numero, tribunal: p.tribunal, ultima: p.ultima_desc });
        if (p.ultima_mov) {
          const dias = Math.floor((agora - new Date(p.ultima_mov)) / 86400000);
          if (dias > 180) radar.parados_180.push({ id: p.id, numero: p.numero, dias_parado: dias });
        }
        if (p.updated_at && (agora - new Date(p.updated_at)) < 86400000 && parseInt(p.novas) > 0)
          radar.novas_decisoes.push({ id: p.id, numero: p.numero, tribunal: p.tribunal, novas: parseInt(p.novas) });
        if (p.valor_causa) radar.financeiro.total_causa += parseFloat(p.valor_causa) || 0;
      }
      radar.iip_media = processos.length ? Math.round(iipTotal / processos.length) : 0;
      res.json({ success: true, data: radar });
    } catch (e) { erro(res, e); }
  });

  // IIP — Índice de Inteligência Processual (0–1000)
  function calcIIP(p) {
    let score = 0;
    const desc = (p.ultima_desc || '').toLowerCase();
    score += ({ vermelho: 400, amarelo: 200, verde: 100, azul: 50 })[p.risco] || 0;
    const valor = parseFloat(p.valor_causa) || 0;
    if (valor > 100000) score += 200; else if (valor > 10000) score += 100; else if (valor > 1000) score += 50;
    if (desc.includes('sisbajud') || desc.includes('bloqueio')) score += 200;
    else if (desc.includes('penhora') || desc.includes('leilão')) score += 150;
    else if (desc.includes('alvará') || desc.includes('levantamento')) score += 100;
    else if (desc.includes('sentença') || desc.includes('audiência')) score += 80;
    if (parseInt(p.novas) > 0) score += Math.min(100, parseInt(p.novas) * 20);
    if (p.ultima_mov) {
      const dias = Math.floor((new Date() - new Date(p.ultima_mov)) / 86400000);
      if (dias > 365) score -= 100; else if (dias > 180) score -= 50;
    }
    return Math.min(1000, Math.max(0, score));
  }

  // ── Chat IA Jurídico ───────────────────────────────────────────────────────

  app.post('/api/chat', autenticar, async (req, res) => {
    try {
      const { pergunta, processoId } = req.body;
      if (!pergunta) return res.status(400).json({ success: false, message: 'Pergunta obrigatória' });
      const apiKey = process.env.ANTHROPIC_API_KEY;
      if (!apiKey) return res.status(503).json({ success: false, message: 'IA não configurada' });

      let contexto = '';
      if (processoId) {
        const { rows } = await query(
          `SELECT p.*, array_agg(m.descricao ORDER BY m.data DESC) AS movs FROM processos p
           JOIN conta_processos cp ON cp.processo_id = p.id AND cp.conta_id = $2
           LEFT JOIN movimentacoes m ON m.processo_id = p.id AND ${VISIVEL} WHERE p.id = $1 GROUP BY p.id`, [processoId, contaDe(req)]);
        if (rows[0]) {
          const p = rows[0];
          contexto = `Processo: ${p.numero} | Tribunal: ${p.tribunal} | Situação: ${p.situacao}\nMovimentações recentes: ${(p.movs || []).slice(0, 5).join(' | ')}`;
        }
      } else {
        const { rows } = await query(
          `SELECT COUNT(*) AS total, SUM(CASE WHEN p.risco='vermelho' THEN 1 ELSE 0 END) AS urgentes
           FROM processos p JOIN conta_processos cp ON cp.processo_id = p.id AND cp.conta_id = $1`, [contaDe(req)]);
        contexto = `Carteira: ${rows[0].total} processos, ${rows[0].urgentes || 0} urgentes.`;
      }

      const axios = require('axios');
      const resp = await axios.post('https://api.anthropic.com/v1/messages', {
        model: 'claude-haiku-4-5-20251001', max_tokens: 500,
        system: `Você é o assistente jurídico da WCOMTEC. Responda perguntas sobre processos judiciais em linguagem simples e objetiva. Contexto: ${contexto}`,
        messages: [{ role: 'user', content: pergunta }]
      }, { headers: { 'x-api-key': apiKey, 'anthropic-version': '2023-06-01', 'content-type': 'application/json' }, timeout: 10000 });
      res.json({ success: true, resposta: resp.data.content[0].text });
    } catch (e) { erro(res, e); }
  });

  // ── Estatísticas ───────────────────────────────────────────────────────────

  app.get('/api/stats', autenticar, async (req, res) => {
    try {
      const { rows: [r] } = await query(`
        SELECT COUNT(*) AS total,
          COUNT(*) FILTER (WHERE p.risco = 'vermelho') AS vermelhos, COUNT(*) FILTER (WHERE p.risco = 'amarelo') AS amarelos,
          COUNT(*) FILTER (WHERE p.risco = 'verde') AS verdes, COUNT(*) FILTER (WHERE p.risco = 'azul') AS azuis,
          COALESCE(SUM(${NOVAS}), 0) AS novas
        FROM processos p JOIN conta_processos cp ON cp.processo_id = p.id AND cp.conta_id = $1
      `, [contaDe(req)]);
      const { rows: [c] } = await query(`SELECT valor FROM config WHERE chave = 'ultima_verificacao'`);
      res.json({ success: true, data: {
        total: parseInt(r.total), vermelhos: parseInt(r.vermelhos), amarelos: parseInt(r.amarelos),
        verdes: parseInt(r.verdes), azuis: parseInt(r.azuis), movNovas: parseInt(r.novas), ultimaVerif: c?.valor
      } });
    } catch (e) { erro(res, e); }
  });

  app.get('/api/kpis', autenticar, async (req, res) => {
    try {
      const DA_CONTA = `FROM processos p JOIN conta_processos cp ON cp.processo_id = p.id AND cp.conta_id = $1`;
      const c = [contaDe(req)];
      const [totais, porRisco, porTribunal, financeiro, movs] = await Promise.all([
        query(`SELECT COUNT(*) AS total, COUNT(CASE WHEN p.risco='vermelho' THEN 1 END) AS criticos, COUNT(CASE WHEN p.risco='verde' THEN 1 END) AS favoraveis ${DA_CONTA}`, c),
        query(`SELECT p.risco, COUNT(*) AS qtd ${DA_CONTA} GROUP BY p.risco`, c),
        query(`SELECT p.tribunal, COUNT(*) AS qtd ${DA_CONTA} GROUP BY p.tribunal ORDER BY qtd DESC LIMIT 10`, c),
        query(`SELECT SUM(p.valor_causa) AS total_causa, COUNT(CASE WHEN p.risco='vermelho' THEN 1 END) AS bloqueios ${DA_CONTA}`, c),
        query(`SELECT COUNT(*) AS total, COUNT(CASE WHEN m.risco='vermelho' THEN 1 END) AS criticas, COUNT(CASE WHEN m.risco='verde' THEN 1 END) AS favoraveis
               FROM movimentacoes m JOIN conta_processos cp ON cp.processo_id = m.processo_id AND cp.conta_id = $1
               WHERE m.created_at > NOW() - INTERVAL '30 days' AND ${VISIVEL}`, c),
      ]);
      res.json({ success: true, data: {
        processos: totais.rows[0], por_risco: porRisco.rows, por_tribunal: porTribunal.rows,
        financeiro: financeiro.rows[0], movimentacoes_30d: movs.rows[0],
      } });
    } catch (e) { erro(res, e); }
  });

  // ── Verificação manual: só as pessoas da própria conta ─────────────────────

  app.post('/api/verificar', autenticar, async (req, res) => {
    res.json({ success: true, message: 'Verificação iniciada em background' });
    try {
      const { rows } = await query(`SELECT * FROM pessoas WHERE ativo = 1 AND conta_id = $1 ORDER BY id`, [contaDe(req)]);
      for (const pessoa of rows) await verificarPessoaAgora(pessoa).catch(e => console.error('[VERIFICAR]', e.message));
    } catch (e) { console.error('[VERIFICAR]', e.message); }
  });

  // ── Tarefas ────────────────────────────────────────────────────────────────

  app.get('/api/tarefas', autenticar, async (req, res) => {
    try {
      const { rows } = await query(
        `SELECT t.*, p.numero, p.tribunal FROM tarefas t LEFT JOIN processos p ON p.id = t.processo_id
         WHERE t.conta_id = $1 ORDER BY t.vencimento ASC NULLS LAST, t.prioridade DESC`, [contaDe(req)]);
      res.json({ success: true, data: rows });
    } catch (e) { erro(res, e); }
  });

  app.post('/api/tarefas', autenticar, async (req, res) => {
    try {
      const { processo_id, descricao, vencimento, prioridade } = req.body;
      if (!descricao) return res.status(400).json({ success: false, message: 'Descrição obrigatória' });
      if (processo_id && !(await vinculado(req, processo_id))) return naoEncontrado(res);
      const { rows: [t] } = await query(
        `INSERT INTO tarefas (processo_id, descricao, vencimento, prioridade, conta_id, usuario_id) VALUES ($1,$2,$3,$4,$5,$6) RETURNING *`,
        [processo_id || null, descricao, vencimento || null, prioridade || 'media', contaDe(req), req.usuario.usuario_id || null]
      );
      res.json({ success: true, data: t });
    } catch (e) { erro(res, e); }
  });

  app.patch('/api/tarefas/:id', autenticar, async (req, res) => {
    try {
      await query(`UPDATE tarefas SET status = $1, updated_at = NOW() WHERE id = $2 AND conta_id = $3`, [req.body.status, req.params.id, contaDe(req)]);
      res.json({ success: true });
    } catch (e) { erro(res, e); }
  });

  app.delete('/api/tarefas/:id', autenticar, async (req, res) => {
    try {
      await query(`DELETE FROM tarefas WHERE id = $1 AND conta_id = $2`, [req.params.id, contaDe(req)]);
      res.json({ success: true });
    } catch (e) { erro(res, e); }
  });

  // ── Webhooks ───────────────────────────────────────────────────────────────

  app.get('/api/webhooks', autenticar, async (req, res) => {
    try {
      const { rows } = await query(`SELECT * FROM webhooks WHERE conta_id = $1 ORDER BY created_at DESC`, [contaDe(req)]);
      res.json({ success: true, data: rows });
    } catch (e) { erro(res, e); }
  });

  app.post('/api/webhooks', autenticar, async (req, res) => {
    try {
      const { url, eventos } = req.body;
      if (!url || !/^https:\/\//i.test(url)) return res.status(400).json({ success: false, message: 'URL obrigatória, começando com https://' });
      const { rows: [w] } = await query(
        `INSERT INTO webhooks (url, eventos, conta_id) VALUES ($1,$2,$3) RETURNING *`,
        [url, eventos || ['movimentacao', 'bloqueio', 'alvara', 'sentenca'], contaDe(req)]
      );
      res.json({ success: true, data: w });
    } catch (e) { erro(res, e); }
  });

  app.delete('/api/webhooks/:id', autenticar, async (req, res) => {
    try {
      await query(`DELETE FROM webhooks WHERE id = $1 AND conta_id = $2`, [req.params.id, contaDe(req)]);
      res.json({ success: true });
    } catch (e) { erro(res, e); }
  });

  // ── Auditoria e dicionário: só o dono da plataforma altera ─────────────────

  app.get('/api/auditoria', autenticar, async (req, res) => {
    if (!ehPlataforma(req)) return res.status(403).json({ success: false, message: 'Acesso negado' });
    const { rows } = await query(`SELECT * FROM auditoria ORDER BY created_at DESC LIMIT 200`);
    res.json({ success: true, data: rows });
  });

  app.get('/api/palavras-chave', autenticar, async (req, res) => {
    const { rows } = await query(`SELECT * FROM palavras_chave ORDER BY risco, palavra`);
    res.json({ success: true, data: rows });
  });

  app.post('/api/palavras-chave', autenticar, async (req, res) => {
    if (!ehPlataforma(req)) return res.status(403).json({ success: false, message: 'Acesso negado' });
    const { palavra, risco } = req.body;
    if (!palavra || !risco) return res.status(400).json({ success: false, message: 'palavra e risco obrigatórios' });
    if (!['vermelho', 'amarelo', 'verde', 'azul'].includes(risco)) return res.status(400).json({ success: false, message: 'risco inválido' });
    try {
      await query(`INSERT INTO palavras_chave (palavra, risco) VALUES ($1, $2) ON CONFLICT (palavra) DO UPDATE SET risco=$2, ativo=1`, [palavra.toLowerCase().trim(), risco]);
      res.json({ success: true });
    } catch (e) { erro(res, e); }
  });

  app.delete('/api/palavras-chave/:id', autenticar, async (req, res) => {
    if (!ehPlataforma(req)) return res.status(403).json({ success: false, message: 'Acesso negado' });
    await query(`DELETE FROM palavras_chave WHERE id = $1`, [req.params.id]);
    res.json({ success: true });
  });
};
