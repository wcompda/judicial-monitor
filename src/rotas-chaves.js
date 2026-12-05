// 🔑 Rotas da chave do processo e 🧠 da memória viva, sempre dentro da conta de quem está logado.
// A chave nunca volta inteira: só a máscara. A leitura com a chave no eproc pede CAPTCHA,
// que só uma pessoa digita (o Juds não resolve CAPTCHA); por isso aqui ela é guardada para esse uso
// e para o link "abrir no eproc".
module.exports = function registrarRotasDeChaves(app, { query, autenticar }) {
  const cofre = require('./services/cofre-chaves');
  const memoria = require('./services/memoria-processo');
  const { urlConsultaPublicaEprocTJMG } = require('./services/eproc-publico');
  const contaDe = (req) => req.usuario.conta_id;
  const erro = (res, e) => res.status(500).json({ success: false, message: e.message });

  async function vinculado(req, processoId) {
    const { rows } = await query(`SELECT 1 FROM conta_processos WHERE conta_id = $1 AND processo_id = $2`, [contaDe(req), processoId]);
    return rows.length > 0;
  }

  app.get('/api/processos/:id/chave', autenticar, async (req, res) => {
    try {
      if (!(await vinculado(req, req.params.id))) return res.status(404).json({ success: false, message: 'Processo não encontrado' });
      await cofre.prepararTabela(query);
      const { rows } = await query(`SELECT mascara, updated_at FROM processo_chaves WHERE conta_id = $1 AND processo_id = $2`, [contaDe(req), req.params.id]);
      const { rows: [p] } = await query(`SELECT numero FROM processos WHERE id = $1`, [req.params.id]);
      res.json({ success: true, data: { tem_chave: rows.length > 0, mascara: rows[0]?.mascara || null, atualizada_em: rows[0]?.updated_at || null, link_eproc: p ? urlConsultaPublicaEprocTJMG(p.numero) : null } });
    } catch (e) { erro(res, e); }
  });

  app.post('/api/processos/:id/chave', autenticar, async (req, res) => {
    try {
      if (!(await vinculado(req, req.params.id))) return res.status(404).json({ success: false, message: 'Processo não encontrado' });
      const mascara = await cofre.gravarChave(query, contaDe(req), req.params.id, req.body?.chave);
      res.json({ success: true, data: { mascara }, message: '🔑 Chave guardada com segurança.' });
    } catch (e) { res.status(400).json({ success: false, message: e.message }); }
  });

  app.delete('/api/processos/:id/chave', autenticar, async (req, res) => {
    try {
      if (!(await vinculado(req, req.params.id))) return res.status(404).json({ success: false, message: 'Processo não encontrado' });
      await cofre.apagarChave(query, contaDe(req), req.params.id);
      res.json({ success: true, message: '🗑️ Chave apagada.' });
    } catch (e) { erro(res, e); }
  });

  app.get('/api/processos/:id/memoria', autenticar, async (req, res) => {
    try {
      if (!(await vinculado(req, req.params.id))) return res.status(404).json({ success: false, message: 'Processo não encontrado' });
      await memoria.prepararTabelas(query);
      const { rows: [m] } = await query(`SELECT texto, versao, atualizado_em FROM processo_memoria WHERE processo_id = $1`, [req.params.id]);
      res.json({ success: true, data: m || null });
    } catch (e) { erro(res, e); }
  });
};
